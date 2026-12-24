//! Conversations of the coding agents running in the desktop's terminals, read from the agents' own session logs so
//! the phone shows them as a chat instead of a terminal screen. Claude Code and Codex keep such logs; other agents
//! are shown as a terminal.
use super::terminal::{error, gone, pane, ApiResult, Desk};
use super::*;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read as _, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// How long a read waits for something new before answering with what there is.
const WAIT: Duration = Duration::from_secs(20);
const POLL: Duration = Duration::from_millis(300);
/// Events a phone gets at most in one answer (the newest ones).
const PAGE: usize = 400;
const MAX_TEXT: usize = 40_000;
const MAX_DETAIL: usize = 240;
/// A log written this long before the agent appeared in the pane can still be its log (resumed conversations).
const SLACK_MS: i64 = 5_000;
/// How far back a conversation is still taken as the one of an agent found again (after Maquina restarts).
const RECENT_MS: i64 = 12 * 3_600_000;

/// One thing that happened in a conversation, in order.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Event {
    /// "user", "text" (the agent's words), "tool" (something the agent did) or "note" (compaction, interruption)
    kind: &'static str,
    text: String,
    /// For tools: "command", "read", "edit", "search", "web", "agent", "todo" or "tool"
    #[serde(skip_serializing_if = "Option::is_none")]
    tool: Option<&'static str>,
    at: i64,
}

impl Event {
    fn new(kind: &'static str, text: impl Into<String>, at: i64) -> Self {
        Self { kind, text: clip(text.into(), MAX_TEXT), tool: None, at }
    }
    fn tool(tool: &'static str, text: impl Into<String>, at: i64) -> Self {
        Self { kind: "tool", text: clip(text.into(), MAX_DETAIL), tool: Some(tool), at }
    }
}

fn clip(mut text: String, max: usize) -> String {
    if text.len() > max {
        let mut cut = max;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push('…');
    }
    text
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Kind {
    Claude,
    Codex,
}

impl Kind {
    fn of(agent: &str) -> Option<Self> {
        match agent {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            _ => None,
        }
    }
}

/// A log read so far: where it ended and what it held.
struct Log {
    path: PathBuf,
    kind: Kind,
    offset: u64,
    partial: Vec<u8>,
    events: Vec<Event>,
    title: Option<String>,
    /// Codex logs written by recent versions carry clean items; older ones only plain messages.
    items: bool,
}

impl Log {
    fn new(path: PathBuf, kind: Kind) -> Self {
        Self { path, kind, offset: 0, partial: Vec::new(), events: Vec::new(), title: None, items: false }
    }

    /// Reads what was appended since the last time (everything when the file was replaced).
    fn update(&mut self) {
        let Ok(mut file) = std::fs::File::open(&self.path) else { return };
        let len = file.metadata().map(|m| m.len()).unwrap_or(0);
        if len < self.offset {
            *self = Self::new(self.path.clone(), self.kind);
        }
        if len == self.offset || file.seek(SeekFrom::Start(self.offset)).is_err() {
            return;
        }
        let mut bytes = std::mem::take(&mut self.partial);
        if file.take(len - self.offset).read_to_end(&mut bytes).is_err() {
            return;
        }
        self.offset = len;
        let complete = bytes.iter().rposition(|b| *b == b'\n').map(|i| i + 1).unwrap_or(0);
        self.partial = bytes.split_off(complete);
        for line in bytes.split(|b| *b == b'\n') {
            let Ok(value) = serde_json::from_slice::<Value>(line) else { continue };
            match self.kind {
                Kind::Claude => claude_line(&value, &mut self.events, &mut self.title),
                Kind::Codex => codex_line(&value, &mut self.events, &mut self.title, &mut self.items),
            }
        }
    }

    fn id(&self) -> String {
        self.path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
    }
}

fn at(value: &Value) -> i64 {
    value["timestamp"].as_str().and_then(crate::usage_ops::ts_ms).unwrap_or(0)
}

/// Removes what the agent's harness adds to a typed message (reminders, pasted-content wrappers stay as text).
fn strip_reminders(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("<system-reminder>") {
        out.push_str(&rest[..start]);
        match rest[start..].find("</system-reminder>") {
            Some(end) => rest = &rest[start + end + "</system-reminder>".len()..],
            None => {
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// What the user typed, from a Claude Code user record; None for what the harness wrote in the user's name.
fn claude_user_text(content: &Value) -> Option<String> {
    let mut parts = Vec::new();
    match content {
        Value::String(text) => parts.push(text.clone()),
        Value::Array(blocks) => {
            for block in blocks {
                match block["type"].as_str() {
                    Some("text") => parts.push(block["text"].as_str().unwrap_or_default().to_string()),
                    Some("image") => parts.push("[Imagen]".into()),
                    _ => {}
                }
            }
        }
        _ => {}
    }
    let text = strip_reminders(&parts.join("\n"));
    if text.is_empty() {
        return None;
    }
    // slash commands the user ran: show the command itself
    if let Some(start) = text.find("<command-name>") {
        let name = &text[start + 14..];
        let name = name[..name.find("</command-name>").unwrap_or(name.len())].trim();
        let args = text
            .find("<command-args>")
            .map(|i| &text[i + 14..])
            .map(|a| a[..a.find("</command-args>").unwrap_or(a.len())].trim())
            .unwrap_or_default();
        return Some(format!("{name} {args}").trim().to_string());
    }
    let machine = ["<task-notification>", "<local-command-", "<command-message>", "<bash-", "<user-memory-input>", "Caveat:"];
    if machine.iter().any(|m| text.starts_with(m)) {
        return None;
    }
    Some(text)
}

fn file_name(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

fn first_line(text: &str) -> String {
    text.lines().find(|l| !l.trim().is_empty()).unwrap_or_default().trim().to_string()
}

/// A Claude Code tool call, said briefly.
fn claude_tool(name: &str, input: &Value) -> (&'static str, String) {
    let s = |key: &str| input[key].as_str().unwrap_or_default().to_string();
    match name {
        "Bash" | "PowerShell" => ("command", first_line(&s("command"))),
        "Read" | "NotebookRead" => ("read", file_name(&s("file_path"))),
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => ("edit", file_name(&s(if name == "NotebookEdit" { "notebook_path" } else { "file_path" }))),
        "Grep" | "Glob" => ("search", s("pattern")),
        "WebFetch" => ("web", s("url")),
        "WebSearch" => ("web", s("query")),
        "Task" | "Agent" => ("agent", s("description")),
        "TodoWrite" => ("todo", String::new()),
        _ => ("tool", name.trim_start_matches("mcp__").replace("__", " · ")),
    }
}

fn claude_line(value: &Value, events: &mut Vec<Event>, title: &mut Option<String>) {
    if value["isSidechain"] == true {
        return;
    }
    let at = at(value);
    match value["type"].as_str() {
        Some("ai-title") => {
            if let Some(t) = value["aiTitle"].as_str().filter(|t| !t.trim().is_empty()) {
                *title = Some(t.trim().to_string());
            }
        }
        Some("summary") if title.is_none() => *title = value["summary"].as_str().map(str::to_owned),
        Some("user") => {
            if value["isCompactSummary"] == true {
                events.push(Event::new("note", "Conversación resumida para seguir", at));
                return;
            }
            if value["isMeta"] == true {
                return;
            }
            let Some(text) = claude_user_text(&value["message"]["content"]) else { return };
            if text.starts_with("[Request interrupted") {
                events.push(Event::new("note", "Interrumpido", at));
            } else {
                events.push(Event::new("user", text, at));
            }
        }
        Some("assistant") => {
            for block in value["message"]["content"].as_array().into_iter().flatten() {
                match block["type"].as_str() {
                    Some("text") => {
                        let text = block["text"].as_str().unwrap_or_default().trim();
                        if !text.is_empty() && text != "(no content)" {
                            events.push(Event::new("text", text, at));
                        }
                    }
                    Some("tool_use") => {
                        let (tool, detail) = claude_tool(block["name"].as_str().unwrap_or_default(), &block["input"]);
                        events.push(Event::tool(tool, detail, at));
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn joined_text(content: &Value) -> String {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn codex_line(value: &Value, events: &mut Vec<Event>, title: &mut Option<String>, items: &mut bool) {
    let at = at(value);
    let payload = &value["payload"];
    if value["type"] != "event_msg" {
        return;
    }
    let mut user = |events: &mut Vec<Event>, text: String| {
        if text.is_empty() {
            return;
        }
        if title.is_none() {
            *title = Some(clip(first_line(&text), 80));
        }
        events.push(Event::new("user", text, at));
    };
    match payload["type"].as_str() {
        Some("item_completed") => {
            *items = true;
            let item = &payload["item"];
            match item["type"].as_str() {
                Some("UserMessage") => user(events, joined_text(&item["content"])),
                Some("AgentMessage") => {
                    let text = joined_text(&item["content"]);
                    if !text.is_empty() {
                        events.push(Event::new("text", text, at));
                    }
                }
                Some("CommandExecution") => {
                    let command = item["parsed_cmd"][0]["cmd"]
                        .as_str()
                        .map(str::to_owned)
                        .or_else(|| item["command"].as_array().and_then(|c| c.last()).and_then(Value::as_str).map(str::to_owned))
                        .unwrap_or_default();
                    events.push(Event::tool("command", first_line(&command), at));
                }
                Some("FileChange") => {
                    for path in item["changes"].as_object().into_iter().flat_map(|c| c.keys()) {
                        events.push(Event::tool("edit", file_name(path), at));
                    }
                }
                Some("McpToolCall") => events.push(Event::tool(
                    "tool",
                    format!("{} · {}", item["server"].as_str().unwrap_or_default(), item["tool"].as_str().unwrap_or_default()),
                    at,
                )),
                Some("Extension") if item["kind"] == "web.search" => {
                    let query = item["query"].as_str().or_else(|| item["action"]["queries"][0].as_str()).unwrap_or_default();
                    events.push(Event::tool("web", query, at));
                }
                Some("ImageView") => events.push(Event::tool("read", file_name(item["path"].as_str().unwrap_or_default()), at)),
                Some("ContextCompaction") => events.push(Event::new("note", "Conversación resumida para seguir", at)),
                _ => {}
            }
        }
        // versions that predate items only log the plain messages
        Some("user_message") if !*items => user(events, payload["message"].as_str().unwrap_or_default().trim().to_string()),
        Some("agent_message") if !*items => {
            let text = payload["message"].as_str().unwrap_or_default().trim();
            if !text.is_empty() {
                events.push(Event::new("text", text, at));
            }
        }
        Some("turn_aborted") => events.push(Event::new("note", "Interrumpido", at)),
        Some("thread_name_updated") => {
            if let Some(name) = payload["thread_name"].as_str().filter(|n| !n.trim().is_empty()) {
                *title = Some(name.trim().to_string());
            }
        }
        _ => {}
    }
}

fn modified_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The conversation log of the agent that appeared in a pane at `since` (ms): the newest log of that folder written
/// since then that no other pane follows.
fn find_log(home: &Path, kind: Kind, cwd: &str, since: i64, taken: &[PathBuf]) -> Option<PathBuf> {
    let now = chrono::Utc::now().timestamp_millis();
    // Maquina restarting finds agents again (a newer `since`) whose conversation went on before: the folder's
    // latest log of the last hours stands in until the agent writes again.
    let oldest = (since - SLACK_MS).min(now - RECENT_MS);
    let candidates: Vec<PathBuf> = match kind {
        Kind::Claude => {
            let dir = home.join(".claude").join("projects").join(crate::usage_ops::claude_project_dir(cwd));
            std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|e| e == "jsonl"))
                .collect()
        }
        Kind::Codex => {
            let age = Duration::from_millis((now - oldest).max(0) as u64 + 3_600_000);
            crate::usage_ops::recent_logs(&home.join(".codex").join("sessions"), age)
                .into_iter()
                .filter(|p| modified_ms(p) >= oldest && codex_cwd(p).is_some_and(|c| crate::usage_ops::same_folder(&c, cwd)))
                .collect()
        }
    };
    let mut free: Vec<(i64, PathBuf)> =
        candidates.into_iter().filter(|p| !taken.contains(p)).map(|p| (modified_ms(&p), p)).filter(|(m, _)| *m >= oldest).collect();
    free.sort_by_key(|(modified, _)| *modified);
    let newest = free.pop()?;
    // written since the agent appeared, or the stand-in
    Some(newest.1)
}

/// The folder a Codex session was started in (its first record).
fn codex_cwd(path: &Path) -> Option<String> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    let mut line = String::new();
    std::io::BufReader::new(file).take(256 * 1024).read_line(&mut line).ok()?;
    let value: Value = serde_json::from_str(&line).ok()?;
    value["payload"]["cwd"].as_str().map(str::to_owned)
}

/// The conversations phones are following, by pane.
#[derive(Default)]
pub(crate) struct Chats(Mutex<HashMap<String, Log>>);

#[derive(Deserialize)]
pub(crate) struct ChatRead {
    id: String,
    /// The log the phone already holds, and how many of its events.
    log: Option<String>,
    #[serde(default)]
    have: usize,
    #[serde(default)]
    wait: bool,
}

struct Snapshot {
    log: String,
    total: usize,
    status: String,
}

impl Chats {
    /// Finds (or keeps following) the pane's log and reads what is new in it.
    fn refresh(&self, desk: &dyn Desk, id: &str) -> Result<Option<Snapshot>, (StatusCode, String)> {
        let layout = desk.layout();
        let pane = pane(&layout, id).ok_or_else(gone)?;
        let agent = &pane["agent"];
        let status = agent["status"].as_str().unwrap_or("idle").to_string();
        let Some(kind) = agent["id"].as_str().and_then(Kind::of) else {
            self.0.lock().remove(id);
            return Ok(None);
        };
        let home = desk.home().ok_or_else(|| error(StatusCode::CONFLICT, "No se encontró la carpeta del usuario"))?;
        let cwd = pane["cwd"].as_str().unwrap_or_default();
        let since = agent["since"].as_i64().unwrap_or(0);
        let mut logs = self.0.lock();
        let taken: Vec<PathBuf> = logs.iter().filter(|(pane, _)| pane.as_str() != id).map(|(_, log)| log.path.clone()).collect();
        let current = logs.get(id).filter(|log| log.kind == kind).map(|log| log.path.clone());
        // a newer log in the same pane is a new conversation (cleared or restarted)
        let found = find_log(&home, kind, cwd, since, &taken).or(current.clone());
        let Some(path) = found else {
            logs.remove(id);
            return Ok(Some(Snapshot { log: String::new(), total: 0, status }));
        };
        if current.as_ref() != Some(&path) {
            logs.insert(id.to_string(), Log::new(path, kind));
        }
        let log = logs.get_mut(id).expect("inserted above");
        log.update();
        Ok(Some(Snapshot { log: log.id(), total: log.events.len(), status }))
    }

    /// The pane's conversation from the phone's count on (the newest page when it holds another log or fell behind).
    /// With `wait`, an up-to-date phone is answered when something changes, or after a while.
    pub(crate) fn read(&self, desk: &dyn Desk, request: ChatRead) -> ApiResult {
        let deadline = Instant::now() + WAIT;
        loop {
            let Some(snapshot) = self.refresh(desk, &request.id)? else {
                return Ok(json!({ "supported": false }));
            };
            let same = request.log.as_deref() == Some(snapshot.log.as_str());
            let changed = !same || snapshot.total != request.have;
            if changed || !request.wait || Instant::now() >= deadline {
                let logs = self.0.lock();
                let log = logs.get(&request.id);
                let events = log.map(|l| l.events.as_slice()).unwrap_or_default();
                let start = if same && request.have <= events.len() && events.len() - request.have <= PAGE {
                    request.have
                } else {
                    events.len().saturating_sub(PAGE)
                };
                return Ok(json!({
                    "supported": true,
                    "log": snapshot.log,
                    "title": log.and_then(|l| l.title.clone()),
                    "start": start,
                    "total": events.len(),
                    "events": &events[start..],
                    "status": snapshot.status,
                }));
            }
            std::thread::sleep(POLL);
            // the agent's state changing (working → done) is news too
            let layout = desk.layout();
            let now = pane(&layout, &request.id).ok_or_else(gone)?["agent"]["status"].as_str().unwrap_or("idle").to_string();
            if now != snapshot.status {
                continue;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::terminal::tests::FakeDesk;

    fn lines(values: &[Value]) -> String {
        values.iter().map(|v| v.to_string() + "\n").collect()
    }

    #[test]
    fn claude_logs_become_a_chat_without_harness_noise() {
        let mut events = Vec::new();
        let mut title = None;
        let records = [
            json!({ "type": "user", "timestamp": "2026-12-08T10:00:00Z", "message": { "content": "hola <system-reminder>x</system-reminder>" } }),
            json!({ "type": "user", "isMeta": true, "message": { "content": "meta" } }),
            json!({ "type": "user", "message": { "content": "<task-notification>done</task-notification>" } }),
            json!({ "type": "assistant", "message": { "content": [
                { "type": "thinking", "thinking": "" },
                { "type": "text", "text": "Voy a mirar." },
                { "type": "tool_use", "name": "Bash", "input": { "command": "git status\ngit log" } },
                { "type": "tool_use", "name": "Edit", "input": { "file_path": "D:\\p\\src\\main.rs" } },
            ] } }),
            json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "content": "ok" }] } }),
            json!({ "type": "assistant", "isSidechain": true, "message": { "content": [{ "type": "text", "text": "sub" }] } }),
            json!({ "type": "user", "message": { "content": "<command-name>/model</command-name><command-args>opus</command-args>" } }),
            json!({ "type": "ai-title", "aiTitle": "Arreglar la terminal" }),
        ];
        for record in &records {
            claude_line(record, &mut events, &mut title);
        }
        let kinds: Vec<_> = events.iter().map(|e| (e.kind, e.text.as_str())).collect();
        assert_eq!(kinds, [("user", "hola"), ("text", "Voy a mirar."), ("tool", "git status"), ("tool", "main.rs"), ("user", "/model opus")]);
        assert_eq!(events[2].tool, Some("command"));
        assert_eq!(Some(events[0].at), crate::usage_ops::ts_ms("2026-12-08T10:00:00Z"));
        assert_eq!(title.as_deref(), Some("Arreglar la terminal"));
    }

    #[test]
    fn codex_items_become_a_chat() {
        let mut events = Vec::new();
        let (mut title, mut items) = (None, false);
        let item = |item: Value| json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": item } });
        let records = [
            json!({ "type": "session_meta", "payload": { "cwd": "D:\\p" } }),
            item(json!({ "type": "UserMessage", "content": [{ "type": "text", "text": "De que va esto?" }] })),
            item(json!({ "type": "Reasoning" })),
            item(json!({ "type": "CommandExecution", "command": ["pwsh", "-Command", "ls"], "parsed_cmd": [{ "cmd": "Get-ChildItem" }] })),
            item(json!({ "type": "FileChange", "changes": { "D:\\p\\a.rs": {}, "D:\\p\\b.rs": {} } })),
            item(json!({ "type": "AgentMessage", "content": [{ "type": "Text", "text": "Es una app." }] })),
            json!({ "type": "event_msg", "payload": { "type": "agent_message", "message": "duplicado" } }),
        ];
        for record in &records {
            codex_line(record, &mut events, &mut title, &mut items);
        }
        let kinds: Vec<_> = events.iter().map(|e| (e.kind, e.text.as_str())).collect();
        assert_eq!(kinds, [("user", "De que va esto?"), ("tool", "Get-ChildItem"), ("tool", "a.rs"), ("tool", "b.rs"), ("text", "Es una app.")]);
        assert_eq!(title.as_deref(), Some("De que va esto?"));
    }

    fn desk_with_agent(home: &Path, agent: &str, cwd: &str, since: i64) -> FakeDesk {
        let desk = FakeDesk::new();
        *desk.home.lock() = Some(home.to_path_buf());
        *desk.shell.lock() = json!({ "cwd": cwd, "agent": { "id": agent, "name": agent, "status": "working", "since": since } });
        desk
    }

    #[test]
    fn follows_the_panes_claude_log_as_it_grows() {
        let home = tempfile::tempdir().unwrap();
        let cwd = "D:\\proyecto";
        let dir = home.path().join(".claude").join("projects").join(crate::usage_ops::claude_project_dir(cwd));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("sesion.jsonl");
        std::fs::write(&log, lines(&[json!({ "type": "user", "message": { "content": "hola" } })])).unwrap();
        let desk = desk_with_agent(home.path(), "claude", cwd, chrono::Utc::now().timestamp_millis() - 1_000);
        let chats = Chats::default();
        let first = chats.read(&desk, ChatRead { id: "shell-1".into(), log: None, have: 0, wait: false }).unwrap();
        assert_eq!(first["supported"], true);
        assert_eq!(first["log"], "sesion");
        assert_eq!(first["events"][0]["text"], "hola");
        // half a line is not read until it is complete
        let mut file = std::fs::OpenOptions::new().append(true).open(&log).unwrap();
        use std::io::Write;
        let line = json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "¡Hola!" }] } }).to_string();
        file.write_all(line[..10].as_bytes()).unwrap();
        let same = chats.read(&desk, ChatRead { id: "shell-1".into(), log: Some("sesion".into()), have: 1, wait: false }).unwrap();
        assert_eq!(same["events"].as_array().unwrap().len(), 0);
        file.write_all(format!("{}\n", &line[10..]).as_bytes()).unwrap();
        let next = chats.read(&desk, ChatRead { id: "shell-1".into(), log: Some("sesion".into()), have: 1, wait: true }).unwrap();
        assert_eq!(next["start"], 1);
        assert_eq!(next["events"][0]["text"], "¡Hola!");
    }

    #[test]
    fn codex_logs_are_matched_by_folder_and_other_agents_are_terminals() {
        let home = tempfile::tempdir().unwrap();
        let day = home.path().join(".codex").join("sessions").join("2026").join("12").join("08");
        std::fs::create_dir_all(&day).unwrap();
        let meta = |cwd: &str| json!({ "type": "session_meta", "payload": { "cwd": cwd } });
        std::fs::write(day.join("rollout-otro.jsonl"), lines(&[meta("D:\\otro")])).unwrap();
        std::fs::write(day.join("rollout-mio.jsonl"), lines(&[meta("d:/proyecto/")])).unwrap();
        let since = chrono::Utc::now().timestamp_millis() - 1_000;
        let chats = Chats::default();
        let desk = desk_with_agent(home.path(), "codex", "D:\\proyecto", since);
        let reply = chats.read(&desk, ChatRead { id: "shell-1".into(), log: None, have: 0, wait: false }).unwrap();
        assert_eq!(reply["log"], "rollout-mio");
        let other = desk_with_agent(home.path(), "opencode", "D:\\proyecto", since);
        assert_eq!(chats.read(&other, ChatRead { id: "shell-1".into(), log: None, have: 0, wait: false }).unwrap()["supported"], false);
        assert!(chats.read(&desk, ChatRead { id: "web-1".into(), log: None, have: 0, wait: false }).is_err());
    }
}

#[cfg(test)]
mod real_logs {
    use super::*;

    /// Prints how a real log reads on the phone: MAQUINA_CHAT_LOG=<path> MAQUINA_CHAT_KIND=claude|codex
    #[test]
    #[ignore = "reads a log on this computer"]
    fn print_a_real_log() {
        let path = PathBuf::from(std::env::var("MAQUINA_CHAT_LOG").unwrap());
        let kind = Kind::of(&std::env::var("MAQUINA_CHAT_KIND").unwrap()).unwrap();
        let started = Instant::now();
        let mut log = Log::new(path, kind);
        log.update();
        println!("{} events in {:?}, title {:?}", log.events.len(), started.elapsed(), log.title);
        for event in log.events.iter().rev().take(14).rev() {
            println!("[{}{}] {}", event.kind, event.tool.map(|t| format!(":{t}")).unwrap_or_default(), clip(event.text.replace('\n', " ⏎ "), 110));
        }
    }
}
