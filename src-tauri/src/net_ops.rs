use serde::Serialize;
use std::collections::HashMap;
use std::net::{SocketAddr, TcpStream};
use std::sync::LazyLock;
use std::thread;
use std::time::Duration;
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, WebviewUrl,
    WebviewWindowBuilder,
};

#[path = "browser_regions.rs"]
pub(crate) mod browser_regions;

/// Last known address of every embedded browser. Plain mutex, locked only for quick reads and writes.
static CHILD_WEBVIEW_STATE: LazyLock<parking_lot::Mutex<HashMap<String, String>>> =
    LazyLock::new(|| parking_lot::Mutex::new(HashMap::new()));

// A bot tool and the side panel can request the same browser concurrently.
// Keep this separate from URL state, which navigation callbacks access on the main thread.
static CHILD_WEBVIEW_CREATION: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Keys the page itself would swallow. The embedded page owns the keyboard while it has focus, so Ctrl+S (show or
/// hide the browser's side bar) is reported to the app by "navigating" to a private address, which `on_navigation`
/// below turns into an event and cancels. A page that handles Ctrl+S on its own (a web editor saving) keeps it.
const HOTKEY_SCRIPT: &str = r#"
(function() {
  if (window.__maquinaHotkeys) return;
  window.__maquinaHotkeys = true;
  // Enter in a text box while the system keyboard (IME, text suggestions) claims a composition that never started: the
  // page gets isComposing or key "Process" instead of a plain Enter, so a box that only acts on a clean Enter (Brave's
  // search box, chat boxes) inserts a line break instead. The page gets a clean Enter instead; if nobody takes it, it is
  // a new line as before. A real composition (compositionstart seen) is left alone: there Enter confirms the text.
  var composing = false;
  document.addEventListener('compositionstart', function() { composing = true; }, true);
  document.addEventListener('compositionend', function() { composing = false; }, true);
  var lastEnter = null;
  var isSearchBox = function(t) {
    var form = t.form;
    var text = (t.id || '') + ' ' + (t.getAttribute('role') || '') + ' ' + (form ? form.getAttribute('role') || '' : '');
    return t.name === 'q' || /search|combobox/i.test(text);
  };
  window.addEventListener('keydown', function(e) {
    if (!e.isTrusted || (e.code !== 'Enter' && e.code !== 'NumpadEnter' && e.key !== 'Enter')) return;
    var t = e.target;
    if (!t || t.tagName !== 'TEXTAREA') return;
    lastEnter = { key: e.key, code: e.code, keyCode: e.keyCode, isComposing: e.isComposing, composing: composing, shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, host: location.hostname, at: Date.now(), search: isSearchBox(t) };
    if (composing || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    if (!(e.isComposing || e.key === 'Process' || e.keyCode === 229)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    var clean = new KeyboardEvent('keydown', { key: 'Enter', code: e.code || 'Enter', bubbles: true, cancelable: true, composed: true });
    try {
      Object.defineProperty(clean, 'keyCode', { get: function() { return 13; } });
      Object.defineProperty(clean, 'which', { get: function() { return 13; } });
    } catch (_) {}
    if (t.dispatchEvent(clean)) {
      try { document.execCommand('insertText', false, String.fromCharCode(10)); } catch (_) {}
    }
  }, true);
  // Still a line break in a search box right after Enter: note what the key looked like, for diagnosis.
  document.addEventListener('input', function(e) {
    if (e.inputType !== 'insertLineBreak' && e.inputType !== 'insertParagraph') return;
    var info = lastEnter;
    lastEnter = null;
    if (!info || !info.search || Date.now() - info.at > 1500) return;
    try { window.location.href = 'maquina-hotkey://keylog/' + encodeURIComponent(JSON.stringify(info)); } catch (_) {}
  }, true);
  window.addEventListener('keydown', function(e) {
    if (e.defaultPrevented || e.repeat) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      try { window.location.href = 'maquina-hotkey://sidebar/' + Date.now(); } catch (_) {}
    }
  });
  // A video that goes full screen (YouTube, an embedded player) only fills the browser's own box. The app makes that box
  // as big as the window while the page asks for it, so it needs to know: same private-address trick as Ctrl+S.
  // Only the top document reports it: a player inside an iframe makes the iframe the full screen element of the top one.
  if (window.top === window) {
    var fullscreen = false;
    var reportFullscreen = function() {
      var on = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (on === fullscreen) return;
      fullscreen = on;
      try { window.location.href = 'maquina-hotkey://' + (on ? 'fullscreen-on' : 'fullscreen-off') + '/' + Date.now(); } catch (_) {}
    };
    document.addEventListener('fullscreenchange', reportFullscreen, true);
    document.addEventListener('webkitfullscreenchange', reportFullscreen, true);
  }
})();
"#;

/// Brave Search renders its query bar as a `<textarea id="searchbox">`. If WebView2 delivers Enter before page hydration
/// or without the site cancelling default behaviour, `<textarea>` inserts a newline instead of submitting the search.
const BRAVE_SEARCH_ENTER_SCRIPT: &str = r#"
(function() {
  if (window.__maquinaBraveSearchEnter) return;
  window.__maquinaBraveSearchEnter = true;
  if (!/(^|\.)search\.brave\.com$/i.test(location.hostname)) return;

  var lastShiftEnterAt = 0;
  var isBraveSearchBox = function(el) {
    if (!el || el.tagName !== 'TEXTAREA') return false;
    return el.id === 'searchbox'
      || el.getAttribute('name') === 'q'
      || el.getAttribute('enterkeyhint') === 'search'
      || el.getAttribute('data-testid') === 'searchbox';
  };

  var submitSearch = function(el) {
    var clean = el.value.replace(/[\r\n]+/g, ' ').trim();
    if (!clean) return;
    if (el.value !== clean) el.value = clean;
    var form = el.form || el.closest('form');
    if (!form) {
      window.location.href = 'https://search.brave.com/search?q=' + encodeURIComponent(clean);
      return;
    }
    var btn = form.querySelector('#submit-button-hidden, button[type="submit"], input[type="submit"]');
    if (typeof form.requestSubmit === 'function') {
      try { form.requestSubmit(btn || undefined); return; } catch (_) {}
    }
    if (btn && typeof btn.click === 'function') { btn.click(); return; }
    form.submit();
  };

  window.addEventListener('keydown', function(e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key !== 'Enter' && e.code !== 'NumpadEnter') return;
    if (e.shiftKey) { lastShiftEnterAt = Date.now(); return; }
    if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
    var target = e.target;
    if (!isBraveSearchBox(target)) return;
    e.preventDefault();
    submitSearch(target);
  }, false);

  window.addEventListener('beforeinput', function(e) {
    if (e.defaultPrevented || e.inputType !== 'insertLineBreak') return;
    if (Date.now() - lastShiftEnterAt < 100) return;
    var target = e.target;
    if (!isBraveSearchBox(target)) return;
    e.preventDefault();
    submitSearch(target);
  }, false);
})();
"#;

/// Instant YouTube & cosmetic ad-blocker booster that runs alongside the native uBlock Origin extension
const UBLOCK_YOUTUBE_SHIELD_SCRIPT: &str = r#"
(function() {
  try {
    const injectCosmeticShield = () => {
      if (document.getElementById('maquina-ublock-cosmetic')) return;
      const style = document.createElement('style');
      style.id = 'maquina-ublock-cosmetic';
      style.textContent = `
        ytd-ad-slot-renderer,
        ytd-in-feed-ad-layout-renderer,
        ytd-banner-promo-renderer,
        ytd-statement-banner-renderer,
        ytd-DisplayAdRenderer,
        ytd-promoted-sparkles-web-renderer,
        ytd-promoted-video-renderer,
        ytd-compact-promoted-video-renderer,
        #masthead-ad,
        #player-ads,
        .ytp-ad-overlay-container,
        .ytp-ad-message-container,
        .ytp-ad-image-overlay,
        .ytd-mealbar-promo-renderer,
        tp-yt-paper-dialog:has(yt-mealbar-promo-renderer) {
          display: none !important;
        }
      `;
      (document.head || document.documentElement).appendChild(style);
    };

    const skipYouTubeAds = () => {
      injectCosmeticShield();
      if (!location.hostname.includes('youtube.com')) return;
      const skipBtns = document.querySelectorAll(
        '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, .ytp-ad-overlay-close-button'
      );
      skipBtns.forEach((btn) => {
        if (btn && typeof btn.click === 'function') btn.click();
      });
      const player = document.querySelector('.html5-video-player');
      if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
        const video = player.querySelector('video');
        if (video) {
          video.muted = true;
          video.playbackRate = 16;
          if (Number.isFinite(video.duration) && video.duration > 0) {
            video.currentTime = video.duration;
          }
        }
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', skipYouTubeAds, { once: true });
    } else {
      skipYouTubeAds();
    }
    // The interval only earns its keep on YouTube itself: everywhere else it woke every
    // frame of every page forever just to check a hostname and return.
    if (location.hostname.includes('youtube.com')) {
      setInterval(skipYouTubeAds, 350);
    }
  } catch (_) {}
})();
"#;

/// Instant Dark Reader companion script that runs when `darkreader.chromium` is enabled
const DARK_READER_SHIELD_SCRIPT: &str = r#"
(function() {
  try {
    const applyDarkMeta = () => {
      if (!document.head) return;
      if (!document.getElementById('maquina-darkreader-meta')) {
        const meta = document.createElement('meta');
        meta.id = 'maquina-darkreader-meta';
        meta.name = 'color-scheme';
        meta.content = 'dark';
        document.head.appendChild(meta);
      }
      document.documentElement.style.colorScheme = 'dark';
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', applyDarkMeta, { once: true });
    } else {
      applyDarkMeta();
    }
  } catch (_) {}
})();
"#;

#[derive(Serialize, Clone)]
pub struct BrowserExtensionInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub enabled: bool,
    pub builtin: bool,
    pub path: String,
}

fn extensions_store_dir(app: &AppHandle) -> std::path::PathBuf {
    let base = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("maquina-webview2"));
    let dir = base.join("extensions-store");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn active_extensions_dir(app: &AppHandle) -> std::path::PathBuf {
    let base = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("maquina-webview2"));
    let dir = base.join("extensions-active");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn extensions_state_file(app: &AppHandle) -> std::path::PathBuf {
    let base = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("maquina-webview2"));
    let _ = std::fs::create_dir_all(&base);
    base.join("extensions-state.json")
}

fn load_extensions_enabled_map(app: &AppHandle) -> HashMap<String, bool> {
    let path = extensions_state_file(app);
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(map) = serde_json::from_str::<HashMap<String, bool>>(&raw) {
            return map;
        }
    }
    HashMap::new()
}

fn save_extensions_enabled_map(app: &AppHandle, map: &HashMap<String, bool>) {
    let path = extensions_state_file(app);
    if let Ok(raw) = serde_json::to_string_pretty(map) {
        let _ = std::fs::write(path, raw);
    }
}

fn read_extension_metadata(folder: &std::path::Path, id: &str, enabled: bool) -> Option<BrowserExtensionInfo> {
    let manifest_path = folder.join("manifest.json");
    if !manifest_path.is_file() {
        return None;
    }
    let raw = std::fs::read_to_string(&manifest_path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;

    let raw_name = json
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(id);
    let raw_desc = json
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let version = json
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("1.0.0")
        .to_string();

    let (name, description, builtin) = if id == "uBlock0.chromium" {
        (
            "uBlock Origin".to_string(),
            "Bloqueador eficiente de anuncios, popups y rastreadores para Chromium / WebView2.".to_string(),
            true,
        )
    } else if id == "darkreader.chromium" {
        (
            "Dark Reader".to_string(),
            "Modo oscuro inteligente en tiempo real para todos los sitios web.".to_string(),
            true,
        )
    } else {
        let clean_name = if raw_name.starts_with("__MSG_") {
            id.replace(".chromium", "")
        } else {
            raw_name.to_string()
        };
        let clean_desc = if raw_desc.starts_with("__MSG_") || raw_desc.is_empty() {
            format!("Extensión Chromium instalada en {}", folder.display())
        } else {
            raw_desc.to_string()
        };
        (clean_name, clean_desc, false)
    };

    Some(BrowserExtensionInfo {
        id: id.to_string(),
        name,
        version,
        description,
        enabled,
        builtin,
        path: folder.to_string_lossy().to_string(),
    })
}

fn collect_installed_extensions(app: &AppHandle) -> Vec<BrowserExtensionInfo> {
    let store = extensions_store_dir(app);
    let enabled_map = load_extensions_enabled_map(app);
    let mut items = Vec::new();

    if let Ok(entries) = std::fs::read_dir(&store) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let id = entry.file_name().to_string_lossy().to_string();
                let enabled = *enabled_map.get(&id).unwrap_or(&true);
                if let Some(info) = read_extension_metadata(&path, &id, enabled) {
                    items.push(info);
                }
            }
        }
    }

    items.sort_by(|a, b| b.builtin.cmp(&a.builtin).then_with(|| a.name.cmp(&b.name)));
    items
}

/// Extension ids become directory names under the store: a single plain component, never a path.
fn is_valid_extension_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && !id.contains("..")
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn ensure_valid_extension_id(id: &str) -> Result<(), String> {
    if is_valid_extension_id(id) {
        Ok(())
    } else {
        Err(format!("Identificador de extensión inválido: '{id}'"))
    }
}

#[cfg(target_os = "windows")]
fn hidden_cmd(program: &str) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new(program);
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flash
    cmd
}

#[cfg(not(target_os = "windows"))]
fn hidden_cmd(program: &str) -> std::process::Command {
    std::process::Command::new(program)
}

/// Junctions are the WebView2 extensions mirror; other platforms (WebKitGTK) never load
/// Chromium extensions, so there is nothing to mirror and nothing to remove.
fn remove_junction(path: &std::path::Path) {
    #[cfg(windows)]
    if std::fs::remove_dir(path).is_err() && path.exists() {
        let _ = hidden_cmd("cmd")
            .args(["/C", "rmdir", &path.to_string_lossy()])
            .output();
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// Makes `extensions-active` mirror exactly the enabled extensions. Existing, still-wanted junctions are
/// left untouched so webviews that are already running keep resolving their extension files.
fn sync_active_extensions_and_profile(
    app: &AppHandle,
) -> (std::path::PathBuf, Option<std::path::PathBuf>, bool, bool) {
    let items = collect_installed_extensions(app);
    let active_dir = active_extensions_dir(app);
    let store_dir = extensions_store_dir(app);

    let wanted: std::collections::HashSet<String> = items
        .iter()
        .filter(|i| i.enabled)
        .map(|i| i.id.clone())
        .collect();

    // Drop junctions of disabled/removed extensions (junction removal never touches the target files)
    if let Ok(entries) = std::fs::read_dir(&active_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !wanted.contains(&name) {
                remove_junction(&entry.path());
            }
        }
    }

    let mut enabled_ids = Vec::new();
    let mut ublock_enabled = false;
    let mut darkreader_enabled = false;

    for item in &items {
        if !item.enabled {
            continue;
        }
        if item.id == "uBlock0.chromium" {
            ublock_enabled = true;
        }
        if item.id == "darkreader.chromium" {
            darkreader_enabled = true;
        }
        enabled_ids.push(sanitize_label(&item.id));
        let target = store_dir.join(&item.id);
        let link = active_dir.join(&item.id);
        // WebKitGTK does not load Chromium extensions: only WebView2 (Windows) needs the junction mirror.
        #[cfg(windows)]
        if target.is_dir() && !link.exists() {
            let _ = hidden_cmd("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .output();
        }
        #[cfg(not(windows))]
        let _ = (&target, &link);
    }

    enabled_ids.sort();
    let profile_suffix = if enabled_ids.is_empty() {
        "no-ext".to_string()
    } else {
        enabled_ids.join("_")
    };

    let base = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("maquina-webview2"));
    let profile_dir = base.join(format!("browser-profile-{profile_suffix}"));
    let _ = std::fs::create_dir_all(&profile_dir);

    let ext_dir_opt = if enabled_ids.is_empty() {
        None
    } else {
        Some(active_dir)
    };

    (profile_dir, ext_dir_opt, ublock_enabled, darkreader_enabled)
}

async fn reload_all_child_webviews(app: &AppHandle) {
    let labels: Vec<String> = {
        let mut state = CHILD_WEBVIEW_STATE.lock();
        let keys: Vec<String> = state.keys().cloned().collect();
        state.clear();
        keys
    };

    for safe_label in labels {
        if let Some(webview) = app.get_webview(&safe_label) {
            let _ = webview.hide();
            let _ = webview.close();
        }
    }

    let _ = app.emit("browser-extensions-changed", true);
}

#[tauri::command]
pub async fn list_browser_extensions(app: AppHandle) -> Result<Vec<BrowserExtensionInfo>, String> {
    Ok(collect_installed_extensions(&app))
}

#[tauri::command]
pub async fn toggle_browser_extension(
    app: AppHandle,
    id: String,
    enabled: bool,
) -> Result<Vec<BrowserExtensionInfo>, String> {
    ensure_valid_extension_id(&id)?;
    let mut map = load_extensions_enabled_map(&app);
    map.insert(id, enabled);
    save_extensions_enabled_map(&app, &map);
    let _ = sync_active_extensions_and_profile(&app);
    reload_all_child_webviews(&app).await;
    Ok(collect_installed_extensions(&app))
}

fn copy_dir_recursive(src: &std::path::Path, dst: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("Error creando carpeta {}: {e}", dst.display()))?;
    for entry in std::fs::read_dir(src).map_err(|e| format!("Error leyendo {}: {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ty = entry.file_type().map_err(|e| e.to_string())?;
        let dest_path = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&entry.path(), &dest_path)?;
        } else {
            std::fs::copy(entry.path(), &dest_path)
                .map_err(|e| format!("Error copiando archivo: {e}"))?;
        }
    }
    Ok(())
}

fn find_manifest_root(dir: &std::path::Path) -> Option<std::path::PathBuf> {
    if dir.join("manifest.json").is_file() {
        return Some(dir.to_path_buf());
    }
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && p.join("manifest.json").is_file() {
                return Some(p);
            }
        }
    }
    None
}

const MAX_EXTENSION_DOWNLOAD_BYTES: u64 = 100 * 1024 * 1024;
const MAX_EXTENSION_UNPACKED_BYTES: u64 = 300 * 1024 * 1024;
const MAX_EXTENSION_ENTRIES: usize = 20_000;

/// Extracts a zip without invoking a shell. `enclosed_name` rejects absolute paths and `..` components
/// (zip-slip), and the size/entry caps stop zip bombs.
pub(crate) fn extract_zip(zip_path: &std::path::Path, dest: &std::path::Path) -> Result<(), String> {
    let file = std::fs::File::open(zip_path).map_err(|e| format!("No se pudo abrir el .zip: {e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("El archivo no es un .zip válido: {e}"))?;
    if archive.len() > MAX_EXTENSION_ENTRIES {
        return Err("El .zip contiene demasiados archivos".to_string());
    }

    let mut written: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Entrada de .zip dañada: {e}"))?;
        let Some(relative) = entry.enclosed_name() else {
            return Err(format!("Ruta insegura dentro del .zip: '{}'", entry.name()));
        };
        let out_path = dest.join(relative);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = std::fs::File::create(&out_path)
            .map_err(|e| format!("Error creando '{}': {e}", out_path.display()))?;
        // `take` bounds the real decompressed size even if the header lies about it
        let remaining = MAX_EXTENSION_UNPACKED_BYTES.saturating_sub(written);
        let copied = std::io::copy(&mut std::io::Read::take(&mut entry, remaining + 1), &mut out)
            .map_err(|e| format!("Error extrayendo '{}': {e}", out_path.display()))?;
        written += copied;
        if written > MAX_EXTENSION_UNPACKED_BYTES {
            return Err("El .zip descomprimido supera el límite de tamaño".to_string());
        }
    }
    Ok(())
}

/// Copies an unpacked extension into the store under `<name>.chromium` and enables it.
fn install_extension_dir(
    app: &AppHandle,
    manifest_root: &std::path::Path,
    name: &str,
) -> Result<(), String> {
    let base = sanitize_label(name);
    if base.trim_matches('_').is_empty() {
        return Err("Nombre de extensión inválido".to_string());
    }
    let ext_id = format!("{base}.chromium");
    if ext_id == "uBlock0.chromium" || ext_id == "darkreader.chromium" {
        return Err("Ese identificador está reservado para una extensión integrada".to_string());
    }
    let target_dir = extensions_store_dir(app).join(&ext_id);
    if target_dir.exists() {
        std::fs::remove_dir_all(&target_dir)
            .map_err(|e| format!("No se pudo reemplazar la extensión anterior: {e}"))?;
    }
    copy_dir_recursive(manifest_root, &target_dir)?;

    let mut map = load_extensions_enabled_map(app);
    map.insert(ext_id, true);
    save_extensions_enabled_map(app, &map);
    Ok(())
}

fn temp_extract_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("maquina_ext_unz_{}", uuid::Uuid::new_v4()))
}

#[tauri::command]
pub async fn install_browser_extension(
    app: AppHandle,
    source: String,
    name_hint: Option<String>,
) -> Result<Vec<BrowserExtensionInfo>, String> {
    let trimmed = source.trim().trim_matches('"').to_string();
    if trimmed.is_empty() {
        return Err("Debes indicar una ruta de carpeta, archivo .zip o URL .zip de extensión.".to_string());
    }
    let hint = name_hint.filter(|s| !s.trim().is_empty());

    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|e| format!("Error creando cliente HTTP: {e}"))?;
        let res = client
            .get(&trimmed)
            .send()
            .await
            .map_err(|e| format!("Error descargando extensión desde '{trimmed}': {e}"))?;
        if !res.status().is_success() {
            return Err(format!("La descarga falló con estado HTTP {}", res.status()));
        }
        if res
            .content_length()
            .map(|l| l > MAX_EXTENSION_DOWNLOAD_BYTES)
            .unwrap_or(false)
        {
            return Err("El paquete de la extensión supera el límite de 100 MB".to_string());
        }
        let bytes = res
            .bytes()
            .await
            .map_err(|e| format!("Error leyendo paquete de extensión: {e}"))?;
        if bytes.len() as u64 > MAX_EXTENSION_DOWNLOAD_BYTES {
            return Err("El paquete de la extensión supera el límite de 100 MB".to_string());
        }

        let temp_zip = std::env::temp_dir().join(format!("maquina_ext_{}.zip", uuid::Uuid::new_v4()));
        let temp_extract = temp_extract_dir();
        std::fs::write(&temp_zip, &bytes)
            .map_err(|e| format!("Error guardando temporal .zip: {e}"))?;

        let result = (|| {
            std::fs::create_dir_all(&temp_extract).map_err(|e| e.to_string())?;
            extract_zip(&temp_zip, &temp_extract)?;
            let root = find_manifest_root(&temp_extract).ok_or_else(|| {
                "El paquete descargado no contiene un manifest.json válido de Chromium.".to_string()
            })?;
            let name = hint.clone().unwrap_or_else(|| {
                root.file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "custom-ext".to_string())
            });
            install_extension_dir(&app, &root, &name)
        })();
        let _ = std::fs::remove_file(&temp_zip);
        let _ = std::fs::remove_dir_all(&temp_extract);
        result?;
    } else {
        let src_path = std::path::PathBuf::from(&trimmed);
        if !src_path.exists() {
            return Err(format!("La ruta '{}' no existe en el equipo.", trimmed));
        }

        if src_path.is_file() && trimmed.to_lowercase().ends_with(".zip") {
            let temp_extract = temp_extract_dir();
            let result = (|| {
                std::fs::create_dir_all(&temp_extract).map_err(|e| e.to_string())?;
                extract_zip(&src_path, &temp_extract)?;
                let root = find_manifest_root(&temp_extract).ok_or_else(|| {
                    "El archivo .zip no contiene un manifest.json válido.".to_string()
                })?;
                let stem = src_path
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| "custom-ext".to_string());
                install_extension_dir(&app, &root, &hint.clone().unwrap_or(stem))
            })();
            let _ = std::fs::remove_dir_all(&temp_extract);
            result?;
        } else if src_path.is_dir() {
            let Some(manifest_root) = find_manifest_root(&src_path) else {
                return Err("La carpeta seleccionada no contiene un archivo manifest.json de extensión Chromium.".to_string());
            };
            let folder_name = manifest_root
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "custom-ext".to_string());
            install_extension_dir(&app, &manifest_root, &hint.unwrap_or(folder_name))?;
        } else {
            return Err("Selecciona una carpeta con manifest.json o un archivo .zip de extensión.".to_string());
        }
    }

    let _ = sync_active_extensions_and_profile(&app);
    reload_all_child_webviews(&app).await;
    Ok(collect_installed_extensions(&app))
}

#[tauri::command]
pub async fn remove_browser_extension(
    app: AppHandle,
    id: String,
) -> Result<Vec<BrowserExtensionInfo>, String> {
    ensure_valid_extension_id(&id)?;
    if id == "uBlock0.chromium" || id == "darkreader.chromium" {
        return Err("Las extensiones integradas (uBlock Origin y Dark Reader) no se borran; puedes desactivarlas con el interruptor.".to_string());
    }
    let store = extensions_store_dir(&app);
    let target = store.join(&id);
    if target.is_dir() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| format!("Error eliminando extensión '{id}': {e}"))?;
    }
    let mut map = load_extensions_enabled_map(&app);
    map.remove(&id);
    save_extensions_enabled_map(&app, &map);

    let _ = sync_active_extensions_and_profile(&app);
    reload_all_child_webviews(&app).await;
    Ok(collect_installed_extensions(&app))
}

#[derive(Serialize, Clone)]
pub struct BrowserUrlChangedPayload {
    pub label: String,
    pub url: String,
}

#[derive(Serialize, Clone)]
pub struct PortStatus {
    pub port: u16,
    pub label: String,
    pub open: bool,
    pub url: String,
}

fn default_port_label(port: u16) -> &'static str {
    match port {
        1420 => "Tauri / Vite Dev",
        3000 => "Next.js / Node",
        3001 => "API / React Dev",
        4173 => "Vite Preview",
        4200 => "Angular CLI",
        5000 => "Flask / .NET",
        5173 => "Vite Dev Server",
        5174 => "Vite Secondary",
        8000 => "Django / FastAPI",
        8080 => "HTTP / Spring / Go",
        8888 => "Jupyter / Proxy",
        11434 => "Ollama Local LLM",
        1234 => "LM Studio API",
        _ => "Local Server",
    }
}

/// Only web URLs may be loaded in the embedded browser: no file://, tauri://, asset:// or javascript:.
fn parse_web_url(raw: &str) -> Result<tauri::Url, String> {
    let url: tauri::Url = raw
        .trim()
        .parse()
        .map_err(|e| format!("URL inválida '{raw}': {e}"))?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        other => Err(format!("Esquema de URL no permitido: '{other}'")),
    }
}

/// Exact host match (never substring: `accounts.google.com.evil.test` must not pass).
fn is_oauth_popup(url: &tauri::Url) -> bool {
    match url.host_str().unwrap_or("") {
        "accounts.google.com" | "login.microsoftonline.com" | "appleid.apple.com" => true,
        "github.com" => url.path().starts_with("/login"),
        _ => false,
    }
}

pub(crate) fn sanitize_label(label: &str) -> String {
    label
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Opens a web link in the system's default browser (terminal links, "open externally" buttons).
/// http(s) only, and launched without a shell so URL characters like `&` are never interpreted.
#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let parsed = parse_web_url(&url)?;
    let target = parsed.as_str();

    #[cfg(target_os = "windows")]
    let spawned = std::process::Command::new("explorer.exe").arg(target).spawn();
    #[cfg(target_os = "macos")]
    let spawned = std::process::Command::new("open").arg(target).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = std::process::Command::new("xdg-open").arg(target).spawn();

    spawned
        .map(|_| ())
        .map_err(|e| format!("No se pudo abrir el navegador del sistema: {e}"))
}

#[tauri::command]
pub async fn scan_localhost_ports(custom_ports: Option<Vec<u16>>) -> Vec<PortStatus> {
    let mut ports = vec![
        1420, 3000, 3001, 4173, 4200, 5000, 5173, 5174, 8000, 8080, 8888, 11434, 1234,
    ];
    if let Some(extra) = custom_ports {
        for p in extra.into_iter().take(64) {
            if p != 0 && !ports.contains(&p) {
                ports.push(p);
            }
        }
    }

    let handles: Vec<_> = ports
        .into_iter()
        .map(|port| {
            thread::spawn(move || {
                let addr = SocketAddr::from(([127, 0, 0, 1], port));
                let open = TcpStream::connect_timeout(&addr, Duration::from_millis(90)).is_ok();
                PortStatus {
                    port,
                    label: default_port_label(port).to_string(),
                    open,
                    url: format!("http://localhost:{port}"),
                }
            })
        })
        .collect();

    handles
        .into_iter()
        .filter_map(|h| h.join().ok())
        .collect()
}

#[tauri::command]
pub async fn open_native_browser_window(
    app: AppHandle,
    label: String,
    title: String,
    url: String,
) -> Result<(), String> {
    let parsed = parse_web_url(&url)?;

    let safe_label = sanitize_label(&label);

    if let Some(existing) = app.get_webview_window(&safe_label) {
        let _ = existing.navigate(parsed);
        let _ = existing.set_focus();
        return Ok(());
    }

    let (profile_dir, ext_dir_opt, ublock_on, darkreader_on) =
        sync_active_extensions_and_profile(&app);
    let mut win_builder = WebviewWindowBuilder::new(&app, safe_label, WebviewUrl::External(parsed))
        .title(format!("Maquina Browser — {title}"))
        .inner_size(1180.0, 780.0)
        .resizable(true)
        .data_directory(profile_dir)
        .browser_extensions_enabled(true);

    win_builder = win_builder.initialization_script_for_all_frames(BRAVE_SEARCH_ENTER_SCRIPT);
    if ublock_on {
        win_builder = win_builder.initialization_script_for_all_frames(UBLOCK_YOUTUBE_SHIELD_SCRIPT);
    }
    if darkreader_on {
        win_builder = win_builder.initialization_script_for_all_frames(DARK_READER_SHIELD_SCRIPT);
    }
    if let Some(ext_dir) = ext_dir_opt {
        win_builder = win_builder.extensions_path(ext_dir);
    }

    win_builder
        .build()
        .map_err(|e| format!("Error abriendo navegador nativo: {e}"))?;

    Ok(())
}

#[derive(Serialize, Clone)]
struct BrowserHotkeyPayload {
    label: String,
    key: String,
}

#[derive(Serialize, Clone)]
struct BrowserLoadingPayload {
    label: String,
    loading: bool,
}

/// Canonical text of a web URL, so "https://a.com" and "https://a.com/" are recognised as the same page.
fn canonical_url(raw: &str) -> String {
    parse_web_url(raw)
        .map(|u| u.as_str().to_string())
        .unwrap_or_else(|_| raw.to_string())
}

/// Hands mailto:/tel: links to the operating system, the way a browser does. Nothing else may leave the app.
fn open_system_handler(url: &tauri::Url) {
    if !matches!(url.scheme(), "mailto" | "tel") {
        return;
    }
    let target = url.as_str();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("explorer.exe").arg(target).spawn();
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(target).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = std::process::Command::new("xdg-open").arg(target).spawn();
}

/// What an Enter looked like when a page's search box still turned it into a line break (see HOTKEY_SCRIPT): one line
/// per case in `browser-keys.log`, kept small.
fn note_browser_key(app: &AppHandle, encoded: &str) {
    let Ok(base) = app.path().app_local_data_dir() else { return };
    let file = base.join("browser-keys.log");
    if std::fs::metadata(&file).map(|m| m.len() > 64 * 1024).unwrap_or(false) {
        return;
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let line: String = encoded.trim_start_matches('/').chars().take(600).collect();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
        use std::io::Write;
        let _ = writeln!(f, "{stamp} {line}");
    }
}

/// Native Child WebView2 mounted directly inside the Browser widget card at (x, y, width, height)
/// MUST be `async` on Windows because `Window::add_child` dispatches to the main thread and waits on a channel;
/// calling it from a synchronous command on the main thread deadlocks WebView2 creation.
///
/// The URL map is only ever locked for a quick read/write: the navigation callbacks run on the main thread, so
/// holding the lock while waiting for the main thread (creating or moving a webview) would deadlock.
#[tauri::command]
pub async fn sync_child_webview(
    app: AppHandle,
    label: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: Option<bool>,
    preload: Option<bool>,
    exclusions: Option<Vec<browser_regions::BrowserExclusion>>,
) -> Result<(), String> {
    let safe_label = sanitize_label(&label);
    let is_visible = visible.unwrap_or(true);
    let too_small = width < 40.0 || height < 40.0;
    let _creation_guard = CHILD_WEBVIEW_CREATION.lock();

    if let Some(webview) = app.get_webview(&safe_label) {
        if !is_visible || too_small {
            let _ = webview.hide();
            return Ok(());
        }

        let bounds = Rect {
            position: LogicalPosition::new(x, y).into(),
            size: LogicalSize::new(width.max(100.0), height.max(80.0)).into(),
        };
        webview.set_bounds(bounds).map_err(|e| e.to_string())?;
        #[cfg(target_os = "linux")]
        crate::linux_webviews::place(&webview, x, y, width.max(100.0), height.max(80.0));
        let exclusions = exclusions.unwrap_or_default();
        let covered = !exclusions.is_empty();
        if let Err(error) = browser_regions::sync(&webview, exclusions) {
            // Something lies over the page and it could not be cut around it: out of the way is better than drawn over
            // a menu or a notification. The card asks again on its next check.
            if covered { let _ = webview.hide(); }
            return Err(error);
        }
        let _ = webview.show();

        // Syncing only moves and shows the browser. It never navigates: the address the frontend knows lags behind
        // redirects and clicked links, so re-navigating to it would fight the page (and cancel its load, forever).
        // Going somewhere is `navigate_child_webview`'s job.
        return Ok(());
    }

    // nothing to show yet: remember the page for when the widget becomes visible
    if (!is_visible || too_small) && !preload.unwrap_or(false) {
        if !url.is_empty() {
            CHILD_WEBVIEW_STATE.lock().insert(safe_label, canonical_url(&url));
        }
        return Ok(());
    }

    let initial_url = CHILD_WEBVIEW_STATE
        .lock()
        .get(&safe_label)
        .cloned()
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| url.clone());
    let parsed = parse_web_url(&initial_url)?;
    CHILD_WEBVIEW_STATE.lock().insert(safe_label.clone(), canonical_url(&initial_url));

    let main_win = if let Some(w) = app.get_window("main") {
        w
    } else if let Some(ww) = app.get_webview_window("main") {
        ww.as_ref().window().clone()
    } else {
        return Err("Ventana principal 'main' no encontrada".to_string());
    };

    let app_for_nav = app.clone();
    let label_for_nav = label.clone();
    let safe_for_nav = safe_label.clone();

    let app_for_title = app.clone();
    let label_for_title = label.clone();
    let safe_for_title = safe_label.clone();

    let app_for_popup = app.clone();
    let label_for_popup = label.clone();
    let safe_label_for_popup = safe_label.clone();

    let app_for_load = app.clone();
    let label_for_load = label.clone();

    let (profile_dir, ext_dir_opt, ublock_on, darkreader_on) = sync_active_extensions_and_profile(&app);
    let mut builder = WebviewBuilder::new(&safe_label, WebviewUrl::External(parsed))
        .data_directory(profile_dir)
        .browser_extensions_enabled(true)
        .on_navigation(move |nav_url| {
            // a key the page reported through HOTKEY_SCRIPT: tell the app and stay on the page
            if nav_url.scheme() == "maquina-hotkey" {
                if nav_url.host_str() == Some("keylog") {
                    note_browser_key(&app_for_nav, nav_url.path());
                    return false;
                }
                let _ = app_for_nav.emit(
                    "browser-hotkey",
                    BrowserHotkeyPayload {
                        label: label_for_nav.clone(),
                        key: nav_url.host_str().unwrap_or("").to_string(),
                    },
                );
                return false;
            }
            // mail and phone links go to the system's handlers, like in any browser
            if matches!(nav_url.scheme(), "mailto" | "tel") {
                open_system_handler(nav_url);
                return false;
            }
            // Remote pages must never navigate the embedded browser to local schemes (file://, tauri://...)
            // and a page may not send the whole tab to a data: document (a classic phishing trick)
            if !matches!(nav_url.scheme(), "http" | "https" | "about" | "blob") {
                return false;
            }
            let url_str = nav_url.as_str().to_string();
            if url_str.starts_with("http://") || url_str.starts_with("https://") {
                CHILD_WEBVIEW_STATE.lock().insert(safe_for_nav.clone(), url_str.clone());
                let _ = app_for_nav.emit(
                    "browser-url-changed",
                    BrowserUrlChangedPayload {
                        label: label_for_nav.clone(),
                        url: url_str,
                    },
                );
            }
            true
        })
        .on_document_title_changed(move |webview, _title| {
            // single-page apps change the address without a full navigation: keep the address bar in step
            if let Ok(current_url) = webview.url() {
                let url_str = current_url.as_str().to_string();
                if url_str.starts_with("http://") || url_str.starts_with("https://") {
                    CHILD_WEBVIEW_STATE.lock().insert(safe_for_title.clone(), url_str.clone());
                    let _ = app_for_title.emit(
                        "browser-url-changed",
                        BrowserUrlChangedPayload {
                            label: label_for_title.clone(),
                            url: url_str,
                        },
                    );
                }
            }
        })
        .on_page_load(move |_webview, payload| {
            let loading = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
            let _ = app_for_load.emit(
                "browser-loading",
                BrowserLoadingPayload {
                    label: label_for_load.clone(),
                    loading,
                },
            );
        })
        .on_new_window(move |new_url, _features| {
            let url_str = new_url.as_str().to_string();
            // Allow OAuth popups (Google, Microsoft, GitHub, Apple) to open normally
            if is_oauth_popup(&new_url) {
                return NewWindowResponse::Allow;
            }
            if matches!(new_url.scheme(), "mailto" | "tel") {
                open_system_handler(&new_url);
                return NewWindowResponse::Deny;
            }
            // For regular target="_blank" links, navigate inside the same Browser card
            if url_str.starts_with("http://") || url_str.starts_with("https://") {
                if let Some(wv) = app_for_popup.get_webview(&safe_label_for_popup) {
                    let _ = wv.navigate(new_url);
                }
                let _ = app_for_popup.emit(
                    "browser-url-changed",
                    BrowserUrlChangedPayload {
                        label: label_for_popup.clone(),
                        url: url_str,
                    },
                );
                return NewWindowResponse::Deny;
            }
            NewWindowResponse::Deny
        });

    // Ctrl+wheel and Ctrl + / − / 0 zoom the page, as in any browser (Tauri turns WebView2's zoom keys off by default).
    // The browser card reads the zoom back from the engine, so its "100 %" button and the saved zoom stay in step.
    // Only on Windows: elsewhere Tauri does it with an injected script that a web page has no permission to run.
    #[cfg(target_os = "windows")]
    {
        builder = builder.zoom_hotkeys_enabled(true);
    }
    builder = builder.initialization_script_for_all_frames(HOTKEY_SCRIPT);
    builder = builder.initialization_script_for_all_frames(BRAVE_SEARCH_ENTER_SCRIPT);
    if ublock_on {
        builder = builder.initialization_script_for_all_frames(UBLOCK_YOUTUBE_SHIELD_SCRIPT);
    }
    if darkreader_on {
        builder = builder.initialization_script_for_all_frames(DARK_READER_SHIELD_SCRIPT);
    }
    if let Some(ext_dir) = ext_dir_opt {
        builder = builder.extensions_path(ext_dir);
    }

    let webview = main_win
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(width.max(100.0), height.max(80.0)),
        )
        .map_err(|e| format!("Error creando Child WebView2: {e}"))?;

    browser_regions::watch_focus(&webview)?;
    crate::browser_downloads::watch(&app, &webview, label.clone());
    browser_regions::sync(&webview, exclusions.unwrap_or_default())?;
    #[cfg(target_os = "linux")]
    crate::linux_webviews::place(&webview, x, y, width.max(100.0), height.max(80.0));
    if is_visible { let _ = webview.show(); } else { let _ = webview.hide(); }

    Ok(())
}

#[tauri::command]
pub async fn navigate_child_webview(app: AppHandle, label: String, url: String) -> Result<(), String> {
    let safe_label = sanitize_label(&label);
    let parsed = parse_web_url(&url)?;

    let wanted = canonical_url(&url);
    let previous = CHILD_WEBVIEW_STATE.lock().insert(safe_label.clone(), wanted.clone());

    if let Some(webview) = app.get_webview(&safe_label) {
        // the browser was just created on this very address: do not restart its load
        if previous.as_deref().map(canonical_url).as_deref() == Some(wanted.as_str()) {
            let _ = webview.show();
            return Ok(());
        }
        webview
            .navigate(parsed)
            .map_err(|e| format!("Error navegando a '{url}': {e}"))?;
        let _ = webview.show();
        let _ = webview.set_focus();
    }
    Ok(())
}

/// Back, forward, reload, stop, zoom (`zoom_in`, `zoom_out`, `zoom_reset`, `zoom:<factor>`), `devtools`, `print`
/// and `find:<json>`.
#[tauri::command]
pub async fn control_child_webview(app: AppHandle, label: String, action: String) -> Result<(), String> {
    let safe_label = sanitize_label(&label);
    // every branch waits on the browser's own thread to answer: keep them off the async workers
    tauri::async_runtime::spawn_blocking(move || {
        if action == "print" {
            crate::browser::print(&app, &safe_label);
            return Ok(());
        }
        if let Some(payload) = action.strip_prefix("find:") {
            crate::browser::find(&app, &safe_label, payload);
            return Ok(());
        }
        crate::browser::act(&app, &safe_label, &action)
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn close_child_webview(app: AppHandle, label: String) -> Result<(), String> {
    let safe_label = sanitize_label(&label);
    CHILD_WEBVIEW_STATE.lock().remove(&safe_label);
    if let Some(webview) = app.get_webview(&safe_label) {
        let _ = webview.hide();
        let _ = webview.close();
    }
    Ok(())
}
