use crate::mirror_window::MirrorPlacement;
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use tauri::{AppHandle, State, Window};

#[derive(Debug, PartialEq, Serialize)]
pub struct Device {
    pub(crate) serial: String,
    pub(crate) state: String,
    model: String,
}

/// Where Maquina keeps the tools it downloads itself (scrcpy), set once at start-up.
pub static TOOLS_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub(crate) fn parse_devices(text: &str) -> Vec<Device> {
    text.lines()
        .filter_map(|line| {
            let mut parts = line.split_ascii_whitespace();
            let serial = parts.next()?;
            let state = parts.next()?;
            if !line.contains('\t') || !valid_serial(serial) {
                return None;
            }
            let model = parts
                .find_map(|field| field.strip_prefix("model:"))
                .unwrap_or("");
            Some(Device {
                serial: serial.into(),
                state: state.into(),
                model: model.replace('_', " "),
            })
        })
        .collect()
}

pub(crate) fn valid_serial(serial: &str) -> bool {
    !serial.is_empty()
        && serial.len() <= 240
        && !serial.starts_with('-')
        && serial
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-:[]".contains(&c))
}

fn find_on_path(binary: &str) -> Option<PathBuf> {
    std::env::var_os("PATH")
        .into_iter()
        .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(binary))
        .find(|path| path.is_file())
}

pub(crate) fn program_name(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.into()
    }
}

/// Android SDK folders that hold an emulator or platform tools (Android Studio's default first).
pub(crate) fn sdk_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
        .iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .chain(std::env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("Android/Sdk")))
        .filter(|path| path.is_absolute() && path.is_dir())
        .collect();
    roots.dedup();
    roots
}

pub(crate) fn find_scrcpy() -> Option<PathBuf> {
    let name = program_name("scrcpy");
    let custom = std::env::var_os("MAQUINA_SCRCPY_PATH")
        .map(PathBuf::from)
        .map(|path| {
            if path.is_dir() {
                path.join(&name)
            } else {
                path
            }
        })
        .filter(|path| path.is_absolute() && path.is_file());
    custom.or_else(|| find_on_path(&name)).or_else(|| {
        let candidates = [
            TOOLS_DIR.get().map(|dir| dir.join("scrcpy")),
            std::env::var_os("ProgramFiles").map(|p| PathBuf::from(p).join("scrcpy")),
            std::env::var_os("LOCALAPPDATA")
                .map(|p| PathBuf::from(p).join("Microsoft/WinGet/Links")),
            std::env::var_os("USERPROFILE")
                .map(|p| PathBuf::from(p).join("scoop/apps/scrcpy/current")),
        ];
        candidates
            .into_iter()
            .flatten()
            .map(|path| path.join(&name))
            .find(|path| path.is_file())
    })
}

/// The SDK's ADB comes first: it is the one Android Studio and the emulator use, and two ADB versions on the same
/// machine keep restarting each other's server (dropping every connection).
pub(crate) fn find_adb(scrcpy: Option<&Path>) -> Option<PathBuf> {
    let name = program_name("adb");
    let bundled = scrcpy
        .and_then(|path| path.canonicalize().ok())
        .map(|path| path.with_file_name(&name));
    sdk_roots()
        .into_iter()
        .map(|root| root.join("platform-tools").join(&name))
        .find(|path| path.is_file())
        .or_else(|| bundled.filter(|path| path.is_file()))
        .or_else(|| find_on_path(&name))
}

pub(crate) fn command(path: &Path) -> Command {
    let mut process = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x08000000);
    }
    if let Some(dir) = path.parent() {
        process.current_dir(dir);
    }
    process.stdin(Stdio::null());
    process
}

/// Ties a helper process (scrcpy) to Maquina: Windows closes it when Maquina's process ends, also when Maquina
/// crashes or a development build restarts. Before this, such copies kept running on their own, each holding a
/// display of the Android device.
pub(crate) fn close_with_maquina(child: &Child) {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use std::sync::OnceLock;
        use windows::Win32::{
            Foundation::HANDLE,
            System::JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
        };
        static JOB: OnceLock<Option<isize>> = OnceLock::new();
        let job = JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(None, None).ok()?;
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .ok()?;
            // the handle stays open for Maquina's whole life: closing it is what closes the helpers
            Some(job.0 as isize)
        });
        if let Some(job) = job {
            unsafe {
                let _ = AssignProcessToJobObject(HANDLE(*job as *mut _), HANDLE(child.as_raw_handle()));
            }
        }
    }
    #[cfg(not(windows))]
    let _ = child;
}

/// Options of the scrcpy found on this computer (it may be an older copy on the PATH), read once from its help.
pub(crate) fn scrcpy_supports(scrcpy: &Path, option: &str) -> bool {
    static HELP: Mutex<Option<(PathBuf, String)>> = Mutex::new(None);
    let mut cache = HELP.lock();
    if cache.as_ref().is_none_or(|(path, _)| path != scrcpy) {
        let help = command(scrcpy)
            .arg("--help")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .map(|out| String::from_utf8_lossy(&out.stdout).to_string())
            .unwrap_or_default();
        *cache = Some((scrcpy.to_path_buf(), help));
    }
    cache.as_ref().is_some_and(|(_, help)| help.contains(option))
}

pub(crate) fn adb_output(path: &Path, args: &[&str], limit: u64) -> Result<Vec<u8>, String> {
    let mut child = command(path)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("No se pudo ejecutar ADB: {err}"))?;
    let output = child.stdout.take().ok_or("ADB no devolvió su salida.")?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        output
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let deadline = Instant::now() + Duration::from_secs(8);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("ADB no respondió. Comprueba la conexión del teléfono.".into());
            }
        }
    };
    let bytes = reader
        .join()
        .map_err(|_| "No se pudo leer la salida de ADB.")?
        .map_err(|err| err.to_string())?;
    if !status.success() {
        return Err("ADB no pudo comunicarse con el teléfono.".into());
    }
    if bytes.len() as u64 > limit {
        return Err("La captura del teléfono es demasiado grande.".into());
    }
    Ok(bytes)
}

#[derive(Serialize)]
pub struct Discovery {
    scrcpy: bool,
    adb: bool,
    devices: Vec<Device>,
}

#[tauri::command]
pub async fn android_mirror_discover() -> Result<Discovery, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let scrcpy = find_scrcpy();
        let adb = find_adb(scrcpy.as_deref());
        let devices = match &adb {
            Some(path) => parse_devices(&String::from_utf8_lossy(&adb_output(
                path,
                &["devices", "-l"],
                128 * 1024,
            )?)),
            None => Vec::new(),
        };
        Ok(Discovery {
            scrcpy: scrcpy.is_some(),
            adb: adb.is_some(),
            devices,
        })
    })
    .await
    .map_err(|err| err.to_string())?
}

struct Session {
    child: Child,
    title: String,
    serial: String,
    adb: PathBuf,
    window_label: String,
    hwnd: Option<isize>,
    original_style: usize,
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
pub struct AndroidMirror(Mutex<HashMap<String, Session>>);

impl AndroidMirror {
    pub fn shutdown(&self) {
        if let Some(mut sessions) = self.0.try_lock_for(crate::mirror_window::CLOSING_WAIT) {
            sessions.clear();
        }
    }
}

#[derive(Serialize)]
pub struct AndroidStatus {
    state: &'static str,
    serial: Option<String>,
    error: Option<&'static str>,
}

#[tauri::command]
pub async fn android_mirror_start(
    window: Window,
    state: State<'_, AndroidMirror>,
    owner: String,
    serial: String,
) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("La duplicación integrada de Android requiere Windows.".into());
    }
    if !valid_serial(&serial) || owner.is_empty() || owner.len() > 128 {
        return Err("Dispositivo de Android no válido.".into());
    }
    let scrcpy = find_scrcpy().ok_or("No se encontró scrcpy.")?;
    let adb = find_adb(Some(&scrcpy))
        .ok_or("No se encontró ADB. Instala el paquete completo de scrcpy.")?;
    let mut sessions = state.0.lock();
    if let Some(session) = sessions.get(&owner) {
        if session.window_label != window.label() {
            return Err("La sesión está abierta en otra ventana.".into());
        }
    }
    if sessions
        .iter()
        .any(|(id, session)| *id != owner && session.serial == serial)
    {
        return Err("Ese teléfono ya se está duplicando en otro panel de Maquina.".into());
    }
    sessions.remove(&owner);
    let title = format!(
        "Maquina · Android · {}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    let mut args = vec![
        "--serial",
        &serial,
        "--window-title",
        &title,
        "--no-control",
        "--no-audio",
        "--max-fps",
        "60",
        "--window-width",
        "440",
    ];
    // newer scrcpy paints the bars around the picture dark gray; the widget reads black bars to take the phone's shape
    if scrcpy_supports(&scrcpy, "--background-color") {
        args.push("--background-color=#000000");
    }
    let child = command(&scrcpy)
        .env("ADB", &adb)
        .args(&args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("No se pudo iniciar scrcpy: {err}"))?;
    close_with_maquina(&child);
    sessions.insert(
        owner,
        Session {
            child,
            title,
            serial,
            adb,
            hwnd: None,
            original_style: 0,
            window_label: window.label().into(),
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn android_mirror_sync(
    window: Window,
    state: State<'_, AndroidMirror>,
    owner: String,
    placement: MirrorPlacement,
) -> Result<AndroidStatus, String> {
    #[cfg(windows)]
    let host = crate::mirror_window::Host::of(&window)?;
    let mut sessions = state.0.lock();
    let Some(session) = sessions
        .get_mut(&owner)
        .filter(|s| s.window_label == window.label())
    else {
        return Ok(AndroidStatus {
            state: "idle",
            serial: None,
            error: None,
        });
    };
    if session
        .child
        .try_wait()
        .map_err(|err| err.to_string())?
        .is_some()
    {
        let serial = session.serial.clone();
        let error = if session.hwnd.is_some() {
            "Se interrumpió la duplicación de Android."
        } else {
            "scrcpy no pudo iniciar el video. Comprueba la conexión y la autorización USB."
        };
        sessions.remove(&owner);
        return Ok(AndroidStatus {
            state: "disconnected",
            serial: Some(serial),
            error: Some(error),
        });
    }
    #[cfg(windows)]
    {
        let pid = session.child.id();
        if !session
            .hwnd
            .is_some_and(|hwnd| crate::mirror_window::valid_window(hwnd, pid))
        {
            session.hwnd = crate::mirror_window::find_process_window(pid, &session.title);
            session.original_style = 0;
        }
        if let Some(hwnd) = session.hwnd {
            crate::mirror_window::present(&host, hwnd, &mut session.original_style, &placement)?;
        }
    }
    Ok(AndroidStatus {
        state: if session.hwnd.is_some() {
            "streaming"
        } else {
            "connecting"
        },
        serial: Some(session.serial.clone()),
        error: None,
    })
}

#[tauri::command]
pub async fn android_mirror_stop(
    window: Window,
    state: State<'_, AndroidMirror>,
    owner: String,
) -> Result<(), String> {
    let mut sessions = state.0.lock();
    if sessions
        .get(&owner)
        .is_some_and(|s| s.window_label == window.label())
    {
        sessions.remove(&owner);
    }
    Ok(())
}

#[tauri::command]
pub async fn android_mirror_capture(
    app: AppHandle,
    window: Window,
    state: State<'_, AndroidMirror>,
    owner: String,
) -> Result<String, String> {
    let (adb, serial) = {
        let mut sessions = state.0.lock();
        let session = sessions
            .get_mut(&owner)
            .filter(|s| s.window_label == window.label())
            .ok_or("Conecta un Android antes de capturar.")?;
        if session.hwnd.is_none()
            || session
                .child
                .try_wait()
                .map_err(|err| err.to_string())?
                .is_some()
        {
            return Err("Espera a que aparezca la pantalla del teléfono.".into());
        }
        (session.adb.clone(), session.serial.clone())
    };
    tauri::async_runtime::spawn_blocking(move || {
        let png = adb_output(
            &adb,
            &["-s", &serial, "exec-out", "screencap", "-p"],
            25 * 1024 * 1024,
        )?;
        crate::note_images::save(&app, &png)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_usb_authorization_and_wireless_devices() {
        let devices = parse_devices("List of devices attached\r\nA4B\tunauthorized usb:1\r\nphone._adb-tls-connect._tcp\tdevice model:Pixel_9 transport_id:2\r\nA5C\toffline\r\n");
        assert_eq!(devices.len(), 3);
        assert_eq!(devices[0].state, "unauthorized");
        assert_eq!(devices[1].model, "Pixel 9");
        assert_eq!(devices[2].state, "offline");
        assert!(valid_serial("192.168.0.10:5555"));
        assert!(!valid_serial("--tcpip"));
        assert!(!valid_serial("serial with space"));
    }
}
