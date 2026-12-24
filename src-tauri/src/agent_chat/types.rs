//! Shared types and process helpers for Maquina's structured IDE agent chat sessions
//! (Claude stream-json, Codex app-server, ACP agents like Antigravity/OpenCode/Gemini/Grok,
//! Pi RPC, and Mistral Vibe streaming).

use crate::cli_chat::{clean_path, hide, resolve};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::Sender;

/// Unified option choice shown in composer pills (effort, mode, speed, etc.).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOptionChoice {
    pub value: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Model advertised by an agent CLI (dynamically probed or returned by session init).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelOption {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_model: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub overflow: bool,
    #[serde(default)]
    pub effort_levels: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default)]
    pub supports_fast_mode: bool,
    #[serde(default)]
    pub service_tiers: Vec<AgentOptionChoice>,
}

/// Dynamic session option (thought_level / effort, mode, speed, fastMode, etc.), modelled on ACP configOptions.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigOption {
    pub id: String,
    pub label: String,
    /// "thought_level" | "mode" | "speed" | "toggle" | "model" | "other"
    pub category: String,
    /// "select" | "boolean"
    pub kind: String,
    #[serde(default)]
    pub choices: Vec<AgentOptionChoice>,
    pub current_value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPermissionModeOption {
    pub id: String,
    pub label: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSlashCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub argument_hint: String,
    #[serde(default)]
    pub group: String,
    /// "/" or "$" or "@"
    #[serde(default = "default_slash")]
    pub trigger: String,
}

fn default_slash() -> String {
    "/".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPermissionOption {
    pub id: String,
    pub label: String,
    /// "allow_once" | "allow_always" | "reject_once" | "reject_always"
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentQuestionOption {
    pub label: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentQuestionItem {
    pub question: String,
    #[serde(default)]
    pub header: String,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub options: Vec<AgentQuestionOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFileChange {
    pub path: String,
    #[serde(default)]
    pub added: usize,
    #[serde(default)]
    pub removed: usize,
    #[serde(default)]
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPlanEntry {
    pub title: String,
    /// "pending" | "in_progress" | "completed"
    pub status: String,
}

/// Envelope emitted over Tauri event `"agent-chat-event"`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatEnvelope {
    pub run_id: Option<String>,
    pub pane_id: String,
    pub event: AgentChatEvent,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentChatEvent {
    #[serde(rename_all = "camelCase")]
    SessionReady {
        session_id: String,
        agent_id: String,
        transport: String,
        models: Vec<AgentModelOption>,
        current_model: String,
        options: Vec<AgentConfigOption>,
        permission_modes: Vec<AgentPermissionModeOption>,
        current_permission_mode: String,
        slash_commands: Vec<AgentSlashCommand>,
        #[serde(skip_serializing_if = "Option::is_none")]
        account_label: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    OptionsUpdated {
        #[serde(skip_serializing_if = "Option::is_none")]
        models: Option<Vec<AgentModelOption>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        current_model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        options: Option<Vec<AgentConfigOption>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        permission_modes: Option<Vec<AgentPermissionModeOption>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        current_permission_mode: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SessionStatus {
        /// "starting" | "ready" | "working" | "waiting" | "error" | "closed"
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TurnStarted {
        turn_id: String,
    },
    /// The agent began a turn nobody typed (it was woken by a finished background task, a timer…).
    #[serde(rename_all = "camelCase")]
    AutoTurnStarted {
        turn_id: String,
        /// the background task that woke it, when that is why (its description)
        #[serde(skip_serializing_if = "Option::is_none")]
        task: Option<String>,
        /// "completed" | "failed" | "stopped"
        #[serde(skip_serializing_if = "Option::is_none")]
        task_status: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TextDelta {
        turn_id: String,
        item_id: String,
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    ThinkingDelta {
        turn_id: String,
        item_id: String,
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolStarted {
        turn_id: String,
        item_id: String,
        call_id: String,
        name: String,
        title: String,
        /// "command" | "edit" | "read" | "search" | "web" | "mcp" | "agent" | "other"
        kind: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
    },
    #[serde(rename_all = "camelCase")]
    ToolDelta {
        turn_id: String,
        item_id: String,
        call_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        output_delta: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ToolCompleted {
        turn_id: String,
        item_id: String,
        call_id: String,
        /// "completed" | "failed"
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        diff: Option<String>,
        #[serde(default)]
        file_changes: Vec<AgentFileChange>,
    },
    #[serde(rename_all = "camelCase")]
    PlanUpdated {
        turn_id: String,
        entries: Vec<AgentPlanEntry>,
    },
    #[serde(rename_all = "camelCase")]
    DiffUpdated {
        turn_id: String,
        files: Vec<AgentFileChange>,
    },
    #[serde(rename_all = "camelCase")]
    TokenUsage {
        used_tokens: u64,
        context_window: u64,
        input_tokens: u64,
        output_tokens: u64,
        /// Where the CLI compacts the conversation on its own, when it says so (Claude Code may do it well
        /// before the model's window ends)
        #[serde(skip_serializing_if = "Option::is_none")]
        compact_at: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    PermissionRequest {
        request_id: String,
        /// "permission" | "question"
        kind: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
        options: Vec<AgentPermissionOption>,
        #[serde(default)]
        questions: Vec<AgentQuestionItem>,
    },
    #[serde(rename_all = "camelCase")]
    PermissionResolved {
        request_id: String,
        decision: String,
    },
    #[serde(rename_all = "camelCase")]
    SkillsList { skills: Vec<super::integrations::Skill> },
    #[serde(rename_all = "camelCase")]
    McpStatus { servers: Vec<super::integrations::ServerStatus>, http_supported: Option<bool> },
    /// Earlier turns of a resumed session, replayed by the agent while it loaded it.
    #[serde(rename_all = "camelCase")]
    HistoryLoaded {
        turns: Vec<super::history::HistoryTurn>,
    },
    #[serde(rename_all = "camelCase")]
    TurnCompleted {
        turn_id: String,
        /// "completed" | "failed" | "cancelled"
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
}

/// Parameters sent from the frontend to start a structured agent chat session.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartSessionParams {
    pub run_id: Option<String>,
    #[serde(default)]
    pub mcp_servers: Vec<super::integrations::RemoteServer>,
    pub pane_id: String,
    pub agent_id: String,
    pub cwd: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub fast_mode: Option<bool>,
    #[serde(default)]
    pub service_tier: Option<String>,
    #[serde(default)]
    pub resume_session_id: Option<String>,
    #[serde(default)]
    pub custom_command: Option<String>,
}

/// Parameters sent from the frontend for a user turn.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnParams {
    pub pane_id: String,
    pub turn_id: String,
    pub prompt: String,
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub service_tier: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub fast_mode: Option<bool>,
}

/// Commands routed from Tauri commands into a running driver thread.
#[derive(Debug)]
pub enum DriverCommand {
    SendTurn {
        turn_id: String,
        prompt: String,
        attachments: Vec<String>,
        model: Option<String>,
        effort: Option<String>,
        service_tier: Option<String>,
        permission_mode: Option<String>,
        fast_mode: Option<bool>,
    },
    SetOption {
        key: String,
        value: String,
    },
    RespondPermission {
        request_id: String,
        option_id: String,
        answers: Option<HashMap<String, String>>,
    },
    StopTurn,
    Compact,
    Close,
}

/// Handle held by `AgentChatManager` for each live pane.
pub struct SessionHandle {
    pub agent_id: String,
    pub cwd: String,
    pub tx: Sender<DriverCommand>,
    pub pid: std::sync::Arc<std::sync::atomic::AtomicU32>,
}

/// Emitter callback so drivers stay decoupled from Tauri's AppHandle and remain unit-testable.
pub type EventSink = std::sync::Arc<dyn Fn(AgentChatEvent) + Send + Sync>;

/// Resolves an npm `.cmd` shim on Windows directly to `node.exe <entry.js>` when possible.
/// This avoids `cmd.exe` argument mangling and guarantees zero console window flashes.
pub fn resolve_direct_command(bin: &str, args: &[String], cwd: &Path) -> Result<Command, String> {
    let path = resolve(bin).ok_or_else(|| format!("{bin} no está instalado o no está en el PATH"))?;
    resolve_direct_path(&path, args, cwd)
}

pub fn resolve_direct_path(path: &Path, args: &[String], cwd: &Path) -> Result<Command, String> {
    let is_cmd = cfg!(target_os = "windows")
        && path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| matches!(e.to_ascii_lowercase().as_str(), "cmd" | "bat"))
            .unwrap_or(false);

    let mut cmd = if is_cmd {
        if let Some((prog, prefix_args)) = unwrap_npm_cmd_shim(path) {
            let mut c = Command::new(prog);
            c.args(prefix_args);
            c.args(args);
            c
        } else {
            // Safe cmd.exe fallback with proper quoting
            let mut c = Command::new("cmd.exe");
            let joined = args.iter().map(|a| quote_cmd_arg(a)).collect::<Vec<_>>().join(" ");
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                c.raw_arg(format!("/d /s /c \"\"{}\" {}\"", path.display(), joined));
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = joined;
                c.arg(path).args(args);
            }
            c
        }
    } else {
        let mut c = Command::new(path);
        c.args(args);
        c
    };

    cmd.current_dir(cwd)
        .env("PATH", clean_path())
        .env("NO_COLOR", "1");
    hide(&mut cmd);
    Ok(cmd)
}

/// Parses standard npm-generated `.cmd` shims (`"%dp0%\node_modules\...\bin.js"`) into direct
/// `(node.exe, [script_path])` or native exe invocations so we never go through `cmd.exe`.
fn unwrap_npm_cmd_shim(shim: &Path) -> Option<(PathBuf, Vec<String>)> {
    let dir = shim.parent()?;
    let text = std::fs::read_to_string(shim).ok()?;
    let dp0 = dir.to_string_lossy();
    // Look for `"%dp0%\..."` referencing a `.js`/`.mjs`/`.cjs` script
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.contains("%dp0%") && (trimmed.contains(".js") || trimmed.contains(".mjs") || trimmed.contains(".cjs")) {
            // Extract quoted path containing %dp0%
            for part in trimmed.split('"') {
                if part.contains("%dp0%") && (part.ends_with(".js") || part.ends_with(".mjs") || part.ends_with(".cjs")) {
                    let rel = part.replace("%dp0%\\", "").replace("%dp0%/", "").replace("%dp0%", "");
                    let script = PathBuf::from(&*dp0).join(rel);
                    if script.is_file() {
                        let node_local = dir.join("node.exe");
                        let node = if node_local.is_file() { node_local } else { resolve("node")? };
                        return Some((node, vec![script.to_string_lossy().into_owned()]));
                    }
                }
            }
        }
        // Native exe shim (e.g. opencode.cmd calling opencode-windows-x64/bin/opencode.exe)
        if trimmed.contains("%dp0%") && trimmed.contains(".exe") {
            for part in trimmed.split('"') {
                if part.contains("%dp0%") && part.to_ascii_lowercase().ends_with(".exe") {
                    let rel = part.replace("%dp0%\\", "").replace("%dp0%/", "").replace("%dp0%", "");
                    let exe = PathBuf::from(&*dp0).join(rel);
                    if exe.is_file() {
                        return Some((exe, vec![]));
                    }
                }
            }
        }
    }
    None
}

fn quote_cmd_arg(arg: &str) -> String {
    if arg.is_empty() || arg.chars().any(|c| c.is_whitespace() || matches!(c, '"' | '&' | '|' | '<' | '>' | '^' | '(' | ')')) {
        format!("\"{}\"", arg.replace('"', "\\\""))
    } else {
        arg.to_string()
    }
}

/// Classifies a tool name into a consistent UI category (drives tool icons & summary counts).
pub fn classify_tool_kind(name: &str, raw_kind: Option<&str>) -> String {
    if let Some(k) = raw_kind {
        match k.to_ascii_lowercase().as_str() {
            "execute" | "bash" | "shell" | "terminal" | "command" => return "command".into(),
            "edit" | "write" | "patch" | "delete" | "move" | "file_change" => return "edit".into(),
            "read" | "view" => return "read".into(),
            "search" | "grep" | "glob" | "find" => return "search".into(),
            "fetch" | "web" | "web_search" | "browser" => return "web".into(),
            "mcp" => return "mcp".into(),
            "agent" | "subagent" | "task" => return "agent".into(),
            _ => {}
        }
    }
    let lower = name.to_ascii_lowercase();
    if lower.starts_with("mcp__") || lower.contains("mcp") {
        "mcp".into()
    } else if matches!(lower.as_str(), "bash" | "shell" | "run_command" | "command_execution" | "exec" | "terminal") || lower.contains("command") || lower.contains("shell") {
        "command".into()
    } else if matches!(lower.as_str(), "edit" | "write" | "multiedit" | "notebookedit" | "edit_file" | "write_file" | "apply_patch" | "file_change" | "replace_file_content") || lower.contains("edit") || lower.contains("write") || lower.contains("patch") {
        "edit".into()
    } else if matches!(lower.as_str(), "read" | "read_file" | "view_file" | "cat" | "ls" | "list_dir") || lower.starts_with("read") || lower.starts_with("view") {
        "read".into()
    } else if matches!(lower.as_str(), "grep" | "glob" | "find" | "find_by_name" | "grep_search" | "ripgrep") || lower.contains("grep") || lower.contains("glob") || lower.contains("search") && !lower.contains("web") {
        "search".into()
    } else if lower.contains("web") || lower.contains("fetch") || lower.contains("http") || lower.contains("url") {
        "web".into()
    } else if lower.contains("agent") || lower == "task" || lower == "invoke_subagent" {
        "agent".into()
    } else {
        "other".into()
    }
}

/// Builds a concise, human-friendly title for a tool call from its name and JSON input.
pub fn humanize_tool_title(name: &str, input: &Value) -> String {
    let lower = name.to_ascii_lowercase();
    if let Some(cmd) = input
        .get("command")
        .or_else(|| input.get("CommandLine"))
        .or_else(|| input.get("command_line"))
        .or_else(|| input.get("cmd"))
        .and_then(Value::as_str)
    {
        let flat = cmd.replace(['\r', '\n'], " ");
        let short: String = flat.trim().chars().take(90).collect();
        return format!("$ {short}");
    }
    if let Some(path) = input
        .get("file_path")
        .or_else(|| input.get("path"))
        .or_else(|| input.get("Path"))
        .or_else(|| input.get("TargetFile"))
        .or_else(|| input.get("AbsolutePath"))
        .and_then(Value::as_str)
    {
        let file = Path::new(path).file_name().and_then(|s| s.to_str()).unwrap_or(path);
        let verb = match classify_tool_kind(name, None).as_str() {
            "edit" => "Editando",
            "read" => "Leyendo",
            _ => name,
        };
        return format!("{verb} {file}");
    }
    if let Some(q) = input
        .get("query")
        .or_else(|| input.get("pattern"))
        .or_else(|| input.get("url"))
        .and_then(Value::as_str)
    {
        let short: String = q.trim().chars().take(72).collect();
        return if lower.contains("web") {
            format!("Buscando en la web: {short}")
        } else {
            format!("Buscando: {short}")
        };
    }
    if let Some(desc) = input.get("description").and_then(Value::as_str) {
        let short: String = desc.trim().chars().take(80).collect();
        if !short.is_empty() {
            return short;
        }
    }
    name.to_string()
}

/// Counts `+` and `-` lines in a unified diff string.
pub fn count_diff_stats(diff: &str) -> (usize, usize) {
    let mut added = 0;
    let mut removed = 0;
    for line in diff.lines() {
        if line.starts_with("+++") || line.starts_with("---") || line.starts_with("@@") {
            continue;
        }
        if line.starts_with('+') {
            added += 1;
        } else if line.starts_with('-') {
            removed += 1;
        }
    }
    (added, removed)
}

/// Format effort values into friendly localized labels.
pub fn effort_label(effort: &str) -> String {
    match effort.to_ascii_lowercase().as_str() {
        "default" => "Predeterminado".into(),
        "off" | "none" => "Desactivado".into(),
        "minimal" => "Mínimo".into(),
        "low" => "Bajo".into(),
        "medium" => "Medio".into(),
        "high" => "Alto".into(),
        "xhigh" => "Extra alto".into(),
        "max" => "Máximo".into(),
        "ultra" => "Ultra".into(),
        other => {
            let mut c = other.chars();
            match c.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
            }
        }
    }
}

/// Format an attachment list into a clean text prefix the agent can read directly from disk.
pub fn format_prompt_with_attachments(prompt: &str, attachments: &[String]) -> String {
    if attachments.is_empty() {
        return prompt.to_string();
    }
    let list = attachments
        .iter()
        .map(|p| format!("- {p}"))
        .collect::<Vec<_>>()
        .join("\n");
    if prompt.trim().is_empty() {
        format!("Archivos adjuntos:\n{list}")
    } else {
        format!("{prompt}\n\nArchivos adjuntos:\n{list}")
    }
}

pub struct LoadedImageAttachment {
    pub path: String,
    pub mime: String,
    pub base64: String,
}

fn sniff_image_mime(path: &Path, bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    match path.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("png") => Some("image/png"),
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("webp") => Some("image/webp"),
        Some("gif") => Some("image/gif"),
        _ => None,
    }
}

/// Splits attachments into readable local image payloads (for native multimodal protocol blocks)
/// and non-image file paths. Keeps a 25 MB cap per image.
pub fn split_image_attachments(attachments: &[String]) -> (Vec<LoadedImageAttachment>, Vec<String>) {
    use base64::Engine as _;
    let mut images = Vec::new();
    let mut others = Vec::new();
    for raw in attachments {
        let p = Path::new(raw);
        let is_img_ext = matches!(
            p.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()).as_deref(),
            Some("png" | "jpg" | "jpeg" | "webp" | "gif")
        );
        if is_img_ext && p.is_file() {
            if let Ok(bytes) = std::fs::read(p) {
                if !bytes.is_empty() && bytes.len() <= 25 * 1024 * 1024 {
                    if let Some(mime) = sniff_image_mime(p, &bytes) {
                        images.push(LoadedImageAttachment {
                            path: raw.clone(),
                            mime: mime.to_string(),
                            base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
                        });
                        continue;
                    }
                }
            }
        }
        others.push(raw.clone());
    }
    (images, others)
}
