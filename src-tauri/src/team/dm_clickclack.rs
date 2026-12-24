//! Independent Maquina client for ClickClack's public HTTP DM API.
//! API contracts: https://docs.clickclack.chat/features/dms.html,
//! https://docs.clickclack.chat/features/bots.html and packages/protocol/openapi.yaml.
use super::dm::{DmClient, DmConnection, DmMsg};
use reqwest::{blocking::Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

const PAGE: u64 = 100;
const FILE_LIMIT: &str =
    "ClickClack en Maquina admite texto; los archivos adjuntos todavía no están disponibles";

pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    let endpoint = Url::parse(connection.endpoint.trim())
        .map_err(|_| "Usa la URL de tu servidor ClickClack".to_string())?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || endpoint.host_str().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return Err(
            "La URL de ClickClack debe ser HTTP(S), sin credenciales, consulta ni fragmento".into(),
        );
    }
    if !token.starts_with("ccb_")
        || token.len() <= 4
        || token.len() > 8192
        || token.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("El token del bot de ClickClack empieza por ccb_".into());
    }
    if !valid_id(&connection.account, "wsp_") {
        return Err("Escribe el ID del espacio de ClickClack (wsp_...)".into());
    }
    let http = Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "No se pudo iniciar la conexión ClickClack".to_string())?;
    Ok(Arc::new(ClickClack {
        endpoint,
        token: token.into(),
        workspace: connection.account.clone(),
        http,
        identity: Mutex::new(None),
    }))
}

fn valid_id(value: &str, prefix: &str) -> bool {
    value.starts_with(prefix)
        && value.len() > prefix.len()
        && value.len() <= 255
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

struct ClickClack {
    endpoint: Url,
    token: String,
    workspace: String,
    http: Client,
    identity: Mutex<Option<(String, String)>>,
}

#[derive(Serialize, Deserialize)]
struct Room {
    id: String,
    recipient: String,
    me: String,
}

impl ClickClack {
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
                .map_err(|_| "URL de ClickClack inválida".to_string())?;
            path.pop_if_empty();
            path.push("api");
            path.extend(segments);
        }
        url.query_pairs_mut()
            .extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        let mut request = self.http.request(method, url).bearer_auth(&self.token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .map_err(|_| "No se pudo contactar el servidor ClickClack".to_string())?;
        let status = response.status();
        if !status.is_success() {
            return Err(match status.as_u16() {
                401 => "ClickClack rechazó el token del bot".into(),
                403 => "ClickClack: revisa el espacio, la membresía y los permisos profile:read, workspaces:read, dms:read y dms:write del bot".into(),
                300..=399 => "ClickClack redirigió la conexión; usa la URL final del servidor".into(),
                _ => format!("ClickClack devolvió HTTP {}", status.as_u16()),
            });
        }
        let value: Value = response
            .json()
            .map_err(|_| "Respuesta de ClickClack inválida".to_string())?;
        if !value["error"].is_null() {
            return Err("ClickClack rechazó la operación".into());
        }
        Ok(value)
    }

    fn identity(&self) -> Result<(String, String), String> {
        if let Some(identity) = self
            .identity
            .lock()
            .map_err(|_| "Estado de ClickClack no disponible")?
            .clone()
        {
            return Ok(identity);
        }
        self.me()
    }

    fn validate_conversation(&self, conversation: &Value, room: &Room) -> Result<(), String> {
        let members = conversation["members"]
            .as_array()
            .ok_or("ClickClack no devolvió los miembros del DM")?;
        if conversation["id"].as_str() != Some(&room.id)
            || conversation["workspace_id"].as_str() != Some(&self.workspace)
            || members.len() != 2
            || !members.iter().any(|m| m["id"].as_str() == Some(&room.me))
            || !members
                .iter()
                .any(|m| m["id"].as_str() == Some(&room.recipient))
        {
            return Err(
                "ClickClack solo admite un DM individual con el contacto vinculado en este espacio"
                    .into(),
            );
        }
        Ok(())
    }

    fn room(&self, encoded: &str) -> Result<(Room, Value), String> {
        let room: Room = serde_json::from_str(encoded)
            .map_err(|_| "Vuelve a vincular este contacto de ClickClack".to_string())?;
        if !valid_id(&room.id, "dm_")
            || !valid_id(&room.recipient, "usr_")
            || room.recipient == room.me
            || self.identity()?.0 != room.me
        {
            return Err("Conversación ClickClack inválida para este bot".into());
        }
        let response = self.call(Method::GET, &["dms", &room.id], &[], None)?;
        self.validate_conversation(&response["conversation"], &room)?;
        Ok((room, response["conversation"].clone()))
    }
}

impl DmClient for ClickClack {
    fn me(&self) -> Result<(String, String), String> {
        let response = self.call(Method::GET, &["me"], &[], None)?;
        let user = &response["user"];
        let id = user["id"]
            .as_str()
            .filter(|id| valid_id(id, "usr_"))
            .ok_or("ClickClack no identificó el bot")?;
        if user["kind"].as_str() != Some("bot") {
            return Err("Conecta un token de bot de ClickClack".into());
        }
        let workspace = self.call(Method::GET, &["workspaces", &self.workspace], &[], None)?;
        if workspace["workspace"]["id"].as_str() != Some(&self.workspace) {
            return Err("ClickClack no confirmó el espacio configurado".into());
        }
        let name = user["display_name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| user["handle"].as_str())
            .unwrap_or("ClickClack");
        let identity = (id.to_string(), name.to_string());
        *self
            .identity
            .lock()
            .map_err(|_| "Estado de ClickClack no disponible")? = Some(identity.clone());
        Ok(identity)
    }

    fn open_dm(&self, user: &str) -> Result<String, String> {
        if !valid_id(user, "usr_") {
            return Err("Usa el ID del contacto de ClickClack (usr_...)".into());
        }
        let me = self.identity()?.0;
        if user == me {
            return Err("Elige un contacto distinto del bot".into());
        }
        let response = self.call(
            Method::POST,
            &["dms"],
            &[],
            Some(json!({"workspace_id":self.workspace,"member_ids":[user]})),
        )?;
        let id = response["conversation"]["id"]
            .as_str()
            .filter(|id| valid_id(id, "dm_"))
            .ok_or("ClickClack no abrió el DM")?;
        let room = Room {
            id: id.into(),
            recipient: user.into(),
            me,
        };
        self.validate_conversation(&response["conversation"], &room)?;
        serde_json::to_string(&room).map_err(|e| e.to_string())
    }

    fn user_name(&self, user: &str) -> Result<String, String> {
        Ok(user.into())
    }

    fn latest(&self, encoded: &str) -> Result<String, String> {
        let (_, conversation) = self.room(encoded)?;
        conversation["last_seq"]
            .as_u64()
            .map(|seq| seq.to_string())
            .ok_or_else(|| "ClickClack no devolvió la secuencia inicial del DM".into())
    }

    fn fetch(&self, encoded: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let mut cursor = after
            .parse::<u64>()
            .map_err(|_| "Cursor ClickClack inválido; vuelve a vincular el contacto".to_string())?;
        let (room, conversation) = self.room(encoded)?;
        let tail = conversation["last_seq"]
            .as_u64()
            .ok_or("ClickClack no devolvió la secuencia del DM")?;
        let mut out = Vec::new();
        for _ in 0..1000 {
            if cursor >= tail {
                return Ok(out);
            }
            let response = self.call(
                Method::GET,
                &["dms", &room.id, "messages"],
                &[
                    ("after_seq", cursor.to_string()),
                    ("limit", PAGE.to_string()),
                ],
                None,
            )?;
            let mut messages = response["messages"]
                .as_array()
                .cloned()
                .ok_or("Lista de mensajes ClickClack inválida")?;
            messages.sort_by_key(|m| m["channel_seq"].as_u64().unwrap_or(0));
            let previous = cursor;
            for message in messages {
                let seq = message["channel_seq"]
                    .as_u64()
                    .filter(|s| *s > 0)
                    .ok_or("Mensaje ClickClack sin secuencia")?;
                if seq <= cursor || seq > tail {
                    continue;
                }
                if message["workspace_id"].as_str() != Some(&self.workspace)
                    || message["direct_conversation_id"].as_str() != Some(&room.id)
                {
                    return Err("ClickClack devolvió un mensaje fuera del DM vinculado".into());
                }
                cursor = seq;
                if message["author_id"].as_str() != Some(&room.recipient)
                    || message["deleted_at"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                    || message["parent_message_id"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                    || message["kind"].as_str().is_some_and(|s| s != "message")
                {
                    continue;
                }
                let mut text = message["body"].as_str().unwrap_or("").to_string();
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
                if !text.trim().is_empty() {
                    out.push(DmMsg {
                        id: seq.to_string(),
                        author: room.recipient.clone(),
                        text,
                        files: Vec::new(),
                    });
                }
            }
            if cursor == previous {
                return Err(
                    "ClickClack no pudo continuar la lectura del DM; se conserva el cursor".into(),
                );
            }
        }
        Err("Demasiados mensajes ClickClack pendientes; vuelve a vincular el contacto".into())
    }

    fn send(&self, encoded: &str, text: &str) -> Result<(), String> {
        if text.trim().is_empty() {
            return Ok(());
        }
        let (room, conversation) = self.room(encoded)?;
        if conversation["can_send"].as_bool() != Some(true) {
            return Err("ClickClack no permite enviar a este contacto".into());
        }
        let response = self.call(
            Method::POST,
            &["dms", &room.id, "messages"],
            &[],
            Some(json!({"body":text,"nonce":uuid::Uuid::new_v4().to_string()})),
        )?;
        if response["message"]["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .is_none()
        {
            return Err("ClickClack no confirmó el mensaje enviado".into());
        }
        Ok(())
    }

    fn send_file(&self, _: &str, _: &Path, _: &str) -> Result<(), String> {
        Err(FILE_LIMIT.into())
    }
    fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Err(FILE_LIMIT.into())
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
    fn ok(method: &'static str, path: &'static str, response: Value) -> Step {
        Step {
            method,
            path,
            query: Vec::new(),
            body: None,
            status: 200,
            response,
        }
    }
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
                assert!(header
                    .lines()
                    .any(|line| line.eq_ignore_ascii_case("authorization: Bearer ccb_fixture")));
                let first: Vec<_> = header.lines().next().unwrap().split_whitespace().collect();
                assert_eq!(first[0], step.method);
                let url = Url::parse(&format!("http://fixture{}", first[1])).unwrap();
                assert_eq!(url.path(), step.path);
                let query: std::collections::HashMap<_, _> =
                    url.query_pairs().into_owned().collect();
                for (key, value) in step.query {
                    assert_eq!(query.get(key), Some(&value), "query {key}");
                }
                if let Some(expected) = step.body {
                    let actual: Value =
                        serde_json::from_slice(&request[header_end..header_end + length]).unwrap();
                    for (key, value) in expected.as_object().unwrap() {
                        assert_eq!(&actual[key], value, "body {key}");
                    }
                    if actual.get("nonce").is_some() {
                        assert!(uuid::Uuid::parse_str(actual["nonce"].as_str().unwrap()).is_ok());
                    }
                }
                let body = step.response.to_string();
                write!(stream, "HTTP/1.1 {} Fixture\r\nContent-Type: application/json\r\nConnection: close\r\nLocation: http://127.0.0.1:1/forbidden\r\nContent-Length: {}\r\n\r\n{}", step.status, body.len(), body).unwrap();
            }
        });
        (
            client(
                "ccb_fixture",
                &DmConnection {
                    endpoint,
                    account: "wsp_fixture".into(),
                    ..Default::default()
                },
            )
            .unwrap(),
            worker,
        )
    }

    fn auth() -> Vec<Step> {
        vec![
            ok(
                "GET",
                "/api/me",
                json!({"user":{"id":"usr_bot","kind":"bot","display_name":"Maquina"}}),
            ),
            ok(
                "GET",
                "/api/workspaces/wsp_fixture",
                json!({"workspace":{"id":"wsp_fixture"}}),
            ),
        ]
    }
    fn conversation(tail: u64) -> Value {
        json!({"id":"dm_fixture","workspace_id":"wsp_fixture","members":[{"id":"usr_bot"},{"id":"usr_ana"}],"last_seq":tail,"can_send":true})
    }
    fn verify(tail: u64) -> Step {
        ok(
            "GET",
            "/api/dms/dm_fixture",
            json!({"conversation":conversation(tail)}),
        )
    }
    fn room() -> String {
        serde_json::to_string(&Room {
            id: "dm_fixture".into(),
            recipient: "usr_ana".into(),
            me: "usr_bot".into(),
        })
        .unwrap()
    }
    fn message(seq: u64, author: &str) -> Value {
        json!({"id":format!("msg_{seq}"),"workspace_id":"wsp_fixture","direct_conversation_id":"dm_fixture","channel_seq":seq,"author_id":author,"body":format!("text {seq}"),"kind":"message"})
    }
    fn page(after: u64, messages: Value) -> Step {
        let mut step = ok(
            "GET",
            "/api/dms/dm_fixture/messages",
            json!({"messages":messages}),
        );
        step.query = vec![
            ("after_seq", after.to_string()),
            ("limit", PAGE.to_string()),
        ];
        step
    }

    #[test]
    fn handshake_authenticates_bot_and_workspace_then_pairs_exact_members() {
        let mut steps = auth();
        let mut create = ok("POST", "/api/dms", json!({"conversation":conversation(7)}));
        create.body = Some(json!({"workspace_id":"wsp_fixture","member_ids":["usr_ana"]}));
        steps.push(create);
        let (c, worker) = fixture(steps);
        assert_eq!(c.me().unwrap(), ("usr_bot".into(), "Maquina".into()));
        assert_eq!(c.open_dm("usr_ana").unwrap(), room());
        assert!(c.open_dm("usr_bot").is_err());
        worker.join().unwrap();
    }

    #[test]
    fn baseline_skips_history_and_fetch_pages_in_sequence_order() {
        let mut steps = auth();
        steps.extend([
            verify(7),
            verify(10),
            page(7, json!([message(9, "usr_ana"), message(8, "usr_bot")])),
            page(9, json!([message(10, "usr_ana"), message(11, "usr_ana")])),
            verify(11),
            page(10, json!([message(11, "usr_ana")])),
        ]);
        let (c, worker) = fixture(steps);
        let baseline = c.latest(&room()).unwrap();
        assert_eq!(baseline, "7");
        let messages = c.fetch(&room(), &baseline).unwrap();
        assert_eq!(
            messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["9", "10"]
        );
        assert!(messages.iter().all(|m| m.author == "usr_ana"));
        let next = c.fetch(&room(), &messages.last().unwrap().id).unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].id, "11");
        worker.join().unwrap();
    }

    #[test]
    fn ignores_other_authors_deleted_activity_and_thread_events() {
        let mut deleted = message(3, "usr_ana");
        deleted["deleted_at"] = json!("2026-01-01");
        let mut activity = message(4, "usr_ana");
        activity["kind"] = json!("agent_tool");
        let mut thread = message(5, "usr_ana");
        thread["parent_message_id"] = json!("msg_root");
        let mut steps = auth();
        steps.extend([
            verify(6),
            page(
                0,
                json!([
                    message(1, "usr_bot"),
                    message(2, "usr_stranger"),
                    deleted,
                    activity,
                    thread,
                    message(6, "usr_ana")
                ]),
            ),
        ]);
        let (c, worker) = fixture(steps);
        let messages = c.fetch(&room(), "0").unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].id, "6");
        worker.join().unwrap();
    }

    #[test]
    fn refuses_group_or_wrong_workspace_and_stalled_pages() {
        let mut group = conversation(0);
        group["members"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"usr_third"}));
        let mut wrong = conversation(0);
        wrong["workspace_id"] = json!("wsp_other");
        for conversation in [group, wrong] {
            let mut steps = auth();
            steps.push(ok(
                "GET",
                "/api/dms/dm_fixture",
                json!({"conversation":conversation}),
            ));
            let (c, worker) = fixture(steps);
            assert!(c.fetch(&room(), "0").is_err());
            worker.join().unwrap();
        }
        let mut steps = auth();
        steps.extend([verify(2), page(1, json!([]))]);
        let (c, worker) = fixture(steps);
        assert!(c.fetch(&room(), "1").err().unwrap().contains("cursor"));
        worker.join().unwrap();
    }

    #[test]
    fn sends_text_with_nonce_and_explicit_file_limit() {
        let mut steps = auth();
        steps.push(verify(0));
        let mut send = ok(
            "POST",
            "/api/dms/dm_fixture/messages",
            json!({"message":{"id":"msg_sent"}}),
        );
        send.body = Some(json!({"body":"Hola desde Maquina"}));
        steps.push(send);
        let (c, worker) = fixture(steps);
        c.send(&room(), "Hola desde Maquina").unwrap();
        assert!(c
            .send_file(&room(), Path::new("unused"), "file")
            .unwrap_err()
            .contains("texto"));
        assert!(c.download("https://example.invalid/file").is_err());
        worker.join().unwrap();
    }

    #[test]
    fn rejects_bad_settings_http_errors_and_redirects_without_leaking_secrets() {
        for status in [401, 403, 302, 500] {
            let mut error = ok("GET", "/api/me", json!({"error":"ccb_fixture"}));
            error.status = status;
            let (c, worker) = fixture(vec![error]);
            assert!(!c.me().unwrap_err().contains("ccb_fixture"));
            worker.join().unwrap();
        }
        for endpoint in [
            "file:///bad",
            "https://user:secret@example.org",
            "https://example.org?token=secret",
            "https://example.org/#fragment",
        ] {
            assert!(client(
                "ccb_secret",
                &DmConnection {
                    endpoint: endpoint.into(),
                    account: "wsp_fixture".into(),
                    ..Default::default()
                }
            )
            .is_err());
        }
        assert!(client(
            "not-bot",
            &DmConnection {
                endpoint: "https://example.org".into(),
                account: "wsp_fixture".into(),
                ..Default::default()
            }
        )
        .is_err());
    }
}
