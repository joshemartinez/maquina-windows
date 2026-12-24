//! The main window's web view, watched from WebView2 itself.
//!
//! When one of WebView2's processes dies, the window can be left black: the window is black underneath and nothing
//! draws on it any more. Maquina used to ignore these events, so they left no trace and nothing brought the page back.
//! Now every failure is written to `logs/freeze.log` and answered:
//! - the page's renderer exited: the page is reloaded (terminals live in the terminal host, data is saved as it
//!   changes, so a reload only loses the dead screen);
//! - the GPU process exited: Chromium starts a new one, but the window's surface does not always come back (hybrid
//!   laptops, a display change, a lock/unlock). The web view is nudged to rebuild it; after 3 GPU failures within
//!   2 minutes the page is reloaded as well;
//! - the renderer stopped answering: only noted, the watchdog already reloads a page that stays silent.
//!
//! Failures of the whole WebView2 runtime (browser process) can only be noted: the web view cannot be brought back
//! from inside, Maquina has to be opened again.

use tauri::{AppHandle, Manager, WebviewWindow};

/// What a WebView2 process failure means for the main window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    RendererExited,
    RendererHung,
    Gpu,
    Browser,
    Other,
}

/// From WebView2's COREWEBVIEW2_PROCESS_FAILED_KIND values. Pure, for tests.
pub fn classify(kind: i32) -> Failure {
    match kind {
        0 => Failure::Browser,
        1 => Failure::RendererExited,
        2 => Failure::RendererHung,
        6 => Failure::Gpu,
        _ => Failure::Other,
    }
}

const GPU_WINDOW_MS: u64 = 120_000;
const GPU_RELOAD_AFTER: usize = 3;

/// Records a GPU failure at `now` and says whether there have been enough lately to reload the page too. Pure on
/// its list, for tests.
pub fn gpu_failure(recent: &mut Vec<u64>, now: u64) -> bool {
    recent.retain(|&at| now.saturating_sub(at) < GPU_WINDOW_MS);
    recent.push(now);
    recent.len() >= GPU_RELOAD_AFTER
}

fn kind_name(kind: i32) -> &'static str {
    match kind {
        0 => "el proceso principal de WebView2",
        1 => "el proceso que dibuja la página",
        2 => "el proceso que dibuja la página (no responde)",
        3 => "el proceso de un marco de la página",
        4 => "un proceso auxiliar",
        5 => "el ayudante del sandbox",
        6 => "el proceso de la GPU",
        _ => "un proceso de WebView2",
    }
}

fn reason_name(reason: i32) -> &'static str {
    match reason {
        1 => "no responde",
        2 => "terminado por el sistema u otro programa",
        3 => "se cerró por un fallo",
        4 => "no pudo arrancar",
        5 => "sin memoria",
        6 => "perfil borrado",
        _ => "inesperado",
    }
}

/// Asks the web view to rebuild its surface: hidden and shown again, and told its window may have moved. Harmless
/// for a page that draws; used only when the page is alive but nothing reaches the screen.
pub fn nudge(webview: &WebviewWindow) {
    #[cfg(windows)]
    {
        let _ = webview.with_webview(|platform| unsafe {
            let controller = platform.controller();
            let _ = controller.SetIsVisible(false);
            let _ = controller.SetIsVisible(true);
            let _ = controller.NotifyParentWindowPositionChanged();
        });
    }
    #[cfg(not(windows))]
    let _ = webview;
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn on_failure(app: &AppHandle, kind: i32, detail: &str) {
    let dog = app.state::<std::sync::Arc<crate::watchdog::Watchdog>>().inner().clone();
    let what = format!("{} se cerró{detail}", kind_name(kind));
    match classify(kind) {
        Failure::RendererExited => {
            if !dog.reload_main(app, &what) {
                dog.write(&format!("{what}; se recargó hace un momento, se espera"));
            }
        }
        Failure::Gpu => {
            static RECENT: parking_lot::Mutex<Vec<u64>> = parking_lot::Mutex::new(Vec::new());
            let reload = gpu_failure(&mut RECENT.lock(), now_ms());
            dog.write(&format!("{what}: se reconstruye la superficie de la ventana"));
            let app = app.clone();
            // Chromium needs a moment to start the new GPU process before the surface can be rebuilt on it
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                if let Some(main) = app.get_webview_window("main") {
                    nudge(&main);
                }
                if reload {
                    let dog = app.state::<std::sync::Arc<crate::watchdog::Watchdog>>().inner().clone();
                    dog.reload_main(&app, "la GPU falló 3 veces en 2 minutos");
                }
            });
        }
        Failure::RendererHung => dog.write(&format!("{} dejó de responder{detail}", kind_name(1))),
        Failure::Browser => dog.write(&format!("{what}: la ventana no se puede recuperar, hay que abrir Maquina de nuevo")),
        Failure::Other => dog.write(&what),
    }
}

/// Starts listening to the main window's WebView2 process failures. Call once, after the main window exists.
pub fn watch(app: &AppHandle) {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2ProcessFailedEventArgs2, COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_REASON,
        };
        use windows::core::Interface;
        let Some(main) = app.get_webview_window("main") else { return };
        let app = app.clone();
        let _ = main.with_webview(move |platform| unsafe {
            let Ok(core) = platform.controller().CoreWebView2() else { return };
            let handler = webview2_com::ProcessFailedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                let _ = args.ProcessFailedKind(&mut kind);
                let mut detail = String::new();
                if let Ok(more) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                    let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                    let mut code = 0i32;
                    let _ = more.Reason(&mut reason);
                    let _ = more.ExitCode(&mut code);
                    detail = format!(" ({}, código {code:#x})", reason_name(reason.0));
                }
                on_failure(&app, kind.0, &detail);
                Ok(())
            }));
            let mut token = 0;
            if let Err(error) = core.add_ProcessFailed(&handler, &mut token) {
                eprintln!("No se pudieron observar los fallos de WebView2: {error}");
            }
        });
    }
    #[cfg(not(windows))]
    let _ = app;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_are_told_apart() {
        assert_eq!(classify(0), Failure::Browser);
        assert_eq!(classify(1), Failure::RendererExited);
        assert_eq!(classify(2), Failure::RendererHung);
        assert_eq!(classify(6), Failure::Gpu);
        assert_eq!(classify(3), Failure::Other);
        assert_eq!(classify(4), Failure::Other);
    }

    #[cfg(windows)]
    #[test]
    fn the_kinds_match_webview2() {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        assert_eq!(COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED.0, 0);
        assert_eq!(COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED.0, 1);
        assert_eq!(COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE.0, 2);
        assert_eq!(COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED.0, 6);
        assert_eq!(COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE.0, 1);
        assert_eq!(COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED.0, 3);
        assert_eq!(COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY.0, 5);
    }

    #[test]
    fn three_gpu_failures_in_two_minutes_also_reload() {
        let mut recent = Vec::new();
        assert!(!gpu_failure(&mut recent, 0));
        assert!(!gpu_failure(&mut recent, 30_000));
        assert!(gpu_failure(&mut recent, 60_000));
        // spread out: never
        let mut recent = Vec::new();
        assert!(!gpu_failure(&mut recent, 0));
        assert!(!gpu_failure(&mut recent, 100_000));
        assert!(!gpu_failure(&mut recent, 230_000));
    }
}
