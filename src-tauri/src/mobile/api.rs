use super::chat::Chats;
use super::project;
use super::terminal::{self, Desk};
use super::*;
use crate::team::RequestView;
use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::sync::Semaphore;

/// Large enough for a picture sent to an agent (base64).
const MAX_REQUEST: usize = 6 * 1024 * 1024;
const MAX_RESPONSE: usize = 8 * 1024 * 1024;
/// Requests one phone may have open at once (a live terminal keeps one waiting all the time).
const STREAMS_PER_PHONE: usize = 12;
/// A connection with no request for this long is closed; a phone following a terminal asks well before.
const IDLE: Duration = Duration::from_secs(60);

type ApiResult = Result<Value, (StatusCode, String)>;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Pair,
    Info,
    Bots,
    Chat,
    Send,
    Stop,
    Answer,
    Unpair,
    Terminals,
    TerminalRead,
    TerminalInput,
    TerminalSize,
    TerminalCommand,
    TerminalChat,
    TerminalImage,
    ProjectGit,
    ProjectDiff,
    ProjectFiles,
    ProjectFile,
}

#[derive(Deserialize)]
struct Request {
    action: Action,
    token: String,
    #[serde(default)]
    body: Value,
}

/// Everything a request may reach on the desktop.
#[derive(Clone)]
pub(super) struct Services {
    pub(super) team: Arc<Team>,
    pub(super) desk: Arc<dyn Desk>,
    pub(super) chats: Arc<Chats>,
    pub(super) notify: Notify,
}

pub(super) async fn serve(running: Running, state: Arc<Mutex<Mobile>>, services: Services) {
    let slots = Arc::new(Semaphore::new(24));
    while let Some(incoming) = running.endpoint.accept().await {
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            incoming.refuse();
            continue;
        };
        let (state, services) = (state.clone(), services.clone());
        let id = running.id;
        tokio::spawn(async move {
            let _slot = slot;
            if let Ok(Ok(connection)) =
                tokio::time::timeout(Duration::from_secs(8), async { incoming.await }).await
            {
                serve_peer(connection, id, state, services).await;
            }
        });
    }
}

async fn serve_peer(
    connection: iroh::endpoint::Connection,
    id: Uuid,
    state: Arc<Mutex<Mobile>>,
    services: Services,
) {
    let peer = connection.remote_id();
    let streams = Arc::new(Semaphore::new(STREAMS_PER_PHONE));
    // Each request runs on its own, so a terminal waiting for output never holds up a chat or a keystroke.
    while let Ok(Ok((send, recv))) = tokio::time::timeout(IDLE, connection.accept_bi()).await {
        let Ok(stream) = streams.clone().acquire_owned().await else { break };
        let (state, services) = (state.clone(), services.clone());
        tokio::spawn(async move {
            let _stream = stream;
            answer(send, recv, id, peer, state, services).await;
        });
    }
    connection.close(0u32.into(), b"idle");
}

async fn answer(
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
    id: Uuid,
    peer: EndpointId,
    state: Arc<Mutex<Mobile>>,
    services: Services,
) {
    let result = match tokio::time::timeout(Duration::from_secs(45), recv.read_to_end(MAX_REQUEST)).await {
        Ok(Ok(bytes)) => tokio::task::spawn_blocking(move || handle(&bytes, id, peer, &state, &services))
            .await
            .unwrap_or_else(|_| Err(internal())),
        _ => Err(error(
            StatusCode::BAD_REQUEST,
            "La solicitud excede el tamaño o el tiempo permitido",
        )),
    };
    let (status, body) = match result {
        Ok(body) => (200, body),
        Err((status, message)) => (status.as_u16(), json!({ "error": message })),
    };
    let mut frame = json!({ "status": status, "body": body }).to_string();
    if frame.len() > MAX_RESPONSE {
        frame = json!({ "status": 413, "body": { "error": "La respuesta es demasiado grande" } }).to_string();
    }
    if tokio::time::timeout(Duration::from_secs(15), send.write_all(frame.as_bytes()))
        .await
        .is_ok_and(|result| result.is_ok())
    {
        let _ = send.finish();
    }
}

/// Authorizes under the lock, then lets slow work (bots, waiting terminal reads) run without it.
fn handle(bytes: &[u8], id: Uuid, peer: EndpointId, state: &Mutex<Mobile>, services: &Services) -> ApiResult {
    let request: Request = serde_json::from_slice(bytes).map_err(|_| error(StatusCode::BAD_REQUEST, "Solicitud inválida"))?;
    let mut mobile = state.lock();
    if !mobile.running.as_ref().is_some_and(|r| r.id == id) {
        return Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "La conexión móvil está desactivada",
        ));
    }
    match request.action {
        Action::Pair | Action::Unpair | Action::Send => {
            let changes_devices = !matches!(request.action, Action::Send);
            let result = dispatch(&mut mobile, &services.team, peer, request);
            drop(mobile);
            if changes_devices && result.is_ok() {
                (services.notify)();
            }
            result
        }
        _ => {
            authorize(&mobile, peer, &request.token)?;
            drop(mobile);
            serve_action(services, request.action, request.body)
        }
    }
}

fn authorize(mobile: &Mobile, peer: EndpointId, token: &str) -> Result<Uuid, (StatusCode, String)> {
    if !valid_token(token) {
        return Err(unauthorized());
    }
    authorized_device(mobile, peer, &hash(token.as_bytes())).ok_or_else(unauthorized)
}

fn valid_token(token: &str) -> bool {
    token.len() == 43 && URL_SAFE_NO_PAD.decode(token).is_ok_and(|bytes| bytes.len() == 32)
}

/// Actions that need an authorized phone but no state of the mobile connection itself.
fn serve_action(services: &Services, action: Action, body: Value) -> ApiResult {
    let team = &services.team;
    let desk = &*services.desk;
    match action {
        Action::Info => Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "features": ["bots", "terminal", "chat", "project"],
        })),
        Action::Bots => {
            let pending = team.requests();
            let bots: Vec<Value> = team.list().into_iter().map(|bot| {
                let waiting = pending.iter().filter(|req| req.agent_id == bot.profile.id).count();
                json!({ "id": bot.profile.id, "name": bot.profile.name, "role": bot.profile.title, "status": bot.status, "waiting": waiting })
            }).collect();
            Ok(json!({ "bots": bots }))
        }
        Action::Chat => chat(team, &decode(body)?),
        Action::Stop => {
            let Lane { agent, thread } = decode(body)?;
            team.stop(&agent, Some(&thread));
            Ok(json!({ "ok": true }))
        }
        Action::Answer => answer_request(team, decode(body)?),
        Action::Terminals => terminal::list(desk),
        Action::TerminalRead => terminal::read(desk, decode(body)?),
        Action::TerminalInput => terminal::input(desk, decode(body)?),
        Action::TerminalSize => terminal::size(desk, body),
        Action::TerminalCommand => terminal::command(desk, decode(body)?),
        Action::TerminalChat => services.chats.read(desk, decode(body)?),
        Action::TerminalImage => project::image(desk, decode(body)?),
        Action::ProjectGit => project::git(desk, decode(body)?),
        Action::ProjectDiff => project::diff(desk, decode(body)?),
        Action::ProjectFiles => project::files(desk, decode(body)?),
        Action::ProjectFile => project::file(desk, decode(body)?),
        Action::Pair | Action::Unpair | Action::Send => unreachable!("handled with the connection state"),
    }
}

fn error(status: StatusCode, message: impl Into<String>) -> (StatusCode, String) {
    (status, message.into())
}

fn unauthorized() -> (StatusCode, String) {
    error(
        StatusCode::UNAUTHORIZED,
        "El código o el emparejamiento ya no es válido",
    )
}

fn internal() -> (StatusCode, String) {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Maquina no pudo guardar el cambio",
    )
}

fn matches_hash(first: &[u8; 32], second: &[u8; 32]) -> bool {
    first
        .iter()
        .zip(second)
        .fold(0, |acc, (a, b)| acc | (a ^ b))
        == 0
}

fn decode<T: DeserializeOwned>(body: Value) -> Result<T, (StatusCode, String)> {
    serde_json::from_value(body).map_err(|_| error(StatusCode::BAD_REQUEST, "Solicitud inválida"))
}

fn bounded_text(text: &str, bytes: usize) -> &str {
    &text[..text.floor_char_boundary(bytes.min(text.len()))]
}

#[derive(Deserialize)]
struct Pair {
    name: String,
}

fn pair(mobile: &mut Mobile, peer: EndpointId, code_hash: [u8; 32], pair: Pair) -> ApiResult {
    let invite = mobile
        .invite
        .as_ref()
        .filter(|invite| {
            invite.deadline > Instant::now() && matches_hash(&invite.code_hash, &code_hash)
        })
        .ok_or_else(unauthorized)?;
    if let Some((owner, token)) = &invite.redeemed {
        // Retrying a lost response can retrieve the token only from the same authenticated phone.
        if *owner == peer && authorized_device(mobile, peer, &hash(token.as_bytes())).is_some() {
            return Ok(json!({ "token": token }));
        }
        return Err(unauthorized());
    }
    let mut disk = mobile.disk.clone().ok_or_else(internal)?;
    if disk.devices.len() >= MAX_DEVICES {
        return Err(error(
            StatusCode::CONFLICT,
            "Elimina un dispositivo para emparejar otro",
        ));
    }
    let name: String = pair
        .name
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect();
    let token = secret().map_err(|_| internal())?;
    disk.devices.push(Device {
        id: Uuid::new_v4(),
        name: if name.is_empty() {
            "iPhone".into()
        } else {
            name
        },
        paired_at: now_ms(),
        token_hash: hash(token.as_bytes()),
        peer,
    });
    mobile.save(disk).map_err(|_| internal())?;
    if let Some(invite) = mobile.invite.as_mut() {
        invite.redeemed = Some((peer, token.clone()));
    }
    Ok(json!({ "token": token }))
}

fn authorized_device(mobile: &Mobile, peer: EndpointId, hash: &[u8; 32]) -> Option<Uuid> {
    mobile
        .disk
        .as_ref()?
        .devices
        .iter()
        .find(|device| device.peer == peer && matches_hash(&device.token_hash, hash))
        .map(|device| device.id)
}

#[derive(Deserialize)]
struct Lane {
    agent: String,
    thread: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendMessage {
    #[serde(flatten)]
    lane: Lane,
    request_id: Uuid,
    text: String,
}

#[derive(Deserialize)]
struct Answer {
    id: String,
    allow: Option<bool>,
    text: Option<String>,
}

fn desktop_approval(request: &RequestView) -> bool {
    matches!(
        request.tool.as_deref(),
        Some("maquina_payment" | "maquina_vault")
    )
}

fn chat(team: &Team, lane: &Lane) -> ApiResult {
    let agent = team
        .list()
        .into_iter()
        .find(|agent| agent.profile.id == lane.agent)
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "Ese bot ya no existe"))?;
    let threads = team.threads(Some(&lane.agent));
    if !lane.thread.is_empty() && !threads.iter().any(|view| view.thread.id == lane.thread) {
        return Err(error(
            StatusCode::NOT_FOUND,
            "Esa conversación ya no existe",
        ));
    }
    let tabs: Vec<Value> = threads.iter().filter(|view| !view.thread.archived || view.thread.id == lane.thread || view.status == "waiting").map(|view| {
        json!({ "id": view.thread.id, "title": view.thread.title, "status": view.status })
    }).collect();
    let queued = team.queue(&lane.agent);
    let history = team.messages(&lane.agent, &lane.thread, Some(50));
    let queued = queued
        .into_iter()
        .filter(|message| {
            message.thread == lane.thread && !history.iter().any(|entry| entry.id == message.id)
        })
        .collect::<Vec<_>>();
    let messages: Vec<Value> = history.into_iter().map(|m| (m, false)).chain(queued.into_iter().map(|m| (m, true))).map(|(message, queued)| {
        json!({ "id": message.id, "from": message.from, "kind": message.kind, "text": bounded_text(&message.text, 48_000), "at": message.at, "queued": queued })
    }).collect();
    let requests: Vec<Value> = team.requests().into_iter().filter(|r| r.agent_id == lane.agent && r.thread == lane.thread).map(|request| {
        let desktop_only = desktop_approval(&request);
        let input = (!desktop_only).then_some(request.input.as_ref()).flatten()
            .and_then(|input| serde_json::to_string_pretty(input).ok());
        json!({
            "id": request.id, "kind": request.kind, "question": request.question, "options": request.options,
            "details": input, "desktopOnly": desktop_only,
        })
    }).collect();
    let running = agent.running.contains(&lane.thread);
    Ok(json!({ "threads": tabs, "messages": messages, "requests": requests, "running": running }))
}

fn dispatch(
    mobile: &mut Mobile,
    team: &Arc<Team>,
    peer: EndpointId,
    request: Request,
) -> ApiResult {
    let Request {
        action,
        token,
        body,
    } = request;
    if !valid_token(&token) {
        return Err(unauthorized());
    }
    let token_hash = hash(token.as_bytes());
    if matches!(action, Action::Pair) {
        return pair(mobile, peer, token_hash, decode(body)?);
    }
    let device = authorized_device(mobile, peer, &token_hash).ok_or_else(unauthorized)?;
    match action {
        Action::Send => {
            let SendMessage {
                lane,
                request_id,
                text,
            } = decode(body)?;
            let text = text.trim();
            if text.is_empty() || text.len() > 16_000 {
                return Err(error(
                    StatusCode::BAD_REQUEST,
                    "Escribe un mensaje de hasta 16 KB",
                ));
            }
            let key = (device, request_id);
            if !mobile.sent.contains(&key) {
                team.send_user_full(&lane.agent, text, Some(&lane.thread), None, vec![])
                    .map_err(|e| error(StatusCode::CONFLICT, e))?;
                mobile.sent.push_back(key);
                if mobile.sent.len() > 256 {
                    mobile.sent.pop_front();
                }
            }
            Ok(json!({ "ok": true }))
        }
        Action::Unpair => {
            let mut disk = mobile.disk.clone().ok_or_else(internal)?;
            disk.devices.retain(|entry| entry.id != device);
            mobile.save(disk).map_err(|_| internal())?;
            Ok(json!({ "ok": true }))
        }
        _ => unreachable!("only pairing, unpairing and sending use the connection state"),
    }
}

fn answer_request(team: &Team, Answer { id, allow, text }: Answer) -> ApiResult {
    let request = team
        .requests()
        .into_iter()
        .find(|request| request.id == id)
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "Esa petición ya no está abierta"))?;
    if desktop_approval(&request) {
        return Err(error(
            StatusCode::FORBIDDEN,
            "Abre Maquina en el ordenador para responder",
        ));
    }
    let answer = match (request.kind, allow, text) {
        ("approve", Some(allow), None) => json!({ "allow": allow }),
        ("ask", None, Some(text)) if text.len() <= 16_000 => json!({ "text": text }),
        _ => return Err(error(StatusCode::BAD_REQUEST, "Respuesta inválida")),
    };
    team.answer(&id, answer)
        .map_err(|e| error(StatusCode::CONFLICT, e))?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::team::runner::{Runner, TurnEvent, TurnOutput, TurnSpec};
    use crate::team::store::{Paths, Profile};

    const RELAY: &str = "https://use1-1.relay.n0.iroh.link./";

    fn test_invite(mobile: &mut Mobile) -> String {
        mobile
            .make_invite(SecretKey::generate().public(), RELAY)
            .unwrap()
            .link
            .split("&code=")
            .last()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn pairing_is_bound_to_the_phone_and_revocable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mobile.json");
        let mut mobile = Mobile::default();
        mobile.load(path.clone()).unwrap();
        let secret_key = mobile.disk.as_ref().unwrap().key().unwrap();
        let code_hash = hash(test_invite(&mut mobile).as_bytes());
        let phone = SecretKey::generate().public();
        let other = SecretKey::generate().public();
        let pair_body = || Pair {
            name: "Mi iPhone".into(),
        };
        assert_eq!(
            pair(&mut mobile, phone, hash(b"invalid"), pair_body())
                .unwrap_err()
                .0,
            StatusCode::UNAUTHORIZED
        );
        let paired = pair(&mut mobile, phone, code_hash, pair_body()).unwrap();
        assert_eq!(
            pair(&mut mobile, phone, code_hash, pair_body()).unwrap(),
            paired
        );
        assert_eq!(
            pair(&mut mobile, other, code_hash, pair_body())
                .unwrap_err()
                .0,
            StatusCode::UNAUTHORIZED
        );
        let token = paired["token"].as_str().unwrap();
        assert!(!std::fs::read_to_string(&path).unwrap().contains(token));
        let token_hash = hash(token.as_bytes());
        let mut reloaded = Mobile::default();
        reloaded.load(path).unwrap();
        assert_eq!(
            reloaded.disk.as_ref().unwrap().key().unwrap().public(),
            secret_key.public()
        );
        assert!(authorized_device(&reloaded, phone, &token_hash).is_some());
        assert!(authorized_device(&reloaded, other, &token_hash).is_none());
        let mut disk = reloaded.disk.clone().unwrap();
        disk.devices.clear();
        reloaded.save(disk).unwrap();
        assert!(authorized_device(&reloaded, phone, &token_hash).is_none());
    }

    #[test]
    fn invites_expire_and_can_be_rotated() {
        let dir = tempfile::tempdir().unwrap();
        let mut mobile = Mobile::default();
        mobile.load(dir.path().join("mobile.json")).unwrap();
        let first = test_invite(&mut mobile);
        let second = test_invite(&mut mobile);
        let phone = SecretKey::generate().public();
        let pair_body = || Pair {
            name: "iPhone".into(),
        };
        assert!(pair(&mut mobile, phone, hash(first.as_bytes()), pair_body()).is_err());
        mobile.invite.as_mut().unwrap().deadline = Instant::now();
        assert!(pair(&mut mobile, phone, hash(second.as_bytes()), pair_body()).is_err());
    }

    #[test]
    fn previously_paired_lan_devices_require_a_fresh_opt_in() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mobile.json");
        std::fs::write(
            &path,
            br#"{"address":"192.168.1.3","certificate":"old","devices":[{"name":"iPhone"}]}"#,
        )
        .unwrap();
        let mut mobile = Mobile::default();
        mobile.load(path).unwrap();
        assert!(!mobile.status().enabled);
        assert!(!mobile.status().online);
        assert!(mobile.status().devices.is_empty());
        assert!(mobile.disk.unwrap().key().is_ok());
    }

    struct TestRunner;

    impl Runner for TestRunner {
        fn run(&self, spec: &TurnSpec, _: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String> {
            let allowed =
                spec.approver.as_ref().unwrap()("Read", &json!({ "file_path": "example.txt" }));
            Ok(TurnOutput {
                text: format!("Permiso aceptado: {allowed}"),
                session_id: None,
                context: 0,
                window: 0,
            })
        }
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    async fn fixture(dir: &std::path::Path) -> (Running, Arc<Mutex<Mobile>>, MobileInvitation) {
        let team = Team::new(
            Paths::new(dir.join("team")),
            Arc::new(TestRunner),
            Arc::new(|_, _| {}),
            Arc::new(|| Ok(47600)),
        );
        team.save(Profile {
            name: "Bot de prueba remota".into(),
            title: "Desarrollador".into(),
            cli: "opencode".into(),
            ..Default::default()
        })
        .unwrap();
        let mut mobile = Mobile::default();
        mobile.load(dir.join("mobile.json")).unwrap();
        let endpoint = bind(mobile.disk.as_ref().unwrap().key().unwrap())
            .await
            .unwrap();
        assert!(endpoint.bound_sockets().is_empty());
        let relay = relay_url(&endpoint)
            .await
            .expect("desktop never connected to a public relay");
        let invite = mobile.make_invite(endpoint.id(), &relay).unwrap();
        let running = Running {
            id: Uuid::new_v4(),
            endpoint,
        };
        mobile.running = Some(running.clone());
        let state = Arc::new(Mutex::new(mobile));
        let services = Services {
            team,
            desk: Arc::new(terminal::tests::FakeDesk::new()),
            chats: Arc::new(Chats::default()),
            notify: Arc::new(|| {}),
        };
        tokio::spawn(serve(running.clone(), state.clone(), services));
        (running, state, invite)
    }

    async fn request(
        connection: &iroh::endpoint::Connection,
        action: &str,
        token: &str,
        body: Value,
    ) -> ApiResult {
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        let wire = json!({ "action": action, "token": token, "body": body }).to_string();
        send.write_all(wire.as_bytes()).await.unwrap();
        send.finish().unwrap();
        let data = tokio::time::timeout(Duration::from_secs(25), recv.read_to_end(MAX_RESPONSE))
            .await
            .unwrap()
            .unwrap();
        let reply: Value = serde_json::from_slice(&data).unwrap();
        let status = StatusCode::from_u16(reply["status"].as_u64().unwrap() as u16).unwrap();
        if status.is_success() {
            Ok(reply["body"].clone())
        } else {
            Err(error(status, reply["body"]["error"].as_str().unwrap()))
        }
    }

    async fn wait_for_chat(
        connection: &iroh::endpoint::Connection,
        token: &str,
        agent: &str,
        ready: impl Fn(&Value) -> bool,
    ) -> Value {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let chat = request(
                connection,
                "chat",
                token,
                json!({ "agent": agent, "thread": "" }),
            )
            .await
            .unwrap();
            if ready(&chat) {
                return chat;
            }
            assert!(
                Instant::now() < deadline,
                "chat did not reach the expected state"
            );
            tokio::time::sleep(Duration::from_millis(180)).await;
        }
    }

    #[test]
    #[ignore = "uses the public Iroh relay network"]
    fn public_relay_pairs_chats_and_revokes_without_direct_network() {
        runtime().block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let (running, _, invite) = fixture(dir.path()).await;
            let code = invite.link.split("&code=").last().unwrap();
            let client = Endpoint::builder(presets::N0).clear_ip_transports().bind().await.unwrap();
            assert!(client.bound_sockets().is_empty());
            let addr = iroh::EndpointAddr::new(running.endpoint.id()).with_relay_url(relay_url(&running.endpoint).await.unwrap().parse().unwrap());
            let conn = tokio::time::timeout(Duration::from_secs(30), client.connect(addr, ALPN)).await.unwrap().unwrap();
            assert_eq!(request(&conn, "bots", code, Value::Null).await.unwrap_err().0, StatusCode::UNAUTHORIZED);
            let paired = request(&conn, "pair", code, json!({ "name": "iPhone de pruebas" })).await.unwrap();
            let token = paired["token"].as_str().unwrap();
            let bots = request(&conn, "bots", token, Value::Null).await.unwrap();
            let agent = bots["bots"][0]["id"].as_str().unwrap();
            assert_eq!(bots["bots"][0]["name"], "Bot de prueba remota");
            let message = json!({ "agent": agent, "thread": "", "text": "Hola desde internet", "requestId": Uuid::new_v4() });
            for _ in 0..2 { request(&conn, "send", token, message.clone()).await.unwrap(); }
            let waiting = wait_for_chat(&conn, token, agent, |c| c["requests"][0]["kind"] == "approve").await;
            request(&conn, "answer", token, json!({ "id": waiting["requests"][0]["id"], "allow": true })).await.unwrap();
            let finished = wait_for_chat(&conn, token, agent, |c| c["messages"].as_array().unwrap().iter()
                .any(|entry| entry["text"] == "Permiso aceptado: true")).await;
            assert_eq!(finished["messages"].as_array().unwrap().iter().filter(|entry| entry["text"] == "Hola desde internet").count(), 1);
            let info = request(&conn, "info", token, Value::Null).await.unwrap();
            assert!(info["features"].as_array().unwrap().contains(&json!("terminal")));
            let terminals = request(&conn, "terminals", token, Value::Null).await.unwrap();
            assert_eq!(terminals["tabs"][0]["panes"][0]["shell"], "running");
            // A live read waits on the desktop while other requests on the same connection keep flowing.
            let watcher = {
                let (conn, token) = (conn.clone(), token.to_owned());
                tokio::spawn(async move {
                    request(&conn, "terminal_read", &token, json!({ "id": "shell-1", "since": 0, "wait": true })).await
                })
            };
            tokio::time::sleep(Duration::from_millis(300)).await;
            request(&conn, "terminal_input", token, json!({ "id": "shell-1", "data": "ls\r" })).await.unwrap();
            assert!(!watcher.is_finished());
            watcher.abort();
            request(&conn, "unpair", token, Value::Null).await.unwrap();
            assert_eq!(request(&conn, "bots", token, Value::Null).await.unwrap_err().0, StatusCode::UNAUTHORIZED);
            client.close().await;
            running.endpoint.close().await;
        });
    }

    #[test]
    #[ignore = "temporary synthetic fixture for an iPhone simulator on another network"]
    fn serve_cross_network_fixture() {
        let ticket_file = PathBuf::from(
            std::env::var_os("MAQUINA_RELAY_TEST_TICKET_FILE")
                .expect("set a path for the temporary fixture ticket"),
        );
        runtime().block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let (running, state, invite) = fixture(dir.path()).await;
            let deadline = Instant::now() + Duration::from_secs(18 * 60);
            state.lock().invite.as_mut().unwrap().deadline = deadline;
            std::fs::write(ticket_file, invite.link).unwrap();
            loop {
                let finished = {
                    let mobile = state.lock();
                    mobile
                        .invite
                        .as_ref()
                        .is_some_and(|invite| invite.redeemed.is_some())
                        && mobile.disk.as_ref().unwrap().devices.is_empty()
                };
                if finished {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "the simulator did not finish its relay probe"
                );
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            // Allow the final response and the client's revocation check to cross the relay.
            tokio::time::sleep(Duration::from_secs(5)).await;
            running.endpoint.close().await;
        });
    }
}
