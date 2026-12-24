//! Linux/Omarchy: positioned child webviews (the embedded browser).
//!
//! On Linux Tauri packs every webview of a window into its default `GtkBox`, so `add_child` ignores the position and
//! the browser ends up stacked under the app instead of inside its card. Here a pass-through `GtkFixed` layer is
//! put over the main webview (`GtkOverlay`), and child webviews are reparented into it and placed with `move_` +
//! `set_size_request`. Everything runs on the GTK main thread (`with_webview` dispatches there).

use gtk::prelude::*;
use std::cell::RefCell;
use tauri::{AppHandle, Manager, Webview};

thread_local! {
    static FIXED: RefCell<Option<gtk::Fixed>> = const { RefCell::new(None) };
}

/// Wraps the main webview in a `GtkOverlay` and adds a `GtkFixed` layer on top for the child webviews. The main
/// webview stays the overlay's main child, so GTK keeps sizing it to the whole window exactly as before; the layer is
/// pass-through, so clicks reach the app except where a child webview sits. Called once from `setup`.
pub fn install(app: &AppHandle) {
    // escape hatch while this is being tested on Wayland
    if std::env::var_os("MAQUINA_NO_WEBVIEW_LAYER").is_some() {
        return;
    }
    let Some(main) = app.get_webview("main") else { return };
    let _ = main.with_webview(move |platform| {
        let main_widget: gtk::Widget = platform.inner().upcast();
        // the main webview's parent is the window's default GtkBox
        let Some(vbox) = main_widget.parent().and_then(|p| p.downcast::<gtk::Box>().ok()) else { return };
        let overlay = gtk::Overlay::new();
        vbox.remove(&main_widget);
        overlay.add(&main_widget);
        let fixed = gtk::Fixed::new();
        overlay.add_overlay(&fixed);
        overlay.set_overlay_pass_through(&fixed, true);
        vbox.pack_start(&overlay, true, true, 0);
        overlay.show_all();
        main_widget.grab_focus();
        FIXED.with(|f| *f.borrow_mut() = Some(fixed));
    });
}

/// Moves a child webview into the window's `GtkFixed` (first call) and places it at (x, y) with the given size,
/// all in logical pixels.
pub fn place(webview: &Webview, x: f64, y: f64, width: f64, height: f64) {
    let (x, y, w, h) = (x.round() as i32, y.round() as i32, width.round().max(1.0) as i32, height.round().max(1.0) as i32);
    let _ = webview.with_webview(move |platform| {
        let widget: gtk::Widget = platform.inner().upcast();
        FIXED.with(|f| {
            let Some(fixed) = f.borrow().clone() else { return };
            let in_fixed = widget.parent().map(|p| p == *fixed.upcast_ref::<gtk::Widget>()).unwrap_or(false);
            widget.set_size_request(w, h);
            if in_fixed {
                fixed.move_(&widget, x, y);
            } else {
                if let Some(parent) = widget.parent() {
                    if let Ok(container) = parent.downcast::<gtk::Container>() {
                        container.remove(&widget);
                    }
                }
                fixed.put(&widget, x, y);
                widget.show();
            }
        });
    });
}
