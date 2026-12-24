//! Independently implemented, signed and encrypted NIP-04 direct messages.
//! Protocol: https://github.com/nostr-protocol/nips/blob/master/04.md
//! Transport: https://docs.rs/nostr-sdk/0.45.6/nostr_sdk/client/struct.Client.html
//! The synchronous DM interface communicates with one dedicated runtime thread;
//! Tokio is never created or dropped on a caller's asynchronous task.

use super::dm::{DmClient, DmConnection, DmMsg};
use nostr_sdk::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::sync::{mpsc, Arc};
use std::time::Duration;

const MAX_PEOPLE: usize = 100;
const MAX_EVENTS: usize = 256;
const MAX_TEXT: usize = 16 * 1024;

pub(super) fn canonical_user(user: &str) -> Result<String, String> {
    let user = user.trim();
    if !user.starts_with("npub1")
        && !(user.len() == 64 && user.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Err("Nostr: usa una clave pública npub o hexadecimal de 64 caracteres".into());
    }
    PublicKey::parse(user)
        .map(|p| p.to_hex())
        .map_err(|_| "Nostr: clave pública inválida".into())
}

fn relay_url(raw: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(raw.trim())
        .map_err(|_| "Nostr: dirección de relay inválida".to_string())?;
    if url.scheme() != "wss"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("Nostr: configura un relay wss:// sin credenciales en la URL".into());
    }
    Ok(url.to_string())
}

#[derive(Clone, Serialize, Deserialize)]
struct Cursor {
    time: u64,
    #[serde(default)]
    ids: BTreeSet<String>,
}
impl Cursor {
    fn now() -> Self {
        Self {
            time: Timestamp::now().as_secs(),
            ids: BTreeSet::new(),
        }
    }
    fn parse(s: &str) -> Option<Self> {
        if s.len() > 64 * 1024 {
            return None;
        }
        let value: Self = serde_json::from_str(s).ok()?;
        if value.ids.len() > MAX_EVENTS
            || value
                .ids
                .iter()
                .any(|id| id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return None;
        }
        Some(value)
    }
    fn encode(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}
struct Person {
    public_key: PublicKey,
    author: String,
    baseline: Cursor,
}
enum Operation {
    Me,
    Open(String),
    Restore(String, String, String),
    Forget(String),
    Latest(String),
    Fetch(String, String),
    Send(String, String),
}
struct Command {
    operation: Operation,
    result: mpsc::SyncSender<Result<Value, String>>,
}
struct Nostr {
    commands: mpsc::SyncSender<Command>,
}
struct Worker {
    client: Client,
    keys: Keys,
    people: HashMap<String, Person>,
}

pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    let token = token.trim();
    if !token.starts_with("nsec1")
        && !(token.len() == 64 && token.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Err("Nostr: usa la clave privada nsec o hexadecimal del bot".into());
    }
    let keys = Keys::parse(token).map_err(|_| "Nostr: clave privada inválida".to_string())?;
    let mut relays = vec![relay_url(&connection.endpoint)?];
    if let Some(extra) = connection.options.get("extraRelays") {
        for raw in extra.split(',').filter(|s| !s.trim().is_empty()) {
            let url = relay_url(raw)?;
            if !relays.contains(&url) {
                relays.push(url);
            }
        }
    }
    if relays.len() > 4 {
        return Err("Nostr: configura como máximo cuatro relays".into());
    }
    let (tx, rx) = mpsc::sync_channel::<Command>(32);
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("maquina-nostr".into())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(_) => {
                    let _ =
                        ready_tx.send(Err("Nostr: no se pudo iniciar el transporte".to_string()));
                    return;
                }
            };
            let client = {
                let _guard = runtime.enter();
                Client::builder()
                    .authenticator(SignerAuthenticator::new(keys.clone()))
                    .verify_subscriptions(true)
                    .build()
            };
            let setup: Result<(), String> = runtime.block_on(async {
                for url in &relays {
                    client
                        .add_relay(url.as_str())
                        .await
                        .map_err(|_| "Nostr: no se pudo configurar el relay".to_string())?;
                }
                Ok(())
            });
            if let Err(error) = setup {
                let _ = ready_tx.send(Err(error));
                return;
            }
            if ready_tx.send(Ok(())).is_err() {
                runtime.block_on(client.shutdown());
                return;
            }
            let mut worker = Worker {
                client,
                keys,
                people: HashMap::new(),
            };
            while let Ok(command) = rx.recv() {
                let result = runtime.block_on(worker.handle(command.operation));
                let _ = command.result.send(result);
            }
            runtime.block_on(worker.client.shutdown());
        })
        .map_err(|_| "Nostr: no se pudo iniciar el hilo del transporte".to_string())?;
    ready_rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| "Nostr: el transporte no respondió".to_string())??;
    Ok(Arc::new(Nostr { commands: tx }))
}

impl Nostr {
    fn call(&self, operation: Operation) -> Result<Value, String> {
        let (tx, rx) = mpsc::sync_channel(1);
        self.commands
            .try_send(Command {
                operation,
                result: tx,
            })
            .map_err(|_| "Nostr: transporte ocupado o cerrado".to_string())?;
        rx.recv_timeout(Duration::from_secs(45))
            .map_err(|_| "Nostr: el relay no respondió a tiempo".to_string())?
    }
}

impl Worker {
    fn open(&mut self, user: &str) -> Result<String, String> {
        let room = canonical_user(user)?;
        let key =
            PublicKey::from_hex(&room).map_err(|_| "Nostr: clave pública inválida".to_string())?;
        if key == self.keys.public_key() {
            return Err("Nostr: vincula una persona distinta del bot".into());
        }
        if !self.people.contains_key(&room) && self.people.len() >= MAX_PEOPLE {
            return Err("Nostr: límite de personas alcanzado".into());
        }
        self.people.entry(room.clone()).or_insert_with(|| Person {
            public_key: key,
            author: user.into(),
            baseline: Cursor::now(),
        });
        Ok(room)
    }
    async fn connected(&self) -> bool {
        self.client
            .relays()
            .await
            .values()
            .any(|relay| relay.status().is_connected())
    }
    async fn query(&self, person: PublicKey, since: u64) -> Result<Vec<Event>, String> {
        if !self.connected().await {
            return Err("Nostr: no hay ningún relay conectado".into());
        }
        let filter = Filter::new()
            .kind(Kind::EncryptedDirectMessage)
            .author(person)
            .pubkey(self.keys.public_key())
            .since(Timestamp::from_secs(since))
            .limit(MAX_EVENTS + 1);
        let mut stream = self
            .client
            .stream_events(filter)
            .timeout(Duration::from_secs(12))
            .await
            .map_err(|_| "Nostr: el relay rechazó la consulta de mensajes".to_string())?;
        let mut events = Vec::new();
        while let Some((_, result)) = stream.next().await {
            let event =
                result.map_err(|_| "Nostr: no se completó la consulta al relay".to_string())?;
            if events.len() >= MAX_EVENTS {
                return Err(
                    "Nostr: demasiados mensajes pendientes; reduce el intervalo de recuperación"
                        .into(),
                );
            }
            events.push(event);
        }
        if !self.connected().await {
            return Err("Nostr: se perdió la conexión con el relay".into());
        }
        Ok(events)
    }
    async fn handle(&mut self, op: Operation) -> Result<Value, String> {
        match op {
            Operation::Me => {
                self.client.connect().and_wait(Duration::from_secs(8)).await;
                if !self.connected().await {
                    return Err("Nostr: no se pudo conectar con ningún relay".into());
                }
                Ok(json!([
                    self.keys.public_key().to_hex(),
                    format!(
                        "Nostr · {}",
                        self.keys.public_key().to_bech32().unwrap_or_default()
                    )
                ]))
            }
            Operation::Open(user) => Ok(json!(self.open(&user)?)),
            Operation::Restore(room, user, cursor) => {
                let canonical = self.open(&user)?;
                if canonical_user(&room)? != canonical {
                    return Err("Nostr: la sala no corresponde a la persona".into());
                }
                let p = self
                    .people
                    .get_mut(&canonical)
                    .ok_or("Nostr: persona no vinculada")?;
                p.author = user;
                if let Some(cursor) = Cursor::parse(&cursor) {
                    p.baseline = cursor;
                }
                Ok(Value::Null)
            }
            Operation::Forget(room) => {
                if let Ok(room) = canonical_user(&room) {
                    self.people.remove(&room);
                }
                Ok(Value::Null)
            }
            Operation::Latest(room) => {
                let room = self.open(&room)?;
                let mut baseline = Cursor::now();
                let person = self.people[&room].public_key;
                for event in self.query(person, baseline.time).await? {
                    if valid_inbound(&self.keys, person, &event)
                        && event.created_at.as_secs() == baseline.time
                    {
                        baseline.ids.insert(event.id.to_hex());
                    }
                }
                self.people
                    .get_mut(&room)
                    .ok_or("Nostr: persona no vinculada")?
                    .baseline = baseline.clone();
                Ok(json!(baseline.encode()))
            }
            Operation::Fetch(room, after) => {
                let room = canonical_user(&room)?;
                let p = self
                    .people
                    .get(&room)
                    .ok_or("Nostr: persona no vinculada")?;
                let cursor = Cursor::parse(&after).unwrap_or_else(|| p.baseline.clone());
                let events = self.query(p.public_key, cursor.time).await?;
                let messages =
                    decode_messages(&self.keys, p.public_key, &p.author, cursor, events)?;
                Ok(Value::Array(
                    messages
                        .into_iter()
                        .map(|m| json!({"id":m.id,"author":m.author,"text":m.text}))
                        .collect(),
                ))
            }
            Operation::Send(room, text) => {
                let room = canonical_user(&room)?;
                let p = self
                    .people
                    .get(&room)
                    .ok_or("Nostr: persona no vinculada")?;
                if !self.connected().await {
                    return Err("Nostr: no hay ningún relay conectado".into());
                }
                for part in text.chars().collect::<Vec<_>>().chunks(2000) {
                    let event = encrypted_event(
                        &self.keys,
                        p.public_key,
                        &part.iter().collect::<String>(),
                    )?;
                    let output =
                        self.client.send_event(&event).await.map_err(|_| {
                            "Nostr: no se pudo enviar el mensaje cifrado".to_string()
                        })?;
                    if output.success.is_empty() {
                        return Err("Nostr: ningún relay confirmó el mensaje cifrado".into());
                    }
                }
                Ok(Value::Null)
            }
        }
    }
}

fn encrypted_event(keys: &Keys, recipient: PublicKey, text: &str) -> Result<Event, String> {
    let ciphertext = nip04::encrypt(keys.secret_key(), &recipient, text)
        .map_err(|_| "Nostr: no se pudo cifrar el mensaje".to_string())?;
    EventBuilder::new(Kind::EncryptedDirectMessage, ciphertext)
        .tags([Tag::public_key(recipient)])
        .finalize(keys)
        .map_err(|_| "Nostr: no se pudo firmar el mensaje".into())
}

fn valid_inbound(keys: &Keys, person: PublicKey, event: &Event) -> bool {
    event.kind == Kind::EncryptedDirectMessage
        && event.pubkey == person
        && event.pubkey != keys.public_key()
        && event.content.len() <= MAX_TEXT * 2
        && event.verify().is_ok()
        && event.tags.public_keys().collect::<Vec<_>>() == vec![keys.public_key()]
        && event.created_at.as_secs() <= Timestamp::now().as_secs() + 60
}

fn decode_messages(
    keys: &Keys,
    person: PublicKey,
    author: &str,
    mut cursor: Cursor,
    mut events: Vec<Event>,
) -> Result<Vec<DmMsg>, String> {
    if events.len() > MAX_EVENTS {
        return Err("Nostr: demasiados mensajes pendientes".into());
    }
    events.sort_by(|a, b| (a.created_at, a.id).cmp(&(b.created_at, b.id)));
    let mut out = Vec::new();
    for event in events {
        let time = event.created_at.as_secs();
        let id = event.id.to_hex();
        if !valid_inbound(keys, person, &event)
            || time < cursor.time
            || (time == cursor.time && cursor.ids.contains(&id))
        {
            continue;
        }
        let text = match nip04::decrypt(keys.secret_key(), &person, &event.content) {
            Ok(t) if t.len() <= MAX_TEXT => t,
            _ => continue,
        };
        if time > cursor.time {
            cursor.time = time;
            cursor.ids.clear();
        }
        if cursor.ids.len() >= MAX_EVENTS {
            return Err("Nostr: demasiados mensajes con la misma fecha".into());
        }
        cursor.ids.insert(id);
        out.push(DmMsg {
            id: cursor.encode(),
            author: author.into(),
            text,
            files: vec![],
        });
    }
    Ok(out)
}

impl DmClient for Nostr {
    fn restore_room(&self, room: &str, user: &str, cursor: &str) -> Result<(), String> {
        self.call(Operation::Restore(room.into(), user.into(), cursor.into()))
            .map(|_| ())
    }
    fn forget_room(&self, room: &str) {
        let _ = self.call(Operation::Forget(room.into()));
    }
    fn me(&self) -> Result<(String, String), String> {
        let v = self.call(Operation::Me)?;
        Ok((
            v[0].as_str().unwrap_or_default().into(),
            v[1].as_str().unwrap_or_default().into(),
        ))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        let v = self.call(Operation::Open(user.into()))?;
        v.as_str()
            .map(str::to_string)
            .ok_or("Nostr: sala inválida".into())
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        canonical_user(user)?;
        Ok(user.into())
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        let v = self.call(Operation::Latest(room.into()))?;
        v.as_str()
            .map(str::to_string)
            .ok_or("Nostr: cursor inválido".into())
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let v = self.call(Operation::Fetch(room.into(), after.into()))?;
        Ok(v.as_array()
            .into_iter()
            .flatten()
            .map(|m| DmMsg {
                id: m["id"].as_str().unwrap_or_default().into(),
                author: m["author"].as_str().unwrap_or_default().into(),
                text: m["text"].as_str().unwrap_or_default().into(),
                files: vec![],
            })
            .collect())
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        if text.len() > MAX_TEXT {
            return Err("Nostr: el mensaje supera el límite de 16 KiB".into());
        }
        self.call(Operation::Send(room.into(), text.into()))
            .map(|_| ())
    }
    fn send_file(&self, _: &str, _: &Path, _: &str) -> Result<(), String> {
        Err(
            "Nostr: este conector cifrado admite texto; los archivos todavía no están disponibles"
                .into(),
        )
    }
    fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("Nostr: descarga de adjuntos todavía no disponible".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_encrypted_wire_roundtrips_and_preserves_original_author() {
        let bot = Keys::generate();
        let user = Keys::generate();
        let event = encrypted_event(&user, bot.public_key(), "Mensaje privado").unwrap();
        assert_eq!(event.kind, Kind::EncryptedDirectMessage);
        assert!(event.verify().is_ok());
        assert_ne!(event.content, "Mensaje privado");
        assert!(event.content.contains("?iv="));
        let author = user.public_key().to_bech32().unwrap();
        assert_eq!(canonical_user(&author).unwrap(), user.public_key().to_hex());
        let messages = decode_messages(
            &bot,
            user.public_key(),
            &author,
            Cursor {
                time: 0,
                ids: BTreeSet::new(),
            },
            vec![event],
        )
        .unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].author, author);
        assert_eq!(messages[0].text, "Mensaje privado");
    }
    #[test]
    fn inbox_rejects_tampering_wrong_recipient_unpaired_and_self() {
        let bot = Keys::generate();
        let user = Keys::generate();
        let other = Keys::generate();
        let event = encrypted_event(&user, bot.public_key(), "Válido").unwrap();
        let mut tampered = event.clone();
        tampered.content.push('x');
        let wrong = encrypted_event(&user, other.public_key(), "Otro destino").unwrap();
        let unpaired = encrypted_event(&other, bot.public_key(), "Desconocido").unwrap();
        let own = encrypted_event(&bot, user.public_key(), "Eco").unwrap();
        let messages = decode_messages(
            &bot,
            user.public_key(),
            "persona",
            Cursor {
                time: 0,
                ids: BTreeSet::new(),
            },
            vec![tampered, wrong, unpaired, own, event.clone(), event],
        )
        .unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text, "Válido");
    }
    #[test]
    fn persisted_cursor_deduplicates_same_second_and_filters_old_history() {
        let bot = Keys::generate();
        let user = Keys::generate();
        let a = encrypted_event(&user, bot.public_key(), "Uno").unwrap();
        let b = encrypted_event(&user, bot.public_key(), "Dos").unwrap();
        let first = decode_messages(
            &bot,
            user.public_key(),
            "persona",
            Cursor {
                time: 0,
                ids: BTreeSet::new(),
            },
            vec![a.clone(), b.clone()],
        )
        .unwrap();
        let cursor = Cursor::parse(&first.last().unwrap().id).unwrap();
        assert!(
            decode_messages(&bot, user.public_key(), "persona", cursor, vec![a, b])
                .unwrap()
                .is_empty()
        );
        let future = Cursor {
            time: Timestamp::now().as_secs() + 1,
            ids: BTreeSet::new(),
        };
        assert!(decode_messages(
            &bot,
            user.public_key(),
            "persona",
            future,
            vec![encrypted_event(&user, bot.public_key(), "Antes").unwrap()]
        )
        .unwrap()
        .is_empty());
        assert!(canonical_user("nsec1secret").is_err());
        assert!(relay_url("ws://relay.example").is_err());
    }

    #[test]
    fn no_relay_is_never_reported_as_connected() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = runtime.block_on(async {
            let mut worker = Worker {
                client: Client::new(),
                keys: Keys::generate(),
                people: HashMap::new(),
            };
            let result = worker.handle(Operation::Me).await;
            worker.client.shutdown().await;
            result
        });
        assert!(result.unwrap_err().contains("ningún relay"));
    }
}
