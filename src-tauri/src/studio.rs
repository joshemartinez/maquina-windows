//! Screen studio commands: what can be recorded, the recording itself (native, see studio_native.rs) and the files of the
//! library (recordings, projects and exports), which all live under Videos\Maquina.

#[cfg(windows)]
#[path = "studio_native.rs"]
pub(crate) mod native;

use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[cfg(windows)]
static SESSION: Mutex<Option<native::Session>> = Mutex::new(None);
#[cfg(windows)]
static CURRENT: Mutex<Option<(String, String)>> = Mutex::new(None); // (id, dir)

/// Where everything of the studio is kept: Videos\Maquina
fn root() -> Result<PathBuf, String> {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).map_err(|_| "No se encontró la carpeta del usuario".to_string())?;
    let dir = PathBuf::from(home).join("Videos").join("Maquina");
    std::fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear {}: {e}", dir.display()))?;
    Ok(dir)
}

/// A path the frontend gives, only accepted if it stays inside the studio folder
fn inside(path: &str) -> Result<PathBuf, String> {
    let root = root()?;
    let p = PathBuf::from(path);
    let full = if p.is_absolute() { p } else { root.join(p) };
    if full.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err("Ruta no permitida".into());
    }
    let canon_root = root.canonicalize().map_err(|e| e.to_string())?;
    // the file may not exist yet: check its closest existing parent
    let mut probe = full.as_path();
    while !probe.exists() {
        probe = probe.parent().ok_or("Ruta no permitida")?;
    }
    if !probe.canonicalize().map_err(|e| e.to_string())?.starts_with(&canon_root) {
        return Err("Ruta fuera de la carpeta del estudio".into());
    }
    Ok(full)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioInputInfo {
    pub name: String,
    pub default: bool,
}

#[tauri::command]
pub async fn studio_root() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| root().map(|p| p.to_string_lossy().to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn studio_sources() -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(|| serde_json::to_value(native::list_sources()).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        Err("La grabación de pantalla solo está disponible en Windows por ahora".into())
    }
}

#[tauri::command]
pub async fn studio_audio_inputs() -> Result<Vec<AudioInputInfo>, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(|| native::list_audio_inputs().into_iter().map(|(name, default)| AudioInputInfo { name, default }).collect())
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        Ok(Vec::new())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    pub source: String,
    pub fps: u32,
    pub bitrate_mbps: f64,
    pub max_side: u32,
    pub mic: bool,
    pub mic_device: Option<String>,
    pub mic_gain: Option<f32>,
    pub system_audio: bool,
    pub system_gain: Option<f32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartInfo {
    pub id: String,
    pub dir: String,
    pub path: String,
}

#[tauri::command]
pub async fn studio_start(req: StartRequest) -> Result<StartInfo, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let mut slot = SESSION.lock().map_err(|_| "estado interno".to_string())?;
            if slot.is_some() {
                return Err("Ya hay una grabación en curso".to_string());
            }
            let id = format!("rec-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
            let dir = root()?.join(&id);
            std::fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear la carpeta de la grabación: {e}"))?;
            let path = dir.join("source.mp4");
            let params = native::StartParams {
                source: req.source,
                fps: req.fps,
                bitrate_mbps: req.bitrate_mbps,
                max_side: req.max_side,
                mic: req.mic,
                mic_device: req.mic_device,
                mic_gain: req.mic_gain.unwrap_or(1.0),
                system_audio: req.system_audio,
                system_gain: req.system_gain.unwrap_or(1.0),
                path: path.to_string_lossy().to_string(),
            };
            match native::start(params) {
                Ok(session) => {
                    *slot = Some(session);
                    *CURRENT.lock().unwrap() = Some((id.clone(), dir.to_string_lossy().to_string()));
                    Ok(StartInfo { id, dir: dir.to_string_lossy().to_string(), path: path.to_string_lossy().to_string() })
                }
                Err(e) => {
                    let _ = std::fs::remove_dir_all(&dir);
                    Err(e)
                }
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = req;
        Err("La grabación de pantalla solo está disponible en Windows por ahora".into())
    }
}

#[tauri::command]
pub fn studio_pause(paused: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let slot = SESSION.lock().map_err(|_| "estado interno".to_string())?;
        slot.as_ref().ok_or("No hay grabación en curso")?.pause(paused);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = paused;
        Err("No disponible".into())
    }
}

#[tauri::command]
pub async fn studio_status() -> Result<Option<serde_json::Value>, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(|| {
            let slot = SESSION.lock().map_err(|_| "estado interno".to_string())?;
            Ok(slot.as_ref().map(|s| {
                let mut v = serde_json::to_value(s.status()).unwrap_or_default();
                if let Some((id, dir)) = CURRENT.lock().unwrap().clone() {
                    v["id"] = id.into();
                    v["dir"] = dir.into();
                }
                v
            }))
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub async fn studio_stop() -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(|| {
            let session = SESSION.lock().map_err(|_| "estado interno".to_string())?.take().ok_or("No hay grabación en curso")?;
            let (id, dir) = CURRENT.lock().unwrap().take().unwrap_or_default();
            let info = session.finish()?;
            let mut v = serde_json::to_value(&info).map_err(|e| e.to_string())?;
            v["id"] = id.into();
            v["dir"] = dir.clone().into();
            // the cursor track goes next to the video, ready for the editor to read
            let _ = std::fs::write(Path::new(&dir).join("telemetry.json"), serde_json::to_vec(&info.telemetry).unwrap_or_default());
            Ok(v)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        Err("No disponible".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryEntry {
    pub id: String,
    pub dir: String,
    pub meta: Option<String>,
    pub size_bytes: u64,
    pub modified_ms: u64,
    pub has_video: bool,
}

#[tauri::command]
pub async fn studio_list() -> Result<Vec<LibraryEntry>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = root()?;
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if !path.is_dir() || !name.starts_with("rec-") {
                continue;
            }
            let video = path.join("source.mp4");
            let size = std::fs::metadata(&video).map(|m| m.len()).unwrap_or(0);
            let modified = std::fs::metadata(&path).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            out.push(LibraryEntry { id: name, dir: path.to_string_lossy().to_string(), meta: std::fs::read_to_string(path.join("meta.json")).ok(), size_bytes: size, modified_ms: modified, has_video: video.exists() });
        }
        out.sort_by(|a, b| b.id.cmp(&a.id));
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn studio_delete(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !id.starts_with("rec-") || id.contains(['\\', '/', '.']) {
            return Err("Identificador no válido".into());
        }
        let dir = root()?.join(&id);
        if dir.is_dir() {
            std::fs::remove_dir_all(&dir).map_err(|e| format!("No se pudo borrar: {e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn studio_text_read(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = inside(&path)?;
        match std::fs::read_to_string(&p) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn studio_text_write(path: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = inside(&path)?;
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&p, text).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn studio_file_size(path: String) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(std::fs::metadata(inside(&path)?).map_err(|e| e.to_string())?.len())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A slice of a file, as raw bytes (no JSON in between)
#[tauri::command]
pub async fn studio_read_range(path: String, start: u64, len: u64) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let p = inside(&path)?;
        let mut f = std::fs::File::open(&p).map_err(|e| e.to_string())?;
        let size = f.metadata().map_err(|e| e.to_string())?.len();
        let start = start.min(size);
        let len = len.min(size - start).min(256 * 1024 * 1024);
        f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; len as usize];
        f.read_exact(&mut buf).map_err(|e| e.to_string())?;
        Ok(buf)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Writes the body at an offset of a file of the studio. Headers: x-path, x-offset, x-truncate ("1" empties it first)
#[tauri::command]
pub async fn studio_write_at(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(|s| s.to_string());
    let encoded = header("x-path").ok_or("falta la ruta")?;
    let path = urlencoding_decode(&encoded);
    let offset: u64 = header("x-offset").and_then(|s| s.parse().ok()).unwrap_or(0);
    let truncate = header("x-truncate").as_deref() == Some("1");
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("se esperaban bytes".into()) };
    let bytes = bytes.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let p = inside(&path)?;
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut f = std::fs::OpenOptions::new().create(true).write(true).truncate(truncate).open(&p).map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        f.write_all(&bytes).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn urlencoding_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if let Some(v) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

#[tauri::command]
pub async fn studio_reveal(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = inside(&path)?;
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let arg = if p.is_file() { format!("/select,{}", p.display()) } else { p.display().to_string() };
            std::process::Command::new("explorer.exe").raw_arg(arg).creation_flags(0x0800_0000).spawn().map_err(|e| e.to_string())?;
        }
        #[cfg(not(windows))]
        {
            // Linux desktops open the folder with xdg-open (selecting the file inside is the file
            // manager's own job); a silent no-op would only leave a button that does nothing.
            let folder = if p.is_file() { p.parent().map(|d| d.to_path_buf()).unwrap_or(p) } else { p };
            std::process::Command::new("xdg-open")
                .arg(&folder)
                .stdin(std::process::Stdio::null())
                .spawn()
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Leaves the dynamic island's windows out of every capture while a recording runs (it shows the recording's own
/// controls, which must not end up in the video), and lets them back in afterwards.
fn islands_out_of_capture(app: &tauri::AppHandle, out: bool) {
    #[cfg(windows)]
    {
        use tauri::Manager;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE};
        for (label, win) in app.webview_windows() {
            if !label.starts_with("desktop-island-") { continue; }
            if let Ok(h) = win.hwnd() {
                unsafe { let _ = SetWindowDisplayAffinity(HWND(h.0), if out { WDA_EXCLUDEFROMCAPTURE } else { WDA_NONE }); }
            }
        }
    }
    #[cfg(not(windows))]
    { let _ = (app, out); }
}

/// The small always-on-top bar that shows the time and the pause/stop buttons while recording. It is a window of its
/// own and Windows is told to leave it out of every capture, so it never ends up in the video. With `bar` false only
/// the dynamic island shows those controls, and the bar stays closed.
#[tauri::command]
pub async fn studio_hud(app: tauri::AppHandle, show: bool, bar: Option<bool>) -> Result<(), String> {
    use tauri::Manager;
    islands_out_of_capture(&app, show);
    if !show {
        if let Some(w) = app.get_webview_window("studio-hud") {
            let _ = w.close();
        }
        return Ok(());
    }
    if bar == Some(false) {
        return Ok(());
    }
    if app.get_webview_window("studio-hud").is_some() {
        return Ok(());
    }
    let (width, height) = (292.0, 52.0);
    let hud = tauri::WebviewWindowBuilder::new(&app, "studio-hud", tauri::WebviewUrl::App("index.html?hud=1".into()))
        .title("Maquina · grabando")
        .inner_size(width, height)
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .transparent(true)
        .shadow(false)
        .focused(false)
        .build()
        .map_err(|e| format!("No se pudo abrir el control de grabación: {e}"))?;
    if let Ok(Some(m)) = app.primary_monitor() {
        let scale = m.scale_factor();
        let size = m.size();
        let x = m.position().x as f64 + (size.width as f64 / scale - width) / 2.0 * scale;
        let y = m.position().y as f64 + 16.0 * scale;
        let _ = hud.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
    }
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE};
        if let Ok(h) = hud.hwnd() {
            unsafe {
                let _ = SetWindowDisplayAffinity(HWND(h.0), WDA_EXCLUDEFROMCAPTURE);
            }
        }
    }
    Ok(())
}
