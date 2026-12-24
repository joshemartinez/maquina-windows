//! Runs one turn of an agent: its CLI in non-interactive mode, resuming the agent's own conversation, with Maquina's
//! MCP server attached so it can reach the team. Output is streamed as JSON lines and turned into progress notes.

use super::store::Profile;
use crate::cli_chat::{build, clean_path, hide, kill_tree, resolve};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// A turn that runs longer than this is stopped: agents may work for a long while, but never forever.
const TURN_LIMIT: Duration = Duration::from_secs(60 * 60);
/// How long a tool call of ours (an approval, a question to the user) may keep the CLI waiting.
const TOOL_TIMEOUT_MS: u64 = 35 * 60 * 1000;
pub const TOKEN_ENV: &str = "MAQUINA_AGENT_TOKEN";
pub const SERVER_NAME: &str = "maquina";

/// Asks the user whether a tool call may run (tool name, its input); true = allowed. Used by the ACP agents, whose
/// permission requests come over the protocol instead of through Maquina's `permission_check` tool.
pub type Approver = Arc<dyn Fn(&str, &Value) -> bool + Send + Sync>;

#[derive(Clone)]
pub struct TurnSpec {
    /// Its `session_id` is the session of the thread this turn runs in
    pub profile: Profile,
    pub prompt: String,
    /// The thread's conversation so far, put before the prompt when the turn starts a new session (empty: none)
    pub handoff: String,
    pub workspace: PathBuf,
    pub state_dir: PathBuf,
    pub token: String,
    pub mcp_port: u16,
    pub approver: Option<Approver>,
}

impl TurnSpec {
    /// The prompt for a turn that starts a new session: the handoff first
    pub fn fresh_prompt(&self) -> String {
        if self.handoff.is_empty() {
            self.prompt.clone()
        } else {
            format!("{}{}", self.handoff, self.prompt)
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TurnOutput {
    pub text: String,
    pub session_id: Option<String>,
    /// Tokens in the conversation's context after this turn, when the CLI says (0 = unknown)
    pub context: u64,
    /// The model's context window, when the CLI reports it (0 = unknown: the catalog decides)
    pub window: u64,
}

pub enum TurnEvent {
    Started(u32),
    Progress(String),
}

pub trait Runner: Send + Sync {
    fn run(&self, spec: &TurnSpec, events: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String>;
}

pub struct CliRunner;

impl Runner for CliRunner {
    fn run(&self, spec: &TurnSpec, events: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String> {
        let first = run_once(spec, spec.profile.session_id.as_deref(), events);
        match first {
            // the saved conversation is gone (deleted by the user, other machine…): start a fresh one
            Err(e) if spec.profile.session_id.is_some() && lost_session(&e) => {
                events(TurnEvent::Progress("La conversación anterior ya no existe; empiezo una nueva".into()));
                run_once(spec, None, events)
            }
            other => other,
        }
    }
}

/// The provider refused the turn because the account ran out of its usage (a plan limit, a rate limit, no credits).
pub(crate) fn usage_limited(err: &str) -> bool {
    let e = err.to_lowercase();
    [
        "usage limit",
        "rate limit",
        "rate_limit",
        "429",
        "quota",
        "credit balance",
        "insufficient_quota",
        "limit reached",
        "limit exceeded",
        "too many requests",
        "out of credits",
        "hit your limit",
        "payment required",
        "402",
    ]
    .iter()
    .any(|p| e.contains(p))
}

/// The conversation no longer fits the model's context window.
pub(crate) fn context_full(err: &str) -> bool {
    let e = err.to_lowercase();
    ["prompt is too long", "context window", "context_length_exceeded", "maximum context length", "context length", "too many tokens", "input is too long"]
        .iter()
        .any(|p| e.contains(p))
}

pub(crate) fn lost_session(err: &str) -> bool {
    let e = err.to_lowercase();
    e.contains("no conversation found")
        || e.contains("session not found")
        || e.contains("no rollout found")
        || e.contains("thread not found")
        || e.contains("conversation not found")
}

fn run_once(spec: &TurnSpec, session: Option<&str>, events: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String> {
    if super::acp::is_acp(&spec.profile.cli) {
        return super::acp::run(spec, session, events);
    }
    // a new session does not know the thread's conversation yet
    let fresh;
    let spec = if session.is_none() && !spec.handoff.is_empty() {
        fresh = TurnSpec { prompt: spec.fresh_prompt(), handoff: String::new(), ..spec.clone() };
        &fresh
    } else {
        spec
    };
    let (cmd, parser, stdin): (Command, Box<dyn LineParser>, bool) = match spec.profile.cli.as_str() {
        "claude" => (claude_command(spec, session)?, Box::new(ClaudeParser::default()), true),
        "codex" => (codex_command(spec, session)?, Box::new(CodexParser::default()), true),
        "opencode" => (opencode_command(spec, session)?, Box::new(OpenCodeParser::default()), true),
        // Antigravity reads its prompt from the arguments
        "antigravity" => (antigravity_command(spec, session)?, Box::new(AntigravityParser::default()), false),
        other => return Err(format!("CLI no soportada: {other}")),
    };
    stream(cmd, if stdin { &spec.prompt } else { "" }, &spec.token, parser, events)
}

/* ---------- Claude Code ---------- */

fn claude_command(spec: &TurnSpec, session: Option<&str>) -> Result<Command, String> {
    let path = resolve("claude").ok_or("Claude Code (claude) no está instalado o no está en el PATH")?;
    let servers = super::extensions::turn_servers(&spec.state_dir, &spec.profile.id);
    let mcp_file = write_claude_mcp(&spec.state_dir, spec.mcp_port, &servers)?;
    let p = &spec.profile;
    let mut args: Vec<String> = vec!["-p".into(), "--output-format".into(), "stream-json".into(), "--verbose".into()];
    args.push("--mcp-config".into());
    args.push(mcp_file.to_string_lossy().into_owned());
    // our own tools never need the user's OK (the risky ones ask through user_ask / permission_check themselves)
    args.push("--allowedTools".into());
    args.push(format!("mcp__{SERVER_NAME}"));
    match p.permission.as_str() {
        "full" => {
            args.push("--permission-mode".into());
            args.push("bypassPermissions".into());
        }
        mode => {
            args.push("--permission-mode".into());
            args.push(if mode == "edits" { "acceptEdits" } else { "manual" }.into());
            // anything that would prompt goes to Maquina, which asks the user
            args.push("--permission-prompt-tool".into());
            args.push(format!("mcp__{SERVER_NAME}__permission_check"));
        }
    }
    match session {
        Some(id) => {
            args.push("--resume".into());
            args.push(id.into());
        }
        None => {
            args.push("--session-id".into());
            args.push(uuid::Uuid::new_v4().to_string());
        }
    }
    if let Some(m) = flag_value(&p.model) {
        args.push("--model".into());
        args.push(m.into());
    }
    if let Some(e) = flag_value(&p.effort) {
        args.push("--effort".into());
        args.push(e.into());
    }
    if !p.project_dirs.is_empty() {
        args.push("--add-dir".into());
        args.extend(p.project_dirs.iter().cloned());
    }
    let mut cmd = build(&path, &args)?;
    cmd.current_dir(&spec.workspace).env("MCP_TOOL_TIMEOUT", TOOL_TIMEOUT_MS.to_string());
    cmd.envs(super::extensions::env_vars(&servers));
    Ok(cmd)
}

/// The MCP config Claude Code loads. The token is not in the file: Claude expands `${VAR}` from the environment.
fn write_claude_mcp(state_dir: &Path, port: u16, servers: &[super::extensions::TurnServer]) -> Result<PathBuf, String> {
    let file = state_dir.join("mcp.json");
    let mut entries = super::extensions::claude_entries(servers);
    entries.insert(
        SERVER_NAME.into(),
        json!({
            "type": "http",
            "url": format!("http://127.0.0.1:{port}/mcp"),
            "headers": { "Authorization": format!("Bearer ${{{TOKEN_ENV}}}") }
        }),
    );
    let body = json!({ "mcpServers": entries });
    super::store::write_atomic(&file, body.to_string().as_bytes())?;
    Ok(file)
}

/* ---------- Codex ---------- */

/// Codex installs as an npm `.cmd` shim, whose arguments cmd.exe would mangle; when its script is there, run it with
/// node directly so paths and TOML values pass untouched.
fn codex_program() -> Result<(PathBuf, Vec<String>), String> {
    let path = resolve("codex").ok_or("Codex (codex) no está instalado o no está en el PATH")?;
    let is_shim = path.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("cmd")).unwrap_or(false);
    if is_shim {
        if let Some(dir) = path.parent() {
            let script = dir.join("node_modules").join("@openai").join("codex").join("bin").join("codex.js");
            let node = dir.join("node.exe");
            let node = if node.is_file() { Some(node) } else { resolve("node") };
            if let (true, Some(node)) = (script.is_file(), node) {
                return Ok((node, vec![script.to_string_lossy().into_owned()]));
            }
        }
    }
    Ok((path, vec![]))
}

fn codex_command(spec: &TurnSpec, session: Option<&str>) -> Result<Command, String> {
    let (program, mut args) = codex_program()?;
    let direct = !args.is_empty() || !program.extension().map(|e| e.eq_ignore_ascii_case("cmd")).unwrap_or(false);
    let p = &spec.profile;
    args.push("exec".into());
    if session.is_some() {
        args.push("resume".into());
    }
    args.extend(["--json".into(), "--skip-git-repo-check".into()]);
    let mut config = vec![
        format!("mcp_servers.{SERVER_NAME}.url=http://127.0.0.1:{}/mcp", spec.mcp_port),
        format!("mcp_servers.{SERVER_NAME}.bearer_token_env_var={TOKEN_ENV}"),
        format!("mcp_servers.{SERVER_NAME}.tool_timeout_sec={}", TOOL_TIMEOUT_MS / 1000),
    ];
    let (extra, codex_env) = super::extensions::codex_config(&super::extensions::turn_servers(&spec.state_dir, &p.id));
    config.extend(extra);
    if p.permission == "full" {
        args.push("--dangerously-bypass-approvals-and-sandbox".into());
    } else {
        // exec cannot stop to ask: work inside the sandbox, and anything outside it fails instead of running
        config.push("sandbox_mode=workspace-write".into());
        config.push("approval_policy=never".into());
        if direct && !p.project_dirs.is_empty() {
            let roots = serde_json::to_string(&p.project_dirs).map_err(|e| e.to_string())?;
            config.push(format!("sandbox_workspace_write.writable_roots={roots}"));
        }
    }
    if let Some(e) = flag_value(&p.effort) {
        config.push(format!("model_reasoning_effort={e}"));
    }
    for c in config {
        args.push("-c".into());
        args.push(c);
    }
    if let Some(m) = flag_value(&p.model) {
        args.push("-m".into());
        args.push(m.into());
    }
    if let Some(id) = session {
        args.push(id.into());
    }
    args.push("-".into());
    let mut cmd = if direct {
        let mut c = Command::new(&program);
        c.args(&args);
        c
    } else {
        build(&program, &args)?
    };
    cmd.current_dir(&spec.workspace).envs(codex_env);
    Ok(cmd)
}

/* ---------- OpenCode ---------- */

/// OpenCode reads `opencode.json` from the folder it runs in: Maquina's MCP server and what the agent may do on its own.
/// It cannot stop to ask in `run` mode, so "ask" keeps it to reading, like Codex.
fn write_opencode_config(workspace: &Path, port: u16, permission: &str, servers: &[super::extensions::TurnServer]) -> Result<(), String> {
    let allow = |on: bool| if on { "allow" } else { "deny" };
    let (edit, bash) = match permission {
        "full" => (true, true),
        "edits" => (true, false),
        _ => (false, false),
    };
    let mut mcp = super::extensions::opencode_entries(servers);
    mcp.insert(
        SERVER_NAME.into(),
        json!({
            "type": "remote",
            "url": format!("http://127.0.0.1:{port}/mcp"),
            // OpenCode fills {env:…} from the environment, so the token never sits in the file
            "headers": { "Authorization": format!("Bearer {{env:{TOKEN_ENV}}}") },
            "enabled": true
        }),
    );
    let body = json!({
        "$schema": "https://opencode.ai/config.json",
        "mcp": mcp,
        "permission": { "edit": allow(edit), "bash": allow(bash), "webfetch": "allow" }
    });
    super::store::write_atomic(&workspace.join("opencode.json"), body.to_string().as_bytes())
}

/// OpenCode takes the reasoning effort as a variant of the model: `provider/model#high`.
fn opencode_model(model: &str, effort: &str) -> String {
    let base = model.split('#').next().unwrap_or(model);
    match flag_value(effort) {
        Some(e) => format!("{base}#{e}"),
        None => base.to_string(),
    }
}

fn opencode_command(spec: &TurnSpec, session: Option<&str>) -> Result<Command, String> {
    let path = resolve("opencode").ok_or("OpenCode (opencode) no está instalado o no está en el PATH")?;
    let p = &spec.profile;
    let servers = super::extensions::turn_servers(&spec.state_dir, &p.id);
    write_opencode_config(&spec.workspace, spec.mcp_port, &p.permission, &servers)?;
    let mut args: Vec<String> = vec!["run".into(), "--format".into(), "json".into()];
    if p.permission == "full" {
        args.push("--auto".into());
    }
    if let Some(id) = session {
        args.push("--session".into());
        args.push(id.into());
    }
    if let Some(m) = flag_value(&p.model) {
        args.push("--model".into());
        args.push(opencode_model(m, &p.effort));
    }
    let mut cmd = build(&path, &args)?;
    cmd.current_dir(&spec.workspace).envs(super::extensions::env_vars(&servers));
    Ok(cmd)
}

/* ---------- Antigravity ---------- */

/// Longest prompt passed as an argument (the Windows command line holds about 32k characters).
const AGY_ARG_LIMIT: usize = 24_000;

fn antigravity_command(spec: &TurnSpec, session: Option<&str>) -> Result<Command, String> {
    let path = resolve("agy").ok_or("Antigravity (agy) no está instalado o no está en el PATH")?;
    let p = &spec.profile;
    // a long message goes to a file in its folder and the argument asks it to read it
    let prompt = if spec.prompt.chars().count() > AGY_ARG_LIMIT {
        let file = spec.workspace.join("maquina-message.md");
        super::store::write_atomic(&file, spec.prompt.as_bytes())?;
        "Lee el archivo maquina-message.md de tu carpeta: es el mensaje de este turno. Atiéndelo como si te lo hubieran escrito aquí.".to_string()
    } else {
        spec.prompt.clone()
    };
    let mut args: Vec<String> = vec!["-p".into(), prompt, "--output-format".into(), "stream-json".into(), "--disable-slash-commands".into()];
    match p.permission.as_str() {
        "full" => args.push("--dangerously-skip-permissions".into()),
        // it cannot stop to ask in print mode: "edits" edits on its own, "ask" only reads and plans
        "edits" => args.extend(["--mode".into(), "accept-edits".into()]),
        _ => args.extend(["--mode".into(), "plan".into()]),
    }
    if let Some(id) = session {
        args.push("--conversation".into());
        args.push(id.into());
    }
    if let Some(m) = flag_value(&p.model) {
        args.push("--model".into());
        args.push(m.into());
    }
    if let Some(e) = flag_value(&p.effort) {
        args.push("--effort".into());
        args.push(e.into());
    }
    for d in &p.project_dirs {
        args.push("--add-dir".into());
        args.push(d.clone());
    }
    let mut cmd = Command::new(&path);
    cmd.args(&args).current_dir(&spec.workspace);
    Ok(cmd)
}

/// Reproduces conversations created by the old print driver, which supplied no
/// Maquina MCP server. Only used to test migration to the current ACP driver.
#[cfg(test)]
pub(super) fn antigravity_legacy_turn(spec: &TurnSpec) -> Result<TurnOutput, String> {
    stream(antigravity_command(spec, None)?, "", &spec.token, Box::new(AntigravityParser::default()), &mut |_| {})
}

fn flag_value(v: &str) -> Option<&str> {
    let v = v.trim();
    (!v.is_empty() && v != "default").then_some(v)
}

/* ---------- streaming ---------- */

trait LineParser {
    /// Reads one line of output; may emit a progress note.
    fn line(&mut self, line: &str, events: &mut dyn FnMut(TurnEvent));
    fn finish(self: Box<Self>, stderr: &str, exited_ok: bool) -> Result<TurnOutput, String>;
}

fn stream(mut cmd: Command, prompt: &str, token: &str, mut parser: Box<dyn LineParser>, events: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String> {
    cmd.env("PATH", clean_path())
        .env("NO_COLOR", "1")
        .env(TOKEN_ENV, token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo lanzar la CLI: {e}"))?;
    let pid = child.id();
    events(TurnEvent::Started(pid));

    if let Some(mut stdin) = child.stdin.take() {
        let text = prompt.to_string();
        // dropping the handle closes stdin, so a CLI that reads its prompt from arguments does not wait on it
        std::thread::spawn(move || {
            if !text.is_empty() {
                let _ = stdin.write_all(text.as_bytes());
            }
        });
    }
    let stderr_reader = child.stderr.take().map(|mut e| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = e.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).to_string()
        })
    });

    // watchdog: a turn that never ends is stopped
    let done = Arc::new(AtomicBool::new(false));
    let timed_out = Arc::new(AtomicBool::new(false));
    {
        let (done, timed_out) = (done.clone(), timed_out.clone());
        std::thread::spawn(move || {
            let start = std::time::Instant::now();
            while !done.load(Ordering::SeqCst) {
                if start.elapsed() > TURN_LIMIT {
                    timed_out.store(true, Ordering::SeqCst);
                    kill_tree(pid);
                    break;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        });
    }

    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines() {
            let Ok(line) = line else { break };
            let line = line.trim();
            if !line.is_empty() {
                parser.line(line, events);
            }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    done.store(true, Ordering::SeqCst);
    let stderr = stderr_reader.map(|t| t.join().unwrap_or_default()).unwrap_or_default();
    if timed_out.load(Ordering::SeqCst) {
        return Err(format!("El turno superó {} minutos y se detuvo", TURN_LIMIT.as_secs() / 60));
    }
    parser.finish(&stderr, status.success())
}

/// Short, single-line description of a tool call for the progress line.
fn describe_tool(name: &str, input: &Value) -> String {
    let name = name.strip_prefix(&format!("mcp__{SERVER_NAME}__")).unwrap_or(name);
    let detail = ["command", "file_path", "path", "pattern", "url", "to", "question", "description", "query", "text"]
        .iter()
        .find_map(|k| input.get(*k).and_then(Value::as_str))
        .unwrap_or("");
    let detail: String = detail.replace(['\n', '\r'], " ").chars().take(140).collect();
    if detail.is_empty() {
        name.to_string()
    } else {
        format!("{name}: {detail}")
    }
}

fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let tail = lines[lines.len().saturating_sub(n)..].join("\n");
    tail.chars().take(800).collect()
}

#[derive(Default)]
struct ClaudeParser {
    session: Option<String>,
    result: Option<(bool, String)>,
    last_text: String,
    /// the context of the latest model call: everything it read plus what it wrote
    context: u64,
    /// the context window Claude Code reports for the model (`modelUsage.*.contextWindow`)
    window: u64,
}

impl LineParser for ClaudeParser {
    fn line(&mut self, line: &str, events: &mut dyn FnMut(TurnEvent)) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        if let Some(id) = v.get("session_id").and_then(Value::as_str) {
            self.session = Some(id.to_string());
        }
        match v.get("type").and_then(Value::as_str) {
            Some("assistant") => {
                let u = &v["message"]["usage"];
                let total: u64 = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"]
                    .iter()
                    .filter_map(|k| u[*k].as_u64())
                    .sum();
                if total > 0 {
                    self.context = total;
                }
                for c in v["message"]["content"].as_array().into_iter().flatten() {
                    match c.get("type").and_then(Value::as_str) {
                        Some("tool_use") => events(TurnEvent::Progress(describe_tool(c["name"].as_str().unwrap_or("tool"), &c["input"]))),
                        Some("text") => {
                            if let Some(t) = c["text"].as_str() {
                                self.last_text = t.to_string();
                            }
                        }
                        _ => {}
                    }
                }
            }
            Some("result") => {
                let is_error = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                let text = v.get("result").and_then(Value::as_str).unwrap_or("").to_string();
                let text = if text.is_empty() && is_error { v["subtype"].as_str().unwrap_or("error").to_string() } else { text };
                self.result = Some((is_error, text));
                // the main model has the largest window; small helper models (titles, summaries) report theirs too
                if let Some(w) = v["modelUsage"].as_object().and_then(|m| m.values().filter_map(|u| u["contextWindow"].as_u64()).max()) {
                    self.window = w;
                }
            }
            _ => {}
        }
    }

    fn finish(self: Box<Self>, stderr: &str, exited_ok: bool) -> Result<TurnOutput, String> {
        match self.result {
            Some((false, text)) => Ok(TurnOutput { text: if text.trim().is_empty() { self.last_text } else { text }, session_id: self.session, context: self.context, window: self.window }),
            Some((true, text)) => Err(text),
            None if exited_ok && !self.last_text.is_empty() => Ok(TurnOutput { text: self.last_text, session_id: self.session, context: self.context, window: self.window }),
            None => Err(if stderr.trim().is_empty() { "Claude Code terminó sin respuesta".into() } else { last_lines(stderr, 8) }),
        }
    }
}

#[derive(Default)]
struct CodexParser {
    session: Option<String>,
    last_text: String,
    failed: Option<String>,
    last_error: Option<String>,
}

impl LineParser for CodexParser {
    fn line(&mut self, line: &str, events: &mut dyn FnMut(TurnEvent)) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        match v.get("type").and_then(Value::as_str) {
            Some("thread.started") => self.session = v["thread_id"].as_str().map(str::to_string),
            Some("item.started") | Some("item.completed") => {
                let item = &v["item"];
                match item["type"].as_str() {
                    Some("agent_message") if v["type"] == "item.completed" => {
                        if let Some(t) = item["text"].as_str() {
                            self.last_text = t.to_string();
                        }
                    }
                    Some("command_execution") if v["type"] == "item.started" => {
                        events(TurnEvent::Progress(describe_tool("shell", &json!({ "command": item["command"] }))))
                    }
                    Some("mcp_tool_call") if v["type"] == "item.started" => {
                        events(TurnEvent::Progress(describe_tool(item["tool"].as_str().unwrap_or("mcp"), &item["arguments"])))
                    }
                    Some("file_change") if v["type"] == "item.completed" => events(TurnEvent::Progress("edita archivos".into())),
                    _ => {}
                }
            }
            Some("turn.failed") => self.failed = Some(v["error"]["message"].as_str().unwrap_or("error").to_string()),
            Some("error") => {
                let msg = v["message"].as_str().unwrap_or("").to_string();
                if !msg.to_lowercase().starts_with("reconnecting") {
                    self.last_error = Some(msg);
                }
            }
            _ => {}
        }
    }

    fn finish(self: Box<Self>, stderr: &str, exited_ok: bool) -> Result<TurnOutput, String> {
        if let Some(e) = self.failed {
            return Err(e);
        }
        if !self.last_text.trim().is_empty() {
            return Ok(TurnOutput { text: self.last_text, session_id: self.session, context: 0, window: 0 });
        }
        Err(self
            .last_error
            .or_else(|| (!stderr.trim().is_empty()).then(|| last_lines(stderr, 8)))
            .unwrap_or_else(|| if exited_ok { "Codex terminó sin respuesta".into() } else { "Codex terminó con error".into() }))
    }
}

/// `opencode run --format json`: one event per line, each with the `sessionID`; text arrives as parts with an id.
#[derive(Default)]
struct OpenCodeParser {
    session: Option<String>,
    /// part id -> text, in arrival order (a part may be sent again as it grows)
    parts: Vec<(String, String)>,
    error: Option<String>,
    /// tokens of the latest step: read, cached and written
    context: u64,
}

impl LineParser for OpenCodeParser {
    fn line(&mut self, line: &str, events: &mut dyn FnMut(TurnEvent)) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        if let Some(id) = v.get("sessionID").and_then(Value::as_str) {
            self.session = Some(id.to_string());
        }
        let part = &v["part"];
        match v.get("type").and_then(Value::as_str) {
            Some("text") => {
                let Some(text) = part["text"].as_str() else { return };
                let id = part["id"].as_str().unwrap_or("").to_string();
                match self.parts.iter_mut().find(|(pid, _)| !id.is_empty() && *pid == id) {
                    Some(slot) => slot.1 = text.to_string(),
                    None => self.parts.push((id, text.to_string())),
                }
            }
            Some("tool_use") => {
                let name = part["tool"].as_str().unwrap_or("tool");
                events(TurnEvent::Progress(describe_tool(name, &part["state"]["input"])));
            }
            Some("step_finish") => {
                let t = &part["tokens"];
                let total = [&t["input"], &t["output"], &t["cache"]["read"], &t["cache"]["write"]].iter().filter_map(|x| x.as_u64()).sum::<u64>();
                if total > 0 {
                    self.context = total;
                }
            }
            Some("error") => {
                let e = &v["error"];
                let msg = e["message"].as_str().or_else(|| e["data"]["message"].as_str()).or_else(|| e["name"].as_str()).unwrap_or("error");
                self.error = Some(msg.to_string());
            }
            _ => {}
        }
    }

    fn finish(self: Box<Self>, stderr: &str, exited_ok: bool) -> Result<TurnOutput, String> {
        let text = self.parts.into_iter().map(|(_, t)| t).collect::<Vec<_>>().join("\n\n");
        if !text.trim().is_empty() {
            return Ok(TurnOutput { text: text.trim().to_string(), session_id: self.session, context: self.context, window: 0 });
        }
        Err(self
            .error
            .or_else(|| (!stderr.trim().is_empty()).then(|| last_lines(stderr, 8)))
            .unwrap_or_else(|| if exited_ok { "OpenCode terminó sin respuesta".into() } else { "OpenCode terminó con error".into() }))
    }
}

/// `agy --output-format stream-json`: an init with the conversation id, step updates (text arrives as deltas) and a result.
#[derive(Default)]
struct AntigravityParser {
    session: Option<String>,
    text: String,
    /// steps already reported as progress
    seen: Vec<u64>,
    result: Option<(bool, String)>,
}

impl LineParser for AntigravityParser {
    fn line(&mut self, line: &str, events: &mut dyn FnMut(TurnEvent)) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        match v.get("event").and_then(Value::as_str) {
            Some("init") => self.session = v["conversation_id"].as_str().map(str::to_string),
            Some("step_update") => {
                let s = &v["step_update"];
                match s["step_type"].as_str() {
                    Some("agent_response") => {
                        if let Some(d) = s["text_delta"].as_str() {
                            self.text.push_str(d);
                        }
                    }
                    Some("user_input") | None => {}
                    Some(kind) => {
                        let idx = s["step_index"].as_u64().unwrap_or(u64::MAX);
                        if !self.seen.contains(&idx) {
                            self.seen.push(idx);
                            events(TurnEvent::Progress(kind.replace('_', " ")));
                        }
                    }
                }
            }
            Some("result") => {
                let r = &v["result"];
                if let Some(id) = r["conversation_id"].as_str() {
                    self.session = Some(id.to_string());
                }
                let ok = r["status"].as_str().map(|s| s.eq_ignore_ascii_case("success")).unwrap_or(false);
                let text = r["response"].as_str().or_else(|| r["error"].as_str()).unwrap_or("").to_string();
                self.result = Some((ok, if text.is_empty() { r["status"].as_str().unwrap_or("error").to_string() } else { text }));
            }
            Some("error") => self.result = Some((false, v["error"].as_str().or_else(|| v["error"]["message"].as_str()).unwrap_or("error").to_string())),
            _ => {}
        }
    }

    fn finish(self: Box<Self>, stderr: &str, exited_ok: bool) -> Result<TurnOutput, String> {
        match self.result {
            Some((true, text)) => {
                let text = if text.trim().is_empty() { self.text } else { text };
                Ok(TurnOutput { text: text.trim().to_string(), session_id: self.session, context: 0, window: 0 })
            }
            Some((false, text)) => Err(text),
            None if exited_ok && !self.text.trim().is_empty() => Ok(TurnOutput { text: self.text.trim().to_string(), session_id: self.session, context: 0, window: 0 }),
            None => Err(if stderr.trim().is_empty() { "Antigravity terminó sin respuesta".into() } else { last_lines(stderr, 8) }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_json_gives_session_progress_and_text() {
        let (notes, out) = feed(
            Box::new(OpenCodeParser::default()),
            &[
                r#"{"type":"step_start","sessionID":"ses_1","part":{}}"#,
                r#"{"type":"tool_use","sessionID":"ses_1","part":{"tool":"bash","state":{"input":{"command":"ls"}}}}"#,
                r#"{"type":"text","sessionID":"ses_1","part":{"id":"p1","text":"Hol"}}"#,
                r#"{"type":"text","sessionID":"ses_1","part":{"id":"p1","text":"Hola"}}"#,
                r#"{"type":"step_finish","sessionID":"ses_1","part":{"tokens":{"input":100,"output":20,"reasoning":0,"cache":{"read":9000,"write":0}}}}"#,
            ],
        );
        assert_eq!(notes, vec!["bash: ls"]);
        assert_eq!(out.unwrap(), TurnOutput { text: "Hola".into(), session_id: Some("ses_1".into()), context: 9_120, window: 0 });
    }

    #[test]
    fn opencode_error_reaches_the_user() {
        let (_, out) = feed(
            Box::new(OpenCodeParser::default()),
            &[r#"{"type":"error","sessionID":"s","error":{"type":"provider.auth","message":"This API key has expired."}}"#],
        );
        assert_eq!(out.unwrap_err(), "This API key has expired.");
    }

    #[test]
    fn antigravity_stream_gives_conversation_and_response() {
        let (notes, out) = feed(
            Box::new(AntigravityParser::default()),
            &[
                r#"{"event":"init","conversation_id":"c-1","init":{}}"#,
                r#"{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"user_input"}}"#,
                r#"{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"run_command"}}"#,
                r#"{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"run_command"}}"#,
                r#"{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"ok"}}"#,
                r#"{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"ok\n"}}"#,
            ],
        );
        assert_eq!(notes, vec!["run command"]);
        assert_eq!(out.unwrap(), TurnOutput { text: "ok".into(), session_id: Some("c-1".into()), context: 0, window: 0 });
    }

    #[test]
    fn opencode_config_keeps_the_token_out_and_maps_permissions() {
        let dir = std::env::temp_dir().join(format!("maquina-oc-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        write_opencode_config(&dir, 47615, "ask", &[]).unwrap();
        let body = std::fs::read_to_string(dir.join("opencode.json")).unwrap();
        assert!(body.contains("{env:MAQUINA_AGENT_TOKEN}") && body.contains(r#""bash":"deny""#) && body.contains(r#""edit":"deny""#), "{body}");
        write_opencode_config(&dir, 47615, "full", &[]).unwrap();
        let body = std::fs::read_to_string(dir.join("opencode.json")).unwrap();
        assert!(body.contains(r#""bash":"allow""#), "{body}");
        let _ = std::fs::remove_dir_all(dir);
    }

    fn feed(mut p: Box<dyn LineParser>, lines: &[&str]) -> (Vec<String>, Result<TurnOutput, String>) {
        let mut notes = vec![];
        for l in lines {
            p.line(l, &mut |e| {
                if let TurnEvent::Progress(t) = e {
                    notes.push(t)
                }
            });
        }
        (notes, p.finish("", true))
    }

    #[test]
    fn opencode_effort_is_a_model_variant() {
        assert_eq!(opencode_model("mistral/deepseek-v4-1-flash", "high"), "mistral/deepseek-v4-1-flash#high");
        assert_eq!(opencode_model("mistral/deepseek-v4-1-flash#low", "default"), "mistral/deepseek-v4-1-flash");
        assert_eq!(opencode_model("a/b#low", "max"), "a/b#max");
    }

    #[test]
    fn claude_stream_gives_session_progress_and_result() {
        let (notes, out) = feed(
            Box::new(ClaudeParser::default()),
            &[
                r#"{"type":"system","subtype":"init","session_id":"s-1"}"#,
                r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"pnpm test\nmore"}}]}}"#,
                r#"{"type":"assistant","message":{"usage":{"input_tokens":5,"cache_creation_input_tokens":1000,"cache_read_input_tokens":20000,"output_tokens":300},"content":[{"type":"tool_use","name":"mcp__maquina__team_send","input":{"to":"db-1","text":"hi"}}]}}"#,
                r#"{"type":"result","subtype":"success","is_error":false,"result":"Listo","session_id":"s-1","modelUsage":{"claude-haiku-5-5":{"contextWindow":200000},"claude-opus-5-5":{"contextWindow":1000000}}}"#,
            ],
        );
        assert_eq!(notes, vec!["Bash: pnpm test more", "team_send: db-1"]);
        assert_eq!(out.unwrap(), TurnOutput { text: "Listo".into(), session_id: Some("s-1".into()), context: 21_305, window: 1_000_000 });
    }

    #[test]
    fn claude_error_result_is_an_error() {
        let (_, out) = feed(Box::new(ClaudeParser::default()), &[r#"{"type":"result","is_error":true,"result":"No conversation found with session ID: x"}"#]);
        let e = out.unwrap_err();
        assert!(lost_session(&e), "{e}");
    }

    #[test]
    fn codex_jsonl_gives_thread_and_last_message() {
        let (notes, out) = feed(
            Box::new(CodexParser::default()),
            &[
                r#"{"type":"thread.started","thread_id":"t-9"}"#,
                r#"{"type":"error","message":"Reconnecting... 1/5"}"#,
                r#"{"type":"item.started","item":{"type":"command_execution","command":"ls"}}"#,
                r#"{"type":"item.completed","item":{"type":"agent_message","text":"Hecho"}}"#,
                r#"{"type":"turn.completed"}"#,
            ],
        );
        assert_eq!(notes, vec!["shell: ls"]);
        assert_eq!(out.unwrap(), TurnOutput { text: "Hecho".into(), session_id: Some("t-9".into()), context: 0, window: 0 });
    }

    #[test]
    fn codex_failure_reports_the_reason() {
        let (_, out) = feed(Box::new(CodexParser::default()), &[r#"{"type":"turn.failed","error":{"message":"402 Payment Required"}}"#]);
        assert_eq!(out.unwrap_err(), "402 Payment Required");
    }

    #[test]
    fn claude_mcp_file_holds_no_token() {
        let dir = std::env::temp_dir().join(format!("maquina-mcp-{}", uuid::Uuid::new_v4().simple()));
        let f = write_claude_mcp(&dir, 47615, &[]).unwrap();
        let body = std::fs::read_to_string(&f).unwrap();
        assert!(body.contains("http://127.0.0.1:47615/mcp") && body.contains("${MAQUINA_AGENT_TOKEN}"), "{body}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
