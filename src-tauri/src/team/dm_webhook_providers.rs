//! First-party Maquina adapters for provider APIs; no external agent runtime.
//! Protocol sources:
//! https://whatsapp.github.io/WhatsApp-Nodejs-SDK/api-reference/webhooks/start/
//! https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/
//! https://developers.line.biz/en/reference/messaging-api/
//! https://www.twilio.com/docs/usage/security
//! https://www.twilio.com/docs/messaging/api/message-resource
use super::dm::{DmClient, DmConnection, DmMsg};
use super::dm_ingress::WebhookResponse;
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use reqwest::{blocking::Client, Method, Url};
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::Sha256;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

const QUEUE_LIMIT: usize = 256;
const BODY_LIMIT: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq)]
enum Provider {
    WhatsApp,
    Line,
    Sms,
}
struct Credentials {
    access: String,
    secret: String,
    verify: String,
}
struct Adapter {
    provider: Provider,
    endpoint: String,
    account: String,
    from: String,
    public_url: String,
    credentials: Credentials,
    http: Client,
    inbox: Mutex<Inbox>,
    ready: AtomicBool,
    identity: Mutex<String>,
}
#[derive(Default)]
struct Inbox {
    sequence: u64,
    rooms: HashMap<String, Room>,
}
#[derive(Default)]
struct Room {
    messages: VecDeque<(u64, DmMsg)>,
    seen: VecDeque<String>,
    floor: u64,
    overflow: bool,
}

pub(super) fn client(
    platform: &str,
    token: &str,
    connection: &DmConnection,
) -> Result<Arc<dyn DmClient>, String> {
    let provider = match platform {
        "whatsapp" => Provider::WhatsApp,
        "line" => Provider::Line,
        "sms" => Provider::Sms,
        _ => return Err("Proveedor webhook desconocido".into()),
    };
    let raw: Value =
        serde_json::from_str(token).map_err(|_| "Las credenciales deben ser un objeto JSON")?;
    let field = |key: &str| -> Result<String, String> {
        raw[key]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .ok_or_else(|| format!("Falta la credencial {key}"))
    };
    let credentials = match provider {
        Provider::WhatsApp => Credentials {
            access: field("accessToken")?,
            secret: field("appSecret")?,
            verify: field("verifyToken")?,
        },
        Provider::Line => Credentials {
            access: field("accessToken")?,
            secret: field("channelSecret")?,
            verify: String::new(),
        },
        Provider::Sms => Credentials {
            access: String::new(),
            secret: field("authToken")?,
            verify: String::new(),
        },
    };
    let default_endpoint = match provider {
        Provider::WhatsApp => "https://graph.facebook.com/v24.0",
        Provider::Line => "https://api.line.me",
        Provider::Sms => "https://api.twilio.com",
    };
    let endpoint = if connection.endpoint.trim().is_empty() {
        default_endpoint
    } else {
        connection.endpoint.trim()
    };
    let url = Url::parse(endpoint).map_err(|_| "URL de API inválida")?;
    let official = match provider {
        Provider::WhatsApp => "graph.facebook.com",
        Provider::Line => "api.line.me",
        Provider::Sms => "api.twilio.com",
    };
    let mut host_allowed =
        url.scheme() == "https" && url.host_str() == Some(official) && url.port().is_none();
    if cfg!(test)
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
    {
        host_allowed = true;
    }
    if !host_allowed
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(format!(
            "Usa la API oficial HTTPS de {official}, sin credenciales ni consulta en la URL"
        ));
    }
    let path = url.path().trim_end_matches('/');
    if provider == Provider::WhatsApp {
        if !path.strip_prefix("/v").is_some_and(|v| {
            v.split_once('.').is_some_and(|(a, b)| {
                !a.is_empty()
                    && !b.is_empty()
                    && a.bytes().all(|c| c.is_ascii_digit())
                    && b.bytes().all(|c| c.is_ascii_digit())
            })
        }) {
            return Err("WhatsApp: incluye una versión de Graph API, por ejemplo /v24.0".into());
        }
    } else if !path.is_empty() {
        return Err("La URL de API no debe incluir una ruta".into());
    }
    let account = connection.account.trim().to_string();
    match provider {
        Provider::WhatsApp if !digits(&account, 5, 32) => {
            return Err("WhatsApp: indica el Phone Number ID numérico".into())
        }
        Provider::Sms if !sid(&account, "AC") => {
            return Err("SMS: indica el Account SID de Twilio (AC…)".into())
        }
        Provider::Line if !account.is_empty() && !line_user(&account) => {
            return Err(
                "LINE: el ID opcional del bot debe ser U seguido de 32 caracteres hexadecimales"
                    .into(),
            )
        }
        _ => {}
    }
    let from = connection
        .options
        .get("fromNumber")
        .map(|s| s.trim())
        .unwrap_or("")
        .to_string();
    let public_url = connection
        .options
        .get("publicUrl")
        .map(|s| s.trim())
        .unwrap_or("")
        .to_string();
    if provider == Provider::Sms {
        if !e164(&from) {
            return Err("SMS: indica fromNumber con tu número Twilio + internacional".into());
        }
        let callback = Url::parse(&public_url)
            .map_err(|_| "SMS: falta publicUrl, la URL pública exacta del webhook")?;
        if callback.scheme() != "https"
            || callback.host_str().is_none()
            || !callback.username().is_empty()
            || callback.password().is_some()
            || callback.fragment().is_some()
        {
            return Err("SMS: publicUrl debe ser la URL HTTPS pública exacta, sin credenciales ni fragmento".into());
        }
    }
    let http = Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    Ok(Arc::new(Adapter {
        provider,
        endpoint: endpoint.trim_end_matches('/').into(),
        account,
        from,
        public_url,
        credentials,
        http,
        inbox: Mutex::new(Inbox::default()),
        ready: AtomicBool::new(false),
        identity: Mutex::new(String::new()),
    }))
}
fn digits(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit())
}
pub(super) fn e164(s: &str) -> bool {
    s.strip_prefix('+')
        .is_some_and(|s| digits(s, 7, 15) && !s.starts_with('0'))
}
fn line_user(s: &str) -> bool {
    s.len() == 33 && s.starts_with('U') && s[1..].bytes().all(|c| c.is_ascii_hexdigit())
}
pub(super) fn sid(s: &str, prefix: &str) -> bool {
    s.len() == 34 && s.starts_with(prefix) && s[2..].bytes().all(|c| c.is_ascii_hexdigit())
}
fn response(status: u16, body: &str) -> WebhookResponse {
    WebhookResponse {
        status,
        content_type: "text/plain; charset=utf-8",
        body: body.into(),
    }
}
pub(super) fn header<'a>(headers: &'a [(String, String)], key: &str) -> Option<&'a str> {
    let mut values = headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case(key));
    let value = values.next()?.1.as_str();
    if values.next().is_some() {
        return None;
    }
    Some(value)
}
fn hmac256(secret: &str, bytes: &[u8], signature: &[u8]) -> bool {
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(bytes);
    mac.verify_slice(signature).is_ok()
}
fn hex(bytes: &str) -> Option<Vec<u8>> {
    if bytes.len() != 64 || !bytes.is_ascii() {
        return None;
    }
    (0..bytes.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&bytes[i..i + 2], 16).ok())
        .collect()
}
pub(super) fn form(bytes: &[u8]) -> Result<BTreeMap<String, String>, String> {
    let input = std::str::from_utf8(bytes).map_err(|_| "Formulario inválido")?;
    // Reject bad escapes instead of silently changing signed input.
    let raw = input.as_bytes();
    for i in 0..raw.len() {
        if raw[i] == b'%'
            && (i + 2 >= raw.len()
                || !raw[i + 1].is_ascii_hexdigit()
                || !raw[i + 2].is_ascii_hexdigit())
        {
            return Err("Escape inválido".into());
        }
    }
    let parsed =
        Url::parse(&format!("http://localhost/?{input}")).map_err(|_| "Formulario inválido")?;
    let mut out = BTreeMap::new();
    for (key, value) in parsed.query_pairs() {
        // These provider contracts use unique fields. Ambiguous duplicates are rejected.
        if out.insert(key.into_owned(), value.into_owned()).is_some() {
            return Err("Parámetro duplicado".into());
        }
    }
    Ok(out)
}
fn cursor(value: &str) -> Result<(u64, Option<String>), String> {
    if value.is_empty() || value == "0" {
        return Ok((0, None));
    }
    let (number, event) = value.split_once(':').ok_or("Cursor de webhook inválido")?;
    let number = number.parse().map_err(|_| "Cursor de webhook inválido")?;
    let id = STANDARD
        .decode(event)
        .map_err(|_| "Cursor de webhook inválido")?;
    Ok((
        number,
        Some(String::from_utf8(id).map_err(|_| "Cursor de webhook inválido")?),
    ))
}

impl Adapter {
    fn valid_user(&self, user: &str) -> bool {
        match self.provider {
            Provider::WhatsApp => digits(user, 7, 15) && !user.starts_with('0'),
            Provider::Line => line_user(user),
            Provider::Sms => e164(user) && user != self.from,
        }
    }
    fn api(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        fields: Option<&[(&str, &str)]>,
    ) -> Result<Value, String> {
        let mut req = self
            .http
            .request(method, format!("{}{path}", self.endpoint));
        if self.provider == Provider::Sms {
            req = req.basic_auth(&self.account, Some(&self.credentials.secret));
        } else {
            req = req.bearer_auth(&self.credentials.access);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        if let Some(fields) = fields {
            req = req.form(fields);
        }
        let result = req
            .send()
            .map_err(|e| format!("Sin conexión con el proveedor: {}", e.without_url()))?;
        if !result.status().is_success() {
            return Err(format!(
                "El proveedor rechazó la solicitud (HTTP {})",
                result.status().as_u16()
            ));
        }
        let mut bytes = Vec::new();
        result
            .take(BODY_LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Respuesta incompleta")?;
        if bytes.len() > BODY_LIMIT {
            return Err("Respuesta de API demasiado grande".into());
        }
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes).map_err(|_| "Respuesta de API inválida".into())
    }
    fn enqueue(&self, user: &str, id: &str, text: &str) -> Result<(), String> {
        if !self.valid_user(user) || id.is_empty() || id.len() > 1024 || text.is_empty() {
            return Ok(());
        }
        if self
            .identity
            .lock()
            .map(|own| !own.is_empty() && own.as_str() == user)
            .unwrap_or(true)
        {
            return Ok(());
        }
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        if !inbox
            .rooms
            .get(user)
            .is_some_and(|room| !room.seen.iter().any(|seen| seen == id))
        {
            return Ok(());
        }
        inbox.sequence = inbox.sequence.checked_add(1).ok_or("Cursor agotado")?;
        let sequence = inbox.sequence;
        let room = inbox.rooms.get_mut(user).unwrap();
        room.seen.push_back(id.into());
        if room.seen.len() > QUEUE_LIMIT * 2 {
            room.seen.pop_front();
        }
        room.messages.push_back((
            sequence,
            DmMsg {
                id: format!("{sequence}:{}", STANDARD.encode(id)),
                author: user.into(),
                text: text.into(),
                files: Vec::new(),
            },
        ));
        if room.messages.len() > QUEUE_LIMIT {
            room.messages.pop_front();
            room.overflow = true;
        }
        Ok(())
    }
    fn whatsapp_webhook(
        &self,
        method: &str,
        query: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> WebhookResponse {
        if method == "GET" {
            let Ok(params) = form(query.trim_start_matches('?').as_bytes()) else {
                return response(400, "Invalid query");
            };
            if params.get("hub.mode").map(String::as_str) == Some("subscribe")
                && params.get("hub.verify_token") == Some(&self.credentials.verify)
            {
                if let Some(challenge) = params
                    .get("hub.challenge")
                    .filter(|s| !s.is_empty() && s.len() <= 1024)
                {
                    self.ready.store(true, Ordering::Release);
                    return response(200, challenge);
                }
            }
            return response(403, "Verification failed");
        }
        if method != "POST" {
            return response(405, "Method not allowed");
        }
        let signature = header(headers, "x-hub-signature-256")
            .and_then(|s| s.strip_prefix("sha256="))
            .and_then(hex);
        if !signature.is_some_and(|s| hmac256(&self.credentials.secret, body, &s)) {
            return response(401, "Invalid signature");
        }
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(400, "Invalid JSON");
        };
        if payload["object"] != "whatsapp_business_account" {
            return response(400, "Unexpected object");
        }
        let Some(entries) = payload["entry"].as_array() else {
            return response(400, "Missing entry");
        };
        for entry in entries {
            for change in entry["changes"].as_array().into_iter().flatten() {
                let value = &change["value"];
                if change["field"] != "messages"
                    || value["metadata"]["phone_number_id"].as_str() != Some(self.account.as_str())
                {
                    continue;
                }
                self.ready.store(true, Ordering::Release);
                for msg in value["messages"].as_array().into_iter().flatten() {
                    if msg["type"] != "text" {
                        continue;
                    }
                    if self
                        .enqueue(
                            msg["from"].as_str().unwrap_or(""),
                            msg["id"].as_str().unwrap_or(""),
                            msg["text"]["body"].as_str().unwrap_or(""),
                        )
                        .is_err()
                    {
                        return response(503, "Inbox unavailable");
                    }
                }
            }
        }
        response(200, "OK")
    }
    fn line_webhook(
        &self,
        method: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> WebhookResponse {
        if method != "POST" {
            return response(405, "Method not allowed");
        }
        let signature = header(headers, "x-line-signature").and_then(|s| STANDARD.decode(s).ok());
        if !signature.is_some_and(|s| hmac256(&self.credentials.secret, body, &s)) {
            return response(401, "Invalid signature");
        }
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(400, "Invalid JSON");
        };
        let Some(events) = payload["events"].as_array() else {
            return response(400, "Missing events");
        };
        let identity = self.identity.lock().map(|s| s.clone()).unwrap_or_default();
        let expected = if self.account.is_empty() {
            &identity
        } else {
            &self.account
        };
        if !expected.is_empty() && payload["destination"].as_str() != Some(expected.as_str()) {
            return response(403, "Unexpected destination");
        }
        self.ready.store(true, Ordering::Release);
        for event in events {
            if event["type"] != "message"
                || event["source"]["type"] != "user"
                || event["message"]["type"] != "text"
            {
                continue;
            }
            let id = event["webhookEventId"]
                .as_str()
                .or_else(|| event["message"]["id"].as_str())
                .unwrap_or("");
            if self
                .enqueue(
                    event["source"]["userId"].as_str().unwrap_or(""),
                    id,
                    event["message"]["text"].as_str().unwrap_or(""),
                )
                .is_err()
            {
                return response(503, "Inbox unavailable");
            }
        }
        response(200, "OK")
    }
    fn sms_webhook(
        &self,
        method: &str,
        query: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> WebhookResponse {
        if method != "POST" {
            return response(405, "Method not allowed");
        }
        if !header(headers, "content-type").is_some_and(|s| {
            s.split(';').next().is_some_and(|v| {
                v.trim()
                    .eq_ignore_ascii_case("application/x-www-form-urlencoded")
            })
        }) {
            return response(415, "Expected form body");
        }
        let Ok(params) = form(body) else {
            return response(400, "Invalid form");
        };
        let Ok(callback) = Url::parse(&self.public_url) else {
            return response(503, "Callback unavailable");
        };
        if callback.query().unwrap_or("") != query.trim_start_matches('?') {
            return response(403, "Unexpected query");
        }
        let mut signed = self.public_url.clone();
        for (key, value) in &params {
            signed.push_str(key);
            signed.push_str(value);
        }
        let signature = header(headers, "x-twilio-signature").and_then(|s| STANDARD.decode(s).ok());
        let Ok(mut mac) = Hmac::<Sha1>::new_from_slice(self.credentials.secret.as_bytes()) else {
            return response(503, "Signature unavailable");
        };
        mac.update(signed.as_bytes());
        if !signature.is_some_and(|s| mac.verify_slice(&s).is_ok()) {
            return response(401, "Invalid signature");
        }
        if params.get("AccountSid") != Some(&self.account) || params.get("To") != Some(&self.from) {
            return response(403, "Unexpected account");
        }
        self.ready.store(true, Ordering::Release);
        let id = params.get("MessageSid").map(String::as_str).unwrap_or("");
        if sid(id, "SM") || sid(id, "MM") {
            if self
                .enqueue(
                    params.get("From").map(String::as_str).unwrap_or(""),
                    id,
                    params.get("Body").map(String::as_str).unwrap_or(""),
                )
                .is_err()
            {
                return response(503, "Inbox unavailable");
            }
        }
        WebhookResponse {
            status: 200,
            content_type: "application/xml; charset=utf-8",
            body: "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response/>".into(),
        }
    }
}

impl DmClient for Adapter {
    fn me(&self) -> Result<(String, String), String> {
        match self.provider {
            Provider::WhatsApp => {
                let me = self.api(
                    Method::GET,
                    &format!(
                        "/{}?fields=id,verified_name,display_phone_number",
                        self.account
                    ),
                    None,
                    None,
                )?;
                if me["id"].as_str() != Some(self.account.as_str()) {
                    return Err("WhatsApp: el token no corresponde al Phone Number ID".into());
                }
                *self
                    .identity
                    .lock()
                    .map_err(|_| "Identidad no disponible")? = me["display_phone_number"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .filter(|c| c.is_ascii_digit())
                    .collect();
                Ok((
                    self.account.clone(),
                    me["verified_name"]
                        .as_str()
                        .or_else(|| me["display_phone_number"].as_str())
                        .unwrap_or("WhatsApp")
                        .into(),
                ))
            }
            Provider::Line => {
                let me = self.api(Method::GET, "/v2/bot/info", None, None)?;
                let id = me["userId"]
                    .as_str()
                    .filter(|s| line_user(s))
                    .ok_or("LINE: respuesta de identidad inválida")?;
                if !self.account.is_empty() && id != self.account {
                    return Err("LINE: el token no corresponde al ID del bot".into());
                }
                *self
                    .identity
                    .lock()
                    .map_err(|_| "Identidad no disponible")? = id.into();
                Ok((
                    id.into(),
                    me["displayName"].as_str().unwrap_or("LINE").into(),
                ))
            }
            Provider::Sms => {
                let me = self.api(
                    Method::GET,
                    &format!("/2010-04-01/Accounts/{}.json", self.account),
                    None,
                    None,
                )?;
                if me["sid"].as_str() != Some(self.account.as_str()) || me["status"] != "active" {
                    return Err("SMS: la cuenta Twilio no está activa o no coincide".into());
                }
                let numbers = self.api(
                    Method::GET,
                    &format!(
                        "/2010-04-01/Accounts/{}/IncomingPhoneNumbers.json?PhoneNumber=%2B{}",
                        self.account,
                        &self.from[1..]
                    ),
                    None,
                    None,
                )?;
                if !numbers["incoming_phone_numbers"]
                    .as_array()
                    .is_some_and(|ns| {
                        ns.iter().any(|n| {
                            n["phone_number"].as_str() == Some(self.from.as_str())
                                && n["capabilities"]["sms"] == true
                        })
                    })
                {
                    return Err("SMS: el número no pertenece a esta cuenta o no permite SMS".into());
                }
                Ok((
                    self.from.clone(),
                    me["friendly_name"].as_str().unwrap_or("Twilio SMS").into(),
                ))
            }
        }
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        if !self.valid_user(user) {
            return Err("Identificador de destinatario inválido".into());
        }
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        inbox.rooms.entry(user.into()).or_default();
        Ok(user.into())
    }
    fn restore_room(&self, room: &str, user: &str, after: &str) -> Result<(), String> {
        if room != user || !self.valid_user(user) {
            return Err("Sala de destinatario inválida".into());
        }
        let (floor, last) = cursor(after)?;
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        inbox.sequence = inbox.sequence.max(floor);
        let room = inbox.rooms.entry(room.into()).or_default();
        room.floor = floor;
        if let Some(last) = last {
            room.seen.push_back(last);
        }
        Ok(())
    }
    fn forget_room(&self, room: &str) {
        if let Ok(mut inbox) = self.inbox.lock() {
            inbox.rooms.remove(room);
        }
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        if self.valid_user(user) {
            Ok(user.into())
        } else {
            Err("Destinatario inválido".into())
        }
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        let room = inbox
            .rooms
            .get_mut(room)
            .ok_or("Destinatario no vinculado")?;
        let latest = room
            .messages
            .back()
            .map(|(_, m)| m.id.clone())
            .unwrap_or_else(|| format!("{}:", room.floor));
        room.floor = cursor(&latest)?.0;
        room.messages.clear();
        room.overflow = false;
        Ok(latest)
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let floor = cursor(after)?.0;
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        let room = inbox
            .rooms
            .get_mut(room)
            .ok_or("Destinatario no vinculado")?;
        room.floor = room.floor.max(floor);
        while room.messages.front().is_some_and(|(n, _)| *n <= room.floor) {
            room.messages.pop_front();
        }
        if room.overflow {
            room.overflow = false;
            return Err("El buzón superó 256 mensajes; se perdieron los más antiguos".into());
        }
        Ok(room
            .messages
            .iter()
            .map(|(_, m)| DmMsg {
                id: m.id.clone(),
                author: m.author.clone(),
                text: m.text.clone(),
                files: Vec::new(),
            })
            .collect())
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        if !self.valid_user(room) {
            return Err("Destinatario inválido".into());
        }
        if !self
            .inbox
            .lock()
            .map_err(|_| "Buzón no disponible")?
            .rooms
            .contains_key(room)
        {
            return Err("Destinatario no vinculado".into());
        }
        match self.provider {
            Provider::WhatsApp => {
                if text.chars().count() > 4096 {
                    return Err("WhatsApp: el texto supera 4096 caracteres".into());
                }
                let result=self.api(Method::POST,&format!("/{}/messages",self.account),Some(json!({"messaging_product":"whatsapp","recipient_type":"individual","to":room,"type":"text","text":{"preview_url":false,"body":text}})),None)?;
                if result["messages"][0]["id"].as_str().is_none() {
                    return Err("WhatsApp: no confirmó el envío".into());
                }
            }
            Provider::Line => {
                if text.chars().count() > 5000 {
                    return Err("LINE: el texto supera 5000 caracteres".into());
                }
                self.api(
                    Method::POST,
                    "/v2/bot/message/push",
                    Some(json!({"to":room,"messages":[{"type":"text","text":text}]})),
                    None,
                )?;
            }
            Provider::Sms => {
                if text.chars().count() > 1600 {
                    return Err("SMS: el texto supera 1600 caracteres".into());
                }
                let result = self.api(
                    Method::POST,
                    &format!("/2010-04-01/Accounts/{}/Messages.json", self.account),
                    None,
                    Some(&[("From", self.from.as_str()), ("To", room), ("Body", text)]),
                )?;
                if !result["sid"]
                    .as_str()
                    .is_some_and(|s| sid(s, "SM") || sid(s, "MM"))
                {
                    return Err("SMS: Twilio no confirmó el envío".into());
                }
            }
        }
        Ok(())
    }
    fn send_file(&self, _room: &str, _path: &Path, _name: &str) -> Result<(), String> {
        Err("Esta conexión admite texto; el envío de archivos todavía no está disponible".into())
    }
    fn download(&self, _url: &str) -> Result<Vec<u8>, String> {
        Err("Esta conexión admite texto; la descarga de archivos todavía no está disponible".into())
    }
    fn webhook_enabled(&self) -> bool {
        true
    }
    fn ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }
    fn webhook(
        &self,
        method: &str,
        query: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> WebhookResponse {
        if body.len() > BODY_LIMIT {
            return response(413, "Body too large");
        }
        match self.provider {
            Provider::WhatsApp => self.whatsapp_webhook(method, query, headers, body),
            Provider::Line => self.line_webhook(method, headers, body),
            Provider::Sms => self.sms_webhook(method, query, headers, body),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;
    const WA: &str = "123456789012345";
    const PHONE: &str = "12025550101";
    const OTHER: &str = "12025550102";
    const BOT: &str = "U11111111111111111111111111111111";
    const USER: &str = "U22222222222222222222222222222222";
    const ACCOUNT: &str = "AC11111111111111111111111111111111";
    const MESSAGE: &str = "SM11111111111111111111111111111111";
    fn config(platform: &str, endpoint: &str) -> DmConnection {
        DmConnection {
            endpoint: endpoint.into(),
            account: match platform {
                "whatsapp" => WA,
                "line" => BOT,
                _ => ACCOUNT,
            }
            .into(),
            options: HashMap::from([
                ("fromNumber".into(), "+12025550100".into()),
                (
                    "publicUrl".into(),
                    "https://example.com/hooks/sms?key=value".into(),
                ),
            ]),
        }
    }
    fn credentials(platform: &str) -> String {
        match platform {
            "whatsapp" => {
                json!({"accessToken":"access","appSecret":"secret","verifyToken":"verify"})
            }
            "line" => json!({"accessToken":"access","channelSecret":"secret"}),
            _ => json!({"authToken":"secret"}),
        }
        .to_string()
    }
    fn adapter(platform: &str) -> Arc<dyn DmClient> {
        client(platform, &credentials(platform), &config(platform, "")).unwrap()
    }
    fn signed(platform: &str, payload: &Value) -> (Vec<(String, String)>, Vec<u8>) {
        let bytes = serde_json::to_vec(payload).unwrap();
        let mut mac = Hmac::<Sha256>::new_from_slice(b"secret").unwrap();
        mac.update(&bytes);
        let digest = mac.finalize().into_bytes();
        let header = if platform == "whatsapp" {
            (
                "X-Hub-Signature-256".into(),
                format!(
                    "sha256={}",
                    digest
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect::<String>()
                ),
            )
        } else {
            ("X-Line-Signature".into(), STANDARD.encode(digest))
        };
        (vec![header], bytes)
    }
    fn wa_event(user: &str, id: &str, text: &str) -> Value {
        json!({"object":"whatsapp_business_account","entry":[{"changes":[{"field":"messages","value":{"metadata":{"phone_number_id":WA},"messages":[{"type":"text","from":user,"id":id,"text":{"body":text}}]}}]}]})
    }
    fn line_event(user: &str, id: &str, text: &str) -> Value {
        json!({"destination":BOT,"events":[{"type":"message","webhookEventId":id,"source":{"type":"user","userId":user},"message":{"type":"text","id":id,"text":text}}]})
    }
    fn submit(c: &Arc<dyn DmClient>, platform: &str, payload: Value) -> u16 {
        let (headers, body) = signed(platform, &payload);
        c.webhook("POST", "", &headers, &body).status
    }
    #[test]
    fn webhook_config_rejects_unofficial_credential_targets() {
        for platform in ["whatsapp", "line", "sms"] {
            for endpoint in [
                "https://example.com",
                "https://api.line.me@evil.test",
                "http://api.twilio.com",
                "https://api.line.me/?secret=x",
            ] {
                assert!(client(
                    platform,
                    &credentials(platform),
                    &config(platform, endpoint)
                )
                .is_err());
            }
        }
        assert!(client("sms", r#"{"authToken":"secret"}"#, &DmConnection::default()).is_err());
        assert!(client("line", "not JSON", &config("line", "")).is_err());
    }
    #[test]
    fn whatsapp_challenge_and_raw_signature_validation() {
        let c = adapter("whatsapp");
        assert!(!c.ready());
        assert!(c.webhook_enabled());
        assert_eq!(
            c.webhook(
                "GET",
                "hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123",
                &[],
                &[]
            )
            .status,
            403
        );
        let result = c.webhook(
            "GET",
            "hub.mode=subscribe&hub.verify_token=verify&hub.challenge=123",
            &[],
            &[],
        );
        assert_eq!(result.status, 200);
        assert_eq!(result.body, "123");
        assert!(c.ready());
        c.open_dm(PHONE).unwrap();
        let (headers, mut body) = signed("whatsapp", &wa_event(PHONE, "m1", "hello"));
        assert_eq!(c.webhook("POST", "", &[], &body).status, 401);
        body.push(b' ');
        assert_eq!(c.webhook("POST", "", &headers, &body).status, 401);
        assert!(c.fetch(PHONE, "0").unwrap().is_empty());
        assert_eq!(submit(&c, "whatsapp", wa_event(PHONE, "m1", "hello")), 200);
        assert_eq!(submit(&c, "whatsapp", wa_event(PHONE, "m1", "hello")), 200);
        assert_eq!(c.fetch(PHONE, "0").unwrap().len(), 1);
    }
    #[test]
    fn whatsapp_only_authorized_rooms_queue_and_forget_erases_them() {
        let c = adapter("whatsapp");
        assert_eq!(
            submit(&c, "whatsapp", wa_event(PHONE, "old", "before pairing")),
            200
        );
        c.open_dm(PHONE).unwrap();
        c.open_dm(OTHER).unwrap();
        assert!(c.fetch(PHONE, "0").unwrap().is_empty());
        submit(&c, "whatsapp", wa_event(PHONE, "one", "alice"));
        submit(&c, "whatsapp", wa_event(OTHER, "two", "bob"));
        submit(&c, "whatsapp", wa_event("12025550999", "three", "outsider"));
        let a = c.fetch(PHONE, "0").unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].text, "alice");
        assert_eq!(c.fetch(OTHER, "0").unwrap()[0].text, "bob");
        assert!(c.fetch(PHONE, &a[0].id).unwrap().is_empty());
        c.forget_room(OTHER);
        submit(&c, "whatsapp", wa_event(OTHER, "four", "forgotten"));
        c.open_dm(OTHER).unwrap();
        assert!(c.fetch(OTHER, "0").unwrap().is_empty());
    }
    #[test]
    fn line_verification_filters_groups_destination_duplicates_and_media() {
        let c = adapter("line");
        c.open_dm(USER).unwrap();
        assert_eq!(
            submit(&c, "line", json!({"destination":BOT,"events":[]})),
            200
        );
        assert!(c.ready());
        let (headers, body) = signed("line", &line_event(USER, "one", "hello"));
        assert_eq!(c.webhook("POST", "", &[], &body).status, 401);
        let mut duplicate = headers.clone();
        duplicate.extend(headers);
        assert_eq!(c.webhook("POST", "", &duplicate, &body).status, 401);
        submit(&c, "line", line_event(USER, "one", "hello"));
        submit(&c, "line", line_event(USER, "one", "hello"));
        let mut group = line_event(USER, "two", "group");
        group["events"][0]["source"]["type"] = json!("group");
        submit(&c, "line", group);
        let mut image = line_event(USER, "three", "image");
        image["events"][0]["message"]["type"] = json!("image");
        submit(&c, "line", image);
        let mut wrong = line_event(USER, "four", "wrong");
        wrong["destination"] = json!(USER);
        assert_eq!(submit(&c, "line", wrong), 403);
        assert_eq!(c.fetch(USER, "0").unwrap().len(), 1);
    }
    fn sms_request(public_url: &str, body: &str) -> Vec<(String, String)> {
        let params = form(body.as_bytes()).unwrap();
        let mut input = public_url.to_string();
        for (k, v) in params {
            input.push_str(&k);
            input.push_str(&v);
        }
        let mut mac = Hmac::<Sha1>::new_from_slice(b"secret").unwrap();
        mac.update(input.as_bytes());
        vec![
            (
                "Content-Type".into(),
                "application/x-www-form-urlencoded; charset=UTF-8".into(),
            ),
            (
                "X-Twilio-Signature".into(),
                STANDARD.encode(mac.finalize().into_bytes()),
            ),
        ]
    }
    fn sms_body(user: &str) -> String {
        format!("AccountSid={ACCOUNT}&MessageSid={MESSAGE}&From=%2B{user}&To=%2B12025550100&Body=hello%20world")
    }
    #[test]
    fn sms_checks_signature_full_public_url_and_returns_empty_twiml() {
        let c = adapter("sms");
        c.open_dm(&format!("+{PHONE}")).unwrap();
        let body = sms_body(PHONE);
        let headers = sms_request("https://example.com/hooks/sms?key=value", &body);
        assert_eq!(
            c.webhook("POST", "key=value", &[], body.as_bytes()).status,
            415
        );
        assert_eq!(
            c.webhook("POST", "key=wrong", &headers, body.as_bytes())
                .status,
            403
        );
        let mut altered = body.clone();
        altered.push_str("!");
        assert_eq!(
            c.webhook("POST", "key=value", &headers, altered.as_bytes())
                .status,
            401
        );
        let result = c.webhook("POST", "key=value", &headers, body.as_bytes());
        assert_eq!(result.status, 200);
        assert!(result.content_type.starts_with("application/xml"));
        assert!(result.body.ends_with("<Response/>"));
        assert!(c.ready());
        c.webhook("POST", "key=value", &headers, body.as_bytes());
        let messages = c.fetch(&format!("+{PHONE}"), "0").unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text, "hello world");
        let bad = body.replace(ACCOUNT, "AC22222222222222222222222222222222");
        let headers = sms_request("https://example.com/hooks/sms?key=value", &bad);
        assert_eq!(
            c.webhook("POST", "key=value", &headers, bad.as_bytes())
                .status,
            403
        );
    }
    #[test]
    fn webhook_queue_restore_baseline_and_overflow() {
        let c = adapter("line");
        c.open_dm(USER).unwrap();
        submit(&c, "line", line_event(USER, "old", "old"));
        let baseline = c.latest(USER).unwrap();
        assert!(c.fetch(USER, &baseline).unwrap().is_empty());
        let restored = adapter("line");
        restored.restore_room(USER, USER, &baseline).unwrap();
        submit(&restored, "line", line_event(USER, "old", "old"));
        assert!(restored.fetch(USER, &baseline).unwrap().is_empty());
        submit(&restored, "line", line_event(USER, "new", "new"));
        let messages = restored.fetch(USER, &baseline).unwrap();
        assert_eq!(messages.len(), 1);
        assert!(cursor(&messages[0].id).unwrap().0 > cursor(&baseline).unwrap().0);
        for n in 0..300 {
            submit(&c, "line", line_event(USER, &format!("event-{n}"), "text"));
        }
        assert!(c.fetch(USER, &baseline).err().unwrap().contains("256"));
        assert_eq!(c.fetch(USER, &baseline).unwrap().len(), 256);
    }
    struct Server {
        endpoint: String,
        handle: thread::JoinHandle<Vec<(String, String, String)>>,
    }
    fn fixture(responses: Vec<Value>) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for result in responses {
                let start = std::time::Instant::now();
                let mut stream = loop {
                    match listener.accept() {
                        Ok((s, _)) => break s,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(start.elapsed() < Duration::from_secs(10));
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(e) => panic!("{e}"),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let request = line.trim().to_string();
                let mut length = 0;
                let mut auth = String::new();
                loop {
                    line.clear();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            length = v.trim().parse::<usize>().unwrap();
                        }
                        if k.eq_ignore_ascii_case("authorization") {
                            auth = v.trim().into();
                        }
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                requests.push((request, auth, String::from_utf8(body).unwrap()));
                let response = result.to_string();
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",response.len()).unwrap();
            }
            requests
        });
        Server { endpoint, handle }
    }
    #[test]
    fn webhook_official_api_identity_and_send_shapes() {
        let server = fixture(vec![
            json!({"id":WA,"verified_name":"Maquina","display_phone_number":"+12025550100"}),
            json!({"messages":[{"id":"wamid.1"}]}),
        ]);
        let c = client(
            "whatsapp",
            &credentials("whatsapp"),
            &config("whatsapp", &format!("{}/v24.0", server.endpoint)),
        )
        .unwrap();
        assert_eq!(c.me().unwrap().0, WA);
        assert!(!c.ready());
        c.open_dm(PHONE).unwrap();
        c.send(PHONE, "hola").unwrap();
        let requests = server.handle.join().unwrap();
        assert_eq!(
            requests[0].0,
            format!("GET /v24.0/{WA}?fields=id,verified_name,display_phone_number HTTP/1.1")
        );
        assert_eq!(requests[1].1, "Bearer access");
        let data: Value = serde_json::from_str(&requests[1].2).unwrap();
        assert_eq!(data["text"]["body"], "hola");
        assert_eq!(data["messaging_product"], "whatsapp");
        let server = fixture(vec![
            json!({"userId":BOT,"displayName":"Maquina"}),
            json!({}),
        ]);
        let c = client(
            "line",
            &credentials("line"),
            &config("line", &server.endpoint),
        )
        .unwrap();
        assert_eq!(c.me().unwrap().0, BOT);
        c.open_dm(USER).unwrap();
        c.send(USER, "hola").unwrap();
        let requests = server.handle.join().unwrap();
        assert_eq!(requests[0].0, "GET /v2/bot/info HTTP/1.1");
        assert_eq!(requests[1].0, "POST /v2/bot/message/push HTTP/1.1");
        let data: Value = serde_json::from_str(&requests[1].2).unwrap();
        assert_eq!(data["to"], USER);
        assert_eq!(data["messages"][0]["text"], "hola");
        let server = fixture(vec![
            json!({"sid":ACCOUNT,"status":"active","friendly_name":"Maquina"}),
            json!({"incoming_phone_numbers":[{"phone_number":"+12025550100","capabilities":{"sms":true}}]}),
            json!({"sid":MESSAGE}),
        ]);
        let c = client("sms", &credentials("sms"), &config("sms", &server.endpoint)).unwrap();
        assert_eq!(c.me().unwrap().0, "+12025550100");
        c.open_dm(&format!("+{PHONE}")).unwrap();
        c.send(&format!("+{PHONE}"), "hola").unwrap();
        let requests = server.handle.join().unwrap();
        assert!(requests[0].1.starts_with("Basic "));
        assert_eq!(
            requests[2].0,
            format!("POST /2010-04-01/Accounts/{ACCOUNT}/Messages.json HTTP/1.1")
        );
        let params = form(requests[2].2.as_bytes()).unwrap();
        assert_eq!(params["To"], format!("+{PHONE}"));
        assert_eq!(params["From"], "+12025550100");
        assert_eq!(params["Body"], "hola");
    }
    #[test]
    fn twilio_documented_signature_vector() {
        // Exact primary Twilio documentation vector independently checks the algorithm.
        let input="https://example.com/myapp.php?foo=1&bar=2CallSidCA1234567890ABCDECaller+14158675310Digits1234From+14158675310To+18005551212";
        let mut mac = Hmac::<Sha1>::new_from_slice(b"12345").unwrap();
        mac.update(input.as_bytes());
        assert_eq!(
            STANDARD.encode(mac.finalize().into_bytes()),
            "L/OH5YylLD5NRKLltdqwSvS0BnU="
        );
        assert!(form(b"From=a&From=b").is_err());
        assert!(form(b"From=%xx").is_err());
    }
}
