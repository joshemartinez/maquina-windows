//! Independent Maquina enterprise transports. Official protocol references:
//! https://developers.google.com/workspace/chat/verify-requests-from-chat
//! https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces/findDirectMessage
//! https://developers.google.com/identity/protocols/oauth2/service-account
//! https://open.feishu.cn/document/server-docs/im-v1/message/create
//! https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
//! https://kb.synology.com/vi-vn/DSM/help/Chat/chat_integration?version=7
use super::dm::{DmClient, DmConnection, DmMsg};
use super::dm_ingress::WebhookResponse;
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use jsonwebtoken::{
    decode, decode_header, encode, jwk::JwkSet, Algorithm, DecodingKey, EncodingKey, Header,
    Validation,
};
use reqwest::{blocking::Client, Method, Url};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
const LIMIT: usize = 2 * 1024 * 1024;
const QUEUE: usize = 256;
const GOOGLE_OAUTH: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_KEYS: &str = "https://www.googleapis.com/oauth2/v3/certs";
#[derive(Clone, Copy, PartialEq)]
enum Provider {
    Google,
    Feishu,
    Synology,
}
struct Enterprise {
    provider: Provider,
    endpoint: String,
    account: String,
    credentials: Value,
    public_url: String,
    http: Client,
    token: Mutex<Option<(String, Instant)>>,
    keys: Mutex<Option<(JwkSet, Instant)>>,
    inbox: Mutex<Inbox>,
    identity: Mutex<String>,
    users: Mutex<HashMap<String, String>>,
    ready: AtomicBool,
    #[cfg(test)]
    oauth_url: String,
    #[cfg(test)]
    keys_url: String,
}
#[derive(Default)]
struct Inbox {
    sequence: u64,
    rooms: HashMap<String, Room>,
}
#[derive(Default)]
struct Room {
    user: String,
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
    Ok(Arc::new(enterprise(platform, token, connection)?))
}
fn enterprise(
    platform: &str,
    token: &str,
    connection: &DmConnection,
) -> Result<Enterprise, String> {
    let provider = match platform {
        "google-chat" => Provider::Google,
        "feishu" | "lark" => Provider::Feishu,
        "synology-chat" => Provider::Synology,
        _ => return Err("Proveedor empresarial desconocido".into()),
    };
    let credentials: Value =
        serde_json::from_str(token).map_err(|_| "Las credenciales deben ser JSON")?;
    let required = |field: &str| -> Result<(), String> {
        if credentials[field]
            .as_str()
            .is_some_and(|v| !v.trim().is_empty())
        {
            Ok(())
        } else {
            Err(format!("Falta la credencial {field}"))
        }
    };
    match provider {
        Provider::Google => {
            required("clientEmail")?;
            required("privateKey")?;
            EncodingKey::from_rsa_pem(credentials["privateKey"].as_str().unwrap().as_bytes())
                .map_err(|_| "Google Chat: clave privada RSA PEM inválida")?;
            if connection
                .options
                .get("googleAuth")
                .is_some_and(|v| v != "legacy")
            {
                return Err("Google Chat: usa una app independiente con Authentication Audience = HTTP endpoint URL; add-ons y Project Number JWT todavía no son compatibles".into());
            }
        }
        Provider::Feishu => {
            required("appSecret")?;
            required("verificationToken")?;
            if credentials["encryptKey"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
            {
                return Err("Feishu/Lark: desactiva el cifrado de eventos y elimina encryptKey; este adaptador verifica el Verification Token en eventos sin cifrar".into());
            }
        }
        Provider::Synology => {
            required("token")?;
        }
    }
    let default = match provider {
        Provider::Google => "https://chat.googleapis.com",
        Provider::Feishu if platform == "lark" => "https://open.larksuite.com",
        Provider::Feishu => "https://open.feishu.cn",
        Provider::Synology => "",
    };
    let endpoint = if connection.endpoint.trim().is_empty() {
        default
    } else {
        connection.endpoint.trim()
    };
    let url = Url::parse(endpoint).map_err(|_| "URL del servicio inválida")?;
    let mut allowed = match provider {
        Provider::Google => {
            url.scheme() == "https"
                && url.host_str() == Some("chat.googleapis.com")
                && url.port().is_none()
        }
        Provider::Feishu => {
            url.scheme() == "https"
                && matches!(
                    url.host_str(),
                    Some("open.feishu.cn" | "open.larksuite.com")
                )
                && url.port().is_none()
        }
        Provider::Synology => url.scheme() == "https" && url.host_str().is_some(),
    };
    if cfg!(test)
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
    {
        allowed = true;
    }
    if !allowed
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().trim_end_matches('/').is_empty()
    {
        return Err(
            "Usa la URL HTTPS base del servicio, sin credenciales, consulta, fragmento ni ruta"
                .into(),
        );
    }
    let account = connection.account.trim().to_string();
    if provider == Provider::Feishu && (!account.starts_with("cli_") || !safe_segment(&account)) {
        return Err("Feishu/Lark: indica el App ID cli_…".into());
    }
    let public_url = connection
        .options
        .get("publicUrl")
        .map(|s| s.trim())
        .unwrap_or("")
        .to_string();
    if provider == Provider::Google {
        let callback = Url::parse(&public_url)
            .map_err(|_| "Google Chat: indica publicUrl, la URL HTTPS exacta del webhook")?;
        if callback.scheme() != "https"
            || callback.host_str().is_none()
            || !callback.username().is_empty()
            || callback.password().is_some()
            || callback.fragment().is_some()
        {
            return Err("Google Chat: publicUrl debe ser una URL HTTPS pública sin credenciales ni fragmento".into());
        }
        if !credentials["clientEmail"]
            .as_str()
            .unwrap_or("")
            .ends_with(".iam.gserviceaccount.com")
        {
            return Err(
                "Google Chat: clientEmail debe ser una cuenta de servicio de Google".into(),
            );
        }
    }
    let http = Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    Ok(Enterprise {
        provider,
        endpoint: endpoint.trim_end_matches('/').into(),
        account,
        credentials,
        public_url,
        http,
        token: Mutex::new(None),
        keys: Mutex::new(None),
        inbox: Mutex::new(Inbox::default()),
        identity: Mutex::new(String::new()),
        users: Mutex::new(HashMap::new()),
        ready: AtomicBool::new(false),
        #[cfg(test)]
        oauth_url: GOOGLE_OAUTH.into(),
        #[cfg(test)]
        keys_url: GOOGLE_KEYS.into(),
    })
}
fn safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 255
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}
fn google_user(s: &str) -> bool {
    s.strip_prefix("users/")
        .is_some_and(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|c| c.is_ascii_digit()))
}
fn google_room(s: &str) -> bool {
    s.strip_prefix("spaces/").is_some_and(safe_segment)
}
fn feishu_user(s: &str) -> bool {
    s.starts_with("ou_") && safe_segment(s)
}
fn number(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 18
        && s.bytes().all(|c| c.is_ascii_digit())
        && s.parse::<u64>().is_ok_and(|n| n > 0)
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn response(status: u16, payload: Value) -> WebhookResponse {
    WebhookResponse {
        status,
        content_type: "application/json; charset=utf-8",
        body: payload.to_string(),
    }
}
fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let mut values = headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name));
    let value = values.next()?.1.as_str();
    if values.next().is_some() {
        None
    } else {
        Some(value)
    }
}
fn secret_eq(expected: &str, actual: &str) -> bool {
    let Ok(mut a) = Hmac::<Sha256>::new_from_slice(expected.as_bytes()) else {
        return false;
    };
    a.update(b"Maquina webhook credential");
    let signature = a.finalize().into_bytes();
    let Ok(mut b) = Hmac::<Sha256>::new_from_slice(actual.as_bytes()) else {
        return false;
    };
    b.update(b"Maquina webhook credential");
    b.verify_slice(&signature).is_ok()
}
fn cursor(value: &str) -> Result<(u64, Option<String>), String> {
    if value.is_empty() || value == "0" {
        return Ok((0, None));
    }
    let (seq, event) = value.split_once(':').ok_or("Cursor inválido")?;
    let seq = seq.parse().map_err(|_| "Cursor inválido")?;
    let event = String::from_utf8(STANDARD.decode(event).map_err(|_| "Cursor inválido")?)
        .map_err(|_| "Cursor inválido")?;
    Ok((seq, Some(event)))
}
impl Enterprise {
    fn user(&self, user: &str) -> bool {
        match self.provider {
            Provider::Google => google_user(user),
            Provider::Feishu => feishu_user(user),
            Provider::Synology => number(user),
        }
    }
    fn raw(
        &self,
        method: Method,
        url: &str,
        bearer: Option<&str>,
        body: Option<Value>,
        form: Option<&[(&str, String)]>,
    ) -> Result<Value, String> {
        let mut req = self.http.request(method, url);
        if let Some(token) = bearer {
            req = req.bearer_auth(token);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        if let Some(form) = form {
            req = req.form(form);
        }
        let result = req
            .send()
            .map_err(|e| format!("Sin conexión con el servicio: {}", e.without_url()))?;
        if !result.status().is_success() {
            return Err(format!(
                "El servicio devolvió HTTP {}",
                result.status().as_u16()
            ));
        }
        let mut bytes = Vec::new();
        result
            .take(LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Respuesta incompleta")?;
        if bytes.len() > LIMIT {
            return Err("Respuesta demasiado grande".into());
        }
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes).map_err(|_| "Respuesta JSON inválida".into())
    }
    fn access_token(&self) -> Result<String, String> {
        let mut cache = self
            .token
            .lock()
            .map_err(|_| "Credenciales no disponibles")?;
        if let Some((token, expiry)) = &*cache {
            if Instant::now() < *expiry {
                return Ok(token.clone());
            }
        }
        let result = if self.provider == Provider::Google {
            let key = EncodingKey::from_rsa_pem(
                self.credentials["privateKey"]
                    .as_str()
                    .unwrap_or("")
                    .as_bytes(),
            )
            .map_err(|_| "Clave RSA inválida")?;
            let assertion=encode(&Header::new(Algorithm::RS256),&json!({"iss":self.credentials["clientEmail"],"scope":"https://www.googleapis.com/auth/chat.bot","aud":GOOGLE_OAUTH,"iat":now(),"exp":now()+3600}),&key).map_err(|_|"No se pudo firmar la credencial Google")?;
            #[cfg(not(test))]
            let url = GOOGLE_OAUTH;
            #[cfg(test)]
            let url = self.oauth_url.as_str();
            self.raw(
                Method::POST,
                url,
                None,
                None,
                Some(&[
                    (
                        "grant_type",
                        "urn:ietf:params:oauth:grant-type:jwt-bearer".into(),
                    ),
                    ("assertion", assertion),
                ]),
            )?
        } else {
            self.raw(
                Method::POST,
                &format!(
                    "{}/open-apis/auth/v3/tenant_access_token/internal",
                    self.endpoint
                ),
                None,
                Some(json!({"app_id":self.account,"app_secret":self.credentials["appSecret"]})),
                None,
            )?
        };
        if self.provider == Provider::Feishu && result["code"] != 0 {
            return Err("Feishu/Lark rechazó las credenciales".into());
        }
        let field = if self.provider == Provider::Google {
            "access_token"
        } else {
            "tenant_access_token"
        };
        let token = result[field]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("El servicio no devolvió un token")?
            .to_string();
        let seconds = if self.provider == Provider::Google {
            result["expires_in"].as_u64()
        } else {
            result["expire"].as_u64()
        }
        .unwrap_or(300)
        .clamp(60, 7200);
        *cache = Some((
            token.clone(),
            Instant::now() + Duration::from_secs(seconds - 30),
        ));
        Ok(token)
    }
    fn api(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value, String> {
        let token = self.access_token()?;
        let result = self.raw(
            method,
            &format!("{}{path}", self.endpoint),
            Some(&token),
            body,
            None,
        )?;
        if self.provider == Provider::Feishu && result["code"] != 0 {
            return Err(format!(
                "Feishu/Lark rechazó la solicitud (código {})",
                result["code"]
            ));
        }
        Ok(result)
    }
    fn synology(&self, method: &str, payload: Option<Value>) -> Result<Value, String> {
        let mut form = vec![
            ("api", "SYNO.Chat.External".into()),
            ("method", method.into()),
            ("version", "2".into()),
            ("token", self.credentials["token"].to_string()),
        ];
        if let Some(payload) = payload {
            form.push(("payload", payload.to_string()));
        }
        let result = self.raw(
            Method::POST,
            &format!("{}/webapi/entry.cgi", self.endpoint),
            None,
            None,
            Some(&form),
        )?;
        if result["success"] != true {
            return Err(format!(
                "Synology Chat rechazó la solicitud (código {})",
                result["error"]["code"]
            ));
        }
        Ok(result)
    }
    fn google_verify(&self, authorization: &str) -> Result<(), String> {
        let token = authorization
            .strip_prefix("Bearer ")
            .ok_or("Falta Bearer")?;
        if token.len() > 16384 {
            return Err("Token demasiado grande".into());
        }
        let head = decode_header(token).map_err(|_| "JWT inválido")?;
        if head.alg != Algorithm::RS256 {
            return Err("Algoritmo JWT inesperado".into());
        }
        let kid = head.kid.ok_or("Falta kid")?;
        let mut cached = self.keys.lock().map_err(|_| "Claves no disponibles")?;
        if cached
            .as_ref()
            .is_none_or(|(_, expiry)| Instant::now() >= *expiry)
        {
            #[cfg(not(test))]
            let url = GOOGLE_KEYS;
            #[cfg(test)]
            let url = self.keys_url.as_str();
            let keys = self.raw(Method::GET, url, None, None, None)?;
            let keys: JwkSet =
                serde_json::from_value(keys).map_err(|_| "Claves Google inválidas")?;
            *cached = Some((keys, Instant::now() + Duration::from_secs(300)));
        }
        let key = cached
            .as_ref()
            .unwrap()
            .0
            .find(&kid)
            .ok_or("Clave Google desconocida")?;
        let key = DecodingKey::from_jwk(key).map_err(|_| "Clave Google inválida")?;
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[self.public_url.as_str()]);
        validation.set_issuer(&["https://accounts.google.com", "accounts.google.com"]);
        validation.set_required_spec_claims(&["exp", "iss", "aud"]);
        validation.leeway = 30;
        validation.validate_nbf = true;
        let claims = decode::<Value>(token, &key, &validation)
            .map_err(|_| "Firma, audiencia o caducidad de Google inválida")?
            .claims;
        if claims["email"] != "chat@system.gserviceaccount.com" || claims["email_verified"] != true
        {
            return Err("Emisor Google Chat inesperado".into());
        }
        Ok(())
    }
    fn enqueue(&self, room: &str, user: &str, id: &str, text: &str) -> Result<(), String> {
        if !self.user(user) || id.is_empty() || id.len() > 1024 || text.is_empty() {
            return Ok(());
        }
        if self
            .identity
            .lock()
            .map(|s| s.as_str() == user)
            .unwrap_or(true)
        {
            return Ok(());
        }
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        if !inbox
            .rooms
            .get(room)
            .is_some_and(|r| r.user == user && !r.seen.iter().any(|s| s == id))
        {
            return Ok(());
        }
        inbox.sequence = inbox.sequence.checked_add(1).ok_or("Cursor agotado")?;
        let seq = inbox.sequence;
        let room = inbox.rooms.get_mut(room).unwrap();
        room.seen.push_back(id.into());
        if room.seen.len() > QUEUE * 2 {
            room.seen.pop_front();
        }
        room.messages.push_back((
            seq,
            DmMsg {
                id: format!("{seq}:{}", STANDARD.encode(id)),
                author: user.into(),
                text: text.into(),
                files: vec![],
            },
        ));
        if room.messages.len() > QUEUE {
            room.messages.pop_front();
            room.overflow = true;
        }
        Ok(())
    }
    fn incoming_google(&self, headers: &[(String, String)], body: &[u8]) -> WebhookResponse {
        if !header(headers, "authorization").is_some_and(|h| self.google_verify(h).is_ok()) {
            return response(401, json!({"error":"Invalid Google Chat authorization"}));
        }
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(400, json!({"error":"Invalid JSON"}));
        };
        self.ready.store(true, Ordering::Release);
        if payload["type"] == "MESSAGE"
            && payload["space"]["type"] == "DM"
            && payload["message"]["sender"]["type"] == "HUMAN"
        {
            let user = payload["message"]["sender"]["name"].as_str().unwrap_or("");
            let room = payload["space"]["name"].as_str().unwrap_or("");
            if self
                .enqueue(
                    room,
                    user,
                    payload["message"]["name"].as_str().unwrap_or(""),
                    payload["message"]["text"].as_str().unwrap_or(""),
                )
                .is_err()
            {
                return response(503, json!({"error":"Inbox unavailable"}));
            }
        }
        response(200, json!({}))
    }
    fn incoming_feishu(&self, body: &[u8]) -> WebhookResponse {
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(400, json!({"error":"Invalid JSON"}));
        };
        if !payload["encrypt"].is_null() {
            return response(
                400,
                json!({"error":"Encrypted events unsupported; disable encryption"}),
            );
        }
        let token = payload["header"]["token"]
            .as_str()
            .or_else(|| payload["token"].as_str())
            .unwrap_or("");
        if !secret_eq(
            self.credentials["verificationToken"].as_str().unwrap_or(""),
            token,
        ) {
            return response(401, json!({"error":"Invalid verification token"}));
        }
        if payload["type"] == "url_verification" {
            let Some(challenge) = payload["challenge"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 1024)
            else {
                return response(400, json!({"error":"Invalid challenge"}));
            };
            self.ready.store(true, Ordering::Release);
            return response(200, json!({"challenge":challenge}));
        }
        if payload["header"]["app_id"].as_str() != Some(self.account.as_str()) {
            return response(403, json!({"error":"Unexpected app"}));
        }
        self.ready.store(true, Ordering::Release);
        let event = &payload["event"];
        let message = &event["message"];
        if payload["schema"] == "2.0"
            && payload["header"]["event_type"] == "im.message.receive_v1"
            && event["sender"]["sender_type"] == "user"
            && message["chat_type"] == "p2p"
            && message["message_type"] == "text"
        {
            let user = event["sender"]["sender_id"]["open_id"]
                .as_str()
                .unwrap_or("");
            let content = message["content"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .unwrap_or(Value::Null);
            if self
                .enqueue(
                    user,
                    user,
                    message["message_id"].as_str().unwrap_or(""),
                    content["text"].as_str().unwrap_or(""),
                )
                .is_err()
            {
                return response(503, json!({"error":"Inbox unavailable"}));
            }
        }
        response(200, json!({"code":0}))
    }
    fn incoming_synology(&self, headers: &[(String, String)], body: &[u8]) -> WebhookResponse {
        let payload = if header(headers, "content-type").is_some_and(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/x-www-form-urlencoded")
        }) {
            let Ok(raw) = std::str::from_utf8(body) else {
                return response(400, json!({"error":"Invalid form"}));
            };
            let Ok(url) = Url::parse(&format!("http://localhost/?{raw}")) else {
                return response(400, json!({"error":"Invalid form"}));
            };
            let mut fields = serde_json::Map::new();
            for (k, v) in url.query_pairs() {
                if fields
                    .insert(k.into_owned(), Value::String(v.into_owned()))
                    .is_some()
                {
                    return response(400, json!({"error":"Duplicate field"}));
                }
            }
            Value::Object(fields)
        } else {
            match serde_json::from_slice::<Value>(body) {
                Ok(v) => v,
                Err(_) => return response(400, json!({"error":"Invalid JSON"})),
            }
        };
        let expected = self.credentials["outgoingToken"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| self.credentials["token"].as_str())
            .unwrap_or("");
        if !secret_eq(expected, payload["token"].as_str().unwrap_or("")) {
            return response(401, json!({"error":"Invalid bot token"}));
        }
        // Bot conversations omit channel_id. Never reinterpret channel hooks as DMs.
        if !payload["channel_id"].is_null() {
            return response(
                400,
                json!({"error":"Configure the ChatBot outgoing URL, not a channel webhook"}),
            );
        }
        self.ready.store(true, Ordering::Release);
        let user = payload["user_id"]
            .as_str()
            .map(str::to_string)
            .or_else(|| payload["user_id"].as_u64().map(|n| n.to_string()))
            .unwrap_or_default();
        let id = payload["post_id"]
            .as_str()
            .map(str::to_string)
            .or_else(|| payload["post_id"].as_u64().map(|n| n.to_string()))
            .unwrap_or_default();
        if self
            .enqueue(&user, &user, &id, payload["text"].as_str().unwrap_or(""))
            .is_err()
        {
            return response(503, json!({"error":"Inbox unavailable"}));
        }
        response(200, json!({}))
    }
}
impl DmClient for Enterprise {
    fn me(&self) -> Result<(String, String), String> {
        match self.provider {
            Provider::Google => {
                self.api(Method::GET, "/v1/spaces?pageSize=1", None)?;
                let email = self.credentials["clientEmail"].as_str().unwrap_or("");
                *self
                    .identity
                    .lock()
                    .map_err(|_| "Identidad no disponible")? = email.into();
                Ok((email.into(), email.into()))
            }
            Provider::Feishu => {
                let me = self.api(Method::GET, "/open-apis/bot/v3/info", None)?;
                let id = me["bot"]["open_id"]
                    .as_str()
                    .filter(|s| feishu_user(s))
                    .ok_or("Feishu/Lark: identidad del bot inválida")?;
                *self
                    .identity
                    .lock()
                    .map_err(|_| "Identidad no disponible")? = id.into();
                Ok((
                    id.into(),
                    me["bot"]["app_name"]
                        .as_str()
                        .unwrap_or("Feishu/Lark")
                        .into(),
                ))
            }
            Provider::Synology => {
                let result = self.synology("user_list", None)?;
                let list = result["data"]["users"].as_array().ok_or(
                    "Synology Chat: user_list no devolvió usuarios; utiliza un token ChatBot",
                )?;
                let mut users = self.users.lock().map_err(|_| "Usuarios no disponibles")?;
                users.clear();
                for user in list {
                    let id = user["user_id"]
                        .as_str()
                        .map(str::to_string)
                        .or_else(|| user["user_id"].as_u64().map(|n| n.to_string()))
                        .unwrap_or_default();
                    if number(&id) {
                        users.insert(
                            id.clone(),
                            user["nickname"]
                                .as_str()
                                .or_else(|| user["username"].as_str())
                                .unwrap_or(&id)
                                .into(),
                        );
                    }
                }
                *self
                    .identity
                    .lock()
                    .map_err(|_| "Identidad no disponible")? = self.account.clone();
                Ok((
                    if self.account.is_empty() {
                        "synology-chat-bot".into()
                    } else {
                        self.account.clone()
                    },
                    "Synology Chat".into(),
                ))
            }
        }
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        if !self.user(user) {
            return Err("Identificador del destinatario inválido".into());
        }
        let room = if self.provider == Provider::Google {
            let result=self.api(Method::GET,&format!("/v1/spaces:findDirectMessage?name={user}"),None).map_err(|e|format!("Google Chat: la persona debe abrir el chat y enviar primero un mensaje a la app. {e}"))?;
            let room = result["name"]
                .as_str()
                .filter(|s| google_room(s))
                .ok_or("Google Chat: no devolvió la conversación directa")?;
            if result["spaceType"] != "DIRECT_MESSAGE" && result["type"] != "DM" {
                return Err("Google Chat: la sala no es una conversación directa".into());
            }
            room.to_string()
        } else {
            if self.provider == Provider::Synology
                && !self
                    .users
                    .lock()
                    .map_err(|_| "Usuarios no disponibles")?
                    .contains_key(user)
            {
                return Err("Synology Chat: el usuario no aparece en user_list del bot".into());
            }
            user.to_string()
        };
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        inbox.rooms.entry(room.clone()).or_insert_with(|| Room {
            user: user.into(),
            ..Default::default()
        });
        Ok(room)
    }
    fn restore_room(&self, room: &str, user: &str, after: &str) -> Result<(), String> {
        if !self.user(user)
            || (self.provider == Provider::Google && !google_room(room))
            || (self.provider != Provider::Google && room != user)
        {
            return Err("Sala del destinatario inválida".into());
        }
        let (floor, last) = cursor(after)?;
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        inbox.sequence = inbox.sequence.max(floor);
        let room = inbox.rooms.entry(room.into()).or_default();
        room.user = user.into();
        room.floor = floor;
        if let Some(id) = last {
            room.seen.push_back(id);
        }
        Ok(())
    }
    fn forget_room(&self, room: &str) {
        if let Ok(mut inbox) = self.inbox.lock() {
            inbox.rooms.remove(room);
        }
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        if !self.user(user) {
            return Err("Destinatario inválido".into());
        }
        Ok(self
            .users
            .lock()
            .ok()
            .and_then(|u| u.get(user).cloned())
            .unwrap_or_else(|| user.into()))
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        let room = inbox
            .rooms
            .get_mut(room)
            .ok_or("Destinatario no vinculado")?;
        let id = room
            .messages
            .back()
            .map(|(_, m)| m.id.clone())
            .unwrap_or_else(|| format!("{}:", room.floor));
        room.floor = cursor(&id)?.0;
        room.messages.clear();
        room.overflow = false;
        Ok(id)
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
                files: vec![],
            })
            .collect())
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        if !self
            .inbox
            .lock()
            .map_err(|_| "Buzón no disponible")?
            .rooms
            .contains_key(room)
        {
            return Err("Destinatario no vinculado".into());
        }
        if text.len() > 28000 {
            return Err("El texto supera el límite de esta conexión".into());
        }
        match self.provider {
            Provider::Google => {
                let result = self.api(
                    Method::POST,
                    &format!("/v1/{room}/messages"),
                    Some(json!({"text":text})),
                )?;
                if !result["name"]
                    .as_str()
                    .is_some_and(|s| s.starts_with(&format!("{room}/messages/")))
                {
                    return Err("Google Chat no confirmó el envío".into());
                }
            }
            Provider::Feishu => {
                let result=self.api(Method::POST,"/open-apis/im/v1/messages?receive_id_type=open_id",Some(json!({"receive_id":room,"msg_type":"text","content":json!({"text":text}).to_string()})))?;
                if result["data"]["message_id"].as_str().is_none() {
                    return Err("Feishu/Lark no confirmó el envío".into());
                }
            }
            Provider::Synology => {
                let user = room.parse::<u64>().map_err(|_| "Usuario inválido")?;
                self.synology("chatbot", Some(json!({"text":text,"user_ids":[user]})))?;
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
        _query: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> WebhookResponse {
        if method != "POST" {
            return response(405, json!({"error":"Method not allowed"}));
        }
        if body.len() > LIMIT {
            return response(413, json!({"error":"Body too large"}));
        }
        match self.provider {
            Provider::Google => self.incoming_google(headers, body),
            Provider::Feishu => self.incoming_feishu(body),
            Provider::Synology => self.incoming_synology(headers, body),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;
    const APP: &str = "cli_maquina";
    const USER: &str = "ou_person";
    const OTHER: &str = "ou_other";
    const EMAIL: &str = "maquina@example.iam.gserviceaccount.com";
    const CALLBACK: &str = "https://example.com/hooks/google-chat";
    fn credentials(platform: &str) -> String {
        match platform {
            "google-chat" => {
                json!({"clientEmail":EMAIL,"privateKey":TEST_KEY,"projectNumber":"123456"})
            }
            "feishu" | "lark" => json!({"appSecret":"secret","verificationToken":"verify"}),
            _ => json!({"token":"bot-secret","outgoingToken":"outgoing-secret"}),
        }
        .to_string()
    }
    fn config(platform: &str, endpoint: &str) -> DmConnection {
        DmConnection {
            endpoint: endpoint.into(),
            account: if matches!(platform, "feishu" | "lark") {
                APP.into()
            } else {
                String::new()
            },
            options: HashMap::from([("publicUrl".into(), CALLBACK.into())]),
        }
    }
    fn instance(platform: &str) -> Enterprise {
        let endpoint = if platform == "synology-chat" {
            "https://nas.example.com:5001"
        } else {
            ""
        };
        enterprise(
            platform,
            &credentials(platform),
            &config(platform, endpoint),
        )
        .unwrap()
    }
    fn event(user: &str, id: &str, text: &str) -> Value {
        json!({"schema":"2.0","header":{"token":"verify","app_id":APP,"event_type":"im.message.receive_v1","event_id":format!("event-{id}")},"event":{"sender":{"sender_type":"user","sender_id":{"open_id":user}},"message":{"message_id":id,"chat_type":"p2p","message_type":"text","content":json!({"text":text}).to_string()}}})
    }
    fn submit(c: &dyn DmClient, event: Value) -> u16 {
        c.webhook("POST", "", &[], &serde_json::to_vec(&event).unwrap())
            .status
    }
    #[test]
    fn enterprise_configuration_validates_endpoint_and_supported_modes() {
        for platform in ["google-chat", "feishu", "lark", "synology-chat"] {
            for endpoint in [
                "http://example.com",
                "https://user:secret@example.com",
                "https://example.com?key=secret",
                "https://example.com/path",
            ] {
                assert!(enterprise(
                    platform,
                    &credentials(platform),
                    &config(platform, endpoint)
                )
                .is_err());
            }
        }
        let mut conf = config("google-chat", "");
        conf.options
            .insert("googleAuth".into(), "projectNumber".into());
        assert!(enterprise("google-chat", &credentials("google-chat"), &conf).is_err());
        let encrypted =
            json!({"appSecret":"secret","verificationToken":"verify","encryptKey":"key"})
                .to_string();
        assert!(enterprise("feishu", &encrypted, &config("feishu", "")).is_err());
    }
    #[test]
    fn feishu_challenge_authentication_paired_queue_and_duplicates() {
        let c = instance("feishu");
        assert!(!c.ready());
        assert_eq!(
            submit(
                &c,
                json!({"type":"url_verification","token":"wrong","challenge":"abc"})
            ),
            401
        );
        assert!(!c.ready());
        let response = c.webhook(
            "POST",
            "",
            &[],
            br#"{"type":"url_verification","token":"verify","challenge":"abc"}"#,
        );
        assert_eq!(response.status, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&response.body).unwrap()["challenge"],
            "abc"
        );
        assert!(c.ready());
        submit(&c, event(USER, "old", "before pairing"));
        c.open_dm(USER).unwrap();
        c.open_dm(OTHER).unwrap();
        assert!(c.fetch(USER, "0").unwrap().is_empty());
        submit(&c, event(USER, "one", "alice"));
        submit(&c, event(USER, "one", "alice"));
        submit(&c, event(OTHER, "two", "bob"));
        submit(&c, event("ou_outsider", "three", "outsider"));
        let mut group = event(USER, "four", "group");
        group["event"]["message"]["chat_type"] = json!("group");
        submit(&c, group);
        let mut bot = event(USER, "five", "bot");
        bot["event"]["sender"]["sender_type"] = json!("app");
        submit(&c, bot);
        let mut wrong = event(USER, "six", "wrong");
        wrong["header"]["token"] = json!("wrong");
        assert_eq!(submit(&c, wrong), 401);
        let mut app = event(USER, "seven", "wrong app");
        app["header"]["app_id"] = json!("cli_wrong");
        assert_eq!(submit(&c, app), 403);
        assert_eq!(submit(&c, json!({"encrypt":"encrypted"})), 400);
        let messages = c.fetch(USER, "0").unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text, "alice");
        assert_eq!(c.fetch(OTHER, "0").unwrap()[0].text, "bob");
        assert!(c.fetch(USER, &messages[0].id).unwrap().is_empty());
        c.forget_room(OTHER);
        submit(&c, event(OTHER, "new", "forgotten"));
        c.open_dm(OTHER).unwrap();
        assert!(c.fetch(OTHER, "0").unwrap().is_empty());
        let restored = instance("feishu");
        restored.restore_room(USER, USER, &messages[0].id).unwrap();
        submit(&restored, event(USER, "one", "retry"));
        assert!(restored.fetch(USER, &messages[0].id).unwrap().is_empty());
        submit(&restored, event(USER, "later", "new"));
        assert_eq!(restored.fetch(USER, &messages[0].id).unwrap().len(), 1);
    }
    #[test]
    fn synology_bot_token_json_form_and_channel_rejection() {
        let c = instance("synology-chat");
        c.restore_room("5", "5", "0").unwrap();
        assert!(!c.ready());
        assert_eq!(
            submit(
                &c,
                json!({"token":"wrong","user_id":5,"post_id":1,"text":"bad"})
            ),
            401
        );
        assert_eq!(
            submit(
                &c,
                json!({"token":"outgoing-secret","channel_id":1,"user_id":5,"post_id":1,"text":"channel"})
            ),
            400
        );
        assert_eq!(
            submit(
                &c,
                json!({"token":"outgoing-secret","user_id":5,"post_id":1,"text":"hello"})
            ),
            200
        );
        assert!(c.ready());
        let headers = vec![(
            "Content-Type".into(),
            "application/x-www-form-urlencoded".into(),
        )];
        let body = b"token=outgoing-secret&user_id=5&post_id=2&text=hello+form";
        assert_eq!(c.webhook("POST", "", &headers, body).status, 200);
        assert_eq!(c.webhook("POST", "", &headers, body).status, 200);
        submit(
            &c,
            json!({"token":"outgoing-secret","user_id":6,"post_id":3,"text":"outsider"}),
        );
        let messages = c.fetch("5", "0").unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].text, "hello form");
        let baseline = c.latest("5").unwrap();
        assert!(c.fetch("5", &baseline).unwrap().is_empty());
    }
    fn google_claims() -> Value {
        json!({"iss":"https://accounts.google.com","aud":CALLBACK,"email":"chat@system.gserviceaccount.com","email_verified":true,"iat":now(),"exp":now()+300})
    }
    fn google_jwt(claims: Value) -> String {
        let mut head = Header::new(Algorithm::RS256);
        head.kid = Some("fixture-key".into());
        encode(
            &head,
            &claims,
            &EncodingKey::from_rsa_pem(TEST_KEY.as_bytes()).unwrap(),
        )
        .unwrap()
    }
    fn jwks() -> Value {
        json!({"keys":[{"kty":"RSA","alg":"RS256","use":"sig","kid":"fixture-key","n":TEST_N,"e":"AQAB"}]})
    }
    fn google_event(user: &str, id: &str, text: &str) -> Value {
        json!({"type":"MESSAGE","space":{"type":"DM","name":"spaces/direct"},"message":{"name":format!("spaces/direct/messages/{id}"),"sender":{"type":"HUMAN","name":user},"text":text}})
    }
    #[test]
    fn google_jwks_signature_audience_issuer_expiry_email_and_paired_dm() {
        let server = fixture(vec![jwks()]);
        let mut c = instance("google-chat");
        c.keys_url = format!("{}/keys", server.endpoint);
        c.restore_room("spaces/direct", "users/123", "0").unwrap();
        let body = serde_json::to_vec(&google_event("users/123", "one", "hello")).unwrap();
        assert_eq!(c.webhook("POST", "", &[], &body).status, 401);
        assert!(!c.ready());
        let jwt = google_jwt(google_claims());
        let headers = vec![("Authorization".into(), format!("Bearer {jwt}"))];
        assert_eq!(c.webhook("POST", "", &headers, &body).status, 200);
        assert!(c.ready());
        assert_eq!(c.webhook("POST", "", &headers, &body).status, 200);
        assert_eq!(c.fetch("spaces/direct", "0").unwrap().len(), 1);
        for (field, value) in [
            ("aud", json!("https://evil.example")),
            ("iss", json!("evil")),
            ("email", json!("other@system.gserviceaccount.com")),
            ("email_verified", json!(false)),
            ("exp", json!(now() - 100)),
        ] {
            let mut claims = google_claims();
            claims[field] = value;
            let headers = vec![(
                "Authorization".into(),
                format!("Bearer {}", google_jwt(claims)),
            )];
            assert_eq!(c.webhook("POST", "", &headers, &body).status, 401);
        }
        let mut tampered = jwt.into_bytes();
        let last = tampered.len() - 20;
        tampered[last] = if tampered[last] == b'A' { b'B' } else { b'A' };
        let headers = vec![(
            "Authorization".into(),
            format!("Bearer {}", String::from_utf8(tampered).unwrap()),
        )];
        assert_eq!(c.webhook("POST", "", &headers, &body).status, 401);
        let good = vec![(
            "Authorization".into(),
            format!("Bearer {}", google_jwt(google_claims())),
        )];
        let outsider = serde_json::to_vec(&google_event("users/456", "two", "outsider")).unwrap();
        c.webhook("POST", "", &good, &outsider);
        let mut group = google_event("users/123", "three", "group");
        group["space"]["type"] = json!("ROOM");
        c.webhook("POST", "", &good, &serde_json::to_vec(&group).unwrap());
        assert_eq!(c.fetch("spaces/direct", "0").unwrap().len(), 1);
        let requests = server.handle.join().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0, "GET /keys HTTP/1.1");
    }
    #[test]
    fn google_oauth_existing_dm_and_send_contract() {
        let server = fixture(vec![
            json!({"access_token":"access","expires_in":3600}),
            json!({}),
            json!({"name":"spaces/direct","spaceType":"DIRECT_MESSAGE"}),
            json!({"name":"spaces/direct/messages/one"}),
            json!({}),
        ]);
        let mut c = enterprise(
            "google-chat",
            &credentials("google-chat"),
            &config("google-chat", &server.endpoint),
        )
        .unwrap();
        c.oauth_url = format!("{}/token", server.endpoint);
        assert_eq!(c.me().unwrap().0, EMAIL);
        assert!(!c.ready());
        assert_eq!(c.open_dm("users/123").unwrap(), "spaces/direct");
        c.send("spaces/direct", "hola").unwrap();
        c.me().unwrap();
        let requests = server.handle.join().unwrap();
        assert_eq!(requests[0].0, "POST /token HTTP/1.1");
        let form = parse_form(&requests[0].2);
        assert_eq!(
            form["grant_type"],
            "urn:ietf:params:oauth:grant-type:jwt-bearer"
        );
        let jwt = &form["assertion"];
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[GOOGLE_OAUTH]);
        let key = DecodingKey::from_rsa_components(TEST_N, "AQAB").unwrap();
        let claims = decode::<Value>(jwt, &key, &validation).unwrap().claims;
        assert_eq!(claims["scope"], "https://www.googleapis.com/auth/chat.bot");
        assert_eq!(claims["iss"], EMAIL);
        assert_eq!(
            requests[2].0,
            "GET /v1/spaces:findDirectMessage?name=users/123 HTTP/1.1"
        );
        assert_eq!(requests[3].0, "POST /v1/spaces/direct/messages HTTP/1.1");
        assert!(requests[1..].iter().all(|r| r.1 == "Bearer access"));
        assert_eq!(
            serde_json::from_str::<Value>(&requests[3].2).unwrap()["text"],
            "hola"
        );
    }
    #[test]
    fn feishu_token_identity_send_cache_contract() {
        let server = fixture(vec![
            json!({"code":0,"tenant_access_token":"access","expire":7200}),
            json!({"code":0,"bot":{"open_id":"ou_bot","app_name":"Maquina"}}),
            json!({"code":0,"data":{"message_id":"om_message"}}),
        ]);
        let c = enterprise(
            "feishu",
            &credentials("feishu"),
            &config("feishu", &server.endpoint),
        )
        .unwrap();
        assert_eq!(c.me().unwrap().0, "ou_bot");
        assert!(!c.ready());
        c.open_dm(USER).unwrap();
        c.send(USER, "hola").unwrap();
        let requests = server.handle.join().unwrap();
        assert_eq!(
            requests[0].0,
            "POST /open-apis/auth/v3/tenant_access_token/internal HTTP/1.1"
        );
        assert_eq!(
            serde_json::from_str::<Value>(&requests[0].2).unwrap(),
            json!({"app_id":APP,"app_secret":"secret"})
        );
        assert_eq!(requests[1].0, "GET /open-apis/bot/v3/info HTTP/1.1");
        assert_eq!(
            requests[2].0,
            "POST /open-apis/im/v1/messages?receive_id_type=open_id HTTP/1.1"
        );
        let sent: Value = serde_json::from_str(&requests[2].2).unwrap();
        assert_eq!(sent["receive_id"], USER);
        assert_eq!(
            serde_json::from_str::<Value>(sent["content"].as_str().unwrap()).unwrap()["text"],
            "hola"
        );
    }
    #[test]
    fn synology_user_list_handshake_and_direct_send_contract() {
        let server = fixture(vec![
            json!({"success":true,"data":{"users":[{"user_id":5,"username":"alice"}]}}),
            json!({"success":true}),
        ]);
        let c = enterprise(
            "synology-chat",
            &credentials("synology-chat"),
            &config("synology-chat", &server.endpoint),
        )
        .unwrap();
        c.me().unwrap();
        assert!(!c.ready());
        assert!(c.open_dm("6").is_err());
        assert_eq!(c.open_dm("5").unwrap(), "5");
        assert_eq!(c.user_name("5").unwrap(), "alice");
        c.send("5", "hola").unwrap();
        let requests = server.handle.join().unwrap();
        assert_eq!(requests[0].0, "POST /webapi/entry.cgi HTTP/1.1");
        let list = parse_form(&requests[0].2);
        assert_eq!(list["method"], "user_list");
        assert_eq!(list["token"], "\"bot-secret\"");
        let sent = parse_form(&requests[1].2);
        assert_eq!(sent["method"], "chatbot");
        assert_eq!(
            serde_json::from_str::<Value>(&sent["payload"]).unwrap(),
            json!({"text":"hola","user_ids":[5]})
        );
    }
    #[test]
    fn enterprise_bounds_queue_and_reports_overflow() {
        let c = instance("feishu");
        c.open_dm(USER).unwrap();
        for n in 0..300 {
            submit(&c, event(USER, &format!("message-{n}"), "hello"));
        }
        assert!(c.fetch(USER, "0").err().unwrap().contains("256"));
        assert_eq!(c.fetch(USER, "0").unwrap().len(), 256);
        assert!(c.send_file(USER, Path::new("unused"), "file").is_err());
        assert!(c.download("https://example.com/file").is_err());
    }
    fn parse_form(s: &str) -> HashMap<String, String> {
        Url::parse(&format!("http://localhost/?{s}"))
            .unwrap()
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect()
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
            let mut requests = vec![];
            for result in responses {
                let start = Instant::now();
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
                let body = result.to_string();
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
            requests
        });
        Server { endpoint, handle }
    }
    // A generated, public fixture key with no connection to any real account.
    const TEST_KEY:&str="-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCTpLZ5Qz6ly1Si\ntFRazzzeCwd4pktl3dSYEYR+lHv+nZ2xQTVj5FzXvgEaDlDR07A4mBquBxMHjElG\nNgZstBz3rDK2MeF6zoAgOKKwQlxHFTefQvP285VTajXqcmoyX1F4y4UeVS8KOi0F\nk9wM0qwNFHEJ3sR/Fg3QzEJ9vCq4IoQkgxcW9D/5eQltH/STaPieAYvc8ldZkCak\nWYhzME6u4VHMjQ5zHK9upaBiVS+3NETw7RxlAnzGUZoM604lbJ9yVyz9OE3qhtnk\n7R8GzIVXGqZplPuVtozTPCPpPzqE69w0neLPe+Y1n188vMLXNPXGvHiXK5DBgqfi\nlxZEYaG3AgMBAAECggEAL25U6LP/pkeiEvsXtmypQzQL3GigBEO1jnziMcAF7ZA5\nHr6yJjsw0GZL+FDtCduV2ziSKaJALMaWq6WjfryGKdL6H6n6o/c/FhrbuQA4oOVi\nDxn1QjqSmE+groa/MxuIEuRfCZWYHRL/b7FGmh/8Ad+1SNR2D9XH7nIQUlBm8Ow4\nyY252VAieup0Zqsubl2QayNmlHZ9tMLIDRP1QbGvUOoW83LMUkaor+wPFJHMUH8i\njFWa5fvH1p1fWRE1LvavYSCucMWxQOtzTpgafH8gSy22T160DiMM4+YaYmuJK52k\n/73Ywz2eU2+1j4hDawRLF4w/dBrs9/ngEtAtUUAFIQKBgQDIpCWcby+S4NYQwCi+\n8DU1AHbpv0LXscjpa3qJXAE7eUgCoe8Qtw9P/d8/8ydXS+wcP11qapED6aa1n8P0\nPa4eDaqiDvnTfZnWv6ahyN4gPZekLA4N3AVTUQgWxatuXLEmZVIAMjM0nZsyAQ4W\nBtsrCx2dEMnLsmZ6ADzslpsiSQKBgQC8YS7FTN3APxKZ6txyJbHk7E+j5JKnqxRk\nQULFVqr3EM/0UYeYwF52iTSyehyXxvHXFmI0bWNenhsZEgadlNHoSWmM+uNVHRR0\nOchvCFzKeryZ2j84eE+ZF7/g+GnBhBgrqg39G7X2Lulj1lNGXn7T2q7lP302UsDv\nmKoSUNaj/wKBgQChttuxqFP52EnxGlA9BTJ9U7CEWemwG9VJfZ04FPXRT8FgjdA3\n8rPez0ofKwYscD8PzWqnmNjlBG+ft/OiagxqoK1FDTkC4xsZYUMW5uVRqxML+Y4i\nUZHhQ1B3uj6gJwmJXuSmz89Buz4ZIYyO6FvB56WosJ1VFqdN8d8o+YJ0MQKBgFB/\nYsISz6uICEXXc64fZ35AcOPDF9woIgWZUZQMLfB3sbVgZYYjpfoXNXqS7cb5z3wu\n53YpzE2xWDkFV+hcoLoXLNB+oUhMreHgk0LHGwe3HQLNnThfSPxNhsP2wxJbhQyb\nlXC0N7RkZX0xJ9KpLJ8REq2JzNK62BFKdlpvStk3AoGBALJlaWpLohXxmnSTLwB6\nz8nNrMZSfpwrDwJbupgsyqcj02D8L0UizsUbLtDiFWqzOWVQ4p3MvPpEnuF5gQ+R\n0zil9VZIkf3Ecg7UHhptsXR7YBOl/FpSyU00ZCD08cxouw42Mnz0jUQ0tPPtKaQv\nfPx4L/3R2qbv3P39bLL19RHu\n-----END PRIVATE KEY-----\n";
    const TEST_N:&str="k6S2eUM-pctUorRUWs883gsHeKZLZd3UmBGEfpR7_p2dsUE1Y-Rc174BGg5Q0dOwOJgargcTB4xJRjYGbLQc96wytjHhes6AIDiisEJcRxU3n0Lz9vOVU2o16nJqMl9ReMuFHlUvCjotBZPcDNKsDRRxCd7EfxYN0MxCfbwquCKEJIMXFvQ_-XkJbR_0k2j4ngGL3PJXWZAmpFmIczBOruFRzI0OcxyvbqWgYlUvtzRE8O0cZQJ8xlGaDOtOJWyfclcs_ThN6obZ5O0fBsyFVxqmaZT7lbaM0zwj6T86hOvcNJ3iz3vmNZ9fPLzC1zT1xrx4lyuQwYKn4pcWRGGhtw";
}
