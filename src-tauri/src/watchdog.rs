//! Notices when Maquina stops responding, writes it down, and brings a hung window back.
//!
//! Two things can freeze the app: the native main thread (it runs the window, the menus and every synchronous
//! command) or the page inside the main window (its JavaScript). A background thread checks both:
//! - the main thread must run a tiny task every couple of seconds;
//! - the page must send `ui_heartbeat` every few seconds while it is on screen.
//!
//! When the user is looking at the window (it has the focus) and the page has not answered for a while, the page is
//! reloaded: the terminals live in the terminal host and the app's data is saved as it changes, so a reload loses
//! nothing but the frozen screen. Every episode goes to `logs/freeze.log` in the app's data folder, which is what
//! to read the next time someone says "it froze".
//!
//! A page can also be alive and still show a black window (the window and the dark themes are black underneath): the
//! interface crashed out of the page, or the GPU/compositor stopped drawing it. The heartbeat therefore carries the
//! page's health (`PageHealth`): when the focused, visible page reports no drawn frame for 15 s the web view is nudged
//! to rebuild its surface, and reloaded if that does not help; an empty page is reloaded. WebView2's own process
//! failures are handled in `webview_health.rs`. Uncaught page errors go to `logs/ui-errors.log` (`ui_error_log`).

use parking_lot::Mutex;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

/// The main thread is blocked when it has not run a check for this long.
const MAIN_THREAD_LIMIT: Duration = Duration::from_secs(10);
/// The page is hung when it has been on screen and focused, and silent, for this long. Pages that are hidden (a
/// locked screen, a minimized window) only run their timers about once a minute, so this only counts focused time.
const PAGE_LIMIT: Duration = Duration::from_secs(30);
/// After reloading, the page gets this long to load before it can be reloaded again.
const RELOAD_GRACE: Duration = Duration::from_secs(60);
/// The window must have had the focus this long before the page's health counts (a window just brought back may
/// still be waking its compositor up).
const HEALTH_FOCUS: Duration = Duration::from_secs(5);
/// Heartbeats (5 s apart) without a drawn frame before the web view is nudged, and before it is reloaded.
const STALL_NUDGE: u32 = 3;
const STALL_RELOAD: u32 = 6;
/// Heartbeats with nothing on the page before it is reloaded.
const EMPTY_RELOAD: u32 = 2;

/// What the page says about itself with each heartbeat (see src/lib/uiHealth.ts).
#[derive(Debug, Clone, Copy, serde::Deserialize)]
pub struct PageHealth {
    /// the page was visible during the whole interval
    pub visible: bool,
    /// the interface is on the page (React's root has content)
    pub painted: bool,
    /// a frame was drawn since the previous heartbeat (always true while hidden)
    pub framed: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum HealthAction {
    Fine,
    /// it draws again after having been nudged
    Recovered,
    /// ask the web view to rebuild its surface
    Nudge,
    /// reload the page, for this reason
    Reload(&'static str),
}

/// How long the watchdog itself sleeps between checks.
const PACE: Duration = Duration::from_secs(2);
/// A sleep of `PACE` that took this long means the whole computer was stopped (suspended, hibernated): nothing of
/// Maquina's could answer meanwhile, and it says nothing about it now.
const COMPUTER_STOPPED: Duration = Duration::from_secs(8);

/// Consecutive bad heartbeats.
#[derive(Debug, Default)]
pub struct HealthCounters {
    stalled: u32,
    empty: u32,
}

impl HealthCounters {
    /// One heartbeat's health. Only a focused, visible page counts: a hidden or covered page draws no frames by design.
    pub fn observe(&mut self, health: PageHealth, focused: bool) -> HealthAction {
        if !focused || !health.visible {
            *self = Self::default();
            return HealthAction::Fine;
        }
        self.empty = if health.painted { 0 } else { self.empty + 1 };
        if health.framed {
            let was_nudged = self.stalled >= STALL_NUDGE;
            self.stalled = 0;
            if was_nudged {
                return HealthAction::Recovered;
            }
        } else {
            self.stalled += 1;
        }
        if self.empty >= EMPTY_RELOAD {
            return HealthAction::Reload("la página está viva pero la interfaz desapareció (pantalla negra)");
        }
        if self.stalled >= STALL_RELOAD {
            return HealthAction::Reload("la página sigue sin pintar tras el empujón (pantalla negra)");
        }
        if self.stalled == STALL_NUDGE {
            return HealthAction::Nudge;
        }
        HealthAction::Fine
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[derive(Default)]
pub struct Watchdog {
    /// last time the main thread ran a check (ms since the epoch)
    main_beat: AtomicU64,
    /// last heartbeat from the page
    page_beat: AtomicU64,
    /// since when the main window has had the focus, 0 when it does not
    focused_since: AtomicU64,
    last_reload: AtomicU64,
    started: AtomicBool,
    /// Maquina is closing: a main thread busy tidying up is not a freeze
    closing: AtomicBool,
    log: Mutex<Option<std::path::PathBuf>>,
    health: Mutex<HealthCounters>,
}

impl Watchdog {
    /// A line in freeze.log.
    pub(crate) fn write(&self, line: &str) {
        let Some(path) = self.log.lock().clone() else { return };
        append_line(&path, line);
    }

    /// A line in ui-errors.log, next to freeze.log.
    fn write_error(&self, line: &str) {
        let Some(path) = self.log.lock().clone() else { return };
        append_line(&path.with_file_name("ui-errors.log"), line);
    }

    /// Whether the main window has had the focus long enough for the page's health to count.
    fn focused_long_enough(&self, now: u64) -> bool {
        let since = self.focused_since.load(Ordering::SeqCst);
        since != 0 && now.saturating_sub(since) >= HEALTH_FOCUS.as_millis() as u64
    }

    /// Reloads the main window's page, unless it was reloaded a moment ago. Returns whether it did.
    pub(crate) fn reload_main(&self, app: &AppHandle, reason: &str) -> bool {
        let now = now_ms();
        if now.saturating_sub(self.last_reload.load(Ordering::SeqCst)) < RELOAD_GRACE.as_millis() as u64 {
            return false;
        }
        self.last_reload.store(now, Ordering::SeqCst);
        *self.health.lock() = HealthCounters::default();
        self.write(&format!("{reason}: se recarga"));
        if let Some(main) = app.get_webview_window("main") {
            if let Err(error) = main.reload() {
                self.write(&format!("no se pudo recargar la página: {error}"));
                return false;
            }
        }
        true
    }
}

fn append_line(path: &std::path::Path, line: &str) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // a log that grew past 1 MB starts over, keeping the previous one aside
    if std::fs::metadata(path).map(|m| m.len() > 1024 * 1024).unwrap_or(false) {
        let _ = std::fs::rename(path, path.with_extension("old.log"));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{} {line}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
    }
}

impl Watchdog {
    /// Maquina is closing; nothing is watched any more.
    pub fn closing(&self) {
        self.closing.store(true, Ordering::SeqCst);
    }

    /// The computer is back after being suspended: everything counts from now.
    fn computer_back(&self, now: u64) {
        self.main_beat.store(now, Ordering::SeqCst);
        self.page_beat.store(now, Ordering::SeqCst);
        if self.focused_since.load(Ordering::SeqCst) != 0 {
            self.focused_since.store(now, Ordering::SeqCst);
        }
        *self.health.lock() = HealthCounters::default();
    }

    /// The page says it is alive.
    pub fn page_alive(&self) {
        self.page_beat.store(now_ms(), Ordering::SeqCst);
    }

    /// The main window gained or lost the focus (from the native window events, which do not depend on the page).
    pub fn focus_changed(&self, focused: bool) {
        let now = now_ms();
        if focused {
            // a page that was hidden has been throttled: give it a fresh start from the moment the user is back
            let _ = self.focused_since.compare_exchange(0, now, Ordering::SeqCst, Ordering::SeqCst);
            let beat = self.page_beat.load(Ordering::SeqCst);
            if beat < now {
                self.page_beat.store(beat.max(now.saturating_sub(5_000)), Ordering::SeqCst);
            }
        } else {
            self.focused_since.store(0, Ordering::SeqCst);
        }
    }
}

/// What to do about the page, given the times in ms. Pure, so the rules can be tested.
fn page_verdict(now: u64, page_beat: u64, focused_since: u64, last_reload: u64) -> bool {
    let limit = PAGE_LIMIT.as_millis() as u64;
    focused_since != 0
        && now.saturating_sub(focused_since) >= limit
        && now.saturating_sub(page_beat) >= limit
        && now.saturating_sub(last_reload) >= RELOAD_GRACE.as_millis() as u64
}

pub fn start(app: &AppHandle) {
    let dog = app.state::<Arc<Watchdog>>().inner().clone();
    if dog.started.swap(true, Ordering::SeqCst) {
        return;
    }
    *dog.log.lock() = app.path().app_data_dir().ok().map(|d| d.join("logs").join("freeze.log"));
    let now = now_ms();
    dog.main_beat.store(now, Ordering::SeqCst);
    dog.page_beat.store(now, Ordering::SeqCst);
    dog.last_reload.store(now, Ordering::SeqCst);
    dog.write(&format!("inicio de Maquina {}", env!("CARGO_PKG_VERSION")));

    let app = app.clone();
    std::thread::Builder::new()
        .name("maquina-watchdog".into())
        .spawn(move || {
            let mut main_blocked_since: Option<u64> = None;
            let mut page_silent_logged = false;
            loop {
                let before = now_ms();
                std::thread::sleep(PACE);
                if dog.closing.load(Ordering::SeqCst) {
                    return;
                }
                if now_ms().saturating_sub(before) >= COMPUTER_STOPPED.as_millis() as u64 {
                    main_blocked_since = None;
                    dog.computer_back(now_ms());
                }
                let probe = dog.clone();
                // the main thread proves it is alive by running this
                let _ = app.run_on_main_thread(move || probe.main_beat.store(now_ms(), Ordering::SeqCst));
                let now = now_ms();

                let main_beat = dog.main_beat.load(Ordering::SeqCst);
                if now.saturating_sub(main_beat) >= MAIN_THREAD_LIMIT.as_millis() as u64 {
                    if main_blocked_since.is_none() {
                        main_blocked_since = Some(main_beat);
                        dog.write("el hilo principal no responde (ventana congelada)");
                    }
                    continue; // nothing else can be done until it is free again
                }
                if let Some(since) = main_blocked_since.take() {
                    dog.write(&format!("el hilo principal volvió a responder tras {} s", now.saturating_sub(since) / 1000));
                }

                let page_beat = dog.page_beat.load(Ordering::SeqCst);
                let focused_since = dog.focused_since.load(Ordering::SeqCst);
                let last_reload = dog.last_reload.load(Ordering::SeqCst);
                if page_verdict(now, page_beat, focused_since, last_reload) {
                    let reason = format!("la página no responde desde hace {} s con la ventana en primer plano", now.saturating_sub(page_beat) / 1000);
                    dog.reload_main(&app, &reason);
                    page_silent_logged = true;
                } else if page_silent_logged && now.saturating_sub(page_beat) < 10_000 {
                    page_silent_logged = false;
                    dog.write("la página vuelve a responder");
                }
            }
        })
        .ok();
}

/// The page's heartbeat; sent every few seconds by the main window, with how the page is (see `PageHealth`).
#[tauri::command]
pub async fn ui_heartbeat(app: AppHandle, state: tauri::State<'_, Arc<Watchdog>>, health: Option<PageHealth>) -> Result<(), String> {
    state.page_alive();
    let Some(health) = health else { return Ok(()) };
    let focused = state.focused_long_enough(now_ms());
    let action = state.health.lock().observe(health, focused);
    match action {
        HealthAction::Fine => {}
        HealthAction::Recovered => state.write("la página vuelve a pintar"),
        HealthAction::Nudge => {
            state.write("la página está viva pero no pinta desde hace 15 s (pantalla negra): se reconstruye su superficie");
            if let Some(main) = app.get_webview_window("main") {
                crate::webview_health::nudge(&main);
            }
        }
        HealthAction::Reload(reason) => {
            state.reload_main(&app, reason);
        }
    }
    Ok(())
}

/// An uncaught error of a page (src/lib/uiHealth.ts), written to logs/ui-errors.log.
#[tauri::command]
pub async fn ui_error_log(
    state: tauri::State<'_, Arc<Watchdog>>,
    window: String,
    kind: String,
    message: String,
    detail: Option<String>,
) -> Result<(), String> {
    let clip = |text: &str, max: usize| text.chars().take(max).collect::<String>();
    let mut line = format!("[{}] {}: {}", clip(&window, 60), clip(&kind, 30), clip(&message, 2000));
    if let Some(detail) = detail.filter(|d| !d.trim().is_empty()) {
        line.push('\n');
        for row in clip(&detail, 8000).lines() {
            line.push_str("    ");
            line.push_str(row);
            line.push('\n');
        }
    }
    state.write_error(line.trim_end());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_reloaded_only_when_the_user_looks_at_it_and_it_stays_silent() {
        let s = 1_000u64;
        // focused for 40 s, silent for 40 s, no recent reload: reload
        assert!(page_verdict(100 * s, 60 * s, 60 * s, 0));
        // not focused (locked screen, another app in front): never, however long the silence
        assert!(!page_verdict(1000 * s, 0, 0, 0));
        // just came back: the hidden page gets the full limit to answer
        assert!(!page_verdict(100 * s, 10 * s, 90 * s, 0));
        // it answered recently
        assert!(!page_verdict(100 * s, 95 * s, 10 * s, 0));
        // reloaded a moment ago: give it time to load
        assert!(!page_verdict(100 * s, 10 * s, 10 * s, 70 * s));
    }

    fn health(visible: bool, painted: bool, framed: bool) -> PageHealth {
        PageHealth { visible, painted, framed }
    }

    #[test]
    fn a_page_that_stops_drawing_is_nudged_then_reloaded() {
        let mut c = HealthCounters::default();
        let stuck = health(true, true, false);
        assert_eq!(c.observe(stuck, true), HealthAction::Fine);
        assert_eq!(c.observe(stuck, true), HealthAction::Fine);
        assert_eq!(c.observe(stuck, true), HealthAction::Nudge);
        assert_eq!(c.observe(stuck, true), HealthAction::Fine);
        assert_eq!(c.observe(stuck, true), HealthAction::Fine);
        assert!(matches!(c.observe(stuck, true), HealthAction::Reload(_)));
        // still stuck (the reload was refused by its grace): it keeps asking
        assert!(matches!(c.observe(stuck, true), HealthAction::Reload(_)));
    }

    #[test]
    fn a_nudged_page_that_draws_again_is_noted_once() {
        let mut c = HealthCounters::default();
        let stuck = health(true, true, false);
        for _ in 0..3 {
            c.observe(stuck, true);
        }
        assert_eq!(c.observe(health(true, true, true), true), HealthAction::Recovered);
        assert_eq!(c.observe(health(true, true, true), true), HealthAction::Fine);
        // two missed frames and then one drawn: nothing to say
        c.observe(stuck, true);
        c.observe(stuck, true);
        assert_eq!(c.observe(health(true, true, true), true), HealthAction::Fine);
    }

    #[test]
    fn hidden_or_unfocused_pages_never_count() {
        let mut c = HealthCounters::default();
        for _ in 0..20 {
            assert_eq!(c.observe(health(false, true, false), true), HealthAction::Fine);
            assert_eq!(c.observe(health(true, false, false), false), HealthAction::Fine);
        }
        // the counters started over when it was hidden
        assert_eq!(c.observe(health(true, true, false), true), HealthAction::Fine);
    }

    #[test]
    fn an_empty_page_is_reloaded_after_two_beats() {
        let mut c = HealthCounters::default();
        assert_eq!(c.observe(health(true, false, true), true), HealthAction::Fine);
        assert!(matches!(c.observe(health(true, false, true), true), HealthAction::Reload(_)));
        let mut c = HealthCounters::default();
        c.observe(health(true, false, true), true);
        assert_eq!(c.observe(health(true, true, true), true), HealthAction::Fine);
    }

    #[test]
    fn a_suspended_computer_is_not_a_freeze() {
        let s = 1_000u64;
        let dog = Watchdog::default();
        dog.main_beat.store(10 * s, Ordering::SeqCst);
        dog.page_beat.store(10 * s, Ordering::SeqCst);
        dog.focused_since.store(5 * s, Ordering::SeqCst);
        let now = 9_000 * s;
        assert!(page_verdict(now, dog.page_beat.load(Ordering::SeqCst), dog.focused_since.load(Ordering::SeqCst), 0));
        dog.computer_back(now);
        assert!(!page_verdict(now, dog.page_beat.load(Ordering::SeqCst), dog.focused_since.load(Ordering::SeqCst), 0));
        assert_eq!(dog.main_beat.load(Ordering::SeqCst), now);
        // without the focus it stays that way
        dog.focus_changed(false);
        dog.computer_back(now + s);
        assert_eq!(dog.focused_since.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn focus_gives_a_throttled_page_a_fresh_start() {
        let dog = Watchdog::default();
        dog.page_beat.store(1, Ordering::SeqCst);
        dog.focus_changed(true);
        let since = dog.focused_since.load(Ordering::SeqCst);
        assert!(since > 0);
        assert!(dog.page_beat.load(Ordering::SeqCst) >= since - 5_000);
        dog.focus_changed(false);
        assert_eq!(dog.focused_since.load(Ordering::SeqCst), 0);
    }
}
