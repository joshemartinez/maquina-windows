//! Backend of the dock's widget pack: machine stats, listening ports and the quotas of the subscriptions the user
//! already has (Claude Code, Codex) and of OpenRouter keys.

use crate::cli_chat::{build, clean_path, hide, resolve};
#[path = "gpu_stats.rs"]
mod gpu_stats;
pub use gpu_stats::GpuInfo;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use sysinfo::{Disks, Networks, Pid, ProcessesToUpdate, System};

// ---------------------------------------------------------------------------------------------------- machine stats

#[derive(Serialize)]
pub struct DiskInfo {
    pub name: String,
    pub mount: String,
    pub used: u64,
    pub total: u64,
}

#[derive(Serialize)]
pub struct ProcInfo {
    pub pid: u32,
    pub name: String,
    pub cpu: f32,
    pub memory: u64,
}

#[derive(Serialize)]
pub struct SysStats {
    pub host: String,
    pub os: String,
    pub arch: String,
    pub cpu_brand: String,
    pub physical_cores: Option<usize>,
    pub cpu: f32,
    pub cores: Vec<f32>,
    pub mem_used: u64,
    pub mem_total: u64,
    pub swap_used: u64,
    pub swap_total: u64,
    pub disks: Vec<DiskInfo>,
    /// Bytes per second since the previous call
    pub net_rx: u64,
    pub net_tx: u64,
    pub uptime: u64,
    pub gpu: Option<GpuInfo>,
    pub gpus: Vec<GpuInfo>,
    pub top: Vec<ProcInfo>,
}

struct Monitor {
    sys: System,
    networks: Networks,
    disks: Disks,
    gpu: gpu_stats::GpuSampler,
    /// when the shared refresher last ran
    last: Instant,
    /// bytes per second measured across the last refresh interval
    net_rx: u64,
    net_tx: u64,
}

fn is_loopback_iface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "lo" || lower == "lo0" || lower.contains("loopback")
}

fn sum_network_bytes<'a, I>(ifaces: I) -> (u64, u64)
where
    I: IntoIterator<Item = (&'a str, u64, u64)>,
{
    let mut non_lo = (0u64, 0u64);
    let mut has_non_lo = false;
    let mut all = (0u64, 0u64);
    for (name, rx, tx) in ifaces {
        all.0 = all.0.saturating_add(rx);
        all.1 = all.1.saturating_add(tx);
        if !is_loopback_iface(name) {
            has_non_lo = true;
            non_lo.0 = non_lo.0.saturating_add(rx);
            non_lo.1 = non_lo.1.saturating_add(tx);
        }
    }
    if has_non_lo { non_lo } else { all }
}

fn should_include_disk(mount: &str, total: u64) -> bool {
    if total == 0 {
        return false;
    }
    !(mount.starts_with("/snap/")
        || mount.starts_with("/run/")
        || mount.starts_with("/dev/")
        || matches!(
            mount,
            "/System/Volumes/VM"
                | "/System/Volumes/Preboot"
                | "/System/Volumes/Update"
                | "/System/Volumes/xarts"
                | "/System/Volumes/iSCPreboot"
                | "/System/Volumes/Hardware"
        ))
}

fn refresh_cpu_and_net(m: &mut Monitor) {
    m.sys.refresh_cpu_usage();
    m.sys.refresh_memory();
    m.networks.refresh(true);
    m.gpu.refresh();
    let secs = m.last.elapsed().as_secs_f64().max(0.2);
    m.last = Instant::now();
    let (rx, tx) = sum_network_bytes(m.networks.iter().map(|(name, n)| (name.as_str(), n.received(), n.transmitted())));
    m.net_rx = (rx as f64 / secs) as u64;
    m.net_tx = (tx as f64 / secs) as u64;
}

fn refresh_monitor(m: &mut Monitor) {
    refresh_cpu_and_net(m);
    m.sys.refresh_processes(ProcessesToUpdate::All, true);
    m.disks.refresh(true);
}

fn since_epoch_ms() -> u64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64
}

static LAST_DEMAND_MS: AtomicU64 = AtomicU64::new(0);
static REFRESHER_THREAD: OnceLock<std::thread::Thread> = OnceLock::new();
const IDLE_AFTER_MS: u64 = 12_000;

fn touch_demand() {
    LAST_DEMAND_MS.store(since_epoch_ms(), Ordering::Relaxed);
    if let Some(t) = REFRESHER_THREAD.get() {
        t.unpark();
    }
}

/// One shared refresher refreshes the snapshot every two seconds while something reads it, and
/// parks itself after 12 seconds of inactivity so idle views pay zero background cost.
fn monitor() -> &'static Mutex<Monitor> {
    static M: OnceLock<Mutex<Monitor>> = OnceLock::new();
    static REFRESHER: OnceLock<()> = OnceLock::new();
    touch_demand();
    if let Some(m) = M.get() {
        return m;
    }
    let m: &'static Mutex<Monitor> = M.get_or_init(|| {
        let mut sys = System::new();
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        sys.refresh_processes(ProcessesToUpdate::All, true);
        let mut mon = Monitor {
            sys,
            networks: Networks::new_with_refreshed_list(),
            disks: Disks::new_with_refreshed_list(),
            gpu: gpu_stats::GpuSampler::new(),
            last: Instant::now(),
            net_rx: 0,
            net_tx: 0,
        };
        // A second sample after sysinfo's minimum interval gives non-zero CPU/network rates on the very first read.
        std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
        refresh_cpu_and_net(&mut mon);
        Mutex::new(mon)
    });
    REFRESHER.get_or_init(|| {
        let handle = std::thread::spawn(move || loop {
            if since_epoch_ms().saturating_sub(LAST_DEMAND_MS.load(Ordering::Relaxed)) > IDLE_AFTER_MS {
                std::thread::park();
                continue;
            }
            std::thread::sleep(Duration::from_secs(2));
            if since_epoch_ms().saturating_sub(LAST_DEMAND_MS.load(Ordering::Relaxed)) > IDLE_AFTER_MS {
                continue;
            }
            let mut m = m.lock().unwrap_or_else(|e| e.into_inner());
            refresh_monitor(&mut m);
        });
        let _ = REFRESHER_THREAD.set(handle.thread().clone());
        if since_epoch_ms().saturating_sub(LAST_DEMAND_MS.load(Ordering::Relaxed)) <= IDLE_AFTER_MS {
            handle.thread().unpark();
        }
    });
    m
}

fn fresh_monitor() -> std::sync::MutexGuard<'static, Monitor> {
    let mut m = monitor().lock().unwrap_or_else(|e| e.into_inner());
    if m.last.elapsed() > Duration::from_secs(4) {
        refresh_monitor(&mut m);
    }
    m
}

#[tauri::command]
pub async fn system_stats() -> Result<SysStats, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let m = fresh_monitor();

        let mut top: Vec<ProcInfo> = m
            .sys
            .processes()
            .iter()
            .map(|(pid, p)| ProcInfo { pid: pid.as_u32(), name: p.name().to_string_lossy().to_string(), cpu: p.cpu_usage(), memory: p.memory() })
            .collect();
        // the heaviest by CPU, then memory
        top.sort_by(|a, b| b.cpu.partial_cmp(&a.cpu).unwrap_or(std::cmp::Ordering::Equal).then(b.memory.cmp(&a.memory)));
        top.truncate(8);

        let mut seen_mounts = HashSet::new();
        let disks = m
            .disks
            .iter()
            .filter_map(|d| {
                let mount = d.mount_point().to_string_lossy().to_string();
                let total = d.total_space();
                if !should_include_disk(&mount, total) || !seen_mounts.insert(mount.clone()) {
                    return None;
                }
                Some(DiskInfo {
                    name: d.name().to_string_lossy().to_string(),
                    mount,
                    used: total.saturating_sub(d.available_space()),
                    total,
                })
            })
            .collect();

        let (gpu, gpus) = m.gpu.snapshot();

        Ok(SysStats {
            host: System::host_name().unwrap_or_default(),
            os: System::long_os_version().or_else(System::name).unwrap_or_default(),
            arch: System::cpu_arch(),
            cpu_brand: m.sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default(),
            physical_cores: m.sys.physical_core_count(),
            cpu: m.sys.global_cpu_usage(),
            cores: m.sys.cpus().iter().map(|c| c.cpu_usage()).collect(),
            mem_used: m.sys.used_memory(),
            mem_total: m.sys.total_memory(),
            swap_used: m.sys.used_swap(),
            swap_total: m.sys.total_swap(),
            disks,
            net_rx: m.net_rx,
            net_tx: m.net_tx,
            uptime: System::uptime(),
            gpu,
            gpus,
            top,
        })
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

// ------------------------------------------------------------------------------------------- app resource usage

#[derive(Serialize, Default, Debug, PartialEq)]
pub struct ResourceGroup {
    /// Percent of the whole machine (all cores)
    pub cpu: f32,
    /// Bytes of resident memory
    pub memory: u64,
    pub processes: usize,
}

#[derive(Serialize, Default, Debug, PartialEq)]
pub struct AppResourceUsage {
    /// Main process and its WebView2 processes
    pub ui: ResourceGroup,
    /// Everything else the app started: canvas terminals, CLI agents, tools
    pub spaces: ResourceGroup,
    /// Background terminal host and every shell in it
    pub terminal: ResourceGroup,
}

/// Which group a process falls in, by walking up its parents to the app or the terminal host.
fn group_processes(procs: &[(u32, Option<u32>, String, f32, u64)], app: u32, host: Option<u32>, cores: f32) -> AppResourceUsage {
    let parent: std::collections::HashMap<u32, Option<u32>> = procs.iter().map(|p| (p.0, p.1)).collect();
    let mut usage = AppResourceUsage::default();
    for (pid, _, name, cpu, memory) in procs {
        let (mut at, mut hops, mut owner) = (Some(*pid), 0, None);
        while let Some(current) = at {
            if Some(current) == host { owner = Some(true); break; }
            if current == app { owner = Some(false); break; }
            at = parent.get(&current).copied().flatten();
            hops += 1;
            if hops > 64 { break; }
        }
        let group = match owner {
            Some(true) => &mut usage.terminal,
            Some(false) if *pid == app || name.to_ascii_lowercase().starts_with("msedgewebview2") => &mut usage.ui,
            Some(false) => &mut usage.spaces,
            None => continue,
        };
        group.cpu += cpu / cores.max(1.0);
        group.memory += memory;
        group.processes += 1;
    }
    usage
}

#[tauri::command]
pub async fn app_resource_usage(app: tauri::AppHandle) -> Result<AppResourceUsage, String> {
    let host = crate::ptyd::host_pid(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let m = fresh_monitor();
        let procs: Vec<_> = m
            .sys
            .processes()
            .iter()
            .map(|(pid, p)| (pid.as_u32(), p.parent().map(|x| x.as_u32()), p.name().to_string_lossy().to_string(), p.cpu_usage(), p.memory()))
            .collect();
        Ok(group_processes(&procs, std::process::id(), host, m.sys.cpus().len() as f32))
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

// ------------------------------------------------------------------------------------------------ listening ports

#[derive(Serialize, Clone)]
pub struct PortInfo {
    pub port: u16,
    pub address: String,
    pub pid: u32,
    pub name: String,
}

/// One row of `netstat -ano`: ("0.0.0.0:3000", pid) when it is a listening TCP socket. The state word is translated by
/// Windows, so a socket counts as listening when nothing is connected to it (remote address ends in ":0").
#[cfg(not(target_os = "linux"))]
fn parse_listening(line: &str) -> Option<(String, u32)> {
    let cols: Vec<&str> = line.split_whitespace().collect();
    if cols.len() < 5 || !cols[0].eq_ignore_ascii_case("TCP") {
        return None;
    }
    if !cols[2].ends_with(":0") {
        return None;
    }
    Some((cols[1].to_string(), cols[4].parse().ok()?))
}

/// Every TCP socket in the listening state with the program that owns it (blocking).
#[cfg(not(target_os = "linux"))]
pub(crate) fn listening_ports() -> Result<Vec<PortInfo>, String> {
    let mut cmd = Command::new("netstat");
    // without -p, netstat lists IPv4 and IPv6 (a dev server on localhost often listens on ::1 only)
    cmd.args(["-ano"]).stdin(Stdio::null());
    hide(&mut cmd);
    let out = cmd.output().map_err(|e| format!("No se pudo ejecutar netstat: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();

    // process names come from the shared snapshot (refreshed every two seconds)
    let m = monitor().lock().unwrap_or_else(|e| e.into_inner());
    let mut rows: Vec<PortInfo> = Vec::new();
    for line in text.lines() {
        let Some((local, pid)) = parse_listening(line) else { continue };
        let Some((addr, port)) = local.rsplit_once(':') else { continue };
        let Ok(port) = port.parse::<u16>() else { continue };
        if rows.iter().any(|r| r.port == port && r.pid == pid) {
            continue;
        }
        let name = m.sys.process(Pid::from_u32(pid)).map(|p| p.name().to_string_lossy().to_string()).unwrap_or_default();
        rows.push(PortInfo { port, address: addr.trim_matches(|c| c == '[' || c == ']').to_string(), pid, name });
    }
    rows.sort_by_key(|r| r.port);
    Ok(rows)
}

/// The listening TCP sockets of `/proc/net/tcp{,6}` with the inode of each (state 0A = LISTEN).
#[cfg(target_os = "linux")]
fn proc_listening_sockets() -> Vec<(String, String, bool, u16)> {
    let mut sockets = Vec::new();
    for (file, is_v6) in [("/proc/net/tcp", false), ("/proc/net/tcp6", true)] {
        let Ok(text) = std::fs::read_to_string(file) else { continue };
        for line in text.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            // sl local rem st tx_rx tr:re tm:when retrmt uid timeout inode
            if cols.len() < 10 || !cols[3].eq_ignore_ascii_case("0A") { continue; }
            let Some((hex_addr, hex_port)) = cols[1].split_once(':') else { continue };
            let Ok(port) = u16::from_str_radix(hex_port, 16) else { continue };
            sockets.push((hex_addr.to_string(), cols[9].to_string(), is_v6, port));
        }
    }
    sockets
}

/// /proc stores addresses as little-endian 32-bit words in hex; this turns them into the usual dotted
/// (or colon-separated) form. "0100007F" becomes 127.0.0.1.
#[cfg(target_os = "linux")]
fn decode_proc_addr(hex: &str, is_v6: bool) -> String {
    fn word_bytes(hex_word: &str) -> Vec<u8> {
        (0..4)
            .rev()
            .filter_map(|i| u8::from_str_radix(&hex_word[i * 2..i * 2 + 2], 16).ok())
            .collect()
    }
    if !is_v6 {
        let bytes = word_bytes(&hex[hex.len().saturating_sub(8)..]);
        return bytes.iter().map(|b| b.to_string()).collect::<Vec<_>>().join(".");
    }
    let mut bytes = Vec::with_capacity(16);
    for chunk in hex.as_bytes().chunks(8) {
        let word = std::str::from_utf8(chunk).unwrap_or("00000000");
        bytes.extend(word_bytes(word));
    }
    let groups: Vec<String> = bytes.chunks(2).map(|pair| format!("{:02x}{:02x}", pair[0], pair[1])).collect();
    format!("[{}]", groups.join(":"))
}

/// Every TCP socket in the listening state with the program that owns it (blocking). Linux has no
/// `netstat` by default (and its format differs); the kernel's own table in /proc is read instead.
/// Sockets belong to a pid through the inode of /proc/<pid>/fd entries; sockets of processes owned by
/// others cannot be traced without root and keep pid 0.
#[cfg(target_os = "linux")]
pub(crate) fn listening_ports() -> Result<Vec<PortInfo>, String> {
    let mut inode_to_pid: HashMap<String, u32> = HashMap::new();
    if let Ok(pids) = std::fs::read_dir("/proc") {
        for entry in pids.flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
            if let Ok(fds) = std::fs::read_dir(entry.path().join("fd")) {
                for fd in fds.flatten() {
                    if let Ok(link) = std::fs::read_link(fd.path()) {
                        if let Some(rest) = link.to_str().and_then(|s| s.strip_prefix("socket:[")) {
                            if let Some(inode) = rest.strip_suffix(']') {
                                inode_to_pid.insert(inode.to_string(), pid);
                            }
                        }
                    }
                }
            }
        }
    }

    // process names come from the shared snapshot (refreshed every two seconds)
    let m = monitor().lock().unwrap_or_else(|e| e.into_inner());
    let mut rows: Vec<PortInfo> = Vec::new();
    for (hex_addr, inode, is_v6, port) in proc_listening_sockets() {
        let pid = inode_to_pid.get(&inode).copied().unwrap_or(0);
        if rows.iter().any(|r| r.port == port && r.pid == pid) {
            continue;
        }
        let name = m.sys.process(Pid::from_u32(pid)).map(|p| p.name().to_string_lossy().to_string()).unwrap_or_default();
        rows.push(PortInfo { port, address: decode_proc_addr(&hex_addr, is_v6), pid, name });
    }
    rows.sort_by_key(|r| r.port);
    Ok(rows)
}

/// Parent of every running process (from the shared snapshot, at most two seconds old).
pub(crate) fn process_parents() -> HashMap<u32, u32> {
    let m = monitor().lock().unwrap_or_else(|e| e.into_inner());
    m.sys
        .processes()
        .iter()
        .filter_map(|(pid, p)| p.parent().map(|parent| (pid.as_u32(), parent.as_u32())))
        .collect()
}

#[tauri::command]
pub async fn ports_list() -> Result<Vec<PortInfo>, String> {
    tauri::async_runtime::spawn_blocking(listening_ports).await.map_err(|e| format!("Error interno: {e}"))?
}

/// Ends a process (and the ones it started). The system's own processes and this app are refused.
#[tauri::command]
pub async fn process_kill(pid: u32) -> Result<(), String> {
    if pid <= 4 || pid == std::process::id() {
        return Err("Ese proceso no se puede cerrar desde aquí".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            let mut k = Command::new("taskkill");
            k.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null());
            hide(&mut k);
            let out = k.output().map_err(|e| format!("No se pudo ejecutar taskkill: {e}"))?;
            if out.status.success() {
                Ok(())
            } else {
                Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
            }
        }
        // Linux has no taskkill; the kernel's signals do the same job (TERM first, KILL if it ignores it).
        #[cfg(not(windows))]
        {
            let mut k = Command::new("kill");
            k.args(["-TERM", &pid.to_string()]).stdin(Stdio::null());
            hide(&mut k);
            let _ = k.output();
            std::thread::sleep(Duration::from_millis(150));
            let mut force = Command::new("kill");
            force.args(["-KILL", &pid.to_string()]).stdin(Stdio::null());
            hide(&mut force);
            let out = force.output().map_err(|e| format!("No se pudo ejecutar kill: {e}"))?;
            // -KILL succeeds when the process was already gone; only report real errors.
            if out.status.success() || String::from_utf8_lossy(&out.stderr).contains("No such process") {
                Ok(())
            } else {
                Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
            }
        }
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

// ---------------------------------------------------------------------------------------------------------- quotas

#[derive(Serialize, Clone)]
pub struct QuotaWindow {
    pub name: String,
    pub used_percent: f64,
    /// Unix seconds
    pub resets_at: Option<i64>,
    pub status: String,
}

#[derive(Serialize, Clone, Default)]
pub struct Quota {
    pub windows: Vec<QuotaWindow>,
    pub note: String,
}

/// Lines of a child's stdout through a channel, so a stuck process cannot hang the caller.
fn lines_of(child: &mut std::process::Child) -> Option<mpsc::Receiver<String>> {
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    Some(rx)
}

fn stop(child: &mut std::process::Child) {
    let pid = child.id();
    let _ = child.kill();
    let _ = child.wait();
    if cfg!(target_os = "windows") {
        let mut k = Command::new("taskkill");
        k.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        hide(&mut k);
        let _ = k.status();
    }
}

/// How full the 5 hour and weekly windows of the Claude subscription are. Claude Code reports them with every answer,
/// so this sends the smallest request there is (it counts, a little, against the subscription).
#[tauri::command]
pub async fn quota_claude() -> Result<Quota, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = resolve("claude").ok_or("claude no está instalado o no está en el PATH")?;
        let mut cmd = Command::new(path);
        cmd.args(["-p", "--output-format", "stream-json", "--verbose", "--tools", "", "--no-session-persistence", "--model", "claude-haiku-4-5"])
            .current_dir(crate::cli_chat::work_dir())
            .env("PATH", clean_path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        hide(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| format!("No se pudo lanzar claude: {e}"))?;
        if let Some(mut si) = child.stdin.take() {
            std::thread::spawn(move || {
                let _ = si.write_all(b"Responde solo: ok");
            });
        }
        let rx = lines_of(&mut child).ok_or("claude no abrió su salida")?;
        let deadline = Instant::now() + Duration::from_secs(90);
        let mut found: Option<serde_json::Value> = None;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            let Ok(line) = rx.recv_timeout(left) else { break };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            if v["type"] == "rate_limit_event" {
                found = Some(v["rate_limit_info"].clone());
                break;
            }
        }
        stop(&mut child);
        let info = found.ok_or("Claude Code no informó de su cuota (¿has iniciado sesión con tu cuenta?)")?;

        let mut windows = Vec::new();
        if let Some(map) = info["unifiedWindows"].as_object() {
            for (key, w) in map {
                let name = match key.as_str() {
                    "five_hour" => "Ventana de 5 horas".to_string(),
                    "seven_day" => "Semana".to_string(),
                    other => other.replace('_', " "),
                };
                windows.push(QuotaWindow {
                    name,
                    used_percent: w["utilization"].as_f64().unwrap_or(0.0) * 100.0,
                    resets_at: w["resetsAt"].as_i64(),
                    status: w["status"].as_str().unwrap_or("").to_string(),
                });
            }
        }
        windows.sort_by(|a, b| a.resets_at.cmp(&b.resets_at));
        Ok(Quota { windows, note: String::new() })
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

/// Rate-limit windows of a Codex login with a ChatGPT account (the app server answers; with a custom provider it says
/// there is no account).
#[tauri::command]
pub async fn quota_codex() -> Result<Quota, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let limits = codex_rate_limits()?;
        let mut windows = Vec::new();
        for key in ["primary", "secondary"] {
            let w = &limits[key];
            if w.is_null() {
                continue;
            }
            let mins = w["windowDurationMins"].as_i64().unwrap_or(0);
            let name = match mins {
                300 => "Ventana de 5 horas".to_string(),
                10080 => "Semana".to_string(),
                0 => key.to_string(),
                m if m % 1440 == 0 => format!("{} días", m / 1440),
                m if m % 60 == 0 => format!("{} horas", m / 60),
                m => format!("{m} min"),
            };
            windows.push(QuotaWindow {
                name,
                used_percent: w["usedPercent"].as_f64().unwrap_or(0.0),
                resets_at: w["resetsAt"].as_i64(),
                status: String::new(),
            });
        }
        let plan = limits["planType"].as_str().unwrap_or("").to_string();
        Ok(Quota { windows, note: if plan.is_empty() { String::new() } else { format!("Plan {plan}") } })
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

/// The `rateLimits` the Codex app server reports for the ChatGPT login (it asks the account, so no Codex session has
/// to be running). Blocking: a short-lived `codex app-server` is started and stopped.
pub(crate) fn codex_rate_limits() -> Result<serde_json::Value, String> {
    let path = resolve("codex").ok_or("codex no está instalado o no está en el PATH")?;
    let mut cmd = build(&path, &["app-server".to_string()])?;
    cmd.env("PATH", clean_path()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    hide(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo lanzar codex: {e}"))?;
    let mut si = child.stdin.take().ok_or("codex no abrió su entrada")?;
    let rx = lines_of(&mut child).ok_or("codex no abrió su salida")?;

    let wait_for = |id: i64, secs: u64| -> Option<serde_json::Value> {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            let line = rx.recv_timeout(left).ok()?;
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v["id"].as_i64() == Some(id) {
                    return Some(v);
                }
            }
        }
        None
    };
    let send = |si: &mut std::process::ChildStdin, v: serde_json::Value| {
        let _ = writeln!(si, "{v}");
        let _ = si.flush();
    };

    send(&mut si, serde_json::json!({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "maquina", "title": "Maquina", "version": "0.1"}}}));
    let result = (|| -> Result<serde_json::Value, String> {
        wait_for(1, 30).ok_or("Codex no respondió")?;
        send(&mut si, serde_json::json!({"method": "initialized"}));
        send(&mut si, serde_json::json!({"id": 2, "method": "account/rateLimits/read"}));
        let reply = wait_for(2, 30).ok_or("Codex no respondió")?;
        if let Some(err) = reply["error"]["message"].as_str() {
            if err.contains("authentication") {
                return Err("Codex no tiene una sesión de ChatGPT (usa otro proveedor), así que no hay cuota que consultar".to_string());
            }
            return Err(err.to_string());
        }
        Ok(reply["result"]["rateLimits"].clone())
    })();
    drop(si);
    stop(&mut child);
    result
}

#[derive(Serialize, Default)]
pub struct OpenRouterQuota {
    pub label: String,
    /// Dollars spent by this key / allowed for it (none = no limit)
    pub usage: f64,
    pub limit: Option<f64>,
    pub limit_remaining: Option<f64>,
    pub usage_daily: f64,
    pub usage_weekly: f64,
    pub usage_monthly: f64,
    /// Credits bought and used in the whole account
    pub credits_total: Option<f64>,
    pub credits_used: Option<f64>,
}

#[tauri::command]
pub async fn quota_openrouter(api_key: String) -> Result<OpenRouterQuota, String> {
    let key = api_key.trim().to_string();
    if key.is_empty() {
        return Err("Falta la clave de OpenRouter (Ajustes → IA)".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let get = |path: &str| client.get(format!("https://openrouter.ai/api/v1/{path}")).header("Authorization", format!("Bearer {key}")).send();

    let res = get("key").await.map_err(|e| format!("No se pudo conectar con OpenRouter: {e}"))?;
    let status = res.status();
    let json: serde_json::Value = res.json().await.map_err(|e| format!("Respuesta ilegible de OpenRouter: {e}"))?;
    if !status.is_success() {
        return Err(format!("OpenRouter respondió {status}: {}", json["error"]["message"].as_str().unwrap_or("clave no válida")));
    }
    let d = &json["data"];
    let mut q = OpenRouterQuota {
        label: d["label"].as_str().unwrap_or("").to_string(),
        usage: d["usage"].as_f64().unwrap_or(0.0),
        limit: d["limit"].as_f64(),
        limit_remaining: d["limit_remaining"].as_f64(),
        usage_daily: d["usage_daily"].as_f64().unwrap_or(0.0),
        usage_weekly: d["usage_weekly"].as_f64().unwrap_or(0.0),
        usage_monthly: d["usage_monthly"].as_f64().unwrap_or(0.0),
        ..Default::default()
    };
    // the account-wide balance needs a management key: when it is refused the per-key numbers still stand
    if let Ok(res) = get("credits").await {
        if res.status().is_success() {
            if let Ok(c) = res.json::<serde_json::Value>().await {
                q.credits_total = c["data"]["total_credits"].as_f64();
                q.credits_used = c["data"]["total_usage"].as_f64();
            }
        }
    }
    Ok(q)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn processes_are_grouped_by_owner() {
        let p = |pid, parent, name: &str, cpu, memory| (pid, parent, name.to_string(), cpu, memory);
        let procs = vec![
            p(10, Some(1), "maquina.exe", 20.0, 100),
            p(11, Some(10), "msedgewebview2.exe", 40.0, 300),
            p(12, Some(11), "msedgewebview2.exe", 0.0, 50),
            p(13, Some(10), "powershell.exe", 8.0, 70),
            p(20, Some(1), "maquina-host.exe", 0.0, 10),
            p(21, Some(20), "pwsh.exe", 4.0, 60),
            p(22, Some(21), "node.exe", 4.0, 200),
            p(30, Some(1), "explorer.exe", 99.0, 999),
        ];
        let usage = group_processes(&procs, 10, Some(20), 4.0);
        assert_eq!(usage.ui, ResourceGroup { cpu: 15.0, memory: 450, processes: 3 });
        assert_eq!(usage.spaces, ResourceGroup { cpu: 2.0, memory: 70, processes: 1 });
        assert_eq!(usage.terminal, ResourceGroup { cpu: 2.0, memory: 270, processes: 3 });
    }

    #[test]
    #[cfg(not(target_os = "linux"))]
    fn listening_rows_are_found_whatever_the_language() {
        let en = "  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       1234";
        let es = "  TCP    [::]:8080              [::]:0                 ESCUCHANDO      77";
        let conn = "  TCP    127.0.0.1:50000        127.0.0.1:3000         ESTABLISHED     55";
        assert_eq!(parse_listening(en), Some(("0.0.0.0:3000".to_string(), 1234)));
        assert_eq!(parse_listening(es), Some(("[::]:8080".to_string(), 77)));
        assert_eq!(parse_listening(conn), None);
        // IPv6 loopback, where Vite and most dev servers listen, and UDP rows that must never count
        let v6 = "  TCP    [::1]:1420             [::]:0                 LISTENING       4242";
        assert_eq!(parse_listening(v6), Some(("[::1]:1420".to_string(), 4242)));
        assert_eq!(parse_listening("  UDP    0.0.0.0:5353           *:*                                    1234"), None);
        assert_eq!(parse_listening("Conexiones activas"), None);
    }

    #[test]
    fn network_rates_prefer_non_loopback_interfaces() {
        assert!(is_loopback_iface("lo"));
        assert!(is_loopback_iface("lo0"));
        assert!(is_loopback_iface("Loopback Pseudo-Interface 1"));
        assert!(!is_loopback_iface("Wi-Fi"));
        assert!(!is_loopback_iface("eth0"));

        let mixed = [("lo", 9000, 9000), ("Wi-Fi", 1500, 300), ("Ethernet", 500, 100)];
        assert_eq!(sum_network_bytes(mixed), (2000, 400));

        let only_loopback = [("lo", 400, 200)];
        assert_eq!(sum_network_bytes(only_loopback), (400, 200));
    }

    #[test]
    fn virtual_and_empty_mounts_are_filtered() {
        assert!(!should_include_disk("C:\\", 0));
        assert!(!should_include_disk("/snap/core20/1234", 1024));
        assert!(!should_include_disk("/System/Volumes/Preboot", 1024));
        assert!(should_include_disk("C:\\", 512_000_000_000));
        assert!(should_include_disk("/", 512_000_000_000));
        assert!(should_include_disk("/home", 512_000_000_000));
    }

    /// Reads this machine and the real subscriptions, so it only runs on demand.
    #[test]
    #[ignore]
    fn machine_and_quotas() {
        let s = tauri::async_runtime::block_on(system_stats()).unwrap();
        println!("cpu {} cores {} mem {}/{} gpu {:?} gpus {} top {:?}", s.cpu, s.cores.len(), s.mem_used, s.mem_total, s.gpu, s.gpus.len(), s.top.first().map(|p| &p.name));
        let p = tauri::async_runtime::block_on(ports_list()).unwrap();
        println!("ports {:?}", p.iter().take(5).map(|r| (r.port, &r.name)).collect::<Vec<_>>());
        let c = tauri::async_runtime::block_on(quota_claude());
        println!("claude {:?}", c.map(|q| q.windows.iter().map(|w| (w.name.clone(), w.used_percent)).collect::<Vec<_>>()));
        let x = tauri::async_runtime::block_on(quota_codex());
        println!("codex {:?}", x.map(|q| q.windows.len()));
    }
}
