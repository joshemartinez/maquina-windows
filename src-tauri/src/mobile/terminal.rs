//! Terminals on the phone. The desktop publishes its spaces, tabs and panes; the phone reads each shell's output by
//! offset (waiting briefly for news), types into it, and asks the desktop to open, close, rename or put away tabs.
//! The phone never changes a shell's size: the desktop keeps its own layout while someone looks at it from the phone.
use super::*;
use crate::pty::SinceChunk;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::collections::HashMap;

/// Output a phone gets when it first opens a terminal: enough to rebuild the screen and some history.
const TAIL: u64 = 160 * 1024;
/// A phone that fell this far behind starts over from the tail instead of downloading everything it missed.
const CATCH_UP: usize = 1024 * 1024;
/// How long a read waits for new output before answering empty.
const WAIT: Duration = Duration::from_secs(20);
const POLL: Duration = Duration::from_millis(35);
const MAX_INPUT: usize = 16 * 1024;

pub(crate) type ApiResult = Result<Value, (StatusCode, String)>;

pub(crate) fn error(status: StatusCode, message: impl Into<String>) -> (StatusCode, String) {
    (status, message.into())
}

pub(crate) fn bad_request() -> (StatusCode, String) {
    error(StatusCode::BAD_REQUEST, "Solicitud inválida")
}

pub(crate) fn gone() -> (StatusCode, String) {
    error(StatusCode::NOT_FOUND, "Esa terminal ya no existe")
}

/// What the phone needs from the desktop; a trait so the handlers can be tested without the app.
pub(crate) trait Desk: Send + Sync {
    /// Spaces, tabs, panes and launchable agents, as the desktop last published them.
    fn layout(&self) -> Value;
    /// Shell sessions that exist, with whether their process is still running.
    fn sessions(&self) -> Vec<(String, bool)>;
    fn since(&self, id: &str, offset: u64) -> Option<SinceChunk>;
    fn write(&self, id: &str, data: &str) -> Result<(), String>;
    /// The user's home folder, where coding agents keep their conversations.
    fn home(&self) -> Option<std::path::PathBuf>;
    /// Hands a tab action to the desktop, which owns the layout.
    fn command(&self, command: Value) -> Result<(), String>;
}

pub(crate) struct AppDesk {
    pub(crate) app: AppHandle,
    pub(crate) layout: Arc<Mutex<Value>>,
}

impl AppDesk {
    fn manager(&self) -> Result<tauri::State<'_, crate::pty::PtyManager>, String> {
        self.app.try_state::<crate::pty::PtyManager>().ok_or_else(|| "La terminal no está disponible".into())
    }
}

impl Desk for AppDesk {
    fn layout(&self) -> Value {
        self.layout.lock().clone()
    }
    fn sessions(&self) -> Vec<(String, bool)> {
        self.manager()
            .map(|m| crate::pty::list_sessions(&m).into_iter().map(|(id, _, _, running)| (id, running)).collect())
            .unwrap_or_default()
    }
    fn since(&self, id: &str, offset: u64) -> Option<SinceChunk> {
        crate::pty::read_since(&*self.manager().ok()?, id, offset)
    }
    fn write(&self, id: &str, data: &str) -> Result<(), String> {
        crate::pty::write_session(&*self.manager()?, id, data)
    }
    fn home(&self) -> Option<std::path::PathBuf> {
        crate::usage_ops::home_dir()
    }
    fn command(&self, command: Value) -> Result<(), String> {
        self.app.emit("mobile-terminal-command", command).map_err(|e| e.to_string())
    }
}

pub(crate) fn panes(layout: &Value) -> impl Iterator<Item = &Value> {
    layout["tabs"].as_array().into_iter().flatten().flat_map(|tab| tab["panes"].as_array().into_iter().flatten())
}

/// Only the shells the desktop shows in its terminal view are reachable from the phone.
pub(crate) fn is_terminal(layout: &Value, id: &str) -> bool {
    !id.is_empty() && panes(layout).any(|pane| pane["id"] == id && pane["kind"] == "terminal")
}

fn has_tab(layout: &Value, id: &str) -> bool {
    layout["tabs"].as_array().is_some_and(|tabs| tabs.iter().any(|tab| tab["id"] == id))
}

fn has(list: &Value, id: &str) -> bool {
    list.as_array().is_some_and(|items| items.iter().any(|item| item["id"] == id))
}

/// A terminal pane of the published layout.
pub(crate) fn pane<'a>(layout: &'a Value, id: &str) -> Option<&'a Value> {
    panes(layout).find(|pane| pane["id"] == id && pane["kind"] == "terminal")
}

/// The published layout with each terminal pane's shell state: running, exited, or not started yet.
pub(crate) fn list(desk: &dyn Desk) -> ApiResult {
    let mut layout = desk.layout();
    let sessions: HashMap<String, bool> = desk.sessions().into_iter().collect();
    if let Some(tabs) = layout["tabs"].as_array_mut() {
        for tab in tabs {
            if let Some(panes) = tab["panes"].as_array_mut() {
                for pane in panes {
                    if pane["kind"] != "terminal" {
                        continue;
                    }
                    let id = pane["id"].as_str().unwrap_or_default();
                    let state = match sessions.get(id) {
                        Some(true) => "running",
                        Some(false) => "exited",
                        None => "starting",
                    };
                    pane["shell"] = json!(state);
                }
            }
        }
    }
    for key in ["spaces", "tabs", "agents"] {
        if !layout[key].is_array() {
            layout[key] = json!([]);
        }
    }
    Ok(layout)
}

#[derive(Deserialize)]
pub(crate) struct Read {
    id: String,
    /// Where the phone's copy ends; absent the first time, to get the recent tail.
    since: Option<u64>,
    #[serde(default)]
    wait: bool,
}

fn chunk(desk: &dyn Desk, id: &str, since: Option<u64>) -> Option<SinceChunk> {
    let tail = |desk: &dyn Desk| {
        let end = desk.since(id, u64::MAX)?.end;
        let mut chunk = desk.since(id, end.saturating_sub(TAIL))?;
        chunk.reset = true;
        Some(chunk)
    };
    let Some(offset) = since else { return tail(desk) };
    let chunk = desk.since(id, offset)?;
    if chunk.data.len() > CATCH_UP {
        return tail(desk);
    }
    Some(chunk)
}

/// Output after the phone's offset. With `wait`, an up-to-date phone is answered when something new arrives (or empty
/// after a while), so one request at a time is enough to follow a terminal live.
pub(crate) fn read(desk: &dyn Desk, request: Read) -> ApiResult {
    if !is_terminal(&desk.layout(), &request.id) {
        return Err(gone());
    }
    let deadline = Instant::now() + WAIT;
    loop {
        let chunk = chunk(desk, &request.id, request.since).ok_or_else(gone)?;
        if !chunk.data.is_empty() || chunk.reset || !request.wait || Instant::now() >= deadline {
            let running = desk.sessions().into_iter().find(|(id, _)| *id == request.id).is_some_and(|(_, running)| running);
            return Ok(json!({
                "data": chunk.data, "end": chunk.end, "reset": chunk.reset,
                "cols": chunk.cols, "rows": chunk.rows, "running": running,
            }));
        }
        std::thread::sleep(POLL);
        if !is_terminal(&desk.layout(), &request.id) {
            return Err(gone());
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct Input {
    id: String,
    data: String,
}

pub(crate) fn input(desk: &dyn Desk, request: Input) -> ApiResult {
    if request.data.is_empty() || request.data.len() > MAX_INPUT {
        return Err(bad_request());
    }
    if !is_terminal(&desk.layout(), &request.id) {
        return Err(gone());
    }
    desk.write(&request.id, &request.data).map_err(|e| error(StatusCode::CONFLICT, e))?;
    Ok(json!({ "ok": true }))
}

/// Phones before 1.2 sized the shell to their screen; the desktop now keeps its own size and only acknowledges.
pub(crate) fn size(desk: &dyn Desk, request: Value) -> ApiResult {
    let id = request["id"].as_str().unwrap_or_default();
    if !is_terminal(&desk.layout(), id) {
        return Err(gone());
    }
    Ok(json!({ "ok": true }))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub(crate) enum Command {
    New {
        space: Option<String>,
        agent: Option<String>,
        #[serde(default)]
        worktree: bool,
    },
    Close { tab: String },
    ClosePane { pane: String },
    Rename { tab: String, name: String },
    Park { tab: String },
    Unpark { tab: String },
}

pub(crate) fn command(desk: &dyn Desk, request: Command) -> ApiResult {
    let layout = desk.layout();
    let missing = || error(StatusCode::NOT_FOUND, "Esa pestaña ya no existe");
    let (message, reply) = match request {
        Command::New { space, agent, worktree } => {
            let space = match space {
                Some(space) if has(&layout["spaces"], &space) => space,
                Some(_) => return Err(error(StatusCode::NOT_FOUND, "Ese espacio ya no existe")),
                None => layout["spaces"]
                    .as_array()
                    .and_then(|spaces| spaces.iter().find(|s| s["active"] == true).or_else(|| spaces.first()))
                    .and_then(|space| space["id"].as_str())
                    .map(str::to_owned)
                    .ok_or_else(|| error(StatusCode::CONFLICT, "Crea un espacio de terminal en Maquina primero"))?,
            };
            if let Some(agent) = &agent {
                if !has(&layout["agents"], agent) {
                    return Err(error(StatusCode::NOT_FOUND, "Ese agente no está instalado en la PC"));
                }
            }
            let pane = format!("terminal-view-{}", Uuid::new_v4());
            (json!({ "op": "new", "space": space, "agent": agent, "worktree": worktree, "pane": pane }), json!({ "pane": pane }))
        }
        Command::Close { tab } if has_tab(&layout, &tab) => (json!({ "op": "close", "tab": tab }), json!({ "ok": true })),
        Command::ClosePane { pane } if panes(&layout).any(|p| p["id"] == pane.as_str()) => {
            (json!({ "op": "closePane", "pane": pane }), json!({ "ok": true }))
        }
        Command::Rename { tab, name } if has_tab(&layout, &tab) => {
            let name: String = name.trim().chars().filter(|c| !c.is_control()).take(60).collect();
            if name.is_empty() {
                return Err(bad_request());
            }
            (json!({ "op": "rename", "tab": tab, "name": name }), json!({ "ok": true }))
        }
        Command::Park { tab } if has_tab(&layout, &tab) => (json!({ "op": "park", "tab": tab }), json!({ "ok": true })),
        Command::Unpark { tab } if has_tab(&layout, &tab) => (json!({ "op": "unpark", "tab": tab }), json!({ "ok": true })),
        _ => return Err(missing()),
    };
    desk.command(message).map_err(|e| error(StatusCode::CONFLICT, e))?;
    Ok(reply)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A desktop with one space, one tab and one shell whose output and size live in memory.
    #[derive(Default)]
    pub(crate) struct FakeDesk {
        pub(crate) output: Mutex<String>,
        pub(crate) typed: Mutex<String>,
        pub(crate) size: Mutex<(u16, u16)>,
        pub(crate) commands: Mutex<Vec<Value>>,
        pub(crate) home: Mutex<Option<std::path::PathBuf>>,
        /// Extra fields for shell-1 (cwd, agent) and the turns the desktop recorded.
        pub(crate) shell: Mutex<Value>,
        pub(crate) turns: Mutex<Value>,
    }

    impl FakeDesk {
        pub(crate) fn new() -> Self {
            let desk = Self::default();
            *desk.size.lock() = (120, 30);
            desk
        }
    }

    impl Desk for FakeDesk {
        fn layout(&self) -> Value {
            json!({
                "spaces": [{ "id": "space-1", "name": "Proyecto", "active": true }],
                "tabs": [{ "id": "tab-1", "space": "space-1", "name": "Terminal 1", "panes": [
                    { "id": "shell-1", "kind": "terminal", "title": "Terminal 1",
                      "cwd": self.shell.lock()["cwd"], "agent": self.shell.lock()["agent"], "turns": self.turns.lock().clone() },
                    { "id": "web-1", "kind": "browser", "title": "Navegador" },
                ] }],
                "agents": [{ "id": "codex", "label": "Codex" }],
            })
        }
        fn sessions(&self) -> Vec<(String, bool)> {
            vec![("shell-1".into(), true)]
        }
        fn since(&self, id: &str, offset: u64) -> Option<SinceChunk> {
            if id != "shell-1" {
                return None;
            }
            let output = self.output.lock();
            let total = output.len() as u64;
            let (cols, rows) = *self.size.lock();
            let from = offset.min(total) as usize;
            Some(SinceChunk { data: output[from..].to_owned(), end: total, reset: offset > total, cols, rows })
        }
        fn write(&self, _: &str, data: &str) -> Result<(), String> {
            self.typed.lock().push_str(data);
            Ok(())
        }
        fn home(&self) -> Option<std::path::PathBuf> {
            self.home.lock().clone()
        }
        fn command(&self, command: Value) -> Result<(), String> {
            self.commands.lock().push(command);
            Ok(())
        }
    }

    fn read_request(since: Option<u64>, wait: bool) -> Read {
        Read { id: "shell-1".into(), since, wait }
    }

    #[test]
    fn lists_only_published_shells_with_their_state() {
        let desk = FakeDesk::new();
        let listed = list(&desk).unwrap();
        assert_eq!(listed["tabs"][0]["panes"][0]["shell"], "running");
        assert!(listed["tabs"][0]["panes"][1].get("shell").is_none());
        assert!(read(&desk, Read { id: "web-1".into(), since: None, wait: false }).is_err());
        assert!(input(&desk, Input { id: "secret-shell".into(), data: "ls\r".into() }).is_err());
    }

    #[test]
    fn first_read_is_the_tail_then_follows_by_offset() {
        let desk = FakeDesk::new();
        *desk.output.lock() = "x".repeat(TAIL as usize + 10);
        let first = read(&desk, read_request(None, false)).unwrap();
        assert_eq!(first["reset"], true);
        assert_eq!(first["data"].as_str().unwrap().len(), TAIL as usize);
        let end = first["end"].as_u64().unwrap();
        desk.output.lock().push_str("hola");
        let next = read(&desk, read_request(Some(end), false)).unwrap();
        assert_eq!(next["data"], "hola");
        assert_eq!(next["reset"], false);
        assert_eq!(next["cols"], 120);
    }

    #[test]
    fn a_waiting_read_answers_as_soon_as_output_arrives() {
        let desk = Arc::new(FakeDesk::new());
        let writer = desk.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            writer.output.lock().push_str("listo");
        });
        let started = Instant::now();
        let reply = read(&*desk, read_request(Some(0), true)).unwrap();
        assert_eq!(reply["data"], "listo");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn typing_is_bounded() {
        let desk = FakeDesk::new();
        input(&desk, Input { id: "shell-1".into(), data: "ls\r".into() }).unwrap();
        assert_eq!(*desk.typed.lock(), "ls\r");
        assert!(input(&desk, Input { id: "shell-1".into(), data: "x".repeat(MAX_INPUT + 1) }).is_err());
    }

    #[test]
    fn the_phone_never_resizes_the_desktop_shell() {
        let desk = FakeDesk::new();
        size(&desk, json!({ "id": "shell-1", "cols": 48, "rows": 22 })).unwrap();
        assert_eq!(*desk.size.lock(), (120, 30));
        assert!(size(&desk, json!({ "id": "web-1", "cols": 48, "rows": 22 })).is_err());
    }

    #[test]
    fn tab_actions_go_to_the_desktop_only_for_known_targets() {
        let desk = FakeDesk::new();
        let created = command(&desk, Command::New { space: None, agent: Some("codex".into()), worktree: false }).unwrap();
        let pane = created["pane"].as_str().unwrap();
        assert!(pane.starts_with("terminal-view-"));
        assert_eq!(desk.commands.lock()[0]["space"], "space-1");
        assert!(command(&desk, Command::New { space: None, agent: Some("rm -rf".into()), worktree: false }).is_err());
        assert!(command(&desk, Command::Close { tab: "other".into() }).is_err());
        command(&desk, Command::Rename { tab: "tab-1".into(), name: "  Servidor\n".into() }).unwrap();
        assert_eq!(desk.commands.lock()[1]["name"], "Servidor");
    }
}
