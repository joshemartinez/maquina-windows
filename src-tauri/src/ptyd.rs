//! Background terminal host.
//!
//! The same executable can run as `maquina --ptyd <dir>`: no window, just the shells. The app talks to it over a
//! loopback socket (newline-delimited JSON, authenticated with a token kept in the app's data folder). Because the
//! shells live there, closing — or crashing, or rebuilding — the app does not kill them; the next start re-attaches
//! to the same sessions and replays their output.
//!
//! The host copies itself next to the app data first, so it never keeps the application's own executable locked
//! (an update or a rebuild must be able to replace it).

use crate::pty::{
    kill_local, local_backlog, local_since, local_sessions, resize_local, spawn_session, write_local, PtyInfo,
    PtyManager, PtyOutputPayload, PtySink, SinceChunk, SpawnRequest,
};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

pub const PROTOCOL: u32 = 1;
const INFO_FILE: &str = "ptyd.json";
const ADMIN_SUBDIR: &str = "admin";
const MODE_FILE: &str = "pty-mode.json";
/// With nobody connected and no shell left there is nothing to keep alive.
const IDLE_EXIT: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

fn admin_dir(dir: &Path) -> PathBuf {
    dir.join(ADMIN_SUBDIR)
}

// ------------------------------------------------------------------------------------------------ app side

#[derive(Default)]
pub enum Backend {
    /// Not decided yet: the first terminal decides.
    #[default]
    Untried,
    Remote(Arc<Client>),
    /// The background host is off or unavailable: shells live inside the app (and end with it).
    Local,
}

pub struct Client {
    writer: Mutex<TcpStream>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    next: AtomicU64,
    alive: Arc<AtomicBool>,
    /// Identifies this connection, so recovering a lost one never replaces a newer one.
    serial: u64,
    /// This side ended the connection on purpose: its end is not a loss to recover from.
    closing: Arc<AtomicBool>,
    /// Where the output received so far ends, per session, and when anything last arrived: tells a dead
    /// output stream from a quiet one.
    received: Arc<Mutex<HashMap<String, u64>>>,
    last_event: Arc<Mutex<Instant>>,
}

static NEXT_SERIAL: AtomicU64 = AtomicU64::new(1);

impl Client {
    /// `on_event` receives the pushed events (`output` / `exit`); it runs on the reader thread.
    pub fn connect(port: u16, token: &str, on_event: Arc<dyn Fn(Value) + Send + Sync>) -> Result<Arc<Client>, String> {
        Self::connect_with(port, token, on_event, Box::new(|_| {}))
    }

    /// Like `connect`; `on_lost` runs (with the connection's serial) when the host ends the connection without
    /// this side asking for it.
    pub fn connect_with(
        port: u16,
        token: &str,
        on_event: Arc<dyn Fn(Value) + Send + Sync>,
        on_lost: Box<dyn FnOnce(u64) + Send>,
    ) -> Result<Arc<Client>, String> {
        let stream = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(800))
            .map_err(|e| format!("No se pudo conectar con el anfitrión de terminales: {e}"))?;
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut writer = stream.try_clone().map_err(|e| e.to_string())?;
        writeln!(writer, "{}", json!({ "auth": token, "protocol": PROTOCOL })).map_err(|e| e.to_string())?;

        let mut reader = BufReader::new(stream);
        let mut hello = String::new();
        reader.read_line(&mut hello).map_err(|e| format!("Sin respuesta del anfitrión: {e}"))?;
        let hello: Value = serde_json::from_str(&hello).map_err(|_| "Respuesta inválida del anfitrión".to_string())?;
        if hello.get("hello") != Some(&Value::Bool(true)) {
            return Err("El anfitrión rechazó la conexión".to_string());
        }
        if hello.get("protocol").and_then(Value::as_u64) != Some(PROTOCOL as u64) {
            return Err("El anfitrión de terminales es de otra versión".to_string());
        }
        let _ = reader.get_ref().set_read_timeout(None);

        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> = Arc::default();
        let alive = Arc::new(AtomicBool::new(true));
        let closing = Arc::new(AtomicBool::new(false));
        let received: Arc<Mutex<HashMap<String, u64>>> = Arc::default();
        let last_event = Arc::new(Mutex::new(Instant::now()));
        let serial = NEXT_SERIAL.fetch_add(1, Ordering::SeqCst);
        let client = Arc::new(Client {
            writer: Mutex::new(writer),
            pending: pending.clone(),
            next: AtomicU64::new(1),
            alive: alive.clone(),
            serial,
            closing: closing.clone(),
            received: received.clone(),
            last_event: last_event.clone(),
        });

        std::thread::Builder::new()
            .name("ptyd-client".into())
            .spawn(move || {
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                    if v.get("ev").is_some() {
                        *last_event.lock() = Instant::now();
                        if v.get("ev").and_then(Value::as_str) == Some("output") {
                            if let (Some(id), Some(offset), Some(data)) = (
                                v.get("id").and_then(Value::as_str),
                                v.get("offset").and_then(Value::as_u64),
                                v.get("data").and_then(Value::as_str),
                            ) {
                                received.lock().insert(id.to_string(), offset + data.len() as u64);
                            }
                        }
                        on_event(v);
                    } else if let Some(id) = v.get("id").and_then(Value::as_u64) {
                        if let Some(tx) = pending.lock().remove(&id) {
                            let _ = tx.send(v);
                        }
                    }
                }
                alive.store(false, Ordering::SeqCst);
                pending.lock().clear(); // waiting requests see the closed channel and fail
                if !closing.load(Ordering::SeqCst) {
                    on_lost(serial);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(client)
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// Hangs up: the host sees the disconnect at once (the reader thread holds the socket open otherwise).
    fn hang_up(&self) {
        self.closing.store(true, Ordering::SeqCst);
        let _ = self.writer.lock().shutdown(std::net::Shutdown::Both);
    }

    /// The host holds output up to `end` for `id` that never arrived here, and nothing at all has arrived for a
    /// while: the output stream is dead even though requests still get answers (a host that stopped writing to
    /// this connection). A stream that is merely quiet, or busy delivering, does not qualify.
    fn missed_output(&self, id: &str, end: u64) -> bool {
        let received = self.received.lock().get(id).copied().unwrap_or(0);
        received < end && self.last_event.lock().elapsed() > Duration::from_secs(2)
    }

    /// Ends a connection whose output stream is dead, so it is recovered like any other lost connection.
    fn drop_dead_stream(&self) {
        let _ = self.writer.lock().shutdown(std::net::Shutdown::Both);
    }

    fn request(&self, mut op: Value) -> Result<Value, String> {
        if !self.is_alive() {
            return Err("Se perdió la conexión con el anfitrión de terminales".to_string());
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        op["id"] = json!(id);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().insert(id, tx);
        let sent = {
            let mut w = self.writer.lock();
            writeln!(w, "{op}").and_then(|_| w.flush())
        };
        if let Err(e) = sent {
            self.pending.lock().remove(&id);
            self.alive.store(false, Ordering::SeqCst);
            return Err(format!("Error enviando al anfitrión de terminales: {e}"));
        }
        let reply = match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(reply) => reply,
            Err(_) => {
                self.pending.lock().remove(&id);
                return Err("El anfitrión de terminales no respondió".to_string());
            }
        };
        if reply.get("ok") == Some(&Value::Bool(true)) {
            Ok(reply.get("data").cloned().unwrap_or(Value::Null))
        } else {
            Err(reply.get("error").and_then(Value::as_str).unwrap_or("Error del anfitrión").to_string())
        }
    }

    pub fn spawn(&self, req: &SpawnRequest) -> Result<PtyInfo, String> {
        let v = self.request(json!({ "op": "spawn", "req": req }))?;
        serde_json::from_value(v).map_err(|e| e.to_string())
    }
    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        self.request(json!({ "op": "write", "id_": id, "data": data })).map(|_| ())
    }
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        self.request(json!({ "op": "resize", "id_": id, "cols": cols, "rows": rows })).map(|_| ())
    }
    pub fn kill(&self, id: &str) -> Result<(), String> {
        self.request(json!({ "op": "kill", "id_": id })).map(|_| ())
    }
    pub fn list(&self) -> Result<Vec<(String, String, String, bool)>, String> {
        let v = self.request(json!({ "op": "list" }))?;
        serde_json::from_value(v).map_err(|e| e.to_string())
    }
    /// Shell process ids by session id. A host started by an older Maquina does not know this request.
    pub fn pids(&self) -> Result<Vec<(String, u32)>, String> {
        let v = self.request(json!({ "op": "pids" }))?;
        serde_json::from_value(v).map_err(|e| e.to_string())
    }
    pub fn read(&self, id: &str) -> Result<Option<String>, String> {
        let v = self.request(json!({ "op": "read", "id_": id }))?;
        Ok(v.as_str().map(str::to_string))
    }
    pub fn since(&self, id: &str, offset: u64) -> Result<Option<SinceChunk>, String> {
        let v = self.request(json!({ "op": "since", "id_": id, "offset": offset }))?;
        if v.is_null() {
            return Ok(None);
        }
        serde_json::from_value(v).map(Some).map_err(|e| e.to_string())
    }
    pub fn shutdown(&self) -> Result<(), String> {
        self.closing.store(true, Ordering::SeqCst); // the host leaving now is intended, not a loss
        self.request(json!({ "op": "shutdown" })).map(|_| ())
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.hang_up();
    }
}

pub(crate) fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok()
}

pub fn persistent_enabled(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join(MODE_FILE))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("persistent").and_then(Value::as_bool))
        .unwrap_or(true)
}

fn read_info(dir: &Path) -> Option<(u16, String)> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(INFO_FILE)).ok()?).ok()?;
    if v.get("protocol").and_then(Value::as_u64)? != PROTOCOL as u64 {
        return None;
    }
    Some((v.get("port")?.as_u64()? as u16, v.get("token")?.as_str()?.to_string()))
}

/// The terminal tabs, published for the console version (t3r) that shows the same tabs and shells.
const TABS_FILE: &str = "terminal-tabs.json";

/// The terminal tabs as last published by the app or by t3r.
#[tauri::command]
pub async fn terminal_tabs_read(app: AppHandle) -> Option<String> {
    let dir = data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || std::fs::read_to_string(dir.join(TABS_FILE)).ok())
        .await
        .ok()
        .flatten()
}

/// Publishes the terminal tabs (written whole, so a reader never sees half a file). The file can be
/// several megabytes with many tabs, so the write happens off the main thread.
#[tauri::command]
pub async fn terminal_tabs_write(app: AppHandle, text: String) -> Result<(), String> {
    if text.len() > 8 * 1024 * 1024 {
        return Err("Las pestañas ocupan demasiado".into());
    }
    serde_json::from_str::<Value>(&text).map_err(|e| format!("Pestañas inválidas: {e}"))?;
    let dir = data_dir(&app).ok_or("Sin carpeta de datos")?;
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let target = dir.join(TABS_FILE);
        let tmp = dir.join(format!("{TABS_FILE}.app.tmp"));
        std::fs::write(&tmp, &text).map_err(|e| e.to_string())?;
        if std::fs::rename(&tmp, &target).is_err() {
            // the other side may hold the file open for a moment: write in place instead
            let _ = std::fs::remove_file(&tmp);
            std::fs::write(&target, &text).map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

/// Process id of the running background host, from its info file.
pub(crate) fn host_pid(app: &AppHandle) -> Option<u32> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(data_dir(app)?.join(INFO_FILE)).ok()?).ok()?;
    v.get("pid")?.as_u64().map(|pid| pid as u32)
}

pub(crate) fn host_exe_named(dir: &Path, stem: &str) -> Option<PathBuf> {
    let current = std::env::current_exe().ok()?;
    let filename = if cfg!(windows) { format!("{stem}.exe") } else { stem.to_string() };
    let target = dir.join("host").join(filename);
    std::fs::create_dir_all(target.parent()?).ok()?;
    let stale = match (std::fs::metadata(&current), std::fs::metadata(&target)) {
        (Ok(src), Ok(dst)) => {
            src.len() != dst.len()
                || src.modified().ok().zip(dst.modified().ok()).map(|(a, b)| a > b).unwrap_or(true)
        }
        (Ok(_), Err(_)) => true,
        _ => false,
    };
    if stale && std::fs::copy(&current, &target).is_err() && !target.exists() {
        return Some(current); // could not copy: run in place (locks the executable, but works)
    }
    Some(target)
}

fn spawn_detached_host(exe: &Path, dir: &Path) -> Result<(), String> {
    spawn_detached(exe, &["--ptyd".as_ref(), dir.as_os_str()])
}

/// Starts one of Maquina's own background processes (see main.rs), which goes on when the app closes.
pub(crate) fn spawn_detached(exe: &Path, args: &[&std::ffi::OsStr]) -> Result<(), String> {
    let mut cmd = std::process::Command::new(exe);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        // Breaking away from the app's job object is what keeps the host alive when the app is killed;
        // some launchers forbid it, so fall back to plain detached.
        cmd.creation_flags(DETACHED_PROCESS | NEW_PROCESS_GROUP | BREAKAWAY_FROM_JOB);
        if cmd.spawn().is_ok() {
            return Ok(());
        }
        cmd.creation_flags(DETACHED_PROCESS | NEW_PROCESS_GROUP);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // The host outlives the app by design; on Unix that means its own process group, so Ctrl+C in
        // the terminal that launched the app (or a session manager cleaning process groups) does not
        // take the persistent shells down with it.
        unsafe { cmd.process_group(0); }
    }
    cmd.spawn().map(|_| ()).map_err(|e| format!("No se pudo iniciar el anfitrión: {e}"))
}

fn start_host(dir: &Path) -> Result<(), String> {
    let exe = host_exe_named(dir, "maquina-host").ok_or("No se encontró el ejecutable")?;
    spawn_detached_host(&exe, dir)
}

#[cfg(windows)]
fn is_process_elevated() -> bool {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    let mut token = HANDLE::default();
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut returned = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some((&mut elevation as *mut TOKEN_ELEVATION).cast()),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elevation.TokenIsElevated != 0
    }
}

#[cfg(windows)]
fn start_admin_host_and_connect(app: &AppHandle, base_dir: &Path, target_dir: &Path) -> Result<Arc<Client>, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, HRESULT, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, ERROR_CANCELLED, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::WaitForSingleObject;
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe { let _ = CloseHandle(self.0); }
            }
        }
    }

    let _ = std::fs::create_dir_all(target_dir);
    let _ = std::fs::remove_file(target_dir.join(INFO_FILE));
    let exe = host_exe_named(base_dir, "maquina-host-admin").ok_or("No se encontró el ejecutable")?;

    let mut launched_handle: Option<HandleGuard> = None;
    if is_process_elevated() {
        spawn_detached_host(&exe, target_dir)?;
    } else {
        let to_wide = |s: &std::ffi::OsStr| -> Vec<u16> {
            s.encode_wide().chain(std::iter::once(0)).collect()
        };
        let exe_w = to_wide(exe.as_os_str());
        let dir_escaped = target_dir.to_string_lossy().replace('"', "");
        let params_str = format!("--ptyd \"{dir_escaped}\"");
        let params_w = to_wide(std::ffi::OsStr::new(&params_str));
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
                return Err("Permiso de administrador cancelado (UAC)".into());
            }
            return Err(format!("No se pudo solicitar permisos de administrador: {err}"));
        }
        if !sei.hProcess.is_invalid() {
            launched_handle = Some(HandleGuard(sei.hProcess));
        }
    }

    let deadline = Instant::now() + Duration::from_secs(20);
    let mut last_err = "El anfitrión con permisos de administrador no arrancó a tiempo".to_string();
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(90));
        if let Some((port, token)) = read_info(target_dir) {
            match connect_events_for(app.clone(), port, &token, true) {
                Ok(c) => return Ok(c),
                Err(e) => last_err = e,
            }
        }
        if let Some(guard) = &launched_handle {
            let exited = unsafe { WaitForSingleObject(guard.0, 0) } == WAIT_OBJECT_0;
            if exited {
                std::thread::sleep(Duration::from_millis(80));
                if let Some((port, token)) = read_info(target_dir) {
                    if let Ok(c) = connect_events_for(app.clone(), port, &token, true) {
                        return Ok(c);
                    }
                }
                return Err("El anfitrión elevado se cerró antes de iniciar".into());
            }
        }
    }
    Err(last_err)
}

#[cfg(not(windows))]
fn start_admin_host_and_connect(_app: &AppHandle, _base_dir: &Path, _target_dir: &Path) -> Result<Arc<Client>, String> {
    Err("Las terminales de administrador integradas solo están disponibles en Windows".into())
}

fn connect_events(app: AppHandle, port: u16, token: &str) -> Result<Arc<Client>, String> {
    connect_events_for(app, port, token, false)
}

fn connect_events_for(app: AppHandle, port: u16, token: &str, is_admin: bool) -> Result<Arc<Client>, String> {
    let for_recovery = app.clone();
    Client::connect_with(
        port,
        token,
        Arc::new(move |v: Value| match v.get("ev").and_then(Value::as_str) {
            Some("output") => {
                if let Ok(p) = serde_json::from_value::<PtyOutputPayload>(v.clone()) {
                    let _ = app.emit("pty-output", p);
                }
            }
            Some("exit") => {
                if let Some(id) = v.get("id").and_then(Value::as_str) {
                    let generation = v.get("generation").and_then(Value::as_str).unwrap_or("");
                    let _ = app.emit("pty-exit", json!({ "id": id, "generation": generation }));
                }
            }
            _ => {}
        }),
        Box::new(move |serial| {
            let _ = std::thread::Builder::new()
                .name(if is_admin { "ptyd-admin-recover" } else { "ptyd-recover" }.into())
                .spawn(move || {
                    if is_admin {
                        recover_admin(for_recovery, serial);
                    } else {
                        recover(for_recovery, serial);
                    }
                });
        }),
    )
}

/// The connection `serial` ended without the app asking for it. The shells live on in the host, so connect to it
/// again and tell the views to catch up on the output they missed; if the host is gone, its shells are gone too.
fn recover(app: AppHandle, serial: u64) {
    let state = app.state::<PtyManager>();
    let Some(dir) = data_dir(&app) else { return };
    for attempt in 0..24 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(250));
        }
        {
            let backend = state.backend.lock();
            match &*backend {
                Backend::Remote(c) if c.serial == serial => {}
                // someone already connected again (a terminal being opened): the views still have to catch up
                Backend::Remote(c) if c.is_alive() => {
                    drop(backend);
                    let _ = app.emit("pty-host-reconnected", ());
                    return;
                }
                _ => return, // switched off, or shut down on purpose
            }
        }
        let Some((port, token)) = read_info(&dir) else { continue };
        let Ok(client) = connect_events(app.clone(), port, &token) else { continue };
        let mut backend = state.backend.lock();
        if !matches!(&*backend, Backend::Remote(c) if c.serial == serial) {
            continue; // changed meanwhile: the next round looks again (`client` hangs up when dropped)
        }
        *backend = Backend::Remote(client);
        drop(backend);
        let _ = app.emit("pty-host-reconnected", ());
        return;
    }
    {
        let mut backend = state.backend.lock();
        if matches!(&*backend, Backend::Remote(c) if c.serial == serial) {
            *backend = Backend::Untried; // the next terminal starts a new host
        }
    }
    let _ = app.emit("pty-host-lost", ());
}

fn recover_admin(app: AppHandle, serial: u64) {
    let state = app.state::<PtyManager>();
    let Some(base) = data_dir(&app) else { return };
    let target = admin_dir(&base);
    for attempt in 0..16 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(250));
        }
        {
            let backend = state.admin_backend.lock();
            match &*backend {
                Some(c) if c.serial == serial => {}
                Some(c) if c.is_alive() => {
                    drop(backend);
                    let _ = app.emit("pty-host-reconnected", ());
                    return;
                }
                _ => return,
            }
        }
        let Some((port, token)) = read_info(&target) else { continue };
        let Ok(client) = connect_events_for(app.clone(), port, &token, true) else { continue };
        let mut backend = state.admin_backend.lock();
        if !matches!(&*backend, Some(c) if c.serial == serial) {
            continue;
        }
        *backend = Some(client);
        drop(backend);
        let _ = app.emit("pty-host-reconnected", ());
        return;
    }
    let mut backend = state.admin_backend.lock();
    if matches!(&*backend, Some(c) if c.serial == serial) {
        *backend = None;
    }
    drop(backend);
    let _ = app.emit("pty-host-lost", ());
}

pub fn current_admin(state: &PtyManager) -> Option<Arc<Client>> {
    match &*state.admin_backend.lock() {
        Some(c) if c.is_alive() => Some(c.clone()),
        _ => None,
    }
}

pub fn admin_for_io(app: &AppHandle, state: &PtyManager) -> Option<Arc<Client>> {
    if let Some(c) = current_admin(state) {
        return Some(c);
    }
    let dir = data_dir(app).map(|d| admin_dir(&d))?;
    let (port, token) = read_info(&dir)?;
    let client = connect_events_for(app.clone(), port, &token, true).ok()?;
    let mut backend = state.admin_backend.lock();
    if let Some(existing) = &*backend {
        if existing.is_alive() {
            return Some(existing.clone());
        }
    }
    *backend = Some(client.clone());
    Some(client)
}

pub fn remote_admin(app: &AppHandle, state: &PtyManager, allow_prompt: bool) -> Result<Arc<Client>, String> {
    if let Some(c) = current_admin(state) {
        return Ok(c);
    }
    let _start_guard = state.admin_start_lock.lock();
    if let Some(c) = current_admin(state) {
        return Ok(c);
    }
    let base = data_dir(app).ok_or("Sin carpeta de datos")?;
    let target = admin_dir(&base);
    if let Some((port, token)) = read_info(&target) {
        if let Ok(client) = connect_events_for(app.clone(), port, &token, true) {
            let mut backend = state.admin_backend.lock();
            *backend = Some(client.clone());
            return Ok(client);
        }
    }
    if !allow_prompt {
        return Err("Esta terminal requiere iniciar una sesión de administrador (UAC)".into());
    }
    let client = start_admin_host_and_connect(app, &base, &target)?;
    let mut backend = state.admin_backend.lock();
    if let Some(existing) = &*backend {
        if existing.is_alive() {
            return Ok(existing.clone());
        }
    }
    *backend = Some(client.clone());
    Ok(client)
}

/// The host connection for reading and writing a session: waits briefly while a lost connection is being
/// restored instead of failing the keystroke. `None` means the shells live in the app.
pub fn remote_for_io(state: &PtyManager) -> Option<Arc<Client>> {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match &*state.backend.lock() {
            Backend::Remote(c) if c.is_alive() => return Some(c.clone()),
            Backend::Remote(_) => {} // being recovered
            _ => return None,
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Output the host holds for `id` after `offset`, read back by a view that may have missed some. When the host
/// has output this connection never received, the dead connection is replaced (and every view catches up).
#[tauri::command]
pub async fn pty_resync(app: AppHandle, id: String, offset: u64) -> Result<Option<SinceChunk>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PtyManager>();
        let client = if state.is_admin_session(&id) {
            admin_for_io(&app, &state)
        } else {
            remote_for_io(&state)
        };
        let Some(client) = client else {
            return Ok(local_since(&state, &id, offset));
        };
        let chunk = client.since(&id, offset)?;
        if chunk.as_ref().is_some_and(|c| !c.reset && client.missed_output(&id, c.end)) {
            client.drop_dead_stream();
        }
        Ok(chunk)
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

/// Connects to the running host, starting it first when needed.
fn connect_or_start(app: &AppHandle, dir: &Path) -> Result<Arc<Client>, String> {
    if let Some((port, token)) = read_info(dir) {
        if let Ok(c) = connect_events(app.clone(), port, &token) {
            return Ok(c);
        }
    }
    let _ = std::fs::remove_file(dir.join(INFO_FILE));
    start_host(dir)?;
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut last_err = "El anfitrión no arrancó a tiempo".to_string();
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(80));
        if let Some((port, token)) = read_info(dir) {
            match connect_events(app.clone(), port, &token) {
                Ok(c) => return Ok(c),
                Err(e) => last_err = e,
            }
        }
    }
    Err(last_err)
}

/// The background host when it is enabled and reachable (started on first use); `None` means "run shells in-app".
pub fn remote(app: &AppHandle, state: &PtyManager) -> Option<Arc<Client>> {
    let mut backend = state.backend.lock();
    match &*backend {
        Backend::Remote(c) if c.is_alive() => return Some(c.clone()),
        Backend::Local => return None,
        _ => {}
    }
    let Some(dir) = data_dir(app) else {
        *backend = Backend::Local;
        return None;
    };
    if !persistent_enabled(&dir) {
        *backend = Backend::Local;
        return None;
    }
    match connect_or_start(app, &dir) {
        Ok(c) => {
            *backend = Backend::Remote(c.clone());
            Some(c)
        }
        Err(e) => {
            eprintln!("[maquina] terminales persistentes no disponibles, se usan en la app: {e}");
            *backend = Backend::Local;
            None
        }
    }
}

/// The host connection if one is already established (never starts anything).
pub fn current_remote(state: &PtyManager) -> Option<Arc<Client>> {
    match &*state.backend.lock() {
        Backend::Remote(c) if c.is_alive() => Some(c.clone()),
        _ => None,
    }
}

#[derive(Serialize)]
pub struct BackgroundStatus {
    pub persistent: bool,
    pub connected: bool,
    pub sessions: usize,
}

/// Persistent terminals on/off. Applies from the next start of the app.
#[tauri::command]
pub async fn pty_set_persistent(app: AppHandle, enabled: bool) -> Result<(), String> {
    let dir = data_dir(&app).ok_or("Sin carpeta de datos")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(MODE_FILE), json!({ "persistent": enabled }).to_string()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pty_background_status(app: AppHandle, state: State<'_, PtyManager>) -> Result<BackgroundStatus, String> {
    let persistent = data_dir(&app).map(|d| persistent_enabled(&d)).unwrap_or(false);
    let remote = current_remote(&state);
    let connected = remote.is_some();
    // listing sessions talks to the background host over a socket: never pin an async worker on it
    let sessions = match remote {
        Some(c) => tauri::async_runtime::spawn_blocking(move || c.list().ok())
            .await
            .ok()
            .flatten()
            .map(|l| l.len())
            .unwrap_or(0),
        None => 0,
    };
    Ok(BackgroundStatus { persistent, connected, sessions })
}

/// Ends the background host and every shell in it.
#[tauri::command]
pub async fn pty_shutdown_background(app: AppHandle, state: State<'_, PtyManager>) -> Result<(), String> {
    let remote = current_remote(&state);
    let admin = current_admin(&state);
    let app_for_connect = app.clone();
    let (client, admin_client) = tauri::async_runtime::spawn_blocking(move || -> Result<(Option<Arc<Client>>, Option<Arc<Client>>), String> {
        let dir = data_dir(&app_for_connect).ok_or("Sin carpeta de datos")?;
        let main = match remote {
            Some(c) => Some(c),
            None => read_info(&dir).and_then(|(port, token)| connect_events(app_for_connect.clone(), port, &token).ok()),
        };
        let elevated = match admin {
            Some(c) => Some(c),
            None => read_info(&admin_dir(&dir)).and_then(|(port, token)| connect_events_for(app_for_connect.clone(), port, &token, true).ok()),
        };
        Ok((main, elevated))
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(c) = client {
        let _ = tauri::async_runtime::spawn_blocking(move || c.shutdown()).await;
    }
    if let Some(c) = admin_client {
        let _ = tauri::async_runtime::spawn_blocking(move || c.shutdown()).await;
    }
    *state.backend.lock() = Backend::Untried;
    *state.admin_backend.lock() = None;
    state.admin_ids.lock().clear();
    Ok(())
}

// ------------------------------------------------------------------------------------------- host side

/// Bytes a client may have waiting before it counts as stalled. Output goes out in batches of up to 128 KiB, so
/// this is hundreds of batches: far more than a healthy app ever lags, and still a bound on the host's memory.
const OUTBOX_MAX_BYTES: usize = if cfg!(test) { 1024 * 1024 } else { 32 * 1024 * 1024 };
/// A peer that accepts nothing for this long is gone (a suspended or hung app): its connection is closed.
const OUTBOX_WRITE_TIMEOUT: Duration = Duration::from_secs(30);

/// Everything the host sends to one client goes through that client's own queue and writer thread, so a slow or
/// stalled client never holds up the shells' output nor the other clients. A client that falls too far behind is
/// disconnected (never silently skipped): it notices, reconnects and catches up from the replay journal.
struct Outbox {
    queue: Mutex<Option<mpsc::SyncSender<Vec<u8>>>>,
    queued: Arc<AtomicUsize>,
    socket: TcpStream,
}

impl Outbox {
    fn start(socket: TcpStream) -> std::io::Result<Arc<Self>> {
        let mut writer = socket.try_clone()?;
        let _ = writer.set_write_timeout(Some(OUTBOX_WRITE_TIMEOUT));
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(4096);
        let queued = Arc::new(AtomicUsize::new(0));
        let pending = queued.clone();
        std::thread::Builder::new().name("ptyd-outbox".into()).spawn(move || {
            for bytes in rx {
                let ok = writer.write_all(&bytes).and_then(|_| writer.flush()).is_ok();
                pending.fetch_sub(bytes.len(), Ordering::SeqCst);
                if !ok {
                    break;
                }
            }
            // the connection is over, or the peer stopped accepting: end it for both sides
            let _ = writer.shutdown(std::net::Shutdown::Both);
        })?;
        Ok(Arc::new(Self { queue: Mutex::new(Some(tx)), queued, socket }))
    }

    /// Queues one line. `false` means the client is gone or too far behind, and its connection is now closed.
    fn send(&self, line: &[u8]) -> bool {
        let size = line.len();
        let accepted = {
            let guard = self.queue.lock();
            match guard.as_ref() {
                None => return false,
                Some(_) if self.queued.fetch_add(size, Ordering::SeqCst) + size > OUTBOX_MAX_BYTES => {
                    self.queued.fetch_sub(size, Ordering::SeqCst);
                    false
                }
                Some(tx) => match tx.try_send(line.to_vec()) {
                    Ok(()) => true,
                    Err(_) => {
                        self.queued.fetch_sub(size, Ordering::SeqCst);
                        false
                    }
                },
            }
        };
        if !accepted {
            self.abort();
        }
        accepted
    }

    /// Stalled client: drop what is queued and hang up now.
    fn abort(&self) {
        self.queue.lock().take();
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
    }

    /// Normal end: what is already queued is still written, then the writer hangs up.
    fn finish(&self) {
        self.queue.lock().take();
    }
}

struct Hub {
    clients: Mutex<Vec<(u64, Arc<Outbox>)>>,
    next_client: AtomicU64,
}

impl Hub {
    fn broadcast(&self, v: Value) {
        let line = format!("{v}\n");
        // Queuing never blocks; the hub lock is not held meanwhile either.
        let snapshot: Vec<(u64, Arc<Outbox>)> = self.clients.lock().clone();
        let dead: Vec<u64> = snapshot
            .iter()
            .filter(|(_, outbox)| !outbox.send(line.as_bytes()))
            .map(|(id, _)| *id)
            .collect();
        if !dead.is_empty() {
            self.clients.lock().retain(|(id, _)| !dead.contains(id));
        }
    }
}

struct HubSink(Arc<Hub>);

impl PtySink for HubSink {
    fn output(&self, p: PtyOutputPayload) {
        self.0.broadcast(json!({ "ev": "output", "id": p.id, "data": p.data, "offset": p.offset, "generation": p.generation }));
    }
    fn exit(&self, id: String, generation: String) {
        self.0.broadcast(json!({ "ev": "exit", "id": id, "generation": generation }));
    }
}

fn reply(outbox: &Outbox, id: u64, result: Result<Value, String>) {
    let v = match result {
        Ok(data) => json!({ "id": id, "ok": true, "data": data }),
        Err(error) => json!({ "id": id, "ok": false, "error": error }),
    };
    outbox.send(format!("{v}\n").as_bytes());
}

fn handle_op(mgr: &Arc<PtyManager>, sink: &Arc<dyn PtySink>, op: &Value) -> Result<Value, String> {
    let name = op.get("op").and_then(Value::as_str).unwrap_or("");
    let target = op.get("id_").and_then(Value::as_str).unwrap_or("");
    match name {
        "ping" => Ok(json!("pong")),
        "spawn" => {
            let req: SpawnRequest = serde_json::from_value(op.get("req").cloned().unwrap_or(Value::Null))
                .map_err(|e| format!("Petición inválida: {e}"))?;
            let info = spawn_session(mgr, sink.clone(), req)?;
            serde_json::to_value(info).map_err(|e| e.to_string())
        }
        "write" => write_local(mgr, target, op.get("data").and_then(Value::as_str).unwrap_or("")).map(|_| Value::Null),
        "resize" => {
            let n = |k: &str, d: u64| op.get(k).and_then(Value::as_u64).unwrap_or(d) as u16;
            resize_local(mgr, target, n("cols", 80), n("rows", 24)).map(|_| Value::Null)
        }
        "kill" => kill_local(mgr, target).map(|_| Value::Null),
        "list" => serde_json::to_value(local_sessions(mgr)).map_err(|e| e.to_string()),
        "pids" => serde_json::to_value(crate::pty::local_pids(mgr)).map_err(|e| e.to_string()),
        "read" => Ok(local_backlog(mgr, target).map(Value::String).unwrap_or(Value::Null)),
        "since" => {
            let offset = op.get("offset").and_then(Value::as_u64).unwrap_or(0);
            Ok(local_since(mgr, target, offset)
                .and_then(|c| serde_json::to_value(c).ok())
                .unwrap_or(Value::Null))
        }
        other => Err(format!("Operación desconocida: {other}")),
    }
}

/// Serves one connection until it closes. `shutdown` tells the caller the host should stop.
fn serve_connection(stream: TcpStream, token: &str, mgr: Arc<PtyManager>, hub: Arc<Hub>, stop: Arc<AtomicBool>, wake: Option<std::net::SocketAddr>) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let Ok(socket) = stream.try_clone() else { return };
    let mut reader = BufReader::new(stream);

    let mut first = String::new();
    if reader.read_line(&mut first).is_err() {
        return;
    }
    let ok = serde_json::from_str::<Value>(&first)
        .ok()
        .map(|v| v.get("auth").and_then(Value::as_str) == Some(token))
        .unwrap_or(false);
    if !ok {
        return; // anything else (a web page poking at the port, a stale client) just gets the door shut
    }
    let Ok(outbox) = Outbox::start(socket) else { return };
    outbox.send(format!("{}\n", json!({ "hello": true, "protocol": PROTOCOL, "pid": std::process::id() })).as_bytes());
    let _ = reader.get_ref().set_read_timeout(None);

    let client_id = hub.next_client.fetch_add(1, Ordering::SeqCst);
    hub.clients.lock().push((client_id, outbox.clone()));
    let sink: Arc<dyn PtySink> = Arc::new(HubSink(hub.clone()));

    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let Ok(op) = serde_json::from_str::<Value>(&line) else { continue };
        let id = op.get("id").and_then(Value::as_u64).unwrap_or(0);
        if op.get("op").and_then(Value::as_str) == Some("shutdown") {
            reply(&outbox, id, Ok(Value::Null));
            mgr.kill_all();
            stop.store(true, Ordering::SeqCst);
            if let Some(a) = wake {
                let _ = TcpStream::connect(a); // wake the blocking accept() so the host can leave
            }
            break;
        }
        reply(&outbox, id, handle_op(&mgr, &sink, &op));
    }
    hub.clients.lock().retain(|(cid, _)| *cid != client_id);
    outbox.finish();
}

/// The host's main loop on an already bound listener (separate from `run_daemon` so tests can use it).
pub fn serve(listener: TcpListener, token: String, idle_exit: Duration, abandoned_exit: Duration) {
    let mgr = Arc::new(PtyManager::default());
    let hub = Arc::new(Hub { clients: Mutex::new(Vec::new()), next_client: AtomicU64::new(1) });
    let stop = Arc::new(AtomicBool::new(false));
    let addr = listener.local_addr().ok();

    {
        let (mgr, hub, stop) = (mgr.clone(), hub.clone(), stop.clone());
        std::thread::spawn(move || {
            let mut last_client = Instant::now();
            loop {
                std::thread::sleep(Duration::from_millis(500));
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                if !hub.clients.lock().is_empty() {
                    last_client = Instant::now();
                    continue;
                }
                let empty = mgr.sessions.lock().is_empty();
                let away = last_client.elapsed();
                if (empty && away >= idle_exit) || away >= abandoned_exit {
                    mgr.kill_all();
                    stop.store(true, Ordering::SeqCst);
                    break;
                }
            }
            // wake the blocking accept() so the process can leave
            if let Some(a) = addr {
                let _ = TcpStream::connect(a);
            }
        });
    }

    for stream in listener.incoming() {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let Ok(stream) = stream else { continue };
        let (token, mgr, hub, stop) = (token.clone(), mgr.clone(), hub.clone(), stop.clone());
        std::thread::spawn(move || serve_connection(stream, &token, mgr, hub, stop, addr));
    }
}

/// Entry point of `maquina --ptyd <dir>`.
pub fn run_daemon(dir: PathBuf) -> i32 {
    let _ = std::fs::create_dir_all(&dir);
    let Ok(listener) = TcpListener::bind("127.0.0.1:0") else { return 1 };
    let Ok(addr) = listener.local_addr() else { return 1 };
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());

    let info = json!({ "protocol": PROTOCOL, "port": addr.port(), "token": token, "pid": std::process::id() });
    let tmp = dir.join(format!("{INFO_FILE}.tmp"));
    if std::fs::write(&tmp, info.to_string()).is_err() || std::fs::rename(&tmp, dir.join(INFO_FILE)).is_err() {
        return 1;
    }
    // A live session must survive an overnight absence or a long-running build.
    serve(listener, token, IDLE_EXIT, Duration::MAX);
    let _ = std::fs::remove_file(dir.join(INFO_FILE));
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::channel;

    fn start_host(idle: Duration) -> (u16, String) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = "tok-test".to_string();
        let t = token.clone();
        std::thread::spawn(move || serve(listener, t, idle, Duration::from_secs(3600)));
        (port, token)
    }

    fn collect(rx: &mpsc::Receiver<Value>, id: &str, needle: &str, secs: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(secs);
        let mut text = String::new();
        while Instant::now() < deadline {
            if let Ok(v) = rx.recv_timeout(Duration::from_millis(200)) {
                if v["ev"] == "output" && v["id"] == id {
                    text.push_str(v["data"].as_str().unwrap_or(""));
                    if text.contains(needle) {
                        return true;
                    }
                }
            }
        }
        false
    }

    #[cfg(windows)]
    #[test]
    fn host_forwards_kitty_graphics_from_powershell() {
        let (port, token) = start_host(Duration::from_secs(60));
        let (tx, rx) = channel();
        let client = Client::connect(port, &token, Arc::new(move |event| {
            let _ = tx.send(event);
        }))
        .unwrap();
        let id = "kitty";
        client.spawn(&SpawnRequest {
            id: id.into(),
            shell: Some("powershell".into()),
            ..Default::default()
        }).unwrap();
        // Construct the ESC byte in the shell so the echoed command cannot
        // be mistaken for the emitted graphics sequence.
        client.write(id, "[Console]::Write([char]27 + '_Ga=T,f=32,s=1,v=1,q=2;/wAA/w==' + [char]27 + '\\')\r").unwrap();
        let forwarded = collect(&rx, id, "\x1b_Ga=T,f=32,s=1,v=1,q=2;/wAA/w==\x1b\\", 10);
        client.kill(id).unwrap();
        assert!(forwarded, "ConPTY did not deliver Kitty graphics to the host client");
    }

    #[cfg(windows)]
    #[test]
    fn host_shells_announce_kitty_graphics() {
        let (port, token) = start_host(Duration::from_secs(60));
        let (tx, rx) = channel();
        let client = Client::connect(port, &token, Arc::new(move |event| {
            let _ = tx.send(event);
        }))
        .unwrap();
        let id = "identity";
        client.spawn(&SpawnRequest { id: id.into(), shell: Some("powershell".into()), ..Default::default() }).unwrap();
        // Joined in the shell so the echoed command itself cannot match.
        client.write(id, "'[' + $env:TERM_PROGRAM + '+' + [bool]$env:KITTY_WINDOW_ID + ']'\r").unwrap();
        let announced = collect(&rx, id, "[maquina-kitty+False]", 15);
        client.kill(id).unwrap();
        assert!(announced, "the shell must announce Maquina with Kitty graphics, without posing as the Kitty app");
    }

    #[test]
    fn host_keeps_shells_across_client_reconnects() {
        let (port, token) = start_host(Duration::from_secs(3600));

        // wrong token: the door is shut
        assert!(Client::connect(port, "nope", Arc::new(|_| {})).is_err());

        let (tx, rx) = channel::<Value>();
        let tx = Mutex::new(tx);
        let a = Client::connect(port, &token, Arc::new(move |v| {
            let _ = tx.lock().send(v);
        }))
        .unwrap();
        let req = SpawnRequest {
            id: "t1".into(),
            shell: Some("cmd".into()),
            cwd: None,
            cols: Some(100),
            rows: Some(30),
            init_cmd: None,
            resume_offset: None,
            resume_generation: None,
            startup_script: None,
            env: None,
        };
        let info = a.spawn(&req).unwrap();
        assert!(!info.reattached);
        assert!(!info.generation.is_empty());
        assert_eq!((info.cols, info.rows), (100, 30));
        a.write("t1", "echo maquina_uno\r").unwrap();
        assert!(collect(&rx, "t1", "maquina_uno", 10), "no output from the shell");
        assert_eq!(a.list().unwrap().len(), 1);
        drop(a); // the "app" closes
        std::thread::sleep(Duration::from_millis(300));

        // a new "app" instance finds the same shell, with its output
        let (tx2, rx2) = channel::<Value>();
        let tx2 = Mutex::new(tx2);
        let b = Client::connect(port, &token, Arc::new(move |v| {
            let _ = tx2.lock().send(v);
        }))
        .unwrap();
        let again = b.spawn(&SpawnRequest { cols: Some(70), rows: Some(20), ..req.clone() }).unwrap();
        assert!(again.reattached, "the shell should have survived");
        assert_eq!(again.generation, info.generation);
        assert_eq!((again.cols, again.rows), (100, 30), "attach must not resize before replay");
        assert!(again.backlog.contains("maquina_uno"));
        let resumed = b.spawn(&SpawnRequest {
            resume_offset: Some(again.backlog_end),
            resume_generation: Some(again.generation.clone()),
            ..req.clone()
        }).unwrap();
        assert_eq!(resumed.backlog, "");
        let stale = b.spawn(&SpawnRequest {
            resume_offset: Some(u64::MAX),
            resume_generation: Some("old-process".into()),
            ..req.clone()
        }).unwrap();
        assert!(stale.backlog.contains("maquina_uno"));
        b.write("t1", "echo maquina_dos\r").unwrap();
        assert!(collect(&rx2, "t1", "maquina_dos", 10));
        assert!(b.read("t1").unwrap().unwrap().contains("maquina_dos"));
        b.resize("t1", 120, 40).unwrap();

        b.kill("t1").unwrap();
        assert!(b.list().unwrap().is_empty());
        assert!(b.write("t1", "x").is_err());
        let restarted = b.spawn(&req).unwrap();
        assert_ne!(restarted.generation, info.generation);
        b.kill("t1").unwrap();
    }

    #[test]
    fn host_reports_a_shell_that_exits() {
        let (port, token) = start_host(Duration::from_secs(3600));
        let (tx, rx) = channel::<Value>();
        let tx = Mutex::new(tx);
        let c = Client::connect(port, &token, Arc::new(move |v| {
            let _ = tx.lock().send(v);
        }))
        .unwrap();
        c.spawn(&SpawnRequest { id: "t2".into(), shell: Some("cmd".into()), ..Default::default() }).unwrap();
        c.write("t2", "exit\r").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut exited = false;
        while Instant::now() < deadline && !exited {
            if let Ok(v) = rx.recv_timeout(Duration::from_millis(200)) {
                exited = v["ev"] == "exit" && v["id"] == "t2";
            }
        }
        assert!(exited, "exit event never arrived");
    }

    #[test]
    #[cfg(windows)]
    fn powershell_startup_is_installed_without_typing_into_the_prompt() {
        let (port, token) = start_host(Duration::from_secs(3600));
        let (tx, rx) = channel::<Value>();
        let tx = Mutex::new(tx);
        let client = Client::connect(port, &token, Arc::new(move |v| {
            let _ = tx.lock().send(v);
        })).unwrap();
        let req = SpawnRequest {
            id: "startup".into(), shell: Some("powershell".into()),
            startup_script: Some("[Console]::Write('maquina_bootstrapped'); function global:prompt { 'BOOT> ' }".into()),
            ..Default::default()
        };
        let info = client.spawn(&req).unwrap();
        assert!(info.startup_script_applied);
        assert!(collect(&rx, "startup", "BOOT>", 15));
        let output = client.read("startup").unwrap().unwrap();
        assert!(output.contains("maquina_bootstrapped"));
        assert!(!output.contains("[Console]::Write"));
        let reattached = client.spawn(&SpawnRequest {
            startup_script: Some("throw 'must not run twice'".into()),
            ..req
        }).unwrap();
        assert!(reattached.reattached && reattached.startup_script_applied);
        client.kill("startup").unwrap();
    }

    /// The POSIX twin of the PowerShell test: "the app's Windows shell names" (or no shell at all)
    /// open the user's own shell on Linux, and the startup script runs through it.
    #[test]
    #[cfg(not(windows))]
    fn shell_startup_is_installed_without_typing_into_the_prompt() {
        let (port, token) = start_host(Duration::from_secs(3600));
        let (tx, rx) = channel::<Value>();
        let tx = Mutex::new(tx);
        let client = Client::connect(port, &token, Arc::new(move |v| {
            let _ = tx.lock().send(v);
        })).unwrap();
        let req = SpawnRequest {
            id: "startup".into(), shell: None,
            startup_script: Some("echo maquina_bootstrapped".into()),
            ..Default::default()
        };
        let info = client.spawn(&req).unwrap();
        assert!(info.startup_script_applied);
        assert!(collect(&rx, "startup", "maquina_bootstrapped", 15));
        let output = client.read("startup").unwrap().unwrap();
        assert!(output.contains("maquina_bootstrapped"));
        assert!(!output.contains("echo maquina_bootstrapped"));
        let reattached = client.spawn(&SpawnRequest {
            startup_script: Some("echo must_not_run_twice".into()),
            ..req
        }).unwrap();
        assert!(reattached.reattached && reattached.startup_script_applied);
        client.kill("startup").unwrap();
    }

    #[test]
    fn a_client_that_stops_reading_is_disconnected_instead_of_skipped() {
        use std::io::Read;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (server_side, _) = listener.accept().unwrap();
        let outbox = Outbox::start(server_side).unwrap();
        let line = vec![b'x'; 64 * 1024];
        let mut sent = 0usize;
        while outbox.send(&line) {
            sent += line.len();
            assert!(sent < 512 * 1024 * 1024, "a peer that never reads must not be queued for without bound");
        }
        assert!(!outbox.send(b"later
"), "a dropped client stays dropped");
        // the peer sees its connection end (after whatever already reached its socket)
        peer.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut buf = vec![0u8; 1024 * 1024];
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            assert!(Instant::now() < deadline, "the connection was never closed");
            match peer.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    }

    #[test]
    fn the_app_notices_a_lost_connection_but_not_its_own_hang_up() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for (round, stream) in listener.incoming().enumerate() {
                let Ok(stream) = stream else { continue };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut auth = String::new();
                reader.read_line(&mut auth).unwrap();
                let mut w = stream;
                writeln!(w, "{}", json!({ "hello": true, "protocol": PROTOCOL })).unwrap();
                if round == 0 {
                    std::thread::sleep(Duration::from_millis(200));
                    let _ = w.shutdown(std::net::Shutdown::Both); // the host goes away
                } else {
                    std::thread::sleep(Duration::from_secs(5)); // keeps the second one open
                }
            }
        });
        let (tx, rx) = mpsc::channel::<u64>();
        let lost = tx.clone();
        let first = Client::connect_with(port, "t", Arc::new(|_| {}), Box::new(move |serial| { let _ = lost.send(serial); })).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).ok(), Some(first.serial));
        assert!(!first.is_alive());

        let second = Client::connect_with(port, "t", Arc::new(|_| {}), Box::new(move |serial| { let _ = tx.send(serial); })).unwrap();
        drop(second); // the app closing on purpose
        assert!(rx.recv_timeout(Duration::from_millis(800)).is_err(), "an intended hang-up is not a loss");
    }

    #[test]
    fn idle_host_with_no_shells_and_no_clients_stops() {
        let (port, token) = start_host(Duration::from_millis(600));
        // connect once, then leave
        drop(Client::connect(port, &token, Arc::new(|_| {})).unwrap());
        std::thread::sleep(Duration::from_millis(2500));
        assert!(Client::connect(port, &token, Arc::new(|_| {})).is_err(), "idle host should have exited");
    }
}
