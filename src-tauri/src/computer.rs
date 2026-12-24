//! Computer Use: the primary screen as a PNG, and the mouse and keyboard through `SendInput`. The bots reach it through
//! `team::computer_tools`, only when the user turned it on for that bot and allowed it.
//!
//! Screenshots are scaled down to at most `MAX_WIDTH` pixels wide; the coordinates the bots give are in that image and
//! are scaled back to the screen here.

pub const MAX_WIDTH: u32 = 1280;

/// How much the screenshot is scaled down from the screen
pub fn scale_for(width: u32) -> f64 {
    if width > MAX_WIDTH {
        MAX_WIDTH as f64 / width as f64
    } else {
        1.0
    }
}

/// A key combination like "ctrl+shift+t", "enter" or "alt+f4" as virtual key codes, modifiers first.
pub fn parse_keys(combo: &str) -> Result<Vec<u16>, String> {
    let mut out = vec![];
    for part in combo.split('+').map(|p| p.trim().to_lowercase()).filter(|p| !p.is_empty()) {
        let vk: u16 = match part.as_str() {
            "ctrl" | "control" => 0x11,
            "shift" => 0x10,
            "alt" => 0x12,
            "win" | "meta" | "cmd" | "super" => 0x5B,
            "enter" | "return" => 0x0D,
            "tab" => 0x09,
            "esc" | "escape" => 0x1B,
            "space" => 0x20,
            "backspace" => 0x08,
            "delete" | "del" => 0x2E,
            "home" => 0x24,
            "end" => 0x23,
            "pageup" => 0x21,
            "pagedown" => 0x22,
            "up" => 0x26,
            "down" => 0x28,
            "left" => 0x25,
            "right" => 0x27,
            f if f.len() >= 2 && f.starts_with('f') && f[1..].parse::<u16>().map(|n| (1..=12).contains(&n)).unwrap_or(false) => 0x70 + f[1..].parse::<u16>().unwrap() - 1,
            c if c.chars().count() == 1 && c.chars().next().unwrap().is_ascii_alphanumeric() => c.to_ascii_uppercase().chars().next().unwrap() as u16,
            other => return Err(format!("Tecla desconocida: {other}")),
        };
        out.push(vk);
    }
    if out.is_empty() {
        return Err("Faltan las teclas".into());
    }
    Ok(out)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

    fn screen_size() -> (i32, i32) {
        unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
    }

    /// The primary screen as a PNG: (bytes, width, height) of the (maybe scaled) image.
    pub fn screenshot() -> Result<(Vec<u8>, u32, u32), String> {
        let (w, h) = screen_size();
        if w <= 0 || h <= 0 {
            return Err("No encuentro la pantalla".into());
        }
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        unsafe {
            let screen = GetDC(None);
            let mem = CreateCompatibleDC(Some(screen));
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(mem, bmp.into());
            let copied = BitBlt(mem, 0, 0, w, h, Some(screen), 0, 0, SRCCOPY);
            let mut info = BITMAPINFO::default();
            info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = w;
            info.bmiHeader.biHeight = -h; // top-down rows
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB.0;
            let lines = GetDIBits(mem, bmp, 0, h as u32, Some(bgra.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS);
            SelectObject(mem, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
            copied.map_err(|e| format!("No se pudo capturar la pantalla: {e}"))?;
            if lines == 0 {
                return Err("No se pudo leer la captura".into());
            }
        }
        let s = scale_for(w as u32);
        let (ow, oh) = (((w as f64) * s).round().max(1.0) as u32, ((h as f64) * s).round().max(1.0) as u32);
        let mut rgb = Vec::with_capacity((ow * oh * 3) as usize);
        for y in 0..oh {
            let sy = ((y as f64) / s).min((h - 1) as f64) as usize;
            for x in 0..ow {
                let sx = ((x as f64) / s).min((w - 1) as f64) as usize;
                let i = (sy * w as usize + sx) * 4;
                rgb.extend_from_slice(&[bgra[i + 2], bgra[i + 1], bgra[i]]);
            }
        }
        let mut png_bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png_bytes, ow, oh);
            enc.set_color(png::ColorType::Rgb);
            enc.set_depth(png::BitDepth::Eight);
            enc.set_compression(png::Compression::Fast);
            let mut writer = enc.write_header().map_err(|e| e.to_string())?;
            writer.write_image_data(&rgb).map_err(|e| e.to_string())?;
        }
        Ok((png_bytes, ow, oh))
    }

    fn send(inputs: &[INPUT]) -> Result<(), String> {
        let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
        if sent as usize == inputs.len() {
            Ok(())
        } else {
            Err("Windows no aceptó la acción (¿una ventana de administrador delante?)".into())
        }
    }

    fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
        }
    }

    fn key(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
        INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
    }

    /// Screen pixels (of the screenshot) to SendInput's 0..65535 absolute coordinates
    fn absolute(x: f64, y: f64) -> (i32, i32) {
        let (w, h) = screen_size();
        let s = scale_for(w as u32);
        let (px, py) = ((x / s).clamp(0.0, (w - 1) as f64), (y / s).clamp(0.0, (h - 1) as f64));
        ((px * 65535.0 / (w - 1).max(1) as f64).round() as i32, (py * 65535.0 / (h - 1).max(1) as f64).round() as i32)
    }

    pub fn click(x: f64, y: f64, button: &str, double: bool) -> Result<(), String> {
        let (ax, ay) = absolute(x, y);
        let (down, up) = match button {
            "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
            _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        };
        let mut inputs = vec![mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, ax, ay, 0)];
        for _ in 0..if double { 2 } else { 1 } {
            inputs.push(mouse(down, 0, 0, 0));
            inputs.push(mouse(up, 0, 0, 0));
        }
        send(&inputs)
    }

    pub fn scroll(x: f64, y: f64, amount: i32) -> Result<(), String> {
        let (ax, ay) = absolute(x, y);
        // positive amount scrolls down, like the page moves up
        send(&[mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, ax, ay, 0), mouse(MOUSEEVENTF_WHEEL, 0, 0, -amount * 120)])
    }

    pub fn type_text(text: &str) -> Result<(), String> {
        let mut inputs = vec![];
        for unit in text.encode_utf16() {
            inputs.push(key(0, unit, KEYEVENTF_UNICODE));
            inputs.push(key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
        }
        for chunk in inputs.chunks(200) {
            send(chunk)?;
        }
        Ok(())
    }

    pub fn keys(combo: &str) -> Result<(), String> {
        let vks = parse_keys(combo)?;
        let mut inputs: Vec<INPUT> = vks.iter().map(|vk| key(*vk, 0, KEYBD_EVENT_FLAGS(0))).collect();
        inputs.extend(vks.iter().rev().map(|vk| key(*vk, 0, KEYEVENTF_KEYUP)));
        send(&inputs)
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn screenshot() -> Result<(Vec<u8>, u32, u32), String> {
        Err("Computer Use solo está disponible en Windows".into())
    }
    pub fn click(_x: f64, _y: f64, _button: &str, _double: bool) -> Result<(), String> {
        Err("Computer Use solo está disponible en Windows".into())
    }
    pub fn scroll(_x: f64, _y: f64, _amount: i32) -> Result<(), String> {
        Err("Computer Use solo está disponible en Windows".into())
    }
    pub fn type_text(_text: &str) -> Result<(), String> {
        Err("Computer Use solo está disponible en Windows".into())
    }
    pub fn keys(_combo: &str) -> Result<(), String> {
        Err("Computer Use solo está disponible en Windows".into())
    }
}

pub use platform::{click, keys, screenshot, scroll, type_text};

/// The real screen and input, for the team
pub struct Desktop;

impl crate::team::computer_tools::ComputerPort for Desktop {
    fn screenshot(&self) -> Result<(Vec<u8>, u32, u32), String> {
        screenshot()
    }
    fn click(&self, x: f64, y: f64, button: &str, double: bool) -> Result<(), String> {
        click(x, y, button, double)
    }
    fn scroll(&self, x: f64, y: f64, amount: i32) -> Result<(), String> {
        scroll(x, y, amount)
    }
    fn type_text(&self, text: &str) -> Result<(), String> {
        type_text(text)
    }
    fn keys(&self, combo: &str) -> Result<(), String> {
        keys(combo)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_scale() {
        assert_eq!(parse_keys("ctrl+shift+t").unwrap(), vec![0x11, 0x10, b'T' as u16]);
        assert_eq!(parse_keys("Enter").unwrap(), vec![0x0D]);
        assert_eq!(parse_keys("alt+f4").unwrap(), vec![0x12, 0x73]);
        assert!(parse_keys("ctrl+nada").is_err());
        assert_eq!(scale_for(2560), 0.5);
        assert_eq!(scale_for(1024), 1.0);
    }
}

#[cfg(all(test, windows))]
mod real {
    /// Captures the real screen once (read only). Run with `cargo test --lib real_screenshot -- --ignored`.
    #[test]
    #[ignore]
    fn real_screenshot() {
        let (png, w, h) = super::screenshot().unwrap();
        assert!(w > 100 && h > 100 && w <= super::MAX_WIDTH);
        assert_eq!(&png[1..4], b"PNG");
        let out = std::env::temp_dir().join("maquina-real-screenshot.png");
        std::fs::write(&out, &png).unwrap();
        println!("{w}x{h} {} bytes -> {}", png.len(), out.display());
    }
}
