//! What the team keeps on disk: the agent profiles, each agent's conversation log and its saved memories.
//!
//! Layout under `<app data>/team/`:
//! - `team.json` — `{ version, agents: [Profile] }`
//! - `<agent id>/workspace/` — the folder the agent's CLI runs in (its instruction files are written here)
//! - `<agent id>/state/messages.jsonl` — one message per line, append-only
//! - `<agent id>/state/memories.json` — what the agent chose to remember
//! - `<agent id>/state/mcp.json` — how its CLI reaches Maquina (no secret inside: the token comes from the environment)
//! - `<agent id>/state/threads.json` — its side threads (the main thread is the agent's own chat and has no row)
//! - `<agent id>/state/threads/<thread id>.jsonl` — the log of each side thread or channel thread
//! - `<agent id>/state/queue.json` — the messages that wait for a turn, so a restart does not lose them

use super::files::Attachment;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

/// Bump when the shape of `team.json` changes, and migrate older files in `load_profiles`.
/// 2: `connection`, `provider` and `avatar` (older profiles read as CLI bots without an avatar).
/// `customCommand`, `queuePaused` and `taskLimit` came later without a bump: they have defaults, and an older build that
/// reads the file just ignores them (a bump would make it set the whole team aside).
pub const SCHEMA_VERSION: u32 = 2;
pub const DIRECTOR_ID: &str = "director";

/// The agent CLIs: four with a driver of their own, then the ones Maquina talks to through ACP (see `acp.rs`), and
/// "acp" for a program the user names in `custom_command`.
pub const CLIS: [&str; 14] =
    ["claude", "codex", "opencode", "antigravity", "gemini", "qwen", "kimi", "cline", "copilot", "cursor", "goose", "devin", "hermes", "acp"];
/// Side threads of one agent that may run at the same time, unless its profile says otherwise
pub const DEFAULT_TASK_LIMIT: u32 = 4;
pub const MAX_TASK_LIMIT: u32 = 8;
/// Open (not archived) side threads one agent may have
pub const MAX_OPEN_THREADS: usize = 50;
pub const CONNECTIONS: [&str; 2] = ["cli", "api"];
/// "custom" is any OpenAI-compatible endpoint (`endpoint`, key in the credential store); ollama and lmstudio run locally
pub const API_PROVIDERS: [&str; 9] = ["anthropic", "openai", "gemini", "opencode", "deepseek", "openrouter", "ollama", "lmstudio", "custom"];
/// An avatar is drawn by the UI from this JSON; it can hold a whole avatar definition, but not more
const MAX_AVATAR: usize = 512 * 1024;
pub const PERMISSIONS: [&str; 3] = ["ask", "edits", "full"];
/// A reasoning effort a bot can keep: "default" or a plain level name. Each CLI and model has its own levels ("ultra" in
/// some Codex models, "none"/"minimal" as OpenCode variants), so the name is checked for shape only; it reaches a
/// command line or a model id.
pub fn plain_effort(e: &str) -> bool {
    !e.is_empty() && e.len() <= 24 && e.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

const MAX_INSTRUCTIONS: usize = 20_000;
const MAX_LOG_LINE: usize = 200_000;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub title: String,
    pub description: String,
    /// The user's standing rules for this agent; written into its instruction file every turn
    pub instructions: String,
    /// "cli" = an agent CLI does the thinking (see `CLIS`); "api" = a provider API (see `API_PROVIDERS`)
    pub connection: String,
    /// Which agent CLI does the thinking when `connection` is "cli"
    pub cli: String,
    /// Which provider answers when `connection` is "api" (its key comes from the app settings)
    pub provider: String,
    /// How the bot looks: the UI's avatar source, kept as given
    pub avatar: Option<serde_json::Value>,
    /// "default" = whatever the CLI picks
    pub model: String,
    pub effort: String,
    /// ask = every risky tool needs the user's OK; edits = file edits go through, the rest asks; full = no checks
    pub permission: String,
    /// Extra folders the agent may work in besides its own
    pub project_dirs: Vec<String>,
    pub created_at: u64,
    /// The CLI conversation that the next turn of its main thread resumes
    pub session_id: Option<String>,
    /// The program line of a custom ACP agent (`cli` = "acp"), such as `my-agent --acp`
    pub custom_command: String,
    /// While true, queued messages wait; a running turn goes on
    pub queue_paused: bool,
    /// Side threads that may run at the same time (1 to `MAX_TASK_LIMIT`)
    pub task_limit: u32,
    /// Where a turn goes on when the account of its CLI hits its usage limit, in order
    pub backups: Vec<Backup>,
    /// Computer Use: may see the screen and use the mouse and keyboard (off unless the user turns it on)
    pub computer_use: bool,
    /// For an API bot: the chat completions address of a custom endpoint, or another address for Ollama / LM Studio
    pub endpoint: String,
}

/// A CLI and model that takes over when the agent's own one is out of usage
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    pub cli: String,
    #[serde(default = "default_model")]
    pub model: String,
}

fn default_model() -> String {
    "default".into()
}

pub const MAX_BACKUPS: usize = 3;

impl Default for Profile {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            title: String::new(),
            description: String::new(),
            instructions: String::new(),
            connection: "cli".into(),
            cli: "claude".into(),
            provider: "anthropic".into(),
            avatar: None,
            model: "default".into(),
            effort: "default".into(),
            permission: "ask".into(),
            project_dirs: vec![],
            created_at: 0,
            session_id: None,
            custom_command: String::new(),
            queue_paused: false,
            task_limit: DEFAULT_TASK_LIMIT,
            backups: vec![],
            computer_use: false,
            endpoint: String::new(),
        }
    }
}

impl Profile {
    pub fn director() -> Self {
        Self {
            id: DIRECTOR_ID.into(),
            name: "Director".into(),
            title: "Coordinador del equipo".into(),
            description: "Recibe tus encargos, los reparte entre los agentes del equipo y te devuelve el resultado combinado.".into(),
            created_at: now_ms(),
            ..Self::default()
        }
    }

    pub fn is_director(&self) -> bool {
        self.id == DIRECTOR_ID
    }
}

/// Marker left in the team folder once the built-in Director has been taken out (it runs only once).
const DIRECTOR_RETIRED: &str = ".director-retired";

/// Older versions made a "Director" bot by themselves. The team now starts empty, so that bot leaves the team once: its
/// folder (conversations, memory, instructions) is moved to `.removed/director-<time>` instead of being deleted.
pub fn retire_builtin_director(paths: &Paths) {
    let marker = paths.root.join(DIRECTOR_RETIRED);
    if marker.exists() {
        return;
    }
    let mut profiles = paths.load_profiles();
    if profiles.iter().any(|p| p.is_director()) {
        profiles.retain(|p| !p.is_director());
        if paths.save_profiles(&profiles).is_err() {
            return;
        }
    }
    // until the marker is written, a "director" folder can only be the built-in one ("director" is never a new bot's id)
    let dir = paths.root.join(DIRECTOR_ID);
    if dir.exists() {
        let removed = paths.root.join(".removed");
        let _ = std::fs::create_dir_all(&removed);
        if std::fs::rename(&dir, removed.join(format!("director-{}", now_ms()))).is_err() {
            // something still has a file of it open: try again on the next start
            return;
        }
    }
    let _ = std::fs::write(&marker, b"1");
}

/// Checks a profile coming from the UI and normalises it. `existing` is the stored version, if any.
pub fn validate(mut p: Profile, existing: Option<&Profile>) -> Result<Profile, String> {
    p.name = p.name.trim().to_string();
    p.title = p.title.trim().to_string();
    p.description = p.description.trim().to_string();
    if p.name.is_empty() || p.name.chars().count() > 60 {
        return Err("El nombre debe tener entre 1 y 60 caracteres".into());
    }
    if p.title.chars().count() > 120 || p.description.chars().count() > 2_000 {
        return Err("El título o la descripción son demasiado largos".into());
    }
    if p.instructions.chars().count() > MAX_INSTRUCTIONS {
        return Err(format!("Las instrucciones superan {MAX_INSTRUCTIONS} caracteres"));
    }
    if !CONNECTIONS.contains(&p.connection.as_str()) {
        return Err(format!("Conexión no válida: {}", p.connection));
    }
    if !CLIS.contains(&p.cli.as_str()) {
        return Err(format!("CLI no soportada: {}", p.cli));
    }
    if !crate::provider_catalog::supported_id(&p.provider) {
        return Err(format!("Proveedor no soportado: {}", p.provider));
    }
    if let Some(a) = &p.avatar {
        if !a.is_object() || a.to_string().len() > MAX_AVATAR {
            return Err("El avatar no es válido o es demasiado grande".into());
        }
    }
    p.custom_command = p.custom_command.trim().to_string();
    if p.cli == "acp" && p.connection == "cli" {
        if p.custom_command.is_empty() || p.custom_command.chars().count() > 1_000 {
            return Err("Escribe el comando del agente ACP (por ejemplo: mi-agente --acp)".into());
        }
        if split_command(&p.custom_command).is_empty() {
            return Err("El comando del agente ACP no es válido".into());
        }
    }
    p.task_limit = if p.task_limit == 0 { DEFAULT_TASK_LIMIT } else { p.task_limit.min(MAX_TASK_LIMIT) };
    if p.backups.len() > MAX_BACKUPS {
        return Err(format!("Como mucho {MAX_BACKUPS} motores de respaldo"));
    }
    for b in &mut p.backups {
        // a custom ACP agent needs its own command line: it cannot be a backup
        if !CLIS.contains(&b.cli.as_str()) || b.cli == "acp" {
            return Err(format!("Motor de respaldo no válido: {}", b.cli));
        }
        let m = b.model.trim();
        b.model = if m.is_empty() { "default".into() } else { m.to_string() };
        if !b.model.chars().all(|c| c.is_ascii_alphanumeric() || "._:/@-[]".contains(c)) || b.model.len() > 100 {
            return Err("Nombre de modelo de respaldo no válido".into());
        }
    }
    if !PERMISSIONS.contains(&p.permission.as_str()) {
        return Err(format!("Permiso no válido: {}", p.permission));
    }
    if !plain_effort(&p.effort) {
        p.effort = "default".into();
    }
    let model = p.model.trim();
    p.model = if model.is_empty() { "default".into() } else { model.to_string() };
    p.endpoint = normalize_endpoint(&p.endpoint)?;
    if p.connection == "api" && p.provider == "custom" && p.endpoint.is_empty() {
        return Err("Escribe la dirección del endpoint (por ejemplo https://mi-servidor/v1)".into());
    }
    if p.connection == "api" && p.model == "default" {
        return Err("Elige un modelo del proveedor".into());
    }
    // the model ends up as a CLI argument: keep it to plain characters
    if !p.model.chars().all(|c| c.is_ascii_alphanumeric() || "._:/@-[]".contains(c)) || p.model.len() > 100 {
        return Err("Nombre de modelo no válido".into());
    }
    let mut dirs = Vec::new();
    for d in p.project_dirs.iter().map(|d| d.trim()).filter(|d| !d.is_empty()) {
        let path = Path::new(d);
        if !path.is_absolute() || !path.is_dir() {
            return Err(format!("La carpeta no existe o no es una ruta completa: {d}"));
        }
        if !dirs.iter().any(|x: &String| x.eq_ignore_ascii_case(d)) {
            dirs.push(d.to_string());
        }
    }
    p.project_dirs = dirs;

    match existing {
        Some(old) => {
            p.id = old.id.clone();
            p.created_at = old.created_at;
            // switching CLI (or to the API) cannot resume the other side's conversation
            p.session_id = if same_runtime(old, &p) { old.session_id.clone() } else { None };
            // the queue switch has its own command; saving the profile never flips it
            p.queue_paused = old.queue_paused;
        }
        None => {
            if p.id.is_empty() {
                p.id = new_id(&p.name);
            }
            if !valid_id(&p.id) {
                return Err("Identificador no válido".into());
            }
            p.created_at = now_ms();
            p.session_id = None;
        }
    }
    Ok(p)
}

/// An endpoint as the chat completions address it calls: "https://x/v1" becomes "https://x/v1/chat/completions".
pub fn normalize_endpoint(raw: &str) -> Result<String, String> {
    let e = raw.trim().trim_end_matches('/');
    if e.is_empty() {
        return Ok(String::new());
    }
    let lower = e.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) || e.len() > 300 || e.chars().any(char::is_whitespace) {
        return Err("El endpoint debe ser una dirección http(s)".into());
    }
    Ok(if lower.ends_with("/chat/completions") { e.to_string() } else { format!("{e}/chat/completions") })
}

/// Whether two versions of a profile can resume each other's CLI conversations.
pub fn same_runtime(a: &Profile, b: &Profile) -> bool {
    a.cli == b.cli && a.connection == b.connection && (a.cli != "acp" || a.custom_command == b.custom_command)
}

/// Splits a command line into words; double or single quotes keep spaces inside one word.
pub fn split_command(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut quoted = false;
    for c in line.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                quoted = true;
            }
            None if c.is_whitespace() => {
                if quoted || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    quoted = false;
                }
            }
            None => cur.push(c),
        }
    }
    if quoted || !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 48 && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// A readable, unique id: "frontend-3f9a".
fn new_id(name: &str) -> String {
    let mut slug: String = name
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'á' | 'à' | 'ä' => 'a',
            'é' | 'è' | 'ë' => 'e',
            'í' | 'ì' | 'ï' => 'i',
            'ó' | 'ò' | 'ö' => 'o',
            'ú' | 'ù' | 'ü' => 'u',
            'ñ' => 'n',
            c if c.is_ascii_alphanumeric() => c,
            _ => '-',
        })
        .collect();
    slug = slug.split('-').filter(|s| !s.is_empty()).collect::<Vec<_>>().join("-");
    slug.truncate(30);
    let slug = slug.trim_matches('-');
    let tag = &uuid::Uuid::new_v4().simple().to_string()[..4];
    if slug.is_empty() || slug == "director" {
        format!("agente-{tag}")
    } else {
        format!("{slug}-{tag}")
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/* ---------- messages and memories ---------- */

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MsgKind {
    /// Delivered to the agent (from the user or a teammate)
    In,
    /// The agent's final answer to the message it worked on
    Out,
    /// The agent sent a message to a teammate
    Sent,
    /// A turn that failed, or a note from Maquina
    Error,
    /// An activity line that is not part of the conversation (the agent changed its instructions…)
    Note,
}

/// What an agent's change to its own instructions was, so the user can see it and undo it
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstructionsChange {
    pub before: String,
    pub after: String,
}

/// A reaction of the user to a message; the agent hears of it at its next turn in that thread
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    pub message: String,
    pub thread: String,
    pub emoji: String,
    pub at: u64,
    /// The agent was told already
    #[serde(default)]
    pub reported: bool,
}

pub const REACTIONS: [&str; 6] = ["👍", "👎", "❤️", "😂", "🎉", "👀"];

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    /// Whose conversation log this line belongs to
    pub agent_id: String,
    /// "user", "maquina" or an agent id
    pub from: String,
    /// "user" or an agent id
    pub to: String,
    pub kind: MsgKind,
    pub text: String,
    #[serde(default)]
    pub expects_reply: bool,
    #[serde(default)]
    pub reply_to: Option<String>,
    /// How many agent-to-agent hops led here; caps runaway delegation loops
    #[serde(default)]
    pub depth: u32,
    pub at: u64,
    /// The thread of the agent this belongs to; empty is its main thread (its own chat)
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread: String,
    /// The channel task this message works on, for the messages of a channel thread
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_task: Option<String>,
    /// For a teammate's request: the sender's thread, where the answer goes back to
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reply_thread: String,
    /// The routine run this message starts
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine_run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<super::workflows::Job>,
    /// An answer of a routine run with nothing to report: shown folded, never unread
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub quiet: bool,
    /// For a note about the agent's instructions: what changed
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change: Option<InstructionsChange>,
    /// Files that came with this message
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
    /// Where it came from outside Maquina (a Telegram chat), so the answer goes back there
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external: Option<super::messaging::External>,
    /// Sent by the user while the bot worked (`steer.rs`): "soft", or "now" when it interrupted the turn
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub steer: String,
}

impl Message {
    pub fn new(agent_id: &str, from: &str, to: &str, kind: MsgKind, text: impl Into<String>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().simple().to_string(),
            agent_id: agent_id.into(),
            from: from.into(),
            to: to.into(),
            kind,
            text: text.into(),
            expects_reply: false,
            reply_to: None,
            depth: 0,
            at: now_ms(),
            thread: String::new(),
            channel_task: None,
            reply_thread: String::new(),
            routine_run: None,
            workflow: None,
            quiet: false,
            change: None,
            attachments: vec![],
            external: None,
            steer: String::new(),
        }
    }

    pub fn in_thread(mut self, thread: &str) -> Self {
        self.thread = thread.to_string();
        self
    }

    /// The line a new conversation leaves in the log: nothing before it is handed over to a new session
    pub fn is_reset_marker(&self) -> bool {
        self.kind == MsgKind::Error && self.from == "maquina" && self.text.starts_with('—')
    }
}

/* ---------- threads ---------- */

/// Where a side thread was copied from ("Ramificar desde aquí")
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    /// empty for the agent's main thread
    pub source_thread: String,
    pub source_message: String,
    /// How many messages the branch starts with (the copy); the UI draws the divider after them
    #[serde(default)]
    pub copied: usize,
}

/// A side thread of one agent: its own conversation, CLI session, queue lane and result. Channel work runs in a thread
/// of kind "channel" (one for each channel the agent is in), which the UI does not list as a tab.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Thread {
    pub id: String,
    pub title: String,
    /// "auto" (from the first message), "agent" or "user"; a user title is never replaced
    pub title_source: String,
    /// "task" or "channel"
    pub kind: String,
    pub channel_id: Option<String>,
    pub session_id: Option<String>,
    pub archived: bool,
    pub created_at: u64,
    pub updated_at: u64,
    /// Newest answer of the agent in this thread, against `read_at` for the unread dot
    pub last_reply_at: u64,
    pub read_at: u64,
    /// "user" or the id of the agent that started it
    pub started_by: String,
    pub branch: Option<Branch>,
    /// The last turn failed with this; the next turn clears it
    pub error: Option<String>,
    /// The routine whose runs go to this thread
    pub routine_id: Option<String>,
}

impl Default for Thread {
    fn default() -> Self {
        Self {
            id: String::new(),
            title: String::new(),
            title_source: "auto".into(),
            kind: "task".into(),
            channel_id: None,
            session_id: None,
            archived: false,
            created_at: 0,
            updated_at: 0,
            last_reply_at: 0,
            read_at: 0,
            started_by: "user".into(),
            branch: None,
            error: None,
            routine_id: None,
        }
    }
}

pub fn new_thread_id() -> String {
    format!("t-{}", &uuid::Uuid::new_v4().simple().to_string()[..10])
}

pub fn channel_thread_id(channel: &str) -> String {
    format!("c-{channel}")
}

/// Whether a thread runs in the agent's main lane: its own chat and its channel work run one turn at a time
pub fn is_main_lane(thread: &str) -> bool {
    thread.is_empty() || thread.starts_with("c-")
}

pub fn valid_thread_id(id: &str) -> bool {
    id.is_empty() || (id.len() <= 64 && id != "main" && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'))
}

/// A short title from the first line of a message
pub fn auto_title(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("Hilo nuevo");
    let mut t: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        t.push('…');
    }
    t
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Memory {
    pub id: String,
    pub text: String,
    pub at: u64,
}

/* ---------- files ---------- */

#[derive(Clone)]
pub struct Paths {
    pub root: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct TeamFile {
    version: u32,
    agents: Vec<Profile>,
}

impl Paths {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn team_file(&self) -> PathBuf {
        self.root.join("team.json")
    }

    pub fn workspace(&self, id: &str) -> PathBuf {
        self.root.join(id).join("workspace")
    }

    pub fn state(&self, id: &str) -> PathBuf {
        self.root.join(id).join("state")
    }

    pub fn ensure_dirs(&self, id: &str) -> Result<(), String> {
        std::fs::create_dir_all(self.workspace(id)).map_err(|e| format!("No se pudo crear la carpeta del agente: {e}"))?;
        std::fs::create_dir_all(self.state(id)).map_err(|e| format!("No se pudo crear la carpeta del agente: {e}"))
    }

    /// Reads the team; a missing file is an empty team. An unreadable file is kept aside instead of being overwritten.
    pub fn load_profiles(&self) -> Vec<Profile> {
        let path = self.team_file();
        let Ok(raw) = std::fs::read_to_string(&path) else { return vec![] };
        match serde_json::from_str::<TeamFile>(&raw) {
            Ok(file) if file.version <= SCHEMA_VERSION => file.agents.into_iter().filter(|a| valid_id(&a.id)).collect(),
            _ => {
                // newer or corrupted: keep it for the user and start clean, never silently lose it
                let aside = path.with_extension(format!("json.unreadable-{}", now_ms()));
                let _ = std::fs::rename(&path, aside);
                vec![]
            }
        }
    }

    pub fn save_profiles(&self, agents: &[Profile]) -> Result<(), String> {
        let body = serde_json::to_string_pretty(&TeamFile { version: SCHEMA_VERSION, agents: agents.to_vec() })
            .map_err(|e| e.to_string())?;
        write_atomic(&self.team_file(), body.as_bytes())
    }

    /// The log of one thread: the main thread keeps the file it always had
    fn log_file(&self, id: &str, thread: &str) -> PathBuf {
        if thread.is_empty() {
            self.state(id).join("messages.jsonl")
        } else {
            self.state(id).join("threads").join(format!("{thread}.jsonl"))
        }
    }

    pub fn append_message(&self, m: &Message) -> Result<(), String> {
        self.ensure_dirs(&m.agent_id)?;
        if !valid_thread_id(&m.thread) {
            return Err("Hilo no válido".into());
        }
        let mut line = serde_json::to_string(m).map_err(|e| e.to_string())?;
        if line.len() > MAX_LOG_LINE {
            let mut clipped = m.clone();
            clipped.text = clipped.text.chars().take(MAX_LOG_LINE / 4).collect::<String>() + "\n…(recortado)";
            line = serde_json::to_string(&clipped).map_err(|e| e.to_string())?;
        }
        line.push('\n');
        let file = self.log_file(&m.agent_id, &m.thread);
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(file).map_err(|e| e.to_string())?;
        f.write_all(line.as_bytes()).map_err(|e| e.to_string())
    }

    /// The newest `limit` messages of an agent's main thread, oldest first. Broken lines are skipped.
    pub fn messages(&self, id: &str, limit: usize) -> Vec<Message> {
        self.thread_messages(id, "", limit)
    }

    /// The newest `limit` messages of one thread of an agent, oldest first.
    pub fn thread_messages(&self, id: &str, thread: &str, limit: usize) -> Vec<Message> {
        if !valid_thread_id(thread) {
            return vec![];
        }
        let file = self.log_file(id, thread);
        let Ok(meta) = std::fs::metadata(&file) else { return vec![] };
        let len = meta.len();
        if len == 0 {
            return vec![];
        }
        // Histories only grow: read the tail of the log first (a message is usually a few KB, so
        // the newest `limit` fit easily) and only fall back to reading the whole file when the
        // tail did not hold enough complete messages. Same results, without re-parsing months
        // of history every time a chat opens.
        let tail_len = ((limit as u64).saturating_mul(8192)).max(64 * 1024).min(len);
        if tail_len < len {
            if let Ok(mut f) = std::fs::File::open(&file) {
                use std::io::{Read, Seek, SeekFrom};
                let mut raw = String::new();
                if f.seek(SeekFrom::Start(len - tail_len)).is_ok()
                    && f.take(tail_len).read_to_string(&mut raw).is_ok()
                {
                    let mut lines = raw.lines();
                    let _ = lines.next(); // started mid-file: the first line is partial (or a lucky whole one)
                    let all: Vec<Message> = lines.filter_map(|l| serde_json::from_str(l).ok()).collect();
                    if all.len() >= limit {
                        let skip = all.len().saturating_sub(limit);
                        return all.into_iter().skip(skip).collect();
                    }
                }
            }
        }
        let Ok(raw) = std::fs::read_to_string(&file) else { return vec![] };
        let all: Vec<Message> = raw.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
        let skip = all.len().saturating_sub(limit);
        all.into_iter().skip(skip).collect()
    }

    /// The user's reactions to an agent's messages
    pub fn reactions(&self, id: &str) -> Vec<Reaction> {
        std::fs::read_to_string(self.state(id).join("reactions.json")).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default()
    }

    pub fn save_reactions(&self, id: &str, list: &[Reaction]) -> Result<(), String> {
        self.ensure_dirs(id)?;
        let body = serde_json::to_string(list).map_err(|e| e.to_string())?;
        write_atomic(&self.state(id).join("reactions.json"), body.as_bytes())
    }

    /// Writes a whole log again without the messages `drop` rejects; returns how many it took out.
    pub fn remove_messages(&self, id: &str, thread: &str, drop: impl Fn(&Message) -> bool) -> Result<usize, String> {
        if !valid_thread_id(thread) {
            return Err("Hilo no válido".into());
        }
        let file = self.log_file(id, thread);
        let Ok(raw) = std::fs::read_to_string(&file) else { return Ok(0) };
        let mut body = String::new();
        let mut removed = 0;
        for line in raw.lines() {
            match serde_json::from_str::<Message>(line) {
                Ok(m) if drop(&m) => removed += 1,
                _ => {
                    body.push_str(line);
                    body.push('\n');
                }
            }
        }
        if removed > 0 {
            write_atomic(&file, body.as_bytes())?;
        }
        Ok(removed)
    }

    /// Replaces a whole thread log (a branch is written in one go)
    pub fn write_thread(&self, id: &str, thread: &str, msgs: &[Message]) -> Result<(), String> {
        if thread.is_empty() || !valid_thread_id(thread) {
            return Err("Hilo no válido".into());
        }
        let mut body = String::new();
        for m in msgs {
            body.push_str(&serde_json::to_string(m).map_err(|e| e.to_string())?);
            body.push('\n');
        }
        write_atomic(&self.log_file(id, thread), body.as_bytes())
    }

    pub fn remove_thread_log(&self, id: &str, thread: &str) {
        if !thread.is_empty() && valid_thread_id(thread) {
            let _ = std::fs::remove_file(self.log_file(id, thread));
        }
    }

    pub fn threads(&self, id: &str) -> Vec<Thread> {
        std::fs::read_to_string(self.state(id).join("threads.json"))
            .ok()
            .and_then(|raw| serde_json::from_str::<Vec<Thread>>(&raw).ok())
            .map(|list| list.into_iter().filter(|t| !t.id.is_empty() && valid_thread_id(&t.id)).collect())
            .unwrap_or_default()
    }

    pub fn save_threads(&self, id: &str, list: &[Thread]) -> Result<(), String> {
        self.ensure_dirs(id)?;
        let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
        write_atomic(&self.state(id).join("threads.json"), body.as_bytes())
    }

    /// The messages that waited for a turn when the app last closed
    pub fn queue(&self, id: &str) -> Vec<Message> {
        std::fs::read_to_string(self.state(id).join("queue.json")).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default()
    }

    pub fn save_queue(&self, id: &str, list: &[Message]) -> Result<(), String> {
        let file = self.state(id).join("queue.json");
        if list.is_empty() {
            let _ = std::fs::remove_file(file);
            return Ok(());
        }
        self.ensure_dirs(id)?;
        let body = serde_json::to_string(list).map_err(|e| e.to_string())?;
        write_atomic(&file, body.as_bytes())
    }

    pub fn memories(&self, id: &str) -> Vec<Memory> {
        std::fs::read_to_string(self.state(id).join("memories.json"))
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save_memories(&self, id: &str, list: &[Memory]) -> Result<(), String> {
        self.ensure_dirs(id)?;
        let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
        write_atomic(&self.state(id).join("memories.json"), body.as_bytes())
    }

    /// Removes everything an agent had. Only ever called for an id that passed `valid_id`.
    pub fn remove_agent(&self, id: &str) -> Result<(), String> {
        if !valid_id(id) {
            return Err("Identificador no válido".into());
        }
        let dir = self.root.join(id);
        if dir.exists() {
            std::fs::remove_dir_all(&dir).map_err(|e| format!("No se pudo borrar la carpeta del agente: {e}"))?;
        }
        Ok(())
    }
}

/// Writes to a temporary file and renames it over the target, so a crash never leaves half a file.
pub fn write_atomic(path: &Path, body: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> Paths {
        let dir = std::env::temp_dir().join(format!("maquina-team-test-{tag}-{}", uuid::Uuid::new_v4().simple()));
        Paths::new(dir)
    }

    #[test]
    fn new_profiles_get_a_readable_id_and_defaults() {
        let p = validate(Profile { name: "Diseño Web".into(), ..Profile::default() }, None).unwrap();
        assert!(p.id.starts_with("diseno-web-"), "{}", p.id);
        assert!(valid_id(&p.id));
        assert_eq!(p.permission, "ask");
        assert!(p.created_at > 0);
    }

    #[test]
    fn rejects_bad_input() {
        assert!(validate(Profile { name: " ".into(), ..Profile::default() }, None).is_err());
        assert!(validate(Profile { name: "a".into(), cli: "rm".into(), ..Profile::default() }, None).is_err());
        assert!(validate(Profile { name: "a".into(), model: "x\" && del".into(), ..Profile::default() }, None).is_err());
        assert!(validate(Profile { name: "a".into(), project_dirs: vec!["relative/dir".into()], ..Profile::default() }, None).is_err());
    }

    #[test]
    fn editing_keeps_identity_and_drops_session_on_cli_change() {
        let old = Profile { id: "x-1".into(), name: "X".into(), created_at: 5, session_id: Some("s".into()), ..Profile::default() };
        let same = validate(Profile { id: "hacked".into(), name: "Y".into(), ..Profile::default() }, Some(&old)).unwrap();
        assert_eq!((same.id.as_str(), same.created_at, same.session_id.as_deref()), ("x-1", 5, Some("s")));
        let other = validate(Profile { name: "Y".into(), cli: "codex".into(), ..Profile::default() }, Some(&old)).unwrap();
        assert_eq!(other.session_id, None);
    }

    #[test]
    fn profiles_messages_and_memories_round_trip() {
        let paths = temp_root("rt");
        let p = Profile { id: "a-1".into(), name: "A".into(), ..Profile::default() };
        paths.save_profiles(&[p.clone()]).unwrap();
        assert_eq!(paths.load_profiles(), vec![p]);

        for i in 0..5 {
            paths.append_message(&Message::new("a-1", "user", "a-1", MsgKind::In, format!("m{i}"))).unwrap();
        }
        let last = paths.messages("a-1", 2);
        assert_eq!(last.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), vec!["m3", "m4"]);

        let mem = vec![Memory { id: "1".into(), text: "prefiere pnpm".into(), at: 1 }];
        paths.save_memories("a-1", &mem).unwrap();
        assert_eq!(paths.memories("a-1"), mem);

        paths.remove_agent("a-1").unwrap();
        assert!(paths.messages("a-1", 10).is_empty());
        let _ = std::fs::remove_dir_all(&paths.root);
    }

    #[test]
    fn unreadable_team_file_is_kept_aside() {
        let paths = temp_root("bad");
        std::fs::create_dir_all(&paths.root).unwrap();
        std::fs::write(paths.root.join("team.json"), "{ not json").unwrap();
        assert!(paths.load_profiles().is_empty());
        let kept = std::fs::read_dir(&paths.root).unwrap().filter_map(|e| e.ok()).any(|e| e.file_name().to_string_lossy().contains("unreadable"));
        assert!(kept);
        let _ = std::fs::remove_dir_all(&paths.root);
    }
}
