//! Real-browser behaviour for the embedded WebView2: what page is loaded, whether there is history to go
//! back or forward to, zoom, stop, developer tools and printing.
//!
//! The page-facing parts of a browser (navigation guards, popups, loading events) live in `net_ops`; this module
//! talks to the browser engine itself, which a plain `history.back()` script cannot do reliably (it can neither
//! tell whether there is anywhere to go back to, nor stop a load).

use serde::Serialize;
use tauri::{AppHandle, Manager};

#[derive(Serialize, Clone, Default, Debug)]
pub struct BrowserStatus {
    pub url: String,
    pub title: String,
    pub can_back: bool,
    pub can_forward: bool,
    pub zoom: f64,
}

const ZOOM_MIN: f64 = 0.25;
const ZOOM_MAX: f64 = 3.0;
const ZOOM_STEP: f64 = 0.1;

/// Steps the zoom like a browser does and keeps it inside a sane range.
pub fn next_zoom(current: f64, action: &str) -> Option<f64> {
    let next = match action {
        "zoom_in" => current + ZOOM_STEP,
        "zoom_out" => current - ZOOM_STEP,
        "zoom_reset" => 1.0,
        other => other.strip_prefix("zoom:")?.parse::<f64>().ok()?,
    };
    // snap to two decimals so repeated steps do not drift (1.1000000000000001...)
    Some(((next.clamp(ZOOM_MIN, ZOOM_MAX)) * 100.0).round() / 100.0)
}

/// A key or combo as CDP sees it: name, code, virtual key code, modifier mask and the text it types.
#[derive(Debug, PartialEq)]
pub struct KeySpec {
    pub modifiers: u8,
    pub key: String,
    pub code: String,
    pub vk: u16,
    pub text: Option<String>,
}

/// Parses "enter", "ctrl+a", "shift+tab"… into what Input.dispatchKeyEvent wants. Modifier order does not
/// matter; a single character types itself.
pub fn key_spec(combo: &str) -> Result<KeySpec, String> {
    let mut parts: Vec<&str> = combo.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return Err("Indica una tecla (enter, ctrl+a…)".into());
    }
    let key_part = parts.pop().unwrap().to_lowercase();
    let mut modifiers = 0u8;
    for m in parts {
        modifiers |= match m.to_lowercase().as_str() {
            "alt" => 1,
            "ctrl" | "control" => 2,
            "meta" | "cmd" | "command" | "win" => 4,
            "shift" => 8,
            other => return Err(format!("Modificador desconocido: {other}")),
        };
    }
    let (key, code, vk, text): (&str, String, u16, Option<String>) = match key_part.as_str() {
        "enter" | "return" => ("Enter", "Enter".into(), 13, None),
        "esc" | "escape" => ("Escape", "Escape".into(), 27, None),
        "tab" => ("Tab", "Tab".into(), 9, None),
        "backspace" => ("Backspace", "Backspace".into(), 8, None),
        "delete" | "del" => ("Delete", "Delete".into(), 46, None),
        "space" => (" ", "Space".into(), 32, Some(" ".into())),
        "up" | "arrowup" => ("ArrowUp", "ArrowUp".into(), 38, None),
        "down" | "arrowdown" => ("ArrowDown", "ArrowDown".into(), 40, None),
        "left" | "arrowleft" => ("ArrowLeft", "ArrowLeft".into(), 37, None),
        "right" | "arrowright" => ("ArrowRight", "ArrowRight".into(), 39, None),
        "home" => ("Home", "Home".into(), 36, None),
        "end" => ("End", "End".into(), 35, None),
        "pageup" => ("PageUp", "PageUp".into(), 33, None),
        "pagedown" => ("PageDown", "PageDown".into(), 34, None),
        single if single.chars().count() == 1 => {
            let c = single.chars().next().unwrap();
            let vk = c.to_ascii_uppercase() as u16;
            let code = if c.is_ascii_alphabetic() { format!("Key{}", c.to_ascii_uppercase()) } else if c.is_ascii_digit() { format!("Digit{c}") } else { single.to_uppercase() };
            (single, code, vk, Some(single.to_string()))
        }
        other => return Err(format!("Tecla no reconocida: {other}")),
    };
    Ok(KeySpec { modifiers, key: key.into(), code, vk, text })
}



#[cfg(windows)]
mod platform {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2Controller, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG};
    use windows::core::{BOOL, PWSTR};
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

    /// Runs `f` on the webview's own thread and waits for the answer.
    fn on_webview<T: Send + 'static>(
        app: &AppHandle,
        label: &str,
        f: impl FnOnce(&ICoreWebView2Controller, &ICoreWebView2) -> Option<T> + Send + 'static,
    ) -> Option<T> {
        let webview = app.get_webview(label)?;
        let (tx, rx) = mpsc::channel();
        webview
            .with_webview(move |platform| {
                let controller = platform.controller();
                // SAFETY: the controller is alive for the duration of this callback
                let answer = unsafe { controller.CoreWebView2().ok() }.and_then(|core| f(&controller, &core));
                let _ = tx.send(answer);
            })
            .ok()?;
        rx.recv_timeout(Duration::from_millis(800)).ok().flatten()
    }

    pub fn status(app: &AppHandle, label: &str) -> Option<BrowserStatus> {
        on_webview(app, label, |controller, core| unsafe {
            let mut url = PWSTR::null();
            let mut title = PWSTR::null();
            core.Source(&mut url).ok()?;
            core.DocumentTitle(&mut title).ok()?;
            let (mut back, mut forward) = (BOOL(0), BOOL(0));
            core.CanGoBack(&mut back).ok()?;
            core.CanGoForward(&mut forward).ok()?;
            let mut zoom = 1.0f64;
            controller.ZoomFactor(&mut zoom).ok()?;
            Some(BrowserStatus {
                url: webview2_com::take_pwstr(url),
                title: webview2_com::take_pwstr(title),
                can_back: back.as_bool(),
                can_forward: forward.as_bool(),
                zoom,
            })
        })
    }

    /// A PNG of what the page shows right now. The browser engine answers on its own thread, so this waits for it.
    pub fn snapshot(app: &AppHandle, label: &str) -> Option<Vec<u8>> {
        let webview = app.get_webview(label)?;
        let (tx, rx) = mpsc::channel();
        webview
            .with_webview(move |platform| {
                let controller = platform.controller();
                // SAFETY: the controller is alive for the duration of this callback
                let _ = tx.send(unsafe { capture_png(&controller) });
            })
            .ok()?;
        rx.recv_timeout(Duration::from_millis(4000)).ok().flatten()
    }

    unsafe fn capture_png(controller: &ICoreWebView2Controller) -> Option<Vec<u8>> {
        let core = controller.CoreWebView2().ok()?;
        let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true).ok()?;
        let target = stream.clone();
        webview2_com::CapturePreviewCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| {
                core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &target, &handler)
                    .map_err(webview2_com::Error::WindowsError)
            }),
            Box::new(|result| result),
        )
        .ok()?;
        let mut stat = STATSTG::default();
        stream.Stat(&mut stat, STATFLAG_NONAME).ok()?;
        let size = usize::try_from(stat.cbSize).ok()?;
        if size == 0 || size > 32 * 1024 * 1024 {
            return None;
        }
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let mut bytes = vec![0u8; size];
        let mut read = 0u32;
        stream.Read(bytes.as_mut_ptr().cast(), size as u32, Some(&mut read)).ok().ok()?;
        bytes.truncate(read as usize);
        Some(bytes)
    }

    /// Runs a script in the page and returns its result as JSON text (the browser engine encodes it).
    pub fn run_script(app: &AppHandle, label: &str, script: String) -> Result<String, String> {
        let webview = app.get_webview(label).ok_or("Ese navegador ya no está abierto")?;
        let (tx, rx) = mpsc::channel();
        webview
            .with_webview(move |platform| {
                let controller = platform.controller();
                // SAFETY: the controller is alive for the duration of this callback
                let _ = tx.send(unsafe { exec(&controller, &script) });
            })
            .map_err(|e| e.to_string())?;
        rx.recv_timeout(Duration::from_secs(15)).map_err(|_| "El navegador no respondió".to_string())?
    }

    unsafe fn exec(controller: &ICoreWebView2Controller, script: &str) -> Result<String, String> {
        let core = controller.CoreWebView2().map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::channel();
        let js = windows::core::HSTRING::from(script);
        webview2_com::ExecuteScriptCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| core.ExecuteScript(&js, &handler).map_err(webview2_com::Error::WindowsError)),
            Box::new(move |error_code, result| {
                error_code?;
                let _ = tx.send(result);
                Ok(())
            }),
        )
        .map_err(|e| format!("El script falló: {e:?}"))?;
        rx.recv().map_err(|_| "El navegador no devolvió nada".to_string())
    }

    pub fn navigate(app: &AppHandle, label: &str, url: &str) -> Result<(), String> {
        let url = url.to_string();
        on_webview(app, label, move |_, core| unsafe { core.Navigate(&windows::core::HSTRING::from(url.as_str())).ok() }).ok_or_else(|| "El navegador no respondió".to_string())
    }

    pub fn act(app: &AppHandle, label: &str, action: &str) -> Result<(), String> {
        let action = action.to_string();
        let ran = on_webview(app, label, move |controller, core| unsafe {
            match action.as_str() {
                "back" => core.GoBack().ok(),
                "forward" => core.GoForward().ok(),
                "reload" => core.Reload().ok(),
                "stop" => core.Stop().ok(),
                "devtools" => core.OpenDevToolsWindow().ok(),
                other => {
                    let mut current = 1.0f64;
                    controller.ZoomFactor(&mut current).ok()?;
                    let next = next_zoom(current, other)?;
                    controller.SetZoomFactor(next).ok()
                }
            }
        });
        ran.map(|_| ())
            .ok_or_else(|| "El navegador no respondió".to_string())
    }

    /// Calls a Chrome DevTools Protocol method on the page and returns its JSON answer. WebView2 is Chromium: the
    /// same protocol Playwright and Selenium drive, available on the embedded view itself.
    pub fn cdp(app: &AppHandle, label: &str, method: &str, params: &str) -> Result<String, String> {
        let webview = app.get_webview(label).ok_or("Ese navegador ya no está abierto")?;
        let (tx, rx) = mpsc::channel();
        let method = windows::core::HSTRING::from(method);
        let params = windows::core::HSTRING::from(params);
        webview
            .with_webview(move |platform| {
                let controller = platform.controller();
                // SAFETY: the controller is alive for the duration of this callback
                let _ = tx.send(unsafe { cdp_call(&controller, &method, &params) });
            })
            .map_err(|e| e.to_string())?;
        rx.recv_timeout(Duration::from_secs(15)).map_err(|_| "El navegador no respondió".to_string())?
    }

    unsafe fn cdp_call(
        controller: &ICoreWebView2Controller,
        method: &windows::core::HSTRING,
        params: &windows::core::HSTRING,
    ) -> Result<String, String> {
        let core = controller.CoreWebView2().map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::channel();
        let m = method.clone();
        let p = params.clone();
        webview2_com::CallDevToolsProtocolMethodCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| core.CallDevToolsProtocolMethod(&m, &p, &handler).map_err(webview2_com::Error::WindowsError)),
            Box::new(move |error_code, result| {
                error_code?;
                // webview2-com hands the callback the parameter JSON as an owned String
                let _ = tx.send(result);
                Ok(())
            }),
        )
        .map_err(|e| format!("El comando CDP falló: {e:?}"))?;
        rx.recv().map_err(|_| "El navegador no devolvió nada".to_string())
    }

    /// Clicks at viewport coordinates with a real mouse event (isTrusted): the full moved/pressed/released chain a
    /// person's click produces. Sites that ignore synthetic clicks accept this one.
    pub fn cdp_click(app: &AppHandle, label: &str, x: f64, y: f64) -> Result<(), String> {
        // a page without the OS focus still behaves as focused, like Playwright's background pages
        let _ = cdp(app, label, "Emulation.setFocusEmulationEnabled", r#"{"enabled":true}"#);
        let r = (|| -> Result<(), String> {
            cdp(app, label, "Input.dispatchMouseEvent", &format!(r#"{{"type":"mouseMoved","x":{x},"y":{y}}}"#))?;
            cdp(app, label, "Input.dispatchMouseEvent", &format!(r#"{{"type":"mousePressed","x":{x},"y":{y},"button":"left","clickCount":1}}"#))?;
            cdp(app, label, "Input.dispatchMouseEvent", &format!(r#"{{"type":"mouseReleased","x":{x},"y":{y},"button":"left","clickCount":1}}"#))?;
            Ok(())
        })();
        let _ = cdp(app, label, "Emulation.setFocusEmulationEnabled", r#"{"enabled":false}"#);
        r
    }

    /// Presses a key or combo with real keyboard events (isTrusted): what a person's keyboard produces.
    pub fn cdp_key(app: &AppHandle, label: &str, combo: &str) -> Result<(), String> {
        let spec = key_spec(combo)?;
        let _ = cdp(app, label, "Emulation.setFocusEmulationEnabled", r#"{"enabled":true}"#);
        let r = (|| -> Result<(), String> {
            let down = serde_json::json!({ "type": "keyDown", "key": spec.key, "code": spec.code, "windowsVirtualKeyCode": spec.vk, "nativeVirtualKeyCode": spec.vk, "modifiers": spec.modifiers, "text": spec.text, "unmodifiedText": spec.text });
            cdp(app, label, "Input.dispatchKeyEvent", &down.to_string())?;
            let up = serde_json::json!({ "type": "keyUp", "key": spec.key, "code": spec.code, "windowsVirtualKeyCode": spec.vk, "nativeVirtualKeyCode": spec.vk, "modifiers": spec.modifiers });
            cdp(app, label, "Input.dispatchKeyEvent", &up.to_string())?;
            Ok(())
        })();
        let _ = cdp(app, label, "Emulation.setFocusEmulationEnabled", r#"{"enabled":false}"#);
        r
    }

    /// Moves the mouse over a point (hover), with the same real events a hand produces.
    pub fn cdp_hover(app: &AppHandle, label: &str, x: f64, y: f64) -> Result<(), String> {
        cdp(app, label, "Input.dispatchMouseEvent", &format!(r#"{{"type":"mouseMoved","x":{x},"y":{y}}}"#)).map(|_| ())
    }

    /// Drags from one point to another: press, a short path of moves and release, like a hand does.
    pub fn cdp_drag(app: &AppHandle, label: &str, x1: f64, y1: f64, x2: f64, y2: f64) -> Result<(), String> {
        let _ = cdp(app, label, "Emulation.setFocusEmulationEnabled", r#"{"enabled":true}"#);
        let r = (|| -> Result<(), String> {
            cdp(app, label, "Input.dispatchMouseEvent", &format!(r#"{{"type":"mouseMoved","x":{x1},"y":{y1}}}"#))?;
            cdp(app, label, "Input.dispatchMouseEvent", &format!(r#"{{"type":"mousePressed","x":{x1},"y":{y1},"button":"left","clickCount":1}}"#))?;
            for i in 1..=5 {
                let t = i as f64 / 5.0;
                let x = x1 + (x2 - x1) * t;
                let y = y1 + (y2 - y1) * t;
                cdp(app, label, "Input.dispatchMouseEvent", &format!(r#"{{"type":"mouseMoved","x":{x},"y":{y},"button":"left","buttons":1}}"#))?;
            }
            cdp(app, label, "Input.dispatchMouseEvent", &format!(r#"{{"type":"mouseReleased","x":{x2},"y":{y2},"button":"left","clickCount":1}}"#))?;
            Ok(())
        })();
        let _ = cdp(app, label, "Emulation.setFocusEmulationEnabled", r#"{"enabled":false}"#);
        r
    }

    /// Puts a local file into the page's file input (numbered by a read), through the DevTools protocol: browsers
    /// do not let scripts do this, only the driver can.
    pub fn cdp_upload(app: &AppHandle, label: &str, id: u64, path: &str) -> Result<(), String> {
        let meta = std::fs::metadata(path).map_err(|_| format!("El archivo no existe: {path}"))?;
        if meta.is_dir() {
            return Err("Eso es una carpeta, no un archivo".into());
        }
        let abs = std::fs::canonicalize(path).map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/");
        // the full flattened tree, pierced through shadow DOM, to find the numbered input's backend node id
        let tree = cdp(app, label, "DOM.getDocument", r#"{"depth":-1,"pierce":true}"#)?;
        let v: serde_json::Value = serde_json::from_str(&tree).map_err(|_| "La página no respondió".to_string())?;
        let wanted = id.to_string();
        fn find_node(n: &serde_json::Value, wanted: &str) -> Option<u64> {
            if n["localName"].as_str() == Some("input") || n["nodeName"].as_str() == Some("INPUT") {
                if let Some(attrs) = n["attributes"].as_array() {
                    for pair in attrs.chunks(2) {
                        if pair.get(0).and_then(|k| k.as_str()) == Some("data-mq") && pair.get(1).and_then(|v| v.as_str()) == Some(wanted) {
                            return n["nodeId"].as_u64();
                        }
                    }
                }
            }
            n["children"].as_array().and_then(|kids| kids.iter().find_map(|c| find_node(c, wanted)))
        }
        let node = find_node(&v, &wanted).ok_or("No encuentro ese campo de archivo: vuelve a leer la página con browser_read")?;
        cdp(app, label, "DOM.setFileInputFiles", &format!(r#"{{"files":["{abs}"],"nodeId":{node}}}"#))
            .map(|_| ())
    }

    /// Types text with real keyboard events (isTrusted), one keyDown/keyUp per character; `submit` ends with Enter.
    /// Newlines and tabs go as those keys, so multiline fields behave.
    pub fn cdp_type(app: &AppHandle, label: &str, text: &str, submit: bool) -> Result<(), String> {
        let _ = cdp(app, label, "Emulation.setFocusEmulationEnabled", r#"{"enabled":true}"#);
        let r = (|| -> Result<(), String> {
            for ch in text.chars() {
                let key = serde_json::to_string(&ch.to_string()).unwrap_or_else(|_| "\"\"".into());
                if ch == '\n' {
                    cdp(app, label, "Input.dispatchKeyEvent", r#"{"type":"keyDown","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}"#)?;
                    cdp(app, label, "Input.dispatchKeyEvent", r#"{"type":"keyUp","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}"#)?;
                } else if ch == '\t' {
                    cdp(app, label, "Input.dispatchKeyEvent", r#"{"type":"keyDown","key":"Tab","code":"Tab","windowsVirtualKeyCode":9,"nativeVirtualKeyCode":9}"#)?;
                    cdp(app, label, "Input.dispatchKeyEvent", r#"{"type":"keyUp","key":"Tab","code":"Tab","windowsVirtualKeyCode":9,"nativeVirtualKeyCode":9}"#)?;
                } else {
                    cdp(app, label, "Input.dispatchKeyEvent", &format!("{{\"type\":\"keyDown\",\"text\":{key},\"unmodifiedText\":{key},\"key\":{key}}}"))?;
                    cdp(app, label, "Input.dispatchKeyEvent", &format!("{{\"type\":\"keyUp\",\"key\":{key}}}"))?;
                }
            }
            if submit {
                cdp(app, label, "Input.dispatchKeyEvent", r#"{"type":"keyDown","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}"#)?;
                cdp(app, label, "Input.dispatchKeyEvent", r#"{"type":"keyUp","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}"#)?;
            }
            Ok(())
        })();
        let _ = cdp(app, label, "Emulation.setFocusEmulationEnabled", r#"{"enabled":false}"#);
        r
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub fn status(_app: &AppHandle, _label: &str) -> Option<BrowserStatus> {
        None
    }

    pub fn snapshot(_app: &AppHandle, _label: &str) -> Option<Vec<u8>> {
        None
    }

    pub fn run_script(_app: &AppHandle, _label: &str, _script: String) -> Result<String, String> {
        Err("Solo disponible en Windows".into())
    }

    pub fn navigate(app: &AppHandle, label: &str, url: &str) -> Result<(), String> {
        let webview = app.get_webview(label).ok_or("Ese navegador ya no está abierto")?;
        let parsed: tauri::Url = url.parse().map_err(|_| "Dirección no válida".to_string())?;
        webview.navigate(parsed).map_err(|e| e.to_string())
    }

    pub fn act(app: &AppHandle, label: &str, action: &str) -> Result<(), String> {
        let script = match action {
            "back" => "window.history.back();",
            "forward" => "window.history.forward();",
            "reload" => "window.location.reload();",
            "stop" => "window.stop();",
            _ => return Ok(()),
        };
        if let Some(webview) = app.get_webview(label) {
            let _ = webview.eval(script);
        }
        Ok(())
    }

    pub fn cdp(_app: &AppHandle, _label: &str, _method: &str, _params: &str) -> Result<String, String> {
        Err("Solo disponible en Windows".into())
    }

    pub fn cdp_click(_app: &AppHandle, _label: &str, _x: f64, _y: f64) -> Result<(), String> {
        Err("Solo disponible en Windows".into())
    }

    pub fn cdp_type(_app: &AppHandle, _label: &str, _text: &str, _submit: bool) -> Result<(), String> {
        Err("Solo disponible en Windows".into())
    }

    pub fn cdp_key(_app: &AppHandle, _label: &str, _combo: &str) -> Result<(), String> {
        Err("Solo disponible en Windows".into())
    }

    pub fn cdp_hover(_app: &AppHandle, _label: &str, _x: f64, _y: f64) -> Result<(), String> {
        Err("Solo disponible en Windows".into())
    }

    pub fn cdp_drag(_app: &AppHandle, _label: &str, _x1: f64, _y1: f64, _x2: f64, _y2: f64) -> Result<(), String> {
        Err("Solo disponible en Windows".into())
    }

    pub fn cdp_upload(_app: &AppHandle, _label: &str, _id: u64, _path: &str) -> Result<(), String> {
        Err("Solo disponible en Windows".into())
    }
}

pub use platform::{act, cdp, cdp_click, cdp_drag, cdp_hover, cdp_key, cdp_type, cdp_upload, navigate, run_script, snapshot, status};

/// Prints the page through the browser's own print dialog.
pub fn print(app: &AppHandle, label: &str) {
    if let Some(webview) = app.get_webview(label) {
        let _ = webview.eval("window.print();");
    }
}

/// Find in page. `payload` is `{"q": "text", "back": false, "case": false}`; an empty query clears the highlight.
pub fn find(app: &AppHandle, label: &str, payload: &str) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(payload) else {
        return;
    };
    let query: String = value.get("q").and_then(|q| q.as_str()).unwrap_or("").chars().take(200).collect();
    let back = value.get("back").and_then(|b| b.as_bool()).unwrap_or(false);
    let case = value.get("case").and_then(|b| b.as_bool()).unwrap_or(false);
    let script = if query.is_empty() {
        "var s=window.getSelection(); if(s){s.removeAllRanges();}".to_string()
    } else {
        // serde_json produces a valid, fully escaped JavaScript string literal
        let literal = serde_json::to_string(&query).unwrap_or_else(|_| "\"\"".to_string());
        format!("window.find({literal}, {case}, {back}, true, false, true, false);")
    };
    if let Some(webview) = app.get_webview(label) {
        let _ = webview.eval(&script);
    }
}

/// A picture of what the page shows now (PNG bytes), so the app can show it where the page itself cannot be drawn: a native
/// browser always paints above the app's own interface, so when something covers it the app shows this picture instead.
#[tauri::command]
pub async fn browser_snapshot(app: AppHandle, label: String) -> Result<tauri::ipc::Response, String> {
    let safe = crate::net_ops::sanitize_label(&label);
    // the capture waits on the browser's own thread for up to seconds: keep it off the async workers
    tauri::async_runtime::spawn_blocking(move || snapshot(&app, &safe))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
        .ok_or_else(|| "No se pudo capturar la página".to_string())
}

#[tauri::command]
pub async fn browser_status(app: AppHandle, label: String) -> Option<BrowserStatus> {
    let safe = crate::net_ops::sanitize_label(&label);
    tauri::async_runtime::spawn_blocking(move || status(&app, &safe))
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_parse_to_what_cdp_wants() {
        let enter = key_spec("enter").unwrap();
        assert_eq!((enter.key.as_str(), enter.code.as_str(), enter.vk, enter.modifiers), ("Enter", "Enter", 13, 0));
        let ctrl_a = key_spec("ctrl+a").unwrap();
        assert_eq!((ctrl_a.key.as_str(), ctrl_a.code.as_str(), ctrl_a.vk, ctrl_a.modifiers), ("a", "KeyA", 65, 2));
        let shift_tab = key_spec("shift+tab").unwrap();
        assert_eq!((shift_tab.key.as_str(), shift_tab.vk, shift_tab.modifiers), ("Tab", 9, 8));
        let digit = key_spec("5").unwrap();
        assert_eq!((digit.code.as_str(), digit.vk), ("Digit5", 53));
        assert!(key_spec("").is_err());
        assert!(key_spec("ctrl+meta+alt+shift+x").is_ok());
        assert!(key_spec("ctrl+nova").is_err());
        assert!(key_spec("f13").is_err());
    }

    #[test]
    fn zoom_steps_and_clamps() {
        assert_eq!(next_zoom(1.0, "zoom_in"), Some(1.1));
        assert_eq!(next_zoom(1.1, "zoom_in"), Some(1.2));
        assert_eq!(next_zoom(0.3, "zoom_out"), Some(0.25));
        assert_eq!(next_zoom(2.95, "zoom_in"), Some(3.0));
        assert_eq!(next_zoom(2.0, "zoom_reset"), Some(1.0));
        assert_eq!(next_zoom(1.0, "zoom:1.5"), Some(1.5));
        assert_eq!(next_zoom(1.0, "zoom:99"), Some(3.0));
        assert_eq!(next_zoom(1.0, "zoom:abc"), None);
        assert_eq!(next_zoom(1.0, "back"), None);
    }
}
