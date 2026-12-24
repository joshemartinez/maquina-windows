//! Backend of the terminal's agent tools: running a project's check after an agent's turn, the servers each terminal
//! started, the user's ssh config and public keys, and the secret values of a space's environment variables.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

use crate::cli_chat::hide;
use crate::pty::PtyManager;

// ------------------------------------------------------------------------------------------------ checks

#[derive(Serialize, Debug)]
pub struct CheckRun {
    /// Exit code (None when it was stopped by the time limit)
    pub code: Option<i32>,
    /// The end of what it printed (stdout and stderr, as they came)
    pub output: String,
    pub duration_ms: u64,
    pub timed_out: bool,
}

const MAX_CHECK_OUTPUT: usize = 96 * 1024;

/// The last `max` bytes of `text`, cut at a character boundary.
fn tail(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…\n{}", &text[start..])
}

/// PowerShell wrapper that exits with the real exit code of the last program, and 1 when a cmdlet failed.
fn powershell_script(command: &str) -> String {
    format!(
        "$ProgressPreference='SilentlyContinue'; $global:LASTEXITCODE = 0; {command}\n$ok = $?; if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}; if (-not $ok) {{ exit 1 }}; exit 0"
    )
}

fn check_command(command: &str) -> Command {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &powershell_script(command)]);
        cmd
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", command]);
        cmd
    }
}

fn kill_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let mut k = Command::new("taskkill");
        k.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        hide(&mut k);
        let _ = k.status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
    }
}

/// Runs `command` in `cwd` without a window, the way CI would (`CI=1`, no colours), and returns how it ended.
pub fn run_check(cwd: &str, command: &str, timeout: Duration) -> Result<CheckRun, String> {
    if command.trim().is_empty() {
        return Err("Falta el comando de comprobación".into());
    }
    if !Path::new(cwd).is_dir() {
        return Err(format!("La carpeta «{cwd}» no existe"));
    }
    let mut cmd = check_command(command);
    cmd.current_dir(cwd)
        .env("CI", "1")
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0")
        .env("npm_config_color", "false")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide(&mut cmd);
    let started = Instant::now();
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo ejecutar la comprobación: {e}"))?;
    let buffer = Arc::new(Mutex::new(Vec::<u8>::new()));
    let mut readers = Vec::new();
    let pipes: Vec<Box<dyn Read + Send>> = vec![
        Box::new(child.stdout.take().ok_or("sin salida estándar")?),
        Box::new(child.stderr.take().ok_or("sin salida de errores")?),
    ];
    for mut pipe in pipes {
        let sink = buffer.clone();
        readers.push(std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let mut all = sink.lock().unwrap_or_else(|e| e.into_inner());
                all.extend_from_slice(&chunk[..n]);
                // keep memory bounded on chatty test runners: only the end matters
                if all.len() > MAX_CHECK_OUTPUT * 4 {
                    let cut = all.len() - MAX_CHECK_OUTPUT * 2;
                    all.drain(..cut);
                }
            }
        }));
    }
    let mut timed_out = false;
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) if started.elapsed() > timeout => {
                timed_out = true;
                kill_tree(child.id());
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(80)),
            Err(e) => return Err(format!("La comprobación falló: {e}")),
        }
    };
    for reader in readers {
        let _ = reader.join();
    }
    let bytes = buffer.lock().unwrap_or_else(|e| e.into_inner()).clone();
    Ok(CheckRun {
        code,
        output: tail(&String::from_utf8_lossy(&bytes), MAX_CHECK_OUTPUT),
        duration_ms: started.elapsed().as_millis() as u64,
        timed_out,
    })
}

#[tauri::command]
pub async fn pilot_run_check(cwd: String, command: String, timeout_secs: Option<u64>) -> Result<CheckRun, String> {
    let timeout = Duration::from_secs(timeout_secs.unwrap_or(600).clamp(5, 3600));
    tauri::async_runtime::spawn_blocking(move || run_check(&cwd, &command, timeout))
        .await
        .map_err(|e| format!("Error interno: {e}"))?
}

// ------------------------------------------------------------------------------------------- terminal ports

#[derive(Serialize, Debug, Clone)]
pub struct PanePort {
    pub pane_id: String,
    pub port: u16,
    pub pid: u32,
    pub name: String,
    pub address: String,
    /// HTTP status and page title, when the port answers HTTP
    pub status: u16,
    pub title: String,
}

#[derive(Serialize, Debug)]
pub struct TerminalPorts {
    /// false when the terminal host is from an older Maquina and cannot say which process is which terminal
    pub supported: bool,
    pub ports: Vec<PanePort>,
}

/// The terminal whose shell is `pid` or an ancestor of it. `parents` maps a process to its parent.
pub fn owner_pane(pid: u32, shells: &HashMap<u32, String>, parents: &HashMap<u32, u32>) -> Option<String> {
    let mut seen = HashSet::new();
    let mut current = pid;
    for _ in 0..64 {
        if let Some(pane) = shells.get(&current) {
            return Some(pane.clone());
        }
        if !seen.insert(current) {
            return None;
        }
        current = *parents.get(&current)?;
        if current == 0 {
            return None;
        }
    }
    None
}

fn shell_pids(app: &AppHandle) -> (bool, HashMap<u32, String>) {
    let state = app.state::<PtyManager>();
    let mut supported = true;
    let mut shells = HashMap::new();
    for (id, pid) in crate::pty::local_pids(&state) {
        shells.insert(pid, id);
    }
    let mut clients = Vec::new();
    if let Some(c) = crate::ptyd::remote_for_io(&state) {
        clients.push(c);
    }
    if let Some(c) = crate::ptyd::current_admin(&state) {
        clients.push(c);
    }
    for client in clients {
        match client.pids() {
            Ok(list) => {
                for (id, pid) in list {
                    shells.insert(pid, id);
                }
            }
            Err(_) => supported = false,
        }
    }
    (supported, shells)
}

/// What a listener answered: kept while that process holds that port, so it is asked once and not every round.
/// Asking every few seconds broke terminal programs with an HTTPS-only port, which print one error line per plain
/// request on top of their own screen.
#[derive(Clone)]
struct Probe {
    status: u16,
    title: String,
    tries: u8,
}

/// A port that has not answered yet is asked again a few rounds, for servers still starting.
const PROBE_TRIES: u8 = 3;

static PROBES: Mutex<Option<HashMap<(u32, u16), Probe>>> = Mutex::new(None);

/// The HTTP answer of a port, asking it only when it has no settled answer yet.
fn cached_probe(pid: u32, port: u16, address: &str) -> (u16, String) {
    let key = (pid, port);
    if let Some(p) = PROBES.lock().ok().and_then(|m| m.as_ref().and_then(|m| m.get(&key).cloned())) {
        if p.status > 0 || p.tries >= PROBE_TRIES {
            return (p.status, p.title);
        }
    }
    let (status, title) = crate::web_servers::probe_http(port, address).map(|(status, title, _)| (status, title)).unwrap_or((0, String::new()));
    if let Ok(mut map) = PROBES.lock() {
        let entry = map.get_or_insert_with(HashMap::new).entry(key).or_insert(Probe { status: 0, title: String::new(), tries: 0 });
        entry.tries = if status > 0 { PROBE_TRIES } else { entry.tries.saturating_add(1) };
        entry.status = status;
        entry.title = title.clone();
    }
    (status, title)
}

/// Forgets the answers of listeners that closed, so a new server on the same port is asked afresh.
fn forget_closed_probes(open: &HashSet<(u32, u16)>) {
    if let Ok(mut map) = PROBES.lock() {
        if let Some(m) = map.as_mut() {
            m.retain(|k, _| open.contains(k));
        }
    }
}

/// Every listening port opened by a program a terminal started (directly or not), with the terminal's id.
#[tauri::command]
pub async fn terminal_ports(app: AppHandle) -> Result<TerminalPorts, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (supported, shells) = shell_pids(&app);
        if shells.is_empty() {
            return Ok(TerminalPorts { supported, ports: vec![] });
        }
        let parents = crate::pack_ops::process_parents();
        let own = std::process::id();
        let listening = crate::pack_ops::listening_ports()?;
        forget_closed_probes(&listening.iter().map(|p| (p.pid, p.port)).collect());
        let found: Vec<(String, crate::pack_ops::PortInfo)> = listening
            .into_iter()
            // AI agents' own internal servers are not something the user started (and some are HTTPS-only)
            .filter(|p| p.pid != own && p.pid > 4 && !crate::web_servers::never_a_page(&p.name))
            .filter_map(|p| owner_pane(p.pid, &shells, &parents).map(|pane| (pane, p)))
            .collect();
        let mut ports: Vec<PanePort> = std::thread::scope(|scope| {
            let handles: Vec<_> = found
                .iter()
                .map(|(pane, p)| {
                    scope.spawn(move || {
                        let (status, title) = cached_probe(p.pid, p.port, &p.address);
                        PanePort { pane_id: pane.clone(), port: p.port, pid: p.pid, name: p.name.clone(), address: p.address.clone(), status, title }
                    })
                })
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        ports.sort_by(|a, b| a.pane_id.cmp(&b.pane_id).then(a.port.cmp(&b.port)));
        ports.dedup_by(|a, b| a.pane_id == b.pane_id && a.port == b.port);
        Ok(TerminalPorts { supported, ports })
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

// ------------------------------------------------------------------------------------------------ ssh

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

/// The user's `~/.ssh/config`, to offer its hosts (read only).
#[tauri::command]
pub async fn ssh_config_read() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = home()?.join(".ssh").join("config");
        let bytes = std::fs::read(path).ok()?;
        if bytes.len() > 512 * 1024 {
            return None;
        }
        Some(String::from_utf8_lossy(&bytes).to_string())
    })
    .await
    .ok()
    .flatten()
}

#[derive(Serialize, Debug)]
pub struct PublicKey {
    pub path: String,
    pub text: String,
}

/// Public keys in `~/.ssh` (`*.pub`), newest first: the one to install on a server.
#[tauri::command]
pub async fn ssh_public_keys() -> Vec<PublicKey> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(dir) = home().map(|h| h.join(".ssh")) else { return vec![] };
        let Ok(entries) = std::fs::read_dir(&dir) else { return vec![] };
        let mut keys: Vec<(std::time::SystemTime, PublicKey)> = entries
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "pub"))
            .filter_map(|e| {
                let text = std::fs::read_to_string(e.path()).ok()?;
                if !["ssh-", "ecdsa-", "sk-"].iter().any(|kind| text.starts_with(kind)) {
                    return None;
                }
                let modified = e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
                Some((modified, PublicKey { path: e.path().to_string_lossy().to_string(), text: text.trim().to_string() }))
            })
            .collect();
        keys.sort_by(|a, b| b.0.cmp(&a.0));
        keys.into_iter().map(|(_, k)| k).collect()
    })
    .await
    .unwrap_or_default()
}

// ------------------------------------------------------------------------------------- environment secrets

const ENV_SERVICE: &str = "dev.maquina.workspace.env";

fn env_entry(workspace: &str, name: &str) -> Result<keyring::Entry, String> {
    let ok_space = !workspace.is_empty()
        && workspace.len() <= 64
        && workspace.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !ok_space || !crate::pty::valid_env_name(name) {
        return Err("Nombre de variable no válido".to_string());
    }
    keyring::Entry::new(ENV_SERVICE, &format!("{workspace}:{name}")).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn env_secret_set(workspace: String, name: String, value: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || env_entry(&workspace, &name)?.set_password(&value).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// The values of several secrets of a space; missing ones are left out.
#[tauri::command]
pub async fn env_secret_get_many(workspace: String, names: Vec<String>) -> Result<HashMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = HashMap::new();
        for name in names {
            match env_entry(&workspace, &name)?.get_password() {
                Ok(value) => {
                    out.insert(name, value);
                }
                Err(keyring::Error::NoEntry) => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn env_secret_delete(workspace: String, name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || match env_entry(&workspace, &name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_port_belongs_to_the_terminal_up_its_process_chain() {
        let shells = HashMap::from([(100u32, "pane-a".to_string()), (200, "pane-b".to_string())]);
        // 100 (shell) → 110 (npm) → 120 (node); 200 (shell) → 210; 900 has no terminal
        let parents = HashMap::from([(110u32, 100u32), (120, 110), (210, 200), (900, 1), (1, 0)]);
        assert_eq!(owner_pane(120, &shells, &parents).as_deref(), Some("pane-a"));
        assert_eq!(owner_pane(210, &shells, &parents).as_deref(), Some("pane-b"));
        assert_eq!(owner_pane(100, &shells, &parents).as_deref(), Some("pane-a"));
        assert_eq!(owner_pane(900, &shells, &parents), None);
        // a loop in stale data does not hang
        let looped = HashMap::from([(5u32, 6u32), (6, 5)]);
        assert_eq!(owner_pane(5, &shells, &looped), None);
    }

    #[test]
    fn the_end_of_a_long_output_is_kept() {
        let text = "a".repeat(10) + "ñ" + &"b".repeat(10);
        let cut = tail(&text, 11);
        assert!(cut.ends_with("bbbbbbbbbb"));
        assert!(cut.starts_with('…'));
        assert_eq!(tail("corto", 100), "corto");
    }

    #[test]
    fn a_check_reports_its_exit_code_and_output() {
        let dir = std::env::temp_dir();
        let ok = run_check(dir.to_str().unwrap(), "echo listo", Duration::from_secs(60)).unwrap();
        assert_eq!(ok.code, Some(0));
        assert!(ok.output.contains("listo"));
        #[cfg(target_os = "windows")]
        let failing = "cmd /c \"echo roto 1>&2 & exit 3\"";
        #[cfg(not(target_os = "windows"))]
        let failing = "echo roto 1>&2; exit 3";
        let bad = run_check(dir.to_str().unwrap(), failing, Duration::from_secs(60)).unwrap();
        assert_eq!(bad.code, Some(3));
        assert!(bad.output.contains("roto"));
        assert!(!bad.timed_out);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn a_failing_cmdlet_counts_as_a_failure() {
        let dir = std::env::temp_dir();
        let bad = run_check(dir.to_str().unwrap(), "Get-Item C:\\no-existe-maquina-xyz -ErrorAction Stop", Duration::from_secs(60)).unwrap();
        assert_eq!(bad.code, Some(1));
    }

    #[test]
    fn a_check_that_runs_too_long_is_stopped() {
        let dir = std::env::temp_dir();
        #[cfg(target_os = "windows")]
        let slow = "Start-Sleep -Seconds 30";
        #[cfg(not(target_os = "windows"))]
        let slow = "sleep 30";
        let run = run_check(dir.to_str().unwrap(), slow, Duration::from_secs(2)).unwrap();
        assert!(run.timed_out);
        assert_eq!(run.code, None);
        assert!(run.duration_ms < 15_000);
    }

    #[test]
    fn env_secret_names_are_restricted() {
        assert!(env_entry("ws-1", "API_KEY").is_ok());
        assert!(env_entry("ws-1", "PATH").is_err());
        assert!(env_entry("ws 1", "API_KEY").is_err());
        assert!(env_entry("ws-1", "1BAD").is_err());
        assert!(env_entry("ws-1", "MAL-NOMBRE").is_err());
    }
}
