//! Maquina's text-only iMessage transport using the BlueBubbles REST API.
//! Requires a reachable Mac running BlueBubbles and Messages signed into iMessage,
//! with Full Disk Access and Automation permissions. No Private API is required.
//! Protocol references: https://docs.bluebubbles.app/server/developer-guides/rest-api-and-webhooks
//! and BlueBubblesApp/bluebubbles-server's api/v1 routers and validators.

use super::dm::{DmClient, DmConnection, DmMsg};
use reqwest::{blocking::Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path, sync::Arc, time::Duration};

const PAGE: usize = 1000;
const FILE_LIMIT: &str =
    "iMessage en Maquina admite texto; los archivos adjuntos todavía no están disponibles";

pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    let endpoint = Url::parse(connection.endpoint.trim())
        .map_err(|_| "Usa la URL del servidor BlueBubbles de tu Mac".to_string())?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || endpoint.host_str().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return Err(
            "La URL de BlueBubbles debe ser HTTP(S), sin credenciales, consulta ni fragmento"
                .into(),
        );
    }
    if token.is_empty() || token.len() > 8192 || token.chars().any(char::is_control) {
        return Err("Falta la contraseña del servidor BlueBubbles".into());
    }
    let http = Client::builder()
        .timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "No se pudo iniciar la conexión iMessage".to_string())?;
    Ok(Arc::new(BlueBubbles {
        endpoint,
        password: token.into(),
        http,
    }))
}

struct BlueBubbles {
    endpoint: Url,
    password: String,
    http: Client,
}

#[derive(Serialize, Deserialize)]
struct Room {
    guid: String,
    recipient: String,
}

/// Keep every GUID at the timestamp boundary, including filtered events. A
/// timestamp alone loses messages arriving in the same millisecond as a poll.
#[derive(Default, Serialize, Deserialize)]
struct Cursor {
    time: i64,
    seen: BTreeSet<String>,
}

fn valid_address(s: &str) -> bool {
    if s.is_empty() || s.len() > 254 || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    if let Some(digits) = s.strip_prefix('+') {
        return (7..=15).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit());
    }
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '.' | '_' | '+' | '-'))
}

fn same_address(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

fn individual(chat: &Value, recipient: &str) -> bool {
    chat["guid"]
        .as_str()
        .is_some_and(|g| g.starts_with("iMessage;-;"))
        && chat["style"].as_i64() == Some(45)
        && chat["participants"].as_array().is_some_and(|p| {
            p.len() == 1
                && p[0]["address"]
                    .as_str()
                    .is_some_and(|a| same_address(a, recipient))
        })
}

impl BlueBubbles {
    fn call(
        &self,
        method: Method,
        segments: &[&str],
        query: &[(&str, String)],
        body: Option<Value>,
    ) -> Result<Value, String> {
        let mut url = self.endpoint.clone();
        {
            let mut path = url
                .path_segments_mut()
                .map_err(|_| "URL de BlueBubbles inválida".to_string())?;
            path.pop_if_empty();
            path.extend(["api", "v1"]);
            path.extend(segments);
        }
        // BlueBubbles documents password/guid/token query authentication.
        url.query_pairs_mut()
            .append_pair("password", &self.password)
            .extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        let mut request = self.http.request(method, url);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .map_err(|_| "No se pudo contactar BlueBubbles en el Mac".to_string())?;
        let status = response.status();
        if !status.is_success() {
            return Err(match status.as_u16() {
                401 | 403 => "BlueBubbles rechazó la contraseña o el permiso".into(),
                300..=399 => {
                    "BlueBubbles redirigió la conexión; usa la URL final del servidor".into()
                }
                _ => format!("BlueBubbles devolvió HTTP {}", status.as_u16()),
            });
        }
        let value: Value = response
            .json()
            .map_err(|_| "Respuesta de BlueBubbles inválida".to_string())?;
        if !value["status"]
            .as_u64()
            .is_some_and(|s| (200..300).contains(&s))
            || !value["error"].is_null()
        {
            return Err(
                "BlueBubbles rechazó la operación; revisa el servidor y sus permisos en el Mac"
                    .into(),
            );
        }
        Ok(value)
    }

    fn room(&self, encoded: &str) -> Result<Room, String> {
        let room: Room = serde_json::from_str(encoded)
            .map_err(|_| "Vuelve a vincular este contacto de iMessage".to_string())?;
        if !valid_address(&room.recipient) || !room.guid.starts_with("iMessage;-;") {
            return Err("Conversación iMessage inválida".into());
        }
        let response = self.call(
            Method::GET,
            &["chat", &room.guid],
            &[("with", "participants".into())],
            None,
        )?;
        if response["data"]["guid"].as_str() != Some(&room.guid)
            || !individual(&response["data"], &room.recipient)
        {
            return Err(
                "iMessage solo admite conversaciones individuales con el contacto vinculado".into(),
            );
        }
        Ok(room)
    }

    fn page(
        &self,
        room: &Room,
        sort: &str,
        offset: usize,
        after: Option<i64>,
        before: Option<i64>,
        limit: usize,
    ) -> Result<Vec<Value>, String> {
        let mut query = vec![
            ("sort", sort.into()),
            ("offset", offset.to_string()),
            ("limit", limit.to_string()),
            ("with", "attachments".into()),
        ];
        if let Some(after) = after {
            query.push(("after", after.max(0).to_string()));
        }
        if let Some(before) = before {
            query.push(("before", before.to_string()));
        }
        let value = self.call(Method::GET, &["chat", &room.guid, "message"], &query, None)?;
        value["data"]
            .as_array()
            .cloned()
            .ok_or_else(|| "Lista de mensajes BlueBubbles inválida".into())
    }

    fn messages(&self, room: &Room, after: i64, before: Option<i64>) -> Result<Vec<Value>, String> {
        let mut all = Vec::new();
        for page in 0..1000 {
            let batch = self.page(
                room,
                "ASC",
                page * PAGE,
                Some(after.saturating_sub(1)),
                before,
                PAGE,
            )?;
            let done = batch.len() < PAGE;
            all.extend(batch);
            if done {
                all.sort_by(|a, b| {
                    a["dateCreated"]
                        .as_i64()
                        .cmp(&b["dateCreated"].as_i64())
                        .then(
                            a["originalROWID"]
                                .as_i64()
                                .cmp(&b["originalROWID"].as_i64()),
                        )
                        .then(a["guid"].as_str().cmp(&b["guid"].as_str()))
                });
                return Ok(all);
            }
        }
        Err("Demasiados mensajes iMessage pendientes; vuelve a vincular el contacto".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    struct Step {
        method: &'static str,
        path: &'static str,
        query: Vec<(&'static str, String)>,
        body: Option<Value>,
        status: u16,
        response: Value,
    }

    fn ok(method: &'static str, path: &'static str, data: Value) -> Step {
        Step {
            method,
            path,
            query: Vec::new(),
            body: None,
            status: 200,
            response: json!({"status":200,"data":data}),
        }
    }

    /// An isolated HTTP server, with no Mac, account or real messages involved.
    fn fixture(steps: Vec<Step>) -> (Arc<dyn DmClient>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let worker = thread::spawn(move || {
            for step in steps {
                let deadline = std::time::Instant::now() + Duration::from_secs(10);
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                                && std::time::Instant::now() < deadline =>
                        {
                            thread::sleep(Duration::from_millis(5))
                        }
                        Err(e) => panic!("fixture waiting for {}: {e}", step.path),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let (header_end, length) = loop {
                    let mut bytes = [0; 4096];
                    let n = stream.read(&mut bytes).unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&bytes[..n]);
                    if let Some(pos) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        let header = String::from_utf8_lossy(&request[..pos]);
                        let length = header
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        break (pos + 4, length);
                    }
                };
                while request.len() < header_end + length {
                    let mut bytes = [0; 4096];
                    let n = stream.read(&mut bytes).unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&bytes[..n]);
                }
                let header = String::from_utf8_lossy(&request[..header_end]);
                let first: Vec<_> = header.lines().next().unwrap().split_whitespace().collect();
                assert_eq!(first[0], step.method);
                let url = Url::parse(&format!("http://fixture{}", first[1])).unwrap();
                assert_eq!(url.path(), step.path);
                let query: std::collections::HashMap<_, _> =
                    url.query_pairs().into_owned().collect();
                assert_eq!(query.get("password").unwrap(), "fixture+secret&?");
                for (key, value) in step.query {
                    assert_eq!(query.get(key), Some(&value), "query {key}");
                }
                if let Some(expected) = step.body {
                    let actual: Value =
                        serde_json::from_slice(&request[header_end..header_end + length]).unwrap();
                    for (key, value) in expected.as_object().unwrap() {
                        assert_eq!(&actual[key], value, "body {key}");
                    }
                    if actual.get("tempGuid").is_some() {
                        assert!(uuid::Uuid::parse_str(actual["tempGuid"].as_str().unwrap()).is_ok());
                    }
                }
                let body = step.response.to_string();
                write!(stream, "HTTP/1.1 {} Fixture\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}", step.status, body.len(), body).unwrap();
            }
        });
        (
            client(
                "fixture+secret&?",
                &DmConnection {
                    endpoint,
                    account: String::new(),
                    ..Default::default()
                },
            )
            .unwrap(),
            worker,
        )
    }

    fn chat() -> Value {
        json!({"guid":"iMessage;-;+15551234567","style":45,"participants":[{"address":"+15551234567"}]})
    }
    fn room() -> String {
        serde_json::to_string(&Room {
            guid: "iMessage;-;+15551234567".into(),
            recipient: "+15551234567".into(),
        })
        .unwrap()
    }
    fn verify() -> Step {
        ok("GET", "/api/v1/chat/iMessage;-;+15551234567", chat())
    }
    fn msg(guid: &str, time: i64, row: i64) -> Value {
        json!({"guid":guid,"dateCreated":time,"originalROWID":row,"isFromMe":false,"handle":{"address":"+15551234567"},"text":guid,"itemType":0})
    }
    fn page(data: Value) -> Step {
        ok("GET", "/api/v1/chat/iMessage;-;+15551234567/message", data)
    }

    #[test]
    fn handshake_requires_real_server_metadata_and_authentication() {
        let (c, worker) = fixture(vec![ok(
            "GET",
            "/api/v1/server/info",
            json!({"computer_id":"mac-fixture","server_version":"1.9.9","os_version":"15.0"}),
        )]);
        assert_eq!(c.me().unwrap().0, "bluebubbles:mac-fixture");
        worker.join().unwrap();
        let (c, worker) = fixture(vec![ok("GET", "/api/v1/server/info", json!({}))]);
        assert!(c.me().is_err());
        worker.join().unwrap();
    }

    #[test]
    fn pairs_only_individual_imessage_chats_and_creates_missing_chat() {
        let mut group = chat();
        group["style"] = json!(43);
        let mut sms = chat();
        sms["guid"] = json!("SMS;-;+15551234567");
        let (c, worker) = fixture(vec![ok(
            "POST",
            "/api/v1/chat/query",
            json!([group, sms, chat()]),
        )]);
        assert_eq!(c.open_dm("+15551234567").unwrap(), room());
        worker.join().unwrap();
        let mut create = ok("POST", "/api/v1/chat/new", chat());
        create.body = Some(
            json!({"addresses":["+15551234567"],"service":"iMessage","method":"apple-script"}),
        );
        let (c, worker) = fixture(vec![ok("POST", "/api/v1/chat/query", json!([])), create]);
        assert_eq!(c.open_dm("+15551234567").unwrap(), room());
        assert!(c.open_dm("a; dangerous").is_err());
        worker.join().unwrap();
    }

    #[test]
    fn baseline_excludes_history_and_equal_timestamp_arrivals_are_not_lost() {
        let old = msg("old", 100, 1);
        let new = msg("new", 100, 2);
        let later = msg("later", 101, 3);
        let mut own = msg("own", 101, 4);
        own["isFromMe"] = json!(true);
        let mut event = msg("reaction", 102, 5);
        event["associatedMessageType"] = json!(2000);
        let mut stranger = msg("stranger", 102, 6);
        stranger["handle"]["address"] = json!("+19999999999");
        let mut system = msg("system", 102, 7);
        system["isSystemMessage"] = json!(true);
        let (c, worker) = fixture(vec![
            verify(),
            page(json!([old.clone()])),
            page(json!([old.clone()])),
            verify(),
            page(json!([
                system,
                later.clone(),
                old.clone(),
                event,
                new.clone(),
                stranger,
                own
            ])),
            verify(),
            page(json!([old, new, later, msg("same-time-next-poll", 101, 8)])),
        ]);
        let baseline = c.latest(&room()).unwrap();
        let messages = c.fetch(&room(), &baseline).unwrap();
        assert_eq!(
            messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(),
            vec!["new", "later"]
        );
        assert!(messages.iter().all(|m| m.author == "+15551234567"));
        let next = c.fetch(&room(), &messages.last().unwrap().id).unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].text, "same-time-next-poll");
        worker.join().unwrap();
    }

    #[test]
    fn reads_every_page_in_chronological_order_including_equal_timestamps() {
        let first: Vec<Value> = (0..PAGE)
            .map(|i| msg(&format!("m{i}"), 100, i as i64))
            .collect();
        let mut second = page(json!([msg("last", 100, PAGE as i64)]));
        second.query = vec![
            ("offset", PAGE.to_string()),
            ("after", "99".into()),
            ("sort", "ASC".into()),
        ];
        let (c, worker) = fixture(vec![verify(), page(json!(first)), second]);
        let messages = c
            .fetch(
                &room(),
                &serde_json::to_string(&Cursor {
                    time: 100,
                    seen: BTreeSet::new(),
                })
                .unwrap(),
            )
            .unwrap();
        assert_eq!(messages.len(), PAGE + 1);
        assert_eq!(messages.last().unwrap().text, "last");
        let cursor: Cursor = serde_json::from_str(&messages.last().unwrap().id).unwrap();
        assert_eq!(cursor.seen.len(), PAGE + 1);
        worker.join().unwrap();
    }

    #[test]
    fn sends_text_with_applescript_and_reports_file_limit() {
        let mut send = ok("POST", "/api/v1/message/text", json!({"guid":"sent"}));
        send.body = Some(
            json!({"chatGuid":"iMessage;-;+15551234567","message":"Hola desde Maquina","method":"apple-script"}),
        );
        let (c, worker) = fixture(vec![verify(), send]);
        c.send(&room(), "Hola desde Maquina").unwrap();
        assert!(c
            .send_file(&room(), Path::new("unused"), "file")
            .unwrap_err()
            .contains("texto"));
        assert!(c.download("https://example.invalid/file").is_err());
        worker.join().unwrap();
    }

    #[test]
    fn rejects_errors_without_exposing_password_and_never_replays_without_baseline() {
        for status in [401, 403, 302, 500] {
            let mut step = ok("GET", "/api/v1/server/info", Value::Null);
            step.status = status;
            step.response = json!({"status":status,"error":"fixture+secret&?"});
            let (c, worker) = fixture(vec![step]);
            let error = c.me().unwrap_err();
            assert!(!error.contains("fixture+secret"));
            assert!(c.fetch(&room(), "").is_err());
            worker.join().unwrap();
        }
        for endpoint in [
            "file:///etc/passwd",
            "https://user:pass@example.org",
            "https://example.org?password=leak",
            "https://example.org/#fragment",
        ] {
            assert!(client(
                "secret",
                &DmConnection {
                    endpoint: endpoint.into(),
                    account: String::new(),
                    ..Default::default()
                }
            )
            .is_err());
        }
    }
}

impl DmClient for BlueBubbles {
    fn me(&self) -> Result<(String, String), String> {
        let response = self.call(Method::GET, &["server", "info"], &[], None)?;
        let data = &response["data"];
        let id = data["computer_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("BlueBubbles no identificó el Mac")?;
        if data["server_version"]
            .as_str()
            .filter(|s| !s.is_empty())
            .is_none()
            || data["os_version"]
                .as_str()
                .filter(|s| !s.is_empty())
                .is_none()
        {
            return Err("El servidor no devolvió la información de BlueBubbles para macOS".into());
        }
        Ok((format!("bluebubbles:{id}"), "iMessage · BlueBubbles".into()))
    }

    fn open_dm(&self, user: &str) -> Result<String, String> {
        if !valid_address(user) {
            return Err("Usa un teléfono internacional (+...) o correo de iMessage".into());
        }
        for page in 0..1000 {
            let response = self.call(
                Method::POST,
                &["chat", "query"],
                &[],
                Some(json!({"with":["participants"],"offset":page * PAGE,"limit":PAGE})),
            )?;
            let chats = response["data"]
                .as_array()
                .ok_or("Lista de chats BlueBubbles inválida")?;
            if let Some(chat) = chats.iter().find(|chat| individual(chat, user)) {
                return serde_json::to_string(&Room {
                    guid: chat["guid"].as_str().unwrap().into(),
                    recipient: user.into(),
                })
                .map_err(|e| e.to_string());
            }
            if chats.len() < PAGE {
                // On current macOS a first message is required to create a chat.
                let response = self.call(Method::POST, &["chat", "new"], &[], Some(json!({
                    "addresses":[user],"service":"iMessage","method":"apple-script",
                    "tempGuid":uuid::Uuid::new_v4().to_string(),"message":"Maquina: vinculando esta conversación de iMessage."
                })))?;
                if !individual(&response["data"], user) {
                    return Err("BlueBubbles no creó un chat individual de iMessage".into());
                }
                return serde_json::to_string(&Room {
                    guid: response["data"]["guid"].as_str().unwrap().into(),
                    recipient: user.into(),
                })
                .map_err(|e| e.to_string());
            }
        }
        Err("No se pudo localizar el contacto en BlueBubbles".into())
    }

    fn user_name(&self, user: &str) -> Result<String, String> {
        Ok(user.into())
    }

    fn latest(&self, encoded: &str) -> Result<String, String> {
        let room = self.room(encoded)?;
        let newest = self.page(&room, "DESC", 0, None, None, 1)?;
        let mut cursor = Cursor::default();
        if let Some(newest) = newest.first() {
            cursor.time = newest["dateCreated"]
                .as_i64()
                .filter(|t| *t > 0)
                .ok_or("Fecha de mensaje iMessage inválida")?;
            for message in self.messages(&room, cursor.time, Some(cursor.time.saturating_add(1)))? {
                if message["dateCreated"].as_i64() == Some(cursor.time) {
                    cursor.seen.insert(
                        message["guid"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or("Mensaje iMessage sin GUID")?
                            .into(),
                    );
                }
            }
        }
        serde_json::to_string(&cursor).map_err(|e| e.to_string())
    }

    fn fetch(&self, encoded: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        // An absent baseline must never cause an accidental history replay.
        if after.is_empty() {
            return Err(
                "Vuelve a vincular el contacto para establecer el inicio de iMessage".into(),
            );
        }
        let mut cursor: Cursor = serde_json::from_str(after)
            .map_err(|_| "Cursor iMessage inválido; vuelve a vincular el contacto".to_string())?;
        if cursor.time < 0 {
            return Err("Cursor iMessage inválido".into());
        }
        let room = self.room(encoded)?;
        let mut out = Vec::new();
        for message in self.messages(&room, cursor.time, None)? {
            let time = message["dateCreated"]
                .as_i64()
                .filter(|t| *t > 0)
                .ok_or("Fecha de mensaje iMessage inválida")?;
            let guid = message["guid"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("Mensaje iMessage sin GUID")?;
            if time < cursor.time || (time == cursor.time && cursor.seen.contains(guid)) {
                continue;
            }
            if time > cursor.time {
                cursor.time = time;
                cursor.seen.clear();
            }
            cursor.seen.insert(guid.into());
            if message["isFromMe"].as_bool() != Some(false)
                || !message["handle"]["address"]
                    .as_str()
                    .is_some_and(|a| same_address(a, &room.recipient))
                || message["isSystemMessage"] == true
                || message["isServiceMessage"] == true
                || message["itemType"].as_i64().unwrap_or(0) != 0
                || message["associatedMessageType"].as_i64().unwrap_or(0) != 0
                || message["associatedMessageGuid"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty())
                || message["dateRetracted"].as_i64().unwrap_or(0) > 0
            {
                continue;
            }
            let mut text = message["text"].as_str().unwrap_or("").to_string();
            if message["attachments"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
            {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(
                    "[Adjunto no disponible: esta conexión de Maquina solo admite texto.]",
                );
            }
            if text.trim().is_empty() {
                continue;
            }
            out.push(DmMsg {
                id: serde_json::to_string(&cursor).map_err(|e| e.to_string())?,
                author: room.recipient.clone(),
                text,
                files: Vec::new(),
            });
        }
        Ok(out)
    }

    fn send(&self, encoded: &str, text: &str) -> Result<(), String> {
        if text.trim().is_empty() {
            return Ok(());
        }
        let room = self.room(encoded)?;
        self.call(Method::POST, &["message", "text"], &[], Some(json!({
            "chatGuid":room.guid,"message":text,"method":"apple-script","tempGuid":uuid::Uuid::new_v4().to_string()
        })))?;
        Ok(())
    }
    fn send_file(&self, _: &str, _: &Path, _: &str) -> Result<(), String> {
        Err(FILE_LIMIT.into())
    }
    fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Err(FILE_LIMIT.into())
    }
}
