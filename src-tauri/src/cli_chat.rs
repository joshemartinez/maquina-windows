//! Lets the chat director think through the agent CLIs the user already pays for (Claude Code, Codex, OpenCode,
//! Antigravity) instead of an API key. Each call runs the CLI once in its non-interactive mode, in an empty folder and
//! with its own tools switched off or in read-only mode: it only has to answer with text, the director does the acting.

use crate::ai_ops::{ChatCompletion, ModelInfo};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const TIMEOUT: Duration = Duration::from_secs(240);
/// The Windows command line holds about 32k characters; Antigravity gets its prompt as an argument
const ARG_LIMIT: usize = 28_000;

#[derive(Serialize, Clone)]
pub struct CliAgent {
    pub id: String,
    pub name: String,
    pub installed: bool,
}

/// id, name shown, program. The ids match the terminal launcher's (Mistral Vibe is "mistral" there too).
const AGENTS: [(&str, &str, &str); 6] = [
    ("claude", "Claude Code", "claude"),
    ("codex", "Codex", "codex"),
    ("opencode", "OpenCode", "opencode"),
    ("antigravity", "Antigravity", "agy"),
    ("mistral", "Mistral Vibe", "vibe"),
    ("pi", "Pi", "pi"),
];

fn bin_of(agent: &str) -> Option<&'static str> {
    AGENTS.iter().find(|a| a.0 == agent).map(|a| a.2)
}

/// Folder every CLI call runs in. It must not sit under the user's home: the agents read AGENTS.md / CLAUDE.md files from
/// the folder and all its parents, and the user's own orchestration rules there would override the role we give them.
pub(crate) fn work_dir() -> PathBuf {
    let base = std::env::var_os("PUBLIC")
        .or_else(|| std::env::var_os("ProgramData"))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("maquina-director");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub(crate) fn hide(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

/// Whether this OpenCode takes `--standalone`. OpenCode 2 sends every command (`stats`, `api`, `models`…) to a shared
/// background server and, when that is not running, starts it (`opencode serve --service`) detached from our hidden
/// console, so Windows opens a visible console window for it. `--standalone` gives the call a private server that
/// ends with it. Older versions have no such server and reject the flag, so it is only passed when `--help` lists it.
pub(crate) fn opencode_standalone(path: &std::path::Path) -> bool {
    static SUPPORTED: OnceLock<bool> = OnceLock::new();
    *SUPPORTED.get_or_init(|| {
        let mut cmd = Command::new(path);
        cmd.arg("--help").stdin(Stdio::null());
        hide(&mut cmd);
        output_within(&mut cmd, std::time::Duration::from_secs(20))
            .map(|out| {
                String::from_utf8_lossy(&out.stdout).contains("--standalone")
                    || String::from_utf8_lossy(&out.stderr).contains("--standalone")
            })
            .unwrap_or(false)
    })
}

/// Full path of the executable a name resolves to on PATH (npm shims are `.cmd`, which `Command` can run).
pub(crate) fn resolve(bin: &str) -> Option<PathBuf> {
    let mut finder = Command::new(if cfg!(target_os = "windows") { "where.exe" } else { "which" });
    finder.arg(bin).stdin(Stdio::null());
    hide(&mut finder);
    let out = finder.output().ok().filter(|o| o.status.success())?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let paths: Vec<PathBuf> = text.lines().map(|l| PathBuf::from(l.trim())).filter(|p| !p.as_os_str().is_empty()).collect();
    if cfg!(target_os = "windows") {
        paths
            .iter()
            .find(|p| {
                p.extension()
                    .and_then(|e| e.to_str())
                    .map(|e| matches!(e.to_ascii_lowercase().as_str(), "exe" | "cmd" | "bat" | "com"))
                    .unwrap_or(false)
            })
            .cloned()
    } else {
        paths.into_iter().next()
    }
}

#[tauri::command]
pub async fn ai_cli_agents() -> Vec<CliAgent> {
    tauri::async_runtime::spawn_blocking(|| {
        AGENTS
            .iter()
            .map(|(id, name, bin)| CliAgent { id: id.to_string(), name: name.to_string(), installed: resolve(bin).is_some() })
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// request id -> process id, so a running call can be stopped
fn running() -> &'static Mutex<HashMap<String, u32>> {
    static R: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
    R.get_or_init(Default::default)
}

pub(crate) fn kill_tree(pid: u32) {
    kill_trees(&[pid]);
}

/// Several processes with their children, in one go (each run of the tool costs a noticeable moment on Windows).
pub(crate) fn kill_trees(pids: &[u32]) {
    if pids.is_empty() {
        return;
    }
    if cfg!(target_os = "windows") {
        let mut k = Command::new("taskkill");
        for pid in pids {
            k.args(["/PID", &pid.to_string()]);
        }
        k.args(["/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        hide(&mut k);
        let _ = k.status();
    } else {
        let _ = Command::new("kill").arg("-9").args(pids.iter().map(u32::to_string)).status();
    }
}

/// `Command::output` with a limit: a program that never ends (asking for a sign-in nobody can see, waiting for a server that
/// is down) is closed with its children instead of keeping the caller waiting forever.
pub(crate) fn output_within(cmd: &mut Command, limit: std::time::Duration) -> std::io::Result<std::process::Output> {
    use std::io::Read;
    use std::time::Instant;
    fn collect(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<Vec<u8>> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            let _ = tx.send(bytes);
        });
        rx
    }
    let late = || std::io::Error::new(std::io::ErrorKind::TimedOut, "el programa no terminó a tiempo");
    let deadline = Instant::now() + limit;
    let mut child = cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let (stdout, stderr) = (collect(child.stdout.take()), collect(child.stderr.take()));
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            kill_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
            return Err(late());
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    // a child it left behind may still hold the pipes open
    let rest = || deadline.saturating_duration_since(Instant::now()).max(std::time::Duration::from_millis(500));
    let stdout = stdout.recv_timeout(rest()).map_err(|_| late())?;
    let stderr = stderr.recv_timeout(rest()).map_err(|_| late())?;
    Ok(std::process::Output { status, stdout, stderr })
}

#[tauri::command]
pub async fn ai_cli_cancel(request_id: String) {
    let pid = running().lock().unwrap_or_else(|e| e.into_inner()).remove(&request_id);
    if let Some(pid) = pid {
        kill_tree(pid);
    }
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match chars.peek() {
            Some('[') => {
                chars.next();
                for n in chars.by_ref() {
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            }
            Some(']') => {
                chars.next();
                for n in chars.by_ref() {
                    if n == '\u{7}' {
                        break;
                    }
                }
            }
            _ => {
                chars.next();
            }
        }
    }
    out
}

struct Captured {
    ok: bool,
    stdout: String,
    stderr: String,
}

/// The PATH without the build folders a dev run (`cargo run`) piles in front of it: hundreds of them, which is more than
/// cmd.exe can cope with when it launches an npm shim.
pub(crate) fn clean_path() -> std::ffi::OsString {
    clean_path_of(&std::env::var_os("PATH").unwrap_or_default().to_string_lossy()).into()
}

fn clean_path_of(current: &str) -> String {
    let sep = if cfg!(target_os = "windows") { ';' } else { ':' };
    let mut seen = std::collections::HashSet::new();
    let kept: Vec<&str> = current
        .split(sep)
        .filter(|p| !p.is_empty())
        .filter(|p| {
            let l = p.to_lowercase().replace('/', "\\");
            !(l.contains("\\target\\debug\\") || l.contains("\\target\\release\\"))
        })
        .filter(|p| seen.insert(p.to_lowercase()))
        .collect();
    kept.join(&sep.to_string())
}

/// Runs a command to completion with a time limit; `id` lets `ai_cli_cancel` stop it.
fn run_capture(mut cmd: Command, stdin: Option<String>, id: &str, limit: Duration) -> Result<Captured, String> {
    cmd.current_dir(work_dir())
        .env("PATH", clean_path())
        .env("NO_COLOR", "1")
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo lanzar la CLI: {e}"))?;
    let pid = child.id();
    running().lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), pid);

    if let Some(text) = stdin {
        if let Some(mut si) = child.stdin.take() {
            std::thread::spawn(move || {
                let _ = si.write_all(text.as_bytes());
            });
        }
    }
    let read = |mut pipe: Box<dyn Read + Send>| std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = pipe.read_to_end(&mut buf);
        buf
    });
    let t_out = child.stdout.take().map(|p| read(Box::new(p)));
    let t_err = child.stderr.take().map(|p| read(Box::new(p)));

    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if started.elapsed() > limit => {
                timed_out = true;
                kill_tree(pid);
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(format!("Error esperando a la CLI: {e}")),
        }
    };

    // a cancel removes the entry before killing the process
    let cancelled = running().lock().unwrap_or_else(|e| e.into_inner()).remove(id).is_none();
    let stdout = t_out.map(|t| t.join().unwrap_or_default()).unwrap_or_default();
    let stderr = t_err.map(|t| t.join().unwrap_or_default()).unwrap_or_default();
    if cancelled {
        return Err("Cancelado".to_string());
    }
    if timed_out {
        return Err(format!("La CLI tardó más de {} s y se detuvo", limit.as_secs()));
    }
    Ok(Captured {
        ok: status.map(|s| s.success()).unwrap_or(false),
        stdout: strip_ansi(&String::from_utf8_lossy(&stdout)),
        stderr: strip_ansi(&String::from_utf8_lossy(&stderr)),
    })
}

/// What went wrong, in a few lines: the error lines when the CLI prints some, otherwise the tail.
fn why(c: &Captured) -> String {
    let both = format!("{}\n{}", c.stderr, c.stdout);
    let mut lines: Vec<&str> = both
        .lines()
        .map(|l| l.trim())
        .filter(|l| l.to_ascii_lowercase().contains("error") && !l.to_ascii_lowercase().contains("reconnecting"))
        .collect();
    if lines.is_empty() {
        lines = both.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        let n = lines.len();
        lines = lines.split_off(n.saturating_sub(6));
    }
    lines.dedup();
    let text = lines.join("\n");
    if text.chars().count() > 700 {
        text.chars().take(700).collect::<String>() + "…"
    } else if text.is_empty() {
        "La CLI terminó con error sin explicarlo".to_string()
    } else {
        text
    }
}

/// Collects the arguments of a call before the command is built.
#[derive(Default)]
struct Args(Vec<String>);

impl Args {
    fn args<const N: usize>(&mut self, list: [&str; N]) {
        self.0.extend(list.iter().map(|a| a.to_string()));
    }

    fn arg(&mut self, a: &str) {
        self.0.push(a.to_string());
    }
}

/// A command for `path` with `args`. npm installs agents as `.cmd` shims, which have to go through cmd.exe the way a
/// console does it; their arguments are therefore limited to plain characters (prompts always travel by stdin).
pub(crate) fn build(path: &std::path::Path, args: &[String]) -> Result<Command, String> {
    let shim = cfg!(target_os = "windows")
        && path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| matches!(e.to_ascii_lowercase().as_str(), "cmd" | "bat"))
            .unwrap_or(false);
    if !shim {
        let mut cmd = Command::new(path);
        cmd.args(args);
        return Ok(cmd);
    }
    #[cfg(target_os = "windows")]
    {
        let plain = |a: &String| !a.is_empty() && a.chars().all(|c| c.is_ascii_alphanumeric() || "._:/#@+=,-".contains(c));
        if let Some(bad) = args.iter().find(|a| !plain(a)) {
            return Err(format!("Argumento no permitido para {}: {bad}", path.display()));
        }
        let mut cmd = Command::new("cmd.exe");
        cmd.raw_arg(format!("/d /s /c \"\"{}\" {}\"", path.display(), args.join(" ")));
        Ok(cmd)
    }
    #[cfg(not(target_os = "windows"))]
    {
        unreachable!("shims only exist on Windows")
    }
}

/// The reasoning effort to pass on, or None for "default". Each CLI and model has its own levels (see ai_cli_efforts),
/// so any plain level name goes through; only odd characters are refused because it ends up on a command line.
fn effort_flag(effort: &str) -> Option<&str> {
    let e = effort.trim();
    let plain = !e.is_empty() && e.len() <= 24 && e.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    (plain && e != "default").then_some(e)
}

fn model_flag(model: &str) -> Option<&str> {
    let m = model.trim();
    (!m.is_empty() && m != "default").then_some(m)
}

/// Keeps the end of the text when it is longer than `max` characters (the newest turns matter most).
fn tail_chars(s: &str, max: usize) -> String {
    let n = s.chars().count();
    if n <= max {
        s.to_string()
    } else {
        s.chars().skip(n - max).collect()
    }
}

/// What Antigravity gets as its prompt argument. Up to `ARG_LIMIT` it is the text itself. A longer prompt (a big
/// conversation for a model with a huge context) goes to a file in the work folder and the argument only asks it to
/// read that file, which its read-only plan mode can do. Returns the argument and the file to delete afterwards.
/// A request id made safe for a file name.
fn file_tag(request_id: &str) -> String {
    request_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect()
}

fn antigravity_prompt(combined: &str, dir: &std::path::Path, request_id: &str) -> (String, Option<PathBuf>) {
    if combined.chars().count() <= ARG_LIMIT {
        return (combined.to_string(), None);
    }
    let tag = file_tag(request_id);
    let file = dir.join(format!("prompt-{tag}.md"));
    if std::fs::write(&file, combined).is_err() {
        // cannot write it: the newest part still fits in the argument
        return (tail_chars(combined, ARG_LIMIT), None);
    }
    let ask = format!(
        "Lee el archivo «{}»: contiene tu rol, las reglas y toda la conversación. Escribe ahora tu siguiente intervención exactamente como ahí se pide. Responde solo con esa intervención (texto o bloque ```json), sin mencionar el archivo y sin usar ninguna otra herramienta.",
        file.display()
    );
    (ask, Some(file))
}

#[tauri::command]
pub async fn ai_cli_chat(
    agent: String,
    model: String,
    effort: String,
    system: String,
    prompt: String,
    request_id: String,
) -> Result<ChatCompletion, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bin = bin_of(&agent).ok_or_else(|| format!("Agente desconocido: {agent}"))?;
        let path = resolve(bin).ok_or_else(|| format!("{bin} no está instalado o no está en el PATH"))?;
        let mut cmd = Args::default();
        let combined = format!("{system}\n\n{prompt}");

        // files a CLI reads its prompt from (Antigravity, Vibe, Pi); removed when the call ends
        let mut temp_files: Vec<PathBuf> = Vec::new();
        let stdin: Option<String> = match agent.as_str() {
            "claude" => {
                // Claude Code as a plain model: no tools, no skills, nothing saved, our own system prompt
                cmd.args(["-p", "--tools", "", "--no-session-persistence", "--disable-slash-commands", "--output-format", "text"]);
                // and none of the user's own setup (MCP servers, hooks, memory): it must act as the role it is given, not as their assistant
                cmd.args(["--strict-mcp-config", "--setting-sources", "project"]);
                cmd.args(["--system-prompt", &system]);
                if let Some(m) = model_flag(&model) {
                    cmd.args(["--model", m]);
                }
                if let Some(e) = effort_flag(&effort) {
                    cmd.args(["--effort", e]);
                }
                Some(prompt)
            }
            "codex" => {
                cmd.args(["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--color", "never"]);
                if let Some(m) = model_flag(&model) {
                    cmd.args(["-m", m]);
                }
                if let Some(e) = effort_flag(&effort) {
                    cmd.arg("-c");
                    cmd.arg(&format!("model_reasoning_effort={e}"));
                }
                cmd.arg("-");
                Some(combined)
            }
            "opencode" => {
                // its read-only "plan" agent, so it does not edit files or run commands by itself
                cmd.args(["run", "--agent", "plan"]);
                if let Some(m) = model_flag(&model) {
                    // the effort is a variant of the model: provider/model#high
                    let base = m.split('#').next().unwrap_or(m);
                    let full = match effort_flag(&effort) {
                        Some(e) => format!("{base}#{e}"),
                        None => base.to_string(),
                    };
                    cmd.args(["-m", &full]);
                }
                Some(combined)
            }
            "mistral" => {
                // Mistral Vibe headless: our own system prompt and the prompt from files, no tools, one turn. It has no
                // effort flag: each model's reasoning lives in Vibe's own config.
                let dir = work_dir();
                let tag = file_tag(&request_id);
                let sys = dir.join(format!("vibe-{tag}-system.md"));
                let ask = dir.join(format!("vibe-{tag}-prompt.md"));
                std::fs::write(&sys, &system).map_err(|e| format!("No se pudo preparar la petición: {e}"))?;
                std::fs::write(&ask, &prompt).map_err(|e| format!("No se pudo preparar la petición: {e}"))?;
                cmd.args(["--prompt-file", &ask.to_string_lossy(), "--system-prompt-file", &sys.to_string_lossy()]);
                cmd.args(["--output", "text", "--max-turns", "1", "--enabled-tools", "none"]);
                if let Some(m) = model_flag(&model) {
                    cmd.args(["--model", m]);
                }
                temp_files.push(sys);
                temp_files.push(ask);
                None
            }
            "pi" => {
                // Pi as a plain model: no tools, extensions, skills, MCP or project files, nothing saved. Its .cmd
                // launcher only takes plain arguments, so the system prompt goes as a file path (it reads the file).
                cmd.args(["-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", "--no-prompt-templates"]);
                let sys = work_dir().join(format!("pi-{}-system.md", file_tag(&request_id)));
                let sys_arg = sys.to_string_lossy().replace('\\', "/");
                let plain = sys_arg.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c));
                let stdin = if plain && std::fs::write(&sys, &system).is_ok() {
                    cmd.args(["--system-prompt", &sys_arg]);
                    temp_files.push(sys);
                    prompt
                } else {
                    combined
                };
                if let Some(m) = model_flag(&model) {
                    cmd.args(["--model", m]);
                }
                if let Some(e) = effort_flag(&effort) {
                    cmd.args(["--thinking", e]);
                }
                Some(stdin)
            }
            _ => {
                // Antigravity takes the prompt as an argument, and plan mode keeps it from acting on its own
                let (arg, file) = antigravity_prompt(&combined, &work_dir(), &request_id);
                if let Some(file) = file {
                    temp_files.push(file);
                }
                cmd.args(["-p", &arg, "--mode", "plan"]);
                if let Some(m) = model_flag(&model) {
                    cmd.args(["--model", m]);
                }
                if let Some(e) = effort_flag(&effort) {
                    cmd.args(["--effort", e]);
                }
                None
            }
        };

        let ran = build(&path, &cmd.0).and_then(|c| run_capture(c, stdin, &request_id, TIMEOUT));
        for file in &temp_files {
            let _ = std::fs::remove_file(file);
        }
        let out = ran?;
        if !out.ok {
            return Err(why(&out));
        }
        let text = out.stdout.trim().to_string();
        if text.is_empty() {
            return Err(format!("La CLI no devolvió respuesta. {}", why(&out)));
        }
        Ok(ChatCompletion { text, input_tokens: None, output_tokens: None })
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

/// Levels Claude Code's `--effort` takes when its help text cannot be read (Antigravity takes the same).
const CLAUDE_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
/// Levels Codex takes when its model catalog cannot be read.
const CODEX_EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];

fn owned(levels: &[&str]) -> Vec<String> {
    levels.iter().map(|s| s.to_string()).collect()
}

/// The reasoning levels an agent CLI accepts for a model ("default" = the CLI's own model), weakest first and without
/// "default". Claude Code: the list in `claude --help`. Codex: the model's own levels in its model catalog (some have
/// "max" or "ultra"). OpenCode: the model's variants. Empty means the CLI takes no effort for that model.
#[tauri::command]
pub async fn ai_cli_efforts(agent: String, model: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let model = model.trim().to_string();
        Ok(match agent.as_str() {
            "claude" => claude_efforts(),
            "codex" => codex_efforts(&model),
            "opencode" => {
                let base = model.split('#').next().unwrap_or("").trim();
                if base.is_empty() || base == "default" {
                    vec![]
                } else {
                    crate::team::context::catalog::efforts("", base).into_iter().filter(|e| e != "default").collect()
                }
            }
            "antigravity" => owned(&CLAUDE_EFFORTS),
            "pi" => pi_efforts(&model),
            // Vibe has no effort flag: the reasoning of each model is set in its own config
            _ => vec![],
        })
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

/// Read once per run from `claude --help`: "--effort <level> … (low, medium, high, xhigh, max)".
fn claude_efforts() -> Vec<String> {
    static CACHE: OnceLock<Vec<String>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let from_help = resolve("claude")
                .and_then(|path| build(&path, &["--help".to_string()]).ok())
                .and_then(|cmd| run_capture(cmd, None, "efforts-claude", Duration::from_secs(20)).ok())
                .map(|out| parse_claude_efforts(&out.stdout))
                .unwrap_or_default();
            if from_help.is_empty() { owned(&CLAUDE_EFFORTS) } else { from_help }
        })
        .clone()
}

fn parse_claude_efforts(help: &str) -> Vec<String> {
    let Some(at) = help.find("--effort") else { return vec![] };
    let rest = &help[at..];
    let Some(open) = rest.find('(') else { return vec![] };
    if open > 400 {
        return vec![];
    }
    let Some(close) = rest[open..].find(')') else { return vec![] };
    rest[open + 1..open + close]
        .split(',')
        .map(|w| w.split_whitespace().collect::<String>())
        .filter(|w| !w.is_empty() && w.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        .collect()
}

/// Pi's `--thinking` levels from its help ("Set thinking level: off, minimal, low, …"); none for a model it lists
/// without thinking.
fn pi_efforts(model: &str) -> Vec<String> {
    static LEVELS: OnceLock<Vec<String>> = OnceLock::new();
    let levels = LEVELS
        .get_or_init(|| {
            resolve("pi")
                .and_then(|path| build(&path, &["--help".to_string()]).ok())
                .and_then(|cmd| run_capture(cmd, None, "efforts-pi", Duration::from_secs(30)).ok())
                .map(|out| parse_pi_thinking(&out.stdout))
                .unwrap_or_default()
        })
        .clone();
    if model.is_empty() || model == "default" {
        return levels;
    }
    match pi_models().iter().find(|m| m.0 == model) {
        Some((_, _, false)) => vec![],
        _ => levels,
    }
}

fn parse_pi_thinking(help: &str) -> Vec<String> {
    let Some(line) = help.lines().find(|l| l.contains("--thinking")) else { return vec![] };
    let Some((_, list)) = line.split_once("level:") else { return vec![] };
    list.split(',').map(|w| w.trim().to_string()).filter(|w| !w.is_empty() && w.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).collect()
}

/// `pi --list-models`: (provider/model, model, thinks), read once per run.
fn pi_models() -> Vec<(String, String, bool)> {
    static CACHE: OnceLock<Vec<(String, String, bool)>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            resolve("pi")
                .and_then(|path| build(&path, &["--list-models".to_string()]).ok())
                .and_then(|cmd| run_capture(cmd, None, "models-pi", Duration::from_secs(60)).ok())
                .map(|out| parse_pi_models(&out.stdout))
                .unwrap_or_default()
        })
        .clone()
}

/// The table `pi --list-models` prints: "provider  model  context  max-out  thinking  images".
fn parse_pi_models(text: &str) -> Vec<(String, String, bool)> {
    let mut lines = text.lines().map(strip_ansi).filter(|l| !l.trim().is_empty());
    let Some(header) = lines.next() else { return vec![] };
    let cols: Vec<&str> = header.split_whitespace().collect();
    let thinking = cols.iter().position(|c| *c == "thinking");
    lines
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let (provider, model) = (f.first()?, f.get(1)?);
            let thinks = thinking.and_then(|i| f.get(i)).map(|v| *v == "yes").unwrap_or(true);
            Some((format!("{provider}/{model}"), model.to_string(), thinks))
        })
        .collect()
}

/// The model names Vibe accepts: it lists them when asked for one it does not know ("Available: a, b"), before any
/// request is made. The names shown come from its model catalog.
fn vibe_models(path: &std::path::Path) -> Vec<ModelInfo> {
    let args: Vec<String> = ["-p", "x", "--output", "text", "--max-turns", "1", "--enabled-tools", "none", "--model", "maquina-list-models"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let Some(out) = build(path, &args).ok().and_then(|cmd| run_capture(cmd, None, "models-mistral", Duration::from_secs(60)).ok()) else {
        return vec![];
    };
    let labels = vibe_labels();
    parse_vibe_available(&format!("{}\n{}", out.stderr, out.stdout))
        .into_iter()
        .map(|id| {
            let name = labels.iter().find(|(names, _)| names.contains(&id)).map(|(_, l)| l.clone()).unwrap_or_else(|| id.clone());
            row(&id, &name)
        })
        .collect()
}

fn parse_vibe_available(text: &str) -> Vec<String> {
    let Some(at) = text.find("Available:") else { return vec![] };
    let line = text[at + "Available:".len()..].lines().next().unwrap_or("");
    line.split(',').map(|w| w.trim().trim_end_matches('.').to_string()).filter(|w| !w.is_empty()).collect()
}

/// (id and aliases, label) of each model in Vibe's cached catalog.
fn vibe_labels() -> Vec<(Vec<String>, String)> {
    let home = std::env::var_os("VIBE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(|h| PathBuf::from(h).join(".vibe")));
    let Some(json) = home
        .and_then(|h| std::fs::read_to_string(h.join("model_catalog_cache.json")).ok())
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
    else {
        return vec![];
    };
    let mut out = Vec::new();
    for entry in json.as_object().into_iter().flat_map(|o| o.values()) {
        let payload = match &entry["payload"] {
            serde_json::Value::String(s) => serde_json::from_str(s).unwrap_or(serde_json::Value::Null),
            v => v.clone(),
        };
        for m in payload["models"].as_array().into_iter().flatten() {
            let mut names: Vec<String> = m["aliases"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_string)).collect();
            if let Some(id) = m["id"].as_str() {
                names.push(id.to_string());
            }
            if let Some(label) = m["label"].as_str() {
                out.push((names, label.to_string()));
            }
        }
    }
    out
}

fn codex_home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(|h| PathBuf::from(h).join(".codex")))
}

/// The model's `supported_reasoning_levels` from Codex's model catalog (the cache it keeps, else `codex debug models`).
/// For "default", the model set in its config.toml; without one, the levels every listed model accepts.
fn codex_efforts(model: &str) -> Vec<String> {
    let home = codex_home();
    let catalog = home
        .as_ref()
        .and_then(|h| std::fs::read_to_string(h.join("models_cache.json")).ok())
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .filter(|j| j["models"].as_array().is_some_and(|a| !a.is_empty()))
        .or_else(|| {
            let path = resolve("codex")?;
            let cmd = build(&path, &["debug".to_string(), "models".to_string()]).ok()?;
            let out = run_capture(cmd, None, "efforts-codex", Duration::from_secs(60)).ok()?;
            serde_json::from_str(out.stdout.trim()).ok()
        });
    let Some(catalog) = catalog else { return owned(&CODEX_EFFORTS) };
    let configured = home.and_then(|h| std::fs::read_to_string(h.join("config.toml")).ok()).and_then(|t| codex_config_model(&t));
    let wanted = if model.is_empty() || model == "default" { configured } else { Some(model.to_string()) };
    let levels = codex_model_levels(&catalog, wanted.as_deref());
    if levels.is_empty() { owned(&CODEX_EFFORTS) } else { levels }
}

/// `model = "…"` before the first [table] of config.toml.
fn codex_config_model(toml: &str) -> Option<String> {
    for line in toml.lines().map(str::trim) {
        if line.starts_with('[') {
            break;
        }
        if let Some((key, value)) = line.split_once('=') {
            if key.trim() == "model" {
                let v = value.trim().trim_matches('"').trim_matches('\'').trim();
                return (!v.is_empty()).then(|| v.to_string());
            }
        }
    }
    None
}

fn codex_model_levels(catalog: &serde_json::Value, model: Option<&str>) -> Vec<String> {
    let levels_of = |m: &serde_json::Value| -> Vec<String> {
        m["supported_reasoning_levels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|l| l["effort"].as_str().or_else(|| l.as_str()).map(str::to_string))
            .collect()
    };
    let models: Vec<&serde_json::Value> = catalog["models"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    if let Some(id) = model {
        if let Some(m) = models.iter().find(|m| m["slug"].as_str() == Some(id)) {
            return levels_of(m);
        }
    }
    // unknown model: only what every listed model accepts
    let lists: Vec<Vec<String>> =
        models.iter().filter(|m| m["visibility"].as_str() != Some("hide")).map(|m| levels_of(m)).filter(|l| !l.is_empty()).collect();
    let Some((first, rest)) = lists.split_first() else { return vec![] };
    first.iter().filter(|e| rest.iter().all(|r| r.contains(e))).cloned().collect()
}

fn default_row() -> ModelInfo {
    ModelInfo { id: "default".to_string(), name: "Predeterminado de la CLI".to_string(), api: "cli".to_string() }
}

fn row(id: &str, name: &str) -> ModelInfo {
    ModelInfo { id: id.to_string(), name: name.to_string(), api: "cli".to_string() }
}

/// Used when the catalog cannot be reached.
fn claude_models_fallback() -> Vec<ModelInfo> {
    [
        ("claude-fable-5-1", "Claude Fable 5.1"),
        ("claude-fable-5", "Claude Fable 5"),
        ("claude-opus-5-5", "Claude Opus 5.5"),
        ("claude-opus-5", "Claude Opus 5"),
        ("claude-opus-4-8", "Claude Opus 4.8"),
        ("claude-sonnet-5-5", "Claude Sonnet 5.5"),
        ("claude-sonnet-5", "Claude Sonnet 5"),
        ("claude-sonnet-4-6", "Claude Sonnet 4.6"),
        ("claude-haiku-5-5", "Claude Haiku 5.5"),
        ("claude-haiku-4-5", "Claude Haiku 4.5"),
    ]
    .iter()
    .map(|(id, name)| row(id, name))
    .collect()
}

/// Every `claude-*` model in OpenCode's public catalog, newest first. Empty when offline.
fn claude_models_online() -> Vec<ModelInfo> {
    let fetch = || -> Option<Vec<ModelInfo>> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        let json: serde_json::Value = client.get("https://opencode.ai/inference/v1/models").send().ok()?.json().ok()?;
        let mut found: Vec<ModelInfo> = json["data"]
            .as_array()?
            .iter()
            .filter_map(|m| {
                let id = m["id"].as_str().filter(|id| id.starts_with("claude-"))?;
                Some(row(id, m["name"].as_str().unwrap_or(id)))
            })
            .collect();
        found.sort_by(|a, b| b.name.cmp(&a.name));
        Some(found)
    };
    fetch().unwrap_or_default()
}

/// Models each CLI offers (Claude Code has no list command, so its three families are fixed).
#[tauri::command]
pub async fn ai_cli_models(agent: String) -> Result<Vec<ModelInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bin = bin_of(&agent).ok_or_else(|| format!("Agente desconocido: {agent}"))?;
        let mut models = vec![default_row()];
        if agent == "claude" {
            // Claude Code has no list command: the full names come from OpenCode's public catalog (no key needed)
            let online = claude_models_online();
            models.extend(if online.is_empty() { claude_models_fallback() } else { online });
            return Ok(models);
        }
        let path = resolve(bin).ok_or_else(|| format!("{bin} no está instalado o no está en el PATH"))?;
        if agent == "mistral" {
            models.extend(vibe_models(&path));
            return Ok(models);
        }
        if agent == "pi" {
            models.extend(pi_models().into_iter().map(|(id, name, _)| row(&id, &name)));
            return Ok(models);
        }
        let mut cmd = Args::default();
        match agent.as_str() {
            "codex" => cmd.args(["debug", "models"]),
            "opencode" => {
                if opencode_standalone(&path) {
                    cmd.arg("--standalone");
                }
                cmd.arg("models")
            }
            _ => cmd.arg("models"),
        };
        let out = run_capture(build(&path, &cmd.0)?, None, &format!("models-{agent}"), Duration::from_secs(60))?;
        if !out.ok {
            return Err(why(&out));
        }
        match agent.as_str() {
            "codex" => {
                let json: serde_json::Value = serde_json::from_str(out.stdout.trim()).map_err(|e| format!("Lista de modelos ilegible: {e}"))?;
                for m in json["models"].as_array().into_iter().flatten() {
                    if m["visibility"].as_str() == Some("hide") {
                        continue;
                    }
                    if let Some(slug) = m["slug"].as_str() {
                        models.push(row(slug, m["display_name"].as_str().unwrap_or(slug)));
                    }
                }
            }
            "opencode" => {
                for line in out.stdout.lines().map(str::trim).filter(|l| !l.is_empty()) {
                    models.push(row(line, line));
                }
            }
            _ => {
                for line in out.stdout.lines().map(str::trim).filter(|l| !l.is_empty()) {
                    // "id<TAB>Nombre"; the first line is a "Fetching…" notice
                    if let Some((id, name)) = line.split_once('\t') {
                        models.push(row(id.trim(), name.trim()));
                    }
                }
            }
        }
        Ok(models)
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_that_never_ends_is_closed_at_its_limit() {
        let shell = |script: &str| {
            let mut cmd = Command::new(if cfg!(windows) { "cmd" } else { "sh" });
            cmd.args([if cfg!(windows) { "/C" } else { "-c" }, script]).stdin(Stdio::null());
            hide(&mut cmd);
            cmd
        };
        let quick = output_within(&mut shell("echo hola"), std::time::Duration::from_secs(20)).unwrap();
        assert!(quick.status.success());
        assert_eq!(String::from_utf8_lossy(&quick.stdout).trim(), "hola");
        let started = std::time::Instant::now();
        // by its full path: other tests change PATH while this one runs
        let slow = if cfg!(windows) { "%SystemRoot%\\System32\\ping.exe -n 30 127.0.0.1" } else { "sleep 30" };
        let error = output_within(&mut shell(slow), std::time::Duration::from_millis(400)).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        assert!(started.elapsed() < std::time::Duration::from_secs(15), "it took {:?}", started.elapsed());
    }

    #[test]
    fn claude_effort_levels_come_from_its_help() {
        let help = "  --disable-slash-commands   Disable\n  --effort <level>                      Effort level for the current session\n                                        (low, medium, high, xhigh, max)\n  --environment <id>  (cloud)";
        assert_eq!(parse_claude_efforts(help), vec!["low", "medium", "high", "xhigh", "max"]);
        assert!(parse_claude_efforts("no such flag").is_empty());
    }

    #[test]
    fn codex_effort_levels_follow_the_model() {
        let catalog = serde_json::json!({ "models": [
            { "slug": "a", "visibility": "list", "supported_reasoning_levels": [{ "effort": "low" }, { "effort": "high" }, { "effort": "ultra" }] },
            { "slug": "b", "visibility": "list", "supported_reasoning_levels": [{ "effort": "low" }, { "effort": "high" }] },
            { "slug": "c", "visibility": "hide", "supported_reasoning_levels": [{ "effort": "minimal" }] }
        ]});
        assert_eq!(codex_model_levels(&catalog, Some("a")), vec!["low", "high", "ultra"]);
        assert_eq!(codex_model_levels(&catalog, None), vec!["low", "high"]);
        assert_eq!(codex_model_levels(&catalog, Some("zzz")), vec!["low", "high"]);
        assert_eq!(codex_config_model("model = \"gpt-x\"\n[profiles.a]\nmodel = \"other\""), Some("gpt-x".into()));
        assert_eq!(codex_config_model("[a]\nmodel = \"x\""), None);
    }

    #[test]
    fn pi_and_vibe_lists_are_read() {
        let help = "  --thinking <level>             Set thinking level: off, minimal, low, medium, high, xhigh, max\n";
        assert_eq!(parse_pi_thinking(help), vec!["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
        let table = "provider   model        context  max-out  thinking  images\nanthropic  claude-x     1M       128K     yes       yes\nmistral    small        128K     32K      no        no\n";
        assert_eq!(
            parse_pi_models(table),
            vec![("anthropic/claude-x".to_string(), "claude-x".to_string(), true), ("mistral/small".to_string(), "small".to_string(), false)]
        );
        assert_eq!(
            parse_vibe_available("Error: Unknown model: zz. Available: glm-5-3, mistral-large-4-0-3, mistral-medium-3.5\n"),
            vec!["glm-5-3", "mistral-large-4-0-3", "mistral-medium-3.5"]
        );
        assert!(parse_vibe_available("nada").is_empty());
    }

    #[test]
    fn effort_flag_takes_any_plain_level() {
        assert_eq!(effort_flag("ultra"), Some("ultra"));
        assert_eq!(effort_flag(" max "), Some("max"));
        assert_eq!(effort_flag("default"), None);
        assert_eq!(effort_flag("high; rm"), None);
    }

    #[test]
    fn ansi_is_removed() {
        assert_eq!(strip_ansi("\u{1b}[91m\u{1b}[1mError: \u{1b}[0mboom"), "Error: boom");
    }

    #[test]
    fn a_short_antigravity_prompt_goes_in_the_argument() {
        let (arg, file) = antigravity_prompt("hola", &std::env::temp_dir(), "r1");
        assert_eq!(arg, "hola");
        assert!(file.is_none());
    }

    #[test]
    fn a_long_antigravity_prompt_goes_to_a_file() {
        let long = "x".repeat(ARG_LIMIT + 500);
        let dir = std::env::temp_dir();
        let (arg, file) = antigravity_prompt(&long, &dir, "test/../req-1");
        let file = file.expect("a prompt file");
        assert!(arg.chars().count() < 700 && arg.contains("prompt-testreq-1.md"));
        assert_eq!(std::fs::read_to_string(&file).unwrap().chars().count(), ARG_LIMIT + 500);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn keeps_the_newest_text() {
        assert_eq!(tail_chars("abcdef", 3), "def");
        assert_eq!(tail_chars("abc", 10), "abc");
    }

    #[test]
    fn build_folders_leave_the_path() {
        // the entries look like the platform's own paths: on Unix a drive letter's colon would
        // collide with the ':' separator
        let (sep, tools, out) = if cfg!(target_os = "windows") {
            (';', "C:\\tools", "D:\\app\\target\\debug\\build\\x\\out")
        } else {
            (':', "/opt/tools", "/home/x/app/target/debug/build/x/out")
        };
        let messy = [tools, out, tools].join(&sep.to_string());
        assert_eq!(clean_path_of(&messy), tools);
    }

    #[test]
    fn default_model_adds_no_flag() {
        assert_eq!(model_flag(""), None);
        assert_eq!(model_flag("default"), None);
        assert_eq!(model_flag("opus"), Some("opus"));
    }

    /// Needs the CLIs installed and signed in, so it only runs on demand.
    #[test]
    #[ignore]
    fn claude_answers_as_a_plain_model() {
        let r = tauri::async_runtime::block_on(ai_cli_chat(
            "claude".into(),
            "haiku".into(),
            "low".into(),
            "Responde siempre con una sola palabra.".into(),
            "Di: ok".into(),
            "t1".into(),
        ))
        .unwrap();
        println!("claude -> {:?}", r.text);
        assert!(!r.text.is_empty());
    }

    #[test]
    #[ignore]
    fn lists_cli_models() {
        for a in ["claude", "codex", "opencode", "antigravity"] {
            let m = tauri::async_runtime::block_on(ai_cli_models(a.into())).unwrap();
            println!("{a}: {} models, e.g. {:?}", m.len(), m.get(1).map(|x| &x.id));
            assert!(m.len() > 1);
        }
    }

    #[test]
    #[ignore]
    fn every_cli_answers_or_explains() {
        for a in ["codex", "opencode", "antigravity", "mistral", "pi"] {
            let r = tauri::async_runtime::block_on(ai_cli_chat(
                a.into(),
                "default".into(),
                "default".into(),
                "Responde siempre con una sola palabra.".into(),
                "Di: ok".into(),
                format!("t-{a}"),
            ));
            println!("{a} => {:?}", r.map(|c| c.text));
        }
    }

    #[test]
    #[ignore = "runs Mistral Vibe and Pi for real"]
    fn vibe_and_pi_answer_as_plain_models() {
        use tauri::async_runtime::block_on;
        for a in ["mistral", "pi"] {
            let models = block_on(ai_cli_models(a.into())).unwrap_or_default();
            println!("{a} models: {:?}", models.iter().map(|m| m.id.as_str()).take(8).collect::<Vec<_>>());
            println!("{a} efforts: {:?}", block_on(ai_cli_efforts(a.into(), "default".into())));
            let effort = if a == "pi" { "low" } else { "default" };
            let r = block_on(ai_cli_chat(a.into(), "default".into(), effort.into(), "Responde siempre en MAYÚSCULAS y con una sola palabra.".into(), "Di: ok".into(), format!("t-{a}")));
            println!("{a} => {:?}", r.as_ref().map(|c| c.text.as_str()));
            assert!(r.is_ok());
        }
    }
}
