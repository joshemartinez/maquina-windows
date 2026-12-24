//! Public-cloud, single-tenant Microsoft Teams Bot Connector transport.
//! https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication
//! https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages
use super::dm::{DmClient, DmConnection, DmMsg};
use super::dm_ingress::WebhookResponse;
use super::dm_webhook_providers::header;
use base64::{engine::general_purpose::STANDARD, Engine};
use jsonwebtoken::{decode, decode_header, jwk::Jwk, Algorithm, DecodingKey, Validation};
use reqwest::{blocking::Client, Method, Url};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
const METADATA: &str = "https://login.botframework.com/v1/.well-known/openidconfiguration";
const LIMIT: usize = 2 * 1024 * 1024;
struct Teams {
    app: String,
    tenant: String,
    secret: String,
    endpoint: String,
    http: Client,
    token: Mutex<Option<(String, Instant)>>,
    keys: Mutex<Option<(Vec<Value>, Instant)>>,
    inbox: Mutex<Inbox>,
    ready: AtomicBool,
    #[cfg(test)]
    metadata_url: String,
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
    context: Option<Context>,
    overflow: bool,
}
#[derive(Clone)]
struct Context {
    service: String,
    conversation: String,
    user: Value,
    bot: Value,
    activity: String,
    updated: Instant,
}
pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    Ok(Arc::new(teams(token, connection)?))
}
fn teams(token: &str, connection: &DmConnection) -> Result<Teams, String> {
    let credentials: Value = serde_json::from_str(token)
        .map_err(|_| "Teams: las credenciales deben ser JSON {appSecret}")?;
    let secret = credentials["appSecret"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("Teams: falta appSecret")?
        .to_string();
    let app = connection.account.trim().to_string();
    let tenant = connection
        .options
        .get("tenantId")
        .cloned()
        .unwrap_or_default();
    if !guid(&app) || !guid(&tenant) {
        return Err("Teams: Microsoft App ID y tenantId deben ser UUID válidos".into());
    }
    let endpoint = if connection.endpoint.trim().is_empty() {
        "https://login.microsoftonline.com"
    } else {
        connection.endpoint.trim()
    };
    let url = Url::parse(endpoint).map_err(|_| "URL de Microsoft inválida")?;
    let official = url.scheme() == "https"
        && url.host_str() == Some("login.microsoftonline.com")
        && url.port().is_none();
    let fixture = cfg!(test)
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
    if (!official && !fixture)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().trim_end_matches('/').is_empty()
    {
        return Err("Teams: usa https://login.microsoftonline.com como base OAuth".into());
    }
    let http = Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    Ok(Teams {
        app,
        tenant,
        secret,
        endpoint: endpoint.trim_end_matches('/').into(),
        http,
        token: Mutex::new(None),
        keys: Mutex::new(None),
        inbox: Mutex::new(Inbox::default()),
        ready: AtomicBool::new(false),
        #[cfg(test)]
        metadata_url: METADATA.into(),
    })
}
fn guid(value: &str) -> bool {
    value.len() == 36 && uuid::Uuid::parse_str(value).is_ok()
}
fn response(status: u16) -> WebhookResponse {
    WebhookResponse {
        status,
        content_type: "application/json; charset=utf-8",
        body: "{}".into(),
    }
}
fn cursor(value: &str) -> Result<(u64, Option<String>), String> {
    if value.is_empty() || value == "0" {
        return Ok((0, None));
    }
    let (seq, event) = value.split_once(':').ok_or("Cursor Teams inválido")?;
    Ok((
        seq.parse().map_err(|_| "Cursor Teams inválido")?,
        Some(
            String::from_utf8(
                STANDARD
                    .decode(event)
                    .map_err(|_| "Cursor Teams inválido")?,
            )
            .map_err(|_| "Cursor Teams inválido")?,
        ),
    ))
}
fn service_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let official = url.scheme() == "https"
        && matches!(
            url.host_str(),
            Some("smba.trafficmanager.net" | "smba.infra.teams.microsoft.com")
        )
        && url.port().is_none();
    let fixture = cfg!(test)
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
    (official || fixture)
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}
fn activity_url(context: &Context) -> Result<String, String> {
    let mut url = Url::parse(&context.service).map_err(|_| "Teams: serviceUrl inválida")?;
    url.path_segments_mut()
        .map_err(|_| "Teams: serviceUrl inválida")?
        .pop_if_empty()
        .push("v3")
        .push("conversations")
        .push(&context.conversation)
        .push("activities");
    Ok(url.into())
}
impl Teams {
    fn raw(
        &self,
        method: Method,
        url: &str,
        bearer: Option<&str>,
        body: Option<Value>,
        form: Option<&[(&str, &str)]>,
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
            .map_err(|e| format!("Teams: sin conexión ({})", e.without_url()))?;
        if !result.status().is_success() {
            return Err(format!(
                "Teams: Microsoft devolvió HTTP {}",
                result.status().as_u16()
            ));
        }
        let mut bytes = vec![];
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
        serde_json::from_slice(&bytes).map_err(|_| "Respuesta Microsoft inválida".into())
    }
    fn access_token(&self) -> Result<String, String> {
        let mut cached = self.token.lock().map_err(|_| "Token no disponible")?;
        if let Some((token, expiry)) = &*cached {
            if Instant::now() < *expiry {
                return Ok(token.clone());
            }
        }
        let result = self.raw(
            Method::POST,
            &format!("{}/{}/oauth2/v2.0/token", self.endpoint, self.tenant),
            None,
            None,
            Some(&[
                ("grant_type", "client_credentials"),
                ("client_id", self.app.as_str()),
                ("client_secret", self.secret.as_str()),
                ("scope", "https://api.botframework.com/.default"),
            ]),
        )?;
        let token = result["access_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Teams: no se recibió access_token")?
            .to_string();
        if !result["token_type"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("Bearer"))
        {
            return Err("Teams: el token no es Bearer".into());
        }
        let expiry = result["expires_in"].as_u64().unwrap_or(300).clamp(60, 7200);
        *cached = Some((
            token.clone(),
            Instant::now() + Duration::from_secs(expiry - 30),
        ));
        Ok(token)
    }
    fn verify(&self, authorization: &str, payload: &Value) -> Result<(), String> {
        let token = authorization
            .strip_prefix("Bearer ")
            .ok_or("Falta Bearer")?;
        if token.len() > 16384 {
            return Err("Token demasiado grande".into());
        }
        let head = decode_header(token).map_err(|_| "JWT inválido")?;
        if head.alg != Algorithm::RS256 {
            return Err("Algoritmo JWT inválido".into());
        }
        let kid = head.kid.ok_or("Falta kid")?;
        let mut cache = self.keys.lock().map_err(|_| "Claves no disponibles")?;
        if cache
            .as_ref()
            .is_none_or(|(_, expiry)| Instant::now() >= *expiry)
        {
            #[cfg(not(test))]
            let metadata_url = METADATA;
            #[cfg(test)]
            let metadata_url = self.metadata_url.as_str();
            let metadata = self.raw(Method::GET, metadata_url, None, None, None)?;
            if metadata["issuer"] != "https://api.botframework.com"
                || !metadata["id_token_signing_alg_values_supported"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == "RS256"))
            {
                return Err("Metadatos Bot Connector inválidos".into());
            }
            let url = metadata["jwks_uri"].as_str().ok_or("Falta jwks_uri")?;
            let parsed = Url::parse(url).map_err(|_| "jwks_uri inválida")?;
            let official = parsed.scheme() == "https"
                && parsed.host_str() == Some("login.botframework.com")
                && parsed.port().is_none()
                && parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.query().is_none()
                && parsed.fragment().is_none();
            let fixture = cfg!(test)
                && parsed.scheme() == "http"
                && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"));
            if !official && !fixture {
                return Err("Host JWKS inesperado".into());
            }
            let keys = self.raw(Method::GET, url, None, None, None)?;
            let keys = keys["keys"].as_array().ok_or("JWKS inválido")?.clone();
            *cache = Some((keys, Instant::now() + Duration::from_secs(300)));
        }
        let key = cache
            .as_ref()
            .unwrap()
            .0
            .iter()
            .find(|k| k["kid"].as_str() == Some(kid.as_str()))
            .ok_or("Clave JWT desconocida")?;
        if !key["endorsements"]
            .as_array()
            .is_some_and(|channels| channels.iter().any(|c| c == "msteams"))
        {
            return Err("La clave no tiene endorsement msteams".into());
        }
        let key: Jwk = serde_json::from_value(key.clone()).map_err(|_| "Clave JWKS inválida")?;
        let key = DecodingKey::from_jwk(&key).map_err(|_| "Clave JWT inválida")?;
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[self.app.as_str()]);
        validation.set_issuer(&["https://api.botframework.com"]);
        validation.set_required_spec_claims(&["aud", "iss", "exp", "nbf"]);
        validation.validate_nbf = true;
        validation.leeway = 300;
        let claims = decode::<Value>(token, &key, &validation)
            .map_err(|_| "Firma o claims Teams inválidos")?
            .claims;
        let service = payload["serviceUrl"]
            .as_str()
            .filter(|s| service_url(s))
            .ok_or("serviceUrl no autorizada")?;
        if claims["serviceurl"]
            .as_str()
            .or_else(|| claims["serviceUrl"].as_str())
            != Some(service)
        {
            return Err("El JWT no corresponde al serviceUrl".into());
        }
        if payload["channelId"] != "msteams"
            || payload["channelData"]["tenant"]["id"].as_str() != Some(self.tenant.as_str())
            || payload["conversation"]["tenantId"]
                .as_str()
                .is_some_and(|t| t != self.tenant)
        {
            return Err("Canal o tenant Teams no autorizado".into());
        }
        Ok(())
    }
    fn incoming(&self, headers: &[(String, String)], body: &[u8]) -> WebhookResponse {
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return response(400);
        };
        if !header(headers, "authorization").is_some_and(|h| self.verify(h, &payload).is_ok()) {
            return response(401);
        }
        self.ready.store(true, Ordering::Release);
        if payload["conversation"]["conversationType"] != "personal" {
            return response(200);
        }
        let user = payload["from"]["aadObjectId"].as_str().unwrap_or("");
        if !guid(user)
            || !payload["from"]["id"]
                .as_str()
                .is_some_and(|s| s.starts_with("29:"))
        {
            return response(200);
        }
        let mut inbox = match self.inbox.lock() {
            Ok(i) => i,
            Err(_) => return response(503),
        };
        let Some(room) = inbox.rooms.get_mut(user) else {
            return response(200);
        };
        let conversation = payload["conversation"]["id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024 && !s.chars().any(|c| c.is_control()))
            .unwrap_or("");
        if conversation.is_empty() {
            return response(400);
        }
        let recipient = payload["recipient"]["id"].as_str().unwrap_or("");
        if recipient != format!("28:{}", self.app) && recipient != self.app {
            return response(403);
        }
        let activity = payload["id"].as_str().unwrap_or("");
        if activity.len() > 1024 {
            return response(400);
        }
        room.context = Some(Context {
            service: payload["serviceUrl"].as_str().unwrap().into(),
            conversation: conversation.into(),
            user: payload["from"].clone(),
            bot: payload["recipient"].clone(),
            activity: activity.into(),
            updated: Instant::now(),
        });
        if payload["type"] != "message" {
            return response(200);
        }
        let text = payload["text"].as_str().unwrap_or("");
        if text.is_empty() || activity.is_empty() || room.seen.iter().any(|s| s == activity) {
            return response(200);
        }
        room.seen.push_back(activity.into());
        if room.seen.len() > 512 {
            room.seen.pop_front();
        }
        inbox.sequence = match inbox.sequence.checked_add(1) {
            Some(n) => n,
            None => return response(503),
        };
        let seq = inbox.sequence;
        let room = inbox.rooms.get_mut(user).unwrap();
        room.messages.push_back((
            seq,
            DmMsg {
                id: format!("{seq}:{}", STANDARD.encode(activity)),
                author: user.into(),
                text: text.into(),
                files: vec![],
            },
        ));
        if room.messages.len() > 256 {
            room.messages.pop_front();
            room.overflow = true;
        }
        response(200)
    }
}
impl DmClient for Teams {
    fn me(&self) -> Result<(String, String), String> {
        self.access_token()?;
        Ok((self.app.clone(), format!("Microsoft Teams {}", self.app)))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        if !guid(user) {
            return Err("Teams: indica el Microsoft Entra Object ID UUID de la persona".into());
        }
        self.inbox
            .lock()
            .map_err(|_| "Buzón no disponible")?
            .rooms
            .entry(user.into())
            .or_default();
        Ok(user.into())
    }
    fn restore_room(&self, room: &str, user: &str, after: &str) -> Result<(), String> {
        if room != user || !guid(user) {
            return Err("Teams: destinatario inválido".into());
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
        if guid(user) {
            Ok(user.into())
        } else {
            Err("Teams: Object ID inválido".into())
        }
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        let mut inbox = self.inbox.lock().map_err(|_| "Buzón no disponible")?;
        let room = inbox.rooms.get_mut(room).ok_or("Persona no vinculada")?;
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
        let room = inbox.rooms.get_mut(room).ok_or("Persona no vinculada")?;
        room.floor = room.floor.max(floor);
        while room.messages.front().is_some_and(|(n, _)| *n <= room.floor) {
            room.messages.pop_front();
        }
        if room.overflow {
            room.overflow = false;
            return Err("Teams: el buzón superó 256 mensajes".into());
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
        if text.len() > 28000 {
            return Err("Teams: el texto supera 28 KB".into());
        }
        let context=self.inbox.lock().map_err(|_|"Buzón no disponible")?.rooms.get(room).and_then(|r|r.context.clone()).filter(|c|c.updated.elapsed()<Duration::from_secs(86400)).ok_or("Teams: esta persona debe escribir primero al bot; falta una conversación personal autenticada reciente")?;
        if !service_url(&context.service) {
            return Err("Teams: serviceUrl no autorizada".into());
        }
        let token = self.access_token()?;
        let result=self.raw(Method::POST,&activity_url(&context)?,Some(&token),Some(json!({"type":"message","from":context.bot,"recipient":context.user,"conversation":{"id":context.conversation,"isGroup":false,"conversationType":"personal","tenantId":self.tenant},"replyToId":context.activity,"text":text,"textFormat":"plain","channelData":{"tenant":{"id":self.tenant}}})),None)?;
        if result["id"].as_str().is_none() {
            return Err("Teams: Microsoft no confirmó el envío".into());
        }
        Ok(())
    }
    fn send_file(&self, _room: &str, _path: &Path, _name: &str) -> Result<(), String> {
        Err("Teams: esta conexión admite texto; archivos todavía no disponibles".into())
    }
    fn download(&self, _url: &str) -> Result<Vec<u8>, String> {
        Err("Teams: esta conexión admite texto; archivos todavía no disponibles".into())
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
            return response(405);
        }
        if body.len() > LIMIT {
            return response(413);
        }
        self.incoming(headers, body)
    }
}
