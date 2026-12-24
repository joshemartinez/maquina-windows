//! Live voice ("voz en directo"): a full-duplex OpenAI realtime voice reached through the user's Codex sign-in.
//!
//! The window makes a WebRTC offer (microphone track plus the `oai-events` data channel). This module starts a
//! private `codex app-server`, opens an ephemeral *relay* thread that has no tools of its own except one dynamic
//! tool, and asks it for a realtime v3 call over WebRTC. Codex hands the offer to OpenAI and returns the answer
//! SDP; from then on the audio goes straight between the window and OpenAI and never passes through here.
//!
//! When the user asks for something, the realtime model delegates to the relay thread, which calls the dynamic
//! tool. The tool call is handed to the window (`ask` event); the window sends the request to the bot as a normal
//! chat message, waits for its answer and returns it with `live_voice_answer`. The relay then says it aloud, so the
//! voice works for a bot on any provider and model.

use crate::cli_chat::{build, clean_path, hide, resolve};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// The only tool of the relay thread.
pub const ASK_TOOL: &str = "ask_bot";
/// Answers longer than this are summarised by the relay instead of copied word for word: Codex passes at most about
/// 4 KB of a tool result to the voice and copying long text aloud is slow.
pub const LONG_ANSWER_BYTES: usize = 600;
pub const LONG_ANSWER_MARKER: &str = "[[MAQUINA-LONG-ANSWER]]";
const MAX_SDP: usize = 65_536;
const SDP_TIMEOUT: Duration = Duration::from_secs(20);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);

pub const MSG_SIGN_IN: &str = "Inicia sesión en Codex con tu cuenta de ChatGPT para usar la voz en directo.";
pub const MSG_OFF: &str = "La voz en directo de Codex está desactivada. Actívala en Ajustes → Voz → Conversación.";
pub const MSG_DISCONNECTED: &str = "La voz en directo se desconectó.";
pub const MSG_TIMEOUT: &str = "La voz en directo de Codex no arrancó a tiempo. Inténtalo de nuevo.";
pub const MSG_NO_CODEX: &str = "Codex no está instalado. Instálalo y entra con tu cuenta de ChatGPT para usar la voz en directo.";

/// Tool-granting features of Codex that the relay thread must not have. Unknown names are ignored by Codex.
const RELAY_FEATURES_OFF: [&str; 27] = [
    "shell_tool", "unified_exec", "apply_patch_freeform", "apps", "plugins", "hooks", "multi_agent", "js_repl", "browser_use",
    "browser_use_external", "computer_use", "image_generation", "memories", "view_image", "code_mode", "code_mode_host",
    "in_app_browser", "in_app_local_automation", "remote_plugin", "collab", "goals", "tool_search", "tool_suggest",
    "skill_search", "search_tool", "sleep_tool", "web_search_request",
];

// ------------------------------------------------------------------------------------------------ instructions

/// Instructions of the relay thread (the model that sits between the voice and the bot).
pub fn relay_instructions(bot: &str) -> String {
    format!(
        "You connect a live voice conversation to an assistant called \"{bot}\". You never answer anything yourself.\n\
         \n\
         For each request of the user, call the `{ASK_TOOL}` tool once and pass the request exactly as the user said it. \
         Do this for every request, even greetings, small talk and simple questions. Do not call the tool again for the same request.\n\
         \n\
         The tool returns what {bot} answered. Your reply is spoken aloud by a voice, so:\n\
         - If the result begins with the line {LONG_ANSWER_MARKER}, the answer is long: say only its most important facts \
         in at most 150 words, in the language of the answer, using nothing that is not in it. Use plain spoken sentences, \
         with no lists, links, markdown or code. Finish with one short sentence saying that the full answer is in the chat.\n\
         - Otherwise repeat the result word for word. Do not shorten it, explain it or change its form.\n\
         - If the tool fails, say briefly what went wrong."
    )
}

/// The rule of the voice, given as a developer message in the history the call starts with: the realtime model on a
/// ChatGPT sign-in does not read Codex's prompt settings, and a rule appended after the call connects was answered
/// aloud (in English as a user message, with a stray sentence as a developer one).
pub fn voice_rule(bot: &str) -> String {
    format!(
        "You are the voice of {bot}, an assistant that works in the background. Hand every request of the user to the \
         background agent, including greetings, small talk and simple questions, and never answer from your own knowledge. \
         Wait for its result and say only what it says, adding nothing. Always speak the language the user speaks, also \
         for your own short words such as greetings or \"one moment\"; keep that language when a short or unclear phrase \
         sounds like another one, and change it only if the user asks. Do not reply to this message."
    )
}

/// The parameters of `thread/start` for the relay thread.
pub fn relay_thread_params(cwd: &str, bot: &str, mcp_servers: &[String]) -> Value {
    let features: serde_json::Map<String, Value> = RELAY_FEATURES_OFF.iter().map(|f| (f.to_string(), Value::Bool(false))).collect();
    let servers: serde_json::Map<String, Value> = mcp_servers.iter().map(|s| (s.clone(), json!({ "enabled": false }))).collect();
    json!({
        "cwd": cwd,
        "ephemeral": true,
        "sandbox": "read-only",
        "approvalPolicy": "never",
        "baseInstructions": relay_instructions(bot),
        "config": {
            "web_search": "disabled",
            "model_reasoning_effort": "low",
            "features": features,
            "mcp_servers": servers,
            "agents": { "enabled": false },
        },
        "dynamicTools": [{
            "name": ASK_TOOL,
            "description": format!("Gives the user's spoken request to {bot} and returns {bot}'s answer."),
            "inputSchema": {
                "type": "object",
                "properties": { "request": { "type": "string", "description": "The user's request, word for word." } },
                "required": ["request"],
                "additionalProperties": false,
            },
        }],
    })
}

/// The parameters of `thread/realtime/start`.
pub fn realtime_start_params(thread_id: &str, sdp: &str, voice: Option<&str>, bot: &str) -> Value {
    let mut params = json!({
        "threadId": thread_id,
        "outputModality": "audio",
        "transport": { "type": "webrtc", "sdp": sdp },
        // a ChatGPT sign-in only reaches calls that refuse the default v1 protocol
        "version": "v3",
        "includeStartupContext": false,
        "initialItems": [{ "role": "developer", "text": voice_rule(bot) }],
    });
    if let Some(voice) = voice.filter(|v| crate::voice::settings::LIVE_VOICES.contains(v)) {
        params["voice"] = json!(voice);
    }
    params
}

/// What the relay gets back for an answer of the bot.
pub fn tool_result_text(answer: &str, success: bool) -> String {
    let text = redact(answer.trim());
    if success && text.len() > LONG_ANSWER_BYTES {
        format!("{LONG_ANSWER_MARKER}\n{text}")
    } else {
        text
    }
}

/// Removes things that look like credentials before an answer goes to OpenAI.
pub fn redact(text: &str) -> String {
    static PATTERNS: std::sync::OnceLock<Vec<regex::Regex>> = std::sync::OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        [
            r"\bsk-[A-Za-z0-9_\-]{16,}",
            r"\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}",
            r"\bxox[abprs]-[A-Za-z0-9\-]{10,}",
            r"\bAKIA[0-9A-Z]{16}\b",
            r"\bAIza[0-9A-Za-z_\-]{35}\b",
            r"(?i)\bbearer\s+[A-Za-z0-9._\-]{20,}",
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
        ]
        .iter()
        .filter_map(|p| regex::Regex::new(p).ok())
        .collect()
    });
    let mut out = text.to_string();
    for re in patterns {
        out = re.replace_all(&out, "[protegido]").into_owned();
    }
    out
}

/// A plain sentence for an error that Codex reports as raw text.
pub fn friendly_error(raw: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("401") || lower.contains("unauthorized") || lower.contains("requires api key auth") {
        return MSG_SIGN_IN.into();
    }
    if lower.contains("404") && lower.contains("/realtime/calls") {
        return "OpenAI no pudo iniciar la voz en directo. El problema es de OpenAI: inténtalo más tarde.".into();
    }
    if lower.contains("realtime") && (lower.contains("403") || lower.contains("forbidden")) {
        return "OpenAI rechazó iniciar la voz en directo. Inténtalo más tarde, o desactiva la voz en directo en Ajustes → Voz para hablar con respuestas habladas.".into();
    }
    let reason: String = redact(raw.trim()).chars().take(1_000).collect();
    if reason.is_empty() {
        MSG_DISCONNECTED.into()
    } else {
        format!("La voz en directo se detuvo: {reason}")
    }
}

// ------------------------------------------------------------------------------------------------ events

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LiveEvent {
    /// A line of what the user or the voice said: `done` replaces the line, otherwise `text` is appended to it.
    #[serde(rename_all = "camelCase")]
    Transcript { session_id: String, role: String, text: String, done: bool },
    /// The voice hands a request to the bot.
    #[serde(rename_all = "camelCase")]
    Ask { session_id: String, call_id: String, request: String },
    /// The voice gave up waiting for an answer (its turn ended).
    #[serde(rename_all = "camelCase")]
    AskCancelled { session_id: String, call_id: String },
    /// The call is over. `error` is None for a stop the user or the app asked for.
    #[serde(rename_all = "camelCase")]
    Ended { session_id: String, error: Option<String> },
}

pub type Emit = Arc<dyn Fn(LiveEvent) + Send + Sync>;

// ------------------------------------------------------------------------------------------------ JSON-RPC session

/// One `codex app-server` speaking JSON-RPC lines. Generic over the pipes so the tests can play the server.
pub struct Rpc {
    writer: Mutex<Box<dyn Write + Send>>,
    next_id: AtomicI64,
    waiters: Mutex<HashMap<i64, mpsc::Sender<Value>>>,
    closed: AtomicBool,
}

impl Rpc {
    fn new(writer: Box<dyn Write + Send>) -> Self {
        Self { writer: Mutex::new(writer), next_id: AtomicI64::new(1), waiters: Mutex::new(HashMap::new()), closed: AtomicBool::new(false) }
    }

    fn write(&self, value: &Value) -> Result<(), String> {
        // one write per line, so a message never reaches the server in pieces
        let line = format!("{value}\n");
        let mut w = self.writer.lock();
        w.write_all(line.as_bytes()).and_then(|_| w.flush()).map_err(|_| MSG_DISCONNECTED.to_string())
    }

    fn notify(&self, method: &str, params: Option<Value>) -> Result<(), String> {
        let mut v = json!({ "method": method });
        if let Some(p) = params {
            v["params"] = p;
        }
        self.write(&v)
    }

    fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(MSG_DISCONNECTED.into());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.waiters.lock().insert(id, tx);
        if let Err(e) = self.write(&json!({ "id": id, "method": method, "params": params })) {
            self.waiters.lock().remove(&id);
            return Err(e);
        }
        let reply = rx.recv_timeout(timeout);
        self.waiters.lock().remove(&id);
        let reply = reply.map_err(|_| if self.closed.load(Ordering::SeqCst) { MSG_DISCONNECTED.to_string() } else { "Codex no respondió a tiempo.".to_string() })?;
        if let Some(err) = reply.get("error") {
            return Err(err["message"].as_str().unwrap_or("Error de Codex").to_string());
        }
        Ok(reply.get("result").cloned().unwrap_or(Value::Null))
    }

    fn respond(&self, id: &Value, result: Value) -> Result<(), String> {
        self.write(&json!({ "id": id, "result": result }))
    }

    fn respond_error(&self, id: &Value, code: i64, message: &str) -> Result<(), String> {
        self.write(&json!({ "id": id, "error": { "code": code, "message": message } }))
    }

    /// Delivers a response line to whoever waits for it; returns false when the line is something else.
    fn route_response(&self, line: &Value) -> bool {
        if line.get("method").is_some() {
            return false;
        }
        let Some(id) = line.get("id").and_then(Value::as_i64) else { return false };
        if let Some(tx) = self.waiters.lock().remove(&id) {
            let _ = tx.send(line.clone());
        }
        true
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.waiters.lock().clear();
    }
}

/// The part of a running call shared with the line reader.
pub struct Call {
    pub id: String,
    rpc: Rpc,
    thread_id: Mutex<Option<String>>,
    /// The answer SDP, or the error that came instead, while the call starts
    sdp_tx: Mutex<Option<mpsc::Sender<Result<String, String>>>>,
    /// Tool calls waiting for the bot's answer, by their JSON-RPC id
    pending: Mutex<HashMap<String, Value>>,
    answered: Mutex<HashSet<String>>,
    started: AtomicBool,
    ended: AtomicBool,
    emit: Emit,
    child: Mutex<Option<Child>>,
    temp_dir: Mutex<Option<PathBuf>>,
}

impl Call {
    pub fn new(id: String, writer: Box<dyn Write + Send>, emit: Emit) -> Arc<Self> {
        Arc::new(Self {
            id,
            rpc: Rpc::new(writer),
            thread_id: Mutex::new(None),
            sdp_tx: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            answered: Mutex::new(HashSet::new()),
            started: AtomicBool::new(false),
            ended: AtomicBool::new(false),
            emit,
            child: Mutex::new(None),
            temp_dir: Mutex::new(None),
        })
    }

    /// Reads the server's lines until it closes its output.
    pub fn read_lines(self: &Arc<Self>, reader: impl BufRead) {
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
            self.handle_line(&value);
            if self.ended.load(Ordering::SeqCst) {
                break;
            }
        }
        self.rpc.close();
        self.fail_start(MSG_DISCONNECTED.into());
        self.end(Some(MSG_DISCONNECTED.into()));
    }

    fn thread_matches(&self, params: &Value) -> bool {
        let ours = self.thread_id.lock().clone();
        match (ours, params["threadId"].as_str()) {
            (Some(a), Some(b)) => a == b,
            _ => false,
        }
    }

    fn fail_start(&self, error: String) {
        if let Some(tx) = self.sdp_tx.lock().take() {
            let _ = tx.send(Err(error));
        }
    }

    pub fn handle_line(self: &Arc<Self>, line: &Value) {
        if self.rpc.route_response(line) {
            return;
        }
        let Some(method) = line["method"].as_str() else { return };
        let params = &line["params"];
        // a request from the server carries an id
        if let Some(id) = line.get("id").filter(|v| !v.is_null()) {
            self.handle_server_request(id, method, params);
            return;
        }
        if !self.thread_matches(params) {
            return;
        }
        match method {
            "thread/realtime/sdp" => {
                if let (Some(tx), Some(sdp)) = (self.sdp_tx.lock().take(), params["sdp"].as_str()) {
                    let _ = tx.send(Ok(sdp.to_string()));
                }
            }
            "thread/realtime/error" => {
                let message = friendly_error(params["message"].as_str().unwrap_or(""));
                eprintln!("[live-voice] {}", params["message"].as_str().unwrap_or(""));
                if self.started.load(Ordering::SeqCst) {
                    self.end(Some(message));
                } else {
                    self.fail_start(message);
                }
            }
            "thread/realtime/closed" => {
                let reason = params["reason"].as_str().filter(|r| !r.is_empty() && *r != "requested").map(friendly_error);
                if self.started.load(Ordering::SeqCst) {
                    self.end(reason);
                } else {
                    self.fail_start(reason.unwrap_or_else(|| MSG_DISCONNECTED.into()));
                }
            }
            "thread/realtime/transcript/delta" | "thread/realtime/transcript/done" => {
                let done = method.ends_with("done");
                let text = if done { &params["text"] } else { &params["delta"] };
                let role = params["role"].as_str().unwrap_or("assistant");
                if let Some(text) = text.as_str() {
                    (self.emit)(LiveEvent::Transcript {
                        session_id: self.id.clone(),
                        role: if role == "user" { "user".into() } else { "assistant".into() },
                        text: text.chars().take(100_000).collect(),
                        done,
                    });
                }
            }
            // the relay's turn ended: a tool call it was still waiting for is no longer heard
            "item/completed" if params["item"]["type"] == "dynamicToolCall" => {
                let call_id = params["item"]["id"].as_str().unwrap_or("").to_string();
                let stale: Vec<String> = self.pending.lock().iter().filter(|(_, v)| v["callId"] == call_id.as_str()).map(|(k, _)| k.clone()).collect();
                for key in stale {
                    if self.pending.lock().remove(&key).is_some() && !self.answered.lock().contains(&key) {
                        (self.emit)(LiveEvent::AskCancelled { session_id: self.id.clone(), call_id: key });
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_server_request(self: &Arc<Self>, id: &Value, method: &str, params: &Value) {
        let ask = method == "item/tool/call" && params["tool"] == ASK_TOOL && self.thread_matches(params);
        if !ask {
            let _ = self.rpc.respond_error(id, -32601, "Maquina solo atiende la herramienta de la voz.");
            return;
        }
        let request = params["arguments"]["request"].as_str().unwrap_or("").trim().to_string();
        if request.is_empty() {
            let _ = self.rpc.respond(id, tool_response("La petición está vacía.", false));
            return;
        }
        let key = call_key(id);
        self.pending.lock().insert(key.clone(), json!({ "rpcId": id, "callId": params["callId"] }));
        (self.emit)(LiveEvent::Ask { session_id: self.id.clone(), call_id: key, request });
    }

    /// The bot's answer to a tool call.
    pub fn answer(&self, call_id: &str, text: &str, success: bool) -> Result<(), String> {
        let Some(entry) = self.pending.lock().remove(call_id) else {
            // the voice stopped waiting (its turn ended); the answer is still in the chat
            return Ok(());
        };
        self.answered.lock().insert(call_id.to_string());
        self.rpc.respond(&entry["rpcId"], tool_response(&tool_result_text(text, success), success))
    }

    /// Marks the call as running and drops the start channel.
    fn mark_started(&self) {
        self.started.store(true, Ordering::SeqCst);
    }

    /// Ends the call once: stops the process, removes its folder and tells the window.
    pub fn end(&self, error: Option<String>) {
        if self.ended.swap(true, Ordering::SeqCst) {
            return;
        }
        self.rpc.close();
        self.pending.lock().clear();
        if let Some(mut child) = self.child.lock().take() {
            stop_process(&mut child);
        }
        if let Some(dir) = self.temp_dir.lock().take() {
            remove_dir_later(dir);
        }
        (self.emit)(LiveEvent::Ended { session_id: self.id.clone(), error });
    }

    pub fn is_ended(&self) -> bool {
        self.ended.load(Ordering::SeqCst)
    }

    /// Runs the JSON-RPC conversation that opens the call and returns the answer SDP.
    pub fn open(self: &Arc<Self>, cwd: &str, bot: &str, sdp: &str, voice: Option<&str>, still_wanted: &dyn Fn() -> bool) -> Result<String, String> {
        self.rpc.request(
            "initialize",
            json!({ "clientInfo": { "name": "maquina", "title": "Maquina", "version": env!("CARGO_PKG_VERSION") }, "capabilities": { "experimentalApi": true } }),
            RPC_TIMEOUT,
        )?;
        self.rpc.notify("initialized", None)?;
        let account = self.rpc.request("account/read", json!({ "refreshToken": false }), RPC_TIMEOUT)?;
        if account["account"]["type"].as_str() != Some("chatgpt") {
            return Err(MSG_SIGN_IN.into());
        }
        let config = self.rpc.request("config/read", json!({ "includeLayers": false }), RPC_TIMEOUT).unwrap_or(Value::Null);
        let servers: Vec<String> = config["config"]["mcp_servers"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default();
        let thread = self.rpc.request("thread/start", relay_thread_params(cwd, bot, &servers), RPC_TIMEOUT)?;
        let thread_id = thread["thread"]["id"].as_str().ok_or("Codex no abrió la conversación de voz.")?.to_string();
        *self.thread_id.lock() = Some(thread_id.clone());
        if !still_wanted() {
            return Err(MSG_DISCONNECTED.into());
        }
        let (tx, rx) = mpsc::channel();
        *self.sdp_tx.lock() = Some(tx);
        self.rpc.request("thread/realtime/start", realtime_start_params(&thread_id, sdp, voice, bot), RPC_TIMEOUT).map_err(|e| friendly_error(&e))?;
        let answer = match rx.recv_timeout(SDP_TIMEOUT) {
            Ok(result) => result?,
            Err(_) => return Err(MSG_TIMEOUT.into()),
        };
        self.mark_started();
        Ok(answer)
    }

    /// Asks Codex to hang up, then ends the call.
    pub fn hang_up(&self) {
        if let Some(thread_id) = self.thread_id.lock().clone() {
            if self.started.load(Ordering::SeqCst) && !self.is_ended() {
                let _ = self.rpc.request("thread/realtime/stop", json!({ "threadId": thread_id }), Duration::from_secs(5));
            }
        }
        self.end(None);
    }
}

fn call_key(id: &Value) -> String {
    match id {
        Value::String(s) => format!("s:{s}"),
        other => format!("n:{other}"),
    }
}

fn tool_response(text: &str, success: bool) -> Value {
    json!({ "contentItems": [{ "type": "inputText", "text": text }], "success": success })
}

fn stop_process(child: &mut Child) {
    let pid = child.id();
    let _ = child.kill();
    let _ = child.wait();
    if cfg!(target_os = "windows") {
        let mut k = std::process::Command::new("taskkill");
        k.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        hide(&mut k);
        let _ = k.status();
    }
}

/// Windows can keep a folder busy for a few seconds after its process ends.
fn remove_dir_later(dir: PathBuf) {
    std::thread::spawn(move || {
        for _ in 0..10 {
            if std::fs::remove_dir_all(&dir).is_ok() || !dir.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(800));
        }
    });
}

// ------------------------------------------------------------------------------------------------ app state + commands

#[derive(Default)]
pub struct LiveVoiceState {
    current: Mutex<Option<Arc<Call>>>,
    generation: AtomicU64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveVoiceStart {
    pub session_id: String,
    pub sdp: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveVoiceStatus {
    /// codex is on the PATH
    pub installed: bool,
    /// "chatgpt", "apiKey" or None when nobody is signed in
    pub account: Option<String>,
    pub plan: Option<String>,
    /// The sign-in reaches live voice
    pub ready: bool,
    pub voices: Vec<String>,
    pub error: Option<String>,
}

fn spawn_codex(cwd: &std::path::Path) -> Result<Child, String> {
    let path = resolve("codex").ok_or(MSG_NO_CODEX)?;
    let mut cmd = build(&path, &["app-server".to_string()])?;
    cmd.current_dir(cwd).env("PATH", clean_path()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide(&mut cmd);
    cmd.spawn().map_err(|e| format!("No se pudo lanzar Codex: {e}"))
}

/// Keeps the last lines of Codex's log, which explain a failure better than a broken pipe.
fn drain_stderr(child: &mut Child) {
    if let Some(err) = child.stderr.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                if line.contains("ERROR") {
                    eprintln!("[live-voice] {line}");
                }
            }
        });
    }
}

/// Whether this computer's Codex can start a live voice call (a ChatGPT sign-in), and its voices.
#[tauri::command]
pub async fn live_voice_status() -> Result<LiveVoiceStatus, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let voices: Vec<String> = crate::voice::settings::LIVE_VOICES.iter().map(|v| v.to_string()).collect();
        let not_ready = |installed: bool, error: Option<String>| LiveVoiceStatus { installed, account: None, plan: None, ready: false, voices: voices.clone(), error };
        if resolve("codex").is_none() {
            return Ok(not_ready(false, None));
        }
        let dir = std::env::temp_dir();
        let mut child = match spawn_codex(&dir) {
            Ok(c) => c,
            Err(e) => return Ok(not_ready(false, Some(e))),
        };
        drain_stderr(&mut child);
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            stop_process(&mut child);
            return Ok(not_ready(true, Some(MSG_DISCONNECTED.into())));
        };
        let rpc = Arc::new(Rpc::new(Box::new(stdin)));
        let reader = rpc.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    reader.route_response(&v);
                }
            }
            reader.close();
        });
        let result = (|| -> Result<LiveVoiceStatus, String> {
            rpc.request("initialize", json!({ "clientInfo": { "name": "maquina", "title": "Maquina", "version": env!("CARGO_PKG_VERSION") }, "capabilities": { "experimentalApi": true } }), RPC_TIMEOUT)?;
            rpc.notify("initialized", None)?;
            let account = rpc.request("account/read", json!({ "refreshToken": false }), RPC_TIMEOUT)?;
            let kind = account["account"]["type"].as_str().map(str::to_string);
            let listed = rpc.request("thread/realtime/listVoices", json!({}), Duration::from_secs(10)).ok();
            let v3: Vec<String> = listed
                .as_ref()
                .and_then(|l| l["voices"]["v3"].as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).filter(|v| crate::voice::settings::LIVE_VOICES.contains(&v.as_str())).collect())
                .filter(|v: &Vec<String>| !v.is_empty())
                .unwrap_or_else(|| voices.clone());
            Ok(LiveVoiceStatus {
                installed: true,
                ready: kind.as_deref() == Some("chatgpt"),
                plan: account["account"]["planType"].as_str().map(str::to_string),
                account: kind,
                voices: v3,
                error: None,
            })
        })();
        stop_process(&mut child);
        Ok(result.unwrap_or_else(|e| not_ready(true, Some(e))))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Starts a live voice call for a bot and returns Codex's answer SDP. A previous call ends first.
#[tauri::command]
pub async fn live_voice_start(app: AppHandle, bot_name: String, sdp: String) -> Result<LiveVoiceStart, String> {
    let settings = app.try_state::<Arc<crate::voice::VoiceManager>>().map(|v| v.current_settings()).unwrap_or_default();
    if !settings.live_voice {
        return Err(MSG_OFF.into());
    }
    if sdp.trim().is_empty() || sdp.len() > MAX_SDP {
        return Err("La conversación de voz no pudo empezar.".into());
    }
    let state = app.state::<Arc<LiveVoiceState>>().inner().clone();
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    if let Some(previous) = state.current.lock().take() {
        std::thread::spawn(move || previous.hang_up());
    }
    let voice = Some(settings.live_voice_name.clone()).filter(|v| !v.is_empty());
    let bot: String = bot_name.trim().chars().filter(|c| !c.is_control()).take(80).collect();
    let bot = if bot.is_empty() { "the assistant".to_string() } else { bot };
    let emitter = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let id = format!("lv-{}-{generation}", chrono::Utc::now().timestamp_millis());
        let dir = std::env::temp_dir().join(format!("maquina-live-voice-{id}"));
        std::fs::create_dir_all(&dir).map_err(|e| format!("No se pudo preparar la voz en directo: {e}"))?;
        let mut child = match spawn_codex(&dir) {
            Ok(c) => c,
            Err(e) => {
                remove_dir_later(dir);
                return Err(e);
            }
        };
        drain_stderr(&mut child);
        let (stdin, stdout) = match (child.stdin.take(), child.stdout.take()) {
            (Some(i), Some(o)) => (i, o),
            _ => {
                stop_process(&mut child);
                remove_dir_later(dir);
                return Err(MSG_DISCONNECTED.into());
            }
        };
        let emit: Emit = Arc::new(move |event: LiveEvent| {
            let _ = emitter.emit("live-voice", event);
        });
        let call = Call::new(id.clone(), Box::new(stdin), emit);
        *call.child.lock() = Some(child);
        *call.temp_dir.lock() = Some(dir.clone());
        let reader = call.clone();
        std::thread::spawn(move || reader.read_lines(BufReader::new(stdout)));
        let wanted = || state.generation.load(Ordering::SeqCst) == generation;
        match call.open(&dir.to_string_lossy(), &bot, &sdp, voice.as_deref(), &wanted) {
            Ok(answer) if wanted() && !call.is_ended() => {
                *state.current.lock() = Some(call);
                Ok(LiveVoiceStart { session_id: id, sdp: answer })
            }
            Ok(_) => {
                call.hang_up();
                Err(MSG_DISCONNECTED.into())
            }
            Err(e) => {
                // ended quietly: the window shows the error that this start returns
                call.ended.store(true, Ordering::SeqCst);
                call.rpc.close();
                if let Some(mut child) = call.child.lock().take() {
                    stop_process(&mut child);
                }
                if let Some(dir) = call.temp_dir.lock().take() {
                    remove_dir_later(dir);
                }
                Err(e)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The bot's answer to a request of the voice.
#[tauri::command]
pub async fn live_voice_answer(app: AppHandle, session_id: String, call_id: String, text: String, success: bool) -> Result<(), String> {
    let call = app.state::<Arc<LiveVoiceState>>().current.lock().clone();
    match call {
        Some(call) if call.id == session_id && !call.is_ended() => call.answer(&call_id, &text, success),
        _ => Ok(()),
    }
}

/// Ends the live voice call (the given one, or whichever runs when no id is given).
#[tauri::command]
pub async fn live_voice_stop(app: AppHandle, session_id: Option<String>) -> Result<(), String> {
    let state = app.state::<Arc<LiveVoiceState>>().inner().clone();
    let call = {
        let mut current = state.current.lock();
        match (&*current, &session_id) {
            (Some(c), Some(id)) if &c.id != id => None,
            _ => current.take(),
        }
    };
    if session_id.is_none() {
        // a start still running for a window that went away is not wanted either
        state.generation.fetch_add(1, Ordering::SeqCst);
    }
    if let Some(call) = call {
        tauri::async_runtime::spawn_blocking(move || call.hang_up());
    }
    Ok(())
}

/// Ends the call when the app quits.
pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<Arc<LiveVoiceState>>() {
        if let Some(call) = state.current.lock().take() {
            call.end(None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// A writer whose lines the test reads back.
    struct Lines(mpsc::Sender<Value>, Vec<u8>);
    impl Write for Lines {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.1.extend_from_slice(buf);
            while let Some(end) = self.1.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = self.1.drain(..=end).collect();
                let v = serde_json::from_slice::<Value>(&line).expect("every line the client writes is JSON");
                let _ = self.0.send(v);
            }
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// A reader fed line by line by the test (the server's stdout).
    struct Feed(mpsc::Receiver<String>, Vec<u8>);
    impl Read for Feed {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            if self.1.is_empty() {
                match self.0.recv() {
                    Ok(line) => self.1 = format!("{line}\n").into_bytes(),
                    Err(_) => return Ok(0),
                }
            }
            let n = out.len().min(self.1.len());
            out[..n].copy_from_slice(&self.1[..n]);
            self.1.drain(..n);
            Ok(n)
        }
    }

    struct Harness {
        call: Arc<Call>,
        sent: mpsc::Receiver<Value>,
        feed: Mutex<Option<mpsc::Sender<String>>>,
        events: Arc<Mutex<Vec<LiveEvent>>>,
    }

    fn harness() -> Harness {
        let (out_tx, sent) = mpsc::channel();
        let (feed, feed_rx) = mpsc::channel();
        let events = Arc::new(Mutex::new(Vec::new()));
        let log = events.clone();
        let call = Call::new("lv-test".into(), Box::new(Lines(out_tx, Vec::new())), Arc::new(move |e| log.lock().push(e)));
        let reader = call.clone();
        std::thread::spawn(move || reader.read_lines(BufReader::new(Feed(feed_rx, Vec::new()))));
        Harness { call, sent, feed: Mutex::new(Some(feed)), events }
    }

    impl Harness {
        fn next(&self) -> Value {
            self.sent.recv_timeout(Duration::from_secs(5)).expect("the client sent nothing")
        }
        fn reply(&self, request: &Value, result: Value) {
            self.push(json!({ "id": request["id"], "result": result }));
        }
        fn push(&self, v: Value) {
            self.feed.lock().as_ref().expect("server closed").send(v.to_string()).unwrap();
        }
        /// The server closes its output.
        fn close(&self) {
            self.feed.lock().take();
        }
        fn wait_event(&self, pred: impl Fn(&LiveEvent) -> bool) -> LiveEvent {
            for _ in 0..100 {
                if let Some(e) = self.events.lock().iter().find(|e| pred(e)).cloned() {
                    return e;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            panic!("event not seen: {:?}", self.events.lock());
        }
    }

    /// Plays Codex through the whole start and returns the thread id.
    fn open_call(h: &Harness, account: &str) -> std::thread::JoinHandle<Result<String, String>> {
        let call = h.call.clone();
        let opener = std::thread::spawn(move || call.open("C:/tmp/x", "Pepe", "v=offer", Some("cove"), &|| true));
        let init = h.next();
        assert_eq!(init["method"], "initialize");
        assert_eq!(init["params"]["capabilities"]["experimentalApi"], true);
        h.reply(&init, json!({}));
        assert_eq!(h.next()["method"], "initialized");
        let acc = h.next();
        assert_eq!(acc["method"], "account/read");
        h.reply(&acc, json!({ "account": { "type": account } }));
        if account != "chatgpt" {
            return opener;
        }
        let cfg = h.next();
        assert_eq!(cfg["method"], "config/read");
        h.reply(&cfg, json!({ "config": { "mcp_servers": { "github": {}, "notion": {} } } }));
        let start = h.next();
        assert_eq!(start["method"], "thread/start");
        let p = &start["params"];
        assert_eq!((p["ephemeral"].as_bool(), p["sandbox"].as_str(), p["approvalPolicy"].as_str()), (Some(true), Some("read-only"), Some("never")));
        assert_eq!(p["dynamicTools"][0]["name"], ASK_TOOL);
        assert_eq!(p["dynamicTools"][0]["inputSchema"]["required"], json!(["request"]));
        assert_eq!(p["config"]["mcp_servers"]["github"]["enabled"], false);
        assert_eq!(p["config"]["features"]["shell_tool"], false);
        assert_eq!(p["config"]["web_search"], "disabled");
        assert!(p["baseInstructions"].as_str().unwrap().contains("Pepe"));
        h.reply(&start, json!({ "thread": { "id": "th-1" } }));
        let rt = h.next();
        assert_eq!(rt["method"], "thread/realtime/start");
        assert_eq!(rt["params"]["transport"], json!({ "type": "webrtc", "sdp": "v=offer" }));
        assert_eq!((rt["params"]["version"].as_str(), rt["params"]["voice"].as_str()), (Some("v3"), Some("cove")));
        assert_eq!(rt["params"]["includeStartupContext"], false);
        let rule = &rt["params"]["initialItems"][0];
        assert_eq!(rule["role"], "developer", "the rule is history, not something to answer aloud");
        assert!(rule["text"].as_str().unwrap().contains("Pepe") && rule["text"].as_str().unwrap().contains("language the user speaks"));
        h.reply(&rt, json!({}));
        // another thread's answer is not ours
        h.push(json!({ "method": "thread/realtime/sdp", "params": { "threadId": "other", "sdp": "wrong" } }));
        h.push(json!({ "method": "thread/realtime/sdp", "params": { "threadId": "th-1", "sdp": "v=answer" } }));
        opener
    }

    #[test]
    fn opens_a_relay_call_and_returns_the_answer_sdp() {
        let h = harness();
        assert_eq!(open_call(&h, "chatgpt").join().unwrap(), Ok("v=answer".to_string()));
    }

    #[test]
    fn an_api_key_sign_in_is_refused_with_a_plain_sentence() {
        let h = harness();
        assert_eq!(open_call(&h, "apiKey").join().unwrap(), Err(MSG_SIGN_IN.to_string()));
    }

    #[test]
    fn a_realtime_error_during_start_is_mapped() {
        let h = harness();
        let call = h.call.clone();
        let opener = std::thread::spawn(move || call.open("C:/tmp/x", "Pepe", "v=offer", None, &|| true));
        for method in ["initialize", "initialized", "account/read", "config/read", "thread/start", "thread/realtime/start"] {
            let r = h.next();
            assert_eq!(r["method"], method);
            match method {
                "initialized" => {}
                "account/read" => h.reply(&r, json!({ "account": { "type": "chatgpt" } })),
                "thread/start" => h.reply(&r, json!({ "thread": { "id": "th-9" } })),
                "thread/realtime/start" => {
                    assert!(r["params"].get("voice").is_none(), "automatic voice sends no voice");
                    h.reply(&r, json!({}));
                }
                _ => h.reply(&r, json!({})),
            }
        }
        h.push(json!({ "method": "thread/realtime/error", "params": { "threadId": "th-9", "message": "unexpected status 403 Forbidden: realtime websocket handshake failed" } }));
        let err = opener.join().unwrap().unwrap_err();
        assert!(err.starts_with("OpenAI rechazó"), "{err}");
    }

    #[test]
    fn tool_calls_go_to_the_window_and_answers_come_back() {
        let h = harness();
        open_call(&h, "chatgpt").join().unwrap().unwrap();
        // a request of another tool or thread is refused
        h.push(json!({ "id": 40, "method": "item/tool/call", "params": { "threadId": "th-1", "tool": "shell", "arguments": {} } }));
        let refused = h.next();
        assert_eq!((refused["id"].as_i64(), refused["error"]["code"].as_i64()), (Some(40), Some(-32601)));
        // an empty request is answered at once
        h.push(json!({ "id": 41, "method": "item/tool/call", "params": { "threadId": "th-1", "callId": "c0", "tool": ASK_TOOL, "arguments": { "request": "  " } } }));
        let empty = h.next();
        assert_eq!(empty["result"]["success"], false);
        // a real request becomes an `ask` event
        h.push(json!({ "id": 42, "method": "item/tool/call", "params": { "threadId": "th-1", "callId": "c1", "tool": ASK_TOOL, "arguments": { "request": " ¿Qué hora es? " } } }));
        let LiveEvent::Ask { call_id, request, .. } = h.wait_event(|e| matches!(e, LiveEvent::Ask { .. })) else { unreachable!() };
        assert_eq!(request, "¿Qué hora es?");
        h.call.answer(&call_id, "Son las tres.", true).unwrap();
        let answer = h.next();
        assert_eq!(answer["id"], 42);
        assert_eq!(answer["result"], json!({ "contentItems": [{ "type": "inputText", "text": "Son las tres." }], "success": true }));
        // a second answer for the same call is ignored
        h.call.answer(&call_id, "otra", true).unwrap();
        assert!(h.sent.recv_timeout(Duration::from_millis(200)).is_err());
    }

    #[test]
    fn a_tool_call_whose_turn_ended_is_cancelled() {
        let h = harness();
        open_call(&h, "chatgpt").join().unwrap().unwrap();
        h.push(json!({ "id": "x7", "method": "item/tool/call", "params": { "threadId": "th-1", "callId": "c9", "tool": ASK_TOOL, "arguments": { "request": "hola" } } }));
        let LiveEvent::Ask { call_id, .. } = h.wait_event(|e| matches!(e, LiveEvent::Ask { .. })) else { unreachable!() };
        assert_eq!(call_id, "s:x7");
        h.push(json!({ "method": "item/completed", "params": { "threadId": "th-1", "item": { "type": "dynamicToolCall", "id": "c9" } } }));
        h.wait_event(|e| matches!(e, LiveEvent::AskCancelled { call_id, .. } if call_id == "s:x7"));
        h.call.answer(&call_id, "tarde", true).unwrap();
        assert!(h.sent.recv_timeout(Duration::from_millis(200)).is_err(), "nothing is sent for a forgotten call");
    }

    #[test]
    fn transcripts_are_forwarded_and_the_end_is_reported_once() {
        let h = harness();
        open_call(&h, "chatgpt").join().unwrap().unwrap();
        h.push(json!({ "method": "thread/realtime/transcript/delta", "params": { "threadId": "th-1", "role": "user", "delta": "Hola" } }));
        h.push(json!({ "method": "thread/realtime/transcript/done", "params": { "threadId": "th-1", "role": "assistant", "text": "Vale, lo miro." } }));
        h.wait_event(|e| matches!(e, LiveEvent::Transcript { role, text, done: false, .. } if role == "user" && text == "Hola"));
        h.wait_event(|e| matches!(e, LiveEvent::Transcript { role, done: true, .. } if role == "assistant"));
        h.push(json!({ "method": "thread/realtime/closed", "params": { "threadId": "th-1", "reason": "requested" } }));
        h.wait_event(|e| matches!(e, LiveEvent::Ended { error: None, .. }));
        h.close();
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(h.events.lock().iter().filter(|e| matches!(e, LiveEvent::Ended { .. })).count(), 1);
    }

    #[test]
    fn the_server_going_away_ends_the_call_with_a_message() {
        let h = harness();
        open_call(&h, "chatgpt").join().unwrap().unwrap();
        h.close();
        let ended = h.wait_event(|e| matches!(e, LiveEvent::Ended { .. }));
        assert_eq!(ended, LiveEvent::Ended { session_id: "lv-test".into(), error: Some(MSG_DISCONNECTED.into()) });
    }

    #[test]
    fn long_answers_are_marked_for_a_summary_and_secrets_removed() {
        let short = tool_result_text("  Son las tres.  ", true);
        assert_eq!(short, "Son las tres.");
        let long = "palabra ".repeat(100);
        assert!(tool_result_text(&long, true).starts_with(LONG_ANSWER_MARKER));
        assert!(!tool_result_text(&long, false).starts_with(LONG_ANSWER_MARKER), "a failure is never summarised");
        let secret = tool_result_text("tu clave es sk-abcdefghijklmnopqrstuvwx1234 y ya", true);
        assert_eq!(secret, "tu clave es [protegido] y ya");
        assert_eq!(redact("token ghp_abcdefghijklmnopqrstuvwxyz0123456789"), "token [protegido]");
    }

    #[test]
    fn errors_become_plain_sentences() {
        assert_eq!(friendly_error("unexpected status 401 Unauthorized"), MSG_SIGN_IN);
        assert_eq!(friendly_error("realtime conversation requires API key auth"), MSG_SIGN_IN);
        assert!(friendly_error("status 404 Not Found for https://api.openai.com/v1/realtime/calls").contains("El problema es de OpenAI"));
        assert!(friendly_error("unexpected status 403 Forbidden: realtime websocket handshake failed").contains("desactiva la voz en directo"));
        assert_eq!(friendly_error("boom"), "La voz en directo se detuvo: boom");
        assert_eq!(friendly_error(""), MSG_DISCONNECTED);
        assert!(friendly_error(&"x".repeat(5_000)).chars().count() < 1_100);
    }

    #[test]
    fn realtime_params_only_carry_known_voices() {
        assert_eq!(realtime_start_params("t", "s", Some("marin"), "Pepe").get("voice"), None);
        assert_eq!(realtime_start_params("t", "s", Some("viola"), "Pepe")["voice"], "viola");
    }
}
