//! Discord and Slack: the bots talk to paired people in direct messages. Maquina reads those DMs every few seconds
//! with each platform's web API (no WebSocket, no open port), so it only ever sees the conversations it opened with
//! the people the user added by their user id. Each person is a thread of the chosen bot; commands, questions and
//! approvals work as on Telegram (`external_message`).

use super::files::{self, Attachment};
use super::messaging::{split_text, External};
use super::store::{self, now_ms, write_atomic, Thread};
use super::Team;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub const PLATFORMS: &[&str] = &["discord", "slack", "matrix", "mattermost", "nextcloud-talk", "signal", "imessage", "wechat", "clickclack", "zalo", "whatsapp", "line", "sms", "irc", "twitch", "nostr", "google-chat", "feishu", "lark", "synology-chat"];
const KEYRING_SERVICE: &str = "Maquina Bots";
const POLL_EVERY: Duration = Duration::from_secs(3);

pub struct DmMsg {
    pub id: String,
    pub author: String,
    pub text: String,
    /// (url, file name)
    pub files: Vec<(String, String)>,
}

/// One platform's web API; a trait so the tests can stand in for the network.
pub trait DmClient: Send + Sync {
    fn webhook_enabled(&self) -> bool { false }
    fn webhook(&self, _method:&str, _query:&str, _headers:&[(String,String)], _body:&[u8]) -> super::dm_ingress::WebhookResponse { super::dm_ingress::WebhookResponse::json(404,"{}") }
    fn ready(&self) -> bool { true }
    /// Restore every paired conversation before a transport starts consuming a global inbox.
    fn restore_room(&self, _room: &str, _user: &str, _cursor: &str) -> Result<(), String> { Ok(()) }
    fn forget_room(&self, _room: &str) {}
    /// (bot user id, bot name)
    fn me(&self) -> Result<(String, String), String>;
    fn open_dm(&self, user: &str) -> Result<String, String>;
    fn user_name(&self, user: &str) -> Result<String, String>;
    /// Messages after `after`, oldest first
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String>;
    /// The cursor of the newest message, so pairing does not replay old ones
    fn latest(&self, room: &str) -> Result<String, String>;
    fn send(&self, room: &str, text: &str) -> Result<(), String>;
    fn send_file(&self, room: &str, path: &Path, name: &str) -> Result<(), String>;
    fn download(&self, url: &str) -> Result<Vec<u8>, String>;
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DmPerson {
    pub id: String,
    pub name: String,
    /// The DM channel with them
    pub room: String,
    pub thread: String,
    /// The last message read
    pub cursor: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DmSettings {
    pub enabled: bool,
    pub agent: String,
    pub people: Vec<DmPerson>,
    pub connection: DmConnection,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DmConnection {
    pub endpoint: String,
    pub account: String,
    pub options: HashMap<String,String>,
}

impl Default for DmSettings {
    fn default() -> Self {
        Self { enabled: false, agent: store::DIRECTOR_ID.into(), people: vec![], connection: DmConnection::default() }
    }
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DmStatus {
    pub enabled: bool,
    pub agent: String,
    pub people: Vec<DmPerson>,
    pub has_token: bool,
    pub connected: bool,
    pub bot_name: Option<String>,
    pub error: Option<String>,
    pub connection: DmConnection,
    pub local_webhook_url: Option<String>,
}

#[derive(Default)]
pub struct DmState {
    pub settings: HashMap<String, DmSettings>,
    pub clients: HashMap<String, Arc<dyn DmClient>>,
    pub connected: HashMap<String, bool>,
    pub bot_name: HashMap<String, String>,
    pub errors: HashMap<String, String>,
    pub generation: HashMap<String, Arc<AtomicU64>>,
    pub gates: HashMap<String,Arc<parking_lot::Mutex<()>>>,
}

fn file(paths: &store::Paths) -> std::path::PathBuf {
    paths.root.join("dm.json")
}

pub(super) fn load(paths: &store::Paths) -> HashMap<String, DmSettings> {
    std::fs::read_to_string(file(paths)).ok().and_then(|r| serde_json::from_str(&r).ok()).unwrap_or_default()
}

fn save(paths: &store::Paths, s: &HashMap<String, DmSettings>) {
    if let Ok(body) = serde_json::to_string_pretty(s) {
        let _ = write_atomic(&file(paths), body.as_bytes());
    }
}

fn keyring(platform: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("{platform}-bot-token")).map_err(|e| e.to_string())
}

fn read_token(platform: &str) -> Option<String> {
    keyring(platform).ok()?.get_password().ok().filter(|t| !t.trim().is_empty())
}

fn check_platform(p: &str) -> Result<(), String> {
    if PLATFORMS.contains(&p) {
        Ok(())
    } else {
        Err(format!("Plataforma desconocida: {p}"))
    }
}

/// A user id as each platform writes it
pub fn valid_user(platform: &str, id: &str) -> bool {
    match platform {
        "discord" => (15..=21).contains(&id.len()) && id.chars().all(|c| c.is_ascii_digit()),
        "slack" => (8..=15).contains(&id.len()) && (id.starts_with('U') || id.starts_with('W')) && id.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()),
        "matrix" => id.starts_with('@') && id.split_once(':').is_some_and(|(local, host)| local.len() > 1 && !host.is_empty()) && id.len() <= 255 && !id.chars().any(|c| c.is_whitespace() || c.is_control()),
        "mattermost" => id.len() == 26 && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()),
        "nextcloud-talk" => !id.is_empty() && id.len() <= 255 && !id.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\')) && id != "." && id != "..",
        "signal" => id.starts_with('+') && (8..=16).contains(&id.len()) && id[1..].bytes().all(|b|b.is_ascii_digit()),
        "imessage" => !id.chars().any(|c|c.is_whitespace() || c.is_control() || matches!(c,'/'|'\\')) && ((id.starts_with('+') && (8..=16).contains(&id.len()) && id[1..].bytes().all(|b|b.is_ascii_digit())) || (id.len()<=254 && id.split_once('@').is_some_and(|(local,host)|!local.is_empty() && host.contains('.') && !host.ends_with('.')))),
        "wechat" => !id.is_empty() && id.len() <= 512 && !id.chars().any(|c|c.is_whitespace() || c.is_control() || matches!(c,'/'|'\\'|'?'|'#')),
        "clickclack" => id.starts_with("usr_") && id.len()>4 && id.len()<=255 && id.bytes().all(|b|b.is_ascii_alphanumeric() || b==b'_' || b==b'-'),
        "zalo" => !id.is_empty() && id.len()<=128 && id.bytes().all(|b|b.is_ascii_alphanumeric() || b==b'_' || b==b'-'),
        "whatsapp" => (8..=15).contains(&id.len()) && id.bytes().all(|b|b.is_ascii_digit()),
        "line" => id.len()==33 && id.starts_with('U') && id[1..].bytes().all(|b|b.is_ascii_hexdigit()),
        "sms" => id.starts_with('+') && (8..=16).contains(&id.len()) && id[1..].bytes().all(|b|b.is_ascii_digit()),
        "irc"|"twitch" => super::dm_irc::valid_user(platform,id),
        "nostr" => super::dm_nostr::canonical_user(id).is_ok(),
        "google-chat" => id.strip_prefix("users/").is_some_and(|id|!id.is_empty() && id.bytes().all(|b|b.is_ascii_digit())),
        "feishu"|"lark" => id.starts_with("ou_") && id.len()>3 && id.len()<=255 && id.bytes().all(|b|b.is_ascii_alphanumeric() || b==b'_' || b==b'-'),
        "synology-chat" => !id.is_empty() && id.len()<=20 && id.bytes().all(|b|b.is_ascii_digit()),
        _ => false,
    }
}

pub fn client(platform: &str, token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    let http = reqwest::blocking::Client::builder().timeout(Duration::from_secs(30)).build().map_err(|e| e.to_string())?;
    Ok(match platform {
        "discord" => Arc::new(Discord { token: token.trim().into(), http }),
        "slack" => Arc::new(Slack { token: token.trim().into(), http }),
        "signal" => return super::dm_signal::client(token,connection),
        "imessage" => return super::dm_imessage::client(token,connection),
        "wechat" => return super::dm_wechat::client(token,connection),
        "clickclack" => return super::dm_clickclack::client(token,connection),
        "zalo" => return super::dm_zalo::client(token,connection),
        "whatsapp" | "line" | "sms" => return super::dm_webhook_providers::client(platform,token,connection),
        "irc" | "twitch" => return super::dm_irc::client(platform,token,connection),
        "nostr" => return super::dm_nostr::client(token,connection),
        "google-chat"|"feishu"|"lark"|"synology-chat" => return super::dm_enterprise::client(platform,token,connection),
        _ => return super::dm_http::client(platform, token, connection),
    })
}

fn net(e: reqwest::Error) -> String {
    format!("Sin conexión: {}", e.without_url())
}

/* ---------- Discord ---------- */

struct Discord {
    token: String,
    http: reqwest::blocking::Client,
}

impl Discord {
    fn req(&self, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value, String> {
        let mut r = self.http.request(method, format!("https://discord.com/api/v10{path}")).header("Authorization", format!("Bot {}", self.token));
        if let Some(b) = body {
            r = r.json(&b);
        }
        let res = r.send().map_err(net)?;
        let status = res.status();
        let v: Value = res.json().unwrap_or(Value::Null);
        if status.is_success() {
            Ok(v)
        } else {
            Err(format!("Discord: {}", v["message"].as_str().unwrap_or(status.as_str())))
        }
    }
}

impl DmClient for Discord {
    fn me(&self) -> Result<(String, String), String> {
        let v = self.req(reqwest::Method::GET, "/users/@me", None)?;
        Ok((v["id"].as_str().unwrap_or("").into(), v["username"].as_str().unwrap_or("bot").into()))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        let v = self.req(reqwest::Method::POST, "/users/@me/channels", Some(json!({ "recipient_id": user })))?;
        v["id"].as_str().map(str::to_string).ok_or_else(|| "Discord no abrió el mensaje directo".into())
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        let v = self.req(reqwest::Method::GET, &format!("/users/{user}"), None)?;
        Ok(v["global_name"].as_str().or_else(|| v["username"].as_str()).unwrap_or(user).to_string())
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let v = self.req(reqwest::Method::GET, &format!("/channels/{room}/messages?after={}&limit=50", if after.is_empty() { "0" } else { after }), None)?;
        let mut out: Vec<DmMsg> = v
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| DmMsg {
                id: m["id"].as_str().unwrap_or("").into(),
                author: m["author"]["id"].as_str().unwrap_or("").into(),
                text: m["content"].as_str().unwrap_or("").into(),
                files: m["attachments"].as_array().into_iter().flatten().filter_map(|a| Some((a["url"].as_str()?.to_string(), a["filename"].as_str().unwrap_or("archivo").to_string()))).collect(),
            })
            .collect();
        // Discord gives the newest first; ids are snowflakes, ordered by time
        out.sort_by(|a, b| a.id.len().cmp(&b.id.len()).then(a.id.cmp(&b.id)));
        Ok(out)
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        let v = self.req(reqwest::Method::GET, &format!("/channels/{room}/messages?limit=1"), None)?;
        Ok(v[0]["id"].as_str().unwrap_or("0").to_string())
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        for part in split_text(text).iter().flat_map(|p| p.chars().collect::<Vec<_>>().chunks(1900).map(|c| c.iter().collect::<String>()).collect::<Vec<_>>()) {
            self.req(reqwest::Method::POST, &format!("/channels/{room}/messages"), Some(json!({ "content": part })))?;
        }
        Ok(())
    }
    fn send_file(&self, room: &str, path: &Path, name: &str) -> Result<(), String> {
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        let boundary = format!("maquina{}", uuid::Uuid::new_v4().simple());
        let safe = files::safe_name(name).replace('"', "");
        let mut body = Vec::new();
        body.extend(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"files[0]\"; filename=\"{safe}\"\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes());
        body.extend(bytes);
        body.extend(format!("\r\n--{boundary}--\r\n").as_bytes());
        let res = self
            .http
            .post(format!("https://discord.com/api/v10/channels/{room}/messages"))
            .header("Authorization", format!("Bot {}", self.token))
            .header("Content-Type", format!("multipart/form-data; boundary={boundary}"))
            .body(body)
            .send()
            .map_err(net)?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(format!("Discord rechazó el archivo ({})", res.status()))
        }
    }
    fn download(&self, url: &str) -> Result<Vec<u8>, String> {
        if !url.starts_with("https://cdn.discordapp.com/") && !url.starts_with("https://media.discordapp.net/") {
            return Err("Dirección de archivo inesperada".into());
        }
        Ok(self.http.get(url).send().map_err(net)?.bytes().map_err(|e| e.to_string())?.to_vec())
    }
}

/* ---------- Slack ---------- */

struct Slack {
    token: String,
    http: reqwest::blocking::Client,
}

impl Slack {
    fn call(&self, method: &str, query: &[(&str, &str)], body: Option<Value>) -> Result<Value, String> {
        let url = format!("https://slack.com/api/{method}");
        let r = match body {
            Some(b) => self.http.post(url).json(&b),
            None => self.http.get(url).query(query),
        };
        let v: Value = r.bearer_auth(&self.token).send().map_err(net)?.json().map_err(|e| e.to_string())?;
        if v["ok"].as_bool() == Some(true) {
            Ok(v)
        } else {
            Err(format!("Slack: {}", v["error"].as_str().unwrap_or("error")))
        }
    }
}

impl DmClient for Slack {
    fn me(&self) -> Result<(String, String), String> {
        let v = self.call("auth.test", &[], Some(json!({})))?;
        Ok((v["user_id"].as_str().unwrap_or("").into(), v["user"].as_str().unwrap_or("bot").into()))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        let v = self.call("conversations.open", &[], Some(json!({ "users": user })))?;
        v["channel"]["id"].as_str().map(str::to_string).ok_or_else(|| "Slack no abrió el mensaje directo".into())
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        let v = self.call("users.info", &[("user", user)], None)?;
        Ok(v["user"]["real_name"].as_str().filter(|s| !s.is_empty()).or_else(|| v["user"]["name"].as_str()).unwrap_or(user).to_string())
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let oldest = if after.is_empty() { "0" } else { after };
        let v = self.call("conversations.history", &[("channel", room), ("oldest", oldest), ("limit", "50")], None)?;
        let mut out: Vec<DmMsg> = v["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|m| m["subtype"].is_null() || m["subtype"] == "file_share")
            .map(|m| DmMsg {
                id: m["ts"].as_str().unwrap_or("").into(),
                author: m["user"].as_str().unwrap_or("").into(),
                text: m["text"].as_str().unwrap_or("").into(),
                files: m["files"].as_array().into_iter().flatten().filter_map(|f| Some((f["url_private_download"].as_str()?.to_string(), f["name"].as_str().unwrap_or("archivo").to_string()))).collect(),
            })
            .collect();
        out.sort_by(|a, b| a.id.parse::<f64>().unwrap_or(0.0).total_cmp(&b.id.parse::<f64>().unwrap_or(0.0)));
        Ok(out)
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        let v = self.call("conversations.history", &[("channel", room), ("limit", "1")], None)?;
        Ok(v["messages"][0]["ts"].as_str().unwrap_or("0").to_string())
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        for part in split_text(text) {
            self.call("chat.postMessage", &[], Some(json!({ "channel": room, "text": part })))?;
        }
        Ok(())
    }
    /// Slack's external upload: ask for an upload address, send the bytes there, then share the file in the DM.
    fn send_file(&self, room: &str, path: &Path, name: &str) -> Result<(), String> {
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        let safe = files::safe_name(name);
        let len = bytes.len().to_string();
        let v = self.call("files.getUploadURLExternal", &[("filename", safe.as_str()), ("length", len.as_str())], None).map_err(slack_scope)?;
        let (Some(url), Some(id)) = (v["upload_url"].as_str(), v["file_id"].as_str()) else {
            return Err("Slack no dio dónde subir el archivo".into());
        };
        if !url.starts_with("https://files.slack.com/") {
            return Err("Dirección de subida inesperada".into());
        }
        let res = self.http.post(url).header("Content-Type", "application/octet-stream").body(bytes).send().map_err(net)?;
        if !res.status().is_success() {
            return Err(format!("Slack rechazó el archivo ({})", res.status()));
        }
        self.call("files.completeUploadExternal", &[], Some(json!({ "files": [{ "id": id, "title": safe }], "channel_id": room })))
            .map_err(slack_scope)?;
        Ok(())
    }
    fn download(&self, url: &str) -> Result<Vec<u8>, String> {
        if !url.starts_with("https://files.slack.com/") {
            return Err("Dirección de archivo inesperada".into());
        }
        Ok(self.http.get(url).bearer_auth(&self.token).send().map_err(net)?.bytes().map_err(|e| e.to_string())?.to_vec())
    }
}

/// A missing permission names the one to add in the Slack app.
fn slack_scope(e: String) -> String {
    if e.contains("missing_scope") {
        "Slack: la app necesita el permiso files:write para enviar archivos (añádelo y reinstálala en el espacio de trabajo)".into()
    } else {
        e
    }
}

/* ---------- the team side ---------- */

impl Team {
    fn dm_gate(&self,platform:&str)->Arc<parking_lot::Mutex<()>> {self.data.lock().dm.gates.entry(platform.into()).or_default().clone()}
    fn dm_changed(&self) {
        (self.emit)("team-messaging-changed", Value::Null);
    }

    pub fn dm_status(&self, platform: &str) -> Result<DmStatus, String> {
        check_platform(platform)?;
        let d = self.data.lock();
        let s = d.dm.settings.get(platform).cloned().unwrap_or_default();
        Ok(DmStatus {
            enabled: s.enabled,
            agent: s.agent,
            people: s.people,
            has_token: read_token(platform).is_some() || d.dm.clients.contains_key(platform),
            connected: d.dm.connected.get(platform).copied().unwrap_or(false),
            bot_name: d.dm.bot_name.get(platform).cloned(),
            error: d.dm.errors.get(platform).cloned(),
            connection: s.connection,
            local_webhook_url: self.dm_ingress.lock().as_ref().filter(|_|d.dm.clients.get(platform).is_some_and(|c|c.webhook_enabled())).map(|ingress|format!("http://127.0.0.1:{}/connections/{platform}",ingress.port)),
        })
    }

    /// Saves a platform's settings; a new token is checked and goes to the credential store.
    pub fn dm_save(self: &Arc<Self>, platform: &str, token: Option<String>, agent: String, enabled: bool, connection: Option<DmConnection>) -> Result<DmStatus, String> {
        check_platform(platform)?;
        let gate=self.dm_gate(platform);let _guard=gate.lock();
        if !self.data.lock().profiles.iter().any(|p| p.id == agent) {
            return Err("No existe ese bot".into());
        }
        let old = self.data.lock().dm.settings.get(platform).cloned().unwrap_or_default();
        let connection = connection.unwrap_or_else(|| old.connection.clone());
        let token = token.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        let identity_changed=old.connection.endpoint!=connection.endpoint || old.connection.account!=connection.account;
        if identity_changed && token.is_none() && read_token(platform).is_some() {
            return Err("Escribe de nuevo la credencial al cambiar de servidor o cuenta".into());
        }
        if let Some(t)=token.as_ref() {
            if t.len()>8192 || t.chars().any(char::is_control) || (["discord","slack","matrix","mattermost"].contains(&platform) && t.chars().any(char::is_whitespace)) || (platform=="slack" && !t.starts_with("xoxb-")) {return Err("La credencial no tiene un formato válido".into());}
        }
        let prepared = if enabled || token.is_some() {
            let credential = token.clone().or_else(||read_token(platform)).or_else(||(["signal","irc"].contains(&platform)).then(String::new)).ok_or("Falta la credencial de la conexión")?;
            let candidate = client(platform,&credential,&connection)?;
            if !identity_changed {
                for person in &old.people {candidate.restore_room(&person.room,&person.id,&person.cursor)?;}
            }
            let identity = candidate.me().map_err(|e|format!("No aceptó la conexión: {e}"))?;
            Some((candidate,identity))
        } else { None };
        if let Some(t) = token.as_ref() {
            keyring(platform)?.set_password(&t).map_err(|e| e.to_string())?;
        }
        {
            let mut d = self.data.lock();
            let s = d.dm.settings.entry(platform.to_string()).or_default();
            s.agent = agent;
            s.enabled = enabled;
            if identity_changed { s.people.clear(); }
            s.connection = connection;
            let all = d.dm.settings.clone();
            save(&self.paths, &all);
        }
        self.dm_start_prepared(platform,prepared);
        self.dm_status(platform)
    }

    pub fn dm_disconnect(&self, platform: &str) -> Result<(), String> {
        check_platform(platform)?;
        let gate=self.dm_gate(platform);let _guard=gate.lock();
        if let Ok(k) = keyring(platform) {
            let _ = k.delete_credential();
        }
        {
            let mut d = self.data.lock();
            d.dm.settings.entry(platform.to_string()).or_default().enabled = false;
            d.dm.generation.entry(platform.to_string()).or_default().fetch_add(1, Ordering::SeqCst);
            d.dm.clients.remove(platform);
            d.dm.connected.insert(platform.to_string(), false);
            let all = d.dm.settings.clone();
            save(&self.paths, &all);
        }
        self.dm_changed();
        Ok(())
    }

    /// Adds a person by user id: opens a DM with them and greets them there. Old messages of that DM are not read.
    pub fn dm_add(&self, platform: &str, user: &str) -> Result<DmStatus, String> {
        check_platform(platform)?;
        let gate=self.dm_gate(platform);let _guard=gate.lock();
        let user = user.trim().trim_start_matches("<@").trim_end_matches('>');
        let canonical=match platform {"nostr"=>Some(super::dm_nostr::canonical_user(user)?),"irc"|"twitch"=>Some(user.to_ascii_lowercase()),_=>None};
        let user=canonical.as_deref().unwrap_or(user);
        if !valid_user(platform, user) {
            return Err(match platform {
                "discord" => "Un ID de Discord tiene entre 15 y 21 cifras",
                "slack" => "Un ID de miembro de Slack empieza por U o W",
                "matrix" => "Usa el ID completo de Matrix: @usuario:servidor",
                "mattermost" => "Usa el ID de usuario de Mattermost de 26 caracteres",
                "signal" => "Usa el teléfono de Signal con prefijo internacional: +34612345678",
                "imessage" => "Usa el teléfono internacional o el correo de iMessage",
                "wechat" => "Usa el ID del usuario de WeChat que se muestra en los eventos de tu bot",
                "clickclack" => "Usa el ID de usuario de ClickClack que empieza por usr_",
                _ => "Usa el nombre de usuario de Nextcloud, sin espacios ni barras",
            }.into());
        }
        let c = self.data.lock().dm.clients.get(platform).cloned().ok_or("Conecta primero el bot")?;
        let room = c.open_dm(user)?;
        let name = c.user_name(user).unwrap_or_else(|_| user.to_string());
        let cursor = c.latest(&room)?;
        let agent = self.data.lock().dm.settings.get(platform).map(|s| s.agent.clone()).unwrap_or_default();
        let thread = self.dm_thread(platform, &agent, &name)?;
        {
            let mut d = self.data.lock();
            let s = d.dm.settings.entry(platform.to_string()).or_default();
            s.people.retain(|p| p.id != user);
            s.people.push(DmPerson { id: user.to_string(), name, room: room.clone(), thread, cursor });
            let all = d.dm.settings.clone();
            save(&self.paths, &all);
        }
        let bot = self.data.lock().profiles.iter().find(|p| p.id == agent).map(|p| p.name.clone()).unwrap_or_else(|| "el bot".into());
        let _ = c.send(&room, &format!("Vinculado con Maquina. Escribe aquí y te contesta {bot}. /nuevo empieza una conversación nueva, /detener para lo que esté haciendo."));
        self.dm_changed();
        self.dm_status(platform)
    }

    pub fn dm_remove(&self, platform: &str, user: &str) -> Result<(), String> {
        check_platform(platform)?;
        let gate=self.dm_gate(platform);let _guard=gate.lock();
        let mut d = self.data.lock();
        let removed = d.dm.settings.get(platform).and_then(|s| s.people.iter().find(|p|p.id == user)).map(|p|p.room.clone());
        let client = d.dm.clients.get(platform).cloned();
        if let Some(s) = d.dm.settings.get_mut(platform) {
            s.people.retain(|p| p.id != user);
        }
        let all = d.dm.settings.clone();
        save(&self.paths, &all);
        drop(d);
        if let (Some(client), Some(room)) = (client, removed) { client.forget_room(&room); }
        self.dm_changed();
        Ok(())
    }

    fn dm_thread(&self, platform: &str, agent: &str, name: &str) -> Result<String, String> {
        let mut d = self.data.lock();
        if !d.profiles.iter().any(|p| p.id == agent) {
            return Err("el bot que contesta ya no existe".into());
        }
        let label = match platform { "discord" => "Discord", "slack" => "Slack", "matrix" => "Matrix", "mattermost" => "Mattermost", "nextcloud-talk" => "Nextcloud Talk", "signal"=>"Signal", "imessage"=>"iMessage", "wechat"=>"WeChat", _ => platform };
        let now = now_ms();
        let t = Thread { id: store::new_thread_id(), title: format!("{label} · {name}"), title_source: "agent".into(), created_at: now, updated_at: now, read_at: now, started_by: platform.to_string(), ..Thread::default() };
        let list = d.threads.entry(agent.to_string()).or_default();
        list.push(t.clone());
        let list = list.clone();
        self.paths.save_threads(agent, &list)?;
        Ok(t.id)
    }

    /// Starts (or restarts) a platform's polling when it is on and has a token.
    pub fn dm_start(self: &Arc<Self>, platform: &str) {
        self.dm_start_prepared(platform,None);
    }

    fn dm_start_prepared(self: &Arc<Self>, platform:&str, prepared:Option<(Arc<dyn DmClient>,(String,String))>) {
        let (generation, enabled) = {
            let mut d = self.data.lock();
            d.dm.clients.remove(platform);
            d.dm.connected.insert(platform.to_string(), false);
            d.dm.errors.remove(platform);
            let g = d.dm.generation.entry(platform.to_string()).or_default().fetch_add(1, Ordering::SeqCst) + 1;
            (g, d.dm.settings.get(platform).map(|s| s.enabled).unwrap_or(false))
        };
        if !enabled {
            self.data.lock().dm.connected.insert(platform.to_string(), false);
            self.dm_changed();
            return;
        }
        let token = read_token(platform).or_else(|| (["signal","irc"].contains(&platform)).then(String::new));
        let Some(token) = token else {
            self.data.lock().dm.errors.insert(platform.to_string(), "Falta el token del bot".into());
            self.dm_changed();
            return;
        };
        let connection = self.data.lock().dm.settings.get(platform).map(|s| s.connection.clone()).unwrap_or_default();
        let (c, identity) = if let Some((client,identity))=prepared { (client,Some(identity)) } else { (match client(platform, &token, &connection) {
            Ok(c) => c,
            Err(e) => {
                self.data.lock().dm.errors.insert(platform.to_string(), e);
                return;
            }
        },None) };
        if c.webhook_enabled() {
            if let Err(error)=self.dm_ensure_ingress() {self.data.lock().dm.errors.insert(platform.into(),error);self.dm_changed();return;}
        }
        let team = self.clone();
        let platform = platform.to_string();
        std::thread::spawn(move || {
            let people = team.data.lock().dm.settings.get(&platform).map(|s|s.people.clone()).unwrap_or_default();
            for person in people.iter().filter(|_|identity.is_none()) {
                if let Err(error) = c.restore_room(&person.room, &person.id, &person.cursor) {
                    team.data.lock().dm.errors.insert(platform.clone(), error);
                    team.dm_changed();
                    return;
                }
            }
            match identity.map(Ok).unwrap_or_else(||c.me()) {
                Ok((_, name)) => {
                    let mut d = team.data.lock();
                    if d.closing || d.dm.generation.get(&platform).map(|g| g.load(Ordering::SeqCst)) != Some(generation) { return; }
                    d.dm.bot_name.insert(platform.clone(), name);
                    d.dm.clients.insert(platform.clone(), c.clone());
                }
                Err(e) => {
                    team.data.lock().dm.errors.insert(platform.clone(), e);
                    team.dm_changed();
                    return;
                }
            }
            let live = |t: &Team| {
                let d = t.data.lock();
                !d.closing && d.dm.generation.get(&platform).map(|g| g.load(Ordering::SeqCst)) == Some(generation)
            };
            while live(&team) {
                team.dm_tick(&platform);
                std::thread::sleep(POLL_EVERY);
            }
        });
    }

    /// One pass over the DMs of a platform: new messages of paired people reach their bot.
    pub fn dm_tick(self: &Arc<Self>, platform: &str) {
        let gate=self.dm_gate(platform);let _guard=gate.lock();
        let (c, people, agent) = {
            let d = self.data.lock();
            let Some(c) = d.dm.clients.get(platform).cloned() else { return };
            let s = d.dm.settings.get(platform).cloned().unwrap_or_default();
            (c, s.people, s.agent)
        };
        let mut ok = c.ready();
        for p in people {
            let msgs = match c.fetch(&p.room, &p.cursor) {
                Ok(m) => m,
                Err(e) => {
                    ok = false;
                    self.data.lock().dm.errors.insert(platform.to_string(), e);
                    continue;
                }
            };
            for m in msgs {
                {
                    let mut d = self.data.lock();
                    if !d.dm.clients.get(platform).is_some_and(|current|Arc::ptr_eq(current,&c)) { return; }
                    if !d.dm.settings.get(platform).is_some_and(|s|s.people.iter().any(|person|person.id==p.id && person.room==p.room)) { continue; }
                    if let Some(x) = d.dm.settings.get_mut(platform).and_then(|s| s.people.iter_mut().find(|x| x.id == p.id)) {
                        x.cursor = m.id.clone();
                    }
                    let all = d.dm.settings.clone();
                    save(&self.paths, &all);
                }
                // the bot's own messages and anyone else's are not the person's
                if m.author != p.id {
                    continue;
                }
                // the thread comes back if it was deleted
                let exists = self.data.lock().threads.get(&agent).map(|l| l.iter().any(|t| t.id == p.thread)).unwrap_or(false);
                let thread = if exists {
                    p.thread.clone()
                } else {
                    match self.dm_thread(platform, &agent, &p.name) {
                        Ok(t) => {
                            let mut d = self.data.lock();
                            if let Some(x) = d.dm.settings.get_mut(platform).and_then(|s| s.people.iter_mut().find(|x| x.id == p.id)) {
                                x.thread = t.clone();
                            }
                            t
                        }
                        Err(_) => continue,
                    }
                };
                let ext = External { platform: platform.to_string(), chat: 0, room: p.room.clone() };
                let mut attachments: Vec<Attachment> = vec![];
                for (url, name) in m.files.iter().take(files::MAX_PER_MESSAGE) {
                    match c.download(url).and_then(|b| self.upload("agent", &agent, name, &files::b64_encode(&b))) {
                        Ok(a) => attachments.push(a),
                        Err(e) => self.dm_say(platform, &p.room, &format!("No pude guardar «{name}»: {e}")),
                    }
                }
                self.external_message(ext, &agent, &thread, m.text.trim().to_string(), attachments);
            }
        }
        let changed = {
            let mut d = self.data.lock();
            let was = d.dm.connected.insert(platform.to_string(), ok);
            if ok {
                d.dm.errors.remove(platform);
            }
            was != Some(ok)
        };
        if changed {
            self.dm_changed();
        }
    }

    pub(super) fn dm_say(&self, platform: &str, room: &str, text: &str) {
        let client = self.data.lock().dm.clients.get(platform).cloned();
        if let Some(c) = client {
            let _ = c.send(room, text);
        }
    }

    pub(super) fn dm_reply(&self, x: &External, text: &str, files: &[Attachment]) {
        let Some(c) = self.data.lock().dm.clients.get(&x.platform).cloned() else { return };
        let (room, text, files) = (x.room.clone(), text.to_string(), files.to_vec());
        let emit=self.emit.clone();let platform=x.platform.clone();
        std::thread::spawn(move || {
            if let Err(error)=c.send(&room,&text) {(emit)("team-messaging-error",json!({"platform":platform,"error":error}));}
            for f in files {
                if let Err(e) = c.send_file(&room, Path::new(&f.path), &f.name) {
                    (emit)("team-messaging-error",json!({"platform":platform,"error":e}));
                    let _ = c.send(&room, &format!("(«{}»: {e})", f.name));
                }
            }
        });
    }

    /// The DM a conversation of a bot belongs to, if any
    pub(super) fn dm_link_for(&self, agent: &str, thread: &str) -> Option<External> {
        let d = self.data.lock();
        PLATFORMS.iter().find_map(|pf| {
            let s = d.dm.settings.get(*pf)?;
            if s.agent != agent {
                return None;
            }
            s.people.iter().find(|p| p.thread == thread).map(|p| External { platform: pf.to_string(), chat: 0, room: p.room.clone() })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_ids_are_checked_per_platform() {
        assert!(valid_user("discord", "123456789012345678"));
        assert!(!valid_user("discord", "abc"));
        assert!(valid_user("slack", "U01ABCDEF2"));
        assert!(!valid_user("slack", "u01abc"));
    }

    #[test]
    fn self_hosted_user_ids_are_checked_per_platform() {
        assert!(valid_user("matrix", "@ana:matrix.example"));
        assert!(!valid_user("matrix", "ana"));
        assert!(valid_user("mattermost", "abcdefghijklmnopqrstuvwxyz"));
        assert!(!valid_user("mattermost", "../../users"));
        assert!(valid_user("nextcloud-talk", "ana@example.org"));
        assert!(!valid_user("nextcloud-talk", "../ana"));
        assert!(!valid_user("nextcloud-talk", "ana\nadmin"));
    }
}
