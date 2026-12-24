//! Maquina's Signal HTTP transport. Protocol reference (not an agent dependency):
//! https://github.com/bbernhard/signal-cli-rest-api/blob/master/src/docs/swagger.json
//! Requires a registered/linked account, MODE=normal/native and exclusive receive access.
//! open_dm establishes a new baseline; register all restored rooms before polling.
use super::dm::{DmClient, DmConnection, DmMsg};
use reqwest::{blocking::Client, Method, Url};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const QUEUE_LIMIT: usize = 256;
const FILE_LIMIT: usize = 20 * 1024 * 1024;
const JSON_LIMIT: usize = 8 * 1024 * 1024;

pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    let endpoint =
        Url::parse(connection.endpoint.trim()).map_err(|_| "Signal: URL del servicio inválida")?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || endpoint.host_str().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return Err("Signal: usa una URL HTTP(S) sin credenciales, consulta ni fragmento".into());
    }
    let account = connection.account.trim();
    if !phone(account) {
        return Err("Signal: indica tu número registrado en formato + internacional".into());
    }
    let http = Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    Ok(Arc::new(Signal {
        endpoint: endpoint.as_str().trim_end_matches('/').into(),
        account: account.into(),
        token: token.trim().into(),
        http,
        inbox: Mutex::new(Inbox {
            rooms: HashMap::new(),
        }),
    }))
}

fn phone(value: &str) -> bool {
    (8..=16).contains(&value.len())
        && value.starts_with('+')
        && value.as_bytes()[1] != b'0'
        && value[1..].bytes().all(|b| b.is_ascii_digit())
}
fn attachment_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 255
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}
struct Signal {
    endpoint: String,
    account: String,
    token: String,
    http: Client,
    inbox: Mutex<Inbox>,
}
struct Inbox {
    rooms: HashMap<String, Room>,
}
#[derive(Default)]
struct Room {
    messages: VecDeque<((u64, u64), DmMsg)>,
    seen: VecDeque<String>,
    overflow: bool,
    floor: (u64, u64),
}

impl Signal {
    fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        limit: usize,
    ) -> Result<Vec<u8>, String> {
        let mut req = self
            .http
            .request(method, format!("{}{path}", self.endpoint));
        if !self.token.is_empty() {
            req = req.bearer_auth(&self.token);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let response = req
            .send()
            .map_err(|e| format!("Signal: sin conexión ({})", e.without_url()))?;
        if !response.status().is_success() {
            return Err(format!(
                "Signal: el servicio devolvió HTTP {}",
                response.status().as_u16()
            ));
        }
        let mut data = Vec::new();
        response
            .take(limit as u64 + 1)
            .read_to_end(&mut data)
            .map_err(|_| "Signal: respuesta incompleta")?;
        if data.len() > limit {
            return Err("Signal: respuesta demasiado grande".into());
        }
        Ok(data)
    }
    fn json(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value, String> {
        let bytes = self.request(method, path, body, JSON_LIMIT)?;
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes)
            .map_err(|_| "Signal: el servicio devolvió JSON inválido".into())
    }
    fn room(&self, room: &str) -> Result<(), String> {
        if !phone(room) || room == self.account {
            return Err(
                "Signal: destinatario inválido; usa el número + internacional de otra persona"
                    .into(),
            );
        }
        Ok(())
    }
    /// Hold the mutex through receive: concurrent fetches cannot race the destructive inbox.
    fn receive(&self, inbox: &mut Inbox) -> Result<(), String> {
        let result = self.json(Method::GET, &format!("/v1/receive/{}?timeout=1&ignore_attachments=false&ignore_stories=true&ignore_avatars=true&ignore_stickers=true", self.account), None)?;
        let events = result
            .as_array()
            .ok_or("Signal: se esperaba una lista de mensajes en modo normal/native")?;
        for event in events {
            if event
                .get("account")
                .and_then(Value::as_str)
                .is_some_and(|a| a != self.account)
            {
                continue;
            }
            let envelope = &event["envelope"];
            if !envelope["syncMessage"].is_null() {
                continue;
            }
            let source = envelope["sourceNumber"]
                .as_str()
                .or_else(|| envelope["source"].as_str())
                .unwrap_or("");
            if source == self.account {
                continue;
            }
            let Some(room) = inbox.rooms.get_mut(source) else {
                continue;
            };
            let data = &envelope["dataMessage"];
            if !data.is_object()
                || !data["groupInfo"].is_null()
                || !data["groupV2"].is_null()
                || !data["storyContext"].is_null()
                || data["isExpirationUpdate"] == true
                || data["isEndSession"] == true
                || data["isProfileKeyUpdate"] == true
            {
                continue;
            }
            let Some(timestamp) = data["timestamp"]
                .as_u64()
                .or_else(|| envelope["timestamp"].as_u64())
            else {
                continue;
            };
            // A sender/device/timestamp identifies an envelope, including retransmissions.
            let device = envelope["sourceDevice"].as_u64().unwrap_or(0);
            let order = (timestamp, device);
            if order <= room.floor {
                continue;
            }
            let key = format!("{timestamp}:{device}");
            if room.seen.contains(&key) {
                continue;
            }
            let text = data["message"].as_str().unwrap_or("").to_string();
            let files: Vec<_> = data["attachments"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|file| {
                    let id = file["id"].as_str()?;
                    if !attachment_id(id) {
                        return None;
                    }
                    Some((
                        format!("{}/v1/attachments/{id}", self.endpoint),
                        file["filename"].as_str().unwrap_or("archivo").to_string(),
                    ))
                })
                .collect();
            if text.is_empty() && files.is_empty() {
                continue;
            }
            room.seen.push_back(key.clone());
            if room.seen.len() > QUEUE_LIMIT * 2 {
                room.seen.pop_front();
            }
            room.messages.push_back((
                order,
                DmMsg {
                    id: key.clone(),
                    author: source.into(),
                    text,
                    files,
                },
            ));
            room.messages
                .make_contiguous()
                .sort_by_key(|(order, _)| *order);
            if room.messages.len() > QUEUE_LIMIT {
                room.messages.pop_front();
                room.overflow = true;
            }
        }
        Ok(())
    }
}

impl DmClient for Signal {
    fn me(&self) -> Result<(String, String), String> {
        let about = self.json(Method::GET, "/v1/about", None)?;
        if !matches!(about["mode"].as_str(), Some("normal" | "native")) {
            return Err("Signal: configura signal-cli-rest-api con MODE=normal o MODE=native; JSON-RPC/WebSocket no es compatible".into());
        }
        let accounts = self.json(Method::GET, "/v1/accounts", None)?;
        if !accounts.as_array().is_some_and(|items| {
            items.iter().any(|a| {
                a["number"].as_str() == Some(self.account.as_str())
                    || a.as_str() == Some(self.account.as_str())
            })
        }) {
            return Err("Signal: el número no está registrado o vinculado en este servicio".into());
        }
        Ok((self.account.clone(), format!("Signal {}", self.account)))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        self.room(user)?;
        let mut inbox = self
            .inbox
            .lock()
            .map_err(|_| "Signal: buzón no disponible")?;
        if !inbox.rooms.contains_key(user) {
            // Drain history before registration, preserving messages for existing rooms.
            self.receive(&mut inbox)?;
            inbox.rooms.insert(user.into(), Room::default());
        }
        Ok(user.into())
    }
    fn restore_room(&self, room: &str, user: &str, after: &str) -> Result<(), String> {
        self.room(room)?;
        if room != user {
            return Err("Signal: la sala no coincide con el número de la persona".into());
        }
        let floor = cursor(after)?;
        let mut inbox = self
            .inbox
            .lock()
            .map_err(|_| "Signal: buzón no disponible")?;
        inbox.rooms.entry(room.into()).or_default().floor = floor;
        Ok(())
    }
    fn forget_room(&self, room: &str) {
        if let Ok(mut inbox) = self.inbox.lock() {
            inbox.rooms.remove(room);
        }
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        self.room(user)?;
        Ok(user.into())
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        self.open_dm(room)?;
        let mut inbox = self
            .inbox
            .lock()
            .map_err(|_| "Signal: buzón no disponible")?;
        self.receive(&mut inbox)?;
        let room = inbox.rooms.get_mut(room).unwrap();
        room.floor = room
            .messages
            .back()
            .map(|(order, _)| *order)
            .unwrap_or(room.floor);
        room.messages.clear();
        room.overflow = false;
        Ok(format!("{}:{}", room.floor.0, room.floor.1))
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        self.room(room)?;
        let mut inbox = self
            .inbox
            .lock()
            .map_err(|_| "Signal: buzón no disponible")?;
        if !inbox.rooms.contains_key(room) {
            return Err("Signal: registra todas las personas antes de consultar el buzón".into());
        }
        self.receive(&mut inbox)?;
        let sequence = cursor(after)?;
        let room = inbox.rooms.get_mut(room).unwrap();
        room.floor = room.floor.max(sequence);
        while room.messages.front().is_some_and(|(n, _)| *n <= room.floor) {
            room.messages.pop_front();
        }
        if room.overflow {
            room.overflow = false;
            return Err(
                "Signal: el buzón superó 256 mensajes; se perdieron los más antiguos".into(),
            );
        }
        Ok(room
            .messages
            .iter()
            .map(|(_, m)| DmMsg {
                id: m.id.clone(),
                author: m.author.clone(),
                text: m.text.clone(),
                files: m.files.clone(),
            })
            .collect())
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        self.room(room)?;
        self.json(
            Method::POST,
            "/v2/send",
            Some(json!({"number":self.account,"recipients":[room],"message":text})),
        )?;
        Ok(())
    }
    fn send_file(&self, room: &str, path: &Path, name: &str) -> Result<(), String> {
        self.room(room)?;
        let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.take(FILE_LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() > FILE_LIMIT {
            return Err("Signal: el archivo supera 20 MiB".into());
        }
        let safe_name: String = name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
            .take(160)
            .collect();
        let attachment = format!(
            "data:application/octet-stream;filename={};base64,{}",
            if safe_name.is_empty() {
                "archivo"
            } else {
                &safe_name
            },
            base64(&bytes)
        );
        self.json(Method::POST, "/v2/send", Some(json!({"number":self.account,"recipients":[room],"message":"","base64_attachments":[attachment]})))?;
        Ok(())
    }
    fn download(&self, url: &str) -> Result<Vec<u8>, String> {
        let prefix = format!("{}/v1/attachments/", self.endpoint);
        let id = url
            .strip_prefix(&prefix)
            .filter(|id| attachment_id(id))
            .ok_or("Signal: dirección de archivo inesperada")?;
        self.request(
            Method::GET,
            &format!("/v1/attachments/{id}"),
            None,
            FILE_LIMIT,
        )
    }
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let value = (chunk[0] as u32) << 16
            | (chunk.get(1).copied().unwrap_or(0) as u32) << 8
            | chunk.get(2).copied().unwrap_or(0) as u32;
        out.push(ALPHABET[(value >> 18) as usize] as char);
        out.push(ALPHABET[((value >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[((value >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(value & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn cursor(value: &str) -> Result<(u64, u64), String> {
    if value.is_empty() || value == "0" {
        return Ok((0, 0));
    }
    let (timestamp, device) = value
        .split_once(':')
        .ok_or("Signal: cursor inválido; vuelve a vincular la persona")?;
    Ok((
        timestamp.parse().map_err(|_| "Signal: cursor inválido")?,
        device.parse().map_err(|_| "Signal: cursor inválido")?,
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;
    const OWN: &str = "+12025550100";
    const ALICE: &str = "+12025550101";
    const BOB: &str = "+12025550102";
    fn event(who: &str, timestamp: u64, text: &str) -> Value {
        json!({"account": OWN, "envelope":{"sourceNumber":who,"sourceDevice":1,"dataMessage":{"timestamp":timestamp,"message":text}}})
    }
    struct Fixture {
        endpoint: String,
        handle: thread::JoinHandle<Vec<(String, String, Value)>>,
    }
    fn server_fixture(responses: Vec<(u16, Vec<u8>)>) -> Fixture {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, response) in responses {
                let start = std::time::Instant::now();
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(
                                start.elapsed() < Duration::from_secs(10),
                                "fixture timed out"
                            );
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
                let request_line = line.trim().to_string();
                let mut length = 0;
                let mut authorization = String::new();
                loop {
                    line.clear();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse::<usize>().unwrap();
                        }
                        if name.eq_ignore_ascii_case("authorization") {
                            authorization = value.trim().into();
                        }
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                requests.push((
                    request_line,
                    authorization,
                    serde_json::from_slice(&body).unwrap_or(Value::Null),
                ));
                write!(stream, "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", response.len()).unwrap();
                stream.write_all(&response).unwrap();
            }
            requests
        });
        Fixture { endpoint, handle }
    }
    fn ok(value: Value) -> (u16, Vec<u8>) {
        (200, serde_json::to_vec(&value).unwrap())
    }
    fn connected(endpoint: &str, token: &str) -> Arc<dyn DmClient> {
        client(
            token,
            &DmConnection {
                endpoint: endpoint.into(),
                account: OWN.into(),
                ..Default::default()
            },
        )
        .unwrap()
    }
    #[test]
    fn signal_handshake_and_endpoint_validation() {
        for endpoint in [
            "file:///tmp/a",
            "http://user:pass@localhost",
            "http://localhost/?token=secret",
            "http://localhost/#fragment",
        ] {
            assert!(client(
                "",
                &DmConnection {
                    endpoint: endpoint.into(),
                    account: OWN.into(),
                    ..Default::default()
                }
            )
            .is_err());
        }
        let fixture = server_fixture(vec![
            ok(json!({"mode":"native"})),
            ok(json!([{"number": OWN}])),
        ]);
        assert_eq!(connected(&fixture.endpoint, "secret").me().unwrap().0, OWN);
        let requests = fixture.handle.join().unwrap();
        assert_eq!(requests[0].0, "GET /v1/about HTTP/1.1");
        assert_eq!(requests[1].0, "GET /v1/accounts HTTP/1.1");
        assert!(requests.iter().all(|r| r.1 == "Bearer secret"));
        let fixture = server_fixture(vec![ok(json!({"mode":"json-rpc"}))]);
        assert!(connected(&fixture.endpoint, "")
            .me()
            .unwrap_err()
            .contains("MODE="));
        fixture.handle.join().unwrap();
        let fixture = server_fixture(vec![ok(json!({"mode":"normal"})), ok(json!([]))]);
        assert!(connected(&fixture.endpoint, "")
            .me()
            .unwrap_err()
            .contains("registrado"));
        fixture.handle.join().unwrap();
    }
    #[test]
    fn signal_dispatch_preserves_other_rooms_and_filters_events() {
        let mut group = event(ALICE, 6, "group");
        group["envelope"]["dataMessage"]["groupInfo"] = json!({"groupId":"abc"});
        let sync = json!({"envelope":{"sourceNumber":ALICE,"syncMessage":{"sentMessage":{"message":"sync"}}}});
        let fixture = server_fixture(vec![
            ok(json!([event(ALICE, 1, "old before pairing")])),
            ok(json!([])),
            ok(json!([
                event(ALICE, 3, "alice"),
                event(BOB, 4, "bob"),
                event("+12025550999", 5, "outsider"),
                event(OWN, 5, "echo"),
                group,
                sync
            ])),
            ok(json!([])),
            ok(json!([event(ALICE, 3, "alice")])),
            ok(json!([])),
        ]);
        let c = connected(&fixture.endpoint, "");
        c.open_dm(ALICE).unwrap();
        c.open_dm(BOB).unwrap();
        let a = c.fetch(ALICE, "0").unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].text, "alice");
        let b = c.fetch(BOB, "0").unwrap();
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].text, "bob");
        assert!(c.fetch(ALICE, &a[0].id).unwrap().is_empty());
        c.forget_room(BOB);
        assert!(c.fetch(BOB, "0").is_err());
        assert!(c.fetch(ALICE, &a[0].id).unwrap().is_empty());
        let requests = fixture.handle.join().unwrap();
        assert!(requests
            .iter()
            .all(
                |r| r.0.starts_with(&format!("GET /v1/receive/{OWN}?timeout=1")) && r.1.is_empty()
            ));
    }
    #[test]
    fn signal_restore_retains_offline_messages_without_history_replay() {
        let fixture = server_fixture(vec![
            ok(json!([
                event(ALICE, 10, "already processed"),
                event(ALICE, 11, "offline alice"),
                event(BOB, 12, "offline bob")
            ])),
            ok(json!([])),
        ]);
        let c = connected(&fixture.endpoint, "");
        c.restore_room(ALICE, ALICE, "10:1").unwrap();
        c.restore_room(BOB, BOB, "9:1").unwrap();
        let a = c.fetch(ALICE, "10:1").unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].id, "11:1");
        let b = c.fetch(BOB, "9:1").unwrap();
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].text, "offline bob");
        assert!(c.restore_room(ALICE, BOB, "0").is_err());
        fixture.handle.join().unwrap();
    }
    #[test]
    fn signal_latest_is_pairing_baseline_and_keeps_existing_room() {
        let fixture = server_fixture(vec![
            ok(json!([])),
            ok(json!([])),
            ok(json!([event(ALICE, 1, "keep"), event(BOB, 2, "skip")])),
            ok(json!([])),
            ok(json!([])),
        ]);
        let c = connected(&fixture.endpoint, "");
        c.open_dm(ALICE).unwrap();
        c.open_dm(BOB).unwrap();
        assert_eq!(c.latest(BOB).unwrap(), "2:1");
        assert_eq!(c.fetch(ALICE, "0").unwrap().len(), 1);
        assert!(c.fetch(BOB, "2:1").unwrap().is_empty());
        fixture.handle.join().unwrap();
    }
    #[test]
    fn signal_text_attachment_send_download_and_redirect_rejection() {
        let mut attachment = event(ALICE, 1, "");
        attachment["envelope"]["dataMessage"]["attachments"] =
            json!([{"id":"abc-123","filename":"photo.png"},{"id":"../bad"}]);
        let fixture = server_fixture(vec![
            ok(json!({"timestamp":"42"})),
            ok(json!({"timestamp":"43"})),
            ok(json!([attachment])),
            (200, b"image bytes".to_vec()),
            (302, Vec::new()),
        ]);
        let c = connected(&fixture.endpoint, "");
        c.send(ALICE, "hola").unwrap();
        let path =
            std::env::temp_dir().join(format!("maquina-signal-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"hello").unwrap();
        c.send_file(ALICE, &path, "hello.txt").unwrap();
        std::fs::remove_file(path).unwrap();
        c.restore_room(ALICE, ALICE, "0").unwrap();
        let messages = c.fetch(ALICE, "0").unwrap();
        assert_eq!(messages[0].files.len(), 1);
        assert_eq!(c.download(&messages[0].files[0].0).unwrap(), b"image bytes");
        assert!(c.download("http://example.com/v1/attachments/abc").is_err());
        assert!(c
            .download(&format!(
                "{}/v1/attachments/../v1/accounts",
                fixture.endpoint
            ))
            .is_err());
        assert!(c.send(ALICE, "redirect").unwrap_err().contains("302"));
        let requests = fixture.handle.join().unwrap();
        assert_eq!(requests[0].0, "POST /v2/send HTTP/1.1");
        assert_eq!(
            requests[0].2,
            json!({"number":OWN,"recipients":[ALICE],"message":"hola"})
        );
        assert_eq!(
            requests[1].2["base64_attachments"][0],
            "data:application/octet-stream;filename=hello.txt;base64,aGVsbG8="
        );
        assert_eq!(requests[3].0, "GET /v1/attachments/abc-123 HTTP/1.1");
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"a"), "YQ==");
        assert_eq!(base64(b"abc"), "YWJj");
    }
    #[test]
    fn signal_queue_is_bounded_and_reports_overflow() {
        let messages: Vec<_> = (1..=300).map(|n| event(ALICE, n, "message")).collect();
        let fixture = server_fixture(vec![ok(json!(messages)), ok(json!([]))]);
        let c = connected(&fixture.endpoint, "");
        c.restore_room(ALICE, ALICE, "0").unwrap();
        assert!(c.fetch(ALICE, "0").err().unwrap().contains("256"));
        assert_eq!(c.fetch(ALICE, "0").unwrap().len(), 256);
        fixture.handle.join().unwrap();
    }
}
