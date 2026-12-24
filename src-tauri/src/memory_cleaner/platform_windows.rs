//! Windows side of the memory cleaner: reading the memory lists, holding privileges and running each step.
//!
//! Reading needs no rights: the lists come from the system's English performance counters (the same numbers Task
//! Manager and Resource Monitor show, whatever the language of Windows). Trimming the user's own processes and writing
//! out the modified list work for anyone; purging standby pages and combining pages need an administrator token with
//! `SeProfileSingleProcessPrivilege`, and the file cache `SeIncreaseQuotaPrivilege`.

use super::logic::Step;
use super::types::{Execution, Snapshot, StepResult};
use std::collections::HashSet;
use std::ffi::c_void;
use std::sync::{Mutex, OnceLock};
use windows::core::{s, w, PCWSTR};
use windows::core::{BOOL, PWSTR};
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_NOT_ALL_ASSIGNED, HANDLE, HWND, LPARAM, LUID, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::Security::{
    AdjustTokenPrivileges, GetTokenInformation, LookupPrivilegeValueW, TokenElevation, LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED,
    TOKEN_ADJUST_PRIVILEGES, TOKEN_ELEVATION, TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::System::Memory::{SetProcessWorkingSetSizeEx, SetSystemFileCacheSize, SETPROCESSWORKINGSETSIZEEX_FLAGS};
use windows::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCollectQueryData, PdhGetFormattedCounterValue, PdhGetRawCounterValue, PdhOpenQueryW, PDH_FMT_COUNTERVALUE,
    PDH_FMT_LARGE, PDH_HCOUNTER, PDH_HQUERY, PDH_RAW_COUNTER,
};
use windows::Win32::System::ProcessStatus::{GetPerformanceInfo, GetProcessMemoryInfo, PERFORMANCE_INFORMATION, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetProcessInformation, OpenProcess, OpenProcessToken, ProcessMemoryPriority, QueryFullProcessImageNameW,
    SetProcessInformation, MEMORY_PRIORITY, MEMORY_PRIORITY_INFORMATION, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SET_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE, TerminateProcess,
};
use windows::Win32::UI::Shell::{SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowLongW, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    GWL_EXSTYLE, GWL_STYLE, WS_CAPTION, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------- reading

/// One PDH query kept open for the life of the app: opening it costs milliseconds, collecting it microseconds.
struct Counters {
    query: PDH_HQUERY,
    free: PDH_HCOUNTER,
    modified: PDH_HCOUNTER,
    standby: [PDH_HCOUNTER; 3],
    cache: PDH_HCOUNTER,
    page_reads: PDH_HCOUNTER,
}

// PDH handles may be used from any thread; the mutex keeps one user at a time.
unsafe impl Send for Counters {}

fn counters() -> &'static Mutex<Option<Counters>> {
    static C: OnceLock<Mutex<Option<Counters>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(open_counters()))
}

fn open_counters() -> Option<Counters> {
    unsafe {
        let mut query = PDH_HQUERY::default();
        if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != 0 {
            return None;
        }
        let add = |path: PCWSTR| -> PDH_HCOUNTER {
            let mut counter = PDH_HCOUNTER::default();
            if PdhAddEnglishCounterW(query, path, 0, &mut counter) != 0 {
                PDH_HCOUNTER::default()
            } else {
                counter
            }
        };
        Some(Counters {
            query,
            free: add(w!("\\Memory\\Free & Zero Page List Bytes")),
            modified: add(w!("\\Memory\\Modified Page List Bytes")),
            standby: [
                add(w!("\\Memory\\Standby Cache Reserve Bytes")),
                add(w!("\\Memory\\Standby Cache Normal Priority Bytes")),
                add(w!("\\Memory\\Standby Cache Core Bytes")),
            ],
            cache: add(w!("\\Memory\\Cache Bytes")),
            page_reads: add(w!("\\Memory\\Page Reads/sec")),
        })
    }
}

fn gauge(counter: PDH_HCOUNTER) -> Option<u64> {
    if counter.is_invalid() {
        return None;
    }
    let mut value = PDH_FMT_COUNTERVALUE::default();
    let status = unsafe { PdhGetFormattedCounterValue(counter, PDH_FMT_LARGE, None, &mut value) };
    if status != 0 || value.CStatus != 0 {
        return None;
    }
    let v = unsafe { value.Anonymous.largeValue };
    (v >= 0).then_some(v as u64)
}

fn raw_count(counter: PDH_HCOUNTER) -> Option<u64> {
    if counter.is_invalid() {
        return None;
    }
    let mut raw = PDH_RAW_COUNTER::default();
    let status = unsafe { PdhGetRawCounterValue(counter, None, &mut raw) };
    (status == 0 && raw.CStatus == 0 && raw.FirstValue >= 0).then_some(raw.FirstValue as u64)
}

pub struct Reading {
    pub snapshot: Snapshot,
    /// pages read from disk since boot (hard faults that went to disk); a rate comes from two readings
    pub page_reads: Option<u64>,
}

pub fn read(compression_pid: Option<u32>) -> Result<Reading, String> {
    let mut perf = PERFORMANCE_INFORMATION { cb: std::mem::size_of::<PERFORMANCE_INFORMATION>() as u32, ..Default::default() };
    unsafe { GetPerformanceInfo(&mut perf, perf.cb) }.map_err(|e| format!("GetPerformanceInfo: {e}"))?;
    let page = perf.PageSize as u64;
    let mut snapshot = Snapshot {
        total: perf.PhysicalTotal as u64 * page,
        available: perf.PhysicalAvailable as u64 * page,
        commit_used: perf.CommitTotal as u64 * page,
        commit_limit: perf.CommitLimit as u64 * page,
        ..Default::default()
    };
    let mut page_reads = None;
    let guard = counters().lock();
    if let Ok(guard) = guard {
        if let Some(c) = guard.as_ref() {
            if unsafe { PdhCollectQueryData(c.query) } == 0 {
                snapshot.free = gauge(c.free);
                snapshot.modified = gauge(c.modified);
                let parts: Vec<u64> = c.standby.iter().filter_map(|h| gauge(*h)).collect();
                snapshot.standby = (parts.len() == c.standby.len()).then(|| parts.iter().sum());
                snapshot.file_cache = gauge(c.cache);
                page_reads = raw_count(c.page_reads);
            }
        }
    }
    snapshot.compressed = compression_pid.and_then(working_set);
    Ok(Reading { snapshot, page_reads })
}

fn memory_counters(pid: u32) -> Option<PROCESS_MEMORY_COUNTERS_EX> {
    let handle = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?);
    let mut counters = PROCESS_MEMORY_COUNTERS_EX { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32, ..Default::default() };
    unsafe { GetProcessMemoryInfo(handle.0, &mut counters as *mut _ as *mut PROCESS_MEMORY_COUNTERS, counters.cb) }.ok()?;
    Some(counters)
}

pub fn working_set(pid: u32) -> Option<u64> {
    memory_counters(pid).map(|c| c.WorkingSetSize as u64)
}

/// Memory the process owns and nobody else can use (survives trimming, so it shows real growth).
pub fn private_bytes(pid: u32) -> Option<u64> {
    memory_counters(pid).map(|c| c.PrivateUsage as u64)
}

// ------------------------------------------------------------------------------------------------ the desktop

pub fn foreground_pid() -> Option<u32> {
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.0.is_null() {
        return None;
    }
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    (pid != 0).then_some(pid)
}

fn class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 64];
    let n = unsafe { GetClassNameW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

/// A game, a video or a presentation fills the screen: Windows says so (exclusive full screen, presentation mode,
/// «do not disturb» apps), or the front window has no title bar and covers its whole monitor (borderless games).
pub fn fullscreen_busy(own_pid: u32) -> bool {
    // Maquina's own borderless window makes Windows report «busy» when it is maximized
    if foreground_pid() == Some(own_pid) {
        return false;
    }
    if let Ok(state) = unsafe { SHQueryUserNotificationState() } {
        if state == QUNS_BUSY || state == QUNS_RUNNING_D3D_FULL_SCREEN || state == QUNS_PRESENTATION_MODE {
            return true;
        }
    }
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.0.is_null() {
        return false;
    }
    if matches!(class_name(hwnd).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") {
        return false;
    }
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
    if style & WS_CAPTION.0 == WS_CAPTION.0 {
        return false;
    }
    let mut rect = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
        return false;
    }
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return false;
    }
    let m = info.rcMonitor;
    rect.left <= m.left && rect.top <= m.top && rect.right >= m.right && rect.bottom >= m.bottom
}

/// The full path of a process's executable.
pub fn process_path(pid: u32) -> Option<String> {
    let handle = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?);
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    unsafe { QueryFullProcessImageNameW(handle.0, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len) }.ok()?;
    Some(String::from_utf16_lossy(&buf[..len as usize])).filter(|p| !p.is_empty())
}

/// The executable's file name of a process («chrome.exe»), without reading its whole process list.
pub fn process_name(pid: u32) -> Option<String> {
    let path = process_path(pid)?;
    std::path::Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).filter(|n| !n.is_empty())
}

/// The «description» an executable carries («Google Chrome», «Discord»), remembered per path.
pub fn file_description(path: &str) -> Option<String> {
    use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
    static CACHE: OnceLock<Mutex<std::collections::HashMap<String, Option<String>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let key = path.to_lowercase();
    if let Some(found) = cache.lock().ok().and_then(|c| c.get(&key).cloned()) {
        return found;
    }
    let read = || -> Option<String> {
        let wide = windows::core::HSTRING::from(path);
        let size = unsafe { GetFileVersionInfoSizeW(&wide, None) };
        if size == 0 {
            return None;
        }
        let mut block = vec![0u8; size as usize];
        unsafe { GetFileVersionInfoW(&wide, None, size, block.as_mut_ptr() as *mut c_void) }.ok()?;
        let query = |sub: &str| -> Option<(*const u8, u32)> {
            let mut ptr: *mut c_void = std::ptr::null_mut();
            let mut len = 0u32;
            let ok = unsafe { VerQueryValueW(block.as_ptr() as *const c_void, &windows::core::HSTRING::from(sub), &mut ptr, &mut len) };
            (ok.as_bool() && !ptr.is_null() && len > 0).then_some((ptr as *const u8, len))
        };
        let mut tables = vec!["040904b0".to_string(), "040904e4".to_string(), "000004b0".to_string()];
        if let Some((ptr, len)) = query(r"\VarFileInfo\Translation") {
            let pairs = unsafe { std::slice::from_raw_parts(ptr as *const u16, (len / 2) as usize) };
            for pair in pairs.chunks_exact(2) {
                tables.insert(0, format!("{:04x}{:04x}", pair[0], pair[1]));
            }
        }
        tables.iter().find_map(|t| {
            let (ptr, len) = query(&format!(r"\StringFileInfo\{t}\FileDescription"))?;
            let chars = unsafe { std::slice::from_raw_parts(ptr as *const u16, len as usize) };
            // the length counts the closing null and sometimes padding after it: stop at the first null
            let end = chars.iter().position(|c| *c == 0).unwrap_or(chars.len());
            let text = String::from_utf16_lossy(&chars[..end]).trim().to_string();
            (!text.is_empty()).then_some(text)
        })
    };
    let found = read();
    if let Ok(mut c) = cache.lock() {
        c.insert(key, found.clone());
    }
    found
}

unsafe extern "system" fn collect_visible(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let pids = &mut *(lparam.0 as *mut HashSet<u32>);
    if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return BOOL(1);
    }
    let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if ex & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) != 0 {
        return BOOL(1);
    }
    // the desktop and the taskbar are always «on screen»; they belong to explorer, which may still be trimmed
    if matches!(class_name(hwnd).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
        return BOOL(1);
    }
    // windows on another virtual desktop and suspended store apps are cloaked
    let mut cloaked = 0u32;
    if DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut c_void, 4).is_ok() && cloaked != 0 {
        return BOOL(1);
    }
    let mut rect = RECT::default();
    if GetWindowRect(hwnd, &mut rect).is_err() || rect.right - rect.left < 120 || rect.bottom - rect.top < 80 {
        return BOOL(1);
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid != 0 {
        pids.insert(pid);
    }
    BOOL(1)
}

/// Processes with a real window on screen: visible, not minimized, not a tool window, not on another desktop.
pub fn visible_window_pids() -> HashSet<u32> {
    let mut pids: HashSet<u32> = HashSet::new();
    unsafe {
        let _ = EnumWindows(Some(collect_visible), LPARAM(&mut pids as *mut HashSet<u32> as isize));
    }
    pids
}

/// Ends a process. "denied" when it runs with more rights than this one.
pub fn terminate(pid: u32) -> Result<(), String> {
    let handle = unsafe { OpenProcess(PROCESS_TERMINATE, false, pid) }.map_err(|_| "denied".to_string())?;
    let handle = Handle(handle);
    unsafe { TerminateProcess(handle.0, 1) }.map_err(|e| if e.code().0 as u32 == 0x8007_0005 { "denied".to_string() } else { e.message().to_string() })
}

// ------------------------------------------------------------------------------------------- memory priority

/// A process's memory priority (1 very low … 5 normal), None when it cannot be read.
pub fn memory_priority(pid: u32) -> Option<u32> {
    let handle = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?);
    let mut info = MEMORY_PRIORITY_INFORMATION::default();
    unsafe {
        GetProcessInformation(
            handle.0,
            ProcessMemoryPriority,
            &mut info as *mut MEMORY_PRIORITY_INFORMATION as *mut c_void,
            std::mem::size_of::<MEMORY_PRIORITY_INFORMATION>() as u32,
        )
    }
    .ok()?;
    Some(info.MemoryPriority.0)
}

pub fn set_memory_priority(pid: u32, priority: u32) -> bool {
    let Ok(handle) = (unsafe { OpenProcess(PROCESS_SET_INFORMATION, false, pid) }) else { return false };
    let handle = Handle(handle);
    let info = MEMORY_PRIORITY_INFORMATION { MemoryPriority: MEMORY_PRIORITY(priority) };
    unsafe {
        SetProcessInformation(
            handle.0,
            ProcessMemoryPriority,
            &info as *const MEMORY_PRIORITY_INFORMATION as *const c_void,
            std::mem::size_of::<MEMORY_PRIORITY_INFORMATION>() as u32,
        )
    }
    .is_ok()
}

// ------------------------------------------------------------------------------------------------- privileges

pub fn is_elevated() -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let token = Handle(token);
        let mut elevation = TOKEN_ELEVATION::default();
        let mut returned = 0u32;
        GetTokenInformation(
            token.0,
            TokenElevation,
            Some(&mut elevation as *mut TOKEN_ELEVATION as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        )
        .is_ok()
            && elevation.TokenIsElevated != 0
    }
}

fn enable_privilege(name: PCWSTR) -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let token = Handle(token);
        let mut luid = LUID::default();
        if LookupPrivilegeValueW(PCWSTR::null(), name, &mut luid).is_err() {
            return false;
        }
        let wanted = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_ENABLED }] };
        if AdjustTokenPrivileges(token.0, false, Some(&wanted), 0, None, None).is_err() {
            return false;
        }
        // success with ERROR_NOT_ALL_ASSIGNED means the token does not hold it
        GetLastError() != ERROR_NOT_ALL_ASSIGNED
    }
}

/// Turns on the privileges the steps need, once per process. Returns the ones the token holds.
pub fn enable_privileges() -> Vec<String> {
    static HELD: OnceLock<Vec<String>> = OnceLock::new();
    HELD.get_or_init(|| {
        [
            ("profile", w!("SeProfileSingleProcessPrivilege")),
            ("quota", w!("SeIncreaseQuotaPrivilege")),
            ("debug", w!("SeDebugPrivilege")),
        ]
        .into_iter()
        .filter(|(_, name)| enable_privilege(*name))
        .map(|(key, _)| key.to_string())
        .collect()
    })
    .clone()
}

// -------------------------------------------------------------------------------------------------- the steps

type NtSetSystemInformation = unsafe extern "system" fn(class: u32, info: *mut c_void, length: u32) -> i32;

fn nt_set_system_information() -> Option<NtSetSystemInformation> {
    static F: OnceLock<Option<usize>> = OnceLock::new();
    let addr = *F.get_or_init(|| unsafe {
        let ntdll = GetModuleHandleW(w!("ntdll.dll")).ok()?;
        GetProcAddress(ntdll, s!("NtSetSystemInformation")).map(|f| f as usize)
    });
    addr.map(|a| unsafe { std::mem::transmute::<usize, NtSetSystemInformation>(a) })
}

const SYSTEM_MEMORY_LIST_INFORMATION: u32 = 80;
const SYSTEM_COMBINE_PHYSICAL_MEMORY_INFORMATION: u32 = 130;
const MEMORY_FLUSH_MODIFIED_LIST: u32 = 3;
const MEMORY_PURGE_STANDBY_LIST: u32 = 4;
const MEMORY_PURGE_LOW_PRIORITY_STANDBY_LIST: u32 = 5;

#[repr(C)]
struct MemoryCombineInformationEx {
    handle: *mut c_void,
    pages_combined: usize,
    flags: u32,
}

/// Short codes the window turns into words.
fn status_code(status: i32) -> String {
    match status as u32 {
        0xC000_0061 => "privilege".into(),
        0xC000_0022 => "denied".into(),
        0xC000_0002 | 0xC000_0003 | 0xC000_00BB => "unsupported".into(),
        other => format!("status:0x{other:08X}"),
    }
}

fn memory_list_command(step: Step, command: u32) -> StepResult {
    let Some(set) = nt_set_system_information() else {
        return StepResult::skipped(step.as_str(), "unsupported");
    };
    let mut command = command;
    let status = unsafe { set(SYSTEM_MEMORY_LIST_INFORMATION, &mut command as *mut u32 as *mut c_void, 4) };
    if status == 0 {
        StepResult::done(step.as_str(), None, None, None)
    } else {
        StepResult::failed(step.as_str(), status_code(status))
    }
}

fn combine_pages() -> StepResult {
    let step = Step::CombinePages.as_str();
    let Some(set) = nt_set_system_information() else {
        return StepResult::skipped(step, "unsupported");
    };
    let mut info = MemoryCombineInformationEx { handle: std::ptr::null_mut(), pages_combined: 0, flags: 0 };
    let status = unsafe {
        set(
            SYSTEM_COMBINE_PHYSICAL_MEMORY_INFORMATION,
            &mut info as *mut MemoryCombineInformationEx as *mut c_void,
            std::mem::size_of::<MemoryCombineInformationEx>() as u32,
        )
    };
    if status == 0 {
        StepResult::done(step, Some(info.pages_combined as u64 * 4096), Some(info.pages_combined as u64), None)
    } else {
        StepResult::failed(step, status_code(status))
    }
}

fn trim_file_cache() -> StepResult {
    let step = Step::TrimFileCache.as_str();
    match unsafe { SetSystemFileCacheSize(usize::MAX, usize::MAX, 0) } {
        Ok(()) => StepResult::done(step, None, None, None),
        Err(e) if e.code().0 as u32 == 0x8007_0522 => StepResult::failed(step, "privilege"),
        Err(e) if e.code().0 as u32 == 0x8007_0005 => StepResult::failed(step, "denied"),
        Err(e) => StepResult::failed(step, format!("error:{}", e.message())),
    }
}

/// Empties the working set of one process; its pages stay in RAM as standby/modified and come back on use.
/// Returns the bytes that left its working set.
pub fn trim_process(pid: u32) -> Result<u64, String> {
    let handle = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.map_err(|_| "denied".to_string())?;
    let handle = Handle(handle);
    let size = |h: HANDLE| -> Option<u64> {
        let mut c = PROCESS_MEMORY_COUNTERS { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32, ..Default::default() };
        unsafe { GetProcessMemoryInfo(h, &mut c, c.cb) }.ok().map(|_| c.WorkingSetSize as u64)
    };
    let before = size(handle.0);
    unsafe { SetProcessWorkingSetSizeEx(handle.0, usize::MAX, usize::MAX, SETPROCESSWORKINGSETSIZEEX_FLAGS(0)) }
        .map_err(|_| "denied".to_string())?;
    let after = size(handle.0);
    Ok(before.zip(after).map(|(b, a)| b.saturating_sub(a)).unwrap_or(0))
}

fn trim_processes(pids: &[u32], done: &mut Vec<u32>) -> StepResult {
    let step = Step::TrimProcesses.as_str();
    let (mut freed, mut trimmed, mut denied) = (0u64, 0u64, 0u64);
    for &pid in pids {
        match trim_process(pid) {
            Ok(bytes) => {
                freed += bytes;
                trimmed += 1;
                done.push(pid);
            }
            Err(_) => denied += 1,
        }
    }
    let detail = (denied > 0).then(|| format!("denied:{denied}"));
    if trimmed == 0 && denied > 0 {
        return StepResult { step: step.into(), ok: false, skipped: false, detail, bytes: Some(0), count: Some(0) };
    }
    StepResult::done(step, Some(freed), Some(trimmed), detail)
}

/// Runs the steps in order. `admin`: whether the steps that need administrator rights may be tried here.
pub fn execute(steps: &[Step], pids: &[u32], admin: bool) -> Execution {
    if admin {
        enable_privileges();
    }
    let mut trimmed = Vec::new();
    let results = steps
        .iter()
        .map(|&step| {
            if step.needs_admin() && !admin {
                return StepResult::skipped(step.as_str(), "needs_admin");
            }
            match step {
                Step::TrimProcesses => trim_processes(pids, &mut trimmed),
                Step::FlushModified => memory_list_command(step, MEMORY_FLUSH_MODIFIED_LIST),
                Step::CombinePages => combine_pages(),
                Step::PurgeLowPriorityStandby => memory_list_command(step, MEMORY_PURGE_LOW_PRIORITY_STANDBY_LIST),
                Step::TrimFileCache => trim_file_cache(),
                Step::PurgeStandby => memory_list_command(step, MEMORY_PURGE_STANDBY_LIST),
            }
        })
        .collect();
    Execution { results, trimmed }
}

pub const SUPPORTED: bool = true;

/// Not Linux.
pub fn linux_memory() -> Option<super::logic::LinuxMemory> {
    None
}

/// The memory modules, from the firmware tables Windows publishes (Win32_PhysicalMemory). Read once: they do not
/// change while the machine runs.
pub fn ram_info() -> Option<super::logic::RamInfo> {
    static CACHE: std::sync::OnceLock<Option<super::logic::RamInfo>> = std::sync::OnceLock::new();
    CACHE.get_or_init(read_ram_info).clone()
}

fn read_ram_info() -> Option<super::logic::RamInfo> {
    use std::os::windows::process::CommandExt;
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Module {
        capacity: Option<u64>,
        speed: Option<u32>,
        configured_clock_speed: Option<u32>,
        bank_label: Option<String>,
        device_locator: Option<String>,
        #[serde(rename = "SMBIOSMemoryType")]
        smbios_memory_type: Option<u32>,
        manufacturer: Option<String>,
        part_number: Option<String>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Array {
        memory_devices: Option<u32>,
        /// KB
        max_capacity: Option<u64>,
        max_capacity_ex: Option<u64>,
    }
    #[derive(serde::Deserialize)]
    struct Both {
        modules: serde_json::Value,
        arrays: serde_json::Value,
    }
    let script = "$m=@(Get-CimInstance Win32_PhysicalMemory | Select-Object Capacity,Speed,ConfiguredClockSpeed,BankLabel,DeviceLocator,SMBIOSMemoryType,Manufacturer,PartNumber);$a=@(Get-CimInstance Win32_PhysicalMemoryArray | Select-Object MemoryDevices,MaxCapacity,MaxCapacityEx);@{modules=$m;arrays=$a} | ConvertTo-Json -Depth 3 -Compress";
    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let both: Both = serde_json::from_str(text.trim_start_matches('\u{feff}').trim()).ok()?;
    // one object comes as an object, several as an array
    let list = |v: serde_json::Value| match v {
        serde_json::Value::Array(items) => items,
        serde_json::Value::Null => Vec::new(),
        other => vec![other],
    };
    let modules: Vec<super::logic::RamModule> = list(both.modules)
        .into_iter()
        .filter_map(|v| serde_json::from_value::<Module>(v).ok())
        .filter(|m| m.capacity.unwrap_or(0) > 0)
        .map(|m| super::logic::RamModule {
            capacity: m.capacity.unwrap_or(0),
            speed: m.speed.unwrap_or(0),
            configured: m.configured_clock_speed.unwrap_or(0),
            bank: m.bank_label.unwrap_or_default().trim().to_string(),
            locator: m.device_locator.unwrap_or_default().trim().to_string(),
            kind: super::logic::ram_kind(m.smbios_memory_type.unwrap_or(0)).to_string(),
            manufacturer: m.manufacturer.unwrap_or_default().trim().to_string(),
            part: m.part_number.unwrap_or_default().trim().to_string(),
        })
        .collect();
    if modules.is_empty() {
        return None;
    }
    let arrays: Vec<Array> = list(both.arrays).into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect();
    let slots = arrays.iter().map(|a| a.memory_devices.unwrap_or(0)).sum::<u32>();
    let max_kb = arrays.iter().map(|a| a.max_capacity_ex.filter(|x| *x > 0).or(a.max_capacity).unwrap_or(0)).sum::<u64>();
    Some(super::logic::RamInfo { modules, slots, max_capacity: max_kb * 1024 })
}
