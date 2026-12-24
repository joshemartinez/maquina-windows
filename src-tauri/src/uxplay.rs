//! AirPlay iPhone screen mirroring bridge for `uxplay-windows`.
//! Manages `uxplay-windows.exe`, configures `arguments.txt` + registry settings, and embeds the GStreamer Direct3D
//! video window directly inside the AirPlay widget card on the Maquina canvas.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::ffi::c_void;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::time::{Duration, Instant};
use tauri::{AppHandle, State, Window};
use crate::mirror_window::MirrorPlacement;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
use windows::core::{BOOL, PWSTR};
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM};
#[cfg(target_os = "windows")]
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
#[cfg(target_os = "windows")]
use windows::Win32::UI::WindowsAndMessaging::*;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Serialize, Clone, Debug)]
pub struct UxPlayStatus {
    pub installed: bool,
    pub exe_path: String,
    pub bonjour_running: bool,
    pub server_running: bool,
    pub streaming: bool,
    pub video_title: String,
    pub server_name: String,
    pub resolution: String,
    pub fps: u32,
    pub renderer: String,
    pub ble_enabled: bool,
    pub audio_enabled: bool,
    pub rotation: String,
    pub owner: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct UxPlayConfig {
    pub server_name: String,
    pub resolution: String,
    pub fps: u32,
    pub renderer: String,
    pub ble_enabled: bool,
    pub audio_enabled: bool,
    pub rotation: String,
    pub no_close: bool,
    pub pin: Option<String>,
    pub custom_exe_path: Option<String>,
}

impl Default for UxPlayConfig {
    fn default() -> Self {
        Self {
            server_name: "Maquina".to_string(),
            resolution: "1920x1080".to_string(),
            fps: 60,
            renderer: "d3d11".to_string(),
            ble_enabled: true,
            audio_enabled: true,
            rotation: String::new(),
            no_close: true,
            pin: None,
            custom_exe_path: None,
        }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct UxPlaySyncResult {
    pub streaming: bool,
    pub video_title: String,
}

struct UxPlayInner {
    config: UxPlayConfig,
    child: Option<Child>,
    video_hwnd: Option<isize>,
    panel_hwnd: Option<isize>,
    original_style: usize,
    panel_visible_requested: bool,
    video_title: String,
    bonjour_cache: Option<(Instant, bool)>,
    owner: Option<String>,
}

impl Default for UxPlayInner {
    fn default() -> Self {
        let mut config = UxPlayConfig::default();
        if let Some(args_path) = uxplay_arguments_file() {
            if let Ok(raw) = std::fs::read_to_string(&args_path) {
                parse_existing_arguments(&raw, &mut config);
            }
        }
        Self {
            config,
            child: None,
            video_hwnd: None,
            panel_hwnd: None,
            original_style: 0,
            panel_visible_requested: false,
            video_title: String::new(),
            bonjour_cache: None,
            owner: None,
        }
    }
}

#[derive(Default)]
pub struct UxPlayState(Mutex<UxPlayInner>);

impl UxPlayState {
    pub fn shutdown(&self) {
        let Some(mut inner) = self.0.try_lock_for(crate::mirror_window::CLOSING_WAIT) else { return };
        detach_video_window(&mut inner);
        if let Some(mut child) = inner.child.take() {
            let _ = child.kill();
        }
    }
}

fn uxplay_arguments_file() -> Option<PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    Some(
        PathBuf::from(appdata)
            .join("leapbtw")
            .join("uxplay-windows")
            .join("arguments.txt"),
    )
}

fn find_uxplay_exe(custom: Option<&str>) -> Option<PathBuf> {
    if let Some(c) = custom {
        let trimmed = c.trim().trim_matches('"');
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    let mut candidates = vec![
        PathBuf::from(r"C:\Program Files\uxplay-windows\uxplay-windows.exe"),
        PathBuf::from(r"C:\Program Files (x86)\uxplay-windows\uxplay-windows.exe"),
    ];
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(local)
                .join("Programs")
                .join("uxplay-windows")
                .join("uxplay-windows.exe"),
        );
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn sanitize_server_name(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| if c.is_whitespace() { '-' } else { c })
        .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if cleaned.is_empty() {
        "Maquina".to_string()
    } else {
        cleaned
    }
}

fn parse_existing_arguments(raw: &str, config: &mut UxPlayConfig) {
    let tokens: Vec<&str> = raw.split_whitespace().collect();
    let mut i = 0;
    while i < tokens.len() {
        match tokens[i] {
            "-n" if i + 1 < tokens.len() => {
                let name = tokens[i + 1];
                if name != "uxplay-windows" {
                    config.server_name = name.to_string();
                }
                i += 2;
            }
            "-s" if i + 1 < tokens.len() => {
                let spec = tokens[i + 1];
                if let Some((res, fps_str)) = spec.split_once('@') {
                    config.resolution = res.to_string();
                    if let Ok(fps) = fps_str.parse::<u32>() {
                        config.fps = fps;
                    }
                } else {
                    config.resolution = spec.to_string();
                }
                i += 2;
            }
            "-fps" if i + 1 < tokens.len() => {
                if let Ok(fps) = tokens[i + 1].parse::<u32>() {
                    config.fps = fps;
                }
                i += 2;
            }
            "-vs" if i + 1 < tokens.len() => {
                if tokens[i + 1].contains("d3d12") {
                    config.renderer = "d3d12".to_string();
                } else if tokens[i + 1].contains("d3d11") {
                    config.renderer = "d3d11".to_string();
                }
                i += 2;
            }
            "-as" if i + 1 < tokens.len() => {
                if tokens[i + 1] == "0" {
                    config.audio_enabled = false;
                }
                i += 2;
            }
            "-r" if i + 1 < tokens.len() => {
                let rot = tokens[i + 1].to_uppercase();
                if rot == "R" || rot == "L" {
                    config.rotation = rot;
                }
                i += 2;
            }
            "-f" if i + 1 < tokens.len() => {
                if tokens[i + 1].eq_ignore_ascii_case("I") {
                    config.rotation = "I".to_string();
                }
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
    }
}

fn write_uxplay_config(config: &UxPlayConfig) -> Result<(), String> {
    let Some(args_path) = uxplay_arguments_file() else {
        return Err("No se pudo localizar %APPDATA% para configurar uxplay-windows.".to_string());
    };
    if let Some(parent) = args_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Error creando directorio de configuración de UxPlay: {e}"))?;
    }

    let name = sanitize_server_name(&config.server_name);
    let res = match config.resolution.as_str() {
        "1280x720" | "1920x1080" | "2560x1440" | "3840x2160" => config.resolution.as_str(),
        _ => "1920x1080",
    };
    let fps = config.fps.clamp(24, 120);

    let mut args = vec![
        format!("-n {name}"),
        "-nh".to_string(),
        format!("-s {res}@{fps}"),
        format!("-fps {fps}"),
    ];

    match config.renderer.as_str() {
        "d3d12" => args.push("-vs d3d12videosink".to_string()),
        "d3d11" => args.push("-vs d3d11videosink".to_string()),
        _ => {}
    }

    if !config.audio_enabled {
        args.push("-as 0".to_string());
    }

    match config.rotation.as_str() {
        "R" => args.push("-r R".to_string()),
        "L" => args.push("-r L".to_string()),
        "I" => args.push("-f I".to_string()),
        _ => {}
    }

    if config.no_close {
        args.push("-nc".to_string());
    }

    if let Some(pin) = &config.pin {
        let p = pin.trim();
        if !p.is_empty() {
            if p.len() == 4 && p.chars().all(|c| c.is_ascii_digit()) {
                args.push(format!("-pin {p}"));
            } else {
                args.push("-pin".to_string());
            }
        }
    }

    let line = args.join(" ");
    std::fs::write(&args_path, line)
        .map_err(|e| format!("Error guardando arguments.txt de UxPlay: {e}"))?;

    #[cfg(target_os = "windows")]
    {
        let renderer_val = match config.renderer.as_str() {
            "d3d12" => "d3d12",
            "auto" => "auto",
            _ => "d3d11",
        };
        let ble_val = if config.ble_enabled { "true" } else { "false" };
        let reg_key = r"HKCU\Software\leapbtw\uxplay-windows";
        for (k, v) in [
            ("renderer_mode", renderer_val),
            ("ble_enabled", ble_val),
            ("force_fs_enabled", "false"),
        ] {
            let _ = Command::new("reg")
                .args(["add", reg_key, "/v", k, "/t", "REG_SZ", "/d", v, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }
    }

    Ok(())
}

fn check_bonjour_running(inner: &mut UxPlayInner) -> bool {
    if let Some((when, cached)) = inner.bonjour_cache {
        if when.elapsed() < Duration::from_secs(4) {
            return cached;
        }
    }
    #[cfg(target_os = "windows")]
    let running = {
        let sc_ok = Command::new("sc")
            .args(["query", "Bonjour Service"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()
            .map(|o| {
                let s = String::from_utf8_lossy(&o.stdout);
                s.contains("RUNNING")
            })
            .unwrap_or(false);
        if sc_ok {
            true
        } else {
            Command::new("tasklist")
                .args(["/FI", "IMAGENAME eq mDNSResponder.exe", "/NH"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .ok()
                .map(|o| {
                    let s = String::from_utf8_lossy(&o.stdout);
                    s.to_ascii_lowercase().contains("mdnsresponder.exe")
                })
                .unwrap_or(false)
        }
    };
    #[cfg(not(target_os = "windows"))]
    let running = false;

    inner.bonjour_cache = Some((Instant::now(), running));
    running
}

#[cfg(target_os = "windows")]
fn wide_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

#[cfg(target_os = "windows")]
fn process_exe_stem(pid: u32) -> String {
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = [0u16; 520];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(h);
        if !ok {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        let file = path.rsplit(['\\', '/']).next().unwrap_or("");
        file.strip_suffix(".exe").unwrap_or(file).to_string()
    }
}

#[cfg(target_os = "windows")]
struct WindowScan {
    process_seen: bool,
    panel_hwnd: Option<isize>,
    video_hwnd: Option<(isize, String)>,
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn enum_uxplay_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let scan = &mut *(lparam.0 as *mut WindowScan);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 {
        return BOOL(1);
    }
    let stem = process_exe_stem(pid);
    if !stem.eq_ignore_ascii_case("uxplay-windows") {
        return BOOL(1);
    }
    scan.process_seen = true;

    let mut title_buf = [0u16; 256];
    let t_len = GetWindowTextW(hwnd, &mut title_buf);
    let title = if t_len > 0 {
        wide_to_string(&title_buf[..t_len as usize])
    } else {
        String::new()
    };

    let mut class_buf = [0u16; 256];
    let c_len = GetClassNameW(hwnd, &mut class_buf);
    let class_name = if c_len > 0 {
        wide_to_string(&class_buf[..c_len as usize])
    } else {
        String::new()
    };

    let raw = hwnd.0 as isize;
    let title_lower = title.to_ascii_lowercase();
    let class_lower = class_name.to_ascii_lowercase();

    // Ignore internal Windows IME / helper windows
    if title_lower == "default ime"
        || title_lower == "msctfime ui"
        || class_lower == "ime"
        || class_lower == "msctfime ui"
    {
        return BOOL(1);
    }

    if title_lower == "uxplay-windows" {
        scan.panel_hwnd = Some(raw);
        return BOOL(1);
    }

    let is_video_window = title_lower.contains("airplay video stream")
        || title_lower.contains("direct3d")
        || (title_lower.contains("direct") && title_lower.contains("enderer"))
        || title_lower.contains("opengl renderer")
        || title_lower.contains("gstreamer")
        || class_lower.contains("videosink")
        || class_lower.contains("gstd3d")
        || class_lower.contains("gstgl")
        || class_lower.contains("sdl_app");

    if is_video_window && IsWindowVisible(hwnd).as_bool() {
        let display_title = if title.is_empty() {
            "AirPlay Video Stream".to_string()
        } else {
            title
        };
        scan.video_hwnd = Some((raw, display_title));
    }

    BOOL(1)
}

fn refresh_uxplay_windows(inner: &mut UxPlayInner) -> bool {
    let mut child_alive = false;
    if let Some(child) = inner.child.as_mut() {
        match child.try_wait() {
            Ok(None) => child_alive = true,
            _ => {
                inner.child = None;
            }
        }
    }

    #[cfg(target_os = "windows")]
    unsafe {
        // First verify if previously captured video_hwnd is still a valid window of uxplay-windows
        let mut tracked_valid = false;
        if let Some(raw) = inner.video_hwnd {
            let hwnd = HWND(raw as *mut c_void);
            if IsWindow(Some(hwnd)).as_bool() {
                let mut pid = 0u32;
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                if pid != 0 && process_exe_stem(pid).eq_ignore_ascii_case("uxplay-windows") {
                    tracked_valid = true;
                    let mut title_buf = [0u16; 256];
                    let t_len = GetWindowTextW(hwnd, &mut title_buf);
                    if t_len > 0 {
                        inner.video_title = wide_to_string(&title_buf[..t_len as usize]);
                    } else if inner.video_title.is_empty() {
                        inner.video_title = "AirPlay Video Stream".to_string();
                    }
                }
            }
            if !tracked_valid {
                inner.video_hwnd = None;
                inner.original_style = 0;
                inner.video_title.clear();
            }
        }

        let mut scan = WindowScan {
            process_seen: tracked_valid,
            panel_hwnd: None,
            video_hwnd: None,
        };
        let _ = EnumWindows(
            Some(enum_uxplay_windows_cb),
            LPARAM(&mut scan as *mut WindowScan as isize),
        );

        if let Some(panel_raw) = scan.panel_hwnd {
            inner.panel_hwnd = Some(panel_raw);
            if !inner.panel_visible_requested {
                let panel_hwnd = HWND(panel_raw as *mut c_void);
                if IsWindowVisible(panel_hwnd).as_bool() {
                    let _ = ShowWindow(panel_hwnd, SW_HIDE);
                }
            }
        }

        if !tracked_valid {
            if let Some((vid_raw, vid_title)) = scan.video_hwnd {
                inner.video_hwnd = Some(vid_raw);
                inner.video_title = vid_title;
            }
        }

        return child_alive || scan.process_seen;
    }

    #[cfg(not(target_os = "windows"))]
    child_alive
}

fn detach_video_window(inner: &mut UxPlayInner) {
    #[cfg(target_os = "windows")]
    if let Some(raw) = inner.video_hwnd.take() {
        unsafe {
            let hwnd = HWND(raw as *mut c_void);
            if IsWindow(Some(hwnd)).as_bool() {
                let _ = ShowWindow(hwnd, SW_HIDE);
                let _ = SetParent(hwnd, None);
                if inner.original_style != 0 {
                    SetWindowLongPtrW(hwnd, GWL_STYLE, inner.original_style as isize);
                }
            }
        }
    }
    inner.original_style = 0;
    inner.video_title.clear();
}

fn kill_uxplay_processes(inner: &mut UxPlayInner) {
    detach_video_window(inner);
    if let Some(mut child) = inner.child.take() {
        let _ = child.kill();
    }
    inner.panel_hwnd = None;
    #[cfg(target_os = "windows")]
    {
        for img in ["uxplay-windows.exe", "uxplay-bluetooth-beacon.exe"] {
            let _ = Command::new("taskkill")
                .args(["/F", "/IM", img])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }
    }
}

fn build_status(inner: &mut UxPlayInner) -> UxPlayStatus {
    let exe_opt = find_uxplay_exe(inner.config.custom_exe_path.as_deref());
    let installed = exe_opt.is_some();
    let exe_path = exe_opt
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let bonjour_running = check_bonjour_running(inner);
    let server_running = refresh_uxplay_windows(inner);
    let streaming = inner.video_hwnd.is_some();

    UxPlayStatus {
        installed,
        exe_path,
        bonjour_running,
        server_running,
        streaming,
        video_title: inner.video_title.clone(),
        server_name: inner.config.server_name.clone(),
        resolution: inner.config.resolution.clone(),
        fps: inner.config.fps,
        renderer: inner.config.renderer.clone(),
        ble_enabled: inner.config.ble_enabled,
        audio_enabled: inner.config.audio_enabled,
        rotation: inner.config.rotation.clone(),
        owner: inner.owner.clone(),
    }
}

#[tauri::command]
pub async fn uxplay_status(state: State<'_, UxPlayState>) -> Result<UxPlayStatus, String> {
    let mut inner = state.0.lock();
    Ok(build_status(&mut inner))
}

#[tauri::command]
pub async fn uxplay_start(
    _app: AppHandle,
    state: State<'_, UxPlayState>,
    config: UxPlayConfig,
    owner: Option<String>,
) -> Result<UxPlayStatus, String> {
    let exe_path = find_uxplay_exe(config.custom_exe_path.as_deref()).ok_or_else(|| {
        r"No se encontró uxplay-windows.exe en C:\Program Files\uxplay-windows. Instálalo primero.".to_string()
    })?;

    {
        let mut inner = state.0.lock();
        if inner.owner.is_some() && inner.owner != owner && refresh_uxplay_windows(&mut inner) {
            return Err("AirPlay está activo en otro panel de Maquina.".into());
        }
        write_uxplay_config(&config)?;
        kill_uxplay_processes(&mut inner);
        inner.config = config;
        inner.owner = owner;
        inner.panel_visible_requested = false;

        let mut cmd = Command::new(&exe_path);
        if let Some(dir) = exe_path.parent() {
            cmd.current_dir(dir);
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("No se pudo iniciar uxplay-windows.exe: {e}"))?;
        inner.child = Some(child);
    }

    // Wait briefly in a non-blocking manner so the Qt control window spawns and gets auto-hidden
    for _ in 0..15 {
        std::thread::sleep(Duration::from_millis(80));
        let mut inner = state.0.lock();
        let _ = refresh_uxplay_windows(&mut inner);
        if inner.panel_hwnd.is_some() {
            break;
        }
    }

    let mut inner = state.0.lock();
    Ok(build_status(&mut inner))
}

#[tauri::command]
pub async fn uxplay_stop(state: State<'_, UxPlayState>, owner: Option<String>) -> Result<UxPlayStatus, String> {
    let mut inner = state.0.lock();
    if inner.owner.is_some() && inner.owner != owner { return Ok(build_status(&mut inner)); }
    if inner.owner.is_none() && owner.is_some() { return Ok(build_status(&mut inner)); }
    kill_uxplay_processes(&mut inner);
    inner.owner = None;
    Ok(build_status(&mut inner))
}

#[tauri::command]
pub async fn uxplay_open_control_panel(state: State<'_, UxPlayState>) -> Result<(), String> {
    let mut inner = state.0.lock();
    inner.panel_visible_requested = true;
    let running = refresh_uxplay_windows(&mut inner);

    if !running {
        let exe_path = find_uxplay_exe(inner.config.custom_exe_path.as_deref()).ok_or_else(|| {
            "No se encontró uxplay-windows.exe en el sistema.".to_string()
        })?;
        let mut cmd = Command::new(&exe_path);
        if let Some(dir) = exe_path.parent() {
            cmd.current_dir(dir);
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("No se pudo abrir uxplay-windows.exe: {e}"))?;
        inner.child = Some(child);
        drop(inner);
        for _ in 0..15 {
            std::thread::sleep(Duration::from_millis(80));
            let mut lock = state.0.lock();
            let _ = refresh_uxplay_windows(&mut lock);
            if lock.panel_hwnd.is_some() {
                break;
            }
        }
        inner = state.0.lock();
    }

    #[cfg(target_os = "windows")]
    if let Some(panel_raw) = inner.panel_hwnd {
        unsafe {
            let hwnd = HWND(panel_raw as *mut c_void);
            if IsWindow(Some(hwnd)).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = ShowWindow(hwnd, SW_SHOW);
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn uxplay_sync_window(
    window: Window,
    state: State<'_, UxPlayState>,
    owner: String,
    placement: MirrorPlacement,
) -> Result<UxPlaySyncResult, String> {
    #[cfg(windows)]
    let host = crate::mirror_window::Host::of(&window)?;
    let mut inner = state.0.lock();
    let running = refresh_uxplay_windows(&mut inner);
    if running && inner.owner.is_none() && (placement.visible || placement.floating) {
        inner.owner = Some(owner.clone());
    }
    if inner.owner.as_deref() != Some(owner.as_str()) {
        return Ok(UxPlaySyncResult { streaming: false, video_title: String::new() });
    }
    #[cfg(windows)]
    if let Some(raw) = inner.video_hwnd {
        crate::mirror_window::present(&host, raw, &mut inner.original_style, &placement)?;
    }
    Ok(UxPlaySyncResult { streaming: inner.video_hwnd.is_some(), video_title: inner.video_title.clone() })
}

#[tauri::command]
pub async fn uxplay_capture(app: AppHandle, state: State<'_, UxPlayState>, owner: String) -> Result<String, String> {
    #[cfg(windows)]
    {
        let raw = {
            let mut inner = state.0.lock();
            let _ = refresh_uxplay_windows(&mut inner);
            if inner.owner.as_deref() != Some(owner.as_str()) { return Err("Este panel no tiene una transmisión activa.".into()); }
            inner.video_hwnd.ok_or("Conecta un iPhone o iPad antes de capturar.")?
        };
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = crate::studio::native::capture_window_png(raw)?;
            crate::note_images::save(&app, &bytes)
        }).await.map_err(|err| err.to_string())?
    }
    #[cfg(not(windows))]
    Err("La captura de AirPlay requiere Windows.".into())
}
