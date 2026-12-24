//! Messaging connections: talk to the bots from Telegram. Maquina connects to Telegram (long polling), so nothing is
//! exposed on this computer. Each Telegram chat is a thread of the receiving bot; its answers, questions and approval
//! requests go back to the chat, and the user's next message answers an open question.
//!
//! The bot answers only the people the user paired, with a short-lived code shown in Maquina. The bot token lives in
//! the system's credential store, never in a file.

use super::files::{self, Attachment};
use super::store::{self, now_ms, write_atomic, Message, MsgKind, Thread};
use super::{RequestView, Team};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const KEYRING_SERVICE: &str = "Maquina Bots";
const KEYRING_ID: &str = "telegram-bot-token";
const PAIR_TTL_MS: u64 = 10 * 60 * 1000;
/// Telegram refuses longer messages
const MAX_TEXT: usize = 4000;
const POLL_TIMEOUT_S: u64 = 25;

/// What Maquina sends to Telegram; a trait so the tests can stand in for the network.
pub trait Messenger: Send + Sync {
    fn send_text(&self, chat: i64, text: &str) -> Result<(), String>;
    fn send_file(&self, chat: i64, path: &Path, name: &str) -> Result<(), String>;
    fn send_photo(&self, chat: i64, png: &[u8], name: &str, caption: &str) -> Result<(), String>;
    fn typing(&self, _chat: i64) {}
    /// The bytes of a file the user sent
    fn download(&self, file_id: &str) -> Result<Vec<u8>, String>;
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub id: i64,
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub chat: i64,
    pub agent: String,
    pub thread: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    /// The bot that answers new chats
    pub agent: String,
    pub allowed: Vec<Person>,
    pub links: Vec<Link>,
    /// Where getUpdates goes on from
    pub offset: i64,
}

impl Default for Settings {
    fn default() -> Self {
        Self { enabled: false, agent: store::DIRECTOR_ID.into(), allowed: vec![], links: vec![], offset: 0 }
    }
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    pub settings: Settings,
    pub has_token: bool,
    pub connected: bool,
    pub bot_username: Option<String>,
    pub error: Option<String>,
    pub pairing_code: Option<String>,
    pub pairing_expires: Option<u64>,
}

/// The state of the Telegram connection, inside the team.
#[derive(Default)]
pub struct MessagingState {
    pub settings: Settings,
    pub messenger: Option<Arc<dyn Messenger>>,
    pub connected: bool,
    pub bot_username: Option<String>,
    pub error: Option<String>,
    pub pairing: Option<(String, u64)>,
    /// people that wrote without being paired, and when they were last told so
    pub told: HashMap<i64, u64>,
    /// a new generation stops the previous polling thread
    pub generation: Arc<AtomicU64>,
}

fn settings_file(paths: &store::Paths) -> std::path::PathBuf {
    paths.root.join("messaging.json")
}

pub(super) fn load(paths: &store::Paths) -> Settings {
    std::fs::read_to_string(settings_file(paths)).ok().and_then(|r| serde_json::from_str(&r).ok()).unwrap_or_default()
}

fn save(paths: &store::Paths, s: &Settings) {
    if let Ok(body) = serde_json::to_string_pretty(s) {
        let _ = write_atomic(&settings_file(paths), body.as_bytes());
    }
}

fn keyring() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_ID).map_err(|e| e.to_string())
}

pub fn read_token() -> Option<String> {
    keyring().ok()?.get_password().ok().filter(|t| !t.trim().is_empty())
}

/// Telegram's text limit: long answers go in several messages, cut at line ends when possible.
pub fn split_text(text: &str) -> Vec<String> {
    let mut out = vec![];
    let mut cur = String::new();
    for line in text.split_inclusive('\n') {
        if cur.chars().count() + line.chars().count() > MAX_TEXT && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
        if line.chars().count() > MAX_TEXT {
            let chars: Vec<char> = line.chars().collect();
            for c in chars.chunks(MAX_TEXT) {
                out.push(c.iter().collect());
            }
        } else {
            cur.push_str(line);
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur);
    }
    out
}

fn yes(text: &str) -> Option<bool> {
    let t = text.trim().trim_end_matches(['.', '!']).to_lowercase();
    match t.as_str() {
        "si" | "sí" | "s" | "yes" | "y" | "ok" | "vale" | "dale" | "permitir" | "adelante" => Some(true),
        "no" | "n" | "denegar" | "nope" => Some(false),
        _ => None,
    }
}

/* ---------- the real Telegram ---------- */

pub struct Telegram {
    token: String,
    http: reqwest::blocking::Client,
    api_root: String,
}

/// Publish once per connection; a rejected menu must not stop message delivery.
#[derive(Default)]
struct CommandMenu {
    registered: bool,
    retry_at: Option<Instant>,
    error: Option<String>,
}

impl CommandMenu {
    fn sync_if_due(&mut self, tg: &Telegram, now: Instant) {
        if self.registered || self.retry_at.is_some_and(|at| now < at) {
            return;
        }
        let result = (|| {
            tg.call_with_retry_after("setMyCommands", json!({ "commands": [
                { "command": "nuevo", "description": "Iniciar una conversación nueva" },
                { "command": "detener", "description": "Detener el trabajo de esta conversación" },
                { "command": "new", "description": "Iniciar una conversación nueva (alias de /nuevo)" },
                { "command": "stop", "description": "Detener el trabajo actual (alias de /detener)" }
            ] }))?;
            tg.call_with_retry_after("setChatMenuButton", json!({ "menu_button": { "type": "commands" } }))?;
            Ok::<_, (String, u64)>(())
        })();
        match result {
            Ok(()) => {
                self.registered = true;
                self.retry_at = None;
                self.error = None;
            }
            Err((error, retry_after)) => {
                // Bound retries even for network errors and honor Telegram's flood limit.
                self.retry_at = Some(Instant::now().max(now) + Duration::from_secs(retry_after.max(60)));
                self.error = Some(format!("No se pudo publicar el menú de comandos de Telegram: {error}"));
            }
        }
    }
}

impl Telegram {
    pub fn new(token: &str) -> Result<Self, String> {
        let http = reqwest::blocking::Client::builder().timeout(Duration::from_secs(POLL_TIMEOUT_S + 15)).build().map_err(|e| e.to_string())?;
        Ok(Self { token: token.trim().to_string(), http, api_root: "https://api.telegram.org".into() })
    }

    fn call(&self, method: &str, body: Value) -> Result<Value, String> {
        self.call_with_retry_after(method, body).map_err(|(error, _)| error)
    }

    fn call_with_retry_after(&self, method: &str, body: Value) -> Result<Value, (String, u64)> {
        let url = format!("{}/bot{}/{method}", self.api_root, self.token);
        let v: Value = self.http.post(url).json(&body).send()
            .map_err(|e| (format!("Sin conexión con Telegram: {}", e.without_url()), 0))?
            .json().map_err(|e| (e.to_string(), 0))?;
        if v["ok"].as_bool() == Some(true) {
            Ok(v["result"].clone())
        } else {
            Err((v["description"].as_str().unwrap_or("Telegram rechazó la petición").to_string(), v["parameters"]["retry_after"].as_u64().unwrap_or(0)))
        }
    }

    pub fn username(&self) -> Result<String, String> {
        Ok(self.call("getMe", json!({}))?["username"].as_str().unwrap_or("bot").to_string())
    }

    fn updates(&self, offset: i64) -> Result<Vec<Value>, String> {
        let r = self.call("getUpdates", json!({ "offset": offset, "timeout": POLL_TIMEOUT_S, "allowed_updates": ["message"] }))?;
        Ok(r.as_array().cloned().unwrap_or_default())
    }

    /// One binary upload; quote cards use `photo` so Telegram displays them in the conversation.
    fn upload(&self, method: &str, fields: &[(&str, &str)], file: (&str, &str, &str, &[u8])) -> Result<(), String> {
        let boundary = format!("maquina{}", uuid::Uuid::new_v4().simple());
        let mut body = Vec::new();
        for (key, value) in fields {
            body.extend(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{value}\r\n").as_bytes());
        }
        let (field, name, mime, bytes) = file;
        let safe = files::safe_name(name).replace('"', "");
        body.extend(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{safe}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes());
        body.extend(bytes);
        body.extend(format!("\r\n--{boundary}--\r\n").as_bytes());
        let url = format!("{}/bot{}/{method}", self.api_root, self.token);
        let v: Value = self.http.post(url)
            .header("Content-Type", format!("multipart/form-data; boundary={boundary}"))
            .body(body).send()
            .map_err(|e| format!("Sin conexión con Telegram: {}", e.without_url()))?
            .json().map_err(|e| e.to_string())?;
        if v["ok"].as_bool() == Some(true) {
            Ok(())
        } else {
            Err(v["description"].as_str().unwrap_or("Telegram rechazó el archivo").to_string())
        }
    }
}

impl Messenger for Telegram {
    fn send_text(&self, chat: i64, text: &str) -> Result<(), String> {
        for part in split_text(text) {
            self.call("sendMessage", json!({ "chat_id": chat, "text": part }))?;
        }
        Ok(())
    }

    fn send_file(&self, chat: i64, path: &Path, name: &str) -> Result<(), String> {
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        self.upload("sendDocument", &[("chat_id", &chat.to_string())], ("document", name, "application/octet-stream", &bytes))
    }

    fn send_photo(&self, chat: i64, png: &[u8], name: &str, caption: &str) -> Result<(), String> {
        self.upload("sendPhoto", &[("chat_id", &chat.to_string()), ("caption", caption)], ("photo", name, "image/png", png))
    }

    fn typing(&self, chat: i64) {
        let _ = self.call("sendChatAction", json!({ "chat_id": chat, "action": "typing" }));
    }

    fn download(&self, file_id: &str) -> Result<Vec<u8>, String> {
        let f = self.call("getFile", json!({ "file_id": file_id }))?;
        let path = f["file_path"].as_str().ok_or("Telegram no dio el archivo")?;
        let url = format!("https://api.telegram.org/file/bot{}/{path}", self.token);
        let r = self.http.get(url).send().map_err(|e| format!("Sin conexión con Telegram: {}", e.without_url()))?;
        Ok(r.bytes().map_err(|e| e.to_string())?.to_vec())
    }
}

/* ---------- the team side ---------- */

impl Team {
    fn messaging_changed(&self) {
        (self.emit)("team-messaging-changed", Value::Null);
    }

    pub fn messaging_status(&self) -> Status {
        let d = self.data.lock();
        let m = &d.messaging;
        let pairing = m.pairing.clone().filter(|(_, exp)| *exp > now_ms());
        Status {
            settings: m.settings.clone(),
            has_token: read_token().is_some(),
            connected: m.connected,
            bot_username: m.bot_username.clone(),
            error: m.error.clone(),
            pairing_code: pairing.as_ref().map(|p| p.0.clone()),
            pairing_expires: pairing.map(|p| p.1),
        }
    }

    /// Saves the connection's settings; a new token goes to the credential store. Restarts the polling.
    pub fn messaging_save(self: &Arc<Self>, token: Option<String>, agent: String, enabled: bool) -> Result<Status, String> {
        if !self.data.lock().profiles.iter().any(|p| p.id == agent) {
            return Err("No existe ese bot".into());
        }
        if let Some(t) = token.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
            // a token looks like 123456:ABC… and must work before it is kept
            if !t.contains(':') || t.len() > 200 || t.chars().any(char::is_whitespace) {
                return Err("Ese no parece un token de bot de Telegram (123456789:ABC…)".into());
            }
            Telegram::new(&t)?.username().map_err(|e| format!("Telegram no aceptó el token: {e}"))?;
            keyring()?.set_password(&t).map_err(|e| e.to_string())?;
        }
        {
            let mut d = self.data.lock();
            d.messaging.settings.agent = agent;
            d.messaging.settings.enabled = enabled;
            save(&self.paths, &d.messaging.settings);
        }
        self.messaging_start();
        Ok(self.messaging_status())
    }

    /// Forgets the token and stops.
    pub fn messaging_disconnect(&self) -> Result<(), String> {
        if let Ok(k) = keyring() {
            let _ = k.delete_credential();
        }
        {
            let mut d = self.data.lock();
            d.messaging.settings.enabled = false;
            d.messaging.generation.fetch_add(1, Ordering::SeqCst);
            d.messaging.messenger = None;
            d.messaging.connected = false;
            d.messaging.bot_username = None;
            save(&self.paths, &d.messaging.settings);
        }
        self.messaging_changed();
        Ok(())
    }

    /// A six-digit code that pairs the next person who sends it, for ten minutes.
    pub fn messaging_pair(&self) -> String {
        let n = u32::from_str_radix(&uuid::Uuid::new_v4().simple().to_string()[..8], 16).unwrap_or(0) % 1_000_000;
        let code = format!("{n:06}");
        self.data.lock().messaging.pairing = Some((code.clone(), now_ms() + PAIR_TTL_MS));
        self.messaging_changed();
        code
    }

    pub fn messaging_forget(&self, person: i64) {
        let mut d = self.data.lock();
        d.messaging.settings.allowed.retain(|p| p.id != person);
        save(&self.paths, &d.messaging.settings);
        drop(d);
        self.messaging_changed();
    }

    /// Starts (or restarts) the polling thread when the connection is on and has a token.
    pub fn messaging_start(self: &Arc<Self>) {
        let generation = {
            let mut d = self.data.lock();
            let g = d.messaging.generation.fetch_add(1, Ordering::SeqCst) + 1;
            d.messaging.connected = false;
            if !d.messaging.settings.enabled {
                d.messaging.messenger = None;
                drop(d);
                self.messaging_changed();
                return;
            }
            g
        };
        let Some(token) = read_token() else {
            self.data.lock().messaging.error = Some("Falta el token del bot".into());
            self.messaging_changed();
            return;
        };
        let team = self.clone();
        std::thread::spawn(move || team.poll(token, generation));
    }

    fn poll(self: Arc<Self>, token: String, generation: u64) {
        let live = |t: &Team| t.data.lock().messaging.generation.load(Ordering::SeqCst) == generation && !t.data.lock().closing;
        let tg = match Telegram::new(&token) {
            Ok(t) => Arc::new(t),
            Err(e) => {
                self.data.lock().messaging.error = Some(e);
                self.messaging_changed();
                return;
            }
        };
        let mut backoff = 2;
        let mut menu = CommandMenu::default();
        while live(&self) {
            menu.sync_if_due(&tg, Instant::now());
            if !live(&self) {
                return;
            }
            let offset = self.data.lock().messaging.settings.offset;
            match tg.updates(offset) {
                Ok(updates) => {
                    backoff = 2;
                    let fresh = {
                        let mut d = self.data.lock();
                        let was = d.messaging.connected;
                        let error_changed = d.messaging.error != menu.error;
                        d.messaging.connected = true;
                        d.messaging.error = menu.error.clone();
                        d.messaging.messenger = Some(tg.clone());
                        !was || error_changed
                    };
                    if fresh {
                        let name = tg.username().ok();
                        self.data.lock().messaging.bot_username = name;
                        self.messaging_changed();
                    }
                    for u in updates {
                        if !live(&self) {
                            return;
                        }
                        let id = u["update_id"].as_i64().unwrap_or(0);
                        {
                            let mut d = self.data.lock();
                            d.messaging.settings.offset = d.messaging.settings.offset.max(id + 1);
                            save(&self.paths, &d.messaging.settings);
                        }
                        self.messaging_incoming(&u["message"]);
                    }
                }
                Err(e) => {
                    {
                        let mut d = self.data.lock();
                        d.messaging.connected = false;
                        d.messaging.error = Some(e);
                    }
                    self.messaging_changed();
                    std::thread::sleep(Duration::from_secs(backoff));
                    backoff = (backoff * 2).min(60);
                }
            }
        }
    }

    fn messenger(&self) -> Option<Arc<dyn Messenger>> {
        self.data.lock().messaging.messenger.clone()
    }

    fn say(&self, chat: i64, text: &str) {
        if let Some(m) = self.messenger() {
            let _ = m.send_text(chat, text);
        }
    }

    /// One message from Telegram.
    pub fn messaging_incoming(self: &Arc<Self>, m: &Value) {
        // only private chats with a person
        if m["chat"]["type"].as_str() != Some("private") {
            return;
        }
        let chat = m["chat"]["id"].as_i64().unwrap_or(0);
        let from = m["from"]["id"].as_i64().unwrap_or(0);
        let name = m["from"]["first_name"].as_str().or_else(|| m["from"]["username"].as_str()).unwrap_or("Telegram").to_string();
        let text = m["text"].as_str().or_else(|| m["caption"].as_str()).unwrap_or("").trim().to_string();

        let allowed = self.data.lock().messaging.settings.allowed.iter().any(|p| p.id == from);
        if !allowed {
            let code = text.trim_start_matches("/start").trim();
            let pairing = self.data.lock().messaging.pairing.clone().filter(|(_, exp)| *exp > now_ms());
            if let Some((_, _)) = pairing.filter(|(c, _)| !code.is_empty() && c == code) {
                {
                    let mut d = self.data.lock();
                    d.messaging.pairing = None;
                    d.messaging.settings.allowed.push(Person { id: from, name: name.clone() });
                    save(&self.paths, &d.messaging.settings);
                }
                let bot = self.messaging_agent_name();
                self.say(chat, &format!("Vinculado. Escribe lo que necesites y te contesta {bot}. /nuevo empieza una conversación nueva, /detener para lo que esté haciendo."));
                self.messaging_changed();
            } else {
                // tell a stranger once an hour at most, and nothing else
                let now = now_ms();
                let tell = {
                    let mut d = self.data.lock();
                    let last = d.messaging.told.get(&from).copied().unwrap_or(0);
                    if now - last > 60 * 60 * 1000 {
                        d.messaging.told.insert(from, now);
                        true
                    } else {
                        false
                    }
                };
                if tell {
                    self.say(chat, "Este bot es privado. Para usarlo, genera un código en Maquina (Bots → Conexiones) y envíamelo aquí.");
                }
            }
            return;
        }

        let (agent, thread) = match self.messaging_link(chat, &name) {
            Ok(x) => x,
            Err(e) => {
                self.say(chat, &format!("No pude abrir la conversación: {e}"));
                return;
            }
        };
        // photos and documents go to the bot's folder
        let mut attachments: Vec<Attachment> = vec![];
        let file = m["document"]["file_id"].as_str().map(|id| (id.to_string(), m["document"]["file_name"].as_str().unwrap_or("archivo").to_string())).or_else(|| {
            m["photo"].as_array().and_then(|p| p.last()).and_then(|p| p["file_id"].as_str()).map(|id| (id.to_string(), format!("foto-{}.jpg", now_ms())))
        });
        if let (Some((id, fname)), Some(ms)) = (file, self.messenger()) {
            match ms.download(&id).and_then(|bytes| self.upload("agent", &agent, &fname, &files::b64_encode(&bytes))) {
                Ok(a) => attachments.push(a),
                Err(e) => self.say(chat, &format!("No pude guardar el archivo: {e}")),
            }
        }
        if let Some(ms) = self.messenger() {
            ms.typing(chat);
        }
        self.external_message(External { platform: "telegram".into(), chat, room: String::new() }, &agent, &thread, text, attachments);
    }

    /// What every platform does with a message of a paired person: a command, the answer to an open question of the
    /// conversation, or a new message for the bot.
    pub(super) fn external_message(self: &Arc<Self>, ext: External, agent: &str, thread: &str, text: String, attachments: Vec<Attachment>) {
        match text.as_str() {
            "/nuevo" | "/new" => {
                let r = self.new_session(agent, thread);
                self.external_say(&ext, if r.is_ok() { "Conversación nueva." } else { "Espera a que termine lo que está haciendo." });
                return;
            }
            "/detener" | "/stop" => {
                self.stop(agent, Some(thread));
                self.external_say(&ext, "Detenido.");
                return;
            }
            _ => {}
        }
        // an open question or approval of this conversation takes the message as its answer
        let open = self.data.lock().requests.iter().find(|r| r.view.agent_id == agent && r.view.thread == thread).map(|r| r.view.clone());
        if let Some(req) = open {
            let answer = if req.kind == "approve" {
                match yes(&text) {
                    Some(b) => json!({ "allow": b }),
                    None => {
                        self.external_say(&ext, "Responde «sí» o «no».");
                        return;
                    }
                }
            } else {
                json!({ "text": text })
            };
            if self.answer(&req.id, answer).is_ok() {
                return;
            }
        }
        if text.is_empty() && attachments.is_empty() {
            return;
        }
        let body = if text.is_empty() { "(archivos adjuntos)".to_string() } else { text };
        let mut msg = Message::new(agent, "user", agent, MsgKind::In, body).in_thread(thread);
        msg.attachments = attachments;
        msg.external = Some(ext.clone());
        if let Err(e) = self.deliver(msg) {
            self.external_say(&ext, &format!("No pude entregar el mensaje: {e}"));
        }
    }

    /// A short message to the conversation, on its own platform
    pub(super) fn external_say(&self, ext: &External, text: &str) {
        if ext.platform == "telegram" {
            self.say(ext.chat, text);
        } else {
            self.dm_say(&ext.platform, &ext.room, text);
        }
    }

    fn messaging_agent_name(&self) -> String {
        let d = self.data.lock();
        d.profiles.iter().find(|p| p.id == d.messaging.settings.agent).map(|p| p.name.clone()).unwrap_or_else(|| "el bot".into())
    }

    /// The thread a Telegram chat talks in, made the first time (and made again if it was deleted).
    fn messaging_link(&self, chat: i64, name: &str) -> Result<(String, String), String> {
        let mut d = self.data.lock();
        let agent = d.messaging.settings.agent.clone();
        if !d.profiles.iter().any(|p| p.id == agent) {
            return Err("el bot de Telegram ya no existe".into());
        }
        let existing = d.messaging.settings.links.iter().find(|l| l.chat == chat && l.agent == agent).map(|l| l.thread.clone());
        let list = d.threads.entry(agent.clone()).or_default();
        if let Some(t) = existing.as_ref().and_then(|t| list.iter_mut().find(|x| &x.id == t)) {
            t.archived = false;
            let id = t.id.clone();
            let list = list.clone();
            self.paths.save_threads(&agent, &list)?;
            return Ok((agent, id));
        }
        let now = now_ms();
        let t = Thread { id: store::new_thread_id(), title: format!("Telegram · {name}"), title_source: "agent".into(), created_at: now, updated_at: now, read_at: now, started_by: "telegram".into(), ..Thread::default() };
        list.push(t.clone());
        let list = list.clone();
        self.paths.save_threads(&agent, &list)?;
        d.messaging.settings.links.retain(|l| !(l.chat == chat && l.agent == agent));
        d.messaging.settings.links.push(Link { chat, agent: agent.clone(), thread: t.id.clone() });
        save(&self.paths, &d.messaging.settings);
        drop(d);
        self.changed();
        Ok((agent, t.id))
    }

    /// The answer of a turn that came from outside goes back to its conversation, with the files the bot attached.
    pub(super) fn messaging_reply(&self, x: &External, text: &str, files: &[Attachment]) {
        if x.platform != "telegram" {
            self.dm_reply(x, text, files);
            return;
        }
        let Some(ms) = self.messenger() else { return };
        let chat = x.chat;
        let text = text.to_string();
        let files = files.to_vec();
        std::thread::spawn(move || {
            let _ = ms.send_text(chat, &text);
            for f in files {
                if let Some(quote) = &f.market_quote {
                    let caption = format!("{} ({}) · {}\n{}", quote.name, quote.symbol, quote.source, quote.source_url);
                    let result = super::market_image::render_png(quote).and_then(|png| {
                        ms.send_photo(chat, &png, &format!("{}.png", files::safe_name(&quote.symbol)), &caption)
                    });
                    if let Err(e) = result {
                        let _ = ms.send_text(chat, &format!("No pude enviar la imagen de {}: {e}\n{} {} · {}\n{}", quote.symbol, quote.price, quote.currency, quote.source, quote.source_url));
                    }
                    continue;
                }
                if let Err(e) = ms.send_file(chat, Path::new(&f.path), &f.name) {
                    let _ = ms.send_text(chat, &format!("(No pude enviar «{}»: {e})", f.name));
                }
            }
        });
    }

    /// A question or approval of a conversation that comes from outside is asked there too.
    pub(super) fn messaging_request(&self, req: &RequestView) {
        let ext = {
            let d = self.data.lock();
            d.messaging
                .settings
                .links
                .iter()
                .find(|l| l.agent == req.agent_id && l.thread == req.thread)
                .map(|l| External { platform: "telegram".into(), chat: l.chat, room: String::new() })
        }
        .or_else(|| self.dm_link_for(&req.agent_id, &req.thread));
        let Some(ext) = ext else { return };
        let text = if req.kind == "approve" {
            let input = req.input.as_ref().map(|v| v.to_string()).unwrap_or_default();
            format!("{}\n{}\n\n¿Lo permito? Responde «sí» o «no».", req.question, input.chars().take(600).collect::<String>())
        } else if req.options.is_empty() {
            req.question.clone()
        } else {
            format!("{}\n\nOpciones: {}", req.question, req.options.join(" · "))
        };
        self.external_say(&ext, &text);
    }
}

/// Where a message came from outside Maquina, so its answer goes back there
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct External {
    pub platform: String,
    /// Telegram's chat id
    #[serde(default)]
    pub chat: i64,
    /// The DM channel of Discord or Slack
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub room: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::{Read, Write}, net::TcpListener, sync::Mutex, thread, time::Instant};

    fn telegram_server(responses: Vec<Value>) -> (Telegram, Arc<Mutex<Vec<(String, Value)>>>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut tg = Telegram::new("123:test-token").unwrap();
        tg.api_root = format!("http://{}", listener.local_addr().unwrap());
        tg.http = reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
        let seen = Arc::new(Mutex::new(vec![]));
        let captured = seen.clone();
        let handle = thread::spawn(move || {
            for response in responses {
                let start = Instant::now();
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && start.elapsed() < Duration::from_secs(8) => thread::sleep(Duration::from_millis(5)),
                        Err(e) => panic!("Expected Telegram API request: {e}"),
                    }
                };
                // on Windows the connection inherits the listener's non-blocking mode
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = vec![];
                let mut buffer = [0; 4096];
                let header_end = loop {
                    let n = stream.read(&mut buffer).unwrap();
                    assert!(n > 0, "Incomplete Telegram request");
                    request.extend_from_slice(&buffer[..n]);
                    if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let len = headers.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok())).unwrap_or(0);
                        if request.len() >= end + 4 + len { break end; }
                    }
                };
                let path = String::from_utf8_lossy(&request[..header_end]).split_whitespace().nth(1).unwrap().to_string();
                let body = serde_json::from_slice(&request[header_end + 4..])
                    .unwrap_or_else(|_| json!({"multipart": files::b64_encode(&request[header_end + 4..])}));
                captured.lock().unwrap().push((path, body));
                let body = response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        (tg, seen, handle)
    }

    #[test]
    fn telegram_menu_publishes_supported_commands_and_enables_the_commands_button_once() {
        let (tg, seen, server) = telegram_server(vec![json!({"ok": true, "result": true}); 2]);
        let mut menu = CommandMenu::default();
        let now = Instant::now();
        menu.sync_if_due(&tg, now);
        server.join().unwrap();
        assert!(menu.error.is_none());
        menu.sync_if_due(&tg, now + Duration::from_secs(120));
        let requests = seen.lock().unwrap();
        assert_eq!(requests.len(), 2, "Successful registration is not repeated on each poll");
        assert_eq!(requests[0].0, "/bot123:test-token/setMyCommands");
        let commands = requests[0].1["commands"].as_array().unwrap();
        let names: Vec<_> = commands.iter().map(|c| c["command"].as_str().unwrap()).collect();
        assert_eq!(names, ["nuevo", "detener", "new", "stop"]);
        assert!(commands.iter().all(|c| !c["description"].as_str().unwrap().is_empty()));
        assert_eq!(requests[1], ("/bot123:test-token/setChatMenuButton".into(), json!({"menu_button": {"type": "commands"}})));
    }

    #[test]
    fn telegram_menu_retries_rejections_without_flooding_the_api_and_clears_the_error() {
        let (tg, seen, server) = telegram_server(vec![
            json!({"ok": false, "description": "Too Many Requests: retry later", "parameters": {"retry_after": 90}}),
            json!({"ok": true, "result": true}), json!({"ok": true, "result": true}),
        ]);
        let mut menu = CommandMenu::default();
        let now = Instant::now();
        menu.sync_if_due(&tg, now);
        assert!(menu.error.as_ref().unwrap().contains("menú"));
        menu.sync_if_due(&tg, now + Duration::from_secs(60));
        assert_eq!(seen.lock().unwrap().len(), 1, "Respect Telegram's retry_after");
        menu.sync_if_due(&tg, now + Duration::from_secs(91));
        server.join().unwrap();
        assert!(menu.error.is_none());
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[test]
    fn telegram_menu_retries_when_the_menu_button_cannot_be_set() {
        let (tg, seen, server) = telegram_server(vec![
            json!({"ok": true, "result": true}), json!({"ok": false, "description": "Temporary failure"}),
            json!({"ok": true, "result": true}), json!({"ok": true, "result": true}),
        ]);
        let mut menu = CommandMenu::default();
        let now = Instant::now();
        menu.sync_if_due(&tg, now);
        assert!(menu.error.is_some());
        menu.sync_if_due(&tg, now + Duration::from_secs(61));
        server.join().unwrap();
        assert!(menu.error.is_none());
        assert_eq!(seen.lock().unwrap().len(), 4);
    }

    #[test]
    fn telegram_photo_upload_preserves_png_bytes_and_source_caption() {
        let (tg, seen, server) = telegram_server(vec![json!({"ok": true, "result": {"message_id": 17}})]);
        let image = b"\x89PNG\r\n\x1a\n\0\x01\x02\xff";
        tg.send_photo(9, image, "BTC-USD.png", "Bitcoin · Yahoo Finance\nhttps://finance.yahoo.com/quote/BTC-USD/").unwrap();
        server.join().unwrap();
        let requests = seen.lock().unwrap();
        assert_eq!(requests[0].0, "/bot123:test-token/sendPhoto");
        let body = files::b64_decode(requests[0].1["multipart"].as_str().unwrap()).unwrap();
        assert!(body.windows(image.len()).any(|part| part == image));
        let text = String::from_utf8_lossy(&body);
        for part in ["name=\"photo\"; filename=\"BTC-USD.png\"", "Content-Type: image/png", "name=\"chat_id\"\r\n\r\n9", "Yahoo Finance", "https://finance.yahoo.com/quote/BTC-USD/"] {
            assert!(text.contains(part), "Missing {part}");
        }
        assert!(!text.contains("name=\"document\""));
    }

    #[test]
    fn telegram_documents_still_upload_and_photo_rejections_are_reported() {
        let (tg, seen, server) = telegram_server(vec![json!({"ok": true, "result": true}), json!({"ok": false, "description": "Photo rejected"})]);
        let folder = std::env::temp_dir().join(format!("maquina-telegram-upload-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("report.txt");
        std::fs::write(&path, "informe").unwrap();
        tg.send_file(9, &path, "report.txt").unwrap();
        assert_eq!(tg.send_photo(9, b"png", "quote.png", "cotización"), Err("Photo rejected".into()));
        server.join().unwrap();
        let requests = seen.lock().unwrap();
        assert_eq!(requests[0].0, "/bot123:test-token/sendDocument");
        let body = files::b64_decode(requests[0].1["multipart"].as_str().unwrap()).unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"document\"; filename=\"report.txt\"") && text.contains("informe"));
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(folder).unwrap();
    }

    #[test]
    fn long_answers_are_split_for_telegram() {
        let text = "linea\n".repeat(1_500);
        let parts = split_text(&text);
        assert!(parts.len() >= 2 && parts.iter().all(|p| p.chars().count() <= MAX_TEXT));
        assert_eq!(parts.concat(), text);
        assert_eq!(split_text(&"x".repeat(9_000)).len(), 3);
    }

    #[test]
    fn yes_and_no() {
        assert_eq!(yes("Sí."), Some(true));
        assert_eq!(yes("no"), Some(false));
        assert_eq!(yes("quizá"), None);
    }
}
