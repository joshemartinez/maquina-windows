//! Maquina's independent Zalo Bot API transport. Provider reference:
//! https://docs.zaloplatforms.com/docs/BOT/apis/getUpdates
//! One destructive, account-wide long poll returns ONE event, not a Telegram
//! update array. No OpenClaw code, runtime, plugin or API assumptions are used.

use super::dm::{DmClient, DmConnection, DmMsg};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ORIGIN: &str = "https://bot-api.zaloplatforms.com";
const MAX_PEOPLE: usize = 100;
const MAX_PENDING: usize = 128;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

struct Pending {
    id: String,
    text: String,
}
struct Person {
    since: u64,
    name: String,
    pending: VecDeque<Pending>,
    seen: VecDeque<String>,
    overflow: bool,
}
struct State {
    bot: String,
    people: HashMap<String, Person>,
    last_poll: Option<Instant>,
    sequence: u64,
}
struct Zalo {
    token: String,
    origin: String,
    http: reqwest::blocking::Client,
    state: Mutex<State>,
    poll_lock: Mutex<()>,
    epoch: String,
}

pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    let token = token.trim();
    if token.is_empty()
        || token.len() > 4096
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-' | b'.'))
    {
        return Err("Zalo: usa el Bot Token entregado por Zalo Bot Creator".into());
    }
    if !connection.endpoint.trim().is_empty()
        && connection.endpoint.trim().trim_end_matches('/') != ORIGIN
    {
        return Err("Zalo: el Bot API usa https://bot-api.zaloplatforms.com".into());
    }
    let http = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(40))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Zalo: no se pudo iniciar HTTP".to_string())?;
    Ok(Arc::new(Zalo {
        token: token.into(),
        origin: ORIGIN.into(),
        http,
        poll_lock: Mutex::new(()),
        state: Mutex::new(State {
            bot: String::new(),
            people: HashMap::new(),
            last_poll: None,
            sequence: 0,
        }),
        epoch: uuid::Uuid::new_v4().simple().to_string(),
    }))
}

impl Zalo {
    fn post(&self, method: &str, body: Value) -> Result<Value, String> {
        // The token is part of the documented URL; never display reqwest errors,
        // redirects or provider description strings which could expose that URL.
        let response = self
            .http
            .post(format!("{}/bot{}/{method}", self.origin, self.token))
            .json(&body)
            .send()
            .map_err(|_| "Zalo: no se pudo contactar con el Bot API".to_string())?;
        // Provider documents 408 as request timeout; an idle long poll is
        // retried by the runner rather than marking valid credentials invalid.
        if method == "getUpdates" && response.status().as_u16() == 408 {
            return Ok(Value::Null);
        }
        if !response.status().is_success() {
            return Err(format!("Zalo: HTTP {}", response.status().as_u16()));
        }
        let mut bytes = Vec::new();
        response
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Zalo: respuesta incompleta".to_string())?;
        if bytes.len() > 1024 * 1024 {
            return Err("Zalo: respuesta demasiado grande".into());
        }
        let v: Value =
            serde_json::from_slice(&bytes).map_err(|_| "Zalo: JSON inválido".to_string())?;
        if method == "getUpdates" && v["error_code"].as_i64() == Some(408) {
            return Ok(Value::Null);
        }
        if v["ok"].as_bool() != Some(true) {
            return Err(format!(
                "Zalo: Bot API rechazó la solicitud ({})",
                v["error_code"].as_i64().unwrap_or(0)
            ));
        }
        Ok(v["result"].clone())
    }

    fn poll(&self) -> Result<(), String> {
        let _poll = self
            .poll_lock
            .lock()
            .map_err(|_| "Zalo: sondeo bloqueado".to_string())?;
        {
            let s = self
                .state
                .lock()
                .map_err(|_| "Zalo: estado bloqueado".to_string())?;
            if s.last_poll
                .is_some_and(|t| t.elapsed() < Duration::from_secs(2))
            {
                return Ok(());
            }
        }
        let event = self.post("getUpdates", json!({"timeout": "30"}))?;
        let mut s = self
            .state
            .lock()
            .map_err(|_| "Zalo: estado bloqueado".to_string())?;
        s.last_poll = Some(Instant::now());
        self.dispatch(&mut s, &event);
        Ok(())
    }

    fn dispatch(&self, s: &mut State, event: &Value) {
        let m = &event["message"];
        let user = m["from"]["id"].as_str().unwrap_or("");
        let room = m["chat"]["id"].as_str().unwrap_or("");
        if !event["event_name"]
            .as_str()
            .is_some_and(|e| e.starts_with("message.") && e.ends_with(".received"))
            || m["chat"]["chat_type"].as_str() != Some("PRIVATE")
            || room != user
            || user == s.bot
            || m["from"]["is_bot"].as_bool() != Some(false)
        {
            return;
        }
        let Some(p) = s.people.get_mut(room) else {
            return;
        };
        let time = m["date"].as_u64().unwrap_or(0);
        if time < p.since {
            return;
        }
        let Some(key) = m["message_id"].as_str().filter(|k| !k.is_empty()) else {
            return;
        };
        if p.seen.iter().any(|old| old == key) {
            return;
        }
        p.seen.push_back(key.into());
        while p.seen.len() > MAX_PENDING * 2 {
            p.seen.pop_front();
        }
        if let Some(name) = m["from"]["display_name"].as_str().filter(|n| !n.is_empty()) {
            p.name = name.chars().take(255).collect();
        }
        let text = if let Some(text) = m["text"].as_str() {
            text.chars().take(64 * 1024).collect::<String>()
        } else {
            "[Adjunto de Zalo: este conector admite texto; envía su contenido como texto.]".into()
        };
        if text.is_empty() {
            return;
        }
        s.sequence += 1;
        if p.pending.len() == MAX_PENDING {
            p.overflow = true;
            p.pending.pop_front();
        }
        p.pending.push_back(Pending {
            id: json!({"epoch":self.epoch,"n":s.sequence,"time":time,"key":key}).to_string(),
            text,
        });
    }
}

impl DmClient for Zalo {
    fn restore_room(&self, room: &str, user: &str, cursor: &str) -> Result<(), String> {
        if room != user {
            return Err("Zalo: sala e identificador no coinciden".into());
        }
        self.open_dm(user)?;
        let cursor: Value = serde_json::from_str(cursor).unwrap_or(Value::Null);
        let mut s = self
            .state
            .lock()
            .map_err(|_| "Zalo: estado bloqueado".to_string())?;
        let p = s.people.get_mut(room).ok_or("Zalo: persona no vinculada")?;
        if let Some(time) = cursor["time"].as_u64() {
            p.since = time;
        }
        if let Some(key) = cursor["key"].as_str() {
            p.seen.push_back(key.into());
        }
        Ok(())
    }
    fn forget_room(&self, room: &str) {
        if let Ok(mut s) = self.state.lock() {
            s.people.remove(room);
        }
    }
    fn me(&self) -> Result<(String, String), String> {
        let me = self.post("getMe", json!({}))?;
        let id = me["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Zalo: el Bot API no devolvió la identidad")?;
        let name = me["account_name"].as_str().unwrap_or(id);
        let webhook = self.post("getWebhookInfo", json!({}))?;
        if webhook["url"].as_str().is_some_and(|s| !s.is_empty()) {
            return Err(
                "Zalo: hay un webhook activo; elimínalo en Zalo antes de usar el sondeo de Maquina"
                    .into(),
            );
        }
        self.state
            .lock()
            .map_err(|_| "Zalo: estado bloqueado".to_string())?
            .bot = id.into();
        Ok((id.into(), name.into()))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        if user.is_empty()
            || user.len() > 255
            || user.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("Zalo: identificador de persona inválido".into());
        }
        let mut s = self
            .state
            .lock()
            .map_err(|_| "Zalo: estado bloqueado".to_string())?;
        if user == s.bot {
            return Err("Zalo: el identificador pertenece al bot".into());
        }
        if !s.people.contains_key(user) && s.people.len() >= MAX_PEOPLE {
            return Err("Zalo: límite de personas alcanzado".into());
        }
        s.people.entry(user.into()).or_insert_with(|| Person {
            since: now_ms(),
            name: user.into(),
            pending: VecDeque::new(),
            seen: VecDeque::new(),
            overflow: false,
        });
        Ok(user.into())
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        Ok(self
            .state
            .lock()
            .map_err(|_| "Zalo: estado bloqueado".to_string())?
            .people
            .get(user)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| user.into()))
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        self.open_dm(room)?;
        let mut s = self
            .state
            .lock()
            .map_err(|_| "Zalo: estado bloqueado".to_string())?;
        let p = s.people.get_mut(room).ok_or("Zalo: persona no vinculada")?;
        p.pending.clear();
        p.overflow = false;
        p.since = now_ms();
        Ok(json!({"epoch":self.epoch,"n":s.sequence,"time":now_ms()}).to_string())
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        self.open_dm(room)?;
        self.poll()?;
        let mut s = self
            .state
            .lock()
            .map_err(|_| "Zalo: estado bloqueado".to_string())?;
        let p = s.people.get_mut(room).ok_or("Zalo: persona no vinculada")?;
        if p.overflow {
            p.overflow = false;
            return Err("Zalo: cola llena; se descartaron mensajes antiguos".into());
        }
        let cursor: Value = serde_json::from_str(after).unwrap_or(Value::Null);
        let n = if cursor["epoch"].as_str() == Some(self.epoch.as_str()) {
            cursor["n"].as_u64().unwrap_or(0)
        } else {
            0
        };
        p.pending.retain(|m| {
            serde_json::from_str::<Value>(&m.id)
                .ok()
                .and_then(|v| v["n"].as_u64())
                .unwrap_or(0)
                > n
        });
        Ok(p.pending
            .iter()
            .map(|m| DmMsg {
                id: m.id.clone(),
                author: room.into(),
                text: m.text.clone(),
                files: vec![],
            })
            .collect())
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        if !self
            .state
            .lock()
            .map_err(|_| "Zalo: estado bloqueado".to_string())?
            .people
            .contains_key(room)
        {
            return Err("Zalo: persona no vinculada".into());
        }
        for part in text.chars().collect::<Vec<_>>().chunks(2000) {
            self.post(
                "sendMessage",
                json!({"chat_id":room,"text":part.iter().collect::<String>()}),
            )?;
        }
        Ok(())
    }
    fn send_file(&self, _: &str, _: &Path, _: &str) -> Result<(), String> {
        Err("Zalo: envío de archivos locales todavía no disponible; envía texto".into())
    }
    fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("Zalo: descarga de adjuntos todavía no disponible".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn adapter() -> Zalo {
        Zalo {
            token: "fixture-token".into(),
            origin: ORIGIN.into(),
            http: reqwest::blocking::Client::new(),
            poll_lock: Mutex::new(()),
            epoch: "test".into(),
            state: Mutex::new(State {
                bot: "bot".into(),
                people: HashMap::new(),
                last_poll: None,
                sequence: 0,
            }),
        }
    }
    fn event(user: &str, key: &str) -> Value {
        json!({"event_name":"message.text.received","message":{"message_id":key,"date":now_ms()+1000,"message_type":"CHAT_TEXT",
            "from":{"id":user,"display_name":"Persona","is_bot":false},"chat":{"id":user,"chat_type":"PRIVATE"},"text":"Hola"}})
    }
    #[test]
    fn singleton_event_filters_unpaired_self_group_history_and_duplicates() {
        let c = adapter();
        c.open_dm("ana").unwrap();
        c.open_dm("bea").unwrap();
        let mut s = c.state.lock().unwrap();
        c.dispatch(&mut s, &event("ana", "a"));
        c.dispatch(&mut s, &event("bea", "b"));
        c.dispatch(&mut s, &event("ana", "a"));
        c.dispatch(&mut s, &event("unpaired", "u"));
        c.dispatch(&mut s, &event("bot", "self"));
        let mut old = event("ana", "old");
        old["message"]["date"] = json!(1);
        c.dispatch(&mut s, &old);
        let mut group = event("ana", "group");
        group["message"]["chat"]["chat_type"] = json!("GROUP");
        c.dispatch(&mut s, &group);
        assert_eq!(s.people["ana"].pending.len(), 1);
        assert_eq!(s.people["bea"].pending.len(), 1);
        assert_eq!(s.people.len(), 2);
        assert_eq!(s.people["ana"].name, "Persona");
    }
    #[test]
    fn restored_cursors_bounds_and_forgetting() {
        let c = adapter();
        c.restore_room("ana", "ana", &json!({"time":1,"key":"old"}).to_string())
            .unwrap();
        {
            let mut s = c.state.lock().unwrap();
            for i in 0..1000 {
                c.dispatch(&mut s, &event("ana", &i.to_string()));
            }
            assert_eq!(s.people["ana"].pending.len(), MAX_PENDING);
            assert_eq!(s.people["ana"].seen.len(), MAX_PENDING * 2);
            assert!(s.people["ana"].overflow);
        }
        c.forget_room("ana");
        assert!(c.send("ana", "Hola").is_err());
    }
    #[test]
    fn documented_poll_and_send_wire() {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for method in ["getUpdates", "sendMessage"] {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut block = [0; 4096];
                loop {
                    let n = socket.read(&mut block).unwrap();
                    assert_ne!(n, 0);
                    bytes.extend_from_slice(&block[..n]);
                    if let Some(end) = bytes.windows(4).position(|b| b == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                        let len: usize = headers
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length: "))
                            .unwrap()
                            .parse()
                            .unwrap();
                        if bytes.len() < end + 4 + len {
                            continue;
                        }
                        assert!(headers.starts_with(&format!(
                            "post /botfixture-token/{} ",
                            method.to_lowercase()
                        )));
                        let body: Value =
                            serde_json::from_slice(&bytes[end + 4..end + 4 + len]).unwrap();
                        let result = if method == "getUpdates" {
                            assert_eq!(body, json!({"timeout":"30"}));
                            event("ana", "fixture")
                        } else {
                            assert_eq!(body, json!({"chat_id":"ana","text":"Respuesta"}));
                            json!({"message_id":"sent","date":now_ms()})
                        };
                        let body = json!({"ok":true,"result":result}).to_string();
                        socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).as_bytes()).unwrap();
                        break;
                    }
                }
            }
        });
        let mut c = adapter();
        c.origin = format!("http://{address}");
        c.open_dm("ana").unwrap();
        let messages = c.fetch("ana", "").unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text, "Hola");
        c.send("ana", "Respuesta").unwrap();
        server.join().unwrap();
    }
}
