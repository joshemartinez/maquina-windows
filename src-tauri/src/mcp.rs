//! A small MCP server (Streamable HTTP, JSON responses) so agents running inside Maquina — or any MCP client on
//! this machine — can see and drive the terminals of the workspace.
//!
//! It is OFF until the user turns it on, listens on loopback only and demands a bearer token: an agent that can
//! type into a terminal can run anything, so this must never be reachable by accident.
//!
//! The agent team (`team/`) also needs it: each team agent gets its own in-memory token, which identifies the caller and
//! adds the team tools. When the team starts the listener, the user's switch still decides whether the shared token
//! (the one shown in Settings for outside clients) is accepted.

use crate::pty::PtyManager;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

const PREFERRED_PORT: u16 = 47615;
const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 1024 * 1024;
const PROTOCOL_VERSION: &str = "2025-03-26";
const DEFAULT_READ_CHARS: usize = 8_000;
const MAX_READ_CHARS: usize = 60_000;

struct Running {
    port: u16,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct McpState {
    running: Mutex<Option<Running>>,
    /// Window titles published by the UI, so an agent can tell "Servidor" from "Tests".
    titles: Arc<Mutex<HashMap<String, String>>>,
    /// The coding agents open in the terminal view and what each is doing, published by the UI.
    agents: Arc<Mutex<Vec<Value>>>,
    token: Mutex<Option<String>>,
    /// The user's switch: whether the shared token is accepted. Team agents use their own tokens either way.
    user_enabled: Arc<AtomicBool>,
}

#[derive(Serialize, Clone)]
pub struct McpInfo {
    pub enabled: bool,
    pub port: u16,
    pub url: String,
    pub token: String,
}

/// What the tools need from the app; a trait so the protocol logic can be tested without a running app.
pub trait Host {
    /// (id, title, shell, cwd, alive)
    fn terminals(&self) -> Vec<(String, String, String, String, bool)>;
    fn read_terminal(&self, id: &str) -> Option<String>;
    /// A POST to a routine's webhook; true when a routine took it.
    fn webhook(&self, _token: &str, _body: &str) -> bool {
        false
    }
    /// The bots' calendar for a GET on /calendar/<token>.ics; None when the token is not the calendar's.
    fn calendar(&self, _token: &str) -> Option<String> {
        None
    }
    fn write_terminal(&self, id: &str, data: &str) -> Result<(), String>;
    fn ui_action(&self, action: Value);
    /// Coding agents open in the terminal view: `{ id, agent, status, space, cwd, title }`, status being working,
    /// blocked, done or idle.
    fn agents(&self) -> Vec<Value> {
        vec![]
    }
    /// The team agent a bearer token belongs to.
    fn agent_for_token(&self, _token: &str) -> Option<String> {
        None
    }
    /// Runs a team tool for `agent`; `None` when `name` is not one.
    fn team_tool(&self, _agent: &str, _name: &str, _args: &Value) -> Option<Value> {
        None
    }
}

struct AppHost {
    app: AppHandle,
    titles: Arc<Mutex<HashMap<String, String>>>,
    agents: Arc<Mutex<Vec<Value>>>,
}

impl Host for AppHost {
    fn terminals(&self) -> Vec<(String, String, String, String, bool)> {
        let Some(manager) = self.app.try_state::<PtyManager>() else { return vec![] };
        let titles = self.titles.lock();
        let mut out: Vec<_> = crate::pty::list_sessions(&manager)
            .into_iter()
            .map(|(id, shell, cwd, alive)| (id.clone(), titles.get(&id).cloned().unwrap_or_default(), shell, cwd, alive))
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    fn read_terminal(&self, id: &str) -> Option<String> {
        let manager = self.app.try_state::<PtyManager>()?;
        crate::pty::read_session(&manager, id)
    }

    fn write_terminal(&self, id: &str, data: &str) -> Result<(), String> {
        let manager = self.app.try_state::<PtyManager>().ok_or("PTY no disponible")?;
        crate::pty::write_session(&manager, id, data).map_err(|_| format!("No hay una terminal con id '{id}'"))
    }

    fn ui_action(&self, action: Value) {
        let _ = self.app.emit("mcp-action", action);
    }

    fn agents(&self) -> Vec<Value> {
        self.agents.lock().clone()
    }

    fn agent_for_token(&self, token: &str) -> Option<String> {
        self.app.try_state::<crate::team::TeamState>()?.0.agent_for_token(token)
    }

    fn webhook(&self, token: &str, body: &str) -> bool {
        self.app.try_state::<crate::team::TeamState>().map(|t| t.0.fire_webhook(token, body) || t.0.fire_workflow_webhook(token, body)).unwrap_or(false)
    }

    fn calendar(&self, token: &str) -> Option<String> {
        self.app.try_state::<crate::team::TeamState>()?.0.calendar_feed(token)
    }

    fn team_tool(&self, agent: &str, name: &str, args: &Value) -> Option<Value> {
        let team = self.app.try_state::<crate::team::TeamState>()?.0.clone();
        team.call_tool(agent, name, args)
    }
}

/// Removes escape sequences (colors, cursor moves, window titles) so an agent reads plain text.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for n in chars.by_ref() {
                        if ('\x40'..='\x7e').contains(&n) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(n) = chars.next() {
                        if n == '\x07' {
                            break;
                        }
                        if n == '\x1b' {
                            chars.next(); // the "\" of ST
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            },
            '\r' => {}
            c if c.is_control() && c != '\n' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

fn tail_chars(s: &str, max: usize) -> &str {
    let total = s.chars().count();
    if total <= max {
        return s;
    }
    let skip = total - max;
    let byte = s.char_indices().nth(skip).map(|(i, _)| i).unwrap_or(0);
    &s[byte..]
}

/// The workspace tools, plus the team tools when the caller is a team agent.
fn tool_list(agent: bool) -> Value {
    let mut tools = workspace_tools();
    if agent {
        if let (Some(list), Some(extra)) = (tools.as_array_mut(), crate::team::tools::tool_defs().as_array()) {
            list.extend(extra.iter().cloned());
        }
    }
    tools
}

fn workspace_tools() -> Value {
    json!([
        {
            "name": "list_terminals",
            "description": "Lists the terminals open in Maquina: id, window title, shell, working folder and whether the process is still running.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "read_terminal",
            "description": "Reads the most recent output of a terminal as plain text (colors removed). Use it to see errors, test results or what another agent printed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Terminal id from list_terminals" },
                    "max_chars": { "type": "integer", "description": "How much of the end of the output to return (default 8000, max 60000)" }
                },
                "required": ["id"],
                "additionalProperties": false
            }
        },
        {
            "name": "send_to_terminal",
            "description": "Types text into a terminal. By default it presses Enter afterwards, so a command runs immediately.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "text": { "type": "string" },
                    "enter": { "type": "boolean", "description": "Press Enter after the text (default true)" }
                },
                "required": ["id", "text"],
                "additionalProperties": false
            }
        },
        {
            "name": "new_terminal",
            "description": "Opens a new terminal window in Maquina, optionally in a folder and starting with a command.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "cwd": { "type": "string" },
                    "command": { "type": "string" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "list_agents",
            "description": "Lists the coding agents (Claude Code, Codex, OpenCode…) open in Maquina's terminal view with their terminal id, folder and status: working, blocked (waiting for the user), done or idle.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "start_agent",
            "description": "Starts another coding agent in a new terminal tab of Maquina with a task, for example to have Codex review your diff while you keep working. Returns its terminal id; call wait_for_agent with it to get the result.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "agent": { "type": "string", "description": "claude, codex, opencode, antigravity, grok or pi" },
                    "task": { "type": "string", "description": "What the agent must do. Say how it should report back, e.g. 'when you finish, summarise what you found'." },
                    "cwd": { "type": "string", "description": "Folder to work in (default: the current space's folder)" },
                    "autonomy": { "type": "string", "enum": ["ask", "edits", "full"], "description": "ask: asks before everything; edits (default): edits without asking; full: edits and runs commands without asking" },
                    "worktree": { "type": "boolean", "description": "Work in its own git worktree on a new branch, so its edits never collide with yours" },
                    "title": { "type": "string", "description": "Tab name" }
                },
                "required": ["agent", "task"],
                "additionalProperties": false
            }
        },
        {
            "name": "wait_for_agent",
            "description": "Waits until an agent started with start_agent (or any agent from list_agents) stops working, then returns its status and the end of its output. If it is still working when the time runs out, call it again.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Terminal id from start_agent or list_agents" },
                    "timeout_seconds": { "type": "integer", "description": "How long to wait (default 300, max 900)" },
                    "max_chars": { "type": "integer", "description": "How much of the end of its output to return (default 4000, max 60000)" }
                },
                "required": ["id"],
                "additionalProperties": false
            }
        },
        {
            "name": "open_url",
            "description": "Opens a web page (for example the dev server on localhost) in a browser window inside Maquina.",
            "inputSchema": {
                "type": "object",
                "properties": { "url": { "type": "string", "description": "http:// or https:// address" } },
                "required": ["url"],
                "additionalProperties": false
            }
        }
    ])
}

/// Agents `start_agent` can open (the same ones the terminal's launcher knows how to start with a task).
const STARTABLE_AGENTS: &[&str] = &["claude", "codex", "opencode", "antigravity", "grok", "pi"];

fn agent_status(host: &dyn Host, id: &str) -> Option<String> {
    host.agents()
        .iter()
        .find(|a| a.get("id").and_then(Value::as_str) == Some(id))
        .map(|a| a.get("status").and_then(Value::as_str).unwrap_or("idle").to_string())
}

/// Polls until the agent in terminal `id` stops working. An agent that was never seen working is given time to start
/// (a freshly launched CLI is idle for a few seconds while it boots), so "idle" only counts after it worked or after
/// a grace period. Returns the last status seen and whether the agent finished.
fn wait_for_agent(host: &dyn Host, id: &str, timeout: Duration, poll: Duration) -> (String, bool) {
    let started = std::time::Instant::now();
    let grace = Duration::from_secs(20).min(timeout);
    let mut worked = false;
    let mut last = "missing".to_string();
    loop {
        if let Some(status) = agent_status(host, id) {
            match status.as_str() {
                "working" => worked = true,
                "blocked" | "done" => return (status, true),
                _ if worked || started.elapsed() >= grace => return (status, true),
                _ => {}
            }
            last = status;
        }
        if started.elapsed() >= timeout {
            return (last, false);
        }
        std::thread::sleep(poll);
    }
}

fn text_result(text: impl Into<String>, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text.into() }], "isError": is_error })
}

fn call_tool(host: &dyn Host, name: &str, args: &Value) -> Value {
    let str_arg = |k: &str| args.get(k).and_then(Value::as_str);
    match name {
        "list_terminals" => {
            let list: Vec<Value> = host
                .terminals()
                .into_iter()
                .map(|(id, title, shell, cwd, alive)| {
                    json!({ "id": id, "title": title, "shell": shell, "cwd": cwd, "running": alive })
                })
                .collect();
            text_result(serde_json::to_string_pretty(&list).unwrap_or_default(), false)
        }
        "read_terminal" => {
            let Some(id) = str_arg("id") else { return text_result("Falta 'id'", true) };
            let max = args
                .get("max_chars")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, MAX_READ_CHARS))
                .unwrap_or(DEFAULT_READ_CHARS);
            match host.read_terminal(id) {
                Some(raw) => {
                    let clean = strip_ansi(&raw);
                    text_result(tail_chars(&clean, max).to_string(), false)
                }
                None => text_result(format!("No hay una terminal con id '{id}'"), true),
            }
        }
        "send_to_terminal" => {
            let (Some(id), Some(text)) = (str_arg("id"), str_arg("text")) else {
                return text_result("Faltan 'id' o 'text'", true);
            };
            let enter = args.get("enter").and_then(Value::as_bool).unwrap_or(true);
            let payload = if enter { format!("{text}\r") } else { text.to_string() };
            match host.write_terminal(id, &payload) {
                Ok(()) => text_result("Enviado", false),
                Err(e) => text_result(e, true),
            }
        }
        "new_terminal" => {
            host.ui_action(json!({
                "action": "new_terminal",
                "title": str_arg("title"),
                "cwd": str_arg("cwd"),
                "command": str_arg("command"),
            }));
            text_result("Terminal solicitada; aparecerá en list_terminals en un instante", false)
        }
        "list_agents" => text_result(serde_json::to_string_pretty(&host.agents()).unwrap_or_default(), false),
        "start_agent" => {
            let agent = str_arg("agent").unwrap_or("").trim().to_lowercase();
            if !STARTABLE_AGENTS.contains(&agent.as_str()) {
                return text_result(format!("Agente no válido: «{agent}». Usa {}", STARTABLE_AGENTS.join(", ")), true);
            }
            let Some(task) = str_arg("task").map(str::trim).filter(|t| !t.is_empty()) else {
                return text_result("Falta 'task'", true);
            };
            if task.len() > 16 * 1024 {
                return text_result("La tarea supera 16 KB: escríbela en un archivo y pásale la ruta", true);
            }
            let autonomy = match str_arg("autonomy") {
                Some("ask") => "ask",
                Some("full") => "full",
                _ => "edits",
            };
            let id = format!("t-{}", uuid::Uuid::new_v4().simple());
            host.ui_action(json!({
                "action": "start_agent",
                "id": id,
                "agent": agent,
                "task": task,
                "cwd": str_arg("cwd"),
                "autonomy": autonomy,
                "worktree": args.get("worktree").and_then(Value::as_bool).unwrap_or(false),
                "title": str_arg("title"),
            }));
            text_result(
                format!("Agente {agent} iniciándose en la terminal {id}. Llama a wait_for_agent con ese id para recibir su resultado."),
                false,
            )
        }
        "wait_for_agent" => {
            let Some(id) = str_arg("id") else { return text_result("Falta 'id'", true) };
            let timeout = args.get("timeout_seconds").and_then(Value::as_u64).unwrap_or(300).clamp(1, 900);
            let max = args
                .get("max_chars")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, MAX_READ_CHARS))
                .unwrap_or(4_000);
            let (status, finished) = wait_for_agent(host, id, Duration::from_secs(timeout), Duration::from_millis(1500));
            let tail = host.read_terminal(id).map(|raw| tail_chars(&strip_ansi(&raw), max).to_string()).unwrap_or_default();
            let head = match (finished, status.as_str()) {
                (true, "blocked") => format!("El agente {id} se detuvo y espera una respuesta (status: blocked). Puedes contestarle con send_to_terminal."),
                (true, s) => format!("El agente {id} terminó (status: {s})."),
                (false, "missing") => format!("No hay ningún agente con id '{id}' todavía; si acabas de iniciarlo, vuelve a llamar en unos segundos."),
                (false, s) => format!("El agente {id} sigue trabajando (status: {s}). Vuelve a llamar a wait_for_agent para seguir esperando."),
            };
            text_result(format!("{head}\n\n--- últimas líneas ---\n{tail}"), false)
        }
        "open_url" => match str_arg("url") {
            Some(url) if url.starts_with("http://") || url.starts_with("https://") => {
                host.ui_action(json!({ "action": "open_url", "url": url }));
                text_result("Abriendo la página en Maquina", false)
            }
            _ => text_result("La dirección debe empezar por http:// o https://", true),
        },
        other => text_result(format!("Herramienta desconocida: {other}"), true),
    }
}

/// Handles one JSON-RPC message; `None` means it was a notification (no response body). `agent` is the team agent
/// that made the call, if any.
pub fn handle_rpc(host: &dyn Host, agent: Option<&str>, req: &Value) -> Option<Value> {
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let id = req.get("id").cloned();
    let reply = |result: Value| id.clone().map(|id| json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    let error = |code: i64, message: &str| {
        id.clone()
            .map(|id| json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }))
    };

    // Notifications carry no id and get no answer
    if id.is_none() {
        return None;
    }
    match method {
        "initialize" => reply(json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "maquina", "version": env!("CARGO_PKG_VERSION") },
            "instructions": if agent.is_some() {
                "Maquina: your agent team (team_members, team_send, user_ask, memory_*) and the user's workspace terminals. Read a terminal before typing into it."
            } else {
                "Maquina workspace: inspect and drive its terminals. Read a terminal before typing into it, and prefer the terminal the user named."
            }
        })),
        "ping" => reply(json!({})),
        "tools/list" => reply(json!({ "tools": tool_list(agent.is_some()) })),
        "tools/call" => {
            let params = req.get("params").cloned().unwrap_or(Value::Null);
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let team = agent.and_then(|a| host.team_tool(a, name, &args));
            reply(team.unwrap_or_else(|| call_tool(host, name, &args)))
        }
        _ => error(-32601, "Method not found"),
    }
}

pub(crate) fn read_request(stream: &mut TcpStream) -> Option<(Vec<String>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return None;
        }
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let lines: Vec<String> = head.split("\r\n").map(str::to_string).collect();
    let length: usize = lines
        .iter()
        .skip(1)
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim().eq_ignore_ascii_case("content-length").then(|| v.trim().parse().ok())?
        })
        .unwrap_or(0);
    if length > MAX_BODY_BYTES {
        return None;
    }
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(length);
    Some((lines, body))
}

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    respond_as(stream, status, "application/json", body)
}

fn respond_as(stream: &mut TcpStream, status: &str, ctype: &str, body: &str) {
    let _ = stream.write_all(
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    );
}

/// `shared_ok`: whether the shared token is accepted right now (the user's switch).
fn handle_connection(mut stream: TcpStream, port: u16, token: &str, shared_ok: bool, host: &dyn Host) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let Some((head, body)) = read_request(&mut stream) else { return };
    let Some(request_line) = head.first() else { return };
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return respond(&mut stream, "400 Bad Request", "{}");
    }
    let header = |name: &str| -> Option<&str> {
        head.iter().skip(1).find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim().eq_ignore_ascii_case(name).then(|| v.trim())
        })
    };

    // DNS-rebinding and browser guards: only our own loopback socket, and never from a web page
    let host_ok = header("host")
        .map(|h| h == format!("127.0.0.1:{port}") || h == format!("localhost:{port}"))
        .unwrap_or(false);
    if !host_ok || header("origin").is_some() {
        return respond(&mut stream, "403 Forbidden", "{}");
    }
    // the bots' calendar: a calendar app follows it with a plain GET, the secret in the path
    if let Some(cal) = parts[1].split('?').next().unwrap_or("").strip_prefix("/calendar/") {
        let token = cal.strip_suffix(".ics").unwrap_or(cal);
        return match (parts[0], host.calendar(token)) {
            ("GET", Some(ics)) => respond_as(&mut stream, "200 OK", "text/calendar; charset=utf-8", &ics),
            ("GET", None) => respond(&mut stream, "404 Not Found", "{}"),
            _ => respond(&mut stream, "405 Method Not Allowed", "{}"),
        };
    }
    // a routine's webhook: the secret is in the path, so tools that cannot send headers can use it
    if let Some(hook) = parts[1].split('?').next().unwrap_or("").strip_prefix("/hooks/") {
        if parts[0] != "POST" {
            return respond(&mut stream, "405 Method Not Allowed", "{}");
        }
        let text = String::from_utf8_lossy(&body);
        return if !hook.is_empty() && host.webhook(hook, &text) {
            respond(&mut stream, "202 Accepted", r#"{"ok":true}"#)
        } else {
            respond(&mut stream, "404 Not Found", "{}")
        };
    }
    let presented = header("authorization").and_then(|h| h.strip_prefix("Bearer ")).map(str::trim).unwrap_or("");
    let agent = if presented.is_empty() {
        None
    } else if shared_ok && presented == token {
        Some(None)
    } else {
        host.agent_for_token(presented).map(Some)
    };
    let Some(agent) = agent else {
        return respond(&mut stream, "401 Unauthorized", r#"{"error":"token inválido"}"#);
    };
    let route = parts[1].split('?').next().unwrap_or("");
    if route != "/mcp" {
        return respond(&mut stream, "404 Not Found", "{}");
    }
    match parts[0] {
        "POST" => {}
        "DELETE" => return respond(&mut stream, "200 OK", "{}"),
        _ => return respond(&mut stream, "405 Method Not Allowed", "{}"),
    }
    let Ok(request) = serde_json::from_slice::<Value>(&body) else {
        return respond(
            &mut stream,
            "400 Bad Request",
            r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}"#,
        );
    };
    match handle_rpc(host, agent.as_deref(), &request) {
        Some(response) => respond(&mut stream, "200 OK", &response.to_string()),
        None => {
            let _ = stream.write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    }
}

fn load_or_create_token(app: &AppHandle) -> String {
    let path = app.path().app_data_dir().ok().map(|d| d.join("mcp-token"));
    if let Some(p) = &path {
        if let Ok(existing) = std::fs::read_to_string(p) {
            let t = existing.trim().to_string();
            if t.len() >= 32 {
                return t;
            }
        }
    }
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    if let Some(p) = path {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(p, &token);
    }
    token
}

fn info_for(enabled: bool, port: u16, token: &str) -> McpInfo {
    McpInfo {
        enabled,
        port,
        url: if enabled { format!("http://127.0.0.1:{port}/mcp") } else { String::new() },
        token: token.to_string(),
    }
}

fn shared_token(app: &AppHandle, state: &McpState) -> String {
    let mut slot = state.token.lock();
    slot.get_or_insert_with(|| load_or_create_token(app)).clone()
}

/// Starts the listener if it is not running and returns its port.
fn start(app: &AppHandle, state: &McpState) -> Result<u16, String> {
    let mut running = state.running.lock();
    if let Some(r) = running.as_ref() {
        return Ok(r.port);
    }
    let token = shared_token(app, state);
    let listener = TcpListener::bind(("127.0.0.1", PREFERRED_PORT))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)))
        .map_err(|e| format!("No se pudo iniciar el servidor MCP: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let stop = Arc::new(AtomicBool::new(false));
    *running = Some(Running { port, stop: stop.clone() });

    let titles = state.titles.clone();
    let agents = state.agents.clone();
    let user_enabled = state.user_enabled.clone();
    let app = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let Ok(stream) = stream else { continue };
            let host = AppHost { app: app.clone(), titles: titles.clone(), agents: agents.clone() };
            let token = token.clone();
            let shared_ok = user_enabled.load(Ordering::SeqCst);
            std::thread::spawn(move || handle_connection(stream, port, &token, shared_ok, &host));
        }
    });
    Ok(port)
}

/// For the agent team: the listener must be up before an agent's CLI starts, whatever the user's switch says.
pub fn ensure_running(app: &AppHandle) -> Result<u16, String> {
    let state = app.try_state::<McpState>().ok_or("Servidor MCP no disponible")?;
    start(app, &state)
}

fn team_busy(app: &AppHandle) -> bool {
    app.try_state::<crate::team::TeamState>().map(|t| t.0.busy()).unwrap_or(false)
}

#[tauri::command]
pub async fn mcp_set_enabled(
    app: AppHandle,
    state: State<'_, McpState>,
    enabled: bool,
) -> Result<McpInfo, String> {
    let token = shared_token(&app, &state);
    state.user_enabled.store(enabled, Ordering::SeqCst);

    if !enabled {
        // agents that are working still need the listener; the shared token stops working right away anyway
        if !team_busy(&app) {
            if let Some(r) = state.running.lock().take() {
                r.stop.store(true, Ordering::SeqCst);
                // wake the blocking accept() so the thread can see the flag
                let _ = TcpStream::connect(("127.0.0.1", r.port));
            }
        }
        return Ok(info_for(false, 0, &token));
    }
    let port = start(&app, &state)?;
    Ok(info_for(true, port, &token))
}

#[tauri::command]
pub async fn mcp_info(app: AppHandle, state: State<'_, McpState>) -> Result<McpInfo, String> {
    let token = shared_token(&app, &state);
    let port = state.running.lock().as_ref().map(|r| r.port);
    let enabled = state.user_enabled.load(Ordering::SeqCst) && port.is_some();
    Ok(info_for(enabled, if enabled { port.unwrap_or(0) } else { 0 }, &token))
}

/// The UI tells the server how each terminal window is called (keyed by terminal id).
#[tauri::command]
pub async fn mcp_set_terminal_titles(
    state: State<'_, McpState>,
    titles: HashMap<String, String>,
) -> Result<(), String> {
    *state.titles.lock() = titles;
    Ok(())
}

/// The UI tells the server which coding agents are open in the terminal view and whether each is working, waiting
/// for the user or done.
#[tauri::command]
pub async fn mcp_set_agents(state: State<'_, McpState>, agents: Vec<Value>) -> Result<(), String> {
    *state.agents.lock() = agents.into_iter().take(200).collect();
    Ok(())
}

/// Serves `host` on a loopback port without the app, for end-to-end tests with real agent CLIs.
#[cfg(test)]
pub(crate) fn serve_for_tests(host: Arc<dyn Host + Send + Sync>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let host = host.clone();
            std::thread::spawn(move || handle_connection(stream, port, "unused-shared-token", false, &*host));
        }
    });
    port
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake {
        written: Mutex<Vec<(String, String)>>,
        actions: Mutex<Vec<Value>>,
    }

    impl Host for Fake {
        fn terminals(&self) -> Vec<(String, String, String, String, bool)> {
            vec![("t1".into(), "Servidor".into(), "powershell".into(), "D:\\app".into(), true)]
        }
        fn read_terminal(&self, id: &str) -> Option<String> {
            (id == "t1").then(|| "\x1b[32mlisto\x1b[0m\r\nen 3000\x1b]0;titulo\x07".to_string())
        }
        fn write_terminal(&self, id: &str, data: &str) -> Result<(), String> {
            if id != "t1" {
                return Err("no existe".into());
            }
            self.written.lock().push((id.into(), data.into()));
            Ok(())
        }
        fn ui_action(&self, action: Value) {
            self.actions.lock().push(action);
        }
        fn agent_for_token(&self, token: &str) -> Option<String> {
            (token == "agent-token").then(|| "web-1".to_string())
        }
        fn team_tool(&self, agent: &str, name: &str, _args: &Value) -> Option<Value> {
            (name == "team_members").then(|| text_result(format!("called by {agent}"), false))
        }
    }

    fn fake() -> Fake {
        Fake { written: Mutex::new(vec![]), actions: Mutex::new(vec![]) }
    }

    /// An agent whose status follows a script, one entry per poll.
    struct Scripted {
        steps: Mutex<Vec<&'static str>>,
    }

    impl Host for Scripted {
        fn terminals(&self) -> Vec<(String, String, String, String, bool)> {
            vec![]
        }
        fn read_terminal(&self, _id: &str) -> Option<String> {
            Some("resumen: todo bien".into())
        }
        fn write_terminal(&self, _id: &str, _data: &str) -> Result<(), String> {
            Ok(())
        }
        fn ui_action(&self, _action: Value) {}
        fn agents(&self) -> Vec<Value> {
            let mut steps = self.steps.lock();
            let status = if steps.len() > 1 { steps.remove(0) } else { steps[0] };
            if status == "missing" {
                return vec![];
            }
            vec![json!({ "id": "t-a", "agent": "codex", "status": status })]
        }
    }

    #[test]
    fn waiting_for_an_agent_returns_when_it_stops_working() {
        let poll = Duration::from_millis(1);
        let host = Scripted { steps: Mutex::new(vec!["missing", "idle", "working", "working", "done"]) };
        assert_eq!(wait_for_agent(&host, "t-a", Duration::from_secs(5), poll), ("done".to_string(), true));
        // a newly started CLI is idle while it boots: that is not "finished"
        let booting = Scripted { steps: Mutex::new(vec!["idle", "idle", "working", "idle"]) };
        assert_eq!(wait_for_agent(&booting, "t-a", Duration::from_secs(5), poll), ("idle".to_string(), true));
        let asks = Scripted { steps: Mutex::new(vec!["working", "blocked"]) };
        assert_eq!(wait_for_agent(&asks, "t-a", Duration::from_secs(5), poll), ("blocked".to_string(), true));
        let busy = Scripted { steps: Mutex::new(vec!["working"]) };
        assert_eq!(wait_for_agent(&busy, "t-a", Duration::from_millis(30), poll), ("working".to_string(), false));
        let none = Scripted { steps: Mutex::new(vec!["missing"]) };
        assert_eq!(wait_for_agent(&none, "t-a", Duration::from_millis(30), poll).1, false);
    }

    #[test]
    fn start_agent_validates_and_hands_the_launch_to_the_ui() {
        let h = fake();
        let bad = call(&h, "start_agent", json!({ "agent": "rm -rf", "task": "x" }));
        assert_eq!(bad["isError"], true);
        let empty = call(&h, "start_agent", json!({ "agent": "codex", "task": "  " }));
        assert_eq!(empty["isError"], true);
        let ok = call(&h, "start_agent", json!({ "agent": "Codex", "task": "revisa el diff", "autonomy": "nope", "worktree": true }));
        assert_eq!(ok["isError"], false);
        let action = h.actions.lock()[0].clone();
        assert_eq!(action["action"], "start_agent");
        assert_eq!(action["agent"], "codex");
        assert_eq!(action["autonomy"], "edits");
        assert_eq!(action["worktree"], true);
        let id = action["id"].as_str().unwrap().to_string();
        assert!(id.starts_with("t-") && ok["content"][0]["text"].as_str().unwrap().contains(&id));
    }

    fn call(host: &Fake, name: &str, args: Value) -> Value {
        let req = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } });
        handle_rpc(host, None, &req).unwrap()["result"].clone()
    }

    #[test]
    fn handshake_and_tool_list() {
        let h = fake();
        let init = handle_rpc(&h, None, &json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {} })).unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "maquina");
        assert!(handle_rpc(&h, None, &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).is_none());
        let list = handle_rpc(&h, None, &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).unwrap();
        let names: Vec<&str> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, vec!["list_terminals", "read_terminal", "send_to_terminal", "new_terminal", "list_agents", "start_agent", "wait_for_agent", "open_url"]);
        let bad = handle_rpc(&h, None, &json!({ "jsonrpc": "2.0", "id": 3, "method": "nope" })).unwrap();
        assert_eq!(bad["error"]["code"], -32601);
    }

    #[test]
    fn read_strips_escape_sequences_and_limits_length() {
        let h = fake();
        let r = call(&h, "read_terminal", json!({ "id": "t1" }));
        assert_eq!(r["content"][0]["text"], "listo\nen 3000");
        let r = call(&h, "read_terminal", json!({ "id": "t1", "max_chars": 4 }));
        assert_eq!(r["content"][0]["text"], "3000");
        let r = call(&h, "read_terminal", json!({ "id": "nope" }));
        assert_eq!(r["isError"], true);
    }

    #[test]
    fn send_presses_enter_unless_told_not_to() {
        let h = fake();
        call(&h, "send_to_terminal", json!({ "id": "t1", "text": "npm test" }));
        call(&h, "send_to_terminal", json!({ "id": "t1", "text": "y", "enter": false }));
        let w = h.written.lock();
        assert_eq!(w[0].1, "npm test\r");
        assert_eq!(w[1].1, "y");
        drop(w);
        assert_eq!(call(&h, "send_to_terminal", json!({ "id": "zz", "text": "x" }))["isError"], true);
    }

    #[test]
    fn agents_get_team_tools_and_their_calls_are_routed() {
        let h = fake();
        let list = handle_rpc(&h, Some("web-1"), &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).unwrap();
        let names: Vec<&str> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert!(names.contains(&"list_terminals") && names.contains(&"team_send") && names.contains(&"permission_check"), "{names:?}");
        let req = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "team_members", "arguments": {} } });
        assert_eq!(handle_rpc(&h, Some("web-1"), &req).unwrap()["result"]["content"][0]["text"], "called by web-1");
        // outside clients never reach team tools
        assert_eq!(handle_rpc(&h, None, &req).unwrap()["result"]["isError"], true);
    }

    #[test]
    fn agent_tokens_work_even_when_the_shared_token_is_off() {
        let rpc = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let shared_off = http_with("Host: 127.0.0.1:{port}\r\nAuthorization: Bearer secret", rpc, false);
        assert!(shared_off.starts_with("HTTP/1.1 401"), "{shared_off}");
        let agent = http_with("Host: 127.0.0.1:{port}\r\nAuthorization: Bearer agent-token", rpc, false);
        assert!(agent.starts_with("HTTP/1.1 200"), "{agent}");
        let agent_from_page = http_with("Host: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nAuthorization: Bearer agent-token", rpc, false);
        assert!(agent_from_page.starts_with("HTTP/1.1 403"), "{agent_from_page}");
    }

    fn http(raw_headers: &str, body: &str) -> String {
        http_with(raw_headers, body, true)
    }

    /// Sends one raw HTTP request to a server thread running `handle_connection` and returns the whole answer.
    fn http_with(raw_headers: &str, body: &str, shared_ok: bool) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            handle_connection(stream, port, "secret", shared_ok, &fake());
        });
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let request = format!(
            "POST /mcp HTTP/1.1\r\n{}\r\nContent-Length: {}\r\n\r\n{}",
            raw_headers.replace("{port}", &port.to_string()),
            body.len(),
            body
        );
        client.write_all(request.as_bytes()).unwrap();
        let mut answer = String::new();
        client.read_to_string(&mut answer).unwrap();
        server.join().unwrap();
        answer
    }

    #[test]
    fn http_layer_demands_token_host_and_no_origin() {
        let rpc = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let ok = http("Host: 127.0.0.1:{port}\r\nAuthorization: Bearer secret", rpc);
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
        assert!(ok.contains(r#""result":{}"#), "{ok}");

        let no_token = http("Host: 127.0.0.1:{port}", rpc);
        assert!(no_token.starts_with("HTTP/1.1 401"), "{no_token}");
        let bad_token = http("Host: 127.0.0.1:{port}\r\nAuthorization: Bearer nope", rpc);
        assert!(bad_token.starts_with("HTTP/1.1 401"), "{bad_token}");
        let rebinding = http("Host: evil.example:80\r\nAuthorization: Bearer secret", rpc);
        assert!(rebinding.starts_with("HTTP/1.1 403"), "{rebinding}");
        let from_web_page = http("Host: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nAuthorization: Bearer secret", rpc);
        assert!(from_web_page.starts_with("HTTP/1.1 403"), "{from_web_page}");
        let notification = http(
            "Host: 127.0.0.1:{port}\r\nAuthorization: Bearer secret",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        );
        assert!(notification.starts_with("HTTP/1.1 202"), "{notification}");
    }

    #[test]
    fn open_url_only_accepts_web_addresses() {
        let h = fake();
        assert_eq!(call(&h, "open_url", json!({ "url": "file:///C:/secret" }))["isError"], true);
        assert_eq!(call(&h, "open_url", json!({ "url": "javascript:alert(1)" }))["isError"], true);
        assert_eq!(call(&h, "open_url", json!({ "url": "http://localhost:3000" }))["isError"], false);
        assert_eq!(h.actions.lock().len(), 1);
    }
}
