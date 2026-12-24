//! Shared canvas and phone control.
//!
//! A small web server (off until the user turns it on) serves a page that mirrors the terminals of the workspace with
//! a real terminal emulator. Two secret links exist: the *view* link only watches; the *control* link can also type
//! into terminals, which is what lets a phone approve what an agent is waiting for. Traffic is plain HTTP on the local
//! network, so the links are the only protection: treat them like a password and prefer a private network or VPN.

use crate::pty::{PtyManager, SinceChunk};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::io::Write;
use std::net::{IpAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

const PREFERRED_PORT: u16 = 47616;
const VIEWER_HTML: &str = include_str!("remote_viewer.html");
const XTERM_JS: &str = include_str!("remote_assets/xterm.js");
const XTERM_CSS: &str = include_str!("remote_assets/xterm.css");
const IMAGE_ADDON_JS: &str = include_str!("remote_assets/addon-image.js");

struct Running {
    port: u16,
    stop: Arc<AtomicBool>,
}

#[derive(Clone)]
pub struct Tokens {
    pub view: String,
    pub control: String,
}

#[derive(Default)]
pub struct RemoteState {
    running: Mutex<Option<Running>>,
    tokens: Arc<Mutex<Option<Tokens>>>,
    /// What the UI last published: workspace name and window layout.
    snapshot: Arc<Mutex<Value>>,
}

#[derive(Serialize, Clone)]
pub struct RemoteInfo {
    pub enabled: bool,
    pub port: u16,
    /// this machine's addresses on the local network
    pub addresses: Vec<String>,
    pub view_token: String,
    pub control_token: String,
}

/// What the endpoints need from the app; a trait so the routing can be tested without one.
pub trait RemoteHost: Send + Sync {
    fn sessions(&self) -> Vec<(String, String, String, bool)>;
    fn since(&self, id: &str, offset: u64) -> Option<SinceChunk>;
    fn write(&self, id: &str, data: &str) -> Result<(), String>;
}

struct AppHost(AppHandle);

impl RemoteHost for AppHost {
    fn sessions(&self) -> Vec<(String, String, String, bool)> {
        self.0.try_state::<PtyManager>().map(|m| crate::pty::list_sessions(&m)).unwrap_or_default()
    }
    fn since(&self, id: &str, offset: u64) -> Option<SinceChunk> {
        let manager = self.0.try_state::<PtyManager>()?;
        crate::pty::read_since(&manager, id, offset)
    }
    fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let m = self.0.try_state::<PtyManager>().ok_or("PTY no disponible")?;
        crate::pty::write_session(&m, id, data)
    }
}

pub struct Response {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

fn json_response(status: u16, v: Value) -> Response {
    Response { status, content_type: "application/json", body: v.to_string().into_bytes() }
}

fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then(|| percent_decode(v))
    })
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            b'+' => out.push(b' '),
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn same(a: &str, b: &str) -> bool {
    // length is not secret (fixed), contents are compared without early exit
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(PartialEq, Clone, Copy, Debug)]
enum Role {
    View,
    Control,
}

fn role_of(tokens: &Tokens, presented: &str) -> Option<Role> {
    if presented.is_empty() {
        return None;
    }
    if same(presented, &tokens.control) {
        Some(Role::Control)
    } else if same(presented, &tokens.view) {
        Some(Role::View)
    } else {
        None
    }
}

/// Pure routing: everything the server answers, given the request.
pub fn route(host: &dyn RemoteHost, tokens: &Tokens, snapshot: &Value, method: &str, target: &str, body: &[u8]) -> Response {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    match (method, path) {
        ("GET", "/") => return Response { status: 200, content_type: "text/html; charset=utf-8", body: VIEWER_HTML.as_bytes().to_vec() },
        ("GET", "/xterm.js") => return Response { status: 200, content_type: "text/javascript; charset=utf-8", body: XTERM_JS.as_bytes().to_vec() },
        ("GET", "/xterm.css") => return Response { status: 200, content_type: "text/css; charset=utf-8", body: XTERM_CSS.as_bytes().to_vec() },
        ("GET", "/addon-image.js") => return Response { status: 200, content_type: "text/javascript; charset=utf-8", body: IMAGE_ADDON_JS.as_bytes().to_vec() },
        _ => {}
    }
    if !path.starts_with("/api/") {
        return json_response(404, json!({ "error": "no encontrado" }));
    }
    let Some(role) = role_of(tokens, &query_param(query, "t").unwrap_or_default()) else {
        return json_response(401, json!({ "error": "token inválido" }));
    };

    match (method, path) {
        ("GET", "/api/state") => {
            let nodes = snapshot.get("nodes").cloned().unwrap_or_else(|| json!([]));
            let title_of = |id: &str| -> String {
                nodes
                    .as_array()
                    .and_then(|a| a.iter().find(|n| n["id"] == id))
                    .and_then(|n| n["title"].as_str())
                    .unwrap_or(id)
                    .to_string()
            };
            let terminals: Vec<Value> = host
                .sessions()
                .into_iter()
                // the UI says which terminals belong to the workspace on screen; others stay private
                .filter(|(id, ..)| nodes.as_array().map(|a| a.iter().any(|n| n["id"] == id.as_str())).unwrap_or(true))
                .map(|(id, shell, cwd, running)| json!({ "id": id, "title": title_of(&id), "shell": shell, "cwd": cwd, "running": running }))
                .collect();
            json_response(
                200,
                json!({
                    "role": if role == Role::Control { "control" } else { "view" },
                    "workspace": snapshot.get("workspace").cloned().unwrap_or(Value::Null),
                    "nodes": nodes,
                    "terminals": terminals,
                }),
            )
        }
        ("GET", "/api/terminal") => {
            let id = query_param(query, "id").unwrap_or_default();
            let since = query_param(query, "since").and_then(|s| s.parse().ok()).unwrap_or(0);
            let visible = snapshot
                .get("nodes")
                .and_then(Value::as_array)
                .map(|a| a.iter().any(|n| n["id"] == id.as_str()))
                .unwrap_or(true);
            match host.since(&id, since).filter(|_| visible) {
                Some(chunk) => json_response(200, serde_json::to_value(chunk).unwrap_or(Value::Null)),
                None => json_response(404, json!({ "error": "terminal no encontrada" })),
            }
        }
        ("POST", "/api/input") => {
            if role != Role::Control {
                return json_response(403, json!({ "error": "este enlace es de solo lectura" }));
            }
            let Ok(v) = serde_json::from_slice::<Value>(body) else {
                return json_response(400, json!({ "error": "JSON inválido" }));
            };
            let (Some(id), Some(data)) = (v["id"].as_str(), v["data"].as_str()) else {
                return json_response(400, json!({ "error": "faltan id o data" }));
            };
            let visible = snapshot
                .get("nodes")
                .and_then(Value::as_array)
                .map(|a| a.iter().any(|n| n["id"] == id))
                .unwrap_or(true);
            if !visible || data.len() > 4096 {
                return json_response(404, json!({ "error": "terminal no encontrada" }));
            }
            match host.write(id, data) {
                Ok(()) => json_response(200, json!({ "ok": true })),
                Err(e) => json_response(404, json!({ "error": e })),
            }
        }
        _ => json_response(404, json!({ "error": "no encontrado" })),
    }
}

fn write_response(stream: &mut TcpStream, r: &Response) {
    let status = match r.status {
        200 => "200 OK",
        400 => "400 Bad Request",
        401 => "401 Unauthorized",
        403 => "403 Forbidden",
        404 => "404 Not Found",
        _ => "500 Internal Server Error",
    };
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        r.content_type,
        r.body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&r.body);
}

fn handle_connection(mut stream: TcpStream, host: &dyn RemoteHost, tokens: &Arc<Mutex<Option<Tokens>>>, snapshot: &Arc<Mutex<Value>>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let Some((head, body)) = crate::mcp::read_request(&mut stream) else { return };
    let Some(line) = head.first() else { return };
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 2 {
        return write_response(&mut stream, &json_response(400, json!({})));
    }
    let Some(tokens) = tokens.lock().clone() else {
        return write_response(&mut stream, &json_response(401, json!({})));
    };
    let snap = snapshot.lock().clone();
    let response = route(host, &tokens, &snap, parts[0], parts[1], &body);
    // a wrong guess costs the guesser time, not the owner
    if response.status == 401 {
        std::thread::sleep(Duration::from_millis(400));
    }
    write_response(&mut stream, &response);
}

fn new_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn load_or_create_tokens(app: &AppHandle) -> Tokens {
    let path = app.path().app_data_dir().ok().map(|d| d.join("remote-tokens.json"));
    if let Some(p) = &path {
        if let Ok(raw) = std::fs::read_to_string(p) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let (Some(view), Some(control)) = (v["view"].as_str(), v["control"].as_str()) {
                    if view.len() >= 32 && control.len() >= 32 && view != control {
                        return Tokens { view: view.into(), control: control.into() };
                    }
                }
            }
        }
    }
    let t = Tokens { view: new_token(), control: new_token() };
    save_tokens(app, &t);
    t
}

fn save_tokens(app: &AppHandle, t: &Tokens) {
    if let Some(dir) = app.path().app_data_dir().ok() {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join("remote-tokens.json"), json!({ "view": t.view, "control": t.control }).to_string());
    }
}

/// Addresses of this machine that other devices on the network can use.
fn lan_addresses() -> Vec<String> {
    // "Connecting" a UDP socket sends nothing; it only makes the OS pick the interface it would use
    let primary = UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("192.0.2.1:9").map(|_| s))
        .and_then(|s| s.local_addr())
        .ok()
        .map(|a| a.ip())
        .filter(|ip| matches!(ip, IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_unspecified()));
    primary.map(|ip| vec![ip.to_string()]).unwrap_or_default()
}

fn info(enabled: bool, port: u16, tokens: &Tokens) -> RemoteInfo {
    RemoteInfo {
        enabled,
        port: if enabled { port } else { 0 },
        addresses: if enabled { lan_addresses() } else { Vec::new() },
        view_token: tokens.view.clone(),
        control_token: tokens.control.clone(),
    }
}

fn ensure_tokens(app: &AppHandle, state: &RemoteState) -> Tokens {
    let mut slot = state.tokens.lock();
    slot.get_or_insert_with(|| load_or_create_tokens(app)).clone()
}

#[tauri::command]
pub async fn remote_set_enabled(app: AppHandle, state: State<'_, RemoteState>, enabled: bool) -> Result<RemoteInfo, String> {
    let tokens = ensure_tokens(&app, &state);
    let mut running = state.running.lock();
    if !enabled {
        if let Some(r) = running.take() {
            r.stop.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(("127.0.0.1", r.port)); // wake accept()
        }
        return Ok(info(false, 0, &tokens));
    }
    if let Some(r) = running.as_ref() {
        return Ok(info(true, r.port, &tokens));
    }
    let listener = TcpListener::bind(("0.0.0.0", PREFERRED_PORT))
        .or_else(|_| TcpListener::bind(("0.0.0.0", 0)))
        .map_err(|e| format!("No se pudo abrir el puerto: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let stop = Arc::new(AtomicBool::new(false));
    *running = Some(Running { port, stop: stop.clone() });

    let (tokens_ref, snapshot) = (state.tokens.clone(), state.snapshot.clone());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let Ok(stream) = stream else { continue };
            let (app, tokens_ref, snapshot) = (app.clone(), tokens_ref.clone(), snapshot.clone());
            std::thread::spawn(move || handle_connection(stream, &AppHost(app), &tokens_ref, &snapshot));
        }
    });
    Ok(info(true, port, &tokens))
}

#[tauri::command]
pub async fn remote_info(app: AppHandle, state: State<'_, RemoteState>) -> Result<RemoteInfo, String> {
    let tokens = ensure_tokens(&app, &state);
    let port = state.running.lock().as_ref().map(|r| r.port);
    Ok(info(port.is_some(), port.unwrap_or(0), &tokens))
}

/// Invalidates every link handed out so far (and thus every open viewer).
#[tauri::command]
pub async fn remote_regenerate_tokens(app: AppHandle, state: State<'_, RemoteState>) -> Result<RemoteInfo, String> {
    let fresh = Tokens { view: new_token(), control: new_token() };
    save_tokens(&app, &fresh);
    *state.tokens.lock() = Some(fresh.clone());
    let port = state.running.lock().as_ref().map(|r| r.port);
    Ok(info(port.is_some(), port.unwrap_or(0), &fresh))
}

/// The UI publishes the workspace on screen: its name and windows. Only terminals listed here are exposed.
#[tauri::command]
pub async fn remote_set_snapshot(state: State<'_, RemoteState>, snapshot: Value) -> Result<(), String> {
    *state.snapshot.lock() = snapshot;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake {
        written: Mutex<Vec<(String, String)>>,
    }

    impl RemoteHost for Fake {
        fn sessions(&self) -> Vec<(String, String, String, bool)> {
            vec![
                ("t1".into(), "powershell".into(), "D:\\app".into(), true),
                ("otro-espacio".into(), "cmd".into(), "C:\\".into(), true),
            ]
        }
        fn since(&self, id: &str, offset: u64) -> Option<SinceChunk> {
            (id == "t1" || id == "otro-espacio").then(|| SinceChunk { data: format!("hola desde {offset}"), end: offset + 5, reset: false, cols: 100, rows: 28 })
        }
        fn write(&self, id: &str, data: &str) -> Result<(), String> {
            self.written.lock().push((id.into(), data.into()));
            Ok(())
        }
    }

    fn tokens() -> Tokens {
        Tokens { view: "v".repeat(40), control: "c".repeat(40) }
    }

    fn snapshot() -> Value {
        json!({ "workspace": "Maquina Core", "nodes": [{ "id": "t1", "type": "terminal", "title": "Servidor", "x": 0, "y": 0, "w": 500, "h": 300 }] })
    }

    fn call(host: &Fake, method: &str, target: &str, body: &str) -> (u16, Value) {
        let r = route(host, &tokens(), &snapshot(), method, target, body.as_bytes());
        (r.status, serde_json::from_slice(&r.body).unwrap_or(Value::Null))
    }

    fn fake() -> Fake {
        Fake { written: Mutex::new(vec![]) }
    }

    #[test]
    fn the_page_is_public_but_the_data_is_not() {
        let h = fake();
        let r = route(&h, &tokens(), &snapshot(), "GET", "/", b"");
        assert_eq!(r.status, 200);
        assert!(String::from_utf8_lossy(&r.body).contains("Maquina"));
        assert_eq!(call(&h, "GET", "/api/state", "").0, 401);
        assert_eq!(call(&h, "GET", "/api/state?t=nope", "").0, 401);
        assert_eq!(call(&h, "GET", "/api/terminal?id=t1&since=0", "").0, 401);
        assert_eq!(call(&h, "POST", "/api/input", r#"{"id":"t1","data":"x"}"#).0, 401);
    }

    #[test]
    fn view_link_watches_and_control_link_types() {
        let h = fake();
        let view = format!("t={}", "v".repeat(40));
        let control = format!("t={}", "c".repeat(40));

        let (s, v) = call(&h, "GET", &format!("/api/state?{view}"), "");
        assert_eq!((s, v["role"].as_str()), (200, Some("view")));
        assert_eq!(v["workspace"], "Maquina Core");
        // only the terminal of the workspace on screen is exposed, with the title the user gave it
        assert_eq!(v["terminals"].as_array().unwrap().len(), 1);
        assert_eq!(v["terminals"][0]["title"], "Servidor");

        let (s, v) = call(&h, "GET", &format!("/api/terminal?id=t1&since=7&{view}"), "");
        assert_eq!((s, v["data"].as_str(), v["end"].as_u64()), (200, Some("hola desde 7"), Some(12)));
        assert_eq!(call(&h, "GET", &format!("/api/terminal?id=otro-espacio&since=0&{view}"), "").0, 404);

        // the read-only link cannot type
        assert_eq!(call(&h, "POST", &format!("/api/input?{view}"), r#"{"id":"t1","data":"rm -rf\r"}"#).0, 403);
        assert!(h.written.lock().is_empty());

        let (s, _) = call(&h, "POST", &format!("/api/input?{control}"), r#"{"id":"t1","data":"y\r"}"#);
        assert_eq!(s, 200);
        assert_eq!(h.written.lock().as_slice(), &[("t1".to_string(), "y\r".to_string())]);
        assert_eq!(call(&h, "POST", &format!("/api/input?{control}"), r#"{"id":"otro-espacio","data":"x"}"#).0, 404);
        assert_eq!(call(&h, "POST", &format!("/api/input?{control}"), "no es json").0, 400);
    }

    #[test]
    fn real_sockets_serve_the_page_and_the_api() {
        use std::io::Read;
        let tokens_ref = Arc::new(Mutex::new(Some(tokens())));
        let snap_ref = Arc::new(Mutex::new(snapshot()));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for _ in 0..4 {
                let (stream, _) = listener.accept().unwrap();
                handle_connection(stream, &fake(), &tokens_ref, &snap_ref);
            }
        });
        let get = |path: &str| {
            let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
            c.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).unwrap();
            let mut out = String::new();
            c.read_to_string(&mut out).unwrap();
            out
        };
        let page = get("/");
        assert!(page.starts_with("HTTP/1.1 200") && page.contains("text/html") && page.contains("xterm.js"));
        let js = get("/xterm.js");
        assert!(js.starts_with("HTTP/1.1 200") && js.len() > 100_000, "xterm bundle must be embedded");
        // The remote viewer must render Kitty Graphics (and Sixel/iTerm2) images like the app does.
        assert!(page.contains("addon-image.js") && page.contains("kittySupport"), "viewer must load the image addon with kitty enabled");
        let addon = get("/addon-image.js");
        assert!(addon.starts_with("HTTP/1.1 200") && addon.contains("text/javascript") && addon.contains("kittySupport"), "kitty-capable image addon must be embedded");
        let denied = get("/api/state");
        assert!(denied.starts_with("HTTP/1.1 401"), "{denied}");
        server.join().unwrap();
    }

    #[test]
    fn tokens_and_decoding() {
        assert_eq!(role_of(&tokens(), ""), None);
        assert_eq!(role_of(&tokens(), &"c".repeat(40)), Some(Role::Control));
        assert_eq!(role_of(&tokens(), &"c".repeat(39)), None);
        assert_eq!(percent_decode("a%20b+c%2"), "a b c%2");
        assert_eq!(query_param("id=t%201&since=5", "id").as_deref(), Some("t 1"));
    }
}
