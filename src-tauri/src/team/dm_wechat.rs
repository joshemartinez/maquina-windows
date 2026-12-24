//! Independent Maquina adapter for Tencent's documented iLink wire protocol.
//! Reference: https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md
//! No provider implementation code or runtime is used. Text only; encrypted CDN
//! media requires a separate implementation and is deliberately rejected.

use super::dm::{DmClient, DmConnection, DmMsg};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEFAULT_ENDPOINT: &str = "https://ilinkai.weixin.qq.com";
// Tencent documents the protocol generation first, followed by host identity.
const VERSION: &str = "3.0.1/maquina-0.1.0";
const MAX_PEOPLE: usize = 100;
const MAX_PENDING: usize = 128;
const MAX_BODY: u64 = 4 * 1024 * 1024;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn endpoint(raw: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(if raw.trim().is_empty() {
        DEFAULT_ENDPOINT
    } else {
        raw.trim()
    })
    .map_err(|_| "WeChat: dirección iLink inválida".to_string())?;
    let host = url.host_str().unwrap_or("");
    if url.scheme() != "https"
        || !(host == "weixin.qq.com" || host.ends_with(".weixin.qq.com"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || url.port().is_some()
    {
        return Err(
            "WeChat: usa el origen HTTPS de Tencent devuelto por el inicio de sesión".into(),
        );
    }
    Ok(url.as_str().trim_end_matches('/').into())
}

fn http() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "WeChat: no se pudo iniciar HTTP".into())
}

// X-WECHAT-UIN is base64(decimal uint32), rather than base64(raw bytes).
fn uin() -> String {
    let id = uuid::Uuid::new_v4();
    let n = u32::from_be_bytes(id.as_bytes()[0..4].try_into().unwrap()).to_string();
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for part in n.as_bytes().chunks(3) {
        let a = part[0];
        let b = *part.get(1).unwrap_or(&0);
        let c = *part.get(2).unwrap_or(&0);
        out.push(TABLE[(a >> 2) as usize] as char);
        out.push(TABLE[(((a & 3) << 4) | (b >> 4)) as usize] as char);
        out.push(if part.len() > 1 {
            TABLE[(((b & 15) << 2) | (c >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if part.len() > 2 {
            TABLE[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn headers(r: reqwest::blocking::RequestBuilder) -> reqwest::blocking::RequestBuilder {
    r.header("iLink-App-Id", "bot")
        .header("iLink-App-ClientVersion", "196609")
}

fn json_response(response: reqwest::blocking::Response) -> Result<Value, String> {
    let status = response.status();
    if !status.is_success() {
        return Err(format!("WeChat: HTTP {}", status.as_u16()));
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_BODY + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "WeChat: respuesta incompleta".to_string())?;
    if bytes.len() as u64 > MAX_BODY {
        return Err("WeChat: respuesta demasiado grande".into());
    }
    let v: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "WeChat: respuesta JSON inválida".to_string())?;
    check_result(&v)?;
    Ok(v)
}

fn check_result(v: &Value) -> Result<(), String> {
    for field in ["ret", "errcode"] {
        if let Some(code) = v[field].as_i64().filter(|c| *c != 0) {
            return Err(if code == -14 {
                "WeChat: sesión caducada; vuelve a vincular mediante QR".into()
            } else {
                format!("WeChat: iLink rechazó la solicitud ({code})")
            });
        }
    }
    Ok(())
}

fn base_info() -> Value {
    json!({"channel_version": VERSION, "bot_agent": "Maquina/0.1.0"})
}

/// Start Tencent's documented self-bind flow; no OpenClaw installation is needed.
pub(super) fn begin_login() -> Result<Value, String> {
    let c = http()?;
    let r = headers(c.post(format!(
        "{DEFAULT_ENDPOINT}/ilink/bot/get_bot_qrcode?bot_type=3"
    )))
    .header("AuthorizationType", "ilink_bot_token")
    .header("X-WECHAT-UIN", uin())
    .json(&json!({"local_token_list": []}));
    json_response(
        r.send()
            .map_err(|_| "WeChat: no se pudo solicitar el QR".to_string())?,
    )
}

/// Pass the QR value (not its display URL). A PIN, when required, is sent only here.
pub(super) fn poll_login(qrcode: &str, origin: &str, pin: Option<&str>) -> Result<Value, String> {
    if qrcode.is_empty() || qrcode.len() > 8192 {
        return Err("WeChat: QR inválido".into());
    }
    let origin = endpoint(origin)?;
    let c = http()?;
    let mut r = headers(c.get(format!("{origin}/ilink/bot/get_qrcode_status")))
        .query(&[("qrcode", qrcode)]);
    if let Some(pin) = pin.filter(|p| !p.is_empty()) {
        if pin.len() > 16 || !pin.bytes().all(|b| b.is_ascii_digit()) {
            return Err("WeChat: PIN inválido".into());
        }
        r = r.query(&[("verify_code", pin)]);
    }
    json_response(
        r.send()
            .map_err(|_| "WeChat: no se pudo consultar el QR".to_string())?,
    )
}

struct Pending {
    id: String,
    text: String,
}
struct Person {
    since: u64,
    context: String,
    pending: VecDeque<Pending>,
    seen: VecDeque<String>,
    overflow: bool,
}
impl Person {
    fn new() -> Self {
        Self {
            since: now_ms(),
            context: String::new(),
            pending: VecDeque::new(),
            seen: VecDeque::new(),
            overflow: false,
        }
    }
}
struct State {
    cursor: String,
    people: HashMap<String, Person>,
    last_poll: Option<Instant>,
    initialized: bool,
    sequence: u64,
    resume_time: Option<u64>,
}
struct Wechat {
    token: String,
    account: String,
    endpoint: String,
    http: reqwest::blocking::Client,
    // A poll serializes the account-wide stream while replies can still proceed.
    poll_lock: Mutex<()>,
    state: Mutex<State>,
    epoch: String,
}

pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    if token.trim().is_empty() || token.contains(['\r', '\n']) {
        return Err("WeChat: falta bot_token del QR".into());
    }
    if connection.account.trim().is_empty() {
        return Err("WeChat: falta ilink_bot_id del QR".into());
    }
    Ok(Arc::new(Wechat {
        token: token.trim().into(),
        account: connection.account.trim().into(),
        endpoint: endpoint(&connection.endpoint)?,
        http: http()?,
        poll_lock: Mutex::new(()),
        epoch: uuid::Uuid::new_v4().simple().to_string(),
        state: Mutex::new(State {
            cursor: String::new(),
            people: HashMap::new(),
            last_poll: None,
            initialized: false,
            sequence: 0,
            resume_time: None,
        }),
    }))
}

impl Wechat {
    fn post(&self, path: &str, mut body: Value) -> Result<Value, String> {
        body["base_info"] = base_info();
        let r = headers(self.http.post(format!("{}{path}", self.endpoint)))
            .header("AuthorizationType", "ilink_bot_token")
            .header("X-WECHAT-UIN", uin())
            .bearer_auth(&self.token)
            .json(&body);
        json_response(
            r.send()
                .map_err(|_| "WeChat: no se pudo contactar con iLink".to_string())?,
        )
    }

    fn poll(&self, force: bool) -> Result<(), String> {
        let _poll = self
            .poll_lock
            .lock()
            .map_err(|_| "WeChat: estado de sondeo bloqueado".to_string())?;
        let cursor = {
            let s = self
                .state
                .lock()
                .map_err(|_| "WeChat: estado bloqueado".to_string())?;
            if !force
                && s.last_poll
                    .is_some_and(|t| t.elapsed() < Duration::from_secs(2))
            {
                return Ok(());
            }
            s.cursor.clone()
        };
        let v = self.post("/ilink/bot/getupdates", json!({"get_updates_buf": cursor}))?;
        if !v["msgs"].is_array() || !v["get_updates_buf"].is_string() {
            return Err("WeChat: respuesta de sondeo iLink incompleta".into());
        }
        let mut s = self
            .state
            .lock()
            .map_err(|_| "WeChat: estado bloqueado".to_string())?;
        if let Some(cursor) = v["get_updates_buf"].as_str().filter(|s| !s.is_empty()) {
            s.cursor = cursor.into();
        }
        let bootstrap = !s.initialized;
        s.initialized = true;
        s.last_poll = Some(Instant::now());
        if !bootstrap {
            // Persist the cursor BEFORE this batch so a restart can recover
            // undelivered peers from the same account-wide response.
            self.dispatch(&mut s, &v, &cursor);
        }
        Ok(())
    }

    fn dispatch(&self, s: &mut State, v: &Value, batch_cursor: &str) {
        for m in v["msgs"].as_array().into_iter().flatten() {
            let user = m["from_user_id"].as_str().unwrap_or("");
            if user == self.account
                || m["message_type"].as_u64() != Some(1)
                || m["group_id"].as_str().is_some_and(|g| !g.is_empty())
                || m["to_user_id"]
                    .as_str()
                    .is_some_and(|to| !to.is_empty() && to != self.account)
                || m["delete_time_ms"].as_u64().unwrap_or(0) != 0
            {
                continue;
            }
            let Some(p) = s.people.get_mut(user) else {
                continue;
            };
            // Missing creation time cannot establish freshness and must not replay history.
            if m["create_time_ms"].as_u64().unwrap_or(0) < p.since {
                continue;
            }
            let key = m["message_id"]
                .as_u64()
                .map(|v| v.to_string())
                .or_else(|| m["message_id"].as_str().map(str::to_string))
                .or_else(|| m["client_id"].as_str().map(str::to_string));
            let Some(key) = key.filter(|k| !k.is_empty()) else {
                continue;
            };
            if p.seen.contains(&key) {
                continue;
            }
            p.seen.push_back(key);
            while p.seen.len() > MAX_PENDING * 2 {
                p.seen.pop_front();
            }
            if let Some(context) = m["context_token"].as_str().filter(|c| !c.is_empty()) {
                p.context = context.into();
            }
            let mut parts = Vec::new();
            for item in m["item_list"].as_array().into_iter().flatten() {
                match item["type"].as_u64() {
                    Some(1) => { if let Some(t) = item["text_item"]["text"].as_str() { parts.push(t.to_string()); } }
                    Some(3) => { if let Some(t) = item["voice_item"]["text"].as_str() { parts.push(t.to_string()); } }
                    Some(2..=5) => parts.push("[Adjunto de WeChat: este conector admite texto; envía su contenido como texto.]".into()),
                    _ => {}
                }
            }
            if parts.is_empty() {
                continue;
            }
            s.sequence += 1;
            if p.pending.len() == MAX_PENDING {
                p.overflow = true;
                p.pending.pop_front();
            }
            p.pending.push_back(Pending {
                id: json!({"epoch":self.epoch,"n":s.sequence,"stream":batch_cursor,
                "time":m["create_time_ms"],"key":p.seen.back(),"recent":p.seen})
                .to_string(),
                text: parts.join("\n").chars().take(64 * 1024).collect(),
            });
        }
    }
}

impl DmClient for Wechat {
    fn restore_room(&self, room: &str, user: &str, cursor: &str) -> Result<(), String> {
        if room != user {
            return Err("WeChat: sala e identificador no coinciden".into());
        }
        self.open_dm(user)?;
        let cursor: Value = serde_json::from_str(cursor).unwrap_or(Value::Null);
        if let (Some(stream), Some(time)) = (cursor["stream"].as_str(), cursor["time"].as_u64()) {
            let mut s = self
                .state
                .lock()
                .map_err(|_| "WeChat: estado bloqueado".to_string())?;
            // Replay from the earliest acknowledged room, then filter each room by
            // its own timestamp and final provider ID. Register every room first.
            if s.resume_time.is_none_or(|previous| time < previous) {
                s.resume_time = Some(time);
                s.cursor = stream.into();
            }
            s.initialized = true;
            let p = s
                .people
                .get_mut(user)
                .ok_or("WeChat: persona no vinculada")?;
            p.since = time;
            if let Some(key) = cursor["key"].as_str() {
                p.seen.push_back(key.into());
            }
            // A replayed pre-batch cursor can return several earlier messages
            // sharing a timestamp. Do not assume provider IDs sort by time.
            for key in cursor["recent"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .take(MAX_PENDING * 2)
            {
                if !p.seen.iter().any(|old| old == key) {
                    p.seen.push_back(key.into());
                }
            }
            while p.seen.len() > MAX_PENDING * 2 {
                p.seen.pop_front();
            }
        }
        Ok(())
    }
    fn forget_room(&self, room: &str) {
        if let Ok(mut s) = self.state.lock() {
            s.people.remove(room);
        }
    }
    fn me(&self) -> Result<(String, String), String> {
        // There is no documented identity endpoint. Validate credentials via polling.
        self.poll(true)?;
        Ok((self.account.clone(), format!("WeChat · {}", self.account)))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        if user.is_empty()
            || user.len() > 255
            || user == self.account
            || user.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("WeChat: usa el ilink_user_id de la persona, distinto del bot".into());
        }
        let mut s = self
            .state
            .lock()
            .map_err(|_| "WeChat: estado bloqueado".to_string())?;
        if !s.people.contains_key(user) && s.people.len() >= MAX_PEOPLE {
            return Err("WeChat: límite de personas vinculadas alcanzado".into());
        }
        s.people.entry(user.into()).or_insert_with(Person::new);
        Ok(user.into())
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        Ok(user.into())
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        self.open_dm(room)?;
        self.poll(true)?;
        let mut s = self
            .state
            .lock()
            .map_err(|_| "WeChat: estado bloqueado".to_string())?;
        let p = s
            .people
            .get_mut(room)
            .ok_or("WeChat: persona no vinculada")?;
        p.pending.clear();
        p.overflow = false;
        p.since = now_ms();
        Ok(
            json!({"epoch":self.epoch,"n":s.sequence,"stream":s.cursor,"time":now_ms()})
                .to_string(),
        )
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        self.open_dm(room)?;
        self.poll(false)?;
        let mut s = self
            .state
            .lock()
            .map_err(|_| "WeChat: estado bloqueado".to_string())?;
        let p = s
            .people
            .get_mut(room)
            .ok_or("WeChat: persona no vinculada")?;
        if p.overflow {
            p.overflow = false;
            return Err("WeChat: cola llena; se descartaron mensajes antiguos".into());
        }
        let cursor: Value = serde_json::from_str(after).unwrap_or(Value::Null);
        let after = if cursor["epoch"].as_str() == Some(self.epoch.as_str()) {
            cursor["n"].as_u64().unwrap_or(0)
        } else {
            0
        };
        // Return pending until the common runner acknowledges via its persisted cursor.
        p.pending.retain(|m| {
            serde_json::from_str::<Value>(&m.id)
                .ok()
                .and_then(|v| v["n"].as_u64())
                .unwrap_or(0)
                > after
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
        let context = self.state.lock().map_err(|_| "WeChat: estado bloqueado".to_string())?
            .people.get(room).map(|p| p.context.clone()).filter(|c| !c.is_empty())
            .ok_or("WeChat: la persona debe enviar primero un mensaje nuevo para autorizar la respuesta")?;
        if text.is_empty() {
            return Ok(());
        }
        for chunk in text.chars().collect::<Vec<_>>().chunks(2000) {
            let text: String = chunk.iter().collect();
            self.post("/ilink/bot/sendmessage", json!({"msg": {
                "from_user_id": "", "to_user_id": room, "client_id": format!("maquina-{}", uuid::Uuid::new_v4().simple()),
                "message_type": 2, "message_state": 2, "context_token": context,
                "item_list": [{"type": 1, "text_item": {"text": text}}]
            }}))?;
        }
        Ok(())
    }
    fn send_file(&self, _: &str, _: &Path, _: &str) -> Result<(), String> {
        Err("WeChat: archivos cifrados todavía no disponibles; envía texto".into())
    }
    fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("WeChat: descarga de archivos cifrados todavía no disponible".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn adapter() -> Wechat {
        Wechat {
            token: "fixture-token".into(),
            account: "bot@im.bot".into(),
            endpoint: DEFAULT_ENDPOINT.into(),
            http: http().unwrap(),
            poll_lock: Mutex::new(()),
            epoch: "test".into(),
            state: Mutex::new(State {
                cursor: String::new(),
                people: HashMap::new(),
                last_poll: None,
                initialized: true,
                sequence: 0,
                resume_time: None,
            }),
        }
    }
    fn inbound(user: &str, id: u64) -> Value {
        json!({"message_id":id,"from_user_id":user,"to_user_id":"bot@im.bot","message_type":1,
            "create_time_ms": now_ms()+1000,"context_token":format!("context-{user}"),"item_list":[{"type":1,"text_item":{"text":"Hola"}}]})
    }
    #[test]
    fn global_batch_dispatches_only_paired_people_without_self_or_history() {
        let c = adapter();
        c.open_dm("ana").unwrap();
        c.open_dm("bea").unwrap();
        let mut old = inbound("ana", 3);
        old["create_time_ms"] = json!(1);
        let mut echo = inbound("ana", 4);
        echo["message_type"] = json!(2);
        let mut group = inbound("ana", 5);
        group["group_id"] = json!("group");
        let mut s = c.state.lock().unwrap();
        let batch = json!({"msgs":[inbound("ana",1),inbound("bea",2),old,echo,group,inbound("unpaired",6),inbound("bot@im.bot",7)]});
        c.dispatch(&mut s, &batch, "fixture-before");
        c.dispatch(&mut s, &batch, "fixture-before");
        assert_eq!(s.people["ana"].pending.len(), 1);
        assert_eq!(s.people["bea"].pending.len(), 1);
        assert_eq!(s.people["ana"].context, "context-ana");
        assert_eq!(s.people["bea"].context, "context-bea");
        assert_eq!(s.people.len(), 2);
    }
    #[test]
    fn queue_and_dedup_are_bounded() {
        let c = adapter();
        c.open_dm("ana").unwrap();
        let mut s = c.state.lock().unwrap();
        for id in 0..1000 {
            c.dispatch(
                &mut s,
                &json!({"msgs":[inbound("ana",id)]}),
                "fixture-before",
            );
        }
        assert_eq!(s.people["ana"].pending.len(), MAX_PENDING);
        assert_eq!(s.people["ana"].seen.len(), MAX_PENDING * 2);
        assert!(s.people["ana"].overflow);
    }
    #[test]
    fn rejects_missing_context_and_expired_credentials() {
        let c = adapter();
        c.open_dm("ana").unwrap();
        assert!(c.send("ana", "Hola").unwrap_err().contains("primero"));
        assert!(check_result(&json!({"ret":0,"errcode":-14}))
            .unwrap_err()
            .contains("caducada"));
        assert!(endpoint("https://weixin.qq.com.attacker.invalid").is_err());
        assert!(endpoint("https://ilinkai.weixin.qq.com/elsewhere").is_err());
        assert_eq!(base_info()["bot_agent"], "Maquina/0.1.0");
    }

    #[test]
    fn documented_reply_wire_echoes_context_and_authentication() {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut block = [0; 4096];
            loop {
                let count = socket.read(&mut block).unwrap();
                assert_ne!(count, 0);
                bytes.extend_from_slice(&block[..count]);
                if let Some(end) = bytes.windows(4).position(|b| b == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                    let len: usize = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .unwrap()
                        .parse()
                        .unwrap();
                    if bytes.len() < end + 4 + len {
                        continue;
                    }
                    assert!(headers.starts_with("post /ilink/bot/sendmessage "));
                    assert!(headers.contains("authorization: bearer fixture-token"));
                    assert!(headers.contains("authorizationtype: ilink_bot_token"));
                    assert!(headers.contains("x-wechat-uin: "));
                    assert!(headers.contains("ilink-app-clientversion: 196609"));
                    let body: Value =
                        serde_json::from_slice(&bytes[end + 4..end + 4 + len]).unwrap();
                    assert_eq!(body["msg"]["context_token"], "context-ana");
                    assert_eq!(body["msg"]["to_user_id"], "ana");
                    assert_eq!(body["msg"]["message_type"], 2);
                    assert_eq!(body["msg"]["message_state"], 2);
                    assert_eq!(
                        body["msg"]["item_list"][0]["text_item"]["text"],
                        "Respuesta"
                    );
                    assert_eq!(body["base_info"]["bot_agent"], "Maquina/0.1.0");
                    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\n{\"ret\":0}").unwrap();
                    break;
                }
            }
        });
        let mut c = adapter();
        c.endpoint = format!("http://{address}");
        c.open_dm("ana").unwrap();
        c.dispatch(
            &mut c.state.lock().unwrap(),
            &json!({"msgs":[inbound("ana",1)]}),
            "fixture-before",
        );
        c.send("ana", "Respuesta").unwrap();
        server.join().unwrap();
    }

    #[test]
    fn restored_rooms_resume_before_the_batch_and_forget_rejects_replies() {
        let c = adapter();
        c.restore_room(
            "ana",
            "ana",
            &json!({"stream":"before-a","time":20,"key":"one"}).to_string(),
        )
        .unwrap();
        c.restore_room(
            "bea",
            "bea",
            &json!({"stream":"before-b","time":10,"key":"two"}).to_string(),
        )
        .unwrap();
        {
            let s = c.state.lock().unwrap();
            assert_eq!(s.cursor, "before-b");
            assert_eq!(s.people["ana"].since, 20);
            assert!(s.people["ana"].seen.contains(&"one".to_string()));
            assert!(s.initialized);
        }
        c.forget_room("ana");
        assert!(c.send("ana", "Respuesta").is_err());
    }
}
