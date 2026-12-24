//! The elevated helper: Maquina runs without administrator rights, so the steps that need them (purging standby
//! pages, combining pages, the file cache, trimming other users' processes) run in a second copy of the executable
//! started once through UAC (`maquina --memory-agent <dir> <pid>`).
//!
//! It listens on 127.0.0.1 only, answers one JSON line per connection, accepts nothing without the token it wrote
//! into `<dir>/agent-<pid>.json`, can only run the fixed cleaning steps, and exits when the Maquina that started it
//! exits (or when asked).

use super::logic::Step;
use super::platform;
use super::types::{AgentInfo, AgentReply, AgentRequest, Execution};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub fn info_path(dir: &Path, parent: u32) -> PathBuf {
    dir.join(format!("agent-{parent}.json"))
}

// --------------------------------------------------------------------------------------------------- the helper

fn reply_line(stream: &mut TcpStream, reply: &AgentReply) {
    if let Ok(mut text) = serde_json::to_string(reply) {
        text.push('\n');
        let _ = stream.write_all(text.as_bytes());
    }
}

fn steps_of(names: &[String]) -> Result<Vec<Step>, String> {
    names.iter().map(|n| Step::parse(n).ok_or_else(|| format!("paso desconocido: {n}"))).collect()
}

/// Same length and content, without stopping at the first difference.
fn same_token(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn serve(mut stream: TcpStream, token: &str, privileges: &[String], info: &Path) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut line = String::new();
    {
        let mut reader = BufReader::new((&stream).take(64 * 1024));
        if reader.read_line(&mut line).is_err() {
            return;
        }
    }
    let request: AgentRequest = match serde_json::from_str(line.trim()) {
        Ok(r) => r,
        Err(_) => return reply_line(&mut stream, &AgentReply { ok: false, error: Some("bad_request".into()), ..Default::default() }),
    };
    if !same_token(&request.token, token) {
        return reply_line(&mut stream, &AgentReply { ok: false, error: Some("bad_token".into()), ..Default::default() });
    }
    let base = AgentReply { ok: true, privileges: privileges.to_vec(), ..Default::default() };
    match request.op.as_str() {
        "ping" => reply_line(&mut stream, &base),
        "run" => match steps_of(&request.steps) {
            Ok(steps) => {
                let execution = platform::execute(&steps, &request.pids, true);
                reply_line(&mut stream, &AgentReply { execution: Some(execution), ..base });
            }
            Err(e) => reply_line(&mut stream, &AgentReply { ok: false, error: Some(e), ..Default::default() }),
        },
        // only the other RAM cleaners, found by the helper itself: the window cannot name a process to end
        "close_cleaners" => reply_line(&mut stream, &AgentReply { closed: close_cleaners().0, ..base }),
        // one existing startup entry on or off (startup::set checks it exists): never an arbitrary registry write
        "startup_set" => match (request.args.first(), request.args.get(1)) {
            (Some(id), Some(on)) => match super::startup::set(id, on == "1") {
                Ok(()) => reply_line(&mut stream, &base),
                Err(e) => reply_line(&mut stream, &AgentReply { ok: false, error: Some(e), ..Default::default() }),
            },
            _ => reply_line(&mut stream, &AgentReply { ok: false, error: Some("bad_request".into()), ..Default::default() }),
        },
        "enable_compression" => match enable_compression() {
            Ok(()) => reply_line(&mut stream, &base),
            Err(e) => reply_line(&mut stream, &AgentReply { ok: false, error: Some(e), ..Default::default() }),
        },
        "quit" => {
            reply_line(&mut stream, &base);
            let _ = std::fs::remove_file(info);
            std::process::exit(0);
        }
        _ => reply_line(&mut stream, &AgentReply { ok: false, error: Some("bad_op".into()), ..Default::default() }),
    }
}

/// Ends every process that is another RAM cleaner. Returns the cleaners closed and the ones it could not close.
pub fn close_cleaners() -> (Vec<String>, Vec<String>) {
    let mut sys = sysinfo::System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let (mut closed, mut denied): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
    for (pid, process) in sys.processes() {
        let Some(label) = super::logic::other_cleaner(&process.name().to_string_lossy()) else { continue };
        let list = if platform::terminate(pid.as_u32()).is_ok() { &mut closed } else { &mut denied };
        if !list.iter().any(|l| l == label) {
            list.push(label.to_string());
        }
    }
    closed.sort();
    denied.retain(|d| !closed.contains(d));
    denied.sort();
    (closed, denied)
}

/// Turns Windows' memory compression on (`Enable-MMAgent -MemoryCompression`, administrator only). It takes effect
/// after a restart.
pub fn enable_compression() -> Result<(), String> {
    let mut command = std::process::Command::new("powershell");
    command.args(["-NoProfile", "-NonInteractive", "-Command", "Enable-MMAgent -MemoryCompression"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = command.output().map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        let text = String::from_utf8_lossy(&output.stderr).to_lowercase();
        Err(if text.contains("denied") || text.contains("denegado") { "needs_admin".into() } else { "compression_failed".into() })
    }
}

#[cfg(windows)]
fn wait_for_exit(pid: u32) {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE};
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) else { return };
        WaitForSingleObject(handle, INFINITE);
        let _ = CloseHandle(handle);
    }
}

#[cfg(not(windows))]
fn wait_for_exit(pid: u32) {
    while Path::new(&format!("/proc/{pid}")).exists() {
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Entry point of `maquina --memory-agent <dir> <parent pid>`.
pub fn run_agent(dir: PathBuf, parent: u32) -> i32 {
    let privileges = platform::enable_privileges();
    let Ok(listener) = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))) else { return 2 };
    let Ok(port) = listener.local_addr().map(|a| a.port()) else { return 2 };
    let token = uuid::Uuid::new_v4().simple().to_string();
    let info = info_path(&dir, parent);
    let _ = std::fs::create_dir_all(&dir);
    let Ok(text) = serde_json::to_string(&AgentInfo { port, token: token.clone(), pid: std::process::id() }) else { return 3 };
    let partial = dir.join(format!("agent-{parent}.json.part"));
    if std::fs::write(&partial, text).is_err() || std::fs::rename(&partial, &info).is_err() {
        return 3;
    }
    {
        let info = info.clone();
        std::thread::spawn(move || {
            wait_for_exit(parent);
            let _ = std::fs::remove_file(&info);
            std::process::exit(0);
        });
    }
    for stream in listener.incoming().flatten() {
        let (token, privileges, info) = (token.clone(), privileges.clone(), info.clone());
        std::thread::spawn(move || serve(stream, &token, &privileges, &info));
    }
    0
}

// --------------------------------------------------------------------------------------------------- the client

#[derive(Clone, Debug)]
pub struct AgentClient {
    pub info: AgentInfo,
    pub privileges: Vec<String>,
}

impl AgentClient {
    fn call(&self, op: &str, steps: &[Step], pids: &[u32], timeout: Duration) -> Result<AgentReply, String> {
        self.call_args(op, steps, pids, &[], timeout)
    }

    fn call_args(&self, op: &str, steps: &[Step], pids: &[u32], args: &[String], timeout: Duration) -> Result<AgentReply, String> {
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, self.info.port));
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2)).map_err(|e| format!("agent: {e}"))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let request = AgentRequest {
            token: self.info.token.clone(),
            op: op.into(),
            steps: steps.iter().map(|s| s.as_str().to_string()).collect(),
            pids: pids.to_vec(),
            args: args.to_vec(),
        };
        let mut text = serde_json::to_string(&request).map_err(|e| e.to_string())?;
        text.push('\n');
        stream.write_all(text.as_bytes()).map_err(|e| format!("agent: {e}"))?;
        let mut line = String::new();
        BufReader::new(stream.take(4 * 1024 * 1024)).read_line(&mut line).map_err(|e| format!("agent: {e}"))?;
        let reply: AgentReply = serde_json::from_str(line.trim()).map_err(|e| format!("agent: {e}"))?;
        if reply.ok {
            Ok(reply)
        } else {
            Err(reply.error.unwrap_or_else(|| "agent".into()))
        }
    }

    pub fn ping(&self) -> Result<Vec<String>, String> {
        self.call("ping", &[], &[], Duration::from_secs(3)).map(|r| r.privileges)
    }

    /// Purging a big standby list can take several seconds; trimming hundreds of processes too.
    pub fn run(&self, steps: &[Step], pids: &[u32]) -> Result<Execution, String> {
        self.call("run", steps, pids, Duration::from_secs(120))?.execution.ok_or_else(|| "agent: sin resultado".into())
    }

    pub fn close_cleaners(&self) -> Result<Vec<String>, String> {
        self.call("close_cleaners", &[], &[], Duration::from_secs(15)).map(|r| r.closed)
    }

    pub fn startup_set(&self, id: &str, enabled: bool) -> Result<(), String> {
        self.call_args("startup_set", &[], &[], &[id.to_string(), if enabled { "1" } else { "0" }.to_string()], Duration::from_secs(10)).map(|_| ())
    }

    pub fn enable_compression(&self) -> Result<(), String> {
        self.call_args("enable_compression", &[], &[], &[], Duration::from_secs(60)).map(|_| ())
    }

    pub fn quit(&self) {
        let _ = self.call("quit", &[], &[], Duration::from_secs(2));
    }
}

/// Deletes the address files of helpers whose Maquina is gone (a helper killed by hand leaves its file behind).
pub fn remove_stale(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let own = std::process::id();
    let exe = std::env::current_exe().ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase()));
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(rest) = name.strip_prefix("agent-") else { continue };
        let Some(parent) = rest.strip_suffix(".json").or_else(|| rest.strip_suffix(".json.part")).and_then(|p| p.parse::<u32>().ok()) else { continue };
        if parent == own {
            continue;
        }
        // the Maquina that started it is still running (another copy): leave it
        let alive = platform::process_name(parent).map(|n| n.to_lowercase()) == exe;
        if !alive {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The helper this Maquina started earlier, if it still answers.
pub fn find(dir: &Path) -> Option<AgentClient> {
    let text = std::fs::read_to_string(info_path(dir, std::process::id())).ok()?;
    let info: AgentInfo = serde_json::from_str(&text).ok()?;
    let mut client = AgentClient { info, privileges: Vec::new() };
    client.privileges = client.ping().ok()?;
    Some(client)
}

fn wait_for_agent(dir: &Path, deadline: Instant, mut launched: impl FnMut() -> bool) -> Result<AgentClient, String> {
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(120));
        if let Some(client) = find(dir) {
            return Ok(client);
        }
        if launched() {
            // it exited: one last look, then give up
            std::thread::sleep(Duration::from_millis(100));
            return find(dir).ok_or_else(|| "agent_exited".to_string());
        }
    }
    Err("agent_timeout".into())
}

/// Starts the helper without UAC, with this process's own rights: for checking the helper end to end.
#[allow(dead_code)]
pub fn spawn_direct(dir: &Path) -> Result<AgentClient, String> {
    let _ = std::fs::remove_file(info_path(dir, std::process::id()));
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut child = std::process::Command::new(exe)
        .arg("--memory-agent")
        .arg(dir)
        .arg(std::process::id().to_string())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let result = wait_for_agent(dir, Instant::now() + Duration::from_secs(15), || matches!(child.try_wait(), Ok(Some(_))));
    if result.is_err() {
        let _ = child.kill();
    }
    result
}

/// Starts the helper through UAC (one prompt). "uac_cancelled" when the user says no.
#[cfg(windows)]
pub fn launch_elevated(dir: &Path) -> Result<AgentClient, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, HRESULT, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, ERROR_CANCELLED, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::WaitForSingleObject;
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

    if let Some(client) = find(dir) {
        return Ok(client);
    }
    let _ = std::fs::create_dir_all(dir);
    let _ = std::fs::remove_file(info_path(dir, std::process::id()));
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let wide = |s: &std::ffi::OsStr| -> Vec<u16> { s.encode_wide().chain(std::iter::once(0)).collect() };
    let exe_w = wide(exe.as_os_str());
    let params = format!("--memory-agent \"{}\" {}", dir.to_string_lossy().replace('"', ""), std::process::id());
    let params_w = wide(std::ffi::OsStr::new(&params));
    let mut sei = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC | SEE_MASK_NOCLOSEPROCESS,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(exe_w.as_ptr()),
        lpParameters: PCWSTR(params_w.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    if let Err(err) = unsafe { ShellExecuteExW(&mut sei) } {
        if err.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
            return Err("uac_cancelled".into());
        }
        return Err(format!("uac_error:{err}"));
    }
    let process = sei.hProcess;
    let result = wait_for_agent(dir, Instant::now() + Duration::from_secs(20), || {
        !process.is_invalid() && unsafe { WaitForSingleObject(process, 0) } == WAIT_OBJECT_0
    });
    if !process.is_invalid() {
        unsafe {
            let _ = CloseHandle(process);
        }
    }
    result
}

#[cfg(not(windows))]
pub fn launch_elevated(_dir: &Path) -> Result<AgentClient, String> {
    Err("unsupported".into())
}
