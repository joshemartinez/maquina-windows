//! First-party desktop surfaces. Only the main window can configure/publish; auxiliary
//! webviews receive a read-only UI snapshot and send actions back to the main window.
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, sync::{Arc, atomic::{AtomicBool, Ordering}}, time::Duration};
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    dock_enabled: bool,
    /// true: the dock appears only while the main window is minimized or closed into the tray;
    /// false: it stays on screen with Maquina open too. Missing (older builds) keeps the first.
    #[serde(default = "only_when_away_default")]
    dock_only_when_away: bool,
    /// "left", "right" or "top" (the dock lies along the top edge, centred by `position`)
    edge: String,
    position: f64,
    monitor: String,
    /// The dynamic island: a pill at the top centre of the screen that shows what the bots are doing.
    #[serde(default = "only_when_away_default")]
    island_enabled: bool,
    #[serde(default = "only_when_away_default")]
    island_only_when_away: bool,
}

fn only_when_away_default() -> bool { true }

#[derive(Clone, Copy, Deserialize)]
pub struct HitRect { x: f64, y: f64, width: f64, height: f64 }

#[derive(Clone)]
struct Surface {
    // Screen logical coordinates, per-monitor scale (also supports negative origins).
    x: f64, y: f64, width: f64, height: f64, scale: f64,
    area_x: f64, area_y: f64, area_w: f64, area_h: f64,
    left: bool, top: bool, position: f64,
    hits: Vec<HitRect>, ignoring: bool, visible: bool,
    /// also shown while the main window is open (its "only when away" preference turned off)
    always: bool,
    /// the island was called up with its shortcut: it stays on screen, whatever the main window does, until it closes
    summoned: bool,
    /// while the grip is held: the cursor along the edge, the position then, and the rail's travel (logical px)
    drag: Option<(f64, f64, f64)>,
}

#[derive(Default, Clone)]
pub struct DesktopOverlays {
    surfaces: Arc<Mutex<HashMap<String, Surface>>>,
    snapshot: Arc<Mutex<Value>>,
    polling: Arc<AtomicBool>,
    /// the global shortcut that calls up the island, while one is registered
    island_shortcut: Arc<Mutex<Option<Shortcut>>>,
}

#[derive(Serialize)]
pub struct Display { id: String, name: String }

fn dock_should_be_visible(always: bool, main_visible: bool, main_minimized: bool) -> bool {
    always || !main_visible || main_minimized
}

/// The pointer in physical pixels. Tauri answers this from the main thread, and the panels ask many times a second:
/// Windows gives the same answer to any thread, so nobody has to wait for the interface and the interface is left alone.
#[cfg(target_os = "windows")]
fn cursor(_app: &tauri::AppHandle) -> Option<(f64, f64)> {
    use windows::Win32::{Foundation::POINT, UI::WindowsAndMessaging::GetCursorPos};
    let mut point = POINT::default();
    unsafe { GetCursorPos(&mut point) }.ok()?;
    Some((point.x as f64, point.y as f64))
}

#[cfg(not(target_os = "windows"))]
fn cursor(app: &tauri::AppHandle) -> Option<(f64, f64)> {
    app.cursor_position().ok().map(|p| (p.x, p.y))
}

/// Whether the main window is shown, and whether it is minimized; read directly for the same reason as the pointer.
#[cfg(target_os = "windows")]
fn main_state(main: &tauri::Window) -> (bool, bool) {
    use std::sync::atomic::AtomicIsize;
    use windows::Win32::{Foundation::HWND, UI::WindowsAndMessaging::{IsIconic, IsWindow, IsWindowVisible}};
    static MAIN: AtomicIsize = AtomicIsize::new(0);
    let mut hwnd = HWND(MAIN.load(Ordering::Relaxed) as *mut _);
    if hwnd.0.is_null() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        let Ok(found) = main.hwnd() else { return (true, false) };
        hwnd = HWND(found.0 as *mut _);
        MAIN.store(hwnd.0 as isize, Ordering::Relaxed);
    }
    unsafe { (IsWindowVisible(hwnd).as_bool(), IsIconic(hwnd).as_bool()) }
}

#[cfg(not(target_os = "windows"))]
fn main_state(main: &tauri::Window) -> (bool, bool) {
    (main.is_visible().unwrap_or(true), main.is_minimized().unwrap_or(false))
}

/// Native visibility, not focus: switching to another app must not reveal the dock.
/// Also polled below because Windows does not always emit a resize when minimized.
pub fn sync_visibility(app: &tauri::AppHandle) {
    let Some(main) = app.get_window("main") else { return };
    let state = app.state::<DesktopOverlays>();
    let (main_visible, main_minimized) = main_state(&main);
    // Never hold the surfaces lock during native window calls: those can wait on the UI thread.
    let surfaces = state.surfaces.lock().clone();
    for (label, surface) in surfaces {
        let visible = surface.summoned || dock_should_be_visible(surface.always, main_visible, main_minimized);
        if surface.visible == visible { continue; }
        let Some(win) = app.get_window(&label) else { continue };
        let result = if visible { win.show() } else { win.hide() };
        if result.is_ok() {
            if let Some(surface) = state.surfaces.lock().get_mut(&label) { surface.visible = visible; }
        }
    }
}

fn owner(window: &tauri::Window) -> Result<(), String> {
    if window.label() == "main" { Ok(()) } else { Err("Solo la ventana principal configura los paneles".into()) }
}

#[tauri::command]
pub fn desktop_overlay_displays(app: tauri::AppHandle) -> Result<Vec<Display>, String> {
    Ok(app.available_monitors().map_err(|e| e.to_string())?.iter().enumerate().map(|(i, m)| Display {
        id: m.name().cloned().unwrap_or_else(|| format!("display-{i}")),
        name: format!("{} · {} × {}", m.name().cloned().unwrap_or_else(|| format!("Pantalla {}", i + 1)), m.size().width, m.size().height),
    }).collect())
}

fn place(win: &tauri::Window, surface: &mut Surface, width: f64, height: f64) -> Result<(), String> {
    surface.width = width.clamp(6.0, surface.area_w);
    surface.height = height.clamp(6.0, surface.area_h);
    // Along the top edge `position` runs left to right; on a side edge it runs top to bottom.
    surface.x = if surface.top {
        surface.area_x + (surface.area_w - surface.width) * surface.position
    } else if surface.left { surface.area_x } else { surface.area_x + surface.area_w - surface.width };
    surface.y = if surface.top { surface.area_y } else { surface.area_y + (surface.area_h - surface.height) * surface.position };
    // Physical coordinates avoid applying the previous display's DPI while moving
    // a webview between monitors with different scaling.
    win.set_position(tauri::PhysicalPosition::new((surface.x * surface.scale).round() as i32, (surface.y * surface.scale).round() as i32)).map_err(|e| e.to_string())?;
    win.set_size(tauri::PhysicalSize::new((surface.width * surface.scale).round() as u32, (surface.height * surface.scale).round() as u32)).map_err(|e| e.to_string())
}

/// What a panel window is: the dock on its edge or the island at the top centre.
struct Kind<'a> { label: String, url: &'a str, title: &'a str, top: bool, left: bool, position: f64, always: bool, size: (f64, f64) }

fn ensure_surface(app: &tauri::AppHandle, state: &DesktopOverlays, monitor: &tauri::Monitor, kind: Kind) -> Result<(), String> {
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let mut surface = Surface {
        x: 0.0, y: 0.0, width: 0.0, height: 0.0, scale,
        area_x: area.position.x as f64 / scale, area_y: area.position.y as f64 / scale,
        area_w: area.size.width as f64 / scale, area_h: area.size.height as f64 / scale,
        left: kind.left, top: kind.top, position: kind.position,
        hits: vec![], ignoring: false, visible: false, always: kind.always, summoned: false, drag: None,
    };
    let win = if let Some(win) = app.get_window(&kind.label) { win } else {
        tauri::WebviewWindowBuilder::new(app, &kind.label, tauri::WebviewUrl::App(kind.url.into()))
            .title(kind.title)
            .transparent(true).decorations(false).shadow(false).resizable(false).disable_drag_drop_handler()
            .always_on_top(true).skip_taskbar(true).visible_on_all_workspaces(true)
            .focused(false).visible(false).inner_size(80.0, 80.0)
            .build().map_err(|e| e.to_string())?.as_ref().window()
    };
    // Keep an expanded chat open while preferences change. The webview then measures itself again.
    let existing = state.surfaces.lock().get(&kind.label).cloned();
    let (width, height) = existing.as_ref().map(|s| (s.width, s.height)).unwrap_or(kind.size);
    if let Some(old) = existing { surface.hits = old.hits; surface.ignoring = old.ignoring; surface.visible = old.visible; surface.summoned = old.summoned; }
    place(&win, &mut surface, width, height)?;
    state.surfaces.lock().insert(kind.label, surface);
    Ok(())
}

#[tauri::command]
pub async fn desktop_overlay_configure(app: tauri::AppHandle, window: tauri::Window, state: tauri::State<'_, DesktopOverlays>, config: Config) -> Result<(), String> {
    owner(&window)?;
    let monitors = app.available_monitors().map_err(|e| e.to_string())?;
    let primary = app.primary_monitor().map_err(|e| e.to_string())?;
    let selected = monitors.iter().find(|m| m.name().map(|s| s == &config.monitor).unwrap_or(false))
        .or(primary.as_ref()).or(monitors.first()).ok_or("No hay pantallas disponibles")?;
    let chosen: Vec<_> = if config.monitor == "all" { monitors.iter().collect() } else { vec![selected] };
    let mut wanted = Vec::new();
    for (i, monitor) in chosen.iter().enumerate() {
        if config.dock_enabled {
            let top = config.edge == "top";
            let kind = Kind {
                label: format!("desktop-dock-{i}"), url: "index.html?desktop=dock", title: "Maquina · dock",
                top, left: config.edge == "left",
                position: if config.position.is_finite() { config.position.clamp(0.0, 1.0) } else { 0.5 },
                always: !config.dock_only_when_away, size: if top { (100.0, 76.0) } else { (76.0, 100.0) },
            };
            wanted.push(kind.label.clone());
            ensure_surface(&app, &state, monitor, kind)?;
        }
        if config.island_enabled {
            // The webview sizes itself to the expanded island; clicks pass through everywhere but the island.
            let kind = Kind {
                label: format!("desktop-island-{i}"), url: "index.html?desktop=island", title: "Maquina · isla",
                top: true, left: false, position: 0.5, always: !config.island_only_when_away, size: (440.0, 260.0),
            };
            wanted.push(kind.label.clone());
            ensure_surface(&app, &state, monitor, kind)?;
        }
    }
    let obsolete: Vec<_> = state.surfaces.lock().keys().filter(|label| !wanted.contains(label)).cloned().collect();
    for label in obsolete {
        state.surfaces.lock().remove(&label);
        if let Some(win) = app.get_window(&label) { let _ = win.destroy(); }
    }
    sync_visibility(&app);
    // On Wayland the overlays stay interactive and each webview drives its own hover with its pointer
    // events (see is_wayland): no polling thread, no global-cursor reads.
    if !wanted.is_empty() && !is_wayland() { start_pointer_tracking(app, state.inner().clone()); }
    Ok(())
}

/// Wayland compositors do not expose a global cursor position: `cursor_position()` reports (0,0)
/// forever there (tao returns a placeholder instead of an error), which would make every overlay
/// permanently click-through (or permanently interactive over its whole rectangle). Omarchy runs
/// Hyprland, so this is the normal case on Linux.
pub fn is_wayland() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some()
        || std::env::var("XDG_SESSION_TYPE").map(|v| v.eq_ignore_ascii_case("wayland")).unwrap_or(false)
}

/// Tells the interface whether overlays are driven by the global cursor (X11, Windows) or stay
/// interactive with their own pointer events (Wayland).
#[tauri::command]
pub fn desktop_overlay_wayland() -> bool {
    is_wayland()
}

// A bounded cursor check replaces global mouse hooks. IPC happens only on a hit-state
// transition; activity elsewhere on the desktop does not call the UI. Far from every panel it
// runs at 10 Hz; with the pointer near one (or on it) at about 60 Hz, so the island grows, takes
// clicks and lets them through again without a tenth of a second's lag.
fn start_pointer_tracking(app: tauri::AppHandle, state: DesktopOverlays) {
    if state.polling.swap(true, Ordering::SeqCst) { return; }
    std::thread::spawn(move || {
        let mut near = false;
        let mut since_sync = Duration::ZERO;
        loop {
            let tick = if near { Duration::from_millis(16) } else { Duration::from_millis(100) };
            std::thread::sleep(tick);
            since_sync += tick;
            // the windows' own visibility does not need the fast pace
            if since_sync >= Duration::from_millis(100) { since_sync = Duration::ZERO; sync_visibility(&app); }
            let surfaces = state.surfaces.lock().clone();
            if surfaces.is_empty() {
                state.polling.store(false, Ordering::SeqCst);
                // A concurrent configure may have inserted a surface at shutdown.
                if !state.surfaces.lock().is_empty() { start_pointer_tracking(app.clone(), state.clone()); }
                break;
            }
            let Some((cursor_x, cursor_y)) = cursor(&app) else { continue };
            near = false;
            for (label, s) in surfaces {
                if !s.visible { continue; }
                let Some(win) = app.get_window(&label) else { state.surfaces.lock().remove(&label); continue };
                let x = cursor_x / s.scale - s.x;
                let y = cursor_y / s.scale - s.y;
                const MARGIN: f64 = 120.0;
                if s.hits.iter().any(|r| x >= r.x - MARGIN && y >= r.y - MARGIN && x < r.x + r.width + MARGIN && y < r.y + r.height + MARGIN) { near = true; }
                let inside = s.hits.iter().any(|r| x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height);
                let ignore = !inside;
                if ignore != s.ignoring && win.set_ignore_cursor_events(ignore).is_ok() {
                    if let Some(current) = state.surfaces.lock().get_mut(&label) { current.ignoring = ignore; }
                    // Hover must also work when the pointer stops on a click-through
                    // edge: WebView2 may not receive another mouse-move event.
                    let _ = app.emit_to(&label, "desktop-overlay-hover", inside);
                }
            }
        }
    });
}

#[tauri::command]
pub fn desktop_overlay_layout(window: tauri::Window, state: tauri::State<'_, DesktopOverlays>, width: f64, height: f64, hits: Vec<HitRect>) -> Result<(), String> {
    if !width.is_finite() || !height.is_finite() { return Err("Tamaño inválido".into()); }
    let mut surfaces = state.surfaces.lock();
    let s = surfaces.get_mut(window.label()).ok_or("Panel no registrado")?;
    // Avoid synchronous window operations when only hit rectangles changed.
    if (s.width - width).abs() > 0.5 || (s.height - height).abs() > 0.5 { place(&window, s, width, height)?; }
    s.hits = hits.into_iter().take(32).filter(|r| [r.x, r.y, r.width, r.height].iter().all(|n| n.is_finite())).collect();
    Ok(())
}

/// Moves the dock along its edge while the grip is held, following the real cursor (the webview's own
/// screen coordinates lag behind a window that moves under the pointer). "start" records the cursor,
/// "move" places the window, "end" stops; each returns the position, which main then saves.
/// `along` is the screen coordinate measured by the webview itself: on Wayland there is no global
/// cursor to read (the call would return (0,0) forever), so the frontend rebuilds it from its own
/// pointer events (window origin = position × travel, so the constant offset cancels in the
/// differences) and passes it here.
#[tauri::command]
pub fn desktop_overlay_drag(app: tauri::AppHandle, window: tauri::Window, state: tauri::State<'_, DesktopOverlays>, phase: String, travel: Option<f64>, along: Option<f64>) -> Result<f64, String> {
    let mut surfaces = state.surfaces.lock();
    let s = surfaces.get_mut(window.label()).ok_or("Panel no registrado")?;
    let along = match along {
        Some(a) if a.is_finite() => a,
        _ => {
            let (x, y) = cursor(&app).ok_or("No se pudo leer la posición del cursor")?;
            (if s.top { x } else { y }) / s.scale
        }
    };
    match phase.as_str() {
        "start" => {
            let travel = travel.filter(|t| t.is_finite() && *t >= 1.0).unwrap_or(if s.top { s.area_w } else { s.area_h });
            s.drag = Some((along, s.position, travel));
        }
        "move" => if let Some((start, from, travel)) = s.drag {
            s.position = (from + (along - start) / travel).clamp(0.0, 1.0);
            let (width, height) = (s.width, s.height);
            place(&window, s, width, height)?;
        },
        _ => s.drag = None,
    }
    Ok(s.position)
}

#[tauri::command]
pub fn desktop_overlay_publish(app: tauri::AppHandle, window: tauri::Window, state: tauri::State<'_, DesktopOverlays>, snapshot: Value) -> Result<(), String> {
    owner(&window)?;
    *state.snapshot.lock() = snapshot.clone();
    for label in state.surfaces.lock().keys() { app.emit_to(label, "desktop-overlay-snapshot", &snapshot).map_err(|e| e.to_string())?; }
    Ok(())
}

#[tauri::command]
pub fn desktop_overlay_snapshot(state: tauri::State<'_, DesktopOverlays>) -> Value { state.snapshot.lock().clone() }

#[tauri::command]
pub fn desktop_overlay_reveal(app: tauri::AppHandle) -> Result<(), String> {
    let win = app.get_window("main").ok_or("Maquina no está abierta")?;
    win.unminimize().map_err(|e| e.to_string())?;
    win.show().map_err(|e| e.to_string())?;
    sync_visibility(&app);
    win.set_focus().map_err(|e| e.to_string())
}

/// Calls the island up: every island window shows, the first one takes the keyboard, and they all open their composer.
fn summon_island(app: &tauri::AppHandle) {
    let state = app.state::<DesktopOverlays>();
    let labels: Vec<String> = {
        let mut surfaces = state.surfaces.lock();
        surfaces.iter_mut().filter(|(label, _)| label.starts_with("desktop-island-")).map(|(label, s)| { s.summoned = true; label.clone() }).collect()
    };
    sync_visibility(app);
    let mut sorted = labels;
    sorted.sort();
    for (i, label) in sorted.iter().enumerate() {
        let Some(win) = app.get_window(label) else { continue };
        if i == 0 {
            // the composer needs the keyboard and the pointer at once, before its hit area is reported
            let _ = win.set_ignore_cursor_events(false);
            if let Some(s) = state.surfaces.lock().get_mut(label) { s.ignoring = false; }
            let _ = win.set_focus();
        }
        let _ = app.emit_to(label.as_str(), "desktop-island-summon", i == 0);
    }
}

/// Registers (or with an empty accelerator removes) the shortcut that calls up the island from any app.
/// Only this shortcut is touched: voice dictation registers its own.
#[tauri::command]
pub fn desktop_island_shortcut(app: tauri::AppHandle, window: tauri::Window, state: tauri::State<'_, DesktopOverlays>, accelerator: String) -> Result<(), String> {
    owner(&window)?;
    let registry = app.global_shortcut();
    let wanted: Option<Shortcut> = if accelerator.trim().is_empty() { None } else {
        Some(accelerator.trim().parse().map_err(|e| format!("Atajo inválido '{accelerator}': {e}"))?)
    };
    let mut current = state.island_shortcut.lock();
    if *current == wanted { return Ok(()); }
    if let Some(old) = current.take() { let _ = registry.unregister(old); }
    if let Some(shortcut) = wanted {
        registry.on_shortcut(shortcut, |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed { summon_island(app); }
        }).map_err(|e| {
            if e.to_string().contains("already registered") {
                format!("El atajo '{accelerator}' ya lo usa otro programa. Elige otro para la isla en Ajustes.")
            } else {
                format!("No se pudo registrar el atajo '{accelerator}': {e}")
            }
        })?;
        *current = Some(shortcut);
    }
    Ok(())
}

/// The island closed its composer: it goes back to following the main window.
#[tauri::command]
pub fn desktop_island_dismiss(app: tauri::AppHandle, window: tauri::Window, state: tauri::State<'_, DesktopOverlays>) -> Result<(), String> {
    if let Some(s) = state.surfaces.lock().get_mut(window.label()) { s.summoned = false; }
    sync_visibility(&app);
    Ok(())
}

/// The island's "Captura": the primary screen as a base64 PNG (scaled like the bots' screenshots), to attach it to a
/// message for a bot. Only island windows ask for it; the island fades itself out first so it is not in the picture.
#[tauri::command]
pub async fn desktop_island_screenshot(window: tauri::Window) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    if !window.label().starts_with("desktop-island-") { return Err("Solo la isla dinámica hace capturas".into()); }
    let (png, _, _) = tauri::async_runtime::spawn_blocking(crate::computer::screenshot).await.map_err(|e| e.to_string())??;
    Ok(STANDARD.encode(png))
}

/// What the island's resting screens show about the machine: battery, CPU, memory, network speed and how long since the
/// last key or mouse input, and the free space on the system drive. Only island windows ask, every two seconds while such a screen is chosen; it refreshes just
/// CPU, memory and networks (not the processes, which cost hundreds of milliseconds on Windows).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandVitals {
    /// None on a desktop without a battery
    battery: Option<IslandBattery>,
    cpu: f32,
    mem_used: u64,
    mem_total: u64,
    /// bytes per second since the previous call
    net_rx: u64,
    net_tx: u64,
    /// seconds since the last keyboard or mouse input
    idle: u64,
    /// the system drive (the one Windows is on, else the largest)
    disk: Option<IslandDisk>,
    /// seconds since the machine started
    uptime: u64,
    /// only when asked (`extra`): the process using the most CPU, the Wi-Fi network, the time to reach the internet
    top: Option<IslandProcess>,
    wifi: Option<IslandWifi>,
    ping: Option<IslandPing>,
}
#[derive(Serialize, Clone)]
pub struct IslandDisk { name: String, free: u64, total: u64 }
#[derive(Serialize)]
pub struct IslandBattery { percent: u8, plugged: bool, /** seconds left on battery, when Windows knows */ left: Option<u32> }
#[derive(Serialize, Clone)]
pub struct IslandProcess { name: String, cpu: f32 }
#[derive(Serialize, Clone)]
pub struct IslandWifi { ssid: String, signal: Option<u8> }
/// `ms` None: no connection
#[derive(Serialize, Clone)]
pub struct IslandPing { ms: Option<u32> }

#[tauri::command]
pub async fn desktop_island_vitals(window: tauri::Window, extra: Option<String>) -> Result<IslandVitals, String> {
    use sysinfo::{Disks, Networks, ProcessesToUpdate, System};
    use std::{sync::OnceLock, time::Instant};
    struct Probe {
        sys: System, networks: Networks, last: Instant, disks: Disks, disks_at: Instant,
        top: (Option<Instant>, Option<IslandProcess>), wifi: (Option<Instant>, Option<IslandWifi>), ping: (Option<Instant>, Option<IslandPing>),
    }
    /// how often each extra is read again: processes are costly to list, the others take a moment
    fn due(at: Option<Instant>, every: u64) -> bool { at.is_none_or(|t| t.elapsed() >= Duration::from_secs(every)) }
    static PROBE: OnceLock<Mutex<Probe>> = OnceLock::new();
    if !window.label().starts_with("desktop-island-") { return Err("Solo la isla dinámica lo pide".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let probe = PROBE.get_or_init(|| {
            let mut sys = System::new();
            sys.refresh_cpu_usage();
            Mutex::new(Probe { sys, networks: Networks::new_with_refreshed_list(), last: Instant::now(), disks: Disks::new_with_refreshed_list(), disks_at: Instant::now(),
                top: (None, None), wifi: (None, None), ping: (None, None) })
        });
        let mut p = probe.lock();
        p.sys.refresh_cpu_usage();
        p.sys.refresh_memory();
        p.networks.refresh(true);
        let secs = p.last.elapsed().as_secs_f64().max(0.2);
        p.last = Instant::now();
        let (rx, tx) = p.networks.iter().fold((0u64, 0u64), |(r, t), (_, n)| (r + n.received(), t + n.transmitted()));
        let (battery, idle) = power_and_idle();
        // free space changes slowly: the drives are read again every half minute
        if p.disks_at.elapsed() > Duration::from_secs(30) { p.disks.refresh(true); p.disks_at = Instant::now(); }
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()).to_uppercase();
        let disk = p.disks.iter().filter(|d| d.total_space() > 0)
            .max_by_key(|d| (d.mount_point().to_string_lossy().to_uppercase().starts_with(&system), d.total_space()))
            .map(|d| {
                let mount = d.mount_point().to_string_lossy().trim_end_matches(['\\', '/']).to_string();
                IslandDisk { name: if mount.is_empty() { "/".into() } else { mount }, free: d.available_space(), total: d.total_space() }
            });
        let extra = extra.as_deref().unwrap_or("");
        if extra == "top" && due(p.top.0, 4) {
            p.sys.refresh_processes(ProcessesToUpdate::All, true);
            let cores = p.sys.cpus().len().max(1) as f32;
            let busiest = p.sys.processes().iter().filter(|(pid, _)| pid.as_u32() != 0)
                .max_by(|a, b| a.1.cpu_usage().partial_cmp(&b.1.cpu_usage()).unwrap_or(std::cmp::Ordering::Equal))
                .map(|(_, proc_)| {
                    let name = proc_.name().to_string_lossy().to_string();
                    IslandProcess { name: name.strip_suffix(".exe").unwrap_or(&name).to_string(), cpu: proc_.cpu_usage() / cores }
                });
            p.top = (Some(Instant::now()), busiest);
        }
        if extra == "wifi" && due(p.wifi.0, 20) { p.wifi = (Some(Instant::now()), wifi_network()); }
        if extra == "ping" && due(p.ping.0, 10) {
            // a TCP handshake with Cloudflare's public DNS: how long the internet takes to answer
            let start = Instant::now();
            let ok = std::net::TcpStream::connect_timeout(&std::net::SocketAddr::from(([1, 1, 1, 1], 443)), Duration::from_millis(1500)).is_ok();
            p.ping = (Some(Instant::now()), Some(IslandPing { ms: ok.then(|| start.elapsed().as_millis() as u32) }));
        }
        IslandVitals {
            battery, cpu: p.sys.global_cpu_usage(), mem_used: p.sys.used_memory(), mem_total: p.sys.total_memory(),
            net_rx: (rx as f64 / secs) as u64, net_tx: (tx as f64 / secs) as u64, idle, disk, uptime: System::uptime(),
            top: if extra == "top" { p.top.1.clone() } else { None },
            wifi: if extra == "wifi" { p.wifi.1.clone() } else { None },
            ping: if extra == "ping" { p.ping.1.clone() } else { None },
        }
    }).await.map_err(|e| e.to_string())
}

#[cfg(windows)]
fn power_and_idle() -> (Option<IslandBattery>, u64) {
    #[repr(C)]
    #[derive(Default)]
    struct SystemPowerStatus { ac_line: u8, flags: u8, percent: u8, system_status: u8, life_time: u32, full_life_time: u32 }
    #[repr(C)]
    struct LastInputInfo { size: u32, time: u32 }
    #[link(name = "kernel32")]
    extern "system" { fn GetSystemPowerStatus(status: *mut SystemPowerStatus) -> i32; fn GetTickCount() -> u32; }
    #[link(name = "user32")]
    extern "system" { fn GetLastInputInfo(info: *mut LastInputInfo) -> i32; }
    let mut power = SystemPowerStatus::default();
    // flag 128: no system battery; percent 255: unknown
    let battery = (unsafe { GetSystemPowerStatus(&mut power) } != 0 && power.flags & 128 == 0 && power.flags != 255 && power.percent <= 100)
        .then(|| IslandBattery { percent: power.percent, plugged: power.ac_line == 1, left: (power.ac_line != 1 && power.life_time != u32::MAX).then_some(power.life_time) });
    let mut input = LastInputInfo { size: std::mem::size_of::<LastInputInfo>() as u32, time: 0 };
    let idle = if unsafe { GetLastInputInfo(&mut input) } != 0 { unsafe { GetTickCount() }.wrapping_sub(input.time) as u64 / 1000 } else { 0 };
    (battery, idle)
}
#[cfg(not(windows))]
fn power_and_idle() -> (Option<IslandBattery>, u64) { (None, 0) }

/// The Wi-Fi network the machine is on and its signal, from `netsh wlan show interfaces` (its labels are translated,
/// but «SSID» is not, and the signal is the line that ends in %). None on a wired connection.
#[cfg(windows)]
fn wifi_network() -> Option<IslandWifi> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("netsh").args(["wlan", "show", "interfaces"]).creation_flags(0x08000000).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let value = |line: &str| line.split_once(':').map(|(_, v)| v.trim().to_string());
    let ssid = text.lines().find(|l| l.trim_start().starts_with("SSID")).and_then(value).filter(|s| !s.is_empty())?;
    let signal = text.lines().filter_map(value).find(|v| v.ends_with('%')).and_then(|v| v.trim_end_matches('%').trim().parse().ok());
    Some(IslandWifi { ssid, signal })
}
#[cfg(not(windows))]
fn wifi_network() -> Option<IslandWifi> { None }

#[cfg(test)]
mod tests {
    use super::dock_should_be_visible;

    #[test]
    fn dock_only_appears_while_main_is_minimized_or_hidden_in_tray() {
        assert!(!dock_should_be_visible(false, true, false), "visible main window, even without focus");
        assert!(dock_should_be_visible(false, true, true), "minimized from the taskbar or titlebar");
        assert!(dock_should_be_visible(false, false, false), "closed into the tray with X or Alt+F4");
        assert!(dock_should_be_visible(false, false, true), "hidden while minimized");
        assert!(!dock_should_be_visible(false, true, false), "restored from the tray or dock");
    }

    #[test]
    fn dock_stays_with_main_open_when_not_only_when_away() {
        assert!(dock_should_be_visible(true, true, false), "main window open and on screen");
        assert!(dock_should_be_visible(true, true, true), "minimized");
        assert!(dock_should_be_visible(true, false, false), "closed into the tray");
    }
}
