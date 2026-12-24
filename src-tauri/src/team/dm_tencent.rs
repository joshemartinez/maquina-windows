//! Maquina QQ Bot transport, implemented against Tencent's public wire docs.
//! https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html
//! https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html

use super::dm::{DmClient, DmConnection, DmMsg};
use super::dm_ingress::WebhookResponse;
use ed25519_dalek::{Signature, Signer, SigningKey};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const QQ_API: &str = "https://api.bot.qq.com";
const MAX_PENDING: usize = 64;
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn unhex<const N: usize>(s: &str) -> Option<[u8; N]> {
    if s.len() != N * 2 || !s.is_ascii() {
        return None;
    }
    let mut out = [0; N];
    for (n, part) in s.as_bytes().chunks(2).enumerate() {
        out[n] = u8::from_str_radix(std::str::from_utf8(part).ok()?, 16).ok()?;
    }
    Some(out)
}
fn signing_key(secret: &str) -> SigningKey {
    let bytes = secret.as_bytes();
    let mut seed = [0; 32];
    for (i, b) in seed.iter_mut().enumerate() {
        *b = bytes[i % bytes.len()];
    }
    SigningKey::from_bytes(&seed)
}
fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let mut found = headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name));
    let value = found.next()?.1.as_str();
    if found.next().is_some() {
        None
    } else {
        Some(value)
    }
}
fn valid_user(user: &str) -> bool {
    !user.is_empty()
        && user.len() <= 255
        && user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

struct Pending {
    id: String,
    key: String,
    time: u64,
    text: String,
}
struct Person {
    since: u64,
    name: String,
    pending: VecDeque<Pending>,
    seen: VecDeque<String>,
    reply: Option<(String, u64, u8)>,
    overflow: bool,
}
struct Inbox {
    people: HashMap<String, Person>,
    sequence: u64,
}
impl Inbox {
    fn open(&mut self, user: &str) -> Result<String, String> {
        if !valid_user(user) {
            return Err("QQ: identificador user_openid inválido".into());
        }
        if !self.people.contains_key(user) && self.people.len() >= 100 {
            return Err("QQ: límite de personas alcanzado".into());
        }
        self.people.entry(user.into()).or_insert_with(|| Person {
            since: now_ms(),
            name: user.into(),
            pending: VecDeque::new(),
            seen: VecDeque::new(),
            reply: None,
            overflow: false,
        });
        Ok(user.into())
    }
}
struct AccessToken {
    value: String,
    expires: Instant,
}
struct Qq {
    app_id: String,
    secret: String,
    key: SigningKey,
    http: reqwest::blocking::Client,
    origin: String,
    access: Mutex<Option<AccessToken>>,
    inbox: Mutex<Inbox>,
    ready: AtomicBool,
    epoch: String,
}

pub(super) fn client(
    platform: &str,
    token: &str,
    connection: &DmConnection,
) -> Result<Arc<dyn DmClient>, String> {
    if !matches!(platform, "qq" | "qqbot" | "qq-bot") {
        return Err("Plataforma Tencent desconocida".into());
    }
    let secret = token.trim();
    let app_id = connection.account.trim();
    if secret.is_empty() || secret.len() > 4096 || secret.chars().any(char::is_control) {
        return Err("QQ: falta AppSecret".into());
    }
    if app_id.is_empty() || !app_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("QQ: usa AppID como cuenta del bot".into());
    }
    if !connection.endpoint.trim().is_empty()
        && connection.endpoint.trim().trim_end_matches('/') != QQ_API
    {
        return Err("QQ: la API oficial usa https://api.bot.qq.com".into());
    }
    let http = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "QQ: no se pudo iniciar HTTP")?;
    Ok(Arc::new(Qq {
        app_id: app_id.into(),
        secret: secret.into(),
        key: signing_key(secret),
        http,
        origin: QQ_API.into(),
        access: Mutex::new(None),
        inbox: Mutex::new(Inbox {
            people: HashMap::new(),
            sequence: 0,
        }),
        ready: AtomicBool::new(false),
        epoch: uuid::Uuid::new_v4().simple().to_string(),
    }))
}

impl Qq {
    fn response(response: reqwest::blocking::Response) -> Result<Value, String> {
        if !response.status().is_success() {
            return Err(format!("QQ: HTTP {}", response.status().as_u16()));
        }
        let mut bytes = Vec::new();
        response
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "QQ: respuesta incompleta")?;
        if bytes.len() > 1024 * 1024 {
            return Err("QQ: respuesta demasiado grande".into());
        }
        let v: Value = serde_json::from_slice(&bytes).map_err(|_| "QQ: JSON inválido")?;
        for field in ["err_code", "code"] {
            if let Some(code) = v[field].as_i64().filter(|c| *c != 0) {
                return Err(format!("QQ: el proveedor rechazó la solicitud ({code})"));
            }
        }
        Ok(v)
    }
    fn access_token(&self) -> Result<String, String> {
        let mut access = self
            .access
            .lock()
            .map_err(|_| "QQ: credenciales bloqueadas")?;
        if let Some(token) = access.as_ref().filter(|t| t.expires > Instant::now()) {
            return Ok(token.value.clone());
        }
        let response = self
            .http
            .post(format!("{}/app/getAppAccessToken", self.origin))
            .json(&json!({"appId":self.app_id,"clientSecret":self.secret}))
            .send()
            .map_err(|_| "QQ: no se pudo validar AppID y AppSecret")?;
        let v = Self::response(response)?;
        let value = v["access_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("QQ: no se recibió access_token")?
            .to_string();
        let seconds = v["expires_in"]
            .as_u64()
            .or_else(|| v["expires_in"].as_str().and_then(|s| s.parse().ok()))
            .filter(|s| *s > 0)
            .ok_or("QQ: caducidad de credencial inválida")?;
        *access = Some(AccessToken {
            value: value.clone(),
            expires: Instant::now() + Duration::from_secs(seconds.saturating_sub(60)),
        });
        Ok(value)
    }
    fn verified(&self, headers: &[(String, String)], body: &[u8], check_time: bool) -> bool {
        if header(headers, "X-Bot-Appid") != Some(self.app_id.as_str()) {
            return false;
        }
        let Some(timestamp) = header(headers, "X-Signature-Timestamp") else {
            return false;
        };
        let Some(seconds) = timestamp.parse::<u64>().ok() else {
            return false;
        };
        if check_time && (now_ms() / 1000).abs_diff(seconds) > 300 {
            return false;
        }
        let Some(signature) = header(headers, "X-Signature-Ed25519").and_then(unhex::<64>) else {
            return false;
        };
        let mut message = timestamp.as_bytes().to_vec();
        message.extend_from_slice(body);
        self.key
            .verifying_key()
            .verify_strict(&message, &Signature::from_bytes(&signature))
            .is_ok()
    }
    fn dispatch(&self, event: &Value) {
        if event["op"].as_u64() != Some(0) || event["t"].as_str() != Some("C2C_MESSAGE_CREATE") {
            return;
        }
        let m = &event["d"];
        if m["author"]["bot"].as_bool() == Some(true) {
            return;
        }
        let user = m["author"]["user_openid"]
            .as_str()
            .or_else(|| m["author"]["id"].as_str())
            .unwrap_or("");
        if user == self.app_id {
            return;
        }
        let Some(key) = m["id"].as_str().filter(|s| !s.is_empty() && s.len() <= 512) else {
            return;
        };
        let Some(time) = m["timestamp"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .and_then(|d| u64::try_from(d.timestamp_millis()).ok())
        else {
            return;
        };
        let Ok(mut inbox) = self.inbox.lock() else {
            return;
        };
        // Reserve sequence before the mutable person borrow.
        let sequence = inbox.sequence + 1;
        let Some(p) = inbox.people.get_mut(user) else {
            return;
        };
        if time < p.since || time > now_ms() + 60_000 || p.seen.iter().any(|old| old == key) {
            return;
        }
        let mut text = m["content"]
            .as_str()
            .unwrap_or("")
            .chars()
            .take(16 * 1024)
            .collect::<String>();
        if m["attachments"].as_array().is_some_and(|a| !a.is_empty()) {
            text.push_str("\n[Adjunto de QQ: este conector admite texto.]");
        }
        if text.is_empty() {
            return;
        }
        p.seen.push_back(key.into());
        while p.seen.len() > MAX_PENDING * 2 {
            p.seen.pop_front();
        }
        if let Some(name) = m["author"]["username"].as_str().filter(|s| !s.is_empty()) {
            p.name = name.chars().take(255).collect();
        }
        if p.pending.len() == MAX_PENDING {
            p.pending.pop_front();
            p.overflow = true;
        }
        p.pending.push_back(Pending {
            id: json!({"epoch":self.epoch,"n":sequence,"time":time,"key":key}).to_string(),
            key: key.into(),
            time,
            text,
        });
        inbox.sequence = sequence;
    }
}

impl DmClient for Qq {
    fn ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }
    fn webhook_enabled(&self) -> bool {
        true
    }
    fn webhook(
        &self,
        method: &str,
        _: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> WebhookResponse {
        if method != "POST" {
            return WebhookResponse::json(405, "{}");
        }
        if body.len() > 1024 * 1024 {
            return WebhookResponse::json(413, "{}");
        }
        let Ok(v) = serde_json::from_slice::<Value>(body) else {
            return WebhookResponse::json(400, "{}");
        };
        if v["op"].as_u64() == Some(13) {
            if header(headers, "X-Bot-Appid") != Some(self.app_id.as_str()) {
                return WebhookResponse::json(403, "{}");
            }
            let (Some(plain), Some(timestamp)) =
                (v["d"]["plain_token"].as_str(), v["d"]["event_ts"].as_str())
            else {
                return WebhookResponse::json(400, "{}");
            };
            if plain.len() > 4096 || timestamp.len() > 32 {
                return WebhookResponse::json(400, "{}");
            }
            let signature = self.key.sign(format!("{timestamp}{plain}").as_bytes());
            return WebhookResponse::json(
                200,
                &json!({"plain_token":plain,"signature":hex(&signature.to_bytes())}).to_string(),
            );
        }
        if !self.verified(headers, body, true) {
            return WebhookResponse::json(401, "{}");
        }
        self.ready.store(true, Ordering::SeqCst);
        self.dispatch(&v);
        WebhookResponse::json(200, "{\"op\":12}")
    }
    fn me(&self) -> Result<(String, String), String> {
        self.access_token()?;
        Ok((self.app_id.clone(), format!("QQ · {}", self.app_id)))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        self.inbox
            .lock()
            .map_err(|_| "QQ: estado bloqueado")?
            .open(user)
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        Ok(self
            .inbox
            .lock()
            .map_err(|_| "QQ: estado bloqueado")?
            .people
            .get(user)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| user.into()))
    }
    fn restore_room(&self, room: &str, user: &str, cursor: &str) -> Result<(), String> {
        if room != user {
            return Err("QQ: sala e identificador no coinciden".into());
        }
        self.open_dm(user)?;
        let v: Value = serde_json::from_str(cursor).unwrap_or(Value::Null);
        let mut inbox = self.inbox.lock().map_err(|_| "QQ: estado bloqueado")?;
        let p = inbox
            .people
            .get_mut(room)
            .ok_or("QQ: persona no vinculada")?;
        if let Some(time) = v["time"].as_u64() {
            p.since = time;
        }
        if let Some(key) = v["key"].as_str().filter(|s| s.len() <= 512) {
            p.seen.push_back(key.into());
        }
        Ok(())
    }
    fn forget_room(&self, room: &str) {
        if let Ok(mut inbox) = self.inbox.lock() {
            inbox.people.remove(room);
        }
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        self.open_dm(room)?;
        let mut inbox = self.inbox.lock().map_err(|_| "QQ: estado bloqueado")?;
        let p = inbox
            .people
            .get_mut(room)
            .ok_or("QQ: persona no vinculada")?;
        p.since = now_ms();
        p.pending.clear();
        p.reply = None;
        p.overflow = false;
        Ok(json!({"epoch":self.epoch,"n":inbox.sequence,"time":now_ms()}).to_string())
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let mut inbox = self.inbox.lock().map_err(|_| "QQ: estado bloqueado")?;
        let p = inbox
            .people
            .get_mut(room)
            .ok_or("QQ: persona no vinculada")?;
        if p.overflow {
            p.overflow = false;
            return Err("QQ: cola llena; se descartaron mensajes antiguos".into());
        }
        let v: Value = serde_json::from_str(after).unwrap_or(Value::Null);
        let n = if v["epoch"].as_str() == Some(self.epoch.as_str()) {
            v["n"].as_u64().unwrap_or(0)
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
        if let Some(last) = p.pending.back() {
            if p.reply.as_ref().is_none_or(|(id, _, _)| id != &last.key) {
                p.reply = Some((last.key.clone(), last.time, 0));
            }
        }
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
        if text.is_empty() {
            return Ok(());
        }
        if text.chars().count() > 4000 {
            return Err("QQ: divide el texto en mensajes de hasta 4000 caracteres".into());
        }
        let access = self.access_token()?;
        let (message, seq) = {
            let mut inbox = self.inbox.lock().map_err(|_| "QQ: estado bloqueado")?;
            let p = inbox
                .people
                .get_mut(room)
                .ok_or("QQ: persona no vinculada")?;
            let (message, time, seq) = p
                .reply
                .as_mut()
                .ok_or("QQ: la persona debe enviar primero un mensaje nuevo")?;
            // Public QQ documentation differs between 5 and 60 minutes; use the
            // stricter documented window and never silently send unsolicited DMs.
            if now_ms().saturating_sub(*time) > 5 * 60 * 1000 || *seq >= 4 {
                return Err("QQ: respuesta caducada o agotada; pide un mensaje nuevo".into());
            }
            *seq += 1;
            (message.clone(), *seq)
        };
        let mut url = reqwest::Url::parse(&self.origin).map_err(|_| "QQ: origen inválido")?;
        url.path_segments_mut()
            .map_err(|_| "QQ: origen inválido")?
            .extend(["v2", "users", room, "messages"]);
        let response = self
            .http
            .post(url)
            .header("Authorization", format!("QQBot {access}"))
            .json(&json!({"content":text,"msg_type":0,"msg_id":message,"msg_seq":seq}))
            .send()
            .map_err(|_| "QQ: no se pudo enviar la respuesta")?;
        let v = Self::response(response)?;
        if v["id"].as_str().is_none() {
            return Err("QQ: no se confirmó el envío".into());
        }
        Ok(())
    }
    fn send_file(&self, _: &str, _: &Path, _: &str) -> Result<(), String> {
        Err("QQ: envío de archivos todavía no disponible; envía texto".into())
    }
    fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("QQ: descarga de adjuntos todavía no disponible".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn adapter() -> Qq {
        Qq {
            app_id: "11111111".into(),
            secret: "DG5g3B4j9X2KOErG".into(),
            key: signing_key("DG5g3B4j9X2KOErG"),
            http: reqwest::blocking::Client::new(),
            origin: QQ_API.into(),
            access: Mutex::new(None),
            inbox: Mutex::new(Inbox {
                people: HashMap::new(),
                sequence: 0,
            }),
            ready: AtomicBool::new(false),
            epoch: "fixture".into(),
        }
    }
    #[test]
    fn official_qq_callback_challenge_fixture() {
        let c = adapter();
        let headers = vec![("X-Bot-Appid".into(), "11111111".into())];
        let r = c.webhook(
            "POST",
            "",
            &headers,
            br#"{"d":{"plain_token":"Arq0D5A61EgUu4OxUvOp","event_ts":"1725442341"},"op":13}"#,
        );
        assert_eq!(r.status, 200);
        let v: Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(v["signature"],"87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706");
        assert!(!c.ready());
    }
    #[test]
    fn official_qq_raw_body_signature_fixture() {
        let mut c = adapter();
        c.key = signing_key("naOC0ocQE3shWLAfffVLB1rhYPG7");
        let headers=vec![("X-Bot-Appid".into(),"11111111".into()),("X-Signature-Timestamp".into(),"1725442341".into()),("X-Signature-Ed25519".into(),"865ad13a61752ca65e26bde6676459cd36cf1be609375b37bd62af366e1dc25a8dc789ba7f14e017ada3d554c671a911bfdf075ba54835b23391d509579ed002".into())];
        let body = br#"{ "op": 0,"d": {}, "t": "GATEWAY_EVENT_NAME"}"#;
        assert!(c.verified(&headers, body, false));
        assert!(!c.verified(&headers, body, true));
        assert!(!c.verified(&headers, b"{}", false));
    }
    #[test]
    fn signed_qq_callback_filters_and_deduplicates_paired_users() {
        let c = adapter();
        c.open_dm("ana").unwrap();
        let time = chrono::Utc::now().to_rfc3339();
        let event=json!({"op":0,"t":"C2C_MESSAGE_CREATE","d":{"id":"message-one","author":{"user_openid":"ana","bot":false},"content":"Hola","timestamp":time}}).to_string();
        let timestamp = (now_ms() / 1000).to_string();
        let signature = hex(&c
            .key
            .sign(format!("{timestamp}{event}").as_bytes())
            .to_bytes());
        let headers = vec![
            ("X-Bot-Appid".into(), c.app_id.clone()),
            ("X-Signature-Timestamp".into(), timestamp),
            ("X-Signature-Ed25519".into(), signature),
        ];
        assert_eq!(
            c.webhook("POST", "", &headers, event.as_bytes()).status,
            200
        );
        assert!(c.ready());
        assert_eq!(
            c.webhook("POST", "", &headers, event.as_bytes()).status,
            200
        );
        assert_eq!(c.fetch("ana", "").unwrap().len(), 1);
        assert_eq!(c.webhook("POST", "", &headers, b"{}").status, 401);
        c.forget_room("ana");
        assert!(c.fetch("ana", "").is_err());
    }
}
