//! Saved conversations for the IDE chat's `/resume`: lists an agent's sessions for a folder and
//! reads back what was said, straight from each CLI's own files. Covers Claude Code (both the
//! terminal and the IDE chat's sessions), Codex, Pi and Mistral Vibe. ACP agents (OpenCode,
//! Antigravity, Gemini…) are asked through the protocol instead, see `acp::list_sessions`.

use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const MAX_SESSIONS: usize = 200;
const MAX_TURNS: usize = 300;
const TITLE_CHARS: usize = 90;
const REPLY_CHARS: usize = 12_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSession {
    pub id: String,
    pub title: String,
    /// Last activity, Unix ms.
    pub updated_at: i64,
    /// "terminal" | "ide" | "" (unknown): where the session was started.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub origin: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTurn {
    pub prompt: String,
    pub reply: String,
    /// Tools the agent ran while answering.
    pub tools: u32,
    pub created_at: i64,
}

fn home() -> Option<PathBuf> {
    crate::usage_ops::home_dir()
}

fn env_dir(var: &str) -> Option<PathBuf> {
    std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// Folder paths compare the way Windows does: case-insensitive, either slash, no trailing slash.
pub fn same_dir(a: &str, b: &str) -> bool {
    fn norm(p: &str) -> String {
        let p = p.trim().trim_start_matches(r"\\?\").replace('\\', "/");
        p.trim_end_matches('/').to_lowercase()
    }
    !a.trim().is_empty() && norm(a) == norm(b)
}

fn mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn ts(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::String(s)) => crate::usage_ops::ts_ms(s).unwrap_or(0),
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        _ => 0,
    }
}

/// One line, collapsed whitespace, cut at `max` characters.
fn one_line(text: &str, max: usize) -> String {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() <= max {
        return clean;
    }
    let mut cut: String = clean.chars().take(max.saturating_sub(1)).collect();
    cut = cut.trim_end().to_string();
    cut.push('…');
    cut
}

fn cap(text: String, max: usize) -> String {
    if text.chars().count() <= max {
        return text;
    }
    let mut cut: String = text.chars().take(max).collect();
    cut.push_str("\n\n…");
    cut
}

fn json_lines(path: &Path) -> impl Iterator<Item = Value> {
    let reader = File::open(path).ok().map(BufReader::new);
    reader
        .into_iter()
        .flat_map(|r| r.lines())
        .map_while(Result::ok)
        .filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
}

/// The first `bytes` of a file as JSON lines (the last, cut line is dropped).
fn head_lines(path: &Path, bytes: u64) -> Vec<Value> {
    let Ok(file) = File::open(path) else { return Vec::new() };
    let mut buf = String::new();
    let _ = file.take(bytes).read_to_string(&mut buf);
    buf.lines().filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok()).collect()
}

/// The last `bytes` of a file as JSON lines (the first, cut line is dropped).
fn tail_lines(path: &Path, bytes: u64) -> Vec<Value> {
    let Ok(mut file) = File::open(path) else { return Vec::new() };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(bytes);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut raw = Vec::new();
    let _ = file.read_to_end(&mut raw);
    let text = String::from_utf8_lossy(&raw);
    let mut lines = text.lines();
    if start > 0 {
        lines.next();
    }
    lines.filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok()).collect()
}

fn push_reply(turn: &mut HistoryTurn, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if !turn.reply.is_empty() {
        turn.reply.push_str("\n\n");
    }
    turn.reply.push_str(text);
}

fn finish(mut turns: Vec<HistoryTurn>) -> Vec<HistoryTurn> {
    if turns.len() > MAX_TURNS {
        turns.drain(..turns.len() - MAX_TURNS);
    }
    for t in &mut turns {
        t.reply = cap(std::mem::take(&mut t.reply), REPLY_CHARS);
    }
    turns
}

fn newest(mut sessions: Vec<StoredSession>) -> Vec<StoredSession> {
    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    sessions.truncate(MAX_SESSIONS);
    sessions
}

// ───────────────────────── Claude Code ─────────────────────────

fn claude_projects() -> Option<PathBuf> {
    Some(env_dir("CLAUDE_CONFIG_DIR").or_else(|| home().map(|h| h.join(".claude")))?.join("projects"))
}

/// Claude names a project folder after its path with every non-alphanumeric character as `-`.
fn claude_project_dir(cwd: &str) -> Option<PathBuf> {
    let encoded: String = cwd
        .trim()
        .trim_end_matches(['\\', '/'])
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let root = claude_projects()?;
    fs::read_dir(&root)
        .ok()?
        .flatten()
        .find(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(&encoded))
        .map(|e| e.path())
}

/// The text of a real prompt typed by the user, or None for tool results, hooks, notices and command echoes.
fn claude_prompt(v: &Value) -> Option<String> {
    if v.get("type").and_then(Value::as_str) != Some("user")
        || v.get("isMeta").and_then(Value::as_bool) == Some(true)
        || v.get("isSidechain").and_then(Value::as_bool) == Some(true)
        || v.get("isCompactSummary").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let text = match v.pointer("/message/content")? {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => {
            if blocks.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")) {
                return None;
            }
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        }
        _ => return None,
    };
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.starts_with('<') || trimmed.starts_with("[Image: source") {
        return None;
    }
    Some(trimmed.to_string())
}

fn claude_sessions(cwd: &str) -> Vec<StoredSession> {
    let Some(dir) = claude_project_dir(cwd) else { return Vec::new() };
    let Ok(entries) = fs::read_dir(&dir) else { return Vec::new() };
    let mut files: Vec<(PathBuf, i64)> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .map(|p| {
            let m = mtime_ms(&p);
            (p, m)
        })
        .collect();
    files.sort_by(|a, b| b.1.cmp(&a.1));
    files.truncate(MAX_SESSIONS);

    let mut out = Vec::new();
    for (path, updated_at) in files {
        let id = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        let mut first_prompt = None;
        let mut origin = String::new();
        for v in head_lines(&path, 256 * 1024) {
            if origin.is_empty() {
                if let Some(e) = v.get("entrypoint").and_then(Value::as_str) {
                    origin = if e.starts_with("sdk") { "ide".into() } else { "terminal".into() };
                }
            }
            if first_prompt.is_none() {
                first_prompt = claude_prompt(&v);
            }
            if first_prompt.is_some() && !origin.is_empty() {
                break;
            }
        }
        // Titles are appended as the session goes: a name given with /rename wins over the automatic one.
        let (mut custom, mut auto) = (None, None);
        for v in tail_lines(&path, 128 * 1024) {
            match v.get("type").and_then(Value::as_str) {
                Some("custom-title") => custom = v.get("customTitle").and_then(Value::as_str).map(str::to_string),
                Some("ai-title") => auto = v.get("aiTitle").and_then(Value::as_str).map(str::to_string),
                Some("summary") if auto.is_none() => auto = v.get("summary").and_then(Value::as_str).map(str::to_string),
                _ => {}
            }
        }
        let Some(title) = custom.or(auto).or(first_prompt).filter(|t| !t.trim().is_empty()) else { continue };
        out.push(StoredSession { id, title: one_line(&title, TITLE_CHARS), updated_at, origin });
    }
    newest(out)
}

fn claude_history(cwd: &str, session_id: &str) -> Result<Vec<HistoryTurn>, String> {
    let file = format!("{session_id}.jsonl");
    let path = claude_project_dir(cwd)
        .map(|d| d.join(&file))
        .filter(|p| p.is_file())
        .or_else(|| {
            // Started in another folder: look through every project.
            fs::read_dir(claude_projects()?).ok()?.flatten().map(|e| e.path().join(&file)).find(|p| p.is_file())
        })
        .ok_or("No encontré esa conversación de Claude")?;
    let mut turns: Vec<HistoryTurn> = Vec::new();
    for v in json_lines(&path) {
        if let Some(prompt) = claude_prompt(&v) {
            turns.push(HistoryTurn { prompt, reply: String::new(), tools: 0, created_at: ts(v.get("timestamp")) });
            continue;
        }
        if v.get("type").and_then(Value::as_str) != Some("assistant") || v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(turn) = turns.last_mut() else { continue };
        for block in v.pointer("/message/content").and_then(Value::as_array).into_iter().flatten() {
            match block.get("type").and_then(Value::as_str) {
                Some("text") => push_reply(turn, block.get("text").and_then(Value::as_str).unwrap_or("")),
                Some("tool_use") => turn.tools += 1,
                _ => {}
            }
        }
    }
    Ok(finish(turns))
}

// ───────────────────────── Codex ─────────────────────────

fn codex_home() -> Option<PathBuf> {
    env_dir("CODEX_HOME").or_else(|| home().map(|h| h.join(".codex")))
}

/// Every rollout file under sessions/YYYY/MM/DD, newest first.
fn codex_rollouts() -> Vec<PathBuf> {
    let Some(root) = codex_home().map(|h| h.join("sessions")) else { return Vec::new() };
    let mut files = Vec::new();
    let mut stack = vec![(root, 0u8)];
    while let Some((dir, depth)) = stack.pop() {
        for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                if depth < 3 {
                    stack.push((path, depth + 1));
                }
            } else if path.file_name().is_some_and(|n| {
                let n = n.to_string_lossy();
                n.starts_with("rollout-") && n.ends_with(".jsonl")
            }) {
                files.push(path);
            }
        }
    }
    // File names start with the creation time, so name order is time order.
    files.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
    files
}

/// Text of a Codex user message, without the instructions and context Codex adds on its own.
fn codex_user_text(text: &str) -> Option<String> {
    let t = text.trim();
    if t.is_empty() || t.starts_with('<') || t.starts_with("# AGENTS.md") {
        return None;
    }
    Some(t.to_string())
}

fn codex_item_text(item: &Value) -> String {
    item.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| c.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
}

fn codex_names() -> std::collections::HashMap<String, String> {
    let mut names = std::collections::HashMap::new();
    if let Some(path) = codex_home().map(|h| h.join("session_index.jsonl")) {
        for v in json_lines(&path) {
            if let (Some(id), Some(name)) = (v.get("id").and_then(Value::as_str), v.get("thread_name").and_then(Value::as_str)) {
                names.insert(id.to_string(), name.to_string());
            }
        }
    }
    names
}

fn codex_sessions(cwd: &str) -> Vec<StoredSession> {
    let names = codex_names();
    let mut out = Vec::new();
    for path in codex_rollouts().into_iter().take(1500) {
        let head = head_lines(&path, 192 * 1024);
        let Some(meta) = head.iter().find(|v| v.get("type").and_then(Value::as_str) == Some("session_meta")) else { continue };
        let p = &meta["payload"];
        if !same_dir(p.get("cwd").and_then(Value::as_str).unwrap_or(""), cwd) {
            continue;
        }
        // Threads that subagents opened have an object as source: not something to resume by hand.
        if p.get("source").is_some_and(Value::is_object) {
            continue;
        }
        let Some(id) = p.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
        let originator = p.get("originator").and_then(Value::as_str).unwrap_or("").to_lowercase();
        let origin = if originator.contains("maquina") {
            "ide"
        } else if originator.contains("tui") || originator.contains("cli") {
            "terminal"
        } else {
            ""
        };
        let first_prompt = head.iter().find_map(|v| {
            let payload = &v["payload"];
            match (v.get("type").and_then(Value::as_str), payload.get("type").and_then(Value::as_str)) {
                (Some("event_msg"), Some("item_completed")) if payload.pointer("/item/type").and_then(Value::as_str) == Some("UserMessage") => {
                    codex_user_text(&codex_item_text(&payload["item"]))
                }
                (Some("event_msg"), Some("user_message")) => codex_user_text(payload.get("message").and_then(Value::as_str).unwrap_or("")),
                _ => None,
            }
        });
        let Some(title) = names.get(&id).cloned().or(first_prompt) else { continue };
        out.push(StoredSession { title: one_line(&title, TITLE_CHARS), updated_at: mtime_ms(&path), origin: origin.into(), id });
        if out.len() >= MAX_SESSIONS {
            break;
        }
    }
    newest(out)
}

fn codex_history(session_id: &str) -> Result<Vec<HistoryTurn>, String> {
    let suffix = format!("{session_id}.jsonl");
    let path = codex_rollouts()
        .into_iter()
        .find(|p| p.file_name().is_some_and(|n| n.to_string_lossy().ends_with(&suffix)))
        .ok_or("No encontré esa conversación de Codex")?;
    let lines: Vec<Value> = json_lines(&path).collect();
    // Newer Codex logs every item as `item_completed`; older ones used user_message / agent_message events.
    let itemized = lines.iter().any(|v| v.pointer("/payload/type").and_then(Value::as_str) == Some("item_completed"));
    let mut turns: Vec<HistoryTurn> = Vec::new();
    for v in &lines {
        let payload = &v["payload"];
        let created_at = ts(v.get("timestamp"));
        match (v.get("type").and_then(Value::as_str), payload.get("type").and_then(Value::as_str)) {
            (Some("event_msg"), Some("item_completed")) => {
                let item = &payload["item"];
                match item.get("type").and_then(Value::as_str).unwrap_or("") {
                    "UserMessage" => {
                        if let Some(prompt) = codex_user_text(&codex_item_text(item)) {
                            turns.push(HistoryTurn { prompt, reply: String::new(), tools: 0, created_at });
                        }
                    }
                    "AgentMessage" => {
                        if let Some(t) = turns.last_mut() {
                            push_reply(t, &codex_item_text(item));
                        }
                    }
                    "Reasoning" => {}
                    _ => {
                        if let Some(t) = turns.last_mut() {
                            t.tools += 1;
                        }
                    }
                }
            }
            (Some("event_msg"), Some("user_message")) if !itemized => {
                if let Some(prompt) = codex_user_text(payload.get("message").and_then(Value::as_str).unwrap_or("")) {
                    turns.push(HistoryTurn { prompt, reply: String::new(), tools: 0, created_at });
                }
            }
            (Some("event_msg"), Some("agent_message")) if !itemized => {
                if let Some(t) = turns.last_mut() {
                    push_reply(t, payload.get("message").and_then(Value::as_str).unwrap_or(""));
                }
            }
            (Some("response_item"), Some("function_call" | "custom_tool_call" | "local_shell_call")) if !itemized => {
                if let Some(t) = turns.last_mut() {
                    t.tools += 1;
                }
            }
            _ => {}
        }
    }
    Ok(finish(turns))
}

// ───────────────────────── Pi ─────────────────────────

fn pi_session_dirs(cwd: &str) -> Vec<PathBuf> {
    let Some(root) = env_dir("PI_CODING_AGENT_SESSION_DIR").or_else(|| home().map(|h| h.join(".pi").join("agent").join("sessions"))) else {
        return Vec::new();
    };
    // Pi names the folder `--<path with \ / : as ->--`; match it, or read each folder's first header.
    let encoded = format!(
        "--{}--",
        cwd.trim().trim_end_matches(['\\', '/']).chars().map(|c| if matches!(c, '\\' | '/' | ':') { '-' } else { c }).collect::<String>()
    );
    let dirs: Vec<PathBuf> = fs::read_dir(&root).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    let direct: Vec<PathBuf> = dirs
        .iter()
        .filter(|d| d.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(&encoded)))
        .cloned()
        .collect();
    if !direct.is_empty() {
        return direct;
    }
    dirs.into_iter()
        .filter(|d| {
            fs::read_dir(d).into_iter().flatten().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|x| x == "jsonl")).is_some_and(|p| {
                head_lines(&p, 4096).first().and_then(|v| v.get("cwd").and_then(Value::as_str)).is_some_and(|c| same_dir(c, cwd))
            })
        })
        .collect()
}

fn pi_text(message: &Value) -> String {
    match message.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn pi_files(cwd: &str) -> Vec<PathBuf> {
    pi_session_dirs(cwd)
        .into_iter()
        .flat_map(|d| fs::read_dir(d).into_iter().flatten().flatten().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect()
}

fn pi_sessions(cwd: &str) -> Vec<StoredSession> {
    let mut out = Vec::new();
    for path in pi_files(cwd) {
        // The system prompt line alone can pass 100 KB, so read line by line until the first prompt.
        let (mut id, mut first_prompt) = (None, None);
        for v in json_lines(&path).take(400) {
            match v.get("type").and_then(Value::as_str) {
                Some("session") if id.is_none() => id = v.get("id").and_then(Value::as_str).map(str::to_string),
                Some("message") if v.pointer("/message/role").and_then(Value::as_str) == Some("user") => {
                    first_prompt = Some(pi_text(&v["message"])).filter(|t| !t.trim().is_empty());
                    if first_prompt.is_some() {
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(id) = id else { continue };
        // A name given with --name is logged as session_info, possibly late in the file.
        let name = tail_lines(&path, 64 * 1024).iter().rev().find_map(|v| {
            (v.get("type").and_then(Value::as_str) == Some("session_info")).then(|| v.get("name").and_then(Value::as_str)).flatten().map(str::to_string)
        });
        let Some(title) = name.or(first_prompt) else { continue };
        out.push(StoredSession { id, title: one_line(&title, TITLE_CHARS), updated_at: mtime_ms(&path), origin: String::new() });
    }
    newest(out)
}

fn pi_history(cwd: &str, session_id: &str) -> Result<Vec<HistoryTurn>, String> {
    let path = pi_files(cwd)
        .into_iter()
        .find(|p| p.file_stem().is_some_and(|s| s.to_string_lossy().ends_with(session_id)))
        .ok_or("No encontré esa conversación de Pi")?;
    let mut turns: Vec<HistoryTurn> = Vec::new();
    for v in json_lines(&path) {
        if v.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let m = &v["message"];
        match m.get("role").and_then(Value::as_str) {
            Some("user") => {
                let prompt = pi_text(m);
                if !prompt.trim().is_empty() {
                    turns.push(HistoryTurn { prompt: prompt.trim().to_string(), reply: String::new(), tools: 0, created_at: ts(v.get("timestamp")) });
                }
            }
            Some("assistant") => {
                let Some(t) = turns.last_mut() else { continue };
                push_reply(t, &pi_text(m));
                t.tools += m
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|blocks| blocks.iter().filter(|b| b.get("type").and_then(Value::as_str).is_some_and(|k| k.to_lowercase().contains("tool"))).count() as u32)
                    .unwrap_or(0);
            }
            _ => {}
        }
    }
    Ok(finish(turns))
}

// ───────────────────────── Mistral Vibe ─────────────────────────

fn vibe_sessions_root() -> Option<PathBuf> {
    Some(env_dir("VIBE_HOME").or_else(|| home().map(|h| h.join(".vibe")))?.join("logs").join("session").join("unified"))
}

fn vibe_sessions(cwd: &str) -> Vec<StoredSession> {
    let Some(root) = vibe_sessions_root() else { return Vec::new() };
    let mut out = Vec::new();
    for dir in fs::read_dir(root).into_iter().flatten().flatten().map(|e| e.path()) {
        let Ok(raw) = fs::read_to_string(dir.join("listing-summary.json")) else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&raw) else { continue };
        let entry = &v["entry"];
        let s = &entry["session"];
        let folder = entry.pointer("/metadata/cwd").and_then(Value::as_str).unwrap_or("");
        if !same_dir(folder, cwd) || s.get("parentSessionId").is_some_and(|p| !p.is_null()) {
            continue;
        }
        let Some(id) = s.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
        let title = s
            .get("title")
            .and_then(Value::as_str)
            .or_else(|| s.get("preview").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        if title.trim().is_empty() {
            continue;
        }
        let updated_at = s.get("updatedAt").and_then(Value::as_i64).unwrap_or_else(|| mtime_ms(&dir));
        out.push(StoredSession { id, title: one_line(&title, TITLE_CHARS), updated_at, origin: String::new() });
    }
    newest(out)
}

fn collect_chunk_ids(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Object(map) => {
            for (k, child) in map {
                if k == "chunks" {
                    out.extend(child.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string));
                } else {
                    collect_chunk_ids(child, out);
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|c| collect_chunk_ids(c, out)),
        _ => {}
    }
}

fn vibe_history(session_id: &str) -> Result<Vec<HistoryTurn>, String> {
    let dir = vibe_sessions_root().map(|r| r.join(session_id)).filter(|d| d.is_dir()).ok_or("No encontré esa conversación de Vibe")?;
    // CURRENT names the live generation; its manifest lists the chunks that hold the conversation.
    let current: Value = serde_json::from_str(&fs::read_to_string(dir.join("CURRENT")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let generation = current.get("generation").and_then(Value::as_str).ok_or("Sesión de Vibe sin generación")?;
    let manifest: Value = serde_json::from_str(&fs::read_to_string(dir.join("generations").join(generation).join("manifest.json")).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let mut ids = Vec::new();
    collect_chunk_ids(&manifest, &mut ids);
    let mut entries: Vec<(i64, Value)> = Vec::new();
    for id in ids {
        let Ok(raw) = fs::read_to_string(dir.join("chunks").join(format!("{id}.json"))) else { continue };
        let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw) else { continue };
        for item in items {
            if item.get("source").and_then(Value::as_str) == Some("history") && item.pointer("/message/role").is_some() {
                entries.push((item.get("turn_index").and_then(Value::as_i64).unwrap_or(0), item));
            }
        }
    }
    entries.sort_by_key(|(i, _)| *i);
    let mut turns: Vec<HistoryTurn> = Vec::new();
    for (_, item) in entries {
        let m = &item["message"];
        // Reasoning comes wrapped in a block with its own `content` and no `text`: only top-level text is said aloud.
        let blocks: Vec<&Value> = m.get("content").and_then(Value::as_array).map(|a| a.iter().collect()).unwrap_or_default();
        let text = blocks.iter().filter_map(|b| b.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n");
        match m.get("role").and_then(Value::as_str) {
            Some("user") if !text.trim().is_empty() => {
                turns.push(HistoryTurn { prompt: text.trim().to_string(), reply: String::new(), tools: 0, created_at: 0 });
            }
            Some("assistant") => {
                if let Some(t) = turns.last_mut() {
                    push_reply(t, &text);
                    t.tools += blocks.iter().filter(|b| b.get("type").and_then(Value::as_str).is_some_and(|k| k.contains("tool"))).count() as u32;
                }
            }
            _ => {}
        }
    }
    Ok(finish(turns))
}

// ───────────────────────── Dispatch ─────────────────────────

/// Sessions read from files, or None when the agent keeps them somewhere only it can reach.
pub fn list_from_files(agent_id: &str, cwd: &str) -> Option<Vec<StoredSession>> {
    match agent_id {
        "claude" => Some(claude_sessions(cwd)),
        "codex" => Some(codex_sessions(cwd)),
        "pi" => Some(pi_sessions(cwd)),
        "mistral" => Some(vibe_sessions(cwd)),
        _ => None,
    }
}

/// What was said in a saved session, or None when the agent replays it itself on resume (ACP).
pub fn history_from_files(agent_id: &str, cwd: &str, session_id: &str) -> Option<Result<Vec<HistoryTurn>, String>> {
    match agent_id {
        "claude" => Some(claude_history(cwd, session_id)),
        "codex" => Some(codex_history(session_id)),
        "pi" => Some(pi_history(cwd, session_id)),
        "mistral" => Some(vibe_history(session_id)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_compare_like_windows() {
        assert!(same_dir(r"D:\WEB2\maquina", "d:/web2/maquina/"));
        assert!(!same_dir(r"D:\WEB2\maquina", r"D:\WEB2\maquina2"));
        assert!(!same_dir("", ""));
    }

    #[test]
    fn titles_are_one_short_line() {
        assert_eq!(one_line("hola\n  mundo", 20), "hola mundo");
        assert_eq!(one_line("abcdefghij", 5), "abcd…");
    }

    #[test]
    fn claude_prompts_skip_tool_results_and_notices() {
        let prompt: Value = serde_json::json!({"type":"user","message":{"role":"user","content":"arregla el panel"}});
        assert_eq!(claude_prompt(&prompt).as_deref(), Some("arregla el panel"));
        let notice: Value = serde_json::json!({"type":"user","message":{"content":"<command-name>/clear</command-name>"}});
        assert!(claude_prompt(&notice).is_none());
        let result: Value = serde_json::json!({"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}});
        assert!(claude_prompt(&result).is_none());
        let meta: Value = serde_json::json!({"type":"user","isMeta":true,"message":{"content":"x"}});
        assert!(claude_prompt(&meta).is_none());
    }

    /// Reads the real stores on this machine: `cargo test --lib agent_chat::history -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_sessions_on_this_machine() {
        let cwd = std::env::var("HISTORY_CWD").unwrap_or_else(|_| r"D:\WEB2\maquina".into());
        for agent in ["claude", "codex", "pi", "mistral"] {
            let sessions = list_from_files(agent, &cwd).unwrap();
            println!("{agent}: {} sessions", sessions.len());
            for s in sessions.iter().take(3) {
                println!("  {} [{}] {} · {}", s.id, s.origin, s.updated_at, s.title);
            }
            if let Some(s) = sessions.first() {
                let turns = history_from_files(agent, &cwd, &s.id).unwrap().unwrap();
                println!("  history: {} turns", turns.len());
                if let Some(t) = turns.first() {
                    println!("    > {} | {} tools | {}", one_line(&t.prompt, 60), t.tools, one_line(&t.reply, 80));
                }
            }
            println!("  started in the IDE chat: {}", sessions.iter().filter(|s| s.origin == "ide").count());
        }
        // ACP agents are asked through the protocol (starts the CLI for a moment).
        for agent in ["opencode", "antigravity"] {
            match super::super::acp::list_sessions(agent, None, &cwd) {
                Ok(s) => println!("{agent}: {} sessions, newest: {:?}", s.len(), s.first().map(|x| &x.title)),
                Err(e) => println!("{agent}: {e}"),
            }
        }
    }
}
