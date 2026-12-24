#[cfg(windows)]
use crate::net_ops::browser_regions::windows_regions;
use crate::net_ops::browser_regions::BrowserExclusion;
use serde::Deserialize;

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct MirrorPlacement {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
    pub floating: bool,
    pub resizing: bool,
    pub exclusions: Vec<BrowserExclusion>,
}

/// Maquina's window as the mirrors need it. The window answers from the main thread, so it is asked before taking the
/// lock of the mirrors: on closing, the main thread waits for that lock, and each would be waiting for the other.
#[cfg(windows)]
pub struct Host {
    window: tauri::Window,
    hwnd: isize,
    pub scale: f64,
}

#[cfg(windows)]
impl Host {
    pub fn of(window: &tauri::Window) -> Result<Self, String> {
        Ok(Self {
            window: window.clone(),
            hwnd: window.hwnd().map_err(|err| err.to_string())?.0 as isize,
            scale: window.scale_factor().unwrap_or(1.0),
        })
    }
}

/// How long closing Maquina waits for a mirror that is being placed at that moment.
pub const CLOSING_WAIT: std::time::Duration = std::time::Duration::from_millis(1500);

#[cfg(windows)]
pub fn present(
    host: &Host,
    raw: isize,
    original_style: &mut usize,
    placement: &MirrorPlacement,
) -> Result<(), String> {
    use windows::Win32::{
        Foundation::{HWND, POINT},
        Graphics::Gdi::ClientToScreen,
        UI::WindowsAndMessaging::*,
    };
    let parent = HWND(host.hwnd as *mut _);
    let video = HWND(raw as *mut _);
    let scale = host.scale;
    unsafe {
        if !IsWindow(Some(video)).as_bool() {
            return Ok(());
        }
        let style = GetWindowLongPtrW(video, GWL_STYLE) as usize;
        if *original_style == 0 {
            *original_style = style;
        }
        let is_child = style & WS_CHILD.0 as usize != 0;
        let embedded = GetParent(video).ok() == Some(parent) && is_child;
        if placement.floating {
            if is_child {
                let _ = SetParent(video, None);
                let frame = *original_style & !WS_CHILD.0 as usize
                    | (WS_CAPTION.0 | WS_THICKFRAME.0 | WS_SYSMENU.0 | WS_POPUP.0) as usize;
                SetWindowLongPtrW(video, GWL_STYLE, frame as isize);
                let mut point = POINT { x: 36, y: 80 };
                let _ = ClientToScreen(parent, &mut point);
                let _ = windows_regions::apply(video, scale, &[]);
                SetWindowPos(
                    video,
                    Some(HWND_TOPMOST),
                    point.x,
                    point.y,
                    440,
                    680,
                    SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                )
                .map_err(|err| err.to_string())?;
            } else if !IsWindowVisible(video).as_bool() {
                let _ = ShowWindow(video, SW_SHOWNOACTIVATE);
            } else {
                let _ = SetWindowPos(
                    video,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
            return Ok(());
        }
        if !placement.visible || placement.width < 40.0 || placement.height < 40.0 {
            let _ = ShowWindow(video, SW_HIDE);
            return Ok(());
        }
        if !embedded {
            let strip = (WS_POPUP.0
                | WS_CAPTION.0
                | WS_THICKFRAME.0
                | WS_MINIMIZEBOX.0
                | WS_MAXIMIZEBOX.0
                | WS_SYSMENU.0) as usize;
            let add = (WS_CHILD.0 | WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0) as usize;
            let _ = SetWindowPos(
                video,
                Some(HWND_NOTOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
            SetWindowLongPtrW(video, GWL_STYLE, ((style & !strip) | add) as isize);
            let parent_change = SetParent(video, Some(parent));
            if GetParent(video).ok() != Some(parent) {
                SetWindowLongPtrW(video, GWL_STYLE, style as isize);
                return Err(parent_change
                    .err()
                    .map(|error| error.to_string())
                    .unwrap_or_else(|| "No se pudo insertar el video en el widget.".into()));
            }
        }
        let scaled = |value: f64| (value * scale).round() as i32;
        let flags = SWP_NOACTIVATE
            | if embedded {
                SET_WINDOW_POS_FLAGS(0)
            } else {
                SWP_FRAMECHANGED
            };
        SetWindowPos(
            video,
            Some(HWND_TOP),
            scaled(placement.x),
            scaled(placement.y),
            scaled(placement.width),
            scaled(placement.height),
            flags,
        )
        .map_err(|err| err.to_string())?;
        if let Err(error) = windows_regions::apply(video, scale, &placement.exclusions) {
            let _ = ShowWindow(video, SW_HIDE);
            return Err(error);
        }
        if !IsWindowVisible(video).as_bool() {
            let _ = ShowWindow(video, SW_SHOWNOACTIVATE);
        }
    }
    Ok(())
}

/// What `present_owned` last did to an app window, so the widget's frequent updates only touch the window when
/// something changed (moving it and setting its shape makes it repaint).
#[derive(Default)]
pub struct OwnedState {
    styled: bool,
    floating: bool,
    clip: Option<(i32, i32, f64, Vec<BrowserExclusion>)>,
    offset: Option<(i32, i32)>,
    resize_style: Option<isize>,
}

/// Shows an app's window (an Android app drawn by scrcpy, a process of its own) over a widget.
///
/// A child window would be clipped and moved by Maquina's window for free, but Windows never makes a child the
/// active window, and SDL (inside scrcpy) only reads typed text when its window is the active one: numbers, symbols
/// and accents were lost. So the app gets a window of its own that Maquina *owns*: it stays above Maquina, hides
/// with it and becomes active when clicked, like any app. Maquina cuts it to the widget's visible part and moves it
/// along when Maquina's window moves (see `owned`).
#[cfg(windows)]
pub fn present_owned(
    host: &Host,
    raw: isize,
    state: &mut OwnedState,
    placement: &MirrorPlacement,
) -> Result<(), String> {
    use windows::Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::Gdi::ClientToScreen,
        UI::WindowsAndMessaging::*,
    };
    let parent = HWND(host.hwnd as *mut _);
    let video = HWND(raw as *mut _);
    let scale = host.scale;
    unsafe {
        if !IsWindow(Some(video)).as_bool() {
            return Ok(());
        }
        if !placement.resizing || placement.floating {
            if let Some(style) = state.resize_style.take() {
                SetWindowLongPtrW(video, GWL_EXSTYLE, style);
            }
        }
        if placement.floating {
            // a window of its own, with scrcpy's frame (it is started without --window-borderless for this)
            if !state.floating {
                owned::forget(raw);
                let _ = ShowWindow(video, SW_HIDE);
                SetWindowLongPtrW(video, GWLP_HWNDPARENT, 0);
                let ex = GetWindowLongPtrW(video, GWL_EXSTYLE) as usize;
                SetWindowLongPtrW(video, GWL_EXSTYLE, (ex & !(WS_EX_TOOLWINDOW.0 as usize)) as isize);
                let _ = windows_regions::apply(video, scale, &[]);
                // scrcpy opened it over the widget (--window-x/-y): it stays there, above other windows
                let _ = SetWindowPos(
                    video,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                );
                state.floating = true;
                state.styled = false;
                state.clip = None;
                state.offset = None;
            } else if !IsWindowVisible(video).as_bool() {
                let _ = ShowWindow(video, SW_SHOWNOACTIVATE);
            }
            return Ok(());
        }
        state.floating = false;
        let parent_shown = IsWindowVisible(parent).as_bool() && !IsIconic(parent).as_bool();
        if !placement.visible || placement.width < 40.0 || placement.height < 40.0 || !parent_shown {
            if IsWindowVisible(video).as_bool() {
                let _ = ShowWindow(video, SW_HIDE);
            }
            return Ok(());
        }
        if !state.styled {
            // hidden while it changes, so the taskbar drops its button
            let _ = ShowWindow(video, SW_HIDE);
            let style = GetWindowLongPtrW(video, GWL_STYLE) as usize;
            let strip = (WS_CHILD.0
                | WS_CAPTION.0
                | WS_THICKFRAME.0
                | WS_MINIMIZEBOX.0
                | WS_MAXIMIZEBOX.0
                | WS_SYSMENU.0) as usize;
            let add = (WS_POPUP.0 | WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0) as usize;
            SetWindowLongPtrW(video, GWL_STYLE, ((style & !strip) | add) as isize);
            let ex = GetWindowLongPtrW(video, GWL_EXSTYLE) as usize;
            let ex = (ex & !((WS_EX_APPWINDOW.0 | WS_EX_TOPMOST.0) as usize)) | WS_EX_TOOLWINDOW.0 as usize;
            SetWindowLongPtrW(video, GWL_EXSTYLE, ex as isize);
            SetWindowLongPtrW(video, GWLP_HWNDPARENT, parent.0 as isize);
            let _ = SetWindowPos(
                video,
                Some(HWND_NOTOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            state.styled = true;
            state.clip = None;
        }
        // Let the WebView keep receiving the drag even when the pointer crosses the video.
        if placement.resizing && state.resize_style.is_none() {
            let ex = GetWindowLongPtrW(video, GWL_EXSTYLE);
            let passthrough = (WS_EX_LAYERED | WS_EX_TRANSPARENT).0 as isize;
            SetWindowLongPtrW(video, GWL_EXSTYLE, ex | passthrough);
            if SetLayeredWindowAttributes(video, Default::default(), 255, LWA_ALPHA).is_err() {
                SetWindowLongPtrW(video, GWL_EXSTYLE, ex);
                let _ = ShowWindow(video, SW_HIDE);
                return Ok(());
            }
            state.resize_style = Some(ex);
        }
        let scaled = |value: f64| (value * scale).round() as i32;
        let (x, y, width, height) = (
            scaled(placement.x),
            scaled(placement.y),
            scaled(placement.width),
            scaled(placement.height),
        );
        // a child window was clipped by Maquina's window; this one is cut to it by hand
        let mut client = RECT::default();
        let _ = GetClientRect(parent, &mut client);
        let mut exclusions = placement.exclusions.clone();
        let logical = |value: i32| value as f64 / scale;
        let mut cut = |left: i32, top: i32, right: i32, bottom: i32| {
            if right > left && bottom > top {
                exclusions.push(BrowserExclusion {
                    x: logical(left),
                    y: logical(top),
                    width: logical(right - left),
                    height: logical(bottom - top),
                    points: Vec::new(),
                });
            }
        };
        cut(0, 0, -x, height);
        cut(0, 0, width, -y);
        cut(client.right - x, 0, width, height);
        cut(0, client.bottom - y, width, height);
        let mut origin = POINT::default();
        let _ = ClientToScreen(parent, &mut origin);
        // scrcpy resizes its own window when the phone turns: put it back
        let mut actual = RECT::default();
        let _ = GetWindowRect(video, &mut actual);
        let moved = actual.left != origin.x + x
            || actual.top != origin.y + y
            || actual.right - actual.left != width
            || actual.bottom - actual.top != height;
        if moved {
            SetWindowPos(
                video,
                None,
                origin.x + x,
                origin.y + y,
                width,
                height,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
            )
            .map_err(|err| err.to_string())?;
        }
        let clip = (width, height, scale, exclusions);
        if state.clip.as_ref() != Some(&clip) {
            if let Err(error) = windows_regions::apply(video, scale, &clip.3) {
                let _ = ShowWindow(video, SW_HIDE);
                state.clip = None;
                return Err(error);
            }
            state.clip = Some(clip);
        }
        if state.offset != Some((x, y)) {
            owned::track(host, raw, x, y);
            state.offset = Some((x, y));
        }
        if !IsWindowVisible(video).as_bool() {
            let _ = ShowWindow(video, SW_SHOWNOACTIVATE);
        }
    }
    Ok(())
}

/// Moves the app windows along with Maquina's window and hides them when Maquina hides (to the tray): the
/// widget's own updates come a moment later, which would leave them behind for a few frames.
#[cfg(windows)]
pub mod owned {
    use parking_lot::Mutex;
    use std::collections::{HashMap, HashSet};
    use windows::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
        Graphics::Gdi::ClientToScreen,
        UI::{
            Shell::{DefSubclassProc, SetWindowSubclass},
            WindowsAndMessaging::{
                GetWindow, IsWindow, IsWindowVisible, SetWindowPos, ShowWindowAsync, GW_OWNER, SWP_ASYNCWINDOWPOS,
                SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, WINDOWPOS, WM_SHOWWINDOW, WM_WINDOWPOSCHANGED,
            },
        },
    };

    const SUBCLASS_ID: usize = 0x4D41_514F; // "MAQO"
    /// app window → its place in Maquina's window (physical px of the client area)
    static WINDOWS: Mutex<Option<HashMap<isize, (i32, i32)>>> = Mutex::new(None);
    static HOOKED: Mutex<Option<HashSet<isize>>> = Mutex::new(None);

    pub fn track(host: &super::Host, child: isize, x: i32, y: i32) {
        WINDOWS.lock().get_or_insert_with(HashMap::new).insert(child, (x, y));
        let parent = host.hwnd;
        if !HOOKED.lock().get_or_insert_with(HashSet::new).insert(parent) {
            return;
        }
        // a subclass has to be installed from the window's own thread
        let _ = host.window.run_on_main_thread(move || unsafe {
            let _ = SetWindowSubclass(HWND(parent as *mut _), Some(on_message), SUBCLASS_ID, 0);
        });
    }

    pub fn forget(child: isize) {
        if let Some(windows) = WINDOWS.lock().as_mut() {
            windows.remove(&child);
        }
    }

    unsafe extern "system" fn on_message(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        let moved = message == WM_WINDOWPOSCHANGED
            && lparam.0 != 0
            && (*(lparam.0 as *const WINDOWPOS)).flags.0 & SWP_NOMOVE_BIT == 0;
        let hidden = message == WM_SHOWWINDOW && wparam.0 == 0;
        if moved || hidden {
            let windows: Vec<(isize, (i32, i32))> = WINDOWS
                .lock()
                .as_ref()
                .map(|map| map.iter().map(|(k, v)| (*k, *v)).collect())
                .unwrap_or_default();
            for (raw, (x, y)) in windows {
                let child = HWND(raw as *mut _);
                if !IsWindow(Some(child)).as_bool() || GetWindow(child, GW_OWNER).ok() != Some(hwnd) {
                    continue;
                }
                if hidden {
                    let _ = ShowWindowAsync(child, SW_HIDE);
                } else if IsWindowVisible(child).as_bool() {
                    let mut point = POINT { x, y };
                    let _ = ClientToScreen(hwnd, &mut point);
                    // never wait on the app's process from Maquina's window thread
                    let _ = SetWindowPos(
                        child,
                        None,
                        point.x,
                        point.y,
                        0,
                        0,
                        SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                    );
                }
            }
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }

    const SWP_NOMOVE_BIT: u32 = 0x0002;
}

#[cfg(windows)]
pub fn set_title(raw: isize, title: &str) {
    use windows::{core::HSTRING, Win32::{Foundation::HWND, UI::WindowsAndMessaging::SetWindowTextW}};
    unsafe {
        let _ = SetWindowTextW(HWND(raw as *mut _), &HSTRING::from(title));
    }
}

#[cfg(windows)]
pub fn find_process_window(pid: u32, title: &str) -> Option<isize> {
    use windows::core::BOOL;
    use windows::Win32::{
        Foundation::{HWND, LPARAM},
        UI::WindowsAndMessaging::*,
    };
    struct Search<'a> {
        pid: u32,
        title: &'a str,
        found: Option<isize>,
    }
    unsafe extern "system" fn scan(hwnd: HWND, parameter: LPARAM) -> BOOL {
        let search = &mut *(parameter.0 as *mut Search<'_>);
        let mut owner = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut owner));
        if owner != search.pid {
            return BOOL(1);
        }
        let mut buf = [0u16; 128];
        let size = GetWindowTextW(hwnd, &mut buf) as usize;
        if size > 0 && String::from_utf16_lossy(&buf[..size]) == search.title {
            search.found = Some(hwnd.0 as isize);
            return BOOL(0);
        }
        BOOL(1)
    }
    let mut search = Search {
        pid,
        title,
        found: None,
    };
    unsafe {
        let _ = EnumWindows(Some(scan), LPARAM(&mut search as *mut _ as isize));
    }
    search.found
}

#[cfg(windows)]
pub fn valid_window(raw: isize, pid: u32) -> bool {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{GetWindowThreadProcessId, IsWindow},
    };
    let hwnd = HWND(raw as *mut _);
    let mut owner = 0;
    unsafe {
        IsWindow(Some(hwnd)).as_bool()
            && GetWindowThreadProcessId(hwnd, Some(&mut owner)) != 0
            && owner == pid
    }
}

/// Where the phone's picture sits inside the region an embedded mirror covers (`[left, top, right, bottom]` in the
/// same logical units as the region), so the widget can take the phone's shape instead of showing black bars.
#[tauri::command]
pub async fn mirror_measure(
    window: tauri::Window,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<Option<[f64; 4]>, String> {
    if !(width >= 40.0 && height >= 40.0 && width <= 8192.0 && height <= 8192.0) {
        return Ok(None);
    }
    #[cfg(windows)]
    {
        let raw = window.hwnd().map_err(|err| err.to_string())?.0 as isize;
        let scale = window.scale_factor().unwrap_or(1.0);
        let px = |value: f64| (value * scale).round() as i32;
        let region = windows::Win32::Foundation::RECT {
            left: px(x),
            top: px(y),
            right: px(x + width),
            bottom: px(y + height),
        };
        let found = tauri::async_runtime::spawn_blocking(move || {
            crate::studio::native::window_content_box(raw, region)
        })
        .await
        .map_err(|err| err.to_string())??;
        Ok(found.map(|b| b.map(|v| v as f64 / scale)))
    }
    #[cfg(not(windows))]
    {
        let _ = (window, x, y);
        Ok(None)
    }
}
