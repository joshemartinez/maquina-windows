//! Community widgets: small web pages the user drops into `<app data>/widgets/<id>/`. They run in a sandboxed iframe
//! and talk to Maquina only through the permission-gated message API (see docs/widget-api.md); this file just finds
//! them on disk and hands their HTML to the UI.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const KNOWN_PERMISSIONS: &[&str] = &[
    "workspace.read",
    "terminals.read",
    "terminals.write",
    "browser.open",
    "notify",
    "storage",
];

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct WidgetManifest {
    #[serde(default)]
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub permissions: Vec<String>,
}

fn default_entry() -> String {
    "index.html".to_string()
}

fn widgets_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("widgets");
    std::fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear la carpeta de widgets: {e}"))?;
    Ok(dir)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

fn read_manifest(dir: &Path, id: &str) -> Result<WidgetManifest, String> {
    let raw = std::fs::read_to_string(dir.join("widget.json")).map_err(|_| format!("'{id}' no tiene widget.json"))?;
    let mut m: WidgetManifest = serde_json::from_str(&raw).map_err(|e| format!("widget.json de '{id}' inválido: {e}"))?;
    m.id = id.to_string();
    m.permissions.retain(|p| KNOWN_PERMISSIONS.contains(&p.as_str()));
    m.permissions.dedup();
    if m.title.trim().is_empty() {
        m.title = id.to_string();
    }
    Ok(m)
}

/// A relative path that stays inside the widget folder.
fn safe_join(dir: &Path, rel: &str) -> Option<PathBuf> {
    let p = Path::new(rel);
    if rel.is_empty() || p.is_absolute() || p.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
        return None;
    }
    Some(dir.join(p))
}

#[tauri::command]
pub async fn widget_list(app: AppHandle) -> Result<Vec<WidgetManifest>, String> {
    let root = widgets_root(&app)?;
    let mut found = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let id = entry.file_name().to_string_lossy().to_string();
            if entry.path().is_dir() && valid_id(&id) {
                if let Ok(m) = read_manifest(&entry.path(), &id) {
                    found.push(m);
                }
            }
        }
    }
    found.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
    Ok(found)
}

#[tauri::command]
pub async fn widget_load(app: AppHandle, id: String) -> Result<WidgetManifest, String> {
    if !valid_id(&id) {
        return Err("Identificador de widget inválido".to_string());
    }
    let dir = widgets_root(&app)?.join(&id);
    read_manifest(&dir, &id)
}

#[tauri::command]
pub async fn widget_folder(app: AppHandle) -> Result<String, String> {
    Ok(widgets_root(&app)?.to_string_lossy().to_string())
}

const EXAMPLE_MANIFEST: &str = r#"{
  "title": "Monitor de terminales",
  "description": "Muestra las últimas líneas de cada terminal y te deja mandarles Enter o Ctrl+C.",
  "version": "1.0.0",
  "author": "Maquina",
  "entry": "index.html",
  "permissions": ["terminals.read", "terminals.write", "notify"]
}
"#;

const EXAMPLE_HTML: &str = include_str!("widget_example.html");

/// Writes the sample widget (once) so there is something to copy from.
#[tauri::command]
pub async fn widget_create_example(app: AppHandle) -> Result<String, String> {
    let dir = widgets_root(&app)?.join("monitor-de-terminales");
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("widget.json"), EXAMPLE_MANIFEST).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("index.html"), EXAMPLE_HTML).map_err(|e| e.to_string())?;
    }
    Ok("monitor-de-terminales".to_string())
}


const SDK_PATH: &str = "/__maquina_sdk.js";
const SDK_JS: &str = include_str!("widget_sdk.js");

/// Widgets are code written by someone else: they run offline (no network of any kind) and can only reach Maquina
/// through the message API. These headers are what enforce the "offline" part, whatever the widget's HTML says.
const WIDGET_CSP: &str = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; \
img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("woff2") => "font/woff2",
        Some("txt") | Some("md") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Puts the SDK in front of the widget's own scripts.
fn inject_sdk(html: &str) -> String {
    let tag = format!("<script src=\"{SDK_PATH}\"></script>");
    match html.to_ascii_lowercase().find("<head>") {
        Some(at) => format!("{}{}{}", &html[..at + 6], tag, &html[at + 6..]),
        None => format!("{tag}{html}"),
    }
}

/// Answers `GET /<widget id>/<file>` for the `mqwidget` protocol: (status, content type, body).
pub fn serve_widget_file(root: &Path, url_path: &str) -> (u16, &'static str, Vec<u8>) {
    let not_found = || (404, "text/plain; charset=utf-8", b"No encontrado".to_vec());
    if url_path == SDK_PATH {
        return (200, "text/javascript; charset=utf-8", SDK_JS.as_bytes().to_vec());
    }
    let trimmed = url_path.trim_start_matches('/');
    let Some((id, rel)) = trimmed.split_once('/') else { return not_found() };
    let rel = rel.split(['?', '#']).next().unwrap_or("");
    if !valid_id(id) {
        return not_found();
    }
    let dir = root.join(id);
    let Some(path) = safe_join(&dir, rel) else { return not_found() };
    // a symlink must not lead out of the widget folder
    let (Ok(real), Ok(real_dir)) = (path.canonicalize(), dir.canonicalize()) else { return not_found() };
    if !real.starts_with(&real_dir) || !real.is_file() {
        return not_found();
    }
    if std::fs::metadata(&real).map(|m| m.len() > MAX_FILE_BYTES).unwrap_or(true) {
        return (413, "text/plain; charset=utf-8", b"Archivo demasiado grande".to_vec());
    }
    let Ok(bytes) = std::fs::read(&real) else { return not_found() };
    let ctype = content_type(&real);
    if ctype.starts_with("text/html") {
        let html = String::from_utf8_lossy(&bytes);
        return (200, ctype, inject_sdk(&html).into_bytes());
    }
    (200, ctype, bytes)
}

/// Registered in `run()` as the `mqwidget` scheme.
pub fn handle_protocol(app: &AppHandle, request: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    // a bot's visual answer: same host, its own stricter policy (see team/views.rs)
    let view = request.uri().path().starts_with("/__botview/");
    let (status, ctype, body) = if view {
        let (status, body) = crate::team::views::serve(app, request.uri().query().unwrap_or(""));
        (status, if status == 200 { "text/html; charset=utf-8" } else { "text/plain; charset=utf-8" }, body)
    } else {
        match widgets_root(app) {
            Ok(root) => serve_widget_file(&root, request.uri().path()),
            Err(_) => (500, "text/plain; charset=utf-8", b"Sin carpeta de widgets".to_vec()),
        }
    };
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", ctype)
        .header("Content-Security-Policy", if view { crate::team::views::VIEW_CSP } else { WIDGET_CSP })
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*")
        .body(body)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_paths_are_confined() {
        assert!(valid_id("mi-widget_2"));
        assert!(!valid_id("../x"));
        assert!(!valid_id("Mayus"));
        assert!(!valid_id(""));
        let dir = Path::new("C:\\w");
        assert!(safe_join(dir, "a/b.js").is_some());
        assert!(safe_join(dir, "../b.js").is_none());
        // a drive-prefixed path is only absolute on Windows
        #[cfg(windows)]
        assert!(safe_join(dir, "C:\\Windows\\x").is_none());
        assert!(safe_join(dir, "/etc/passwd").is_none());
    }

    #[test]
    fn protocol_serves_widget_files_with_the_sdk_and_stays_inside_the_folder() {
        let root = std::env::temp_dir().join(format!("maquina-widget-serve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("mi-widget")).unwrap();
        std::fs::write(root.join("mi-widget").join("index.html"), "<html><head><title>x</title></head><body>hola</body></html>").unwrap();
        std::fs::write(root.join("mi-widget").join("app.js"), "var a=1;").unwrap();
        std::fs::write(root.join("secreto.txt"), "no").unwrap();

        let (status, ctype, body) = serve_widget_file(&root, "/mi-widget/index.html");
        let html = String::from_utf8(body).unwrap();
        assert_eq!((status, ctype), (200, "text/html; charset=utf-8"));
        assert!(html.starts_with("<html><head><script src=\"/__maquina_sdk.js\"></script>"), "{html}");

        let (status, ctype, body) = serve_widget_file(&root, "/mi-widget/app.js?v=2");
        assert_eq!((status, ctype, body.as_slice()), (200, "text/javascript; charset=utf-8", &b"var a=1;"[..]));

        let (status, _, body) = serve_widget_file(&root, "/__maquina_sdk.js");
        assert_eq!(status, 200);
        assert!(String::from_utf8(body).unwrap().contains("window.maquina"));

        for attack in ["/mi-widget/../secreto.txt", "/mi-widget/%2e%2e/secreto.txt", "/../secreto.txt", "/MI-WIDGET/index.html", "/mi-widget/nada.js", "/mi-widget/"] {
            assert_eq!(serve_widget_file(&root, attack).0, 404, "{attack}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn csp_forbids_every_network_path() {
        for needle in ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'"] {
            assert!(WIDGET_CSP.contains(needle), "{needle}");
        }
        assert!(!WIDGET_CSP.contains("http"));
    }

    #[test]
    fn unknown_permissions_are_dropped() {
        let dir = std::env::temp_dir().join(format!("maquina-widget-manifest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("widget.json"), r#"{"title":"X","permissions":["notify","root.everything","notify"]}"#).unwrap();
        let m = read_manifest(&dir, "x").unwrap();
        assert_eq!(m.permissions, vec!["notify"]);
        assert_eq!(m.entry, "index.html");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
