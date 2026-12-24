//! Linux (and any other non-Windows system) side of the memory cleaner: the memory split comes from `/proc`; the
//! cleaning steps are Windows-only, so they report «unsupported» and the window hides them.

use super::logic::Step;
use super::types::{Execution, Snapshot, StepResult};
use std::collections::HashMap;

pub struct Reading {
    pub snapshot: Snapshot,
    pub page_reads: Option<u64>,
}

fn kib_table(text: &str) -> HashMap<String, u64> {
    text.lines()
        .filter_map(|line| {
            let (key, rest) = line.split_once(':')?;
            let value: u64 = rest.split_whitespace().next()?.parse().ok()?;
            Some((key.trim().to_string(), value * 1024))
        })
        .collect()
}

pub fn read(_compression_pid: Option<u32>) -> Result<Reading, String> {
    let text = std::fs::read_to_string("/proc/meminfo").map_err(|e| format!("/proc/meminfo: {e}"))?;
    let m = kib_table(&text);
    let get = |k: &str| m.get(k).copied();
    let total = get("MemTotal").ok_or("MemTotal")?;
    let free = get("MemFree");
    let available = get("MemAvailable").or(free).unwrap_or(0);
    let cached = get("Cached").unwrap_or(0) + get("Buffers").unwrap_or(0);
    let snapshot = Snapshot {
        total,
        available,
        free,
        standby: Some(cached.saturating_sub(get("Shmem").unwrap_or(0))),
        modified: Some(get("Dirty").unwrap_or(0) + get("Writeback").unwrap_or(0)),
        compressed: get("Zswap"),
        commit_used: get("Committed_AS").unwrap_or(0),
        commit_limit: get("CommitLimit").unwrap_or(0),
        file_cache: get("Cached"),
    };
    let page_reads = std::fs::read_to_string("/proc/vmstat").ok().and_then(|v| {
        v.lines().find_map(|l| l.strip_prefix("pgmajfault ").and_then(|n| n.trim().parse().ok()))
    });
    Ok(Reading { snapshot, page_reads })
}

fn status_field(pid: u32, key: &str) -> Option<u64> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    kib_table(&text).get(key).copied()
}

pub fn working_set(pid: u32) -> Option<u64> {
    status_field(pid, "VmRSS")
}

pub fn private_bytes(pid: u32) -> Option<u64> {
    status_field(pid, "RssAnon").or_else(|| working_set(pid))
}

pub fn foreground_pid() -> Option<u32> {
    None
}

pub fn process_path(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok().map(|p| p.to_string_lossy().to_string())
}

pub fn file_description(_path: &str) -> Option<String> {
    None
}

pub fn process_name(pid: u32) -> Option<String> {
    std::fs::read_to_string(format!("/proc/{pid}/comm")).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub fn visible_window_pids() -> std::collections::HashSet<u32> {
    std::collections::HashSet::new()
}

pub fn memory_priority(_pid: u32) -> Option<u32> {
    None
}

pub fn set_memory_priority(_pid: u32, _priority: u32) -> bool {
    false
}

pub fn terminate(_pid: u32) -> Result<(), String> {
    Err("unsupported".into())
}

pub fn fullscreen_busy(_own_pid: u32) -> bool {
    false
}

pub fn is_elevated() -> bool {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| s.lines().find(|l| l.starts_with("Uid:")).and_then(|l| l.split_whitespace().nth(2).map(|e| e == "0")))
        .unwrap_or(false)
}

pub fn enable_privileges() -> Vec<String> {
    Vec::new()
}

#[allow(dead_code)]
pub fn trim_process(_pid: u32) -> Result<u64, String> {
    Err("unsupported".into())
}

pub fn execute(steps: &[Step], _pids: &[u32], _admin: bool) -> Execution {
    Execution { results: steps.iter().map(|s| StepResult::skipped(s.as_str(), "unsupported")).collect(), trimmed: Vec::new() }
}

pub const SUPPORTED: bool = false;

/// Swap, zram and pressure stall, from `/proc`.
pub fn linux_memory() -> Option<super::logic::LinuxMemory> {
    let (swap_total, zram) = super::logic::parse_swaps(&std::fs::read_to_string("/proc/swaps").ok()?);
    let stall_pct = std::fs::read_to_string("/proc/pressure/memory").ok().and_then(|t| super::logic::parse_psi(&t)).map(|(_, avg60)| avg60);
    Some(super::logic::LinuxMemory { swap_total, zram, stall_pct })
}

/// The memory modules: reading them needs root on Linux (dmidecode), so nothing is claimed.
pub fn ram_info() -> Option<super::logic::RamInfo> {
    None
}
