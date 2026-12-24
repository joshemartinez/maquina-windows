//! Native half of the screen studio (Windows): Windows Graphics Capture for the picture, Media Foundation for the MP4,
//! cpal for the microphone and the system sound, and a poller for the cursor, the buttons and the typing rhythm.
//!
//! The cursor is NOT burnt into the video: it is captured separately so the editor can draw it again (bigger, smoother,
//! with click effects) or hide it.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::core::{Interface, BOOL, PCWSTR, PWSTR};
use windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem};
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{CloseHandle, HMODULE, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::System::WinRT::Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
use windows::Win32::UI::WindowsAndMessaging::*;

// ---------------------------------------------------------------------------------------------------------------------
// Sources

#[derive(Serialize, Clone, Debug)]
pub struct Source {
    /// "monitor:<handle>" or "window:<handle>"
    pub id: String,
    pub kind: String,
    pub title: String,
    pub app: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub primary: bool,
    /// The Maquina window itself
    pub own: bool,
}

fn wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

fn exe_name(pid: u32) -> String {
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return String::new() };
        let mut buf = [0u16; 520];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(h);
        if !ok {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        let file = path.rsplit(['\\', '/']).next().unwrap_or("");
        file.strip_suffix(".exe").unwrap_or(file).to_string()
    }
}

/// The part of the window the user sees (without the invisible resize borders Windows adds around it).
fn visible_rect(hwnd: HWND) -> Option<RECT> {
    let mut r = RECT::default();
    unsafe {
        if DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut r as *mut _ as *mut c_void, std::mem::size_of::<RECT>() as u32).is_ok() {
            return Some(r);
        }
        GetWindowRect(hwnd, &mut r).ok().map(|_| r)
    }
}

unsafe extern "system" fn window_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<Source>);
    if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return BOOL(1);
    }
    let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if ex & WS_EX_TOOLWINDOW.0 != 0 && ex & WS_EX_APPWINDOW.0 == 0 {
        return BOOL(1);
    }
    let mut cloaked = 0u32;
    let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut _ as *mut c_void, 4);
    if cloaked != 0 {
        return BOOL(1);
    }
    let mut title = [0u16; 256];
    let n = GetWindowTextW(hwnd, &mut title);
    if n == 0 {
        return BOOL(1);
    }
    let Some(r) = visible_rect(hwnd) else { return BOOL(1) };
    let (w, h) = (r.right - r.left, r.bottom - r.top);
    if w < 160 || h < 120 {
        return BOOL(1);
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    list.push(Source {
        id: format!("window:{}", hwnd.0 as isize),
        kind: "window".into(),
        title: wide(&title),
        app: exe_name(pid),
        x: r.left,
        y: r.top,
        w,
        h,
        primary: false,
        own: pid == std::process::id(),
    });
    BOOL(1)
}

unsafe extern "system" fn monitor_cb(mon: HMONITOR, _dc: HDC, _rc: *mut RECT, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<Source>);
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(mon, &mut info as *mut _ as *mut MONITORINFO).as_bool() {
        let r = info.monitorInfo.rcMonitor;
        let primary = info.monitorInfo.dwFlags & 1 != 0;
        list.push(Source {
            id: format!("monitor:{}", mon.0 as isize),
            kind: "monitor".into(),
            title: String::new(),
            app: wide(&info.szDevice),
            x: r.left,
            y: r.top,
            w: r.right - r.left,
            h: r.bottom - r.top,
            primary,
            own: false,
        });
    }
    BOOL(1)
}

pub fn list_sources() -> Vec<Source> {
    let mut monitors: Vec<Source> = Vec::new();
    let mut windows: Vec<Source> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(monitor_cb), LPARAM(&mut monitors as *mut _ as isize));
        let _ = EnumWindows(Some(window_cb), LPARAM(&mut windows as *mut _ as isize));
    }
    monitors.sort_by_key(|m| (!m.primary, m.x, m.y));
    for (i, m) in monitors.iter_mut().enumerate() {
        m.title = format!("Pantalla {}", i + 1);
    }
    monitors.extend(windows);
    monitors
}

// ---------------------------------------------------------------------------------------------------------------------
// Session

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StartParams {
    pub source: String,
    pub fps: u32,
    /// Megabits per second of the video
    pub bitrate_mbps: f64,
    /// Longest side of the file; 0 keeps the size of the source
    pub max_side: u32,
    pub mic: bool,
    pub mic_device: Option<String>,
    pub mic_gain: f32,
    pub system_audio: bool,
    pub system_gain: f32,
    pub path: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct StopInfo {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub duration_ms: u64,
    pub frames: u64,
    pub has_audio: bool,
    /// The pictures went to the encoder without leaving the graphics card
    pub gpu: bool,
    pub telemetry: Telemetry,
    pub warnings: Vec<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Telemetry {
    /// Rectangle of the source in screen pixels when the recording began: [x, y, w, h]
    pub rect: [i32; 4],
    /// [t_ms, x, y, buttons, cursor_kind, visible] in screen pixels; buttons: 1 left, 2 right, 4 middle
    pub cursor: Vec<[i64; 6]>,
    /// [t_ms, x, y, w, h] each time the source moves or changes size (windows)
    pub rects: Vec<[i64; 5]>,
    /// Times of the key presses (only when, never which key)
    pub keys: Vec<i64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub elapsed_ms: u64,
    pub paused: bool,
    pub frames: u64,
    pub path: String,
    pub bytes: u64,
}

struct Writer(IMFSinkWriter);
unsafe impl Send for Writer {}
unsafe impl Sync for Writer {}

struct Shared {
    stop: AtomicBool,
    paused: AtomicBool,
    frames: AtomicU64,
    /// 100 ns units spent paused (so the clock of the recording skips the pauses)
    paused_total: AtomicI64,
    paused_since: Mutex<Option<Instant>>,
    t0: Instant,
    writer: Mutex<Writer>,
    audio_stream: Mutex<Option<u32>>,
    warnings: Mutex<Vec<String>>,
}

impl Shared {
    /// Time on the recording clock, in 100 ns units
    fn now(&self) -> i64 {
        let raw = (self.t0.elapsed().as_nanos() / 100) as i64;
        let extra = self.paused_since.lock().ok().and_then(|p| *p).map(|s| (s.elapsed().as_nanos() / 100) as i64).unwrap_or(0);
        raw - self.paused_total.load(Ordering::Relaxed) - extra
    }
}

pub struct Session {
    shared: Arc<Shared>,
    video: Option<std::thread::JoinHandle<(u32, u32)>>,
    track: Option<std::thread::JoinHandle<Telemetry>>,
    audio: Option<std::thread::JoinHandle<()>>,
    path: String,
    fps: u32,
    has_audio: bool,
    gpu: bool,
    size: (u32, u32),
}

fn pack(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | lo as u64
}

fn mf_err(what: &str, e: windows::core::Error) -> String {
    format!("{what}: {e}")
}

/// Bytes of the PCM sent to the AAC encoder: 48 kHz, 16 bits, stereo
const RATE: u32 = 48_000;

fn make_writer(p: &StartParams, w: u32, h: u32, with_audio: bool, manager: Option<&IMFDXGIDeviceManager>) -> Result<(IMFSinkWriter, Option<u32>), String> {
    unsafe {
        let mut attrs: Option<IMFAttributes> = None;
        MFCreateAttributes(&mut attrs, 4).map_err(|e| mf_err("atributos", e))?;
        let attrs = attrs.ok_or("atributos")?;
        let _ = attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);
        let _ = attrs.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4);
        if let Some(m) = manager {
            let _ = attrs.SetUnknown(&MF_SINK_WRITER_D3D_MANAGER, m);
        }

        let url: Vec<u16> = p.path.encode_utf16().chain(std::iter::once(0)).collect();
        let writer = MFCreateSinkWriterFromURL(PCWSTR(url.as_ptr()), None, &attrs).map_err(|e| mf_err("crear el archivo MP4", e))?;

        let fps = p.fps.clamp(5, 120);
        let out = MFCreateMediaType().map_err(|e| mf_err("tipo de video", e))?;
        out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(|e| mf_err("tipo", e))?;
        out.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264).map_err(|e| mf_err("H.264", e))?;
        out.SetUINT32(&MF_MT_AVG_BITRATE, (p.bitrate_mbps.clamp(1.0, 200.0) * 1_000_000.0) as u32).map_err(|e| mf_err("bitrate", e))?;
        out.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(|e| mf_err("entrelazado", e))?;
        out.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).map_err(|e| mf_err("tamaño", e))?;
        out.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)).map_err(|e| mf_err("fps", e))?;
        out.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(|e| mf_err("aspecto", e))?;
        let _ = out.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32);
        // a keyframe every two seconds keeps seeking in the editor quick without wasting bits on whole pictures
        let _ = out.SetUINT32(&MF_MT_MAX_KEYFRAME_SPACING, fps * 2);
        let v_stream = writer.AddStream(&out).map_err(|e| mf_err("añadir el video", e))?;
        // Spend the bits where the picture needs them: variable rate with room above the mean for the moments when
        // the whole screen changes, and the encoder asked for its best quality. Encoders that do not take these
        // settings simply keep their own defaults.
        if let Ok(cfg) = writer.cast::<IMFSinkWriterEncoderConfig>() {
            let mut enc: Option<IMFAttributes> = None;
            if MFCreateAttributes(&mut enc, 4).is_ok() {
                if let Some(enc) = enc {
                    let mean = (p.bitrate_mbps.clamp(1.0, 200.0) * 1_000_000.0) as u32;
                    let _ = enc.SetUINT32(&CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_PeakConstrainedVBR.0 as u32);
                    let _ = enc.SetUINT32(&CODECAPI_AVEncCommonMeanBitRate, mean);
                    let _ = enc.SetUINT32(&CODECAPI_AVEncCommonMaxBitRate, mean.saturating_add(mean / 2));
                    let _ = enc.SetUINT32(&CODECAPI_AVEncCommonQualityVsSpeed, 100);
                    let _ = cfg.SetTargetMediaType(v_stream, &out, &enc);
                }
            }
        }

        let inp = MFCreateMediaType().map_err(|e| mf_err("tipo de entrada", e))?;
        inp.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(|e| mf_err("tipo", e))?;
        inp.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_ARGB32).map_err(|e| mf_err("formato", e))?;
        inp.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(|e| mf_err("entrelazado", e))?;
        inp.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).map_err(|e| mf_err("tamaño", e))?;
        inp.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)).map_err(|e| mf_err("fps", e))?;
        inp.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(|e| mf_err("aspecto", e))?;
        // positive stride: the rows go from the top, the way they come out of the capture
        inp.SetUINT32(&MF_MT_DEFAULT_STRIDE, w * 4).map_err(|e| mf_err("stride", e))?;
        writer.SetInputMediaType(v_stream, &inp, None).map_err(|e| mf_err("formato de entrada del video", e))?;
        debug_assert_eq!(v_stream, 0);

        let mut audio_stream = None;
        if with_audio {
            let aout = MFCreateMediaType().map_err(|e| mf_err("tipo de audio", e))?;
            aout.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).map_err(|e| mf_err("tipo", e))?;
            aout.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC).map_err(|e| mf_err("AAC", e))?;
            aout.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).map_err(|e| mf_err("bits", e))?;
            aout.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, RATE).map_err(|e| mf_err("frecuencia", e))?;
            aout.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2).map_err(|e| mf_err("canales", e))?;
            aout.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 24_000).map_err(|e| mf_err("bitrate", e))?;
            aout.SetUINT32(&MF_MT_AAC_PAYLOAD_TYPE, 0).map_err(|e| mf_err("payload", e))?;
            aout.SetUINT32(&MF_MT_AAC_AUDIO_PROFILE_LEVEL_INDICATION, 0x29).map_err(|e| mf_err("perfil", e))?;
            let a_stream = writer.AddStream(&aout).map_err(|e| mf_err("añadir el audio", e))?;
            let ain = MFCreateMediaType().map_err(|e| mf_err("tipo de entrada", e))?;
            ain.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).map_err(|e| mf_err("tipo", e))?;
            ain.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM).map_err(|e| mf_err("PCM", e))?;
            ain.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).map_err(|e| mf_err("bits", e))?;
            ain.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, RATE).map_err(|e| mf_err("frecuencia", e))?;
            ain.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2).map_err(|e| mf_err("canales", e))?;
            ain.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4).map_err(|e| mf_err("alineación", e))?;
            ain.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, RATE * 4).map_err(|e| mf_err("bytes/s", e))?;
            writer.SetInputMediaType(a_stream, &ain, None).map_err(|e| mf_err("formato de entrada del audio", e))?;
            audio_stream = Some(a_stream);
        }
        writer.BeginWriting().map_err(|e| mf_err("empezar a escribir", e))?;
        Ok((writer, audio_stream))
    }
}

fn even(n: i32) -> u32 {
    ((n.max(2) as u32) / 2) * 2
}

/// Resolves the source into a capture item and its size
fn make_item(source: &str) -> Result<(GraphicsCaptureItem, Option<HWND>, RECT), String> {
    let (kind, handle) = source.split_once(':').ok_or("fuente no válida")?;
    let raw: isize = handle.parse().map_err(|_| "fuente no válida".to_string())?;
    unsafe {
        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().map_err(|e| mf_err("captura no disponible en este Windows", e))?;
        match kind {
            "window" => {
                let hwnd = HWND(raw as *mut c_void);
                if !IsWindow(Some(hwnd)).as_bool() {
                    return Err("La ventana ya no existe".into());
                }
                let item: GraphicsCaptureItem = interop.CreateForWindow(hwnd).map_err(|e| mf_err("capturar la ventana", e))?;
                let r = visible_rect(hwnd).unwrap_or_default();
                Ok((item, Some(hwnd), r))
            }
            "monitor" => {
                let mon = HMONITOR(raw as *mut c_void);
                let item: GraphicsCaptureItem = interop.CreateForMonitor(mon).map_err(|e| mf_err("capturar la pantalla", e))?;
                let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
                let _ = GetMonitorInfoW(mon, &mut info);
                Ok((item, None, info.rcMonitor))
            }
            _ => Err("fuente no válida".into()),
        }
    }
}

/// Output size: the source scaled down (never up) so its longest side fits `max_side`, with even sides for H.264
fn output_size(w: i32, h: i32, max_side: u32) -> (u32, u32) {
    let (mut ow, mut oh) = (w.max(2) as f64, h.max(2) as f64);
    if max_side > 0 {
        let longest = ow.max(oh);
        if longest > max_side as f64 {
            let k = max_side as f64 / longest;
            ow *= k;
            oh *= k;
        }
    }
    (even(ow.round() as i32), even(oh.round() as i32))
}

pub fn start(p: StartParams) -> Result<Session, String> {
    unsafe {
        let _ = MFStartup(MF_VERSION, MFSTARTUP_FULL);
    }
    let (item, hwnd, rect) = make_item(&p.source)?;
    let size = item.Size().map_err(|e| mf_err("tamaño de la fuente", e))?;
    let (out_w, out_h) = output_size(size.Width, size.Height, p.max_side);
    let with_audio = p.mic || p.system_audio;
    let gpu = make_gpu()?;
    // pictures go to the encoder without touching the processor when the machine allows it and nothing has to be scaled
    let gpu_mode = out_w == size.Width as u32 && out_h == size.Height as u32 && probe_gpu(&gpu, &p, out_w, out_h);
    let (writer, audio_stream) = make_writer(&p, out_w, out_h, with_audio, if gpu_mode { gpu.manager.as_ref() } else { None })?;
    let shared = Arc::new(Shared {
        stop: AtomicBool::new(false),
        paused: AtomicBool::new(false),
        frames: AtomicU64::new(0),
        paused_total: AtomicI64::new(0),
        paused_since: Mutex::new(None),
        t0: Instant::now(),
        writer: Mutex::new(Writer(writer)),
        audio_stream: Mutex::new(audio_stream),
        warnings: Mutex::new(Vec::new()),
    });

    // The video thread reports (once) whether it could start the capture
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let video = {
        let shared = shared.clone();
        let p = p.clone();
        let rect_init = rect;
        std::thread::Builder::new()
            .name("studio-video".into())
            .spawn(move || video_loop(shared, p, item, size, out_w, out_h, rect_init, gpu, gpu_mode, tx))
            .map_err(|e| e.to_string())?
    };
    match rx.recv_timeout(Duration::from_secs(8)) {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            shared.stop.store(true, Ordering::SeqCst);
            let _ = video.join();
            return Err(e);
        }
        Err(_) => {
            shared.stop.store(true, Ordering::SeqCst);
            return Err("La captura no arrancó a tiempo".into());
        }
    }

    let track = {
        let shared = shared.clone();
        let hwnd = hwnd.map(|h| h.0 as isize);
        let (x0, y0, w0, h0) = (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top);
        Some(std::thread::Builder::new().name("studio-cursor".into()).spawn(move || track_loop(shared, hwnd, [x0, y0, w0, h0])).map_err(|e| e.to_string())?)
    };
    let audio = if with_audio {
        let shared = shared.clone();
        let p = p.clone();
        std::thread::Builder::new().name("studio-audio".into()).spawn(move || audio_loop(shared, p)).ok()
    } else {
        None
    };
    Ok(Session { shared, video: Some(video), track, audio, path: p.path.clone(), fps: p.fps, has_audio: with_audio, gpu: gpu_mode, size: (out_w, out_h) })
}

impl Session {
    pub fn pause(&self, paused: bool) {
        let s = &self.shared;
        if paused == s.paused.load(Ordering::SeqCst) {
            return;
        }
        if paused {
            *s.paused_since.lock().unwrap() = Some(Instant::now());
            s.paused.store(true, Ordering::SeqCst);
        } else {
            if let Some(since) = s.paused_since.lock().unwrap().take() {
                s.paused_total.fetch_add((since.elapsed().as_nanos() / 100) as i64, Ordering::SeqCst);
            }
            s.paused.store(false, Ordering::SeqCst);
        }
    }

    pub fn status(&self) -> Status {
        let bytes = std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0);
        Status { elapsed_ms: (self.shared.now().max(0) / 10_000) as u64, paused: self.shared.paused.load(Ordering::SeqCst), frames: self.shared.frames.load(Ordering::Relaxed), path: self.path.clone(), bytes }
    }

    pub fn finish(mut self) -> Result<StopInfo, String> {
        let duration = (self.shared.now().max(0) / 10_000) as u64;
        self.shared.stop.store(true, Ordering::SeqCst);
        if let Some(v) = self.video.take() {
            let _ = v.join();
        }
        if let Some(a) = self.audio.take() {
            let _ = a.join();
        }
        let telemetry = self.track.take().and_then(|t| t.join().ok()).unwrap_or_default();
        let finalized = unsafe { self.shared.writer.lock().unwrap().0.Finalize() };
        let mut warnings = self.shared.warnings.lock().unwrap().clone();
        if let Err(e) = finalized {
            return Err(format!("No se pudo cerrar el MP4: {e}"));
        }
        let frames = self.shared.frames.load(Ordering::Relaxed);
        if frames == 0 {
            warnings.push("No llegó ningún cuadro de la fuente".into());
        }
        Ok(StopInfo { path: self.path.clone(), width: self.size.0, height: self.size.1, fps: self.fps, duration_ms: duration, frames, has_audio: self.has_audio, gpu: self.gpu, telemetry, warnings })
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Video

struct Gpu {
    device: ID3D11Device,
    ctx: ID3D11DeviceContext,
    /// Lets Media Foundation use the same device, so pictures can go to the encoder without leaving the graphics card
    manager: Option<IMFDXGIDeviceManager>,
}
unsafe impl Send for Gpu {}

fn make_gpu() -> Result<Gpu, String> {
    unsafe {
        let mut device = None;
        let mut ctx = None;
        let mut made = D3D11CreateDevice(None, D3D_DRIVER_TYPE_HARDWARE, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut device), None, Some(&mut ctx));
        if made.is_err() {
            made = D3D11CreateDevice(None, D3D_DRIVER_TYPE_HARDWARE, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut device), None, Some(&mut ctx));
        }
        made.map_err(|e| mf_err("crear el dispositivo gráfico", e))?;
        let device: ID3D11Device = device.ok_or("sin dispositivo gráfico")?;
        let ctx = ctx.ok_or("sin contexto gráfico")?;
        // Media Foundation uses the device from its own threads
        if let Ok(mt) = device.cast::<ID3D11Multithread>() {
            let _ = mt.SetMultithreadProtected(true);
        }
        let mut token = 0u32;
        let mut manager: Option<IMFDXGIDeviceManager> = None;
        let manager = match MFCreateDXGIDeviceManager(&mut token, &mut manager) {
            Ok(()) => manager.filter(|m| m.ResetDevice(&device, token).is_ok()),
            Err(_) => None,
        };
        Ok(Gpu { device, ctx, manager })
    }
}

/// Finds out, with a throw-away file, whether this machine's encoder accepts pictures straight from the graphics card
fn probe_gpu(gpu: &Gpu, p: &StartParams, w: u32, h: u32) -> bool {
    let Some(manager) = gpu.manager.as_ref() else { return false };
    let path = std::env::temp_dir().join(format!("maquina-gpu-probe-{}.mp4", std::process::id()));
    let mut probe = p.clone();
    probe.path = path.to_string_lossy().to_string();
    let ok = (|| unsafe {
        let (writer, _) = make_writer(&probe, w, h, false, Some(manager)).ok()?;
        let desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            ..Default::default()
        };
        let mut tex = None;
        gpu.device.CreateTexture2D(&desc, None, Some(&mut tex)).ok()?;
        let tex: ID3D11Texture2D = tex?;
        let buf = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, &tex, 0, false).ok()?;
        buf.SetCurrentLength(w * h * 4).ok()?;
        for i in 0..4i64 {
            let sample = MFCreateSample().ok()?;
            sample.AddBuffer(&buf).ok()?;
            sample.SetSampleTime(i * 333_333).ok()?;
            sample.SetSampleDuration(333_333).ok()?;
            writer.WriteSample(0, &sample).ok()?;
        }
        writer.Finalize().ok()?;
        Some(())
    })()
    .is_some();
    let _ = std::fs::remove_file(&path);
    ok
}

fn texture_desc(t: &ID3D11Texture2D) -> D3D11_TEXTURE2D_DESC {
    let mut d = D3D11_TEXTURE2D_DESC::default();
    unsafe { t.GetDesc(&mut d) };
    d
}

/// Read a single frame from the mirroring window. Windows composites the
/// selected window, so this cannot include a different app covering it.
pub fn capture_window_png(raw: isize) -> Result<Vec<u8>, String> {
    let (width, height, bgra) = grab_window_frame(raw, None)?;
    let mut pixels = Vec::with_capacity(width as usize * height as usize * 3);
    for pixel in bgra.chunks_exact(4) { pixels.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]); }
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.write_header().and_then(|mut writer| writer.write_image_data(&pixels)).map_err(|err| err.to_string())?;
    }
    Ok(bytes)
}

/// Bounds of the picture inside a region of a top-level window's client area (physical pixels, relative to the
/// region), found by skipping the black bars a video window draws around a picture of another shape.
/// `None` when the whole region is black. A child window (an embedded mirror) cannot be captured on its own, so
/// this reads the app window it is drawn into.
pub fn window_content_box(raw: isize, region: RECT) -> Result<Option<[u32; 4]>, String> {
    let hwnd = HWND(raw as *mut c_void);
    let frame = visible_rect(hwnd).ok_or("No se pudo leer la ventana.")?;
    let mut origin = POINT::default();
    unsafe { let _ = windows::Win32::Graphics::Gdi::ClientToScreen(hwnd, &mut origin); }
    let crop = RECT {
        left: region.left + origin.x - frame.left,
        top: region.top + origin.y - frame.top,
        right: region.right + origin.x - frame.left,
        bottom: region.bottom + origin.y - frame.top,
    };
    let (width, height, bgra) = grab_window_frame(raw, Some(crop))?;
    Ok(content_box(width, height, &bgra))
}

/// Smallest box holding every pixel that is not (nearly) black.
fn content_box(width: u32, height: u32, bgra: &[u8]) -> Option<[u32; 4]> {
    let (w, h) = (width as usize, height as usize);
    let lit = |x: usize, y: usize| bgra[(y * w + x) * 4..(y * w + x) * 4 + 3].iter().any(|&c| c > 14);
    let (mut left, mut top, mut right, mut bottom) = (w, h, 0, 0);
    for y in 0..h {
        for x in 0..w {
            if lit(x, y) {
                left = left.min(x);
                right = right.max(x + 1);
                top = top.min(y);
                bottom = bottom.max(y + 1);
            }
        }
    }
    (right > left && bottom > top).then(|| [left as u32, top as u32, right as u32, bottom as u32])
}

/// One frame of a top-level window as tightly packed BGRA, optionally cropped (frame pixels).
fn grab_window_frame(raw: isize, crop: Option<RECT>) -> Result<(u32, u32, Vec<u8>), String> {
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    struct Apartment(bool);
    impl Drop for Apartment {
        fn drop(&mut self) { if self.0 { unsafe { CoUninitialize() }; } }
    }
    let _com = Apartment(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok());
    let (item, _, _) = make_item(&format!("window:{raw}"))?;
    let size = item.Size().map_err(|err| err.to_string())?;
    if size.Width <= 0 || size.Height <= 0 || size.Width > 8192 || size.Height > 8192 {
        return Err("El tamaño de la ventana de duplicación no se puede capturar.".into());
    }
    let gpu = make_gpu()?;
    let dxgi: IDXGIDevice = gpu.device.cast().map_err(|err| err.to_string())?;
    let device = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }.map_err(|err| err.to_string())?;
    let device: windows::Graphics::DirectX::Direct3D11::IDirect3DDevice = device.cast().map_err(|err| err.to_string())?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size).map_err(|err| err.to_string())?;
    let session = pool.CreateCaptureSession(&item).map_err(|err| err.to_string())?;
    let _ = session.SetIsCursorCaptureEnabled(false);
    let _ = session.SetIsBorderRequired(false);
    session.StartCapture().map_err(|err| err.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let capture = (|| -> Result<(u32, u32, Vec<u8>), String> {
        let frame = loop {
            if let Ok(frame) = pool.TryGetNextFrame() { break frame; }
            if Instant::now() >= deadline { return Err("No se recibió un cuadro de AirPlay.".into()); }
            std::thread::sleep(Duration::from_millis(20));
        };
        let surface = frame.Surface().map_err(|err| err.to_string())?;
        let access = surface.cast::<IDirect3DDxgiInterfaceAccess>().map_err(|err| err.to_string())?;
        let texture = unsafe { access.GetInterface::<ID3D11Texture2D>() }.map_err(|err| err.to_string())?;
        let mut desc = texture_desc(&texture);
        let size = frame.ContentSize().map_err(|err| err.to_string())?;
        let full_w = desc.Width.min(size.Width.max(0) as u32);
        let full_h = desc.Height.min(size.Height.max(0) as u32);
        let (x0, y0, x1, y1) = match crop {
            Some(r) => (
                r.left.clamp(0, full_w as i32) as u32,
                r.top.clamp(0, full_h as i32) as u32,
                r.right.clamp(0, full_w as i32) as u32,
                r.bottom.clamp(0, full_h as i32) as u32,
            ),
            None => (0, 0, full_w, full_h),
        };
        if x1 <= x0 || y1 <= y0 { return Err("Se recibió un cuadro vacío de AirPlay.".into()); }
        let (width, height) = (x1 - x0, y1 - y0);
        // only the wanted part leaves the graphics card
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        desc.BindFlags = 0;
        desc.MiscFlags = 0;
        let pixels = unsafe {
            let mut staging = None;
            gpu.device.CreateTexture2D(&desc, None, Some(&mut staging)).map_err(|err| err.to_string())?;
            let staging = staging.ok_or("No se pudo reservar memoria para la captura.")?;
            let area = D3D11_BOX { left: x0, top: y0, front: 0, right: x1, bottom: y1, back: 1 };
            gpu.ctx.CopySubresourceRegion(&staging, 0, 0, 0, 0, &texture, 0, Some(&area));
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            gpu.ctx.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)).map_err(|err| err.to_string())?;
            let mut pixels = Vec::with_capacity(width as usize * height as usize * 4);
            for y in 0..height as usize {
                let row = mapped.pData.cast::<u8>().add(y * mapped.RowPitch as usize);
                pixels.extend_from_slice(std::slice::from_raw_parts(row, width as usize * 4));
            }
            gpu.ctx.Unmap(&staging, 0);
            pixels
        };
        Ok((width, height, pixels))
    })();
    let _ = session.Close();
    let _ = pool.Close();
    capture
}

fn video_loop(shared: Arc<Shared>, p: StartParams, item: GraphicsCaptureItem, size: SizeInt32, out_w: u32, out_h: u32, _rect: RECT, gpu: Gpu, gpu_mode: bool, ready: std::sync::mpsc::Sender<Result<(), String>>) -> (u32, u32) {
    unsafe {
        let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_MULTITHREADED);
    }
    let setup = || -> Result<(Direct3D11CaptureFramePool, windows::Graphics::Capture::GraphicsCaptureSession, windows::Graphics::DirectX::Direct3D11::IDirect3DDevice), String> {
        let dxgi: IDXGIDevice = gpu.device.cast().map_err(|e| mf_err("dispositivo DXGI", e))?;
        let inspectable = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }.map_err(|e| mf_err("dispositivo WinRT", e))?;
        let winrt_device: windows::Graphics::DirectX::Direct3D11::IDirect3DDevice = inspectable.cast().map_err(|e| mf_err("dispositivo WinRT", e))?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&winrt_device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 3, size).map_err(|e| mf_err("cola de cuadros", e))?;
        let session = pool.CreateCaptureSession(&item).map_err(|e| mf_err("sesión de captura", e))?;
        // the real cursor stays out of the picture: the editor draws its own from the telemetry
        let _ = session.SetIsCursorCaptureEnabled(false);
        // Windows 11 draws a yellow frame around what is being captured unless asked not to
        let _ = session.SetIsBorderRequired(false);
        session.StartCapture().map_err(|e| mf_err("iniciar la captura", e))?;
        Ok((pool, session, winrt_device))
    };
    let (pool, session, winrt_device) = match setup() {
        Ok(v) => v,
        Err(e) => {
            let _ = ready.send(Err(e));
            return (out_w, out_h);
        }
    };
    let _ = ready.send(Ok(()));

    let fps = p.fps.clamp(5, 120);
    let tick = Duration::from_nanos(1_000_000_000 / fps as u64);
    let mut pool_size = size;
    unsafe {
    let mut cur: Option<ID3D11Texture2D> = None; // last frame, copied out of the pool
    let mut staging: Option<ID3D11Texture2D> = None;
    // GPU path: textures handed to the encoder, used in turn so one is never overwritten while it is still being read
    let mut ring: Vec<(ID3D11Texture2D, ID3D11RenderTargetView)> = Vec::new();
    let mut ring_next = 0usize;
    let mut last_buffer: Option<IMFMediaBuffer> = None;
    let mut last_time: i64 = -1;
    let mut next = Instant::now();
    let row = (out_w * 4) as usize;
    let frame_bytes = row * out_h as usize;

    while !shared.stop.load(Ordering::SeqCst) {
        // newest frame wins; older ones are returned to the pool
        let mut newest = None;
        while let Ok(f) = pool.TryGetNextFrame() {
            newest = Some(f);
        }
        let mut fresh = false;
        if let Some(frame) = newest {
            if let (Ok(content), Ok(surface)) = (frame.ContentSize(), frame.Surface()) {
                if (content.Width, content.Height) != (pool_size.Width, pool_size.Height) && content.Width > 0 && content.Height > 0 {
                    // the window was resized: the pool must follow or the picture stretches
                    let _ = pool.Recreate(&winrt_device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 3, content);
                    pool_size = content;
                }
                if let Ok(access) = surface.cast::<IDirect3DDxgiInterfaceAccess>() {
                    if let Ok(tex) = access.GetInterface::<ID3D11Texture2D>() {
                        let mut continue_gpu = false;
                        let desc = texture_desc(&tex);
                        if gpu_mode {
                            if ring.is_empty() {
                                let rd = D3D11_TEXTURE2D_DESC {
                                    Width: out_w,
                                    Height: out_h,
                                    MipLevels: 1,
                                    ArraySize: 1,
                                    Format: desc.Format,
                                    SampleDesc: windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                                    Usage: D3D11_USAGE_DEFAULT,
                                    BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                                    ..Default::default()
                                };
                                for _ in 0..8 {
                                    let mut t = None;
                                    if gpu.device.CreateTexture2D(&rd, None, Some(&mut t)).is_ok() {
                                        if let Some(t) = t {
                                            let mut v = None;
                                            if gpu.device.CreateRenderTargetView(&t, None, Some(&mut v)).is_ok() {
                                                if let Some(v) = v {
                                                    ring.push((t, v));
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            if !ring.is_empty() {
                                let (dst, rtv) = &ring[ring_next % ring.len()];
                                ring_next += 1;
                                if desc.Width == out_w && desc.Height == out_h {
                                    gpu.ctx.CopyResource(dst, &tex);
                                } else {
                                    // the window changed size: keep the picture at the top left on black
                                    gpu.ctx.ClearRenderTargetView(rtv, &[0.0, 0.0, 0.0, 1.0]);
                                    let region = D3D11_BOX { left: 0, top: 0, front: 0, right: desc.Width.min(out_w), bottom: desc.Height.min(out_h), back: 1 };
                                    gpu.ctx.CopySubresourceRegion(dst, 0, 0, 0, 0, &tex, 0, Some(&region));
                                }
                                if let Ok(buf) = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, dst, 0, false) {
                                    let _ = buf.SetCurrentLength(frame_bytes as u32);
                                    last_buffer = Some(buf);
                                }
                            }
                            continue_gpu = true;
                        }
                        let same = cur.as_ref().map(|c| { let d = texture_desc(c); (d.Width, d.Height) == (desc.Width, desc.Height) }).unwrap_or(false);
                        if !same {
                            let mut d = desc;
                            d.BindFlags = 0;
                            d.MiscFlags = 0;
                            d.Usage = D3D11_USAGE_DEFAULT;
                            d.CPUAccessFlags = 0;
                            let mut t = None;
                            if gpu.device.CreateTexture2D(&d, None, Some(&mut t)).is_ok() {
                                cur = t;
                            }
                            let mut s = d;
                            s.Usage = D3D11_USAGE_STAGING;
                            s.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                            let mut st = None;
                            if gpu.device.CreateTexture2D(&s, None, Some(&mut st)).is_ok() {
                                staging = st;
                            }
                        }
                        if !continue_gpu {
                            if let Some(c) = &cur {
                                gpu.ctx.CopyResource(c, &tex);
                                fresh = true;
                            }
                        }
                    }
                }
            }
        }

        if !shared.paused.load(Ordering::SeqCst) {
            let now = shared.now();
            // a new picture becomes a new buffer; a still screen reuses the previous one at no cost
            if fresh {
                if let (Some(c), Some(st)) = (&cur, &staging) {
                    gpu.ctx.CopyResource(st, c);
                    let desc = texture_desc(st);
                    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                    if gpu.ctx.Map(st, 0, D3D11_MAP_READ, 0, Some(&mut mapped)).is_ok() {
                        if let Ok(buf) = MFCreateMemoryBuffer(frame_bytes as u32) {
                            let mut dst: *mut u8 = std::ptr::null_mut();
                            if buf.Lock(&mut dst, None, None).is_ok() {
                                let copy_w = (desc.Width as usize).min(out_w as usize) * 4;
                                let copy_h = (desc.Height as usize).min(out_h as usize);
                                let src = mapped.pData as *const u8;
                                std::ptr::write_bytes(dst, 0, frame_bytes);
                                for y in 0..copy_h {
                                    std::ptr::copy_nonoverlapping(src.add(y * mapped.RowPitch as usize), dst.add(y * row), copy_w);
                                }
                                // the capture leaves the alpha channel at 0 on some surfaces: force it opaque
                                let px = std::slice::from_raw_parts_mut(dst as *mut u32, frame_bytes / 4);
                                for v in px.iter_mut() {
                                    *v |= 0xFF00_0000;
                                }
                                let _ = buf.Unlock();
                                let _ = buf.SetCurrentLength(frame_bytes as u32);
                                last_buffer = Some(buf);
                            }
                        }
                        gpu.ctx.Unmap(st, 0);
                    }
                }
            }
            if let Some(buf) = &last_buffer {
                if now > last_time {
                    if let Ok(sample) = MFCreateSample() {
                        let _ = sample.AddBuffer(buf);
                        let _ = sample.SetSampleTime(now);
                        let dur = if last_time >= 0 { (now - last_time).min(tick.as_nanos() as i64 / 100 * 4) } else { (tick.as_nanos() / 100) as i64 };
                        let _ = sample.SetSampleDuration(dur.max(1));
                        let w = shared.writer.lock().unwrap();
                        if w.0.WriteSample(0, &sample).is_ok() {
                            shared.frames.fetch_add(1, Ordering::Relaxed);
                            last_time = now;
                        }
                    }
                }
            }
        }

        next += tick;
        let now = Instant::now();
        if next > now {
            std::thread::sleep(next - now);
        } else if now - next > tick * 4 {
            // the encoder is behind: do not try to catch up with a burst
            next = now;
        }
    }
    let _ = session.Close();
    let _ = pool.Close();
    }
    (out_w, out_h)
}

// ---------------------------------------------------------------------------------------------------------------------
// Cursor

fn cursor_kind(h: HCURSOR, known: &[(HCURSOR, i64)]) -> i64 {
    known.iter().find(|(k, _)| *k == h).map(|(_, v)| *v).unwrap_or(0)
}

fn track_loop(shared: Arc<Shared>, hwnd: Option<isize>, rect0: [i32; 4]) -> Telemetry {
    let hwnd = hwnd.map(|h| HWND(h as *mut c_void));
    let mut tele = Telemetry { rect: rect0, ..Default::default() };
    // kinds: 0 arrow, 1 text, 2 hand, 3 cross, 4 move, 5 resize-h, 6 resize-v, 7 resize-nwse, 8 resize-nesw, 9 busy, 10 forbidden, 11 help
    let known: Vec<(HCURSOR, i64)> = unsafe {
        [
            (IDC_ARROW, 0),
            (IDC_IBEAM, 1),
            (IDC_HAND, 2),
            (IDC_CROSS, 3),
            (IDC_SIZEALL, 4),
            (IDC_SIZEWE, 5),
            (IDC_SIZENS, 6),
            (IDC_SIZENWSE, 7),
            (IDC_SIZENESW, 8),
            (IDC_WAIT, 9),
            (IDC_APPSTARTING, 9),
            (IDC_NO, 10),
            (IDC_HELP, 11),
        ]
        .iter()
        .filter_map(|(id, k)| LoadCursorW(None, *id).ok().map(|c| (c, *k)))
        .collect()
    };
    let mut last: Option<[i64; 6]> = None;
    let mut last_emit: i64 = -1000;
    let mut last_rect = rect0;
    let mut keys_down = [false; 256];
    while !shared.stop.load(Ordering::SeqCst) {
        if !shared.paused.load(Ordering::SeqCst) {
            let t = shared.now().max(0) / 10_000;
            unsafe {
                let mut info = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
                let mut pt = POINT::default();
                let _ = GetCursorPos(&mut pt);
                let mut visible = 1;
                let mut kind = 0;
                if GetCursorInfo(&mut info).is_ok() {
                    visible = (info.flags.0 & 1) as i64;
                    kind = cursor_kind(info.hCursor, &known);
                }
                let mut buttons = 0i64;
                if GetAsyncKeyState(0x01) as u16 & 0x8000 != 0 {
                    buttons |= 1;
                }
                if GetAsyncKeyState(0x02) as u16 & 0x8000 != 0 {
                    buttons |= 2;
                }
                if GetAsyncKeyState(0x04) as u16 & 0x8000 != 0 {
                    buttons |= 4;
                }
                let sample = [t, pt.x as i64, pt.y as i64, buttons, kind, visible];
                let changed = last.map(|l| l[1..] != sample[1..]).unwrap_or(true);
                if changed || t - last_emit >= 250 {
                    tele.cursor.push(sample);
                    last = Some(sample);
                    last_emit = t;
                }
                // typing rhythm: when a key goes down, never which one
                for vk in 8..255usize {
                    let down = GetAsyncKeyState(vk as i32) as u16 & 0x8000 != 0;
                    if down && !keys_down[vk] && !(0x01..=0x06).contains(&vk) && !(0x10..=0x12).contains(&vk) {
                        tele.keys.push(t);
                    }
                    keys_down[vk] = down;
                }
                if let Some(h) = hwnd {
                    if let Some(r) = visible_rect(h) {
                        let cur = [r.left, r.top, r.right - r.left, r.bottom - r.top];
                        if cur != last_rect {
                            tele.rects.push([t, cur[0] as i64, cur[1] as i64, cur[2] as i64, cur[3] as i64]);
                            last_rect = cur;
                        }
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    tele
}

// ---------------------------------------------------------------------------------------------------------------------
// Audio

struct AudioSource {
    queue: Arc<Mutex<VecDeque<f32>>>, // interleaved stereo at `rate`
    rate: f64,
    gain: f32,
    pos: f64,
    _stream: cpal::Stream,
}

fn open_source(device: &cpal::Device, loopback: bool, gain: f32) -> Result<AudioSource, String> {
    use cpal::traits::{DeviceTrait, StreamTrait};
    let config = if loopback { device.default_output_config() } else { device.default_input_config() }.map_err(|e| e.to_string())?;
    let channels = config.channels() as usize;
    let rate = config.sample_rate().0 as f64;
    let queue: Arc<Mutex<VecDeque<f32>>> = Arc::new(Mutex::new(VecDeque::new()));
    let q = queue.clone();
    let cap = (rate as usize) * 2; // one second of stereo is the most that is kept
    let push = move |frame: &mut dyn Iterator<Item = f32>| {
        let mut guard = q.lock().unwrap();
        let mut l = None;
        let mut idx = 0;
        let mut right = 0.0f32;
        let mut left = 0.0f32;
        for s in frame {
            if idx == 0 {
                left = s;
                right = s;
                l = Some(());
            } else if idx == 1 {
                right = s;
            }
            idx += 1;
            if idx == channels {
                guard.push_back(left);
                guard.push_back(right);
                idx = 0;
            }
        }
        let _ = l;
        while guard.len() > cap {
            guard.pop_front();
        }
    };
    let err_fn = |_e: cpal::StreamError| {};
    let stream_config: cpal::StreamConfig = config.clone().into();
    let stream = match config.sample_format() {
        cpal::SampleFormat::F32 => {
            let push = push;
            device.build_input_stream(&stream_config, move |data: &[f32], _| push(&mut data.iter().copied()), err_fn, None)
        }
        cpal::SampleFormat::I16 => {
            let push = push;
            device.build_input_stream(&stream_config, move |data: &[i16], _| push(&mut data.iter().map(|v| *v as f32 / 32768.0)), err_fn, None)
        }
        cpal::SampleFormat::I32 => {
            let push = push;
            device.build_input_stream(&stream_config, move |data: &[i32], _| push(&mut data.iter().map(|v| *v as f32 / 2147483648.0)), err_fn, None)
        }
        cpal::SampleFormat::U16 => {
            let push = push;
            device.build_input_stream(&stream_config, move |data: &[u16], _| push(&mut data.iter().map(|v| (*v as f32 - 32768.0) / 32768.0)), err_fn, None)
        }
        other => return Err(format!("formato de audio no soportado: {other:?}")),
    }
    .map_err(|e| e.to_string())?;
    stream.play().map_err(|e| e.to_string())?;
    Ok(AudioSource { queue, rate, gain, pos: 0.0, _stream: stream })
}

/// Pulls `frames` frames at 48 kHz out of a source (linear resampling); silence where it has nothing
fn pull(src: &mut AudioSource, frames: usize, out: &mut [f32]) {
    let ratio = src.rate / RATE as f64;
    let mut q = src.queue.lock().unwrap();
    let mut pos = src.pos;
    for i in 0..frames {
        let idx = pos.floor() as usize;
        if (idx + 1) * 2 + 1 < q.len() {
            let frac = (pos - idx as f64) as f32;
            for c in 0..2 {
                let a = q[idx * 2 + c];
                let b = q[(idx + 1) * 2 + c];
                out[i * 2 + c] += (a + (b - a) * frac) * src.gain;
            }
            pos += ratio;
        }
    }
    let whole = pos.floor() as usize;
    let drop = whole.min(q.len() / 2);
    q.drain(..drop * 2);
    src.pos = pos - drop as f64;
}

fn audio_loop(shared: Arc<Shared>, p: StartParams) {
    use cpal::traits::{DeviceTrait, HostTrait};
    unsafe {
        let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_MULTITHREADED);
    }
    let host = cpal::default_host();
    let mut sources: Vec<AudioSource> = Vec::new();
    if p.mic {
        let device = match &p.mic_device {
            Some(name) if !name.is_empty() => host.input_devices().ok().and_then(|mut it| it.find(|d| d.name().map(|n| &n == name).unwrap_or(false))),
            _ => None,
        }
        .or_else(|| host.default_input_device());
        match device {
            Some(d) => match open_source(&d, false, p.mic_gain) {
                Ok(s) => sources.push(s),
                Err(e) => shared.warnings.lock().unwrap().push(format!("Micrófono: {e}")),
            },
            None => shared.warnings.lock().unwrap().push("No hay micrófono disponible".into()),
        }
    }
    if p.system_audio {
        match host.default_output_device() {
            Some(d) => match open_source(&d, true, p.system_gain) {
                Ok(s) => sources.push(s),
                Err(e) => shared.warnings.lock().unwrap().push(format!("Sonido del sistema: {e}")),
            },
            None => shared.warnings.lock().unwrap().push("No hay salida de audio para capturar".into()),
        }
    }
    let stream_index = shared.audio_stream.lock().unwrap().unwrap_or(1);
    const CHUNK: usize = 960; // 20 ms
    let mut written: i64 = 0; // frames produced
    let mut offset: i64 = 0; // 100 ns the audio clock is ahead of its frame count (after pauses)
    let mut was_paused = false;
    let mut next = Instant::now();
    let mut mix = vec![0f32; CHUNK * 2];
    while !shared.stop.load(Ordering::SeqCst) {
        next += Duration::from_millis(20);
        if shared.paused.load(Ordering::SeqCst) {
            was_paused = true;
            // keep the queues from filling with what happens while paused
            for s in sources.iter_mut() {
                s.queue.lock().unwrap().clear();
                s.pos = 0.0;
            }
            std::thread::sleep(Duration::from_millis(20));
            next = Instant::now();
            continue;
        }
        if was_paused {
            was_paused = false;
            offset = (shared.now() - written * 10_000_000 / RATE as i64).max(0);
        }
        mix.iter_mut().for_each(|v| *v = 0.0);
        for s in sources.iter_mut() {
            pull(s, CHUNK, &mut mix);
        }
        unsafe {
            let bytes = CHUNK * 4;
            if let Ok(buf) = MFCreateMemoryBuffer(bytes as u32) {
                let mut dst: *mut u8 = std::ptr::null_mut();
                if buf.Lock(&mut dst, None, None).is_ok() {
                    let out = std::slice::from_raw_parts_mut(dst as *mut i16, CHUNK * 2);
                    for (o, v) in out.iter_mut().zip(mix.iter()) {
                        *o = (v.clamp(-1.0, 1.0) * 32767.0) as i16;
                    }
                    let _ = buf.Unlock();
                    let _ = buf.SetCurrentLength(bytes as u32);
                    if let Ok(sample) = MFCreateSample() {
                        let _ = sample.AddBuffer(&buf);
                        let _ = sample.SetSampleTime(offset + written * 10_000_000 / RATE as i64);
                        let _ = sample.SetSampleDuration(CHUNK as i64 * 10_000_000 / RATE as i64);
                        let w = shared.writer.lock().unwrap();
                        let _ = w.0.WriteSample(stream_index, &sample);
                    }
                }
            }
        }
        written += CHUNK as i64;
        let now = Instant::now();
        if next > now {
            std::thread::sleep(next - now);
        } else if now - next > Duration::from_millis(200) {
            next = now;
        }
    }
    drop(sources);
}


pub fn list_audio_inputs() -> Vec<(String, bool)> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let host = cpal::default_host();
    let default = host.default_input_device().and_then(|d| d.name().ok());
    host.input_devices().map(|it| it.filter_map(|d| d.name().ok()).map(|n| { let def = Some(&n) == default.as_ref(); (n, def) }).collect()).unwrap_or_default()
}

#[cfg(test)]
mod mirror_measure_tests {
    use super::*;

    #[test]
    fn content_box_skips_black_bars() {
        let (w, h) = (10u32, 6u32);
        let mut px = vec![0u8; (w * h * 4) as usize];
        for y in 1..5 { for x in 3..7 { px[((y * w + x) * 4) as usize] = 200; } }
        // nearly black noise stays a bar
        px[0] = 10;
        assert_eq!(content_box(w, h, &px), Some([3, 1, 7, 5]));
        assert_eq!(content_box(w, h, &vec![0u8; (w * h * 4) as usize]), None);
    }

    /// A black window with a white child at a known place: the measured box must land on the child.
    #[test]
    #[ignore]
    fn measures_child_window_in_client_coordinates() {
        use windows::core::w;
        unsafe extern "system" fn proc(h: HWND, m: u32, wp: windows::Win32::Foundation::WPARAM, lp: LPARAM) -> windows::Win32::Foundation::LRESULT {
            DefWindowProcW(h, m, wp, lp)
        }
        unsafe {
            let class = WNDCLASSW {
                lpfnWndProc: Some(proc),
                hbrBackground: HBRUSH(GetStockObject(BLACK_BRUSH).0),
                lpszClassName: w!("MaquinaMeasureTest"),
                ..Default::default()
            };
            RegisterClassW(&class);
            let parent = CreateWindowExW(Default::default(), w!("MaquinaMeasureTest"), w!("measure"),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE, 200, 200, 640, 520, None, None, None, None).unwrap();
            let _child = CreateWindowExW(Default::default(), w!("STATIC"), w!(""),
                WS_CHILD | WS_VISIBLE | WINDOW_STYLE(0x6 /* SS_WHITERECT */), 130, 70, 200, 300, Some(parent), None, None, None).unwrap();
            let end = Instant::now() + Duration::from_millis(600);
            let mut msg = MSG::default();
            while Instant::now() < end {
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() { let _ = DispatchMessageW(&msg); }
                std::thread::sleep(Duration::from_millis(15));
            }
            let found = window_content_box(parent.0 as isize, RECT { left: 30, top: 20, right: 470, bottom: 440 });
            let _ = DestroyWindow(parent);
            assert_eq!(found.unwrap(), Some([100, 50, 300, 350]));
        }
    }
}
