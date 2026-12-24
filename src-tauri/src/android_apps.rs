//! «Apps Android»: Maquina runs its own Android (the official emulator, without a window, on a device of its own)
//! and shows each app in a Spaces widget. scrcpy opens the app on a virtual display that follows the widget's size,
//! so the app looks like a window of its own rather than a phone in a box.

use crate::android_mirror::{
    close_with_maquina, command, find_adb, find_scrcpy, program_name, scrcpy_supports, sdk_roots, TOOLS_DIR,
};
use crate::mirror_window::{MirrorPlacement, OwnedState};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State, Window};

const AVD: &str = "Maquina";
/// Console port of Maquina's device. Android Studio starts at 5554, so this one does not take its place; ADB still
/// finds it on its own (it scans 5555–5585).
const PORT: &str = "5580";
const SERIAL: &str = "emulator-5580";
/// With no Android widget on screen for this long, the device is put to sleep (saved and closed) to free memory.
const IDLE_OFF: Duration = Duration::from_secs(5 * 60);
const BOOT_LIMIT: Duration = Duration::from_secs(10 * 60);
const SCRCPY_RELEASE: &str = "https://api.github.com/repos/Genymobile/scrcpy/releases/latest";

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Debug)]
#[serde(rename_all = "lowercase")]
enum Power {
    Off,
    Starting,
    Ready,
    Stopping,
}

#[derive(Clone, Serialize)]
pub struct AndroidApp {
    name: String,
    package: String,
    system: bool,
    /// the app's real icon as a data URL (PNG), when Maquina's helper could read it
    icon: Option<String>,
}

#[derive(Default)]
struct SessionLog {
    display: Option<u32>,
    /// size of the picture scrcpy shows (the phone's screen, turned as the phone is)
    frame: Option<(u32, u32)>,
    error: Option<String>,
    /// the last lines scrcpy wrote, to explain a failure that printed no ERROR line
    tail: Vec<String>,
}

struct Session {
    child: Child,
    title: String,
    package: String,
    window_label: String,
    /// started with its own frame, as a floating window
    floating: bool,
    /// An embedded phone opened at compact resolution can return to native resolution when enlarged.
    compact: bool,
    /// what a floating window is called on its title bar and the taskbar (the app's name)
    label: String,
    hwnd: Option<isize>,
    placed: OwnedState,
    log: Arc<Mutex<SessionLog>>,
}

impl Drop for Session {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some(hwnd) = self.hwnd {
            crate::mirror_window::owned::forget(hwnd);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Inner {
    power: Power,
    child: Option<Child>,
    started: Option<Instant>,
    error: Option<String>,
    last_seen: Instant,
    generation: u64,
    sessions: HashMap<String, Session>,
    apps: Option<Vec<AndroidApp>>,
    downloading: bool,
    reaper: bool,
    /// this start has no saved state to resume from (the first one takes minutes, later ones seconds)
    cold: bool,
    /// Maquina's Android folder, known once a widget asked for the status
    home: Option<PathBuf>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            power: Power::Off,
            child: None,
            started: None,
            error: None,
            last_seen: Instant::now(),
            generation: 0,
            sessions: HashMap::new(),
            apps: None,
            downloading: false,
            reaper: false,
            cold: false,
            home: None,
        }
    }
}

#[derive(Default)]
pub struct AndroidApps(Arc<Mutex<Inner>>);

impl AndroidApps {
    /// A Maquina that crashed or was closed by force leaves its Android running, holding gigabytes of memory, and
    /// nothing would close it until an Android widget shows again. So a while after start-up, a device that no widget
    /// (here or in another Maquina) has used meanwhile is saved and closed.
    pub fn watch_orphans(&self, app: &AppHandle) {
        let state = Arc::clone(&self.0);
        let Ok(home) = android_home(app) else { return };
        std::thread::spawn(move || {
            std::thread::sleep(IDLE_OFF + Duration::from_secs(30));
            let unused = {
                let inner = state.lock();
                inner.power == Power::Off && inner.last_seen.elapsed() >= IDLE_OFF
            };
            if !unused || !emulator_running() || !unused_elsewhere(&state, Some(&home)) {
                return;
            }
            if let Some(adb_exe) = find_adb(find_scrcpy().as_deref()) {
                stop_device(&adb_exe, None, Duration::from_secs(40));
            }
        });
    }

    /// Maquina is closing: close the app windows and let the device save itself and shut down. That takes up to half a
    /// minute (and somebody has to close the emulator's crash box, see `stop_device`), so a small process of its own
    /// sees to it (`run_stop`) and Maquina closes at once.
    pub fn shutdown(&self, app: &AppHandle) {
        let (child, on, home) = {
            let Some(mut inner) = self.0.try_lock_for(crate::mirror_window::CLOSING_WAIT) else { return };
            inner.sessions.clear();
            let on = inner.power != Power::Off;
            inner.power = Power::Off;
            (inner.child.take(), on, inner.home.clone())
        };
        // another Maquina (the installed one next to a development build) may be showing it
        let stop = on && unused_elsewhere(&self.0, home.as_deref());
        if !stop {
            return;
        }
        // the terminal host's copy of the program, so an update can replace Maquina's own meanwhile
        let helper = crate::ptyd::data_dir(app).and_then(|dir| crate::ptyd::host_exe_named(&dir, "maquina-host"));
        let handed_over = helper.is_some_and(|exe| crate::ptyd::spawn_detached(&exe, &["--android-stop".as_ref()]).is_ok());
        if !handed_over {
            if let Some(adb_exe) = find_adb(find_scrcpy().as_deref()) {
                stop_device(&adb_exe, child, Duration::from_secs(12));
            }
        }
    }
}

/// `maquina --android-stop`: saves and closes Maquina's device once the app has gone.
pub fn run_stop() -> i32 {
    // only the ones running now: a Maquina opened again meanwhile may start a new one
    let ours = emulator_processes();
    if let Ok(adb_exe) = adb_path() {
        stop_device(&adb_exe, None, Duration::from_secs(40));
    }
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let running = emulator_processes();
        let left: Vec<u32> = ours.iter().filter(|p| running.contains(p)).map(|(pid, _)| *pid).collect();
        if left.is_empty() {
            return 0;
        }
        if Instant::now() >= deadline {
            crate::cli_chat::kill_trees(&left);
            return 1;
        }
        dismiss_crash_boxes();
        std::thread::sleep(Duration::from_millis(500));
    }
}

// ---------------------------------------------------------------- SDK, system image and Maquina's device

struct Image {
    /// Relative to the SDK, with forward slashes and a trailing slash, as the emulator writes it
    sysdir: String,
    api: (u32, u32),
    tag: String,
}

fn abi() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64-v8a"
    } else {
        "x86_64"
    }
}

fn parse_api(name: &str) -> Option<(u32, u32)> {
    let version = name.strip_prefix("android-")?;
    let (major, minor) = version.split_once('.').unwrap_or((version, "0"));
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// Google Play first (apps from the store work), then Google APIs, then plain Android. Images with 16 KB pages are a
/// last resort: many apps built for phones do not run on them yet.
fn tag_rank(tag: &str) -> Option<(u8, u8)> {
    let base = tag.trim_end_matches("_ps16k");
    let rank = match base {
        "google_apis_playstore" => 3,
        "google_apis" => 2,
        "default" => 1,
        _ => return None,
    };
    Some((rank, u8::from(!tag.ends_with("_ps16k"))))
}

fn find_image(sdk: &Path) -> Option<Image> {
    let mut best: Option<((u8, u8, (u32, u32)), Image)> = None;
    for level in std::fs::read_dir(sdk.join("system-images")).ok()?.flatten() {
        let level_name = level.file_name().to_string_lossy().to_string();
        let Some(api) = parse_api(&level_name) else { continue };
        let Ok(tags) = std::fs::read_dir(level.path()) else { continue };
        for tag in tags.flatten() {
            let tag_name = tag.file_name().to_string_lossy().to_string();
            let Some((rank, page)) = tag_rank(&tag_name) else { continue };
            if !tag.path().join(abi()).join("system.img").is_file() {
                continue;
            }
            let score = (rank, page, api);
            if best.as_ref().is_none_or(|(current, _)| score > *current) {
                best = Some((
                    score,
                    Image {
                        sysdir: format!("system-images/{level_name}/{tag_name}/{}/", abi()),
                        api,
                        tag: tag_name,
                    },
                ));
            }
        }
    }
    best.map(|(_, image)| image)
}

fn android_version(api: (u32, u32)) -> String {
    match api.0 {
        37 => "17".into(),
        36 => "16".into(),
        35 => "15".into(),
        34 => "14".into(),
        33 => "13".into(),
        32 => "12L".into(),
        31 => "12".into(),
        30 => "11".into(),
        29 => "10".into(),
        28 => "9".into(),
        level => format!("API {level}"),
    }
}

struct Setup {
    sdk: PathBuf,
    emulator: PathBuf,
    image: Option<Image>,
}

fn find_setup() -> Option<Setup> {
    sdk_roots().into_iter().find_map(|sdk| {
        let emulator = sdk.join("emulator").join(program_name("emulator"));
        emulator.is_file().then(|| Setup {
            image: find_image(&sdk),
            sdk,
            emulator,
        })
    })
}

fn android_home(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("android"))
        .map_err(|err| err.to_string())
}

fn avd_home(app: &AppHandle) -> Result<PathBuf, String> {
    android_home(app).map(|dir| dir.join("avd"))
}

/// The emulator saves the running device here when it closes, and resumes from it in a few seconds
fn saved_state(home: &Path) -> bool {
    home.join(format!("{AVD}.avd")).join("snapshots/default_boot/snapshot.pb").is_file()
}

fn device_config(image: &Image, ram_mb: u64, cores: usize) -> String {
    let play = image.tag.starts_with("google_apis_playstore");
    let display = if play {
        "Google Play"
    } else if image.tag.starts_with("google_apis") {
        "Google APIs"
    } else {
        "Default Android System Image"
    };
    [
        format!("AvdId={AVD}"),
        format!("avd.ini.displayname={AVD}"),
        "avd.ini.encoding=UTF-8".into(),
        format!("PlayStore.enabled={}", if play { "true" } else { "false" }),
        format!("abi.type={}", abi()),
        format!("hw.cpu.arch={}", if abi() == "x86_64" { "x86_64" } else { "arm64" }),
        format!("hw.cpu.ncore={cores}"),
        format!("hw.ramSize={ram_mb}"),
        "vm.heapSize=256".into(),
        "disk.dataPartition.size=8G".into(),
        "hw.lcd.width=720".into(),
        "hw.lcd.height=1520".into(),
        "hw.lcd.density=320".into(),
        "hw.keyboard=yes".into(),
        "hw.mainKeys=no".into(),
        "hw.gpu.enabled=yes".into(),
        "hw.gpu.mode=auto".into(),
        "hw.audioInput=yes".into(),
        "hw.camera.back=none".into(),
        "hw.camera.front=none".into(),
        "hw.sdCard=no".into(),
        "hw.sensors.orientation=yes".into(),
        "fastboot.forceColdBoot=no".into(),
        "showDeviceFrame=no".into(),
        format!("image.sysdir.1={}", image.sysdir),
        format!("tag.id={}", image.tag.trim_end_matches("_ps16k")),
        format!("tag.display={display}"),
        String::new(),
    ]
    .join("\n")
}

/// Writes Maquina's device next to the app's data (Android Studio's own devices are left alone). A device made from
/// another system image is recreated, because its saved data belongs to that image.
fn ensure_device(home: &Path, image: &Image) -> Result<(), String> {
    let dir = home.join(format!("{AVD}.avd"));
    let config = dir.join("config.ini");
    let wanted = format!("image.sysdir.1={}", image.sysdir);
    let current = std::fs::read_to_string(&config).unwrap_or_default();
    if !current.lines().any(|line| line.trim() == wanted) && dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|err| format!("No se pudo renovar el Android de Maquina: {err}"))?;
    }
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    // memory and processors follow the computer (a 16 GB machine reports a little under 16 GiB)
    let mut memory = sysinfo::System::new();
    memory.refresh_memory();
    let ram = match memory.total_memory() / (1024 * 1024 * 1024) {
        15.. => 4096,
        11.. => 3072,
        _ => 2048,
    };
    let cores = std::thread::available_parallelism()
        .map(|n| (n.get() / 2).clamp(2, 6))
        .unwrap_or(2);
    let wanted_config = device_config(image, ram, cores);
    if current != wanted_config {
        std::fs::write(&config, wanted_config).map_err(|err| err.to_string())?;
    }
    let ini = format!(
        "avd.ini.encoding=UTF-8\npath={}\ntarget=android-{}\n",
        dir.to_string_lossy().replace('\\', "/"),
        if image.api.1 == 0 { image.api.0.to_string() } else { format!("{}.{}", image.api.0, image.api.1) }
    );
    std::fs::write(home.join(format!("{AVD}.ini")), ini).map_err(|err| err.to_string())
}

// ---------------------------------------------------------------- ADB

struct Output {
    ok: bool,
    text: String,
}

/// Runs ADB (or scrcpy) with a deadline, reading stdout and stderr together.
fn run(program: &Path, args: &[&str], adb: Option<&Path>, limit: Duration) -> Result<Output, String> {
    let mut process = command(program);
    if let Some(adb) = adb {
        process.env("ADB", adb);
    }
    let mut child = process
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("No se pudo ejecutar {}: {err}", program.display()))?;
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut text = String::new();
            if let Some(pipe) = pipe {
                let _ = pipe.take(4 * 1024 * 1024).read_to_string(&mut text);
            }
            text
        })
    };
    let out = read(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err = read(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    #[cfg(windows)]
    let status = {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{Foundation::{HANDLE, WAIT_OBJECT_0}, System::Threading::WaitForSingleObject};
        let handle = HANDLE(child.as_raw_handle());
        if unsafe { WaitForSingleObject(handle, limit.as_millis().min(u32::MAX as u128 - 1) as u32) } != WAIT_OBJECT_0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Android no respondió a tiempo.".into());
        }
        child.wait().map_err(|err| err.to_string())?
    };
    #[cfg(not(windows))]
    let deadline = Instant::now() + limit;
    #[cfg(not(windows))]
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Android no respondió a tiempo.".into());
            }
        }
    };
    let mut text = out.join().unwrap_or_default();
    text.push_str(&err.join().unwrap_or_default());
    Ok(Output {
        ok: status.success(),
        text: text.replace('\r', ""),
    })
}

fn adb_path() -> Result<PathBuf, String> {
    find_adb(find_scrcpy().as_deref())
        .ok_or_else(|| "No se encontró ADB. Instala las herramientas de Android (Android Studio).".to_string())
}

fn adb(adb: &Path, args: &[&str], limit: Duration) -> Result<Output, String> {
    let mut full = vec!["-s", SERIAL];
    full.extend_from_slice(args);
    run(adb, &full, None, limit)
}

fn device_state(adb_exe: &Path) -> Option<String> {
    let out = run(adb_exe, &["devices"], None, Duration::from_secs(15)).ok()?;
    out.text.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        (parts.next()? == SERIAL).then(|| parts.next().unwrap_or("").to_string())
    })
}

/// Maquina's device is already running (maybe still too early for ADB to list it). Starting it a second time is
/// refused by the emulator, and the refused copy closes the one that was running.
/// Read command lines only for candidate executables; opening every Windows process slows the warm start.
fn with_command_lines(system: &mut sysinfo::System, prefixes: &[&str]) {
    system.refresh_processes_specifics(sysinfo::ProcessesToUpdate::All, true, sysinfo::ProcessRefreshKind::nothing());
    let candidates: Vec<_> = system.processes().iter().filter_map(|(pid, proc)| {
        let name = proc.name().to_string_lossy().to_ascii_lowercase();
        prefixes.iter().any(|prefix| name.starts_with(prefix)).then_some(*pid)
    }).collect();
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&candidates),
        true,
        sysinfo::ProcessRefreshKind::nothing().with_cmd(sysinfo::UpdateKind::OnlyIfNotSet),
    );
}

fn emulator_running() -> bool {
    !emulator_processes().is_empty()
}

/// The processes of Maquina's emulator (the launcher and the virtual machine itself), whoever started them.
fn emulator_processes() -> Vec<(u32, String)> {
    let mut system = sysinfo::System::new();
    with_command_lines(&mut system, &["qemu-system", "emulator"]);
    system
        .processes()
        .iter()
        .filter_map(|(pid, process)| {
            let name = process.name().to_string_lossy().to_lowercase();
            if !name.starts_with("qemu-system") && !name.starts_with("emulator") {
                return None;
            }
            let args: Vec<String> = process.cmd().iter().map(|arg| arg.to_string_lossy().to_string()).collect();
            (args.windows(2).any(|pair| pair[0] == "-avd" && pair[1] == AVD)
                && args.windows(2).any(|pair| pair[0] == "-port" && pair[1] == PORT))
            .then(|| (pid.as_u32(), name))
        })
        .collect()
}

/// The virtual machine has no window, so Windows may count it as background work and run it slowly to save power
/// (on battery, or in a balanced power plan). Android is what the user is looking at: it runs at full speed.
#[cfg(windows)]
fn run_at_full_speed() {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, ProcessPowerThrottling, SetProcessInformation, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
        PROCESS_POWER_THROTTLING_STATE, PROCESS_SET_INFORMATION,
    };
    for (pid, name) in emulator_processes() {
        if !name.starts_with("qemu-system") {
            continue;
        }
        let Ok(handle) = (unsafe { OpenProcess(PROCESS_SET_INFORMATION, false, pid) }) else { continue };
        let throttling = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            // these two decided by Maquina instead of Windows: never slowed down
            ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
            StateMask: 0,
        };
        unsafe {
            let _ = SetProcessInformation(
                handle,
                ProcessPowerThrottling,
                &throttling as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
            );
            let _ = CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
fn run_at_full_speed() {}

fn booted(adb_exe: &Path) -> bool {
    adb(adb_exe, &["shell", "getprop", "sys.boot_completed"], Duration::from_secs(8))
        .is_ok_and(|out| out.ok && out.text.trim() == "1")
}

// ---------------------------------------------------------------- several Maquinas, one Android

/// Each running Maquina that shows Android touches a file named after its process here. The installed Maquina and a
/// development build share the device: neither may put it to sleep, or close it on exit, while the other uses it.
fn leases(home: &Path) -> PathBuf {
    home.join("in-use")
}

fn touch_lease(home: &Path) {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    {
        let mut last = LAST.lock();
        if last.is_some_and(|at| at.elapsed() < Duration::from_secs(10)) {
            return;
        }
        *last = Some(Instant::now());
    }
    let dir = leases(home);
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join(std::process::id().to_string()), b"");
}

/// Another Maquina showed Android recently (and is still running).
fn others_using(home: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(leases(home)) else { return false };
    let own = std::process::id();
    let mut system: Option<sysinfo::System> = None;
    let mut found = false;
    for entry in entries.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<u32>().ok()) else { continue };
        if pid == own {
            continue;
        }
        let age = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|at| at.elapsed().ok())
            .unwrap_or(Duration::MAX);
        let alive = age < IDLE_OFF
            && system
                .get_or_insert_with(|| {
                    let mut system = sysinfo::System::new();
                    system.refresh_processes(sysinfo::ProcessesToUpdate::All, false);
                    system
                })
                .process(sysinfo::Pid::from_u32(pid))
                .is_some();
        if alive {
            found = true;
        } else if age > IDLE_OFF {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    found
}

/// Some other program shows Maquina's Android right now: a scrcpy that is not one of this Maquina's windows (an
/// older Maquina, which writes no lease, shows it this way).
fn shown_elsewhere(state: &Arc<Mutex<Inner>>) -> bool {
    let own: HashSet<u32> = state.lock().sessions.values().map(|session| session.child.id()).collect();
    let mut system = sysinfo::System::new();
    with_command_lines(&mut system, &["scrcpy"]);
    system.processes().iter().any(|(pid, process)| {
        process.name().to_string_lossy().to_lowercase().starts_with("scrcpy")
            && !own.contains(&pid.as_u32())
            && process.cmd().iter().any(|arg| arg.to_string_lossy() == SERIAL)
    })
}

/// Nobody else needs the device: it may be put to sleep.
fn unused_elsewhere(state: &Arc<Mutex<Inner>>, home: Option<&Path>) -> bool {
    !home.is_some_and(others_using) && !shown_elsewhere(state)
}

// ---------------------------------------------------------------- power

fn start_reaper(state: &Arc<Mutex<Inner>>) {
    let mut inner = state.lock();
    if inner.reaper {
        return;
    }
    inner.reaper = true;
    let state = Arc::clone(state);
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(15));
        let (idle, home) = {
            let inner = state.lock();
            (
                matches!(inner.power, Power::Ready | Power::Starting) && inner.last_seen.elapsed() > IDLE_OFF,
                inner.home.clone(),
            )
        };
        if idle && unused_elsewhere(&state, home.as_deref()) {
            power_off(&state);
        }
    });
}

fn power_on(app: &AppHandle, state: &Arc<Mutex<Inner>>) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("Las apps de Android en Maquina requieren Windows.".into());
    }
    // claim the start first, so two widgets opening at once do not start two devices
    let generation = {
        let mut inner = state.lock();
        inner.last_seen = Instant::now();
        match inner.power {
            Power::Starting | Power::Ready => return Ok(()),
            Power::Stopping => return Err("Android se está apagando. Espera unos segundos.".into()),
            Power::Off => {}
        }
        inner.power = Power::Starting;
        inner.started = Some(Instant::now());
        inner.error = None;
        inner.apps = None;
        inner.generation += 1;
        inner.generation
    };
    match launch(app, state, generation) {
        Ok(()) => Ok(()),
        Err(error) => {
            let mut inner = state.lock();
            if inner.generation == generation {
                inner.power = Power::Off;
                inner.started = None;
                inner.error = Some(error.clone());
            }
            Err(error)
        }
    }
}

/// The computer's graphics card first: without a window the emulator would otherwise draw everything with the
/// processor (SwiftShader), which makes apps slow. If the card's driver cannot run it, software drawing is the
/// fallback.
const GPU_MODES: [&str; 2] = ["host", "swiftshader_indirect"];

fn launch(app: &AppHandle, state: &Arc<Mutex<Inner>>, generation: u64) -> Result<(), String> {
    launch_with(app, state, generation, 0)
}

fn launch_with(app: &AppHandle, state: &Arc<Mutex<Inner>>, generation: u64, gpu: usize) -> Result<(), String> {
    let setup = find_setup().ok_or("No se encontró el emulador de Android.")?;
    let image = setup.image.as_ref().ok_or("No hay ninguna imagen de Android instalada.")?;
    let adb_exe = adb_path()?;
    let home = avd_home(app)?;
    std::fs::create_dir_all(&home).map_err(|err| err.to_string())?;
    ensure_device(&home, image)?;
    start_reaper(state);
    state.lock().cold = !saved_state(&home);

    let log_path = android_home(app)?.join("emulator.log");
    // A device left running by an earlier Maquina (or a restart in development) is taken over, not started twice.
    if device_state(&adb_exe).is_none() && !emulator_running() {
        let log = std::fs::File::create(&log_path).map_err(|err| err.to_string())?;
        let log_err = log.try_clone().map_err(|err| err.to_string())?;
        let child = command(&setup.emulator)
            .env("ANDROID_AVD_HOME", &home)
            .env("ANDROID_SDK_ROOT", &setup.sdk)
            .env("ANDROID_HOME", &setup.sdk)
            // Without Vulkan in Android, apps draw with OpenGL on the same graphics card. With it, a running app such
            // as Chrome stops the emulator from saving its state, and every start became a cold boot (~45 s or
            // minutes instead of seconds).
            .args(["-avd", AVD, "-port", PORT, "-no-window", "-no-boot-anim", "-gpu", GPU_MODES[gpu], "-feature", "-Vulkan"])
            .stdout(log)
            .stderr(log_err)
            .spawn()
            .map_err(|err| format!("No se pudo iniciar el emulador de Android: {err}"))?;
        let mut inner = state.lock();
        if inner.generation != generation {
            drop(inner);
            let mut child = child;
            let _ = child.kill();
            return Ok(());
        }
        inner.child = Some(child);
    }
    let state = Arc::clone(state);
    let app = app.clone();
    std::thread::spawn(move || {
        let started = Instant::now();
        let mut sped_up = false;
        loop {
            // a start from the saved state takes a few seconds: look often, so the phone shows the moment it is up
            std::thread::sleep(Duration::from_millis(if started.elapsed() < Duration::from_secs(30) { 400 } else { 1500 }));
            // the virtual machine starts a moment after the launcher: full speed for the start itself, too
            if !sped_up && started.elapsed() > Duration::from_secs(1) {
                run_at_full_speed();
                sped_up = true;
            }
            {
                let mut inner = state.lock();
                if inner.generation != generation || inner.power != Power::Starting {
                    return;
                }
                let exited = inner.child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))));
                if exited && gpu + 1 < GPU_MODES.len() && started.elapsed() < Duration::from_secs(90) {
                    inner.child = None;
                    drop(inner);
                    if let Err(error) = launch_with(&app, &state, generation, gpu + 1) {
                        let mut inner = state.lock();
                        inner.power = Power::Off;
                        inner.started = None;
                        inner.error = Some(error);
                    }
                    return;
                }
                if exited {
                    inner.child = None;
                    inner.power = Power::Off;
                    inner.started = None;
                    inner.error = Some(format!(
                        "El Android se cerró mientras arrancaba. Detalles en {}",
                        log_path.display()
                    ));
                    return;
                }
            }
            if booted(&adb_exe) {
                run_at_full_speed();
                // The navigation overlay survives Quick Boot. Let scrcpy use the guest immediately on resume.
                let cold = state.lock().cold;
                if cold {
                    prepare(&adb_exe);
                }
                let mut inner = state.lock();
                if inner.generation == generation && inner.power == Power::Starting {
                    inner.power = Power::Ready;
                    drop(inner);
                    use tauri::Emitter;
                    let _ = app.emit("android-apps-ready", ());
                }
                return;
            }
            if started.elapsed() > BOOT_LIMIT {
                state.lock().error = Some("Android tardó demasiado en arrancar.".into());
                power_off(&state);
                return;
            }
        }
    });
    Ok(())
}

/// Set up the classic Back/Home/Recents buttons on the first boot.
fn prepare(adb_exe: &Path) {
    let _ = adb(
        adb_exe,
        &["shell", "cmd", "overlay", "enable-exclusive", "--category", "com.android.internal.systemui.navbar.threebutton"],
        Duration::from_secs(15),
    );
}

fn mark_closed(inner: &mut Inner) {
    inner.child = None;
    inner.power = Power::Off;
    inner.started = None;
    inner.sessions.clear();
    inner.apps = None;
    inner.error = Some("Android se cerró. Vuelve a encenderlo.".into());
}

/// Notices a device that closed on its own (crash, closed from outside) so the widgets offer to start it again.
fn check_alive(state: &Arc<Mutex<Inner>>) {
    {
        let mut inner = state.lock();
        if inner.power != Power::Ready {
            return;
        }
        if let Some(child) = inner.child.as_mut() {
            if matches!(child.try_wait(), Ok(Some(_))) {
                mark_closed(&mut inner);
            }
            return;
        }
    }
    // a device taken over from an earlier Maquina has no process handle here: ask ADB
    let gone = adb_path().ok().and_then(|adb_exe| device_state(&adb_exe)).is_none() && !emulator_running();
    let mut inner = state.lock();
    if gone && inner.power == Power::Ready && inner.child.is_none() {
        mark_closed(&mut inner);
    }
}

/// Saves the device (so the next start takes seconds) and closes it.
fn power_off(state: &Arc<Mutex<Inner>>) {
    let child = {
        let mut inner = state.lock();
        if matches!(inner.power, Power::Off | Power::Stopping) {
            return;
        }
        inner.power = Power::Stopping;
        inner.sessions.clear();
        inner.apps = None;
        inner.generation += 1;
        inner.child.take()
    };
    let state = Arc::clone(state);
    std::thread::spawn(move || {
        match adb_path() {
            Ok(adb_exe) => stop_device(&adb_exe, child, Duration::from_secs(40)),
            Err(_) => {
                if let Some(mut child) = child {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
        let mut inner = state.lock();
        if inner.power == Power::Stopping {
            inner.power = Power::Off;
            inner.started = None;
        }
    });
}

/// Asks the device to save itself and close, and waits for it (at most `limit`, then it is closed by force).
///
/// The emulator (36.x, Windows) crashes right after it has saved the device. The saved state is fine (the next start
/// resumes from it), but where Windows Error Reporting is off, Windows puts a «qemu-system… Excepción con error
/// inmediato» box on the user's screen. Nothing on Maquina's side prevents the crash (not even closing the emulator
/// the moment it has saved: it crashes within milliseconds), so Maquina closes that box.
fn stop_device(adb_exe: &Path, mut child: Option<Child>, limit: Duration) {
    let _ = adb(adb_exe, &["emu", "kill"], Duration::from_secs(15));
    let deadline = Instant::now() + limit;
    let mut asked = Instant::now();
    while Instant::now() < deadline {
        dismiss_crash_boxes();
        let gone = match child.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(Some(_))),
            // a device taken over has no process handle here: wait for ADB to stop listing it
            None if asked.elapsed() >= Duration::from_millis(500) => {
                asked = Instant::now();
                device_state(adb_exe).is_none()
            }
            None => false,
        };
        if gone {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if let Some(mut child) = child {
        if !matches!(child.try_wait(), Ok(Some(_))) {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    // the box shows up a moment after the process is gone
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        dismiss_crash_boxes();
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(windows)]
fn dismiss_crash_boxes() {
    use windows::core::BOOL;
    use windows::Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        UI::WindowsAndMessaging::{EnumWindows, GetWindowTextW, IsWindowVisible, PostMessageW, WM_CLOSE},
    };
    unsafe extern "system" fn each(hwnd: HWND, _: LPARAM) -> BOOL {
        if IsWindowVisible(hwnd).as_bool() {
            let mut buf = [0u16; 128];
            let len = GetWindowTextW(hwnd, &mut buf) as usize;
            let title = String::from_utf16_lossy(&buf[..len]);
            // Windows titles it "<program> - <what happened>"; the emulator itself never has a window here
            if title.starts_with("qemu-system-") && title.contains(" - ") {
                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
        BOOL(1)
    }
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(0));
    }
}

#[cfg(not(windows))]
fn dismiss_crash_boxes() {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppsStatus {
    supported: bool,
    emulator: bool,
    image: Option<String>,
    scrcpy: bool,
    downloading: bool,
    power: Power,
    first_boot: bool,
    seconds: u64,
    error: Option<String>,
}

#[tauri::command]
pub async fn android_apps_status(app: AppHandle, state: State<'_, AndroidApps>) -> Result<AppsStatus, String> {
    let shared = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let setup = find_setup();
        let saved = avd_home(&app).map(|home| saved_state(&home)).unwrap_or(false);
        if let Ok(home) = android_home(&app) {
            touch_lease(&home);
            shared.lock().home.get_or_insert(home);
        }
        let image = setup.as_ref().and_then(|s| s.image.as_ref()).map(|image| {
            let store = if image.tag.starts_with("google_apis_playstore") { " · Google Play" } else { "" };
            format!("Android {}{store}", android_version(image.api))
        });
        let scrcpy = find_scrcpy().is_some();
        check_alive(&shared);
        let mut inner = shared.lock();
        inner.last_seen = Instant::now();
        Ok(AppsStatus {
            supported: cfg!(windows),
            emulator: setup.is_some(),
            image,
            scrcpy,
            downloading: inner.downloading,
            power: inner.power,
            first_boot: if inner.power == Power::Starting { inner.cold } else { !saved },
            seconds: inner.started.map(|at| at.elapsed().as_secs()).unwrap_or(0),
            error: inner.error.clone(),
        })
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn android_apps_power_on(app: AppHandle, state: State<'_, AndroidApps>) -> Result<(), String> {
    let shared = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || power_on(&app, &shared))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn android_apps_power_off(state: State<'_, AndroidApps>) -> Result<(), String> {
    power_off(&state.0);
    Ok(())
}

// ---------------------------------------------------------------- apps

fn ready_adb(state: &Arc<Mutex<Inner>>) -> Result<PathBuf, String> {
    if state.lock().power != Power::Ready {
        return Err("Android todavía no está listo.".into());
    }
    adb_path()
}

fn valid_package(package: &str) -> bool {
    package.len() <= 200
        && package.contains('.')
        && package.split('.').all(|part| {
            part.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

/// `scrcpy --list-apps` lines: ` * Name   com.package` (system) or ` - Name   com.package` (installed by the user)
fn parse_app_list(text: &str) -> Vec<AndroidApp> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim_start();
            let system = match line.chars().next()? {
                '*' => true,
                '-' => false,
                _ => return None,
            };
            let rest = line[1..].trim();
            let (name, package) = rest.rsplit_once(char::is_whitespace)?;
            let package = package.trim();
            valid_package(package).then(|| AndroidApp {
                name: name.trim().to_string(),
                package: package.to_string(),
                system,
                icon: None,
            })
        })
        .collect()
}

/// Packages with an icon in the launcher (`com.app/.Activity` lines)
fn parse_launchable(text: &str) -> HashSet<String> {
    text.lines()
        .filter_map(|line| line.trim().split_once('/').map(|(package, _)| package.to_string()))
        .filter(|package| valid_package(package))
        .collect()
}

/// Maquina's own helper (src-tauri/android-helper, built by scripts/buildAndroidHelper.mjs): it runs inside Android
/// and asks Android itself for each launcher app's name and icon.
const HELPER: &[u8] = include_bytes!("../android-helper/maquina-apps.dex");
const HELPER_PATH: &str = "/data/local/tmp/maquina-apps.dex";

fn push_helper(adb_exe: &Path) -> Result<(), String> {
    let local = std::env::temp_dir().join(format!("maquina-apps-{}.dex", HELPER.len()));
    if std::fs::read(&local).ok().as_deref() != Some(HELPER) {
        std::fs::write(&local, HELPER).map_err(|err| err.to_string())?;
    }
    let out = adb(adb_exe, &["push", "--sync", &local.to_string_lossy(), HELPER_PATH], Duration::from_secs(20))?;
    if out.ok { Ok(()) } else { Err("No se pudo preparar el ayudante de Maquina en Android.".into()) }
}

/// Helper lines: `package \t system(0/1) \t updated \t name \t icon PNG in base64`
fn parse_helper(text: &str) -> Vec<AndroidApp> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.trim_end_matches('\r').splitn(5, '\t');
            let package = fields.next()?.trim();
            let system = fields.next()? == "1";
            let _updated = fields.next()?;
            let name = fields.next()?.trim();
            let icon = fields.next().unwrap_or("").trim();
            let icon_ok = !icon.is_empty() && icon.bytes().all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c));
            valid_package(package).then(|| AndroidApp {
                name: if name.is_empty() { package.to_string() } else { name.to_string() },
                package: package.to_string(),
                system,
                icon: icon_ok.then(|| format!("data:image/png;base64,{icon}")),
            })
        })
        .collect()
}

fn helper_apps(adb_exe: &Path) -> Result<Vec<AndroidApp>, String> {
    push_helper(adb_exe)?;
    let out = adb(
        adb_exe,
        &["shell", &format!("CLASSPATH={HELPER_PATH} app_process / dev.maquina.android.Apps 128")],
        Duration::from_secs(40),
    )?;
    let apps = parse_helper(&out.text);
    if apps.is_empty() { Err("El ayudante de Maquina no devolvió apps.".into()) } else { Ok(apps) }
}

fn list_apps(adb_exe: &Path) -> Result<Vec<AndroidApp>, String> {
    if let Ok(mut apps) = helper_apps(adb_exe) {
        apps.sort_by(|a, b| a.system.cmp(&b.system).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        return Ok(apps);
    }
    let scrcpy = find_scrcpy().ok_or("Falta scrcpy.")?;
    let listed = run(&scrcpy, &["--serial", SERIAL, "--list-apps"], Some(adb_exe), Duration::from_secs(60))?;
    let mut apps = parse_app_list(&listed.text);
    if apps.is_empty() && !listed.ok {
        return Err("No se pudo leer la lista de apps de Android.".into());
    }
    let launcher = adb(
        adb_exe,
        &[
            "shell", "cmd", "package", "query-activities", "--brief", "-a", "android.intent.action.MAIN", "-c",
            "android.intent.category.LAUNCHER",
        ],
        Duration::from_secs(20),
    )
    .map(|out| parse_launchable(&out.text))
    .unwrap_or_default();
    if !launcher.is_empty() {
        apps.retain(|app| launcher.contains(&app.package));
    }
    apps.sort_by(|a, b| a.system.cmp(&b.system).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(apps)
}

#[tauri::command]
pub async fn android_apps_list(state: State<'_, AndroidApps>, refresh: Option<bool>) -> Result<Vec<AndroidApp>, String> {
    let shared = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        if refresh != Some(true) {
            if let Some(apps) = shared.lock().apps.clone() {
                return Ok(apps);
            }
        }
        let adb_exe = ready_adb(&shared)?;
        let apps = list_apps(&adb_exe)?;
        shared.lock().apps = Some(apps.clone());
        Ok(apps)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn third_party(adb_exe: &Path) -> HashSet<String> {
    adb(adb_exe, &["shell", "pm", "list", "packages", "-3"], Duration::from_secs(20))
        .map(|out| {
            out.text
                .lines()
                .filter_map(|line| line.trim().strip_prefix("package:").map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn install_error(text: &str) -> String {
    let code = text
        .split(|c: char| c == '[' || c == ']' || c.is_whitespace() || c == ':')
        .find(|part| part.starts_with("INSTALL_"))
        .unwrap_or("");
    let reason = match code {
        "INSTALL_FAILED_NO_MATCHING_ABIS" => "Esta app no es compatible con el procesador del Android de Maquina.",
        "INSTALL_FAILED_UPDATE_INCOMPATIBLE" => "Ya hay otra versión de esta app firmada por otro autor. Desinstálala primero.",
        "INSTALL_FAILED_VERSION_DOWNGRADE" => "Ya hay instalada una versión más nueva de esta app.",
        "INSTALL_FAILED_INSUFFICIENT_STORAGE" => "No queda espacio en el Android de Maquina.",
        "INSTALL_FAILED_OLDER_SDK" => "Esta app necesita un Android más nuevo.",
        "INSTALL_FAILED_MISSING_SPLIT" => "Faltan partes de esta app. Usa el archivo .xapk o .apks completo.",
        code if code.starts_with("INSTALL_PARSE_FAILED") => "El archivo no es un APK válido o está dañado.",
        _ => "",
    };
    if !reason.is_empty() {
        return reason.into();
    }
    let detail = text.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("").trim();
    format!("No se pudo instalar la app. {}", detail.chars().take(240).collect::<String>())
}

const MAX_BUNDLE_BYTES: u64 = 6 * 1024 * 1024 * 1024;

/// `.xapk` / `.apks` are zips with the app split in several APKs (and sometimes game data under Android/obb).
fn unpack_bundle(bundle: &Path, dest: &Path) -> Result<(Vec<PathBuf>, Option<PathBuf>), String> {
    let file = std::fs::File::open(bundle).map_err(|err| err.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| "El paquete no es un .xapk/.apks válido.".to_string())?;
    let mut apks = Vec::new();
    let mut obb = None;
    let mut written = 0u64;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|err| err.to_string())?;
        let Some(relative) = entry.enclosed_name() else { continue };
        let name = relative.to_string_lossy().replace('\\', "/");
        let is_apk = !name.contains('/') && name.to_lowercase().ends_with(".apk");
        let is_obb = name.starts_with("Android/obb/") && !entry.is_dir();
        if !is_apk && !is_obb {
            continue;
        }
        let out = dest.join(&relative);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
        }
        let mut target = std::fs::File::create(&out).map_err(|err| err.to_string())?;
        let copied = std::io::copy(&mut (&mut entry).take(MAX_BUNDLE_BYTES - written + 1), &mut target)
            .map_err(|err| err.to_string())?;
        written += copied;
        if written > MAX_BUNDLE_BYTES {
            return Err("El paquete es demasiado grande.".into());
        }
        if is_apk {
            apks.push(out);
        } else {
            obb = Some(dest.join("Android/obb"));
        }
    }
    if apks.is_empty() {
        return Err("El paquete no contiene ninguna app (.apk).".into());
    }
    Ok((apks, obb))
}

fn install(app: &AppHandle, adb_exe: &Path, path: &Path) -> Result<Option<String>, String> {
    let extension = path
        .extension()
        .map(|ext| ext.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if !path.is_absolute() || !path.is_file() {
        return Err("No se encontró el archivo.".into());
    }
    let before = third_party(adb_exe);
    let limit = Duration::from_secs(15 * 60);
    let out = match extension.as_str() {
        "apk" => adb(adb_exe, &["install", "-r", &path.to_string_lossy()], limit)?,
        "xapk" | "apks" => {
            let temp = android_home(app)?.join(format!("install-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(&temp).map_err(|err| err.to_string())?;
            let result = (|| {
                let (apks, obb) = unpack_bundle(path, &temp)?;
                let files: Vec<String> = apks.iter().map(|p| p.to_string_lossy().to_string()).collect();
                let mut args = vec!["install-multiple", "-r"];
                args.extend(files.iter().map(String::as_str));
                let out = adb(adb_exe, &args, limit)?;
                if out.ok {
                    if let Some(obb) = obb {
                        let _ = adb(adb_exe, &["push", &obb.to_string_lossy(), "/sdcard/Android/"], limit);
                    }
                }
                Ok::<_, String>(out)
            })();
            let _ = std::fs::remove_dir_all(&temp);
            result?
        }
        _ => return Err("Elige un archivo .apk, .xapk o .apks.".into()),
    };
    if !out.ok || !out.text.contains("Success") {
        return Err(install_error(&out.text));
    }
    let after = third_party(adb_exe);
    Ok(after.difference(&before).next().cloned())
}

#[tauri::command]
pub async fn android_apps_install(
    app: AppHandle,
    state: State<'_, AndroidApps>,
    path: String,
) -> Result<Option<String>, String> {
    let shared = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let adb_exe = ready_adb(&shared)?;
        let installed = install(&app, &adb_exe, Path::new(&path));
        shared.lock().apps = None;
        installed
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn android_apps_uninstall(state: State<'_, AndroidApps>, package: String) -> Result<(), String> {
    if !valid_package(&package) {
        return Err("App no válida.".into());
    }
    let shared = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let adb_exe = ready_adb(&shared)?;
        let out = adb(&adb_exe, &["uninstall", &package], Duration::from_secs(60))?;
        shared.lock().apps = None;
        if out.ok && out.text.contains("Success") {
            Ok(())
        } else {
            Err("No se pudo desinstalar la app.".into())
        }
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn android_apps_pick(window: Window) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().ok().map(|hwnd| hwnd.0 as isize);
        tauri::async_runtime::spawn_blocking(move || picker::pick(owner))
            .await
            .map_err(|err| err.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("Las apps de Android en Maquina requieren Windows.".into())
    }
}

#[cfg(windows)]
mod picker {
    use windows::{
        core::{w, HRESULT},
        Win32::{
            Foundation::HWND,
            System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED},
            UI::Shell::{
                Common::COMDLG_FILTERSPEC, FileOpenDialog, IFileOpenDialog, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM,
                SIGDN_FILESYSPATH,
            },
        },
    };

    pub(super) fn pick(owner: Option<isize>) -> Result<Option<String>, String> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(|err| err.to_string())?;
        let result = (|| unsafe {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            dialog.SetOptions(dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST)?;
            dialog.SetTitle(w!("Instalar una app de Android"))?;
            dialog.SetFileTypes(&[COMDLG_FILTERSPEC {
                pszName: w!("Apps de Android"),
                pszSpec: w!("*.apk;*.xapk;*.apks"),
            }])?;
            if let Err(err) = dialog.Show(owner.map(|raw| HWND(raw as *mut _))) {
                if err.code() == HRESULT(0x800704C7u32 as i32) {
                    return Ok(None);
                }
                return Err(err);
            }
            let path = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let value = path.to_string();
            CoTaskMemFree(Some(path.0.cast()));
            value.map(Some).map_err(windows::core::Error::from)
        })();
        unsafe { CoUninitialize() };
        result.map_err(|err| format!("No se pudo elegir el archivo: {err}"))
    }
}

// ---------------------------------------------------------------- app windows (scrcpy)

/// Reads scrcpy's output: the virtual display it made (for the Back button) and the last error, if it fails.
fn watch_output(pipe: impl Read + Send + 'static, log: Arc<Mutex<SessionLog>>) {
    std::thread::spawn(move || {
        for line in BufReader::new(pipe).lines().map_while(Result::ok) {
            let line = line.trim().to_string();
            if line.is_empty() {
                continue;
            }
            let mut log = log.lock();
            if let Some(rest) = line.split("(id=").nth(1).filter(|_| line.contains("New display")) {
                log.display = rest.trim_end_matches(')').parse().ok();
            } else if line.contains("Texture") || line.contains("texture") {
                if let Some(frame) = parse_frame(&line) {
                    log.frame = Some(frame);
                }
            } else if line.contains("ERROR") {
                log.error = Some(line.split("ERROR:").nth(1).unwrap_or(&line).trim().to_string());
            }
            log.tail.push(line);
            if log.tail.len() > 12 {
                log.tail.remove(0);
            }
        }
    });
}

/// `INFO: Texture (D3D11VA): 720x1520` -> (720, 1520)
fn parse_frame(line: &str) -> Option<(u32, u32)> {
    let size = line.rsplit(' ').next()?.trim();
    let (w, h) = size.split_once('x')?;
    let (w, h) = (w.parse().ok()?, h.parse().ok()?);
    (w > 0 && h > 0 && w <= 16384 && h <= 16384).then_some((w, h))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn android_apps_open(
    window: Window,
    state: State<'_, AndroidApps>,
    owner: String,
    package: String,
    x: Option<f64>,
    y: Option<f64>,
    width: f64,
    height: f64,
    zoom: f64,
    floating: Option<bool>,
    name: Option<String>,
) -> Result<(), String> {
    if owner.is_empty() || owner.len() > 128 || (!package.is_empty() && !valid_package(&package)) {
        return Err("App de Android no válida.".into());
    }
    let floating = floating == Some(true);
    let shared = Arc::clone(&state.0);
    let adb_exe = ready_adb(&shared)?;
    let scrcpy = find_scrcpy().ok_or("Falta scrcpy.")?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let zoom = if zoom.is_finite() && zoom > 0.2 { zoom } else { 1.0 };
    // one CSS pixel of the widget is one Android dp, so apps look the size of the rest of Maquina
    let px = |value: f64| (((value * scale).round() as u32).clamp(240, 4096) / 2) * 2;
    let dpi = ((160.0 * scale * zoom).round() as u32).clamp(100, 640);
    let title = format!("Maquina · App Android · {}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let mut args = vec![
        "--serial".to_string(),
        SERIAL.into(),
        "--window-title".into(),
        title.clone(),
        "--no-audio".into(),
        "--max-fps".into(),
        "60".into(),
    ];
    let compact = package.is_empty() && !floating && width > 0.0 && height > 0.0
        && px(width).max(px(height)) <= 900;
    if compact {
        args.push("--max-size=1024".into());
    }
    if !floating {
        args.push("--window-borderless".into());
    }
    // the bars around the phone are black like the widget (newer scrcpy paints them dark gray)
    if scrcpy_supports(&scrcpy, "--background-color") {
        args.push("--background-color=#000000".into());
    }
    // the window appears right where the widget is, instead of somewhere on the screen for a moment
    if let (Some(x), Some(y), Ok(origin)) = (x, y, window.inner_position()) {
        if x.is_finite() && y.is_finite() {
            args.push(format!("--window-x={}", origin.x + (x * scale).round() as i32));
            args.push(format!("--window-y={}", origin.y + (y * scale).round() as i32));
            // the widget's size (a floating phone would otherwise open taller than the screen); an app on its own
            // display gets it from --new-display instead (scrcpy refuses both)
            if package.is_empty() {
                args.push(format!("--window-width={}", px(width)));
                args.push(format!("--window-height={}", px(height)));
            }
        }
    }
    if !package.is_empty() {
        args.extend([
            format!("--new-display={}x{}/{dpi}", px(width), px(height)),
            "--flex-display".into(),
            "--no-vd-system-decorations".into(),
            format!("--start-app={package}"),
        ]);
    }
    let mut sessions = shared.lock();
    if sessions.sessions.get(&owner).is_some_and(|s| s.window_label != window.label()) {
        return Err("La app está abierta en otra ventana.".into());
    }
    sessions.sessions.remove(&owner);
    let mut child = command(&scrcpy)
        .env("ADB", &adb_exe)
        // the click that makes the app's window the active one also reaches the app (SDL would drop it)
        .env("SDL_MOUSE_FOCUS_CLICKTHROUGH", "1")
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("No se pudo abrir la app: {err}"))?;
    close_with_maquina(&child);
    let log = Arc::new(Mutex::new(SessionLog::default()));
    if let Some(out) = child.stdout.take() {
        watch_output(out, Arc::clone(&log));
    }
    if let Some(err) = child.stderr.take() {
        watch_output(err, Arc::clone(&log));
    }
    sessions.last_seen = Instant::now();
    sessions.sessions.insert(
        owner,
        Session {
            child,
            title,
            package,
            window_label: window.label().into(),
            floating,
            compact,
            label: {
                let name: String = name.unwrap_or_default().trim().chars().take(80).collect();
                if name.is_empty() { "Android".into() } else { format!("{name} · Android") }
            },
            hwnd: None,
            placed: OwnedState::default(),
            log,
        },
    );
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWindowStatus {
    state: &'static str,
    package: Option<String>,
    error: Option<String>,
    /// the picture's size (the phone's screen as it is turned), so the widget can take its shape
    frame: Option<(u32, u32)>,
    /// the window was started with its own frame (floating)
    floating: bool,
    needs_native_size: bool,
}

#[tauri::command]
pub async fn android_apps_sync(
    window: Window,
    state: State<'_, AndroidApps>,
    owner: String,
    placement: MirrorPlacement,
) -> Result<AppWindowStatus, String> {
    #[cfg(windows)]
    let host = crate::mirror_window::Host::of(&window)?;
    #[cfg(windows)]
    let scale = host.scale;
    #[cfg(not(windows))]
    let scale = window.scale_factor().unwrap_or(1.0);
    let mut inner = state.0.lock();
    inner.last_seen = Instant::now();
    if let Some(home) = inner.home.clone() {
        touch_lease(&home);
    }
    let Some(session) = inner.sessions.get_mut(&owner).filter(|s| s.window_label == window.label()) else {
        return Ok(AppWindowStatus { state: "idle", package: None, error: None, frame: None, floating: false, needs_native_size: false });
    };
    if let Some(exit) = session.child.try_wait().map_err(|err| err.to_string())? {
        let package = session.package.clone();
        let floating = session.floating;
        let error = {
            let log = session.log.lock();
            log.error.clone().or_else(|| {
                (!exit.success() || session.hwnd.is_none() || (!session.floating && log.frame.is_none())).then(|| {
                    let detail = log.tail.last().map(|line| format!(" ({line})")).unwrap_or_default();
                    format!("No se pudo abrir la app.{detail}")
                })
            })
        };
        inner.sessions.remove(&owner);
        return Ok(AppWindowStatus { state: "closed", package: Some(package), error, frame: None, floating, needs_native_size: false });
    }
    let needs_native_size = session.compact && placement.visible && !placement.resizing
        && placement.width.max(placement.height) * scale > 1100.0;
    #[cfg(windows)]
    {
        let pid = session.child.id();
        if !session.hwnd.is_some_and(|hwnd| crate::mirror_window::valid_window(hwnd, pid)) {
            if let Some(old) = session.hwnd.take() {
                crate::mirror_window::owned::forget(old);
            }
            session.hwnd = crate::mirror_window::find_process_window(pid, &session.title);
            session.placed = OwnedState::default();
            // the title only served to find the window; a floating one shows the app's name instead
            if let Some(hwnd) = session.hwnd.filter(|_| session.floating) {
                crate::mirror_window::set_title(hwnd, &session.label);
            }
        }
        if let Some(hwnd) = session.hwnd {
            // a window started with a frame stays floating until the widget asks for it again
            let mut placement = placement;
            placement.floating = session.floating;
            crate::mirror_window::present_owned(&host, hwnd, &mut session.placed, &placement)?;
        }
    }
    #[cfg(not(windows))]
    let _ = placement;
    let frame = session.log.lock().frame;
    Ok(AppWindowStatus {
        state: if session.hwnd.is_some() { "open" } else { "opening" },
        package: Some(session.package.clone()),
        error: None,
        frame,
        floating: session.floating,
        needs_native_size,
    })
}

#[tauri::command]
pub async fn android_apps_close(window: Window, state: State<'_, AndroidApps>, owner: String) -> Result<(), String> {
    let mut inner = state.0.lock();
    if inner.sessions.get(&owner).is_some_and(|s| s.window_label == window.label()) {
        inner.sessions.remove(&owner);
    }
    Ok(())
}

/// Opens an app on the phone's own screen (after installing it while the widget shows the whole phone).
#[tauri::command]
pub async fn android_apps_launch(state: State<'_, AndroidApps>, package: String) -> Result<(), String> {
    if !valid_package(&package) {
        return Err("App no válida.".into());
    }
    let shared = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let adb_exe = ready_adb(&shared)?;
        let out = adb(
            &adb_exe,
            &["shell", "monkey", "-p", &package, "-c", "android.intent.category.LAUNCHER", "1"],
            Duration::from_secs(20),
        )?;
        if out.ok { Ok(()) } else { Err("No se pudo abrir la app.".into()) }
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Android's Back and Home for the app shown in a widget (on its own display, or on the phone's screen).
#[tauri::command]
pub async fn android_apps_key(state: State<'_, AndroidApps>, owner: String, key: String) -> Result<(), String> {
    let code = match key.as_str() {
        "back" => "4",
        "home" => "3",
        "recents" => "187",
        _ => return Err("Tecla no válida.".into()),
    };
    let display = {
        let inner = state.0.lock();
        let session = inner.sessions.get(&owner).ok_or("La app no está abierta.")?;
        let display = session.log.lock().display;
        display
    };
    let shared = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let adb_exe = ready_adb(&shared)?;
        let display = display.map(|id| id.to_string());
        let mut args = vec!["shell", "input"];
        if let Some(display) = display.as_deref() {
            args.extend(["-d", display]);
        }
        args.extend(["keyevent", code]);
        adb(&adb_exe, &args, Duration::from_secs(10)).map(|_| ())
    })
    .await
    .map_err(|err| err.to_string())?
}

// ---------------------------------------------------------------- scrcpy download

fn download_scrcpy(tools: &Path) -> Result<(), String> {
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return Err("La descarga automática de scrcpy solo está disponible para Windows de 64 bits.".into());
    }
    let client = reqwest::blocking::Client::builder()
        .user_agent("Maquina")
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|err| err.to_string())?;
    let release: serde_json::Value = client
        .get(SCRCPY_RELEASE)
        .send()
        .and_then(|response| response.error_for_status())
        .and_then(|response| response.json())
        .map_err(|err| format!("No se pudo consultar la última versión de scrcpy: {err}"))?;
    let url = release["assets"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|asset| asset["browser_download_url"].as_str())
        .find(|url| {
            let name = url.rsplit('/').next().unwrap_or("");
            name.starts_with("scrcpy-win64-") && name.ends_with(".zip")
        })
        .filter(|url| url.starts_with("https://github.com/Genymobile/scrcpy/releases/download/"))
        .ok_or("No se encontró scrcpy para Windows en la última versión.")?
        .to_string();
    let response = client
        .get(&url)
        .send()
        .and_then(|response| response.error_for_status())
        .map_err(|err| format!("No se pudo descargar scrcpy: {err}"))?;
    std::fs::create_dir_all(tools).map_err(|err| err.to_string())?;
    let zip_path = tools.join("scrcpy-download.zip");
    let unpacked = tools.join("scrcpy-new");
    let _ = std::fs::remove_dir_all(&unpacked);
    {
        let mut file = std::fs::File::create(&zip_path).map_err(|err| err.to_string())?;
        let copied = std::io::copy(&mut response.take(200 * 1024 * 1024 + 1), &mut file).map_err(|err| err.to_string())?;
        if copied > 200 * 1024 * 1024 {
            return Err("La descarga de scrcpy es demasiado grande.".into());
        }
    }
    let result = (|| {
        crate::net_ops::extract_zip(&zip_path, &unpacked)?;
        let name = program_name("scrcpy");
        let root = std::fs::read_dir(&unpacked)
            .map_err(|err| err.to_string())?
            .flatten()
            .map(|entry| entry.path())
            .find(|path| path.join(&name).is_file())
            .or_else(|| unpacked.join(&name).is_file().then(|| unpacked.clone()))
            .ok_or("La descarga no contiene scrcpy.")?;
        let target = tools.join("scrcpy");
        if target.exists() {
            std::fs::remove_dir_all(&target).map_err(|err| format!("No se pudo reemplazar scrcpy (¿está en uso?): {err}"))?;
        }
        std::fs::rename(&root, &target).map_err(|err| err.to_string())
    })();
    let _ = std::fs::remove_file(&zip_path);
    let _ = std::fs::remove_dir_all(&unpacked);
    result
}

#[tauri::command]
pub async fn android_apps_get_scrcpy(state: State<'_, AndroidApps>) -> Result<(), String> {
    let tools = TOOLS_DIR.get().cloned().ok_or("Maquina aún no está lista.")?;
    {
        let mut inner = state.0.lock();
        if inner.downloading {
            return Err("scrcpy ya se está descargando.".into());
        }
        inner.downloading = true;
    }
    let shared = Arc::clone(&state.0);
    let result = tauri::async_runtime::spawn_blocking(move || download_scrcpy(&tools))
        .await
        .map_err(|err| err.to_string())?;
    shared.lock().downloading = false;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_scrcpy_app_list_and_launcher_packages() {
        let apps = parse_app_list(
            "[server] INFO: List of apps:\n * Google Play Store              com.android.vending\n - Mi App 2  com.example.mi_app\n * Bad   --serial\n",
        );
        assert_eq!(apps.len(), 2);
        assert_eq!(apps[0].name, "Google Play Store");
        assert!(apps[0].system);
        assert_eq!(apps[1].package, "com.example.mi_app");
        assert!(!apps[1].system);
        let launcher = parse_launchable("19 activities found:\n  Activity #0:\n    com.android.settings/.Settings\n    priority=0\n");
        assert!(launcher.contains("com.android.settings"));
        assert_eq!(launcher.len(), 1);
    }

    #[test]
    fn reads_the_helper_output() {
        let apps = parse_helper("com.cruzaseguro.app\t0\t1795236066079\tCruza Seguro\tiVBORw0KGgo=\r\ncom.android.chrome\t1\t1\tChrome\t\nbad pkg\t1\t1\tX\t\n");
        assert_eq!(apps.len(), 2);
        assert_eq!(apps[0].name, "Cruza Seguro");
        assert!(!apps[0].system);
        assert_eq!(apps[0].icon.as_deref(), Some("data:image/png;base64,iVBORw0KGgo="));
        assert!(apps[1].system && apps[1].icon.is_none());
    }

    #[test]
    fn notices_another_maquina_using_android() {
        let home = std::env::temp_dir().join(format!("maquina-leases-{}", uuid::Uuid::new_v4().simple()));
        let dir = leases(&home);
        std::fs::create_dir_all(&dir).unwrap();
        // only this test's own lease: nobody else
        std::fs::write(dir.join(std::process::id().to_string()), b"").unwrap();
        assert!(!others_using(&home));
        // a lease of a process that is running (the test runner's parent) counts while it is fresh
        let mut system = sysinfo::System::new();
        system.refresh_processes(sysinfo::ProcessesToUpdate::All, false);
        let other = system
            .process(sysinfo::Pid::from_u32(std::process::id()))
            .and_then(|me| me.parent())
            .expect("parent process")
            .as_u32();
        let lease = dir.join(other.to_string());
        std::fs::write(&lease, b"").unwrap();
        assert!(others_using(&home));
        // an old lease no longer counts, and is cleaned up
        let old = std::time::SystemTime::now() - IDLE_OFF - Duration::from_secs(60);
        std::fs::File::options().write(true).open(&lease).unwrap().set_modified(old).unwrap();
        assert!(!others_using(&home));
        assert!(!lease.exists());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn reads_command_lines_of_processes() {
        // Maquina tells its emulator and scrcpy windows apart by their arguments: they must be loaded
        let mut system = sysinfo::System::new();
        let exe = std::env::current_exe().unwrap();
        let name = exe.file_name().unwrap().to_string_lossy().to_ascii_lowercase();
        // Linux caps the visible process name (comm) at 15 characters, so only the stem matches
        // on every platform.
        let stem = name.split(['-', '_']).next().unwrap_or(&name);
        with_command_lines(&mut system, &[stem]);
        let me = system.process(sysinfo::Pid::from_u32(std::process::id())).expect("this test's process");
        assert!(!me.cmd().is_empty());
    }

    #[test]
    fn reads_the_picture_size() {
        assert_eq!(parse_frame("INFO: Texture (D3D11VA): 720x1520"), Some((720, 1520)));
        assert_eq!(parse_frame("INFO: Texture: 1520x720"), Some((1520, 720)));
        assert_eq!(parse_frame("INFO: Texture: big"), None);
    }

    #[test]
    fn rejects_unsafe_packages() {
        assert!(valid_package("com.whatsapp"));
        assert!(!valid_package("whatsapp"));
        assert!(!valid_package("com.x;rm"));
        assert!(!valid_package("-s.x"));
        assert!(!valid_package("com..x"));
    }

    #[test]
    fn prefers_play_store_images_without_16k_pages() {
        assert!(tag_rank("google_apis_playstore") > tag_rank("google_apis_playstore_ps16k"));
        assert!(tag_rank("google_apis_playstore_ps16k") > tag_rank("google_apis"));
        assert_eq!(tag_rank("android-tv"), None);
        assert_eq!(tag_rank("google_atd"), None);
        assert_eq!(parse_api("android-36.1"), Some((36, 1)));
        assert_eq!(parse_api("android-Baklava"), None);
    }

    #[test]
    fn explains_install_failures() {
        assert!(install_error("Failure [INSTALL_FAILED_NO_MATCHING_ABIS: Failed to extract native libraries]").contains("procesador"));
        assert!(install_error("adb: failed to install x.apk: Failure [INSTALL_PARSE_FAILED_NOT_APK: ...]").contains("APK válido"));
    }
}
