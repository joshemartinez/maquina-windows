//! Cross-platform GPU utilization and VRAM telemetry for the system stats monitor.

use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct GpuInfo {
    pub name: String,
    /// Overall busy percentage (0..100), if exposed by the driver / OS counters.
    pub usage: Option<f32>,
    /// Dedicated GPU memory currently in use (bytes), if known.
    pub vram_used: Option<u64>,
    /// Total dedicated GPU memory (bytes), if known.
    pub vram_total: Option<u64>,
}

/// Formats a Win32 LUID using the lowercase `luid_0xHIGH_0xLOW` token present in GPU PDH instance names.
pub(crate) fn luid_tag(high: i32, low: u32) -> String {
    format!("luid_0x{:08x}_0x{:08x}", high as u32, low)
}

fn extract_luid_slice(text: &str) -> Option<(usize, String)> {
    let lower = text.to_ascii_lowercase();
    let idx = lower.find("luid_0x")?;
    let rest = &lower[idx..];
    // Expected form: luid_0xHHHHHHHH_0xLLLLLLLL
    let tag_len = "luid_0x00000000_0x00000000".len();
    if rest.len() < tag_len {
        return None;
    }
    let candidate = &rest[..tag_len];
    let bytes = candidate.as_bytes();
    if bytes[15] != b'_' || bytes[16] != b'0' || bytes[17] != b'x' {
        return None;
    }
    Some((idx, candidate.to_string()))
}

/// Extracts `(luid_tag, engine_key)` from a `\GPU Engine(*)\Utilization Percentage` instance name.
pub(crate) fn parse_gpu_engine_instance(instance: &str) -> Option<(String, String)> {
    let (idx, luid) = extract_luid_slice(instance)?;
    let tail = &instance[idx + luid.len()..];
    let engine = tail.strip_prefix('_').unwrap_or(tail);
    if engine.is_empty() {
        return None;
    }
    Some((luid, engine.to_ascii_lowercase()))
}

/// Extracts `luid_tag` from a `\GPU Adapter Memory(*)\Dedicated Usage` instance name.
pub(crate) fn parse_gpu_memory_luid(instance: &str) -> Option<String> {
    extract_luid_slice(instance).map(|(_, luid)| luid)
}

/// Picks the headline GPU for the compact bar: prefers discrete cards with dedicated VRAM, then active ones.
pub(crate) fn pick_primary_gpu(gpus: &[GpuInfo]) -> Option<GpuInfo> {
    if gpus.is_empty() {
        return None;
    }
    if let Some(active) = gpus.iter().find(|g| g.usage.unwrap_or(0.0) >= 1.0) {
        return Some(active.clone());
    }
    gpus.first().cloned()
}

pub(crate) struct GpuSampler {
    #[cfg(windows)]
    inner: win::WinGpuSampler,
    #[cfg(not(windows))]
    last: Vec<GpuInfo>,
}

impl GpuSampler {
    pub(crate) fn new() -> Self {
        #[cfg(windows)]
        {
            Self {
                inner: win::WinGpuSampler::new(),
            }
        }
        #[cfg(not(windows))]
        {
            Self { last: Vec::new() }
        }
    }

    pub(crate) fn refresh(&mut self) {
        #[cfg(windows)]
        {
            self.inner.refresh();
        }
        #[cfg(target_os = "linux")]
        {
            self.last = linux::sample_gpus();
        }
    }

    pub(crate) fn snapshot(&self) -> (Option<GpuInfo>, Vec<GpuInfo>) {
        #[cfg(windows)]
        let gpus = self.inner.last_gpus.clone();
        #[cfg(not(windows))]
        let gpus = self.last.clone();
        let primary = pick_primary_gpu(&gpus);
        (primary, gpus)
    }
}

#[cfg(windows)]
mod win {
    use super::{luid_tag, parse_gpu_engine_instance, parse_gpu_memory_luid, GpuInfo};
    use std::collections::{HashMap, HashSet};
    use windows::core::PCWSTR;
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
    };
    use windows::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhOpenQueryW, PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT,
        PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_FMT_LARGE, PDH_HCOUNTER, PDH_HQUERY,
        PDH_MORE_DATA,
    };

    #[derive(Clone, Debug)]
    struct DxgiAdapter {
        luid: String,
        name: String,
        vram_total: Option<u64>,
    }

    fn wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn wide_ptr_to_string(ptr: windows::core::PWSTR) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while *ptr.0.add(len) != 0 {
            len += 1;
            if len > 2048 {
                break;
            }
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr.0, len))
    }

    fn enumerate_dxgi_adapters() -> Vec<DxgiAdapter> {
        let mut adapters = Vec::new();
        let mut seen_luids = HashSet::new();
        unsafe {
            let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
                return adapters;
            };
            for index in 0..16 {
                let Ok(adapter) = factory.EnumAdapters1(index) else {
                    break;
                };
                let Ok(desc) = adapter.GetDesc1() else {
                    continue;
                };
                if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                    continue;
                }
                let end = desc
                    .Description
                    .iter()
                    .position(|c| *c == 0)
                    .unwrap_or(desc.Description.len());
                let name = String::from_utf16_lossy(&desc.Description[..end]).trim().to_string();
                if name.is_empty() || name.to_ascii_lowercase().contains("basic render") {
                    continue;
                }
                let luid = luid_tag(desc.AdapterLuid.HighPart, desc.AdapterLuid.LowPart);
                if !seen_luids.insert(luid.clone()) {
                    continue;
                }
                let vram_total = (desc.DedicatedVideoMemory > 0).then_some(desc.DedicatedVideoMemory as u64);
                adapters.push(DxgiAdapter {
                    luid,
                    name,
                    vram_total,
                });
            }
        }
        adapters.sort_by(|a, b| {
            b.vram_total
                .unwrap_or(0)
                .cmp(&a.vram_total.unwrap_or(0))
                .then_with(|| a.name.cmp(&b.name))
        });
        adapters.truncate(4);
        adapters
    }

    struct PdhGpuQuery {
        query: PDH_HQUERY,
        engine: Option<PDH_HCOUNTER>,
        memory: Option<PDH_HCOUNTER>,
    }

    // Handles are exclusively owned by `Monitor`'s mutex and dropped cleanly on the owning struct.
    unsafe impl Send for PdhGpuQuery {}

    impl Drop for PdhGpuQuery {
        fn drop(&mut self) {
            if !self.query.is_invalid() {
                unsafe {
                    let _ = PdhCloseQuery(self.query);
                }
            }
        }
    }

    impl PdhGpuQuery {
        fn open_and_seed() -> Option<Self> {
            let mut query = PDH_HQUERY::default();
            let status = unsafe { PdhOpenQueryW(PCWSTR::null(), 0, &mut query) };
            if status != 0 || query.is_invalid() {
                return None;
            }
            let eng_path = wide_null("\\GPU Engine(*)\\Utilization Percentage");
            let mut engine = PDH_HCOUNTER::default();
            let eng_status =
                unsafe { PdhAddEnglishCounterW(query, PCWSTR(eng_path.as_ptr()), 0, &mut engine) };

            let mem_path = wide_null("\\GPU Adapter Memory(*)\\Dedicated Usage");
            let mut memory = PDH_HCOUNTER::default();
            let mem_status =
                unsafe { PdhAddEnglishCounterW(query, PCWSTR(mem_path.as_ptr()), 0, &mut memory) };

            let q = Self {
                query,
                engine: (eng_status == 0 && !engine.is_invalid()).then_some(engine),
                memory: (mem_status == 0 && !memory.is_invalid()).then_some(memory),
            };
            if q.engine.is_none() && q.memory.is_none() {
                return None;
            }
            unsafe {
                let _ = PdhCollectQueryData(q.query);
            }
            Some(q)
        }

        fn collect(&self) -> bool {
            unsafe { PdhCollectQueryData(self.query) == 0 }
        }

        fn read_items(counter: PDH_HCOUNTER, fmt: PDH_FMT) -> Vec<(String, f64, i64)> {
            let mut out = Vec::new();
            let mut buf_bytes: u32 = 0;
            let mut count: u32 = 0;
            let mut raw: Vec<usize> = Vec::new();
            for _ in 0..3 {
                let ptr = if raw.is_empty() {
                    None
                } else {
                    Some(raw.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>())
                };
                let status = unsafe {
                    PdhGetFormattedCounterArrayW(counter, fmt, &mut buf_bytes, &mut count, ptr)
                };
                if status == PDH_MORE_DATA && buf_bytes > 0 {
                    let words = (buf_bytes as usize).div_ceil(std::mem::size_of::<usize>());
                    raw.resize(words, 0);
                    buf_bytes = (words * std::mem::size_of::<usize>()) as u32;
                    continue;
                }
                if status != 0 || ptr.is_none() || count == 0 {
                    return out;
                }
                let items = unsafe {
                    std::slice::from_raw_parts(
                        raw.as_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>(),
                        count as usize,
                    )
                };
                for item in items {
                    let cstatus = item.FmtValue.CStatus;
                    if cstatus != PDH_CSTATUS_VALID_DATA && cstatus != PDH_CSTATUS_NEW_DATA {
                        continue;
                    }
                    let name = unsafe { wide_ptr_to_string(item.szName) };
                    if name.is_empty() {
                        continue;
                    }
                    let (dbl, large) = unsafe {
                        (
                            item.FmtValue.Anonymous.doubleValue,
                            item.FmtValue.Anonymous.largeValue,
                        )
                    };
                    out.push((name, dbl, large));
                }
                break;
            }
            out
        }
    }

    pub(super) struct WinGpuSampler {
        adapters: Vec<DxgiAdapter>,
        active: Option<PdhGpuQuery>,
        staging: Option<PdhGpuQuery>,
        ticks: u32,
        pub(super) last_gpus: Vec<GpuInfo>,
    }

    impl WinGpuSampler {
        pub(super) fn new() -> Self {
            let adapters = enumerate_dxgi_adapters();
            let active = PdhGpuQuery::open_and_seed();
            let last_gpus = adapters
                .iter()
                .map(|a| GpuInfo {
                    name: a.name.clone(),
                    usage: None,
                    vram_used: None,
                    vram_total: a.vram_total,
                })
                .collect();
            Self {
                adapters,
                active,
                staging: None,
                ticks: 0,
                last_gpus,
            }
        }

        pub(super) fn refresh(&mut self) {
            self.ticks = self.ticks.saturating_add(1);
            // Re-seed a staging query periodically so newly launched processes appear cleanly without losing the baseline delta.
            if self.ticks == 14 && self.staging.is_none() {
                self.staging = PdhGpuQuery::open_and_seed();
            } else if self.ticks >= 15 {
                self.ticks = 0;
                self.adapters = enumerate_dxgi_adapters();
                if let Some(staged) = self.staging.take() {
                    self.active = Some(staged);
                }
            }

            if self.active.is_none() {
                self.active = PdhGpuQuery::open_and_seed();
                return;
            }

            let mut usage_by_luid: HashMap<String, f32> = HashMap::new();
            let mut has_engine_data = false;
            let mut vram_by_luid: HashMap<String, u64> = HashMap::new();
            let mut has_mem_data = false;

            if let Some(q) = &self.active {
                if q.collect() {
                    if let Some(eng) = q.engine {
                        let items = PdhGpuQuery::read_items(eng, PDH_FMT_DOUBLE);
                        if !items.is_empty() {
                            has_engine_data = true;
                        }
                        let mut per_engine: HashMap<String, HashMap<String, f64>> = HashMap::new();
                        for (name, val, _) in items {
                            if !val.is_finite() || val < 0.0 {
                                continue;
                            }
                            if let Some((luid, engine_key)) = parse_gpu_engine_instance(&name) {
                                *per_engine
                                    .entry(luid)
                                    .or_default()
                                    .entry(engine_key)
                                    .or_insert(0.0) += val;
                            }
                        }
                        for (luid, engines) in per_engine {
                            let max_pct = engines
                                .values()
                                .copied()
                                .fold(0.0_f64, f64::max)
                                .clamp(0.0, 100.0) as f32;
                            usage_by_luid.insert(luid, max_pct);
                        }
                    }

                    if let Some(mem) = q.memory {
                        let items = PdhGpuQuery::read_items(mem, PDH_FMT_LARGE);
                        if !items.is_empty() {
                            has_mem_data = true;
                        }
                        for (name, _, large) in items {
                            if large < 0 {
                                continue;
                            }
                            if let Some(luid) = parse_gpu_memory_luid(&name) {
                                *vram_by_luid.entry(luid).or_insert(0) += large as u64;
                            }
                        }
                    }
                }
            }

            self.last_gpus = self
                .adapters
                .iter()
                .map(|a| GpuInfo {
                    name: a.name.clone(),
                    usage: if has_engine_data {
                        Some(usage_by_luid.get(&a.luid).copied().unwrap_or(0.0))
                    } else {
                        None
                    },
                    vram_used: if has_mem_data {
                        vram_by_luid.get(&a.luid).copied().or_else(|| a.vram_total.map(|_| 0))
                    } else {
                        None
                    },
                    vram_total: a.vram_total,
                })
                .collect();
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::GpuInfo;
    use std::fs;
    use std::path::Path;

    fn read_u64(path: &Path) -> Option<u64> {
        fs::read_to_string(path).ok()?.trim().parse::<u64>().ok()
    }

    pub(super) fn sample_gpus() -> Vec<GpuInfo> {
        let mut gpus = Vec::new();
        let Ok(entries) = fs::read_dir("/sys/class/drm") else {
            return gpus;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with("card") || name.contains('-') {
                continue;
            }
            let dev = entry.path().join("device");
            let usage = read_u64(&dev.join("gpu_busy_percent")).map(|v| (v as f32).clamp(0.0, 100.0));
            let vram_used = read_u64(&dev.join("mem_info_vram_used"));
            let vram_total = read_u64(&dev.join("mem_info_vram_total")).filter(|&v| v > 0);
            if usage.is_none() && vram_total.is_none() {
                continue;
            }
            let product = fs::read_to_string(dev.join("product_name"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("GPU ({name})"));
            gpus.push(GpuInfo {
                name: product,
                usage,
                vram_used,
                vram_total,
            });
        }
        gpus.sort_by(|a, b| b.vram_total.unwrap_or(0).cmp(&a.vram_total.unwrap_or(0)));
        gpus.truncate(4);
        gpus
    }
}

#[cfg(test)]
mod tests {
    use super::{
        luid_tag, parse_gpu_engine_instance, parse_gpu_memory_luid, pick_primary_gpu, GpuInfo,
    };

    #[test]
    fn parses_windows_gpu_pdh_instances() {
        assert_eq!(luid_tag(0, 0x1465f), "luid_0x00000000_0x0001465f");
        assert_eq!(
            parse_gpu_engine_instance("pid_11192_luid_0x00000000_0x0001465F_phys_0_eng_0_engtype_3D"),
            Some((
                "luid_0x00000000_0x0001465f".to_string(),
                "phys_0_eng_0_engtype_3d".to_string(),
            ))
        );
        assert_eq!(
            parse_gpu_memory_luid("luid_0x00000000_0x0001465F_phys_0"),
            Some("luid_0x00000000_0x0001465f".to_string())
        );
        assert_eq!(parse_gpu_engine_instance("invalid"), None);
    }

    #[test]
    fn pick_primary_prefers_active_then_discrete() {
        let idle_discrete = GpuInfo {
            name: "NVIDIA RTX".into(),
            usage: Some(0.0),
            vram_used: Some(128_000_000),
            vram_total: Some(4_000_000_000),
        };
        let busy_igpu = GpuInfo {
            name: "AMD Radeon".into(),
            usage: Some(24.0),
            vram_used: Some(200_000_000),
            vram_total: Some(512_000_000),
        };
        let picked = pick_primary_gpu(&[idle_discrete.clone(), busy_igpu]).unwrap();
        assert_eq!(picked.name, "AMD Radeon");

        let idle_only = pick_primary_gpu(&[idle_discrete]).unwrap();
        assert_eq!(idle_only.name, "NVIDIA RTX");
    }
}
