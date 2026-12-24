//! Portable installer for Maquina: one executable that carries Maquina inside, asks where to put it and installs
//! it there (executable, shortcuts and an entry in Windows' installed apps). Nothing is unpacked anywhere else.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

#[path = "../../../src-tauri/src/install_components.rs"]
mod install_components;
use install_components::InstallComponents;

/// Maquina's executable, compressed by build.rs.
const PAYLOAD: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/maquina.exe.zst"));
const VERSION: &str = env!("MAQUINA_VERSION");
const EXE: &str = "maquina.exe";
const UNINSTALL_ROOT: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn payload_size() -> u64 {
    env!("MAQUINA_PAYLOAD_SIZE").parse().unwrap_or(0)
}

// ------------------------------------------------------------------------------------------------ paths

fn normalized(path: &Path) -> String {
    let text = path.to_string_lossy().replace('/', "\\");
    text.trim_start_matches(r"\\?\").trim_end_matches('\\').to_lowercase()
}

fn same_path(a: &Path, b: &Path) -> bool {
    normalized(a) == normalized(b)
}

/// The executable inside an install folder typed or picked in the window; `None` for a relative path.
fn target_exe(dir: &str) -> Option<PathBuf> {
    let dir = PathBuf::from(dir.trim());
    dir.is_absolute().then(|| dir.join(EXE))
}

/// Where Maquina is already installed (by this installer or the previous setup program).
fn existing_location() -> Option<PathBuf> {
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey(format!(r"{UNINSTALL_ROOT}\Maquina")).ok()?;
    let location: String = key.get_value("InstallLocation").ok()?;
    let dir = PathBuf::from(location.trim().trim_matches('"'));
    dir.join(EXE).is_file().then_some(dir)
}

fn default_target() -> PathBuf {
    existing_location().unwrap_or_else(|| {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join("Maquina")
    })
}

/// Processes running Maquina from exactly this executable.
fn running_from(exe: &Path) -> Vec<u32> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_exe(UpdateKind::Always),
    );
    system
        .processes()
        .iter()
        .filter(|(_, process)| process.exe().is_some_and(|path| same_path(path, exe)))
        .map(|(pid, _)| pid.as_u32())
        .collect()
}

// --------------------------------------------------------------------------------------------- commands

#[derive(Serialize)]
struct Info {
    version: &'static str,
    size: u64,
    target: String,
}

#[tauri::command]
fn info() -> Info {
    Info { version: VERSION, size: payload_size(), target: default_target().display().to_string() }
}

#[derive(Serialize, Default)]
struct Status {
    valid: bool,
    existing: bool,
    running: usize,
    components: InstallComponents,
}

#[tauri::command]
async fn status(dir: String) -> Status {
    tauri::async_runtime::spawn_blocking(move || match target_exe(&dir) {
        Some(exe) if exe.is_file() => Status {
            valid: true,
            existing: true,
            running: running_from(&exe).len(),
            components: exe.parent().map(InstallComponents::read_from).unwrap_or_default(),
        },
        Some(_) => Status { valid: true, ..Status::default() },
        None => Status::default(),
    })
    .await
    .unwrap_or_default()
}

/// Native folder picker. A folder not already called "Maquina" gets one inside it, so uninstalling never has to
/// empty a folder that holds other things.
#[tauri::command]
async fn pick_folder(window: WebviewWindow, current: String, title: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_title(title.as_str()).set_parent(&window);
        let current = PathBuf::from(current.trim());
        if let Some(start) = current.ancestors().find(|p| p.is_dir()) {
            dialog = dialog.set_directory(start);
        }
        let picked = dialog.pick_folder()?;
        let named = picked.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("maquina"));
        Some(if named { picked } else { picked.join("Maquina") }.display().to_string())
    })
    .await
    .ok()
    .flatten()
}

/// Asks the running copies of Maquina in that folder to close, then ends the ones that do not. Its terminals keep
/// running in the background host, which lives elsewhere.
#[tauri::command]
async fn close_maquina(dir: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let exe = target_exe(&dir).ok_or("invalid")?;
        let taskkill = |pid: u32, force: bool| {
            let mut cmd = Command::new("taskkill");
            if force {
                cmd.arg("/F");
            }
            let _ = cmd.args(["/PID", &pid.to_string()]).creation_flags(CREATE_NO_WINDOW).status();
        };
        for pid in running_from(&exe) {
            taskkill(pid, false);
        }
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            if running_from(&exe).is_empty() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(300));
        }
        for pid in running_from(&exe) {
            taskkill(pid, true);
        }
        std::thread::sleep(Duration::from_millis(600));
        if running_from(&exe).is_empty() { Ok(()) } else { Err("still_running".to_string()) }
    })
    .await
    .map_err(|e| format!("other:{e}"))?
}

#[derive(Clone, Serialize)]
struct Progress {
    phase: &'static str,
    progress: f64,
}

/// Installs into `dir`. Errors are codes the window translates: `invalid`, `permission`, `disk`, `in_use`,
/// or `other:<detail>`.
#[tauri::command]
async fn install(app: AppHandle, dir: String, desktop: bool, start_menu: bool, components: InstallComponents) -> Result<(), String> {
    if !components.any() {
        return Err("no_components".into());
    }
    tauri::async_runtime::spawn_blocking(move || run_install(&app, &dir, desktop, start_menu, components))
        .await
        .map_err(|e| format!("other:{e}"))?
}

#[tauri::command]
fn launch(dir: String) -> Result<(), String> {
    let exe = target_exe(&dir).ok_or("invalid")?;
    Command::new(&exe)
        .current_dir(exe.parent().unwrap_or(Path::new(".")))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("other:{e}"))
}

// ---------------------------------------------------------------------------------------------- install

fn report(app: &AppHandle, phase: &'static str, progress: f64) {
    let _ = app.emit("install-progress", Progress { phase, progress });
}

fn error_code(e: &io::Error) -> String {
    match e.raw_os_error() {
        Some(32) | Some(33) => "in_use".into(),       // sharing / lock violation
        Some(39) | Some(112) => "disk".into(),        // disk full
        _ if e.kind() == io::ErrorKind::PermissionDenied => "permission".into(),
        _ => format!("other:{e}"),
    }
}

fn run_install(app: &AppHandle, dir: &str, desktop: bool, start_menu: bool, components: InstallComponents) -> Result<(), String> {
    let dir = PathBuf::from(dir.trim());
    if !dir.is_absolute() {
        return Err("invalid".into());
    }
    report(app, "prepare", 0.0);
    fs::create_dir_all(&dir).map_err(|e| error_code(&e))?;
    // leftovers of an earlier update (a copy that was running then) or of an interrupted install
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name.starts_with("maquina.exe.old") || name == "maquina.exe.new" {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    let exe = dir.join(EXE);
    let fresh = dir.join("maquina.exe.new");
    let config = dir.join(install_components::FILE_NAME);
    let staged_config = config.with_extension("json.new");
    let result = (|| -> io::Result<()> {
        let mut file = File::create(&staged_config)?;
        serde_json::to_writer(&mut file, &components)?;
        file.sync_all()?;
        drop(file);
        extract(app, &fresh)?;
        replace(&fresh, &exe)?;
        fs::rename(&staged_config, &config)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&fresh);
        let _ = fs::remove_file(&staged_config);
        return Err(error_code(&e));
    }

    report(app, "shortcuts", 0.92);
    let shortcuts = make_shortcuts(&exe, desktop, start_menu);

    report(app, "register", 0.96);
    let key = uninstall_key(&dir);
    write_uninstaller(&dir, &key, &shortcuts).map_err(|e| error_code(&e))?;
    register(&dir, &exe, &key).map_err(|e| error_code(&e))?;

    report(app, "done", 1.0);
    Ok(())
}

fn extract(app: &AppHandle, to: &Path) -> io::Result<()> {
    let total = payload_size().max(1) as f64;
    let mut decoder = zstd::stream::read::Decoder::new(PAYLOAD)?;
    let mut file = File::create(to)?;
    let mut buf = vec![0u8; 1 << 20];
    let (mut written, mut reported) = (0u64, -1.0f64);
    loop {
        let n = decoder.read(&mut buf)?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])?;
        written += n as u64;
        let progress = 0.03 + 0.86 * (written as f64 / total).min(1.0);
        if progress - reported >= 0.01 {
            report(app, "copy", progress);
            reported = progress;
        }
    }
    report(app, "write", 0.9);
    file.sync_all()
}

/// Puts the new executable in place. A copy that is still running cannot be deleted, but it can be moved aside;
/// the next install removes it.
fn replace(fresh: &Path, exe: &Path) -> io::Result<()> {
    if exe.exists() && fs::remove_file(exe).is_err() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        fs::rename(exe, exe.with_file_name(format!("maquina.exe.old-{stamp}")))?;
    }
    fs::rename(fresh, exe)
}

fn base64(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= chunk.len() { ABC[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// Runs a PowerShell script passed as UTF-16 (no quoting pitfalls); values travel in environment variables.
fn powershell(script: &str, env: &[(&str, String)]) -> io::Result<String> {
    let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &base64(&utf16)])
        .creation_flags(CREATE_NO_WINDOW);
    for (key, value) in env {
        cmd.env(key, value);
    }
    let output = cmd.output()?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Desktop and Start menu shortcuts; returns the ones created. A shortcut that fails is not worth failing for.
fn make_shortcuts(exe: &Path, desktop: bool, start_menu: bool) -> Vec<PathBuf> {
    if !desktop && !start_menu {
        return Vec::new();
    }
    const SCRIPT: &str = r#"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ws = New-Object -ComObject WScript.Shell
function Make([string]$lnk) {
  $s = $ws.CreateShortcut($lnk)
  $s.TargetPath = $env:MQ_EXE
  $s.WorkingDirectory = $env:MQ_DIR
  $s.IconLocation = $env:MQ_EXE + ',0'
  $s.Description = 'Maquina'
  $s.Save()
  Write-Output $lnk
}
if ($env:MQ_DESKTOP -eq '1') { Make (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Maquina.lnk') }
if ($env:MQ_START -eq '1') {
  $programs = [Environment]::GetFolderPath('Programs')
  $previous = Join-Path (Join-Path $programs 'Maquina') 'Maquina.lnk'
  if (Test-Path -LiteralPath $previous) { Make $previous } else { Make (Join-Path $programs 'Maquina.lnk') }
}
"#;
    let flag = |on: bool| if on { "1" } else { "0" }.to_string();
    let env = [
        ("MQ_EXE", exe.display().to_string()),
        ("MQ_DIR", exe.parent().map(|p| p.display().to_string()).unwrap_or_default()),
        ("MQ_DESKTOP", flag(desktop)),
        ("MQ_START", flag(start_menu)),
    ];
    powershell(SCRIPT, &env)
        .map(|out| out.lines().map(str::trim).filter(|l| l.ends_with(".lnk")).map(PathBuf::from).collect())
        .unwrap_or_default()
}

/// The entry under Windows' installed apps: `Maquina`, unless that one belongs to another folder.
fn uninstall_key(dir: &Path) -> String {
    let existing = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(format!(r"{UNINSTALL_ROOT}\Maquina"))
        .ok()
        .and_then(|key| key.get_value::<String, _>("InstallLocation").ok());
    match existing {
        Some(location) if !location.trim().is_empty() && !same_path(Path::new(location.trim().trim_matches('"')), dir) => {
            let hash = normalized(dir).bytes().fold(0x811c_9dc5u32, |h, b| (h ^ b as u32).wrapping_mul(0x0100_0193));
            format!("Maquina-{hash:08x}")
        }
        _ => "Maquina".into(),
    }
}

fn quoted(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', "''"))
}

/// A plain PowerShell script next to the executable: Windows asks for confirmation, then it removes what this
/// installer put there (the user's Maquina data is kept, as the previous setup program did).
fn write_uninstaller(dir: &Path, key: &str, shortcuts: &[PathBuf]) -> io::Result<()> {
    let links = if shortcuts.is_empty() {
        "@()".to_string()
    } else {
        format!("@({})", shortcuts.iter().map(|p| quoted(p)).collect::<Vec<_>>().join(", "))
    };
    let script = format!(
        r#"$ErrorActionPreference = 'SilentlyContinue'
$dir = {dir}
$exe = Join-Path $dir 'maquina.exe'
Get-CimInstance Win32_Process -Filter "Name='maquina.exe'" | Where-Object {{ $_.ExecutablePath -eq $exe }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force }}
Start-Sleep -Milliseconds 600
foreach ($lnk in {links}) {{
  Remove-Item -LiteralPath $lnk -Force
  $parent = Split-Path -Parent $lnk
  if ((Split-Path -Leaf $parent) -eq 'Maquina' -and -not (Get-ChildItem -LiteralPath $parent -Force)) {{ Remove-Item -LiteralPath $parent -Force }}
}}
Remove-Item -LiteralPath $exe -Force
Remove-Item -LiteralPath (Join-Path $dir '{components_file}') -Force
Get-ChildItem -LiteralPath $dir -Filter 'maquina.exe.old*' | Remove-Item -Force
Remove-Item -LiteralPath 'HKCU:\{root}\{key}' -Recurse -Force
Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force
if (-not (Get-ChildItem -LiteralPath $dir -Force)) {{ Remove-Item -LiteralPath $dir -Force }}
"#,
        dir = quoted(dir),
        links = links,
        components_file = install_components::FILE_NAME,
        root = UNINSTALL_ROOT,
        key = key,
    );
    // with a BOM, Windows PowerShell reads paths with accents correctly
    fs::write(dir.join("uninstall.ps1"), format!("\u{feff}{script}"))
}

fn register(dir: &Path, exe: &Path, key: &str) -> io::Result<()> {
    let (entry, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(format!(r"{UNINSTALL_ROOT}\{key}"))?;
    let uninstall = format!(
        r#"powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{}""#,
        dir.join("uninstall.ps1").display()
    );
    entry.set_value("DisplayName", &"Maquina")?;
    entry.set_value("DisplayVersion", &VERSION)?;
    entry.set_value("Publisher", &"Maquina")?;
    entry.set_value("DisplayIcon", &format!("{},0", exe.display()))?;
    entry.set_value("InstallLocation", &dir.display().to_string())?;
    entry.set_value("UninstallString", &uninstall)?;
    entry.set_value("QuietUninstallString", &uninstall)?;
    entry.set_value("NoModify", &1u32)?;
    entry.set_value("NoRepair", &1u32)?;
    entry.set_value("EstimatedSize", &((payload_size() / 1024) as u32))?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![info, status, pick_folder, close_maquina, install, launch])
        .setup(|app| {
            // The webview's profile goes to the temp folder: the installer leaves nothing of its own behind.
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Instalar Maquina")
                .inner_size(640.0, 600.0)
                .resizable(false)
                .maximizable(false)
                .decorations(false)
                .shadow(true)
                .center()
                .data_directory(std::env::temp_dir().join("maquina-installer"))
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("no se pudo iniciar el instalador de Maquina");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_the_standard_alphabet() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn paths_compare_like_windows_does() {
        assert!(same_path(Path::new(r"C:\Users\A\Maquina\"), Path::new(r"c:/users/a/maquina")));
        assert!(same_path(Path::new(r"\\?\C:\X\maquina.exe"), Path::new(r"C:\x\MAQUINA.EXE")));
        assert!(!same_path(Path::new(r"C:\X"), Path::new(r"C:\Y")));
    }

    #[test]
    fn single_quotes_are_escaped_for_powershell() {
        assert_eq!(quoted(Path::new(r"C:\O'Brien\Maquina")), r"'C:\O''Brien\Maquina'");
    }
}
