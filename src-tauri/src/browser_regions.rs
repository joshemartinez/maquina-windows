//! Keep embedded pages live while HTML surfaces overlap them. A region on Wry's
//! child container clips both its pixels and mouse input; the controller remains
//! visible and its viewport, scroll position and media playback are unchanged.

#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct BrowserPoint {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct BrowserExclusion {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub points: Vec<BrowserPoint>,
}

/// A click back into a live native page cannot bubble through the main webview's
/// DOM. Report native focus so HTML popovers can perform their outside-click close.
pub fn watch_focus(webview: &tauri::Webview) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri::{Emitter, Manager};
        let app = webview.app_handle().clone();
        let label = webview.label().to_string();
        webview.with_webview(move |platform| unsafe {
            let handler = webview2_com::FocusChangedEventHandler::create(Box::new(move |_, _| {
                let _ = app.emit("browser-focused", &label);
                Ok(())
            }));
            let mut token = 0;
            if let Err(error) = platform.controller().add_GotFocus(&handler, &mut token) {
                eprintln!("No se pudo observar el foco del navegador: {error}");
            }
        }).map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = webview;
    Ok(())
}

#[cfg(windows)]
pub(crate) mod windows_regions {
    use super::BrowserExclusion;
    use windows::Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::Gdi::{CombineRgn, CreatePolygonRgn, CreateRectRgn, DeleteObject, SetWindowRgn, HRGN, RGN_DIFF, WINDING},
        UI::WindowsAndMessaging::GetClientRect,
    };

    struct Region(HRGN);
    impl Drop for Region {
        fn drop(&mut self) {
            unsafe { let _ = DeleteObject(self.0.into()); }
        }
    }

    fn rect_region(left: i32, top: i32, right: i32, bottom: i32) -> Result<Region, String> {
        let handle = unsafe { CreateRectRgn(left, top, right, bottom) };
        if handle.is_invalid() { return Err("No se pudo crear la región del navegador".into()); }
        Ok(Region(handle))
    }

    /// Call only on the UI thread, on the browser's own child container HWND.
    pub fn apply(hwnd: HWND, scale: f64, exclusions: &[BrowserExclusion]) -> Result<(), String> {
        unsafe {
            if exclusions.is_empty() {
                if SetWindowRgn(hwnd, None, true) == 0 { return Err("No se pudo restaurar la región del navegador".into()); }
                return Ok(());
            }
            let mut bounds = RECT::default();
            GetClientRect(hwnd, &mut bounds).map_err(|e| e.to_string())?;
            let region = rect_region(0, 0, bounds.right, bounds.bottom)?;
            for rect in exclusions {
                if ![rect.x, rect.y, rect.width, rect.height].iter().all(|v| v.is_finite()) || rect.width <= 0.0 || rect.height <= 0.0 { continue; }
                let left = (rect.x * scale).floor().clamp(0.0, bounds.right as f64) as i32;
                let top = (rect.y * scale).floor().clamp(0.0, bounds.bottom as f64) as i32;
                let right = ((rect.x + rect.width) * scale).ceil().clamp(0.0, bounds.right as f64) as i32;
                let bottom = ((rect.y + rect.height) * scale).ceil().clamp(0.0, bounds.bottom as f64) as i32;
                if right <= left || bottom <= top { continue; }
                let hole = if rect.points.is_empty() {
                    // Existing callers without a contour retain rectangular clipping.
                    rect_region(left, top, right, bottom)?
                } else {
                    if rect.points.len() < 3 || rect.points.len() > 512 || !rect.points.iter().all(|point| point.x.is_finite() && point.y.is_finite()) {
                        return Err("El contorno del navegador no es válido".into());
                    }
                    // Keep offscreen vertices intact: clamping each vertex to the
                    // browser edge would distort rounded corners that cross it.
                    // GDI regions use signed 27-bit coordinates.
                    let points: Vec<POINT> = rect.points.iter().map(|point| POINT {
                        x: (point.x * scale).round().clamp(-67_000_000.0, 67_000_000.0) as i32,
                        y: (point.y * scale).round().clamp(-67_000_000.0, 67_000_000.0) as i32,
                    }).collect();
                    let handle = CreatePolygonRgn(&points, WINDING);
                    if handle.is_invalid() { return Err("No se pudo crear el contorno del navegador".into()); }
                    Region(handle)
                };
                if CombineRgn(Some(region.0), Some(region.0), Some(hole.0), RGN_DIFF).0 == 0 {
                    return Err("No se pudo recortar la región del navegador".into());
                }
            }
            if SetWindowRgn(hwnd, Some(region.0), true) == 0 {
                return Err("No se pudo aplicar la región del navegador".into());
            }
            // SetWindowRgn takes ownership only on success.
            std::mem::forget(region);
            Ok(())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows::{core::w, Win32::{
            Graphics::Gdi::{GetWindowRgn, PtInRegion},
            UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_POPUP},
        }};

        #[test]
        fn shaped_overlays_preserve_pixels_outside_their_contour_at_high_dpi() {
            unsafe {
                let hwnd = CreateWindowExW(WINDOW_EX_STYLE::default(), w!("STATIC"), w!("Maquina contour test"), WS_POPUP,
                    0, 0, 800, 600, None, None, None, None).unwrap();
                let overlay: BrowserExclusion = serde_json::from_value(serde_json::json!({
                    "x": 100.0, "y": 100.0, "width": 100.0, "height": 100.0,
                    "points": [{"x":100.0,"y":150.0},{"x":150.0,"y":100.0},{"x":200.0,"y":150.0},{"x":150.0,"y":200.0}]
                })).unwrap();
                apply(hwnd, 1.5, &[overlay]).unwrap();
                let region = rect_region(0, 0, 0, 0).unwrap();
                assert!(GetWindowRgn(hwnd, region.0).0 > 0);
                assert!(PtInRegion(region.0, 160, 160).as_bool(), "Bounding-box corners outside a diamond must remain visible");
                assert!(!PtInRegion(region.0, 225, 225).as_bool(), "The diamond's body must exclude native drawing and clicks");
                DestroyWindow(hwnd).unwrap();
            }
        }

        #[test]
        fn overlays_clip_only_their_pixels_and_restore_without_resizing() {
            unsafe {
                let hwnd = CreateWindowExW(WINDOW_EX_STYLE::default(), w!("STATIC"), w!("Maquina browser region test"), WS_POPUP,
                    0, 0, 800, 600, None, None, None, None).unwrap();
                let mut before = RECT::default();
                GetClientRect(hwnd, &mut before).unwrap();
                let overlay = BrowserExclusion { x: 100.0, y: 100.0, width: 100.0, height: 60.0, points: vec![] };
                apply(hwnd, 1.5, &[overlay]).unwrap();
                let region = rect_region(0, 0, 0, 0).unwrap();
                assert!(GetWindowRgn(hwnd, region.0).0 > 0);
                assert!(!PtInRegion(region.0, 160, 160).as_bool());
                assert!(PtInRegion(region.0, 140, 160).as_bool());
                assert!(PtInRegion(region.0, 310, 160).as_bool());
                assert!(PtInRegion(region.0, 160, 250).as_bool());
                let mut after = RECT::default();
                GetClientRect(hwnd, &mut after).unwrap();
                assert_eq!(before, after, "Overlays must not change the page viewport");
                apply(hwnd, 1.5, &[]).unwrap();
                assert_eq!(GetWindowRgn(hwnd, region.0).0, 0, "Closing overlays clears the custom region");
                DestroyWindow(hwnd).unwrap();
            }
        }
    }
}

pub fn sync(webview: &tauri::Webview, exclusions: Vec<BrowserExclusion>) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::{sync::mpsc, time::Duration};
        use windows::Win32::{Foundation::HWND, UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::GetClassNameW}};
        let (tx, rx) = mpsc::channel();
        webview.with_webview(move |platform| {
            let result = (|| unsafe {
                let mut hwnd = HWND::default();
                platform.controller().ParentWindow(&mut hwnd).map_err(|e| e.to_string())?;
                // This is Wry's per-webview container, never the main application
                // window. Guard that contract before changing a native region.
                let mut name = [0u16; 64];
                let len = GetClassNameW(hwnd, &mut name) as usize;
                if String::from_utf16_lossy(&name[..len]) != "WRY_WEBVIEW" {
                    return Err("No se encontró el contenedor nativo del navegador".into());
                }
                let scale = GetDpiForWindow(hwnd).max(96) as f64 / 96.0;
                windows_regions::apply(hwnd, scale, &exclusions)
            })();
            let _ = tx.send(result);
        }).map_err(|e| e.to_string())?;
        // Like Tauri's set_bounds, this command runs off the UI thread and waits
        // for that thread. No navigation-state lock is held by the caller.
        rx.recv_timeout(Duration::from_secs(2)).map_err(|_| "El navegador no respondió al actualizar sus capas".to_string())?
    }
    #[cfg(not(windows))]
    { let _ = (webview, exclusions); Ok(()) }
}
