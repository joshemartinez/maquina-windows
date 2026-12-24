//! The main window lives in the notification area until the user explicitly quits.
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    Manager,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

/// Whether the tray icon was really created. On Linux the tray backend (libayatana-appindicator) is
/// dlopen'd at first use and panics when the library is missing — a plain Arch/Omarchy install does
/// not have it — and Hyprland sessions may have no tray host at all. Without a tray there is nowhere
/// to hide the window to, so the app must keep closing the normal way.
static TRAY: AtomicBool = AtomicBool::new(false);

pub fn tray_active() -> bool {
    TRAY.load(Ordering::SeqCst)
}

pub fn setup_tray(app: &tauri::App) {
    if let Err(error) = try_setup_tray(app) {
        eprintln!("[tray] no se pudo crear la bandeja: {error}. La ventana se cerrará normalmente al pedirse.");
    }
}

fn try_setup_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let open = MenuItem::with_id(app, "maquina-open", "Abrir Maquina", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "maquina-quit", "Salir de Maquina", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &separator, &quit])?;
    let icon = app.default_window_icon().ok_or("Maquina necesita un icono para la bandeja")?;
    let builder = TrayIconBuilder::with_id("maquina")
        .icon(icon.clone())
        .tooltip("Maquina")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "maquina-open" => reveal(app),
            "maquina-quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(event, TrayIconEvent::Click {
                button: MouseButton::Left, button_state: MouseButtonState::Up, ..
            }) {
                reveal(tray.app_handle());
            }
        });
    // On Linux building the tray dlopens libayatana-appindicator and panics when it is not installed;
    // that panic must not take the whole app down with it.
    let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| builder.build(app)))
        .map_err(|panic| {
            let reason = panic
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "panic desconocido".into());
            format!("bandeja no disponible ({reason})")
        });
    match built {
        Ok(Ok(_)) => {
            TRAY.store(true, Ordering::SeqCst);
            Ok(())
        }
        Ok(Err(error)) => Err(error.into()),
        Err(message) => Err(message.into()),
    }
}

/// Leaves the screen at once, then goes through RunEvent::Exit, which shuts down voice, the team and the agents. (Hiding
/// also makes the page write down what it had pending, see persistThrottle.ts.)
fn quit_app(app: &tauri::AppHandle) {
    for window in app.windows().into_values() {
        let _ = window.hide();
    }
    app.exit(0);
}

fn reveal(app: &tauri::AppHandle) {
    if let Err(error) = crate::desktop_overlays::desktop_overlay_reveal(app.clone()) {
        eprintln!("[tray] no se pudo abrir Maquina: {error}");
    }
}
