use parking_lot::Mutex;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
#[cfg(windows)]
#[path = "pty_conpty.rs"]
mod conpty;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::fs::{File, OpenOptions};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::ptyd;

/// Recent output of a session. Sessions outlive the widgets that display them (layout switch, workspace
/// switch), so a widget that mounts later replays this instead of starting from a blank screen.
#[derive(Default)]
pub struct Backlog {
    data: Vec<u8>,
    /// Total bytes ever emitted (including those already trimmed from `data`).
    total: u64,
    journal: Option<OutputJournal>,
}

const BACKLOG_MAX_BYTES: usize = 512 * 1024;
const JOURNAL_MAX_BYTES: u64 = 64 * 1024 * 1024;

/// A bounded replay journal bridges UI snapshots while the host keeps running.
struct OutputJournal {
    file: Option<File>,
    path: PathBuf,
    start: u64,
    len: u64,
}

impl OutputJournal {
    fn create(start: u64) -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("maquina-pty-{}.replay", uuid::Uuid::new_v4()));
        let file = OpenOptions::new().create_new(true).read(true).write(true).open(&path)?;
        Ok(Self { file: Some(file), path, start, len: 0 })
    }

    fn append(&mut self, offset: u64, bytes: &[u8]) -> std::io::Result<()> {
        let file = self.file.as_mut().unwrap();
        if self.len + bytes.len() as u64 > JOURNAL_MAX_BYTES {
            file.set_len(0)?;
            self.start = offset;
            self.len = 0;
        }
        file.seek(SeekFrom::End(0))?;
        file.write_all(bytes)?;
        self.len += bytes.len() as u64;
        Ok(())
    }

    fn since(&self, offset: u64, end: u64) -> Option<String> {
        if offset < self.start || offset > end { return None; }
        let mut file = self.file.as_ref()?.try_clone().ok()?;
        file.seek(SeekFrom::Start(offset - self.start)).ok()?;
        let mut bytes = vec![0; usize::try_from(end - offset).ok()?];
        file.read_exact(&mut bytes).ok()?;
        Some(String::from_utf8_lossy(&bytes).to_string())
    }
}

impl Drop for OutputJournal {
    fn drop(&mut self) {
        self.file.take();
        let _ = std::fs::remove_file(&self.path);
    }
}

impl Backlog {
    /// Appends a chunk and returns the offset the chunk starts at.
    fn push(&mut self, chunk: &[u8]) -> u64 {
        let offset = self.total;
        if self.journal.is_none() {
            self.journal = OutputJournal::create(offset).ok();
        }
        if let Some(journal) = self.journal.as_mut() {
            if journal.append(offset, chunk).is_err() {
                self.journal = None;
            }
        }
        self.total += chunk.len() as u64;
        self.data.extend_from_slice(chunk);
        if self.data.len() > BACKLOG_MAX_BYTES {
            let excess = self.data.len() - BACKLOG_MAX_BYTES;
            self.data.drain(..excess);
            // do not start in the middle of a multi-byte character
            let lead = self
                .data
                .iter()
                .take_while(|b| **b & 0b1100_0000 == 0b1000_0000)
                .count();
            self.data.drain(..lead);
        }
        offset
    }

    /// Output from `offset` on. `reset` tells the reader its offset fell off the retained window (or is bogus), so
    /// what it gets is the whole retained output and it should start its screen over.
    fn since(&self, offset: u64) -> (String, u64, bool) {
        let start = self.total - self.data.len() as u64;
        if offset >= self.total {
            return (String::new(), self.total, offset > self.total);
        }
        if offset < start {
            if let Some(text) = self.journal.as_ref().and_then(|j| j.since(offset, self.total)) {
                return (text, self.total, false);
            }
            return (String::from_utf8_lossy(&self.data).to_string(), self.total, true);
        }
        let from = (offset - start) as usize;
        (String::from_utf8_lossy(&self.data[from..]).to_string(), self.total, false)
    }

    fn snapshot(&self) -> (String, u64) {
        (String::from_utf8_lossy(&self.data).to_string(), self.total)
    }
}

pub struct PtySession {
    pub master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    pub writer: Arc<PtyWriter>,
    pub child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    pub shell: String,
    pub cwd: String,
    /// Unique per spawn, lets a finished reader thread tell whether the map entry is still "its" session.
    pub generation: u64,
    pub identity: String,
    pub backlog: Arc<Mutex<Backlog>>,
    /// Current (cols, rows) of the pseudoconsole, for viewers that mirror the screen.
    pub size: Arc<Mutex<(u16, u16)>>,
    pub startup_script_applied: bool,
}

/// A single owner preserves input order without blocking IPC on a full ConPTY pipe.
pub struct PtyWriter {
    queue: mpsc::SyncSender<Vec<u8>>,
    error: Arc<Mutex<Option<String>>>,
}

impl PtyWriter {
    fn start(mut writer: Box<dyn Write + Send>) -> Self {
        let (queue, input) = mpsc::sync_channel::<Vec<u8>>(64);
        let error = Arc::new(Mutex::new(None));
        let failed = error.clone();
        thread::spawn(move || {
            while let Ok(data) = input.recv() {
                if let Err(e) = writer.write_all(&data).and_then(|_| writer.flush()) {
                    *failed.lock() = Some(format!("Error escribiendo en la terminal: {e}"));
                    break;
                }
            }
        });
        Self { queue, error }
    }

    fn enqueue(&self, data: &[u8]) -> Result<(), String> {
        if let Some(error) = self.error.lock().as_ref() {
            return Err(error.clone());
        }
        if data.len() > 1024 * 1024 {
            return Err("La entrada supera el límite de 1 MiB".into());
        }
        self.queue.try_send(data.to_vec()).map_err(|e| match e {
            mpsc::TrySendError::Full(_) => "La cola de entrada de la terminal está llena".into(),
            mpsc::TrySendError::Disconnected(_) => "La entrada de la terminal está cerrada".into(),
        })
    }
}

impl PtySession {
    /// Recent output as text (what a late-attaching widget would replay).
    pub fn backlog_text(&self) -> String {
        self.backlog.lock().snapshot().0
    }
}

#[derive(Default)]
pub struct PtyManager {
    pub sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    /// Serialises spawn_pty so two concurrent calls with the same id (e.g. React StrictMode double mount)
    /// cannot both create a shell.
    spawn_lock: Mutex<()>,
    next_generation: AtomicU64,
    /// Where terminals really live: this process, or the background host that outlives the app.
    pub backend: Mutex<ptyd::Backend>,
    /// Elevated background host started on demand via Windows UAC for admin terminals.
    pub admin_backend: Mutex<Option<Arc<ptyd::Client>>>,
    /// Serialises starting the elevated host so concurrent panes only trigger one UAC prompt.
    pub admin_start_lock: Mutex<()>,
    /// Session IDs managed by `admin_backend`.
    pub admin_ids: Mutex<HashSet<String>>,
}

impl PtyManager {
    pub fn is_admin_session(&self, id: &str) -> bool {
        self.admin_ids.lock().contains(id)
    }

    pub fn mark_admin_session(&self, id: &str) {
        self.admin_ids.lock().insert(id.to_string());
    }

    pub fn unmark_admin_session(&self, id: &str) {
        self.admin_ids.lock().remove(id);
    }

    /// Kills every running shell. Called when the app exits so no orphan shells survive.
    pub fn kill_all(&self) {
        let drained: Vec<PtySession> = self.sessions.lock().drain().map(|(_, s)| s).collect();
        for session in drained {
            let _ = session.child.lock().kill();
            // Dropped on a helper thread: ConPTY ClosePseudoConsole can block
            thread::spawn(move || drop(session));
        }
    }
}

/// Splits `buf` into the longest valid UTF-8 prefix and the incomplete multi-byte tail (0..=3 bytes),
/// so characters split across two reads are not turned into U+FFFD.
fn split_incomplete_utf8(buf: &[u8]) -> usize {
    let len = buf.len();
    for back in 1..=len.min(3) {
        let b = buf[len - back];
        if b & 0b1100_0000 == 0b1000_0000 {
            continue; // continuation byte, keep looking for the lead byte
        }
        let needed = if b >= 0b1111_0000 {
            4
        } else if b >= 0b1110_0000 {
            3
        } else if b >= 0b1100_0000 {
            2
        } else {
            1
        };
        return if needed > back { len - back } else { len };
    }
    len
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PtyOutputPayload {
    pub id: String,
    pub data: String,
    /// Byte offset of this chunk in the session's output stream (lets a re-attaching widget skip what the
    /// replayed backlog already contains).
    pub offset: u64,
    #[serde(default)]
    pub generation: String,
}

#[derive(Serialize, Clone)]
pub struct PtyExitPayload {
    pub id: String,
    pub generation: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PtyInfo {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    /// Output produced so far (replayed into the widget's terminal).
    pub backlog: String,
    /// Stream offset the backlog ends at: live events with a smaller offset are already in `backlog`.
    pub backlog_end: u64,
    /// True when an already running session was re-attached instead of spawning a new shell.
    pub reattached: bool,
    /// Stable for this process lifetime, including reconnects to the host.
    #[serde(default)]
    pub generation: String,
    #[serde(default)]
    pub cols: u16,
    #[serde(default)]
    pub rows: u16,
    /// Requested replay offset is older than retained output.
    #[serde(default)]
    pub backlog_reset: bool,
    #[serde(default)]
    pub startup_script_applied: bool,
}

/// Where the output of a session goes: Tauri events in the app, connected clients in the background host.
pub trait PtySink: Send + Sync + 'static {
    fn output(&self, payload: PtyOutputPayload);
    fn exit(&self, id: String, generation: String);
}

pub struct TauriSink(pub AppHandle);

impl PtySink for TauriSink {
    fn output(&self, payload: PtyOutputPayload) {
        let _ = self.0.emit("pty-output", payload);
    }
    fn exit(&self, id: String, generation: String) {
        let _ = self.0.emit("pty-exit", PtyExitPayload { id, generation });
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct SpawnRequest {
    pub id: String,
    pub shell: Option<String>,
    pub cwd: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    pub init_cmd: Option<String>,
    #[serde(default)]
    pub resume_offset: Option<u64>,
    #[serde(default)]
    pub resume_generation: Option<String>,
    #[serde(default)]
    pub startup_script: Option<String>,
    /// Extra environment variables for the shell (the space's variables and secrets). Names are checked again here.
    #[serde(default)]
    pub env: Option<std::collections::BTreeMap<String, String>>,
}

/// An environment variable name a shell can carry: letters, digits and `_`, not starting with a digit, and none of
/// the variables Maquina or Windows rely on to start the shell at all.
pub fn valid_env_name(name: &str) -> bool {
    const RESERVED: &[&str] = &["PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "TERM", "COLORTERM", "MAQUINA_WORKSPACE"];
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !RESERVED.contains(&name.to_ascii_uppercase().as_str())
}

/// What the shell learns about the terminal. Some programs choose inline images from the environment alone
/// (Codex enables Kitty graphics when `TERM_PROGRAM` contains "kitty"), so the xterm image addon stays unused
/// unless it is announced. The name must not be the Kitty application's own: `KITTY_WINDOW_ID` or
/// `TERM_PROGRAM=kitty` make yazi and others use Kitty's Unicode placeholders, which the addon does not draw.
/// Without them they ask the terminal and pick Sixel or classic Kitty placements, which it does.
/// A space's own variables are applied later and can override these.
const TERMINAL_IDENTITY: [(&str, &str); 2] = [
    ("TERM_PROGRAM", "maquina-kitty"),
    ("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION")),
];

/// Left behind when Maquina is started from another terminal; a shell inside Maquina is not in that terminal,
/// and these would make programs draw images (or not) for the wrong one.
const FOREIGN_TERMINAL_IDENTITY: [&str; 12] = [
    "KITTY_WINDOW_ID",
    "KITTY_PID",
    "KITTY_LISTEN_ON",
    "WEZTERM_EXECUTABLE",
    "WEZTERM_VERSION",
    "WEZTERM_PANE",
    "WT_SESSION",
    "WT_PROFILE_ID",
    "GHOSTTY_RESOURCES_DIR",
    "ITERM_SESSION_ID",
    "KONSOLE_VERSION",
    "VSCODE_INJECTION",
];

/// WSL only passes Windows variables listed in WSLENV; add the terminal identity to whatever is already there.
fn wslenv_with_identity(current: Option<&str>) -> String {
    let mut entries: Vec<&str> = current.unwrap_or("").split(':').filter(|e| !e.is_empty()).collect();
    for (name, _) in TERMINAL_IDENTITY {
        if !entries.iter().any(|e| e.split('/').next().is_some_and(|n| n.eq_ignore_ascii_case(name))) {
            entries.push(name);
        }
    }
    entries.join(":")
}

/// PowerShell's EncodedCommand accepts UTF-16LE in standard padded Base64.
fn encode_powershell_command(script: &str) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut encoded = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        encoded.push(ALPHABET[(a >> 2) as usize] as char);
        encoded.push(ALPHABET[(((a & 3) << 4) | (b >> 4)) as usize] as char);
        encoded.push(if chunk.len() > 1 { ALPHABET[(((b & 15) << 2) | (c >> 6)) as usize] as char } else { '=' });
        encoded.push(if chunk.len() > 2 { ALPHABET[(c & 63) as usize] as char } else { '=' });
    }
    encoded
}

fn apply_startup_script(program: &str, args: &mut Vec<String>, script: Option<&str>) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program).to_ascii_lowercase();
    let Some(script) = script.filter(|s| !s.trim().is_empty()) else { return false };
    if matches!(name.as_str(), "powershell" | "powershell.exe" | "pwsh" | "pwsh.exe") {
        args.extend(["-NoExit".into(), "-EncodedCommand".into(), encode_powershell_command(script)]);
        return true;
    }
    // POSIX shells: run the script and then replace the process with the interactive login shell —
    // the equivalent of PowerShell's -EncodedCommand -NoExit (nothing is typed into the prompt).
    #[cfg(not(windows))]
    if !matches!(name.as_str(), "ssh" | "ssh.exe" | "wsl" | "wsl.exe") {
        args.extend(["-c".into(), format!("{script}\nexec {name} -l")]);
        return true;
    }
    false
}

/// A WSL distro name goes to `wsl.exe -d`: only plain names are accepted.
pub(crate) fn valid_distro(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// `wsl:<distro>` opens that distro, `ssh:<destination and options>` runs ssh; both are real shells in a
/// PTY, so everything (colors, full-screen programs, agents) works the same as locally. WSL only exists
/// on Windows; on Linux `ssh:` must run the system's own `ssh`, not the Windows `ssh.exe`.
fn resolve_remote_shell(requested: &str) -> Option<(String, Vec<String>)> {
    #[cfg(windows)]
    if let Some(distro) = requested.strip_prefix("wsl:") {
        let distro = distro.trim();
        if valid_distro(distro) {
            return Some(("wsl.exe".to_string(), vec!["-d".to_string(), distro.to_string()]));
        }
    }
    #[cfg(not(windows))]
    if requested.starts_with("wsl:") {
        return None;
    }
    if let Some(target) = requested.strip_prefix("ssh:") {
        let args: Vec<String> = target.split_whitespace().map(str::to_string).collect();
        // the destination is the last argument and must not be mistaken for an option
        if args.last().map(|d| !d.starts_with('-')).unwrap_or(false) {
            #[cfg(windows)]
            return Some(("ssh.exe".to_string(), args));
            #[cfg(not(windows))]
            return Some(("ssh".to_string(), args));
        }
    }
    None
}

fn resolve_default_shell(requested: Option<String>) -> (String, Vec<String>) {
    if let Some(req) = requested {
        if let Some(found) = resolve_remote_shell(req.trim()) {
            return found;
        }
        let trimmed = req.trim().to_lowercase();
        // Linux/Omarchy: the app asks for Windows shells in many places ("powershell" is its default). Those map to
        // the user's own shell; PowerShell 7 is used only when it is really installed.
        #[cfg(not(target_os = "windows"))]
        if matches!(trimmed.as_str(), "powershell" | "pwsh" | "cmd" | "wsl" | "git-bash") {
            if matches!(trimmed.as_str(), "powershell" | "pwsh") && crate::cli_chat::resolve("pwsh").is_some() {
                return ("pwsh".to_string(), vec!["-NoLogo".to_string()]);
            }
            return native_shell();
        }
        if !trimmed.is_empty() {
            match trimmed.as_str() {
                "powershell" => {
                    return ("powershell.exe".to_string(), vec!["-NoLogo".to_string()]);
                }
                "pwsh" => {
                    return ("pwsh.exe".to_string(), vec!["-NoLogo".to_string()]);
                }
                "cmd" => {
                    return ("cmd.exe".to_string(), vec![]);
                }
                "wsl" => {
                    return ("wsl.exe".to_string(), vec![]);
                }
                "git-bash" | "bash" => {
                    #[cfg(target_os = "windows")]
                    {
                        let git_bash = "C:\\Program Files\\Git\\bin\\bash.exe";
                        if std::path::Path::new(git_bash).exists() {
                            return (git_bash.to_string(), vec!["--login".to_string(), "-i".to_string()]);
                        }
                        return ("bash.exe".to_string(), vec![]);
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        return ("bash".to_string(), vec!["-l".to_string()]);
                    }
                }
                _ => {
                    return (req, vec![]);
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        ("powershell.exe".to_string(), vec!["-NoLogo".to_string()])
    }
    #[cfg(not(target_os = "windows"))]
    {
        native_shell()
    }
}

/// The login shell of the user ($SHELL), started as a login shell so mise/PATH and the Omarchy environment load.
#[cfg(not(target_os = "windows"))]
fn native_shell() -> (String, Vec<String>) {
    let shell = std::env::var("SHELL").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "/bin/bash".to_string());
    (shell, vec!["-l".to_string()])
}

/// Installed WSL distributions (empty when WSL is not available).
#[tauri::command]
pub async fn list_wsl_distros() -> Result<Vec<String>, String> {
    // WSL only exists on Windows: no spawn is attempted elsewhere (it would only fail).
    #[cfg(not(target_os = "windows"))]
    return Ok(Vec::new());
    #[cfg(target_os = "windows")]
    tauri::async_runtime::spawn_blocking(|| {
        let mut cmd = std::process::Command::new("wsl.exe");
        cmd.args(["-l", "-q"]).stdin(std::process::Stdio::null());
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let out = match cmd.output() {
            Ok(o) if o.status.success() => o.stdout,
            _ => return Ok(Vec::new()),
        };
        Ok(parse_wsl_list(&out))
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

/// `wsl -l -q` prints UTF-16LE (with a BOM and a line ending per entry), not UTF-8.
fn parse_wsl_list(raw: &[u8]) -> Vec<String> {
    let units: Vec<u16> = raw
        .chunks_exact(2)
        .map(|b| u16::from_le_bytes([b[0], b[1]]))
        .collect();
    String::from_utf16_lossy(&units)
        .lines()
        .map(|l| l.trim().trim_start_matches('\u{feff}').trim().to_string())
        .filter(|l| valid_distro(l))
        .collect()
}

#[tauri::command]
pub async fn spawn_pty(
    app: AppHandle,
    _state: State<'_, PtyManager>,
    id: String,
    shell: Option<String>,
    cwd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    init_cmd: Option<String>,
    resume_offset: Option<u64>,
    resume_generation: Option<String>,
    startup_script: Option<String>,
    admin: Option<bool>,
    allow_admin_prompt: Option<bool>,
    env: Option<std::collections::BTreeMap<String, String>>,
) -> Result<PtyInfo, String> {
    let req = SpawnRequest { id, shell, cwd, cols, rows, init_cmd, resume_offset, resume_generation, startup_script, env };
    if admin.unwrap_or(false) {
        let prompt = allow_admin_prompt.unwrap_or(true);
        let probe = app.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            let manager = probe.state::<PtyManager>();
            let client = ptyd::remote_admin(&probe, &manager, prompt)?;
            let info = client.spawn(&req)?;
            manager.mark_admin_session(&req.id);
            Ok(info)
        })
        .await
        .map_err(|e| format!("Tarea interrumpida: {e}"))?;
    }
    // Connecting to (or starting) the background host can take a moment: keep it off the async workers
    let probe = app.clone();
    let remote = tauri::async_runtime::spawn_blocking(move || {
        let manager = probe.state::<PtyManager>();
        ptyd::remote(&probe, &manager)
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?;
    if let Some(client) = remote {
        return tauri::async_runtime::spawn_blocking(move || client.spawn(&req))
            .await
            .map_err(|e| format!("Tarea interrumpida: {e}"))?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<PtyManager>();
        spawn_session(&manager, Arc::new(TauriSink(app.clone())), req)
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

/// Creates (or re-attaches to) the shell for `req.id`. Used by the app itself and by the background host.
pub fn spawn_session(
    state: &PtyManager,
    sink: Arc<dyn PtySink>,
    req: SpawnRequest,
) -> Result<PtyInfo, String> {
    let SpawnRequest { id, shell, cwd, cols, rows, init_cmd, resume_offset, resume_generation, startup_script, env } = req;
    if init_cmd.as_ref().is_some_and(|s| s.len() + 2 > 1024 * 1024) {
        return Err("El comando inicial supera el límite de 1 MiB".into());
    }
    let _spawn_guard = state.spawn_lock.lock();

    // If session with same ID already exists and is still running, return its info
    let stale_session = {
        let mut sessions = state.sessions.lock();
        if let Some(existing) = sessions.get(&id) {
            let still_running = existing
                .child
                .lock()
                .try_wait()
                .map(|status| status.is_none())
                .unwrap_or(false);
            if still_running {
                // Replay at the previous geometry before the viewer requests a resize.
                let (cols, rows) = *existing.size.lock();
                let retained = existing.backlog.lock();
                let matching_offset = resume_offset.filter(|_| resume_generation.as_deref() == Some(existing.identity.as_str()));
                let (backlog, backlog_end, backlog_reset) = match matching_offset {
                    Some(offset) => retained.since(offset),
                    None => { let (data, end) = retained.snapshot(); (data, end, false) }
                };
                return Ok(PtyInfo {
                    id: id.clone(),
                    shell: existing.shell.clone(),
                    cwd: existing.cwd.clone(),
                    backlog,
                    backlog_end,
                    reattached: true,
                    generation: existing.identity.clone(),
                    cols,
                    rows,
                    backlog_reset,
                    startup_script_applied: existing.startup_script_applied,
                });
            }
        }
        sessions.remove(&id)
    };

    if let Some(old) = stale_session {
        thread::spawn(move || {
            let _ = old.child.lock().kill();
            drop(old);
        });
    }

    #[cfg(windows)]
    if let Err(error) = conpty::prepare() {
        eprintln!("Could not load bundled ConPTY, using system ConPTY: {error}");
    }
    let pty_system = native_pty_system();
    let size = PtySize {
        rows: rows.unwrap_or(28).max(5),
        cols: cols.unwrap_or(100).max(20),
        pixel_width: 0,
        pixel_height: 0,
    };

    let pair = pty_system
        .openpty(size)
        .map_err(|e| format!("Failed to open PTY: {e}"))?;

    let (shell_prog, mut shell_args) = resolve_default_shell(shell);
    if startup_script.as_ref().is_some_and(|s| s.len() > 8192) {
        return Err("El script de integración supera el límite de 8 KiB".into());
    }
    let startup_script_applied = apply_startup_script(&shell_prog, &mut shell_args, startup_script.as_deref());
    let wsl = shell_prog.eq_ignore_ascii_case("wsl.exe");
    let linux_cwd = cwd.as_ref().filter(|p| wsl && p.starts_with('/')).cloned();
    if let Some(path) = linux_cwd.as_ref() {
        shell_args.extend(["--cd".to_string(), path.clone()]);
    }
    let mut cmd = CommandBuilder::new(&shell_prog);
    for arg in shell_args {
        cmd.arg(arg);
    }

    let launch_cwd = cwd
        .filter(|p| !p.trim().is_empty() && std::path::Path::new(p).is_dir())
        .unwrap_or_else(crate::fs_ops::get_default_cwd);
    let resolved_cwd = linux_cwd.unwrap_or_else(|| launch_cwd.clone());

    cmd.cwd(&launch_cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    for name in FOREIGN_TERMINAL_IDENTITY {
        cmd.env_remove(name);
    }
    for (name, value) in TERMINAL_IDENTITY {
        cmd.env(name, value);
    }
    if wsl {
        cmd.env("WSLENV", wslenv_with_identity(std::env::var("WSLENV").ok().as_deref()));
    }
    cmd.env("MAQUINA_WORKSPACE", &resolved_cwd);
    for (name, value) in env.iter().flatten() {
        if valid_env_name(name) && !value.contains('\0') {
            cmd.env(name, value);
        }
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Failed to spawn shell '{shell_prog}': {e}"))?;

    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to clone PTY reader: {e}"))?;

    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Failed to take PTY writer: {e}"))?;

    let writer = Arc::new(PtyWriter::start(writer));

    let generation = state.next_generation.fetch_add(1, Ordering::Relaxed);
    let identity = uuid::Uuid::new_v4().to_string();
    let backlog = Arc::new(Mutex::new(Backlog::default()));
    let (session_id_for_info, shell_for_info, cwd_for_info) =
        (id.clone(), shell_prog.clone(), resolved_cwd.clone());

    // Register the session BEFORE the reader thread starts: a shell that exits immediately must find
    // its entry to remove instead of leaving a stale one behind.
    let child_handle = Arc::new(Mutex::new(child));
    state.sessions.lock().insert(
        id.clone(),
        PtySession {
            master: Arc::new(Mutex::new(pair.master)),
            writer: writer.clone(),
            child: child_handle.clone(),
            shell: shell_prog,
            cwd: resolved_cwd,
            generation,
            identity: identity.clone(),
            backlog: backlog.clone(),
            size: Arc::new(Mutex::new((size.cols, size.rows))),
            startup_script_applied,
        },
    );

    let session_id = id;
    let sink_out = sink;
    let sessions_ref = state.sessions.clone();
    let reader_backlog = backlog.clone();

    // ConPTY does not end the output stream when the shell exits (`exit`, a crash): the reader would block forever
    // and the terminal would stay "alive" with nothing behind it. This watcher notices the exit, lets the last
    // output drain, then closes the pseudoconsole, which ends the reader and lets the normal exit path run.
    let closed_by_watcher = Arc::new(AtomicBool::new(false));
    {
        let sessions = state.sessions.clone();
        let child = child_handle;
        let closed = closed_by_watcher.clone();
        let watched_id = session_id.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_millis(250));
            let still_mine = sessions
                .lock()
                .get(&watched_id)
                .map(|s| s.generation == generation)
                .unwrap_or(false);
            if !still_mine {
                return;
            }
            let exited = child.lock().try_wait().map(|status| status.is_some()).unwrap_or(false);
            if !exited {
                continue;
            }
            let removed = {
                let mut map = sessions.lock();
                match map.get(&watched_id) {
                    Some(s) if s.generation == generation => map.remove(&watched_id),
                    _ => None,
                }
            };
            if removed.is_some() {
                closed.store(true, Ordering::SeqCst);
                drop(removed);
            }
            return;
        });
    }

    // Two threads: one only reads the shell (never blocked by the UI), the other batches what it read into few,
    // larger events. A burst of output (a build, `cat` of a big file) from several terminals would otherwise be
    // thousands of tiny IPC messages; typed keystrokes are echoed as a single tiny chunk and go out immediately.
    // At most about 2 MiB waits between the reader and emitter.
    let (chunk_tx, chunk_rx) = mpsc::sync_channel::<String>(128);
    thread::spawn(move || {
        let mut buf = [0u8; 16384];
        let mut pending: Vec<u8> = Vec::with_capacity(16384 + 4);
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let keep_from = split_incomplete_utf8(&pending);
                    if keep_from == 0 {
                        continue;
                    }
                    let data = String::from_utf8_lossy(&pending[..keep_from]).to_string();
                    pending.drain(..keep_from);
                    if chunk_tx.send(data).is_err() {
                        return;
                    }
                }
            }
        }
        if !pending.is_empty() {
            let _ = chunk_tx.send(String::from_utf8_lossy(&pending).to_string());
        }
        // dropping the sender tells the emitter that the shell is gone
    });

    let output_identity = identity.clone();
    thread::spawn(move || {
        const BURST_BYTES: usize = 2048;
        const MAX_BATCH_BYTES: usize = 128 * 1024;
        const BURST_WAIT: Duration = Duration::from_millis(3);

        let emit = |data: String| {
            let offset = reader_backlog.lock().push(data.as_bytes());
            sink_out.output(PtyOutputPayload {
                id: session_id.clone(),
                data,
                offset,
                generation: output_identity.clone(),
            });
        };

        'session: while let Ok(mut batch) = chunk_rx.recv() {
            loop {
                while let Ok(more) = chunk_rx.try_recv() {
                    batch.push_str(&more);
                    if batch.len() >= MAX_BATCH_BYTES {
                        break;
                    }
                }
                // a big batch means the shell is still streaming: give it a moment to fill the next one
                if batch.len() < BURST_BYTES || batch.len() >= MAX_BATCH_BYTES {
                    break;
                }
                match chunk_rx.recv_timeout(BURST_WAIT) {
                    Ok(more) => batch.push_str(&more),
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        emit(batch);
                        break 'session;
                    }
                }
            }
            emit(batch);
        }
        // Remove only if the entry still belongs to THIS session (a restart may have replaced it), and
        // outside of any drop to prevent a ConPTY ClosePseudoConsole deadlock.
        let removed = {
            let mut sessions = sessions_ref.lock();
            match sessions.get(&session_id) {
                Some(s) if s.generation == generation => sessions.remove(&session_id),
                _ => None,
            }
        };
        if removed.is_some() || closed_by_watcher.load(Ordering::SeqCst) {
            drop(removed);
            sink_out.exit(session_id, output_identity);
        }
    });

    // Readers are running before any potentially blocking initial command is sent.
    if let Some(initial) = init_cmd.filter(|s| !s.trim().is_empty()) {
        writer.enqueue(format!("{}\r\n", initial.trim()).as_bytes())?;
    }
    let (backlog_text, backlog_end) = backlog.lock().snapshot();
    Ok(PtyInfo {
        id: session_id_for_info,
        shell: shell_for_info,
        cwd: cwd_for_info,
        backlog: backlog_text,
        backlog_end,
        reattached: false,
        generation: identity,
        cols: size.cols,
        rows: size.rows,
        backlog_reset: false,
        startup_script_applied,
    })
}

/// True when sessions live in the background host (connected, or being reconnected).
fn uses_host(state: &PtyManager) -> bool {
    matches!(&*state.backend.lock(), ptyd::Backend::Remote(_))
}

fn uses_remote_or_admin(state: &PtyManager, id: &str) -> bool {
    state.is_admin_session(id) || uses_host(state)
}

fn backend_for_id(app: &AppHandle, state: &PtyManager, id: &str) -> Option<Arc<ptyd::Client>> {
    if state.is_admin_session(id) {
        ptyd::admin_for_io(app, state)
    } else {
        ptyd::remote_for_io(state)
    }
}

#[tauri::command]
pub async fn write_pty(
    app: AppHandle,
    state: State<'_, PtyManager>,
    id: String,
    data: String,
) -> Result<(), String> {
    if !uses_remote_or_admin(&state, &id) {
        return write_local(&state, &id, &data);
    }
    // a lost connection is restored in the background: the keystroke waits for it instead of failing
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<PtyManager>();
        match backend_for_id(&app, &manager, &id) {
            Some(client) => client.write(&id, &data),
            None => write_local(&manager, &id, &data),
        }
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

pub fn write_local(state: &PtyManager, id: &str, data: &str) -> Result<(), String> {
    let writer_arc = {
        let sessions = state.sessions.lock();
        sessions.get(id).map(|s| s.writer.clone())
    };
    if let Some(writer) = writer_arc {
        writer.enqueue(data.as_bytes())
    } else {
        Err(format!("PTY session '{id}' not found"))
    }
}

#[tauri::command]
pub async fn resize_pty(
    app: AppHandle,
    state: State<'_, PtyManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if !uses_remote_or_admin(&state, &id) {
        return resize_local(&state, &id, cols, rows);
    }
    // the background host answers over a socket with a long timeout: never pin an async worker on it
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<PtyManager>();
        match backend_for_id(&app, &manager, &id) {
            Some(client) => client.resize(&id, cols, rows),
            None => resize_local(&manager, &id, cols, rows),
        }
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

pub fn resize_local(state: &PtyManager, id: &str, cols: u16, rows: u16) -> Result<(), String> {
    let master_arc = {
        let sessions = state.sessions.lock();
        sessions.get(id).map(|s| s.master.clone())
    };
    if let Some(master) = master_arc {
        let guard = master.lock();
        guard
            .resize(PtySize {
                rows: rows.max(2),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Resize PTY error: {e}"))?;
        if let Some(s) = state.sessions.lock().get(id) {
            *s.size.lock() = (cols.max(10), rows.max(2));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn kill_pty(app: AppHandle, state: State<'_, PtyManager>, id: String) -> Result<(), String> {
    if !uses_remote_or_admin(&state, &id) {
        return kill_local(&state, &id);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<PtyManager>();
        let result = match backend_for_id(&app, &manager, &id) {
            Some(client) => client.kill(&id),
            None => kill_local(&manager, &id),
        };
        manager.unmark_admin_session(&id);
        result
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

pub fn kill_local(state: &PtyManager, id: &str) -> Result<(), String> {
    let removed = {
        let mut sessions = state.sessions.lock();
        sessions.remove(id)
    };
    if let Some(session) = removed {
        thread::spawn(move || {
            let _ = session.child.lock().kill();
            drop(session);
        });
    }
    Ok(())
}

/// One row of the terminal list: (id, shell, cwd, running).
pub type SessionRow = (String, String, String, bool);

pub fn local_sessions(state: &PtyManager) -> Vec<SessionRow> {
    state
        .sessions
        .lock()
        .iter()
        .map(|(id, s)| {
            let alive = s.child.lock().try_wait().map(|st| st.is_none()).unwrap_or(false);
            (id.clone(), s.shell.clone(), s.cwd.clone(), alive)
        })
        .collect()
}

/// The process id of every running shell, by session id (to find the programs a terminal started).
pub fn local_pids(state: &PtyManager) -> Vec<(String, u32)> {
    state
        .sessions
        .lock()
        .iter()
        .filter_map(|(id, s)| s.child.lock().process_id().map(|pid| (id.clone(), pid)))
        .collect()
}

pub fn local_backlog(state: &PtyManager, id: &str) -> Option<String> {
    state.sessions.lock().get(id).map(|s| s.backlog_text())
}

/// Incremental read of a session's output, for viewers that mirror the screen.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct SinceChunk {
    pub data: String,
    /// offset to ask for next time
    pub end: u64,
    /// the reader must clear its screen before applying `data`
    pub reset: bool,
    pub cols: u16,
    pub rows: u16,
}

pub fn local_since(state: &PtyManager, id: &str, offset: u64) -> Option<SinceChunk> {
    let sessions = state.sessions.lock();
    let s = sessions.get(id)?;
    let (data, end, reset) = s.backlog.lock().since(offset);
    let (cols, rows) = *s.size.lock();
    Some(SinceChunk { data, end, reset, cols, rows })
}

fn active_client_for(state: &PtyManager, id: &str) -> Option<Arc<ptyd::Client>> {
    if state.is_admin_session(id) {
        ptyd::current_admin(state)
    } else {
        ptyd::current_remote(state)
    }
}

pub fn read_since(state: &PtyManager, id: &str, offset: u64) -> Option<SinceChunk> {
    match active_client_for(state, id) {
        Some(c) => c.since(id, offset).ok().flatten(),
        None => local_since(state, id, offset),
    }
}

/// Sessions wherever they live (this process or the background host), for tools like the MCP server.
pub fn list_sessions(state: &PtyManager) -> Vec<SessionRow> {
    let mut rows = match ptyd::current_remote(state) {
        Some(c) => c.list().unwrap_or_default(),
        None => local_sessions(state),
    };
    if let Some(admin) = ptyd::current_admin(state) {
        if let Ok(extra) = admin.list() {
            rows.extend(extra);
        }
    }
    rows
}

pub fn read_session(state: &PtyManager, id: &str) -> Option<String> {
    match active_client_for(state, id) {
        Some(c) => c.read(id).ok().flatten(),
        None => local_backlog(state, id),
    }
}

pub fn write_session(state: &PtyManager, id: &str, data: &str) -> Result<(), String> {
    match active_client_for(state, id) {
        Some(c) => c.write(id, data),
        None => write_local(state, id, data),
    }
}

#[cfg(test)]
mod shell_tests {
    use super::*;

    #[test]
    fn remote_shells_resolve() {
        // WSL only exists on Windows; on Linux `ssh:` runs the system's own ssh, not ssh.exe.
        #[cfg(windows)]
        {
            assert_eq!(resolve_remote_shell("wsl:Ubuntu-22.04"), Some(("wsl.exe".into(), vec!["-d".into(), "Ubuntu-22.04".into()])));
        }
        #[cfg(not(windows))]
        {
            assert_eq!(resolve_remote_shell("wsl:Ubuntu-22.04"), None);
            assert_eq!(
                resolve_remote_shell("ssh:-p 2222 dev@host"),
                Some(("ssh".into(), vec!["-p".into(), "2222".into(), "dev@host".into()]))
            );
        }
        assert_eq!(resolve_remote_shell("wsl:bad name; rm"), None);
        #[cfg(windows)]
        assert_eq!(
            resolve_remote_shell("ssh:-p 2222 dev@host"),
            Some(("ssh.exe".into(), vec!["-p".into(), "2222".into(), "dev@host".into()]))
        );
        assert_eq!(resolve_remote_shell("ssh:-oProxyCommand=x"), None);
        assert_eq!(resolve_remote_shell("ssh:"), None);
        assert_eq!(resolve_remote_shell("powershell"), None);
    }

    #[test]
    fn wsl_list_is_decoded_from_utf16() {
        let text = "\u{feff}Ubuntu\r\nDebian\r\n";
        let raw: Vec<u8> = text.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
        assert_eq!(parse_wsl_list(&raw), vec!["Ubuntu", "Debian"]);
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn powershell_profiles_remain_distinct() {
        assert_eq!(resolve_default_shell(Some("pwsh".into())).0, "pwsh.exe");
        assert_eq!(resolve_default_shell(Some("powershell".into())).0, "powershell.exe");
    }

    #[test]
    fn encoded_startup_preserves_unicode_and_shell_arguments() {
        assert_eq!(encode_powershell_command("A"), "QQA=");
        assert_eq!(encode_powershell_command("AB"), "QQBCAA==");
        assert_eq!(encode_powershell_command("ñ"), "8QA=");
        assert_eq!(encode_powershell_command("😀"), "PdgA3g==");
        let mut args = vec!["-NoLogo".into()];
        assert!(apply_startup_script("C:\\Program Files\\PowerShell\\7\\pwsh.exe", &mut args, Some("A")));
        assert_eq!(args, ["-NoLogo", "-NoExit", "-EncodedCommand", "QQA="]);
        assert!(!apply_startup_script("powershell.exe", &mut Vec::new(), Some(" ")));
        // remote programs never take a startup script; other shells only do so on Unix
        #[cfg(windows)]
        assert!(!apply_startup_script("cmd.exe", &mut Vec::new(), Some("A")));
        #[cfg(not(windows))]
        assert!(!apply_startup_script("ssh", &mut Vec::new(), Some("A")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wslenv_carries_the_terminal_identity_once() {
        assert_eq!(wslenv_with_identity(None), "TERM_PROGRAM:TERM_PROGRAM_VERSION");
        assert_eq!(
            wslenv_with_identity(Some("USERPROFILE/p:term_program/u:")),
            "USERPROFILE/p:term_program/u:TERM_PROGRAM_VERSION"
        );
    }

    #[test]
    fn utf8_split_keeps_incomplete_tail() {
        let bytes = "añ".as_bytes(); // a, 0xC3, 0xB1
        assert_eq!(split_incomplete_utf8(bytes), bytes.len());
        assert_eq!(split_incomplete_utf8(&bytes[..2]), 1); // lead byte of 'ñ' without its continuation
        let emoji = "x😀".as_bytes(); // 4-byte sequence
        assert_eq!(split_incomplete_utf8(&emoji[..3]), 1);
        assert_eq!(split_incomplete_utf8(&emoji[..4]), 1);
        assert_eq!(split_incomplete_utf8(emoji), emoji.len());
        assert_eq!(split_incomplete_utf8(b"plain"), 5);
        assert_eq!(split_incomplete_utf8(b""), 0);
    }

    #[test]
    fn backlog_since_returns_only_new_output_and_flags_a_stale_reader() {
        let mut b = Backlog::default();
        b.push(b"hola ");
        b.push(b"mundo");
        assert_eq!(b.since(0), ("hola mundo".to_string(), 10, false));
        assert_eq!(b.since(5), ("mundo".to_string(), 10, false));
        assert_eq!(b.since(10), (String::new(), 10, false));
        assert_eq!(b.since(99), (String::new(), 10, true)); // an offset from a previous life of the session
        let big = vec![b'x'; BACKLOG_MAX_BYTES + 100];
        b.push(&big);
        // Simulate an unavailable journal: the bounded memory tail still reports a gap.
        b.journal = None;
        let (data, end, reset) = b.since(0);
        assert!(reset && end == b.total && data.len() == BACKLOG_MAX_BYTES);
    }

    #[test]
    fn backlog_tracks_offsets_and_trims() {
        let mut b = Backlog::default();
        assert_eq!(b.push(b"hello"), 0);
        assert_eq!(b.push(b" world"), 5);
        let (text, end) = b.snapshot();
        assert_eq!(text, "hello world");
        assert_eq!(end, 11);

        let big = vec![b'a'; BACKLOG_MAX_BYTES + 10];
        b.push(&big);
        let (text, end) = b.snapshot();
        assert_eq!(text.len(), BACKLOG_MAX_BYTES);
        assert_eq!(end, 11 + big.len() as u64);
    }

    #[test]
    fn journal_recovers_output_older_than_memory_tail() {
        let mut b = Backlog::default();
        b.push("antes ñ\r\n".as_bytes());
        let offset = b.total;
        let big = vec![b'x'; BACKLOG_MAX_BYTES + 100];
        b.push(&big);
        let (data, end, reset) = b.since(offset);
        assert!(!reset);
        assert_eq!(data.as_bytes(), &big);
        assert_eq!(end, offset + big.len() as u64);
        let (all, _, reset) = b.since(0);
        assert!(!reset);
        assert!(all.starts_with("antes ñ\r\n"));
    }

    #[test]
    fn journal_rotation_and_cleanup_are_explicit() {
        let path;
        {
            let mut journal = OutputJournal::create(0).unwrap();
            path = journal.path.clone();
            journal.append(0, b"old").unwrap();
            journal.len = JOURNAL_MAX_BYTES;
            journal.append(100, b"new").unwrap();
            assert!(journal.since(0, 103).is_none());
            assert_eq!(journal.since(100, 103).as_deref(), Some("new"));
        }
        assert!(!path.exists());
    }

    #[test]
    fn legacy_host_payloads_remain_readable() {
        let info: PtyInfo = serde_json::from_value(serde_json::json!({
            "id": "t", "shell": "cmd", "cwd": "C:\\", "backlog": "", "backlog_end": 0, "reattached": true
        })).unwrap();
        assert!(info.generation.is_empty());
        assert_eq!(info.cols, 0);
        assert!(!info.backlog_reset);
    }

    #[test]
    fn input_queue_is_bounded_and_keeps_order() {
        let (queue, input) = mpsc::sync_channel(2);
        let writer = PtyWriter { queue, error: Arc::new(Mutex::new(None)) };
        writer.enqueue(b"first").unwrap();
        writer.enqueue(b"second").unwrap();
        assert!(writer.enqueue(b"third").is_err());
        assert_eq!(input.recv().unwrap(), b"first");
        assert_eq!(input.recv().unwrap(), b"second");
        *writer.error.lock() = Some("broken pipe".into());
        assert_eq!(writer.enqueue(b"fourth"), Err("broken pipe".into()));
    }
}
