use std::{collections::HashMap, sync::Arc};

/// What the frontend hears while a Linux app opens: progress text, its real name and its icon.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub enum LinuxAppEvent {
    Status(String),
    Name(String),
    Icon(String),
}

#[derive(Clone, Default)]
pub struct AppImageSessions(Arc<parking_lot::Mutex<HashMap<String, SessionSlot>>>);

type SessionSlot = Arc<parking_lot::Mutex<Option<Session>>>;

#[cfg(windows)]
use windows_sessions::Session;
#[cfg(not(windows))]
type Session = ();

#[cfg(windows)]
mod windows_sessions {
    use super::{AppImageSessions, LinuxAppEvent};
    use parking_lot::Mutex;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        os::windows::process::CommandExt,
        path::{Path, PathBuf},
        process::{Child, ChildStdin, Command, Stdio},
        sync::Arc,
    };
    use tauri::ipc::{Channel, Response};

    const SCRIPT: &str = include_str!("appimage_canvas.py");

    fn command(distro: &str, session: &str, mode: &str, root: bool) -> Result<Command, String> {
        let wsl = PathBuf::from(
            std::env::var_os("SystemRoot").ok_or("No se encontró la ruta de Windows.")?,
        )
        .join("System32/wsl.exe");
        let inherited = std::env::var("WSLENV").unwrap_or_default();
        let variables = ["SCRIPT", "SESSION", "MODE", "PATH", "ARCH", "KIND", "PREPARED", "LIBS"]
            .map(|name| format!("MAQUINA_APPIMAGE_{name}/u"));
        let shared = std::iter::once(inherited.as_str())
            .chain(variables.iter().map(String::as_str))
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(":");
        let mut cmd = Command::new(wsl);
        cmd.args(["--distribution", distro]);
        if root {
            // Installing a package needs root inside the distribution; WSL grants it without a password.
            cmd.args(["--user", "root"]);
        }
        cmd.args([
            "--exec",
            "/usr/bin/python3",
            "-c",
            "exec(__import__('os').environ['MAQUINA_APPIMAGE_SCRIPT'])",
        ])
        .env("WSLENV", shared)
        .env("MAQUINA_APPIMAGE_SCRIPT", SCRIPT)
        .env("MAQUINA_APPIMAGE_SESSION", session)
        .env("MAQUINA_APPIMAGE_MODE", mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .creation_flags(0x08000000);
        Ok(cmd)
    }

    pub(super) struct Session {
        distro: String,
        id: String,
        child: Option<Child>,
        connection: Option<Connection>,
        icon: Arc<Mutex<Option<String>>>,
        name: Option<String>,
    }

    impl Drop for Session {
        fn drop(&mut self) {
            self.connection.take();
            if let Some(mut child) = self.child.take() {
                // EOF asks the supervisor to shut down its app and private display.
                child.stdin.take();
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
            }
        }
    }

    struct Connection {
        id: String,
        input: Arc<Mutex<Option<ChildStdin>>>,
    }

    impl Drop for Connection {
        fn drop(&mut self) {
            self.input.lock().take();
        }
    }

    impl AppImageSessions {
        fn session_slot(&self, owner: &str) -> Option<super::SessionSlot> {
            self.0.lock().get(owner).cloned()
        }

        pub(super) fn launch(
            &self,
            owner: String,
            path: String,
            distro: String,
            events: Option<Channel<LinuxAppEvent>>,
        ) -> Result<(), String> {
            if !crate::pty::valid_distro(&distro) || distro.starts_with('-') {
                return Err("Elige una distribución de WSL válida.".into());
            }
            let app = crate::app_images::validate_linux_app(Path::new(&path))?;
            let send = |event: LinuxAppEvent| {
                if let Some(channel) = &events {
                    let _ = channel.send(event);
                }
            };
            let slot = self.0.lock().entry(owner).or_default().clone();
            let mut current = slot.lock();
            if let Some(session) = current.as_mut() {
                let child = session.child.as_mut().expect("running Linux app supervisor");
                if child.try_wait().map_err(|err| err.to_string())?.is_none() {
                    if let Some(name) = &session.name {
                        send(LinuxAppEvent::Name(name.clone()));
                    }
                    if let Some(icon) = session.icon.lock().clone() {
                        send(LinuxAppEvent::Icon(icon));
                    }
                    return Ok(());
                }
            }
            current.take();
            let prepared = if app.installs() {
                let lines = run_once(&distro, "prepare", &path, app.kind, true, &send, &[])?;
                lines
                    .iter()
                    .find_map(|line| line.strip_prefix("MAQUINA_APPIMAGE_PREPARED "))
                    .ok_or("La distribución no confirmó la instalación del paquete.")?
                    .to_owned()
            } else {
                String::new()
            };
            let mut installed_libraries = false;
            let (id, child, mut output, mut line, name) = loop {
                let id = uuid::Uuid::new_v4().simple().to_string();
                let mut child = command(&distro, &id, "launch", false)?
                    .env("MAQUINA_APPIMAGE_PATH", &path)
                    .env("MAQUINA_APPIMAGE_ARCH", app.arch)
                    .env("MAQUINA_APPIMAGE_KIND", app.kind)
                    .env("MAQUINA_APPIMAGE_PREPARED", &prepared)
                    .stderr(Stdio::piped())
                    .spawn()
                    .map_err(|err| format!("No se pudo iniciar WSL: {err}"))?;
                let mut output =
                    BufReader::new(child.stdout.take().expect("piped Linux app stdout"));
                let mut line = String::new();
                let mut name = None;
                let mut missing = None;
                let ready = loop {
                    line.clear();
                    let read = output.read_line(&mut line);
                    let text = line.trim_end();
                    if text == "MAQUINA_APPIMAGE_READY" {
                        break true;
                    }
                    if matches!(read, Ok(0) | Err(_)) {
                        break false;
                    }
                    if let Some(status) = text.strip_prefix("MAQUINA_APPIMAGE_STATUS ") {
                        send(LinuxAppEvent::Status(status.to_owned()));
                    } else if let Some(value) = text.strip_prefix("MAQUINA_APPIMAGE_NAME ") {
                        name = Some(value.to_owned());
                        send(LinuxAppEvent::Name(value.to_owned()));
                    } else if let Some(names) = text.strip_prefix("MAQUINA_APPIMAGE_MISSING ") {
                        missing = Some(names.to_owned());
                    }
                };
                if ready {
                    break (id, child, output, line, name);
                }
                child.stdin.take();
                let detail = child.wait_with_output().map_err(|err| err.to_string())?;
                if let (Some(libraries), false) = (missing, installed_libraries) {
                    // Packages often leave out libraries that desktop systems always have (sound, keyrings…).
                    installed_libraries = true;
                    run_once(
                        &distro,
                        "libraries",
                        &path,
                        app.kind,
                        true,
                        &send,
                        &[("MAQUINA_APPIMAGE_LIBS", &libraries)],
                    )?;
                    continue;
                }
                let error = crate::app_images::decode_output(&detail.stderr);
                let error = error.trim();
                return Err(format!(
                    "No se pudo abrir la aplicación de Linux: {}",
                    if error.is_empty() {
                        "la distribución se cerró sin explicar el motivo."
                    } else {
                        error
                    }
                ));
            };
            let icon = Arc::new(Mutex::new(None));
            let cached_icon = icon.clone();
            // The app is ready to connect. Read its bundled icon separately from that readiness signal.
            std::thread::spawn(move || {
                line.clear();
                if output.read_line(&mut line).is_ok() {
                    if let Some(value) = line.trim_end().strip_prefix("MAQUINA_APPIMAGE_ICON ") {
                        if value.len() <= 524_320
                            && (value.starts_with("data:image/png;base64,")
                                || value.starts_with("data:image/svg+xml;base64,"))
                        {
                            *cached_icon.lock() = Some(value.to_owned());
                            if let Some(channel) = events {
                                let _ = channel.send(LinuxAppEvent::Icon(value.to_owned()));
                            }
                        }
                    }
                }
            });
            *current = Some(Session {
                distro,
                id,
                child: Some(child),
                connection: None,
                icon,
                name,
            });
            Ok(())
        }

        pub(super) fn attach(
            &self,
            owner: String,
            id: String,
            data: Channel<Response>,
        ) -> Result<bool, String> {
            let Some(slot) = self.session_slot(&owner) else {
                return Ok(false);
            };
            let mut current = slot.lock();
            let Some(session) = current.as_mut() else {
                return Ok(false);
            };
            let Some(launcher) = session.child.as_mut() else {
                return Ok(false);
            };
            if launcher
                .try_wait()
                .map_err(|err| err.to_string())?
                .is_some()
            {
                current.take();
                return Ok(false);
            }
            session.connection.take();
            let mut child = command(&session.distro, &session.id, "attach", false)?
                .stderr(Stdio::null())
                .spawn()
                .map_err(|err| err.to_string())?;
            let input = Arc::new(Mutex::new(child.stdin.take()));
            session.connection = Some(Connection {
                id,
                input: input.clone(),
            });
            let mut stdout = child
                .stdout
                .take()
                .expect("piped AppImage connection stdout");
            std::thread::spawn(move || {
                let mut buffer = [0; 48 * 1024];
                while let Ok(len) = stdout.read(&mut buffer) {
                    if len == 0 || data.send(Response::new(buffer[..len].to_vec())).is_err() {
                        break;
                    }
                }
                input.lock().take();
                let _ = data.send(Response::new(Vec::<u8>::new()));
                let _ = child.wait();
            });
            Ok(true)
        }

        pub(super) fn write(&self, owner: &str, id: &str, bytes: &[u8]) -> Result<(), String> {
            if bytes.len() > 65536 {
                return Err("La entrada de la aplicación es demasiado grande.".into());
            }
            let input = self.session_slot(owner).and_then(|slot| {
                slot.lock()
                    .as_ref()
                    .and_then(|session| session.connection.as_ref())
                    .filter(|connection| connection.id == id)
                    .map(|connection| connection.input.clone())
            });
            if let Some(input) = input {
                if let Some(pipe) = input.lock().as_mut() {
                    pipe.write_all(bytes).map_err(|err| err.to_string())?;
                }
            }
            Ok(())
        }

        pub(super) fn disconnect(&self, owner: &str, id: &str) {
            let Some(slot) = self.session_slot(owner) else {
                return;
            };
            if let Some(session) = slot.lock().as_mut() {
                if session
                    .connection
                    .as_ref()
                    .is_some_and(|connection| connection.id == id)
                {
                    session.connection.take();
                }
            };
        }
    }

    /// Runs one short supervisor mode to the end and returns its protocol lines. Progress goes to `send`.
    fn run_once(
        distro: &str,
        mode: &str,
        path: &str,
        kind: &str,
        root: bool,
        send: &dyn Fn(LinuxAppEvent),
        extra: &[(&str, &str)],
    ) -> Result<Vec<String>, String> {
        let mut child = command(distro, "0", mode, root)?;
        child
            .env("MAQUINA_APPIMAGE_PATH", path)
            .env("MAQUINA_APPIMAGE_KIND", kind)
            .envs(extra.iter().copied());
        let mut child = child
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| format!("No se pudo iniciar WSL: {err}"))?;
        let mut stderr = child.stderr.take().expect("piped supervisor stderr");
        let errors = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = stderr.read_to_end(&mut bytes);
            bytes
        });
        let mut lines = Vec::new();
        for line in BufReader::new(child.stdout.take().expect("piped supervisor stdout")).lines() {
            let Ok(line) = line else { break };
            if let Some(status) = line.strip_prefix("MAQUINA_APPIMAGE_STATUS ") {
                send(LinuxAppEvent::Status(status.to_owned()));
            } else if line.starts_with("MAQUINA_APPIMAGE_") {
                lines.push(line);
            }
        }
        let status = child.wait().map_err(|err| err.to_string())?;
        let error = crate::app_images::decode_output(&errors.join().unwrap_or_default());
        if !status.success() {
            let error = error.trim();
            return Err(if error.is_empty() {
                format!("La distribución {distro} no pudo preparar la aplicación.")
            } else {
                error.to_owned()
            });
        }
        Ok(lines)
    }

    /// Removes what opening this file left in the distribution: the installed package and any private extraction.
    pub(super) fn uninstall(path: String, distro: String) -> Result<Option<String>, String> {
        if !crate::pty::valid_distro(&distro) || distro.starts_with('-') {
            return Err("Elige una distribución de WSL válida.".into());
        }
        let app = crate::app_images::validate_linux_app(Path::new(&path))?;
        let mut removed = None;
        if app.installs() {
            let lines = run_once(&distro, "uninstall", &path, app.kind, true, &|_| {}, &[])?;
            removed = lines
                .iter()
                .find_map(|line| line.strip_prefix("MAQUINA_APPIMAGE_REMOVED "))
                .map(str::to_owned);
        }
        if app.kind != "appimage" {
            let lines = run_once(&distro, "forget", &path, app.kind, false, &|_| {}, &[])?;
            if removed.is_none() && lines.iter().any(|line| line.starts_with("MAQUINA_APPIMAGE_REMOVED")) {
                removed = Some(String::new());
            }
        }
        Ok(removed)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        #[ignore = "Opens a private X11 session. Set MAQUINA_TEST_APPIMAGE to its Windows path."]
        fn opens_real_canvas_appimage() {
            let sessions = AppImageSessions::default();
            let path = std::env::var("MAQUINA_TEST_APPIMAGE").expect("path to an AppImage");
            sessions
                .launch("test".into(), path, "Ubuntu".into(), None)
                .unwrap();
            let slot = sessions.session_slot("test").unwrap();
            let guard = slot.lock();
            let session = guard.as_ref().unwrap();
            let mut client = command(&session.distro, &session.id, "attach", false)
                .unwrap()
                .spawn()
                .unwrap();
            let mut version = [0; 12];
            client
                .stdout
                .take()
                .unwrap()
                .read_exact(&mut version)
                .unwrap();
            assert_eq!(&version, b"RFB 003.008\n");
            client.stdin.take();
            assert!(client.wait().unwrap().success());
        }
    }
}

#[tauri::command]
pub async fn appimage_launch(
    state: tauri::State<'_, AppImageSessions>,
    owner: String,
    path: String,
    distro: String,
    on_event: tauri::ipc::Channel<LinuxAppEvent>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let sessions = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            sessions.launch(owner, path, distro, Some(on_event))
        })
        .await
        .map_err(|err| err.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (state, owner, path, distro, on_event);
        Err("Las aplicaciones de Linux requieren Windows con WSL 2.".into())
    }
}

/// Uninstalls the package a file installed (or deletes its private extraction). Returns the package name,
/// an empty name when only extracted files were deleted, or nothing when there was nothing to remove.
#[tauri::command]
pub async fn appimage_uninstall(path: String, distro: String) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || windows_sessions::uninstall(path, distro))
            .await
            .map_err(|err| err.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (path, distro);
        Err("Las aplicaciones de Linux requieren Windows con WSL 2.".into())
    }
}

#[tauri::command]
pub async fn appimage_attach(
    state: tauri::State<'_, AppImageSessions>,
    owner: String,
    connection: String,
    on_data: tauri::ipc::Channel<tauri::ipc::Response>,
) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let sessions = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || sessions.attach(owner, connection, on_data))
            .await
            .map_err(|err| err.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (state, owner, connection, on_data);
        Ok(false)
    }
}

#[tauri::command]
pub async fn appimage_write(
    state: tauri::State<'_, AppImageSessions>,
    owner: String,
    connection: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let sessions = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || sessions.write(&owner, &connection, &bytes))
            .await
            .map_err(|err| err.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (state, owner, connection, bytes);
        Ok(())
    }
}

#[tauri::command]
pub async fn appimage_disconnect(
    state: tauri::State<'_, AppImageSessions>,
    owner: String,
    connection: String,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let sessions = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || sessions.disconnect(&owner, &connection))
            .await
            .map_err(|err| err.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = (state, owner, connection);
    Ok(())
}

#[tauri::command]
pub async fn appimage_close(
    state: tauri::State<'_, AppImageSessions>,
    owner: String,
) -> Result<(), String> {
    let sessions = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        sessions.0.lock().remove(&owner);
    })
    .await
    .map_err(|err| err.to_string())?;
    Ok(())
}
