use serde::Serialize;
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, UNIX_EPOCH};

/// Loopback media server: (port, secret token). The token is required in every request so that
/// arbitrary web pages or other local processes cannot read files through this endpoint.
static MEDIA_SERVER: OnceLock<(u16, String)> = OnceLock::new();

const MAX_TEXT_FILE_BYTES: u64 = 1024 * 1024;
const MAX_REQUEST_HEAD_BYTES: usize = 16 * 1024;

#[derive(Serialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    pub extension: String,
}

#[derive(Serialize, Clone)]
pub struct SystemDrive {
    pub label: String,
    pub path: String,
    pub kind: String, // "drive" | "shortcut"
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn normalize_workspace_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return get_default_cwd();
    }
    trimmed.to_string()
}

#[tauri::command]
pub async fn list_system_drives() -> Vec<SystemDrive> {
    let mut drives = Vec::new();

    #[cfg(target_os = "windows")]
    {
        for letter in b'A'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if Path::new(&root).exists() {
                drives.push(SystemDrive {
                    label: format!("Disco ({}:)", letter as char),
                    path: root,
                    kind: "drive".to_string(),
                });
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        drives.push(SystemDrive {
            label: "Root (/)".to_string(),
            path: "/".to_string(),
            kind: "drive".to_string(),
        });
    }

    if let Some(profile) = home_dir().filter(|p| p.exists()) {
        drives.push(SystemDrive {
            label: "Usuario (Home)".to_string(),
            path: profile.to_string_lossy().to_string(),
            kind: "shortcut".to_string(),
        });
        for (sub, label) in [
            ("Desktop", "Escritorio"),
            ("Documents", "Documentos"),
            ("Downloads", "Descargas"),
        ] {
            let dir = profile.join(sub);
            if dir.exists() {
                drives.push(SystemDrive {
                    label: label.to_string(),
                    path: dir.to_string_lossy().to_string(),
                    kind: "shortcut".to_string(),
                });
            }
        }
    }

    drives
}

#[tauri::command]
pub fn get_default_cwd() -> String {
    home_dir()
        .or_else(|| std::env::current_dir().ok())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| ".".to_string())
}

#[tauri::command]
pub async fn list_directory(path: String) -> Result<Vec<FileEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let normalized = normalize_workspace_path(&path);
        let target = PathBuf::from(&normalized);

        if !target.exists() {
            return Err(format!("La ruta '{}' no existe", target.display()));
        }

        let entries = fs::read_dir(&target).map_err(|e| format!("Error leyendo directorio: {e}"))?;
        let mut result = Vec::new();

        for entry in entries.flatten() {
            let entry_path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            // `metadata(path)` follows symlinks/junctions, `DirEntry::metadata` does not.
            let metadata = fs::metadata(&entry_path).or_else(|_| entry.metadata()).ok();
            let is_dir = metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false);
            let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified = metadata
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);

            let extension = entry_path
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();

            result.push(FileEntry {
                name,
                path: entry_path.to_string_lossy().to_string(),
                is_dir,
                size,
                modified,
                extension,
            });
        }

        result.sort_by(|a, b| match (a.is_dir, b.is_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        });

        Ok(result)
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn read_text_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let normalized = normalize_workspace_path(&path);
        let p = Path::new(&normalized);
        if !p.is_file() {
            return Err(format!("El archivo '{}' no existe", normalized));
        }
        let meta = fs::metadata(p).map_err(|e| format!("No se pudo leer metadata: {e}"))?;
        if meta.len() > MAX_TEXT_FILE_BYTES {
            return Err("El archivo supera 1 MB (demasiado grande para vista rápida)".to_string());
        }
        let bytes = fs::read(p).map_err(|e| format!("Error leyendo archivo: {e}"))?;
        // Refuse binary / non-UTF-8 content: a lossy conversion followed by a save would corrupt the file.
        if bytes.contains(&0) {
            return Err("El archivo es binario y no se puede editar como texto".to_string());
        }
        String::from_utf8(bytes)
            .map_err(|_| "El archivo no está codificado en UTF-8; no se abre para evitar corromperlo".to_string())
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn write_text_file(path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let normalized = normalize_workspace_path(&path);
        fs::write(&normalized, content).map_err(|e| format!("Error guardando archivo: {e}"))
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

/// Where images pasted into a terminal are kept: agent CLIs read a picture from a file path.
pub(crate) fn pasted_images_dir() -> PathBuf {
    std::env::temp_dir().join("maquina-pegados")
}

/// What the first bytes say the picture is; anything else is refused.
pub(crate) fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        Some("png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("jpg")
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else {
        None
    }
}

pub(crate) fn save_pasted_image_in(dir: &Path, bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() || bytes.len() > 25 * 1024 * 1024 {
        return Err("La imagen debe ocupar como máximo 25 MB".into());
    }
    let ext = image_extension(bytes).ok_or("El portapapeles no contiene una imagen PNG, JPEG, WebP o GIF")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    // pictures older than three days are no longer in any conversation
    if let Ok(entries) = fs::read_dir(dir) {
        let cutoff = std::time::SystemTime::now() - Duration::from_secs(3 * 24 * 3600);
        for entry in entries.flatten() {
            if entry.metadata().and_then(|m| m.modified()).map(|t| t < cutoff).unwrap_or(false) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let name = format!("imagen-{}-{}.{ext}", chrono::Local::now().format("%Y%m%d-%H%M%S"), &uuid::Uuid::new_v4().simple().to_string()[..6]);
    let target = dir.join(name);
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&target).map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    Ok(target.to_string_lossy().to_string())
}

/// Saves an image pasted into a terminal and returns its path, which is what gets typed for the agent.
#[tauri::command]
pub async fn save_pasted_image(bytes: Vec<u8>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || save_pasted_image_in(&pasted_images_dir(), &bytes))
        .await
        .map_err(|e| format!("Error interno: {e}"))?
}

/// The image on the system clipboard, as picture bytes. WebKitGTK (Linux) implements neither
/// `navigator.clipboard.read` nor any clipboard bridge, so the picture is read with the tool every
/// desktop has: `wl-paste` under Wayland (Omarchy/Hyprland), `xclip` under X11. None of them or an
/// empty clipboard returns null, and pasting falls back to text as usual. Windows reads the
/// clipboard in the frontend and never calls this.
#[tauri::command]
pub async fn clipboard_image() -> Result<Option<Vec<u8>>, String> {
    #[cfg(not(target_os = "linux"))]
    {
        Ok(None)
    }
    #[cfg(target_os = "linux")]
    {
        tauri::async_runtime::spawn_blocking(|| {
            let targets: [(&str, Vec<&str>); 4] = [
                ("wl-paste", vec!["-t", "image/png"]),
                ("wl-paste", vec!["-t", "image/jpeg"]),
                ("xclip", vec!["-selection", "clipboard", "-t", "image/png", "-o"]),
                ("xclip", vec!["-selection", "clipboard", "-t", "image/jpeg", "-o"]),
            ];
            for (program, args) in targets {
                let Ok(out) = std::process::Command::new(program)
                    .args(&args)
                    .stdin(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .output()
                else { continue };
                if out.status.success() && !out.stdout.is_empty() && image_extension(&out.stdout).is_some() {
                    return Ok(Some(out.stdout));
                }
            }
            Ok(None)
        })
        .await
        .map_err(|e| format!("Error interno: {e}"))?
    }
}

#[tauri::command]
pub async fn write_bot_reference(path: String, bytes: Vec<u8>) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > 5 * 1024 * 1024 {
        return Err("La imagen debe ocupar como máximo 5 MB".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let normalized = normalize_workspace_path(&path);
        let target = Path::new(&normalized);
        let valid_name = target.file_name().and_then(|n| n.to_str()).map(|name| {
            name.starts_with("referencia-") && [".png", ".jpg", ".webp"].iter().any(|ext| name.ends_with(ext))
                && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'.')
        }).unwrap_or(false);
        if !valid_name || target.parent().and_then(Path::file_name).and_then(|n| n.to_str()) != Some("bots") {
            return Err("Ruta de referencia inválida".into());
        }
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(target).map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn create_fs_item(path: String, is_dir: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let normalized = normalize_workspace_path(&path);
        let target = Path::new(&normalized);
        if target.exists() {
            return Err(format!("'{}' ya existe", normalized));
        }
        if is_dir {
            fs::create_dir_all(target).map_err(|e| format!("Error creando carpeta: {e}"))
        } else {
            if let Some(parent) = target.parent() {
                let _ = fs::create_dir_all(parent);
            }
            // create_new fails instead of truncating if the file appears between the check and the write
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)
                .map(|_| ())
                .map_err(|e| format!("Error creando archivo: {e}"))
        }
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn delete_fs_item(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let normalized = normalize_workspace_path(&path);
        let p = Path::new(&normalized);
        if !p.exists() {
            return Ok(());
        }

        // Never allow wiping a drive root or the user's home directory.
        let canonical = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        let is_home = home_dir()
            .and_then(|h| h.canonicalize().ok())
            .map(|h| h == canonical)
            .unwrap_or(false);
        if canonical.parent().is_none() || is_home {
            return Err("Por seguridad no se puede eliminar una unidad raíz ni la carpeta de usuario".to_string());
        }

        // symlink_metadata so that deleting a link/junction never recurses into its target
        let is_link = fs::symlink_metadata(p)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        if p.is_dir() && !is_link {
            fs::remove_dir_all(p).map_err(|e| format!("Error eliminando carpeta: {e}"))
        } else if p.is_dir() {
            fs::remove_dir(p).map_err(|e| format!("Error eliminando enlace: {e}"))
        } else {
            fs::remove_file(p).map_err(|e| format!("Error eliminando archivo: {e}"))
        }
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn rename_fs_item(old_path: String, new_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let old_n = normalize_workspace_path(&old_path);
        let new_n = normalize_workspace_path(&new_path);
        if Path::new(&new_n).exists() {
            return Err(format!("'{}' ya existe", new_n));
        }
        fs::rename(&old_n, &new_n).map_err(|e| format!("Error renombrando: {e}"))
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

/// Explicit user action; pass the selected file as one argument, never through a shell.
#[tauri::command]
pub async fn open_file_external(path: String) -> Result<(), String> {
    let file = PathBuf::from(path);
    if !file.is_file() { return Err("El archivo no existe".into()); }
    #[cfg(target_os = "windows")]
    let mut command = std::process::Command::new("explorer.exe");
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    command.arg(file).spawn().map_err(|e| format!("No se pudo abrir el archivo: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn open_in_explorer(path: String) -> Result<(), String> {
    let normalized = normalize_workspace_path(&path);
    let p = Path::new(&normalized);

    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer.exe");
        if p.is_file() {
            cmd.arg(format!("/select,{}", normalized));
        } else {
            cmd.arg(&normalized);
        }
        cmd.spawn()
            .map_err(|e| format!("No se pudo abrir Explorer: {e}"))?;
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if p.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(&normalized)
            .spawn()
            .map_err(|e| format!("No se pudo abrir Finder: {e}"))?;
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = if p.is_file() { p.parent().unwrap_or(p) } else { p };
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("No se pudo abrir el explorador de archivos: {e}"))?;
    }

    Ok(())
}

fn percent_decode(input: &str) -> String {
    let raw = input.as_bytes();
    let mut bytes = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' && i + 2 < raw.len() {
            if let (Some(h), Some(l)) = (
                (raw[i + 1] as char).to_digit(16),
                (raw[i + 2] as char).to_digit(16),
            ) {
                bytes.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        // '+' is NOT a space in a path component: it is a valid file-name character
        bytes.push(raw[i]);
        i += 1;
    }
    String::from_utf8_lossy(&bytes).to_string()
}

fn percent_encode_path(input: &str) -> String {
    let mut out = String::new();
    for b in input.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// Only well-known media types are ever served; everything else is refused.
fn mime_for_ext(ext: &str) -> Option<&'static str> {
    Some(match ext.to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" | "aac" => "audio/mp4",
        "pdf" => "application/pdf",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

fn write_status(stream: &mut TcpStream, status: &str) {
    let _ = stream.write_all(
        format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
    );
}

/// Reads the request head (up to the blank line) with a hard size cap.
fn read_request_head(stream: &TcpStream) -> Option<Vec<String>> {
    let mut reader = BufReader::new(stream.take(MAX_REQUEST_HEAD_BYTES as u64));
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).ok()?;
        if n == 0 {
            return None;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']).to_string();
        if trimmed.is_empty() {
            break;
        }
        lines.push(trimmed);
    }
    Some(lines)
}

/// Parses `bytes=a-b`, `bytes=a-` and `bytes=-n`. Returns an inclusive (start, end) range.
fn parse_range(spec: &str, total_len: u64) -> Option<(u64, u64)> {
    let spec = spec.strip_prefix("bytes=")?;
    let first = spec.split(',').next()?;
    let (a, b) = first.split_once('-')?;
    if total_len == 0 {
        return None;
    }
    if a.trim().is_empty() {
        let suffix: u64 = b.trim().parse().ok()?;
        if suffix == 0 {
            return None;
        }
        return Some((total_len.saturating_sub(suffix), total_len - 1));
    }
    let start: u64 = a.trim().parse().ok()?;
    let end: u64 = if b.trim().is_empty() {
        total_len - 1
    } else {
        b.trim().parse::<u64>().ok()?.min(total_len - 1)
    };
    if start > end || start >= total_len {
        return None;
    }
    Some((start, end))
}

fn handle_media_connection(mut stream: TcpStream, port: u16, token: &str) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let Some(head) = read_request_head(&stream) else { return };
    let Some(request_line) = head.first() else { return };
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 || (parts[0] != "GET" && parts[0] != "HEAD") {
        return write_status(&mut stream, "405 Method Not Allowed");
    }
    let is_head = parts[0] == "HEAD";

    let header = |name: &str| -> Option<&str> {
        head.iter().skip(1).find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim().eq_ignore_ascii_case(name).then(|| v.trim())
        })
    };

    // DNS-rebinding guard: only accept requests addressed to our loopback socket
    let host_ok = header("host")
        .map(|h| h == format!("127.0.0.1:{port}") || h == format!("localhost:{port}"))
        .unwrap_or(false);
    if !host_ok {
        return write_status(&mut stream, "403 Forbidden");
    }

    let target = parts[1];
    let (route, query) = target.split_once('?').unwrap_or((target, ""));
    if route != format!("/media/{token}") {
        return write_status(&mut stream, "403 Forbidden");
    }
    let Some(raw_path) = query
        .split('&')
        .find_map(|kv| kv.strip_prefix("path="))
    else {
        return write_status(&mut stream, "400 Bad Request");
    };
    let file_path_str = percent_decode(raw_path);

    let p = Path::new(&file_path_str);
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_string())
        .unwrap_or_default();
    let Some(mime) = mime_for_ext(&ext) else {
        return write_status(&mut stream, "415 Unsupported Media Type");
    };
    if !p.is_file() {
        return write_status(&mut stream, "404 Not Found");
    }

    let Ok(mut file) = fs::File::open(p) else {
        return write_status(&mut stream, "404 Not Found");
    };
    let Ok(meta) = file.metadata() else { return };
    let total_len = meta.len();

    let (status, start, len, content_range) = match header("range") {
        Some(spec) => match parse_range(spec, total_len) {
            Some((s, e)) => (
                "206 Partial Content",
                s,
                e - s + 1,
                Some(format!("Content-Range: bytes {s}-{e}/{total_len}\r\n")),
            ),
            None => {
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total_len}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                );
                return;
            }
        },
        None => ("200 OK", 0, total_len, None),
    };

    let head_out = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nX-Content-Type-Options: nosniff\r\n{}Content-Length: {len}\r\nConnection: close\r\n\r\n",
        content_range.unwrap_or_default()
    );
    if stream.write_all(head_out.as_bytes()).is_err() || is_head {
        return;
    }
    if file.seek(SeekFrom::Start(start)).is_err() {
        return;
    }
    // Stream in bounded chunks instead of buffering the whole (possibly multi-GB) file in memory
    let _ = std::io::copy(&mut file.take(len), &mut stream);
}

fn ensure_media_server() -> Result<(u16, String), String> {
    if let Some((port, token)) = MEDIA_SERVER.get() {
        return Ok((*port, token.clone()));
    }

    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Error iniciando servidor multimedia local: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let token = uuid::Uuid::new_v4().simple().to_string();

    // If another thread won the race, use its server and let this listener drop
    if MEDIA_SERVER.set((port, token.clone())).is_err() {
        let (p, t) = MEDIA_SERVER.get().expect("media server initialised");
        return Ok((*p, t.clone()));
    }

    let server_token = token.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let token = server_token.clone();
            std::thread::spawn(move || handle_media_connection(stream, port, &token));
        }
    });

    Ok((port, token))
}

#[tauri::command]
pub async fn get_media_stream_url(path: String) -> Result<String, String> {
    let normalized = normalize_workspace_path(&path);
    let p = Path::new(&normalized);
    if !p.is_file() {
        return Err(format!("El archivo '{}' no existe", normalized));
    }
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_string())
        .unwrap_or_default();
    if mime_for_ext(&ext).is_none() {
        return Err(format!("Tipo de archivo '.{ext}' no soportado para vista previa multimedia"));
    }
    let (port, token) = ensure_media_server()?;
    let encoded = percent_encode_path(&normalized);
    Ok(format!("http://127.0.0.1:{port}/media/{token}?path={encoded}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pasted_images_keep_their_type_and_refuse_other_files() {
        let dir = std::env::temp_dir().join(format!("maquina-paste-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let png = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0];
        let path = save_pasted_image_in(&dir, &png).unwrap();
        assert!(path.ends_with(".png") && Path::new(&path).exists(), "{path}");
        assert!(save_pasted_image_in(&dir, &[0xff, 0xd8, 0xff, 0xe0]).unwrap().ends_with(".jpg"));
        assert!(save_pasted_image_in(&dir, b"#!/bin/sh\nrm -rf /").is_err());
        assert!(save_pasted_image_in(&dir, &[]).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn range_parsing() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=900-", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=0-5000", 1000), Some((0, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=5-2", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);
    }

    #[test]
    fn sidebar_file_lifecycle() {
        use tauri::async_runtime::block_on;
        let base = std::env::temp_dir().join(format!("maquina-sidebar-fs-{}", uuid::Uuid::new_v4()));
        let root = base.to_string_lossy().to_string();
        block_on(create_fs_item(root.clone(), true)).unwrap();
        let path = base.join("archivo con espacios.txt").to_string_lossy().to_string();
        block_on(create_fs_item(path.clone(), false)).unwrap();
        block_on(write_text_file(path.clone(), "texto editado\n".into())).unwrap();
        assert_eq!(block_on(read_text_file(path.clone())).unwrap(), "texto editado\n");
        let entries = block_on(list_directory(root.clone())).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "archivo con espacios.txt");
        assert!(!entries[0].is_dir);
        assert!(block_on(read_text_file(base.join("missing.txt").to_string_lossy().to_string())).is_err());
        block_on(delete_fs_item(path)).unwrap();
        assert!(block_on(list_directory(root.clone())).unwrap().is_empty());
        block_on(delete_fs_item(root)).unwrap();
    }

    #[test]
    fn percent_roundtrip_keeps_plus() {
        let original = "C:\\a b\\c+d é.mp4";
        assert_eq!(percent_decode(&percent_encode_path(original)), original);
    }

    #[test]
    fn only_media_extensions_are_served() {
        assert!(mime_for_ext("mp4").is_some());
        assert!(mime_for_ext("PNG").is_some());
        assert!(mime_for_ext("rs").is_none());
        assert!(mime_for_ext("exe").is_none());
        assert!(mime_for_ext("").is_none());
    }
}
