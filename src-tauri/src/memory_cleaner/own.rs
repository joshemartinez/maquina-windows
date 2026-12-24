//! Maquina's own memory while nobody looks at it. When a window has been minimized or hidden for two minutes, its
//! web views are asked to use as little memory as they can (WebView2's «memory usage target: low»: caches dropped,
//! memory handed back; scripts, terminals and agents keep running). The moment the window comes back — it gains the
//! focus, is restored, or the next check sees it — they go back to normal. Nothing changes while a window is on
//! screen, so its look and its animations are never touched.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use tauri::{AppHandle, Manager, WindowEvent};

/// How long a window must stay out of sight first: a quick minimize and restore never pays anything.
pub const HIDDEN_SECS: f64 = 120.0;

#[derive(Default)]
struct Own {
    /// web view label → when its window was first seen out of sight
    hidden_since: HashMap<String, Instant>,
    /// web views asked to use little memory
    low: HashSet<String>,
    /// windows whose events are already followed
    hooked: HashSet<String>,
}

fn own() -> &'static Mutex<Own> {
    static OWN: OnceLock<Mutex<Own>> = OnceLock::new();
    OWN.get_or_init(Default::default)
}

/// The decision for one web view: Some(true) to lower it, Some(false) to bring it back, None to leave it.
pub fn decide(enabled: bool, out_of_sight_secs: Option<f64>, is_low: bool) -> Option<bool> {
    match (enabled, out_of_sight_secs) {
        (true, Some(secs)) if secs >= HIDDEN_SECS && !is_low => Some(true),
        (true, Some(_)) => None,
        _ if is_low => Some(false),
        _ => None,
    }
}

/// One pass over every web view (every 5 s from the memory monitor). Returns how many use little memory now.
pub fn tick(app: &AppHandle, enabled: bool) -> usize {
    let now = Instant::now();
    let mut changes: Vec<(tauri::Webview, bool)> = Vec::new();
    // The windows answer from the main thread, and the main thread takes this same lock when a window gains the focus
    // or changes size: asking them with the lock held would leave each waiting for the other, frozen for good.
    let seen: Vec<(String, tauri::Webview, bool)> = app
        .webviews()
        .into_iter()
        .map(|(label, webview)| {
            let window = webview.window();
            let out_of_sight = window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true);
            (label, webview, out_of_sight)
        })
        .collect();
    let mut unhooked: Vec<tauri::Window> = Vec::new();
    {
        let Ok(mut o) = own().lock() else { return 0 };
        let mut alive = HashSet::new();
        for (label, webview, out_of_sight) in seen {
            alive.insert(label.clone());
            let window = webview.window();
            if o.hooked.insert(window.label().to_string()) {
                unhooked.push(window);
            }
            let secs = if out_of_sight {
                Some(now.duration_since(*o.hidden_since.entry(label.clone()).or_insert(now)).as_secs_f64())
            } else {
                o.hidden_since.remove(&label);
                None
            };
            match decide(enabled, secs, o.low.contains(&label)) {
                Some(true) => {
                    o.low.insert(label.clone());
                    changes.push((webview, true));
                }
                Some(false) => {
                    o.low.remove(&label);
                    changes.push((webview, false));
                }
                None => {}
            }
        }
        o.low.retain(|l| alive.contains(l));
        o.hidden_since.retain(|l, _| alive.contains(l));
    }
    for window in unhooked {
        hook(app, &window);
    }
    for (webview, low) in changes {
        set_low(&webview, low);
    }
    own().lock().map(|o| o.low.len()).unwrap_or(0)
}

/// Brings a window's web views back the instant it is focused or restored, without waiting for the next pass.
fn hook(app: &AppHandle, window: &tauri::Window) {
    let app = app.clone();
    let label = window.label().to_string();
    window.on_window_event(move |event| {
        if !matches!(event, WindowEvent::Focused(true) | WindowEvent::Resized(_)) {
            return;
        }
        let Some(window) = app.get_window(&label) else { return };
        if window.is_minimized().unwrap_or(false) {
            return;
        }
        let back: Vec<tauri::Webview> = {
            let Ok(mut o) = own().lock() else { return };
            let views: Vec<tauri::Webview> = window.webviews().into_iter().filter(|w| o.low.contains(w.label())).collect();
            for w in &views {
                o.low.remove(w.label());
                o.hidden_since.remove(w.label());
            }
            views
        };
        for webview in back {
            set_low(&webview, false);
        }
    });
}

/// Everything back to normal (the option was turned off, or Maquina is closing).
pub fn restore_all(app: &AppHandle) {
    let low: Vec<String> = own().lock().map(|mut o| o.low.drain().collect()).unwrap_or_default();
    for label in low {
        if let Some(webview) = app.get_webview(&label) {
            set_low(&webview, false);
        }
    }
}

#[cfg(windows)]
fn set_low(webview: &tauri::Webview, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows::core::Interface;
    let _ = webview.with_webview(move |platform| {
        // SAFETY: the controller and its web view are alive for the duration of this callback
        unsafe {
            let Ok(core) = platform.controller().CoreWebView2() else { return };
            // older WebView2 runtimes do not have it: then nothing happens
            let Ok(core) = core.cast::<ICoreWebView2_19>() else { return };
            let level = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
            let _ = core.SetMemoryUsageTargetLevel(level);
        }
    });
}

/// WebKitGTK has no such setting: nothing to do.
#[cfg(not(windows))]
fn set_low(_webview: &tauri::Webview, _low: bool) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_window_out_of_sight_for_two_minutes_saves_memory() {
        // on screen: never lowered, and brought back if it was
        assert_eq!(decide(true, None, false), None);
        assert_eq!(decide(true, None, true), Some(false));
        // minimized a moment: nothing yet
        assert_eq!(decide(true, Some(30.0), false), None);
        // two minutes out of sight: lowered once
        assert_eq!(decide(true, Some(HIDDEN_SECS), false), Some(true));
        assert_eq!(decide(true, Some(500.0), true), None);
        // the option turned off: everything back
        assert_eq!(decide(false, Some(500.0), true), Some(false));
        assert_eq!(decide(false, Some(500.0), false), None);
    }
}
