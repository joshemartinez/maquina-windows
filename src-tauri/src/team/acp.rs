//! Agents Maquina talks to over the Agent Client Protocol (ACP): JSON-RPC 2.0, one JSON message per line, over the
//! stdio of the agent's process. A turn runs one process: `initialize`, `session/load` of the thread's session (or
//! `session/new`), `session/prompt`, then the process stops. Maquina's MCP server is passed to the session, so the
//! agent gets the team tools; the agent's permission requests go to the user like those of the other CLIs.

use super::runner::{lost_session, TurnEvent, TurnOutput, TurnSpec, SERVER_NAME, TOKEN_ENV};
use super::store::split_command;
use crate::cli_chat::{build, clean_path, hide, kill_tree, resolve};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// id, name shown, program, arguments that start its ACP server
pub const PRESETS: &[(&str, &str, &str, &[&str])] = &[
    ("gemini", "Gemini CLI", "gemini", &["--experimental-acp"]),
    ("qwen", "Qwen Code", "qwen", &["--experimental-acp"]),
    ("kimi", "Kimi Code", "kimi", &["acp"]),
    ("cline", "Cline", "cline", &["--acp"]),
    ("copilot", "GitHub Copilot", "copilot", &["--acp"]),
    ("cursor", "Cursor", "cursor-agent", &["acp"]),
    ("goose", "Goose", "goose", &["acp"]),
    ("devin", "Devin", "devin", &["acp"]),
    ("hermes", "Hermes", "hermes", &["acp"]),
];

/// The programs of the CLIs with a driver of their own, for the install check
const NATIVE: &[(&str, &str)] = &[("claude", "claude"), ("codex", "codex"), ("opencode", "opencode"), ("antigravity", "agy")];

const START_LIMIT: Duration = Duration::from_secs(120);
const TURN_LIMIT: Duration = Duration::from_secs(60 * 60);
const LOST: &str = "session not found: el agente no pudo reanudar la conversación";
const EXITED: &str = "\u{0}exited";

/// The name shown for a CLI
pub fn label(cli: &str) -> String {
    match cli {
        "claude" => "Claude Code".into(),
        "codex" => "Codex".into(),
        "opencode" => "OpenCode".into(),
        "antigravity" => "Antigravity".into(),
        "acp" => "su agente ACP".into(),
        other => PRESETS.iter().find(|p| p.0 == other).map(|p| p.1.to_string()).unwrap_or_else(|| other.to_string()),
    }
}

pub fn is_acp(cli: &str) -> bool {
    cli == "acp" || cli == "antigravity" || PRESETS.iter().any(|p| p.0 == cli)
}

fn http_mcp_supported(cli: &str, caps: &Value) -> bool {
    // agy accepts session-scoped HTTP MCP servers but omits mcpCapabilities in initialize.
    // Verified against its installed ACP transport; do not drop the team server for this omission.
    cli == "antigravity" || caps["mcpCapabilities"]["http"].as_bool().unwrap_or(false)
}

/// Which CLIs are on the PATH (a custom ACP agent names its own program, so it is not in the list).
pub fn detect_all() -> HashMap<String, bool> {
    let all: Vec<(&str, &str)> = NATIVE.iter().copied().chain(PRESETS.iter().map(|p| (p.0, p.2))).collect();
    std::thread::scope(|s| {
        let handles: Vec<_> = all.iter().map(|(id, bin)| (id.to_string(), s.spawn(move || resolve(bin).is_some()))).collect();
        handles.into_iter().map(|(id, h)| (id, h.join().unwrap_or(false))).collect()
    })
}

/// `agy acp` with "full" starts with `--dangerously-skip-permissions`, like Claude's `bypassPermissions`: without it agy
/// still applies its own permission settings and can refuse or hold actions that never reach `session/request_permission`.
fn antigravity_args(permission: &str) -> Vec<String> {
    let mut args = vec!["acp".to_string()];
    if permission == "full" {
        args.push("--dangerously-skip-permissions".into());
    }
    args
}

/// The program, its arguments and the name shown in errors.
fn program(spec: &TurnSpec) -> Result<(PathBuf, Vec<String>, String), String> {
    let cli = spec.profile.cli.as_str();
    if cli == "antigravity" {
        return Ok((resolve("agy").ok_or("Antigravity (agy) no está instalado o no está en el PATH")?, antigravity_args(&spec.profile.permission), "Antigravity".into()));
    }
    if cli == "acp" {
        let words = split_command(&spec.profile.custom_command);
        let (first, rest) = words.split_first().ok_or("Falta el comando del agente ACP")?;
        let path = if first.contains('/') || first.contains('\\') {
            let p = PathBuf::from(first);
            if !p.is_file() {
                return Err(format!("No existe el programa {first}"));
            }
            p
        } else {
            resolve(first).ok_or_else(|| format!("{first} no está instalado o no está en el PATH"))?
        };
        return Ok((path, rest.to_vec(), first.clone()));
    }
    let (_, label, bin, args) = PRESETS.iter().find(|p| p.0 == cli).ok_or_else(|| format!("CLI no soportada: {cli}"))?;
    let path = resolve(bin).ok_or_else(|| format!("{label} ({bin}) no está instalado o no está en el PATH"))?;
    Ok((path, args.iter().map(|a| a.to_string()).collect(), label.to_string()))
}

pub fn run(spec: &TurnSpec, session: Option<&str>, events: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String> {
    match run_once(spec, session, events) {
        // the saved session is gone, or this agent cannot reload sessions: a new one gets the conversation as a handoff
        Err(e) if session.is_some() && lost_session(&e) => {
            events(TurnEvent::Progress("La conversación anterior no se pudo reanudar; empiezo una nueva con el historial".into()));
            run_once(spec, None, events)
        }
        other => other,
    }
}

struct Conn {
    stdin: ChildStdin,
    rx: Receiver<Value>,
    next: u64,
}

impl Conn {
    fn send(&mut self, v: &Value) -> Result<(), String> {
        let mut line = v.to_string();
        line.push('\n');
        self.stdin.write_all(line.as_bytes()).and_then(|_| self.stdin.flush()).map_err(|_| EXITED.to_string())
    }

    fn respond(&mut self, id: &Value, result: Value) {
        let _ = self.send(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    }

    fn respond_error(&mut self, id: &Value, code: i64, message: &str) {
        let _ = self.send(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }));
    }

    /// Sends a request and waits for its answer; what the agent sends meanwhile goes to `on`.
    fn request(&mut self, method: &str, params: Value, limit: Duration, on: &mut dyn FnMut(&mut Conn, &Value)) -> Result<Value, String> {
        let id = self.next;
        self.next += 1;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        let deadline = Instant::now() + limit;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!("El agente no respondió a tiempo ({method})"));
            }
            match self.rx.recv_timeout(left) {
                Ok(msg) => {
                    if msg.get("method").is_none() && msg.get("id").and_then(Value::as_u64) == Some(id) {
                        if let Some(e) = msg.get("error") {
                            return Err(rpc_error(e));
                        }
                        return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
                    }
                    if msg.get("method").is_some() {
                        on(self, &msg);
                    }
                }
                Err(RecvTimeoutError::Timeout) => return Err(format!("El agente no respondió a tiempo ({method})")),
                Err(RecvTimeoutError::Disconnected) => return Err(EXITED.to_string()),
            }
        }
    }
}

fn rpc_error(e: &Value) -> String {
    let msg = e.get("message").and_then(Value::as_str).unwrap_or("error");
    let detail = e.get("data").map(|d| d.as_str().map(str::to_string).unwrap_or_else(|| d.to_string())).filter(|d| !d.is_empty() && d != "null");
    match detail {
        Some(d) if !msg.contains(d.as_str()) => format!("{msg}: {}", d.chars().take(600).collect::<String>()),
        _ => msg.to_string(),
    }
}

/// What a turn collects from the session updates.
#[derive(Default)]
struct Collected {
    /// Text between tool calls; the last non-empty piece is the answer, the rest was commentary
    segments: Vec<String>,
    cut: bool,
}

impl Collected {
    fn answer(&self) -> String {
        self.segments.iter().rev().map(|s| s.trim()).find(|s| !s.is_empty()).unwrap_or("").to_string()
    }
}

fn handle(c: &mut Conn, m: &Value, spec: &TurnSpec, live: Option<&mut Collected>, events: &mut dyn FnMut(TurnEvent)) {
    let method = m.get("method").and_then(Value::as_str).unwrap_or("");
    let id = m.get("id").cloned();
    match (method, id) {
        ("session/update", None) => {
            let Some(out) = live else { return };
            let u = &m["params"]["update"];
            match u.get("sessionUpdate").and_then(Value::as_str) {
                Some("agent_message_chunk") => {
                    if let Some(t) = u["content"]["text"].as_str() {
                        if out.cut || out.segments.is_empty() {
                            out.segments.push(String::new());
                            out.cut = false;
                        }
                        if let Some(s) = out.segments.last_mut() {
                            s.push_str(t);
                        }
                    }
                }
                Some("tool_call") => {
                    let title = u["title"].as_str().or_else(|| u["kind"].as_str()).unwrap_or("herramienta");
                    events(TurnEvent::Progress(title.replace(['\n', '\r'], " ").chars().take(140).collect()));
                    out.cut = true;
                }
                Some("plan") => {
                    let n = u["entries"].as_array().map(|a| a.len()).unwrap_or(0);
                    if n > 0 {
                        events(TurnEvent::Progress(format!("plan de {n} pasos")));
                    }
                }
                _ => {}
            }
        }
        ("session/request_permission", Some(id)) => {
            let answer = permission(spec, &m["params"]);
            c.respond(&id, answer);
        }
        // we offered no file system or terminal: anything else the agent asks for is not ours
        (_, Some(id)) => c.respond_error(&id, -32601, "Method not found"),
        _ => {}
    }
}

/// Decides a permission request: the profile's permission level first, then the user.
fn permission(spec: &TurnSpec, params: &Value) -> Value {
    let call = &params["toolCall"];
    let kind = call["kind"].as_str().unwrap_or("other");
    let title = call["title"].as_str().unwrap_or(kind);
    let options: Vec<&Value> = params["options"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    let pick = |kinds: &[&str]| {
        kinds.iter().find_map(|k| options.iter().find(|o| o["kind"].as_str() == Some(k)).and_then(|o| o["optionId"].as_str()).map(str::to_string))
    };
    let safe = match spec.profile.permission.as_str() {
        "full" => true,
        "edits" => matches!(kind, "read" | "search" | "think" | "fetch" | "edit" | "move"),
        _ => matches!(kind, "read" | "search" | "think"),
    };
    let input = call.get("rawInput").cloned().unwrap_or_else(|| call.clone());
    let allowed = safe || spec.approver.as_ref().map(|ask| ask(title, &input)).unwrap_or(false);
    let chosen = if allowed { pick(&["allow_once", "allow_always"]) } else { pick(&["reject_once", "reject_always"]) };
    match chosen {
        Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

fn run_once(spec: &TurnSpec, session: Option<&str>, events: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String> {
    let (path, args, label) = program(spec)?;
    let mut cmd = build(&path, &args)?;
    cmd.current_dir(&spec.workspace)
        .env("PATH", clean_path())
        .env("NO_COLOR", "1")
        .env(TOKEN_ENV, &spec.token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo lanzar {label}: {e}"))?;
    let pid = child.id();
    events(TurnEvent::Started(pid));

    let (tx, rx) = mpsc::channel();
    if let Some(out) = child.stdout.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                let Ok(line) = line else { break };
                // agents may log plain text to stdout: only JSON messages count
                if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
                    if v.is_object() && tx.send(v).is_err() {
                        break;
                    }
                }
            }
        });
    }
    let stderr = Arc::new(Mutex::new(String::new()));
    if let Some(mut err) = child.stderr.take() {
        let sink = stderr.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let mut s = sink.lock();
                s.push_str(&String::from_utf8_lossy(&buf[..n]));
                if s.len() > 64 * 1024 {
                    let cut = s.len() - 32 * 1024;
                    let cut = (cut..s.len()).find(|i| s.is_char_boundary(*i)).unwrap_or(s.len());
                    s.drain(..cut);
                }
            }
        });
    }
    let stdin = child.stdin.take().ok_or("No se pudo hablar con el agente")?;
    let mut conn = Conn { stdin, rx, next: 1 };
    let result = protocol(&mut conn, spec, session, &label, events);
    drop(conn);
    kill_tree(pid);
    let _ = child.wait();
    result.map_err(|e| {
        if e == EXITED {
            std::thread::sleep(Duration::from_millis(150));
            let tail = last_lines(&stderr.lock(), 8);
            if tail.is_empty() {
                format!("{label} se cerró sin responder")
            } else {
                format!("{label} se cerró: {tail}")
            }
        } else if is_auth(&e) {
            format!("{label} necesita que inicies sesión: abre una terminal, ejecuta su comando y entra con tu cuenta. ({e})")
        } else {
            e
        }
    })
}

fn is_auth(e: &str) -> bool {
    let e = e.to_lowercase();
    e.contains("auth") && (e.contains("required") || e.contains("not authenticated") || e.contains("login") || e.contains("sign in"))
}

fn turn_prompt(spec: &TurnSpec, fresh: bool, team_tools: bool) -> String {
    let prompt = if fresh { spec.fresh_prompt() } else { spec.prompt.clone() };
    if !team_tools { return prompt; }
    format!("[Maquina · tool connection for this turn]\n\
        The local `maquina` MCP server is supplied to this session. Check the currently exposed tools, \
        not old conversation claims that a tool was unavailable. For a current asset price use its read-only \
        `market_quote` tool; a successful call attaches the verified native card automatically. \
        If the tool is absent or its call fails, report that no verified current quote is available; \
        never substitute an unverified price or web range or cite sites you did not actually read.\n\n{prompt}")
}

fn protocol(c: &mut Conn, spec: &TurnSpec, session: Option<&str>, label: &str, events: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String> {
    let init = c.request(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
            "clientInfo": { "name": "maquina", "title": "Maquina", "version": env!("CARGO_PKG_VERSION") }
        }),
        START_LIMIT,
        &mut |c, m| handle(c, m, spec, None, events),
    )?;
    let caps = &init["agentCapabilities"];
    let can_load = caps["loadSession"].as_bool().unwrap_or(false);
    let http = http_mcp_supported(&spec.profile.cli, caps);
    let own = super::extensions::acp_entries(&super::extensions::turn_servers(&spec.state_dir, &spec.profile.id), http);
    let mut list = if http {
        vec![json!({
            "type": "http",
            "name": SERVER_NAME,
            "url": format!("http://127.0.0.1:{}/mcp", spec.mcp_port),
            "headers": [{ "name": "Authorization", "value": format!("Bearer {}", spec.token) }]
        })]
    } else {
        events(TurnEvent::Progress(format!("{label} no admite servidores MCP por HTTP: trabaja sin las herramientas del equipo")));
        vec![]
    };
    list.extend(own);
    let mcp = Value::Array(list);
    let cwd = spec.workspace.to_string_lossy().into_owned();
    let (sid, fresh, opened) = match session {
        Some(s) if can_load => {
            // the agent replays the old conversation while it loads: none of that is this turn's answer
            let r = c
                .request("session/load", json!({ "sessionId": s, "cwd": cwd, "mcpServers": mcp }), START_LIMIT, &mut |c, m| handle(c, m, spec, None, events))
                .map_err(|e| if e == EXITED { e } else { format!("{LOST} ({e})") })?;
            (s.to_string(), false, r)
        }
        Some(_) => return Err(LOST.into()),
        None => {
            let r = c.request("session/new", json!({ "cwd": cwd, "mcpServers": mcp }), START_LIMIT, &mut |c, m| handle(c, m, spec, None, events))?;
            let sid = r["sessionId"].as_str().ok_or("El agente no abrió una sesión")?.to_string();
            (sid, true, r)
        }
    };
    let model = spec.profile.model.trim();
    if !model.is_empty() && model != "default" {
        let set = match config_option(&opened, "model") {
            // current agents: the model is one of the session's config options
            Some(id) => c.request("session/set_config_option", json!({ "sessionId": sid, "configId": id, "value": model }), Duration::from_secs(30), &mut |c, m| handle(c, m, spec, None, events)),
            None => c.request("session/set_model", json!({ "sessionId": sid, "modelId": model }), Duration::from_secs(30), &mut |c, m| handle(c, m, spec, None, events)),
        };
        if let Err(e) = set {
            if e == EXITED {
                return Err(e);
            }
            events(TurnEvent::Progress(format!("No se pudo elegir el modelo {model}: sigo con el del agente")));
        }
    }
    let effort = spec.profile.effort.trim();
    if !effort.is_empty() && effort != "default" {
        if let Some(id) = config_option(&opened, "thought_level") {
            let _ = c.request("session/set_config_option", json!({ "sessionId": sid, "configId": id, "value": effort }), Duration::from_secs(30), &mut |c, m| handle(c, m, spec, None, events));
        }
    }
    let text = turn_prompt(spec, fresh, http);
    let mut out = Collected::default();
    let r = c.request(
        "session/prompt",
        json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": text }] }),
        TURN_LIMIT,
        &mut |c, m| handle(c, m, spec, Some(&mut out), events),
    )?;
    let answer = out.answer();
    if !answer.is_empty() {
        return Ok(TurnOutput { text: answer, session_id: Some(sid), context: 0, window: 0 });
    }
    Err(match r["stopReason"].as_str() {
        Some("refusal") => format!("{label} se negó a responder"),
        Some("cancelled") => "Turno cancelado".into(),
        Some("max_tokens") | Some("max_turn_requests") => format!("{label} llegó a su límite antes de responder"),
        _ => format!("{label} terminó sin respuesta"),
    })
}

/// The id of the session config option of a category ("model", "thought_level", "mode"), if the agent has one.
fn config_option(session: &Value, category: &str) -> Option<String> {
    session["configOptions"]
        .as_array()?
        .iter()
        .find(|o| o["category"].as_str() == Some(category) || o["id"].as_str() == Some(category))
        .and_then(|o| o["id"].as_str())
        .map(str::to_string)
}

fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let tail = lines[lines.len().saturating_sub(n)..].join("\n");
    tail.chars().take(800).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::team::store::Profile;

    fn spec(permission: &str, approve: bool) -> TurnSpec {
        TurnSpec {
            profile: Profile { permission: permission.into(), cli: "gemini".into(), ..Profile::default() },
            prompt: "hola".into(),
            handoff: String::new(),
            workspace: std::env::temp_dir(),
            state_dir: std::env::temp_dir(),
            token: "t".into(),
            mcp_port: 1,
            approver: Some(Arc::new(move |_, _| approve)),
        }
    }

    fn request(kind: &str) -> Value {
        json!({
            "toolCall": { "toolCallId": "1", "title": "Run ls", "kind": kind },
            "options": [
                { "optionId": "yes", "name": "Allow", "kind": "allow_once" },
                { "optionId": "no", "name": "Reject", "kind": "reject_once" }
            ]
        })
    }

    #[test]
    fn permissions_follow_the_profile_then_the_user() {
        let chosen = |p: &str, approve: bool, kind: &str| permission(&spec(p, approve), &request(kind))["outcome"]["optionId"].as_str().unwrap().to_string();
        assert_eq!(chosen("ask", false, "read"), "yes", "reading never asks");
        assert_eq!(chosen("ask", false, "execute"), "no");
        assert_eq!(chosen("ask", true, "execute"), "yes");
        assert_eq!(chosen("edits", false, "edit"), "yes");
        assert_eq!(chosen("edits", false, "execute"), "no");
        assert_eq!(chosen("full", false, "execute"), "yes");
        let none = permission(&spec("ask", false), &json!({ "toolCall": { "kind": "execute" }, "options": [] }));
        assert_eq!(none["outcome"]["outcome"], "cancelled");
    }

    #[test]
    fn the_answer_is_the_text_after_the_last_tool_call() {
        let mut out = Collected::default();
        let (tx, rx) = mpsc::channel::<Value>();
        drop(tx);
        // a connection to nowhere: the updates under test send nothing back
        let mut child = std::process::Command::new(if cfg!(windows) { "cmd" } else { "cat" })
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut c = Conn { stdin: child.stdin.take().unwrap(), rx, next: 1 };
        let s = spec("ask", false);
        let mut notes = vec![];
        let mut ev = |e: TurnEvent| {
            if let TurnEvent::Progress(t) = e {
                notes.push(t)
            }
        };
        for u in [
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Voy a mirar" } }),
            json!({ "sessionUpdate": "tool_call", "toolCallId": "1", "title": "ls", "kind": "execute" }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Hay 3 " } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "archivos" } }),
        ] {
            handle(&mut c, &json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s", "update": u } }), &s, Some(&mut out), &mut ev);
        }
        assert_eq!(out.answer(), "Hay 3 archivos");
        assert_eq!(notes, vec!["ls"]);
        let _ = child.kill();
    }

    #[test]
    fn presets_and_custom_agents_are_acp() {
        assert!(is_acp("gemini") && is_acp("acp") && is_acp("hermes"));
        assert!(!is_acp("claude") && !is_acp("codex"));
    }

    #[test]
    fn antigravity_full_permission_bypasses_its_own_prompts() {
        assert_eq!(antigravity_args("full"), vec!["acp", "--dangerously-skip-permissions"]);
        assert_eq!(antigravity_args("edits"), vec!["acp"]);
        assert_eq!(antigravity_args("ask"), vec!["acp"]);
    }

    #[test]
    fn antigravity_connects_team_tools_through_acp() {
        assert!(is_acp("antigravity"), "The print driver never supplied Maquina's MCP server");
        assert!(http_mcp_supported("antigravity", &json!({"loadSession":true})));
        assert!(!http_mcp_supported("gemini", &json!({})));
        assert!(http_mcp_supported("gemini", &json!({"mcpCapabilities":{"http":true}})));
    }

    #[test]
    fn resumed_turns_refresh_the_market_capability_contract_without_resetting_history() {
        let mut s = spec("ask", false);
        s.prompt = "dime el precio de btc".into();
        s.handoff = "OLD HISTORY: market_quote was unavailable".into();
        let resumed = turn_prompt(&s, false, true);
        assert!(resumed.contains("market_quote"));
        assert!(resumed.contains("currently exposed tools"));
        assert!(resumed.contains("never substitute an unverified price or web range"));
        assert!(resumed.ends_with(&s.prompt));
        assert!(!resumed.contains("OLD HISTORY"), "a resumed session already owns its conversation");
        assert!(turn_prompt(&s, true, true).contains(&s.handoff));
        assert_eq!(turn_prompt(&s, false, false), s.prompt, "do not advertise an MCP connection an adapter cannot accept");
    }
}
