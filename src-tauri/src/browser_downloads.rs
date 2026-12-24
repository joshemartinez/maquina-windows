//! Downloads from the embedded browsers. The browser engine's own download flyout is kept closed: every download
//! is reported to the app instead ("browser-download" events), so the browser's side bar can show a tray with its
//! progress, pause, resume or cancel it, and reveal the file in its folder.

use serde::Serialize;
use tauri::{AppHandle, Manager};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadUpdate {
    /// Numbered per run of the app
    pub id: u64,
    /// The browser that started it
    pub label: String,
    pub url: String,
    pub path: String,
    pub file_name: String,
    pub received: i64,
    /// -1 when the server did not say
    pub total: i64,
    /// "progress" | "paused" | "confirm" (all bytes in, held until the user keeps it) | "done" | "cancelled" | "failed"
    pub state: &'static str,
    pub can_resume: bool,
    /// The first report of this download
    pub started: bool,
}

pub fn file_name_of(path: &str, url: &str) -> String {
    let from_path = std::path::Path::new(path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    if !from_path.is_empty() {
        return from_path;
    }
    let tail = url.split(['?', '#']).next().unwrap_or("").rsplit('/').next().unwrap_or("");
    if tail.is_empty() { "descarga".into() } else { tail.into() }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};
    use tauri::Emitter;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2DownloadOperation, ICoreWebView2_4, ICoreWebView2_9, COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON,
        COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED, COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_PAUSED,
        COREWEBVIEW2_DOWNLOAD_STATE, COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED, COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED,
    };
    use webview2_com::{BytesReceivedChangedEventHandler, DownloadStartingEventHandler, StateChangedEventHandler};
    use windows::core::{Interface, BOOL, PWSTR};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    /// A download the engine is still running, pausing or holding
    struct Live {
        op: ICoreWebView2DownloadOperation,
        /// the browser it came from, to open the engine's own download dialog
        core: Option<ICoreWebView2_9>,
        label: String,
        url: String,
        /// already reported as waiting for the user's confirmation
        held: bool,
    }

    thread_local! {
        /// Engine objects live on the UI thread, and so does this map.
        static OPS: RefCell<HashMap<u64, Live>> = RefCell::new(HashMap::new());
    }

    /// How often a running download reports its progress
    const PROGRESS_EVERY: Duration = Duration::from_millis(250);
    /// All bytes in and still "in progress" this long: the engine holds it until the user keeps or discards it
    /// (executables, uncommon files, files over plain http). Its own dialog is where that is decided.
    const HOLD_AFTER: Duration = Duration::from_millis(1800);

    unsafe fn read(op: &ICoreWebView2DownloadOperation, id: u64, label: &str, url: &str, started: bool) -> DownloadUpdate {
        let mut path = PWSTR::null();
        let path = if op.ResultFilePath(&mut path).is_ok() { webview2_com::take_pwstr(path) } else { String::new() };
        let (mut received, mut total) = (0i64, -1i64);
        let _ = op.BytesReceived(&mut received);
        let _ = op.TotalBytesToReceive(&mut total);
        let mut state = COREWEBVIEW2_DOWNLOAD_STATE::default();
        let _ = op.State(&mut state);
        let mut reason = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON::default();
        let _ = op.InterruptReason(&mut reason);
        let mut can_resume = BOOL(0);
        let _ = op.CanResume(&mut can_resume);
        let state = if state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
            "done"
        } else if state == COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED {
            if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_PAUSED {
                "paused"
            } else if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED {
                "cancelled"
            } else {
                "failed"
            }
        } else {
            "progress"
        };
        DownloadUpdate {
            id,
            label: label.to_string(),
            url: url.to_string(),
            file_name: file_name_of(&path, url),
            path,
            received,
            total: if total > 0 { total } else { -1 },
            state,
            can_resume: can_resume.as_bool(),
            started,
        }
    }

    fn complete_bytes(u: &DownloadUpdate) -> bool {
        u.state == "progress" && u.total > 0 && u.received >= u.total
    }

    /// Looks again a moment later: a download that has every byte but is still running is waiting for the user.
    fn check_hold_later(app: &AppHandle, id: u64) {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(HOLD_AFTER);
            let main = app.clone();
            let _ = main.run_on_main_thread(move || unsafe {
                let found = OPS.with(|m| {
                    let mut m = m.borrow_mut();
                    let live = m.get_mut(&id)?;
                    if live.held {
                        return None;
                    }
                    let mut update = read(&live.op, id, &live.label, &live.url, false);
                    if !complete_bytes(&update) {
                        return None;
                    }
                    live.held = true;
                    update.state = "confirm";
                    Some((update, live.core.clone()))
                });
                if let Some((update, core)) = found {
                    let _ = app.emit("browser-download", update);
                    // like any browser: its warning, with "keep" and "delete", opens by itself
                    if let Some(core) = core {
                        let _ = core.OpenDefaultDownloadDialog();
                    }
                }
            });
        });
    }

    /// Starts reporting the downloads of a browser just created.
    pub fn watch(app: &AppHandle, webview: &tauri::Webview, label: String) {
        let app = app.clone();
        let _ = webview.with_webview(move |platform| unsafe {
            let Ok(core) = platform.controller().CoreWebView2() else { return };
            let Ok(core4) = core.cast::<ICoreWebView2_4>() else { return };
            let handler = DownloadStartingEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                // the tray in the side bar shows it: the engine's flyout over the page stays closed
                args.SetHandled(true)?;
                let op = args.DownloadOperation()?;
                let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
                let mut uri = PWSTR::null();
                op.Uri(&mut uri)?;
                let url = webview2_com::take_pwstr(uri);
                let core9 = sender.and_then(|c| c.cast::<ICoreWebView2_9>().ok());
                OPS.with(|m| m.borrow_mut().insert(id, Live { op: op.clone(), core: core9, label: label.clone(), url: url.clone(), held: false }));
                let mut first = read(&op, id, &label, &url, true);
                if first.path.is_empty() {
                    let mut proposed = PWSTR::null();
                    if args.ResultFilePath(&mut proposed).is_ok() {
                        first.path = webview2_com::take_pwstr(proposed);
                        first.file_name = file_name_of(&first.path, &url);
                    }
                }
                // small files may arrive whole before the first report
                if complete_bytes(&first) {
                    check_hold_later(&app, id);
                }
                let _ = app.emit("browser-download", first);

                let (app_p, label_p, url_p) = (app.clone(), label.clone(), url.clone());
                let mut last = Instant::now();
                let mut hold_checked = false;
                op.add_BytesReceivedChanged(
                    &BytesReceivedChangedEventHandler::create(Box::new(move |op, _| {
                        let Some(op) = op else { return Ok(()) };
                        let update = read(&op, id, &label_p, &url_p, false);
                        let whole = complete_bytes(&update);
                        // the last bytes are always reported, so the bar reaches the end
                        if whole || last.elapsed() >= PROGRESS_EVERY {
                            last = Instant::now();
                            let _ = app_p.emit("browser-download", update);
                        }
                        if whole && !hold_checked {
                            hold_checked = true;
                            check_hold_later(&app_p, id);
                        }
                        Ok(())
                    })),
                    &mut 0i64,
                )?;

                let (app_s, label_s, url_s) = (app.clone(), label.clone(), url.clone());
                op.add_StateChanged(
                    &StateChangedEventHandler::create(Box::new(move |op, _| {
                        let Some(op) = op else { return Ok(()) };
                        let update = read(&op, id, &label_s, &url_s, false);
                        let over = matches!(update.state, "done" | "cancelled") || (update.state == "failed" && !update.can_resume);
                        if over {
                            OPS.with(|m| m.borrow_mut().remove(&id));
                        }
                        let _ = app_s.emit("browser-download", update);
                        Ok(())
                    })),
                    &mut 0i64,
                )?;
                Ok(())
            }));
            let _ = core4.add_DownloadStarting(&handler, &mut 0i64);
        });
    }

    /// pause, resume, cancel, or review (the engine's dialog, to keep or discard a held file); runs on the UI
    /// thread, where the downloads live
    pub fn act(id: u64, action: &str) {
        let Some((op, core)) = OPS.with(|m| m.borrow().get(&id).map(|l| (l.op.clone(), l.core.clone()))) else { return };
        unsafe {
            let _ = match action {
                "pause" => op.Pause(),
                "resume" => op.Resume(),
                "cancel" => op.Cancel(),
                "review" => core.map_or(Ok(()), |c| c.OpenDefaultDownloadDialog()),
                _ => Ok(()),
            };
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub fn watch(_app: &AppHandle, _webview: &tauri::Webview, _label: String) {}
    pub fn act(_id: u64, _action: &str) {}
}

pub use platform::watch;

/// Pauses, resumes or cancels a download of an embedded browser, or opens the engine dialog to keep a held one. Its new state arrives as a "browser-download" event.
#[tauri::command]
pub async fn browser_download_action(app: AppHandle, id: u64, action: String) -> Result<(), String> {
    if !matches!(action.as_str(), "pause" | "resume" | "cancel" | "review") {
        return Err("Acción no válida".into());
    }
    app.run_on_main_thread(move || platform::act(id, &action)).map_err(|e| e.to_string())
}

/// Shows a downloaded file selected in its folder. Without a file (or when it is gone) it opens the folder it was in,
/// and with nothing at all the user's Downloads folder.
#[tauri::command]
pub async fn browser_download_reveal(app: AppHandle, path: Option<String>) -> Result<(), String> {
    use std::path::PathBuf;
    let file = path.filter(|p| !p.trim().is_empty()).map(PathBuf::from);
    // (file to select, folder to open): exactly one is set
    let (select, folder): (Option<PathBuf>, Option<PathBuf>) = match file {
        Some(f) if f.is_file() => (Some(f), None),
        Some(f) if f.parent().is_some_and(|p| p.is_dir()) => (None, f.parent().map(|p| p.to_path_buf())),
        _ => (None, Some(app.path().download_dir().map_err(|_| "No encuentro la carpeta de descargas".to_string())?)),
    };

    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer.exe");
        match (&select, &folder) {
            (Some(f), _) => cmd.arg(format!("/select,{}", f.display())),
            (None, Some(dir)) => cmd.arg(dir),
            _ => return Ok(()),
        };
        cmd.spawn().map_err(|e| format!("No se pudo abrir el Explorador: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        match (&select, &folder) {
            (Some(f), _) => cmd.arg("-R").arg(f),
            (None, Some(dir)) => cmd.arg(dir),
            _ => return Ok(()),
        };
        cmd.spawn().map_err(|e| format!("No se pudo abrir Finder: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = select.as_ref().and_then(|f| f.parent().map(|p| p.to_path_buf())).or(folder);
        if let Some(dir) = dir {
            std::process::Command::new("xdg-open").arg(dir).spawn().map_err(|e| format!("No se pudo abrir la carpeta: {e}"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_come_from_the_path_then_the_address() {
        // a path with the platform's own separators: backslashes only split on Windows
        let local = if cfg!(target_os = "windows") { r"C:\Users\x\Downloads\setup.exe" } else { "/home/x/Downloads/setup.exe" };
        assert_eq!(file_name_of(local, "https://a.com/b"), "setup.exe");
        assert_eq!(file_name_of("", "https://a.com/files/report.pdf?x=1#y"), "report.pdf");
        assert_eq!(file_name_of("", "https://a.com/"), "descarga");
    }
}
