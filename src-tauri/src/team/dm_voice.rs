//! Incoming Twilio Voice -> authenticated speech turns -> normal Maquina external messages.
//! https://www.twilio.com/docs/usage/security
//! https://www.twilio.com/docs/voice/twiml/gather
//! https://www.twilio.com/docs/voice/twiml/redirect
use super::dm::{DmClient, DmConnection, DmMsg};
use super::dm_ingress::WebhookResponse;
use super::dm_webhook_providers::{e164, form, header, sid};
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use reqwest::{blocking::Client, Url};
use serde_json::Value;
use sha1::Sha1;
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
const LIMIT: usize = 1024 * 1024;
struct Voice {
    account: String,
    secret: String,
    from: String,
    endpoint: String,
    public_url: String,
    http: Client,
    state: Mutex<State>,
    ready: AtomicBool,
}
#[derive(Default)]
struct State {
    sequence: u64,
    rooms: HashMap<String, Room>,
}
#[derive(Default)]
struct Room {
    messages: VecDeque<(u64, DmMsg)>,
    floor: u64,
    call: Option<Call>,
    overflow: bool,
}
struct Call {
    id: String,
    turn: u64,
    pending: bool,
    replies: VecDeque<String>,
    polls: u16,
    updated: Instant,
}
pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    Ok(Arc::new(voice(token, connection)?))
}
fn voice(token: &str, connection: &DmConnection) -> Result<Voice, String> {
    let credentials: Value = serde_json::from_str(token)
        .map_err(|_| "Voice Call: las credenciales deben ser JSON {authToken}")?;
    let secret = credentials["authToken"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("Voice Call: falta authToken")?
        .to_string();
    let account = connection.account.trim().to_string();
    if !sid(&account, "AC") {
        return Err("Voice Call: Account SID de Twilio inválido".into());
    }
    let from = connection
        .options
        .get("fromNumber")
        .cloned()
        .unwrap_or_default();
    if !e164(&from) {
        return Err("Voice Call: falta fromNumber, tu número Twilio + internacional".into());
    }
    let public_url = connection
        .options
        .get("publicUrl")
        .cloned()
        .unwrap_or_default();
    let public = Url::parse(&public_url)
        .map_err(|_| "Voice Call: falta la URL pública HTTPS exacta del webhook")?;
    if public.scheme() != "https"
        || public.host_str().is_none()
        || !public.username().is_empty()
        || public.password().is_some()
        || public.fragment().is_some()
    {
        return Err(
            "Voice Call: publicUrl debe ser una URL HTTPS sin credenciales ni fragmento".into(),
        );
    }
    let initial = form(public.query().unwrap_or("").as_bytes())?;
    if initial.keys().any(|k| k.starts_with("maquina")) {
        return Err("Voice Call: publicUrl no debe usar parámetros maquina… reservados".into());
    }
    let endpoint = if connection.endpoint.trim().is_empty() {
        "https://api.twilio.com"
    } else {
        connection.endpoint.trim()
    };
    let api = Url::parse(endpoint).map_err(|_| "URL Twilio inválida")?;
    let official =
        api.scheme() == "https" && api.host_str() == Some("api.twilio.com") && api.port().is_none();
    let fixture = cfg!(test)
        && api.scheme() == "http"
        && matches!(api.host_str(), Some("127.0.0.1" | "localhost"));
    if (!official && !fixture)
        || !api.username().is_empty()
        || api.password().is_some()
        || api.query().is_some()
        || api.fragment().is_some()
        || !api.path().trim_end_matches('/').is_empty()
    {
        return Err("Voice Call: utiliza https://api.twilio.com como API".into());
    }
    let http = Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    Ok(Voice {
        account,
        secret,
        from,
        endpoint: endpoint.trim_end_matches('/').into(),
        public_url,
        http,
        state: Mutex::new(State::default()),
        ready: AtomicBool::new(false),
    })
}
fn xml(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
        .map(|c| match c {
            '&' => "&amp;".into(),
            '<' => "&lt;".into(),
            '>' => "&gt;".into(),
            '"' => "&quot;".into(),
            '\'' => "&apos;".into(),
            _ => c.to_string(),
        })
        .collect()
}
fn twiml(content: &str) -> WebhookResponse {
    WebhookResponse {
        status: 200,
        content_type: "application/xml; charset=utf-8",
        body: format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response>{content}</Response>"),
    }
}
fn error(status: u16) -> WebhookResponse {
    WebhookResponse {
        status,
        content_type: "text/plain; charset=utf-8",
        body: "Voice webhook rejected".into(),
    }
}
fn cursor(value: &str) -> Result<u64, String> {
    if value.is_empty() || value == "0" {
        return Ok(0);
    }
    value
        .split(':')
        .next()
        .unwrap_or("")
        .parse()
        .map_err(|_| "Voice Call: cursor inválido".into())
}
impl Voice {
    fn api(&self, path: &str) -> Result<Value, String> {
        let result = self
            .http
            .get(format!("{}{path}", self.endpoint))
            .basic_auth(&self.account, Some(&self.secret))
            .send()
            .map_err(|e| format!("Voice Call: sin conexión ({})", e.without_url()))?;
        if !result.status().is_success() {
            return Err(format!(
                "Voice Call: Twilio devolvió HTTP {}",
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
        serde_json::from_slice(&bytes).map_err(|_| "Respuesta Twilio inválida".into())
    }
    fn action_url(&self, action: &str, id: &str, turn: u64) -> String {
        let mut url = Url::parse(&self.public_url).unwrap();
        url.query_pairs_mut()
            .append_pair("maquinaAction", action)
            .append_pair("maquinaCall", id)
            .append_pair("maquinaTurn", &turn.to_string());
        url.to_string()
    }
    fn gather(&self, call: &Call, prompt: &str) -> String {
        let url = xml(&self.action_url("gather", &call.id, call.turn));
        format!("<Gather input=\"speech\" action=\"{url}\" method=\"POST\" language=\"es-ES\" speechTimeout=\"auto\" timeout=\"8\" actionOnEmptyResult=\"true\"><Say language=\"es-ES\">{}</Say></Gather>",xml(prompt))
    }
    fn wait(&self, call: &Call) -> String {
        format!(
            "<Pause length=\"2\"/><Redirect method=\"POST\">{}</Redirect>",
            xml(&self.action_url("poll", &call.id, call.turn))
        )
    }
    fn expire(room: &mut Room) {
        if room
            .call
            .as_ref()
            .is_some_and(|call| call.updated.elapsed() > Duration::from_secs(900))
        {
            room.call = None;
        }
    }
    fn incoming(&self, query: &str, headers: &[(String, String)], body: &[u8]) -> WebhookResponse {
        if !header(headers, "content-type").is_some_and(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/x-www-form-urlencoded")
        }) {
            return error(415);
        }
        let Ok(params) = form(body) else {
            return error(400);
        };
        let Ok(query_fields) = form(query.trim_start_matches('?').as_bytes()) else {
            return error(400);
        };
        let base = Url::parse(&self.public_url).unwrap();
        let base_fields = form(base.query().unwrap_or("").as_bytes()).unwrap();
        if base_fields
            .iter()
            .any(|(k, v)| query_fields.get(k) != Some(v))
            || query_fields.keys().any(|k| {
                !base_fields.contains_key(k)
                    && !matches!(k.as_str(), "maquinaAction" | "maquinaCall" | "maquinaTurn")
            })
        {
            return error(403);
        }
        let request_url = format!(
            "{}{}",
            self.public_url.split('?').next().unwrap(),
            if query.trim_start_matches('?').is_empty() {
                String::new()
            } else {
                format!("?{}", query.trim_start_matches('?'))
            }
        );
        let mut signed = request_url;
        for (k, v) in &params {
            signed.push_str(k);
            signed.push_str(v);
        }
        let signature = header(headers, "x-twilio-signature").and_then(|s| STANDARD.decode(s).ok());
        let Ok(mut mac) = Hmac::<Sha1>::new_from_slice(self.secret.as_bytes()) else {
            return error(503);
        };
        mac.update(signed.as_bytes());
        if !signature.is_some_and(|s| mac.verify_slice(&s).is_ok()) {
            return error(401);
        }
        let get = |key: &str| params.get(key).map(String::as_str).unwrap_or("");
        let user = get("From");
        let id = get("CallSid");
        if get("AccountSid") != self.account
            || get("To") != self.from
            || !sid(id, "CA")
            || !e164(user)
        {
            return error(403);
        }
        let Ok(mut state) = self.state.lock() else {
            return error(503);
        };
        let Some(room) = state.rooms.get_mut(user) else {
            return twiml("<Reject reason=\"rejected\"/>");
        };
        Self::expire(room);
        let status = get("CallStatus");
        if matches!(
            status,
            "completed" | "canceled" | "failed" | "busy" | "no-answer"
        ) {
            if room.call.as_ref().is_some_and(|c| c.id == id) {
                room.call = None;
            }
            return twiml("<Hangup/>");
        }
        self.ready.store(true, Ordering::Release);
        let action = query_fields
            .get("maquinaAction")
            .map(String::as_str)
            .unwrap_or("");
        if action.is_empty() {
            if query.trim_start_matches('?') != base.query().unwrap_or("")
                || get("Direction") != "inbound"
            {
                return error(403);
            }
            if room.call.as_ref().is_some_and(|c| c.id != id) {
                return twiml("<Reject reason=\"busy\"/>");
            }
            let call = room.call.get_or_insert_with(|| Call {
                id: id.into(),
                turn: 1,
                pending: false,
                replies: vec![].into(),
                polls: 0,
                updated: Instant::now(),
            });
            return if call.pending {
                twiml(&self.wait(call))
            } else {
                twiml(&self.gather(call, "Hola. ¿En qué puedo ayudarte?"))
            };
        }
        let Some(call) = room.call.as_mut().filter(|c| c.id == id) else {
            return twiml("<Hangup/>");
        };
        let turn = query_fields
            .get("maquinaTurn")
            .and_then(|s| s.parse::<u64>().ok());
        if query_fields.get("maquinaCall").map(String::as_str) != Some(id)
            || turn != Some(call.turn)
        {
            return error(409);
        }
        call.updated = Instant::now();
        if action == "gather" {
            if call.pending {
                return twiml(&self.wait(call));
            }
            let speech = get("SpeechResult").trim();
            if speech.is_empty() {
                return twiml(&self.gather(call, "No he oído tu mensaje. Puedes hablar ahora."));
            }
            if speech.len() > 16000 {
                return error(413);
            }
            call.pending = true;
            call.polls = 0;
            call.replies.clear();
            let turn = call.turn;
            let response = self.wait(call);
            state.sequence = match state.sequence.checked_add(1) {
                Some(n) => n,
                None => return error(503),
            };
            let seq = state.sequence;
            let room = state.rooms.get_mut(user).unwrap();
            room.messages.push_back((
                seq,
                DmMsg {
                    id: format!("{seq}:{id}:{turn}"),
                    author: user.into(),
                    text: speech.into(),
                    files: vec![],
                },
            ));
            if room.messages.len() > 256 {
                room.messages.pop_front();
                room.overflow = true;
            }
            return twiml(&response);
        }
        if action != "poll" {
            return error(400);
        }
        if !call.pending {
            return twiml(&self.gather(call, "Puedes hablar ahora."));
        }
        call.polls += 1;
        if call.polls > 90 {
            room.call = None;
            return twiml("<Say language=\"es-ES\">La respuesta está tardando. Puedes volver a llamar.</Say><Hangup/>");
        }
        if call.replies.is_empty() {
            return twiml(&self.wait(call));
        }
        let mut reply = String::new();
        while let Some(text) = call.replies.pop_front() {
            reply.push_str(&format!("<Say language=\"es-ES\">{}</Say>", xml(&text)));
        }
        call.pending = false;
        call.turn += 1;
        call.polls = 0;
        reply.push_str(&self.gather(call, "Puedes hacer otra pregunta."));
        twiml(&reply)
    }
}
impl DmClient for Voice {
    fn me(&self) -> Result<(String, String), String> {
        let account = self.api(&format!("/2010-04-01/Accounts/{}.json", self.account))?;
        if account["sid"].as_str() != Some(self.account.as_str()) || account["status"] != "active" {
            return Err("Voice Call: cuenta Twilio inválida o inactiva".into());
        }
        let numbers = self.api(&format!(
            "/2010-04-01/Accounts/{}/IncomingPhoneNumbers.json?PhoneNumber=%2B{}",
            self.account,
            &self.from[1..]
        ))?;
        if !numbers["incoming_phone_numbers"]
            .as_array()
            .is_some_and(|ns| {
                ns.iter().any(|n| {
                    n["phone_number"].as_str() == Some(self.from.as_str())
                        && n["capabilities"]["voice"] == true
                })
            })
        {
            return Err("Voice Call: el número no pertenece a esta cuenta o no admite voz".into());
        }
        Ok((
            self.from.clone(),
            format!("Llamadas entrantes {}", self.from),
        ))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        if !e164(user) || user == self.from {
            return Err("Voice Call: indica otro número + internacional".into());
        }
        self.state
            .lock()
            .map_err(|_| "Buzón no disponible")?
            .rooms
            .entry(user.into())
            .or_default();
        Ok(user.into())
    }
    fn restore_room(&self, room: &str, user: &str, after: &str) -> Result<(), String> {
        if room != user || !e164(user) || user == self.from {
            return Err("Voice Call: destinatario inválido".into());
        }
        let floor = cursor(after)?;
        let mut state = self.state.lock().map_err(|_| "Buzón no disponible")?;
        state.sequence = state.sequence.max(floor);
        state.rooms.entry(room.into()).or_default().floor = floor;
        Ok(())
    }
    fn forget_room(&self, room: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.rooms.remove(room);
        }
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        if e164(user) {
            Ok(user.into())
        } else {
            Err("Número inválido".into())
        }
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        let mut state = self.state.lock().map_err(|_| "Buzón no disponible")?;
        let room = state.rooms.get_mut(room).ok_or("Persona no vinculada")?;
        let id = room
            .messages
            .back()
            .map(|(_, m)| m.id.clone())
            .unwrap_or_else(|| room.floor.to_string());
        room.floor = cursor(&id)?;
        room.messages.clear();
        room.overflow = false;
        Ok(id)
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let floor = cursor(after)?;
        let mut state = self.state.lock().map_err(|_| "Buzón no disponible")?;
        let room = state.rooms.get_mut(room).ok_or("Persona no vinculada")?;
        room.floor = room.floor.max(floor);
        while room.messages.front().is_some_and(|(n, _)| *n <= room.floor) {
            room.messages.pop_front();
        }
        if room.overflow {
            room.overflow = false;
            return Err("Voice Call: el buzón superó 256 mensajes".into());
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
        let mut state = self.state.lock().map_err(|_| "Llamadas no disponibles")?;
        let room = state.rooms.get_mut(room).ok_or("Persona no vinculada")?;
        Self::expire(room);
        let call=room.call.as_mut().filter(|c|c.pending).ok_or("Voice Call: no hay una llamada activa esperando respuesta; solo se admiten llamadas entrantes")?;
        if text.len() > 28000 || call.replies.len() >= 32 {
            return Err("Voice Call: se superó el límite de respuesta hablada".into());
        }
        call.replies.push_back(text.into());
        Ok(())
    }
    fn send_file(&self, _room: &str, _path: &Path, _name: &str) -> Result<(), String> {
        Err("Voice Call solo admite mensajes hablados de texto".into())
    }
    fn download(&self, _url: &str) -> Result<Vec<u8>, String> {
        Err("Voice Call no admite archivos".into())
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
        if method != "POST" {
            return error(405);
        }
        if body.len() > LIMIT {
            return error(413);
        }
        self.incoming(query, headers, body)
    }
}
