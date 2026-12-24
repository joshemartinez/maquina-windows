//! Decisions of the memory cleaner that need no operating system: which steps each level runs, which processes a
//! level may trim, when the automatic mode acts, how a cleaning is judged afterwards and which processes look like
//! they leak. No dependencies, so `rustc --test` checks it on its own.

use std::collections::{HashMap, HashSet, VecDeque};

const MB: u64 = 1024 * 1024;
#[cfg(test)]
const GB: u64 = 1024 * MB;

/// How hard a cleaning goes. No level throws the standby cache away, so trimmed pages come back from RAM (a soft
/// fault, microseconds) instead of from disk. `Cache` is not a cleaning level but the separate «Vaciar caché» action:
/// it turns the standby cache into free memory, which some games want, and is never automatic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Level {
    Light,
    Normal,
    Deep,
    Cache,
}

impl Level {
    pub fn parse(text: &str) -> Option<Level> {
        match text {
            "light" => Some(Level::Light),
            "normal" => Some(Level::Normal),
            "deep" => Some(Level::Deep),
            "cache" => Some(Level::Cache),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Level::Light => "light",
            Level::Normal => "normal",
            Level::Deep => "deep",
            Level::Cache => "cache",
        }
    }

    /// Smallest working set worth trimming at this level.
    pub fn min_working_set(self) -> u64 {
        match self {
            Level::Light => 32 * MB,
            Level::Normal => 16 * MB,
            Level::Deep | Level::Cache => 4 * MB,
        }
    }

    /// Seconds an app must have gone without being in front before this level trims it. Apps never seen in front
    /// since Maquina started (background programs, tray apps) count as idle.
    pub fn idle_secs(self) -> u64 {
        match self {
            Level::Light => 600,
            Level::Normal => 180,
            Level::Deep | Level::Cache => 0,
        }
    }

    /// Whether apps with a window on screen (not minimized, not on another desktop) keep their memory: trimming a
    /// video or a chat you are looking at shows as stutter.
    pub fn keeps_visible(self) -> bool {
        matches!(self, Level::Light | Level::Normal)
    }

    /// CPU (percent of one core, averaged since the previous sample) above which a process counts as busy and keeps
    /// its memory. «A fondo» trims busy processes too, except the one in front.
    pub fn busy_cpu(self) -> Option<f32> {
        match self {
            Level::Light => Some(2.0),
            Level::Normal => Some(25.0),
            Level::Deep | Level::Cache => None,
        }
    }
}

/// One operation of a cleaning, in the order they run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Step {
    /// Moves the pages of chosen processes to the standby/modified lists (they stay in RAM as cache).
    TrimProcesses,
    /// Writes the modified page list to disk so those pages become standby (reusable).
    FlushModified,
    /// Merges identical pages (Windows 10+).
    CombinePages,
    /// Drops the lowest-priority standby pages (speculative reads, background scans).
    PurgeLowPriorityStandby,
    /// Shrinks the system file cache working set.
    TrimFileCache,
    /// Drops the whole standby cache: memory becomes free, but files will be read again from disk.
    PurgeStandby,
}

impl Step {
    pub fn as_str(self) -> &'static str {
        match self {
            Step::TrimProcesses => "trim_processes",
            Step::FlushModified => "flush_modified",
            Step::CombinePages => "combine_pages",
            Step::PurgeLowPriorityStandby => "purge_low_priority_standby",
            Step::TrimFileCache => "trim_file_cache",
            Step::PurgeStandby => "purge_standby",
        }
    }

    pub fn parse(text: &str) -> Option<Step> {
        [
            Step::TrimProcesses,
            Step::FlushModified,
            Step::CombinePages,
            Step::PurgeLowPriorityStandby,
            Step::TrimFileCache,
            Step::PurgeStandby,
        ]
        .into_iter()
        .find(|s| s.as_str() == text)
    }

    /// Trimming the user's own processes and writing out the modified list work without administrator rights
    /// (checked on Windows 11); the other steps need `SeProfileSingleProcessPrivilege` or `SeIncreaseQuotaPrivilege`.
    pub fn needs_admin(self) -> bool {
        !matches!(self, Step::TrimProcesses | Step::FlushModified)
    }
}

pub fn steps_for(level: Level) -> Vec<Step> {
    match level {
        // trimmed private pages land on the modified list, which is not available memory until it is written out:
        // every level flushes it, or trimming would free nothing. No level purges the standby cache: it already counts
        // as available memory, so purging frees nothing a program can use and only sends Windows back to the disk
        // (measured on the user's machine: 3 of 5 judged «a fondo» cleanings with the purge were counterproductive).
        Level::Light | Level::Normal => vec![Step::TrimProcesses, Step::FlushModified, Step::CombinePages],
        Level::Deep => vec![Step::TrimProcesses, Step::FlushModified, Step::CombinePages, Step::TrimFileCache],
        Level::Cache => vec![Step::FlushModified, Step::PurgeStandby],
    }
}

// ------------------------------------------------------------------------------------------------ which processes

#[derive(Clone, Debug)]
pub struct ProcSample {
    pub pid: u32,
    pub parent: Option<u32>,
    pub name: String,
    /// percent of one core since the previous sample
    pub cpu: f32,
    pub working_set: u64,
}

#[derive(Clone, Copy)]
pub struct TrimContext<'a> {
    pub level: Level,
    /// Maquina itself: it and everything it started (terminals, webviews, agents) are never trimmed
    pub own_pid: u32,
    /// the process of the window in front, if any; every process with its name is kept (multi-process apps)
    pub foreground_pid: Option<u32>,
    /// names the user excluded, with or without «.exe», any case
    pub exclusions: &'a [String],
    /// base names of the apps with a window on screen
    pub visible: &'a HashSet<String>,
    /// base name → seconds since the app was last in front (apps never seen in front are missing)
    pub last_used: &'a HashMap<String, u64>,
    /// base names of the apps that took their memory straight back after earlier trims (see `learn`): only «a fondo»
    /// trims them
    pub learned: &'a HashSet<String>,
}

/// Processes that are never touched: the kernel's own, the session's core, the compositor and the audio engine
/// (trimming them shows as stutter or crackles).
const ALWAYS_KEEP: &[&str] = &[
    "system",
    "system idle process",
    "idle",
    "registry",
    "secure system",
    "memory compression",
    "smss",
    "csrss",
    "wininit",
    "winlogon",
    "services",
    "lsass",
    "lsaiso",
    "dwm",
    "audiodg",
    "fontdrvhost",
    "systemd",
    "init",
    "kthreadd",
];

/// «Chrome.EXE» → «chrome».
pub fn base_name(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    lower.strip_suffix(".exe").map(str::to_string).unwrap_or(lower)
}

pub fn descendants_of(root: u32, procs: &[ProcSample]) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for p in procs {
        if let Some(parent) = p.parent {
            if parent != p.pid {
                children.entry(parent).or_default().push(p.pid);
            }
        }
    }
    let mut out = HashSet::from([root]);
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        for &child in children.get(&pid).map(Vec::as_slice).unwrap_or(&[]) {
            if out.insert(child) {
                stack.push(child);
            }
        }
    }
    out
}

/// Programs that start other programs: the desktop, the Start menu, shells, terminals and game launchers. Child
/// processes inherit their memory priority, so lowering one of these would make every app opened from it start low.
const LAUNCHERS: &[&str] = &[
    "explorer",
    "sihost",
    "startmenuexperiencehost",
    "searchhost",
    "shellexperiencehost",
    "applicationframehost",
    "taskmgr",
    "cmd",
    "powershell",
    "pwsh",
    "conhost",
    "openconsole",
    "windowsterminal",
    "wt",
    "bash",
    "wsl",
    "wslhost",
    "steam",
    "epicgameslauncher",
    "battle.net",
    "galaxyclient",
    "eadesktop",
    "upc",
    "riotclientservices",
    "playnite.desktopapp",
];

pub fn is_launcher(name: &str) -> bool {
    LAUNCHERS.contains(&base_name(name).as_str())
}

fn parents(procs: &[ProcSample]) -> HashMap<u32, u32> {
    procs.iter().filter_map(|p| p.parent.filter(|&pp| pp != p.pid).map(|pp| (p.pid, pp))).collect()
}

/// Every ancestor of these processes (not the processes themselves).
fn ancestors_of(pids: &HashSet<u32>, procs: &[ProcSample]) -> HashSet<u32> {
    let parent = parents(procs);
    let mut out = HashSet::new();
    for &pid in pids {
        let mut current = pid;
        while let Some(&up) = parent.get(&current) {
            if !out.insert(up) {
                break;
            }
            current = up;
        }
    }
    out
}

/// These processes and everything they started.
fn family_below(pids: &HashSet<u32>, procs: &[ProcSample]) -> HashSet<u32> {
    let mut out = HashSet::new();
    for &pid in pids {
        out.extend(descendants_of(pid, procs));
    }
    out
}

/// The processes in use at this level: every process of the app in front and, for «Suave» and «Normal», of the apps
/// on screen and the ones used lately.
fn active_pids(procs: &[ProcSample], ctx: &TrimContext) -> HashSet<u32> {
    let foreground_name = ctx.foreground_pid.and_then(|pid| procs.iter().find(|p| p.pid == pid)).map(|p| base_name(&p.name));
    let idle = ctx.level.idle_secs();
    procs
        .iter()
        .filter(|p| {
            let name = base_name(&p.name);
            Some(p.pid) == ctx.foreground_pid
                || foreground_name.as_deref() == Some(name.as_str())
                || (ctx.level.keeps_visible() && (ctx.visible.contains(&name) || ctx.last_used.get(&name).is_some_and(|&secs| secs < idle)))
        })
        .map(|p| p.pid)
        .collect()
}

/// The processes a cleaning of this level may trim, largest first.
pub fn trim_targets(procs: &[ProcSample], ctx: &TrimContext) -> Vec<u32> {
    let own_tree = descendants_of(ctx.own_pid, procs);
    // what runs inside an app in use (a terminal's shells and tools, a game's helpers) is in use too
    let in_use = family_below(&active_pids(procs, ctx), procs);
    let excluded: HashSet<String> = ctx.exclusions.iter().map(|e| base_name(e)).filter(|e| !e.is_empty()).collect();
    let foreground_name = ctx
        .foreground_pid
        .and_then(|pid| procs.iter().find(|p| p.pid == pid))
        .map(|p| base_name(&p.name));
    let busy = ctx.level.busy_cpu();
    let min_ws = ctx.level.min_working_set();
    let idle = ctx.level.idle_secs();
    let mut chosen: Vec<&ProcSample> = procs
        .iter()
        .filter(|p| {
            let name = base_name(&p.name);
            p.pid > 4
                && !own_tree.contains(&p.pid)
                && !in_use.contains(&p.pid)
                && Some(p.pid) != ctx.foreground_pid
                && foreground_name.as_deref() != Some(name.as_str())
                && !ALWAYS_KEEP.contains(&name.as_str())
                && !excluded.contains(&name)
                && p.working_set >= min_ws
                && busy.map_or(true, |limit| p.cpu < limit)
                && !(ctx.level.keeps_visible() && ctx.visible.contains(&name))
                && ctx.last_used.get(&name).map_or(true, |&secs| secs >= idle)
                && !(ctx.level != Level::Deep && ctx.learned.contains(&name))
        })
        .collect();
    chosen.sort_by(|a, b| b.working_set.cmp(&a.working_set));
    chosen.into_iter().map(|p| p.pid).collect()
}

/// What an automatic cleaning may trim: about twice what it takes to get back a little under the threshold, at least
/// 512 MB and at most a quarter of the RAM. A cleaning that empties 9 GB of working sets to win back 1 GB makes every
/// program fault its pages back in.
pub fn auto_budget(total: u64, used: u64, threshold_pct: f64) -> u64 {
    let goal = (total as f64 * (threshold_pct - 5.0).max(10.0) / 100.0) as u64;
    let needed = used.saturating_sub(goal);
    needed.saturating_mul(2).clamp(512 * MB, (total / 4).max(512 * MB))
}

/// The first targets (largest first) whose working sets add up to the budget; the one that crosses it is included.
pub fn limit_by_budget(targets: &[u32], procs: &[ProcSample], budget: u64) -> Vec<u32> {
    let sizes: HashMap<u32, u64> = procs.iter().map(|p| (p.pid, p.working_set)).collect();
    let mut total = 0u64;
    let mut out = Vec::new();
    for &pid in targets {
        if total >= budget {
            break;
        }
        total += sizes.get(&pid).copied().unwrap_or(0);
        out.push(pid);
    }
    out
}

/// Memory priority: which background processes to lower now and which lowered ones to put back.
#[derive(Debug, Default, PartialEq)]
pub struct PriorityPlan {
    pub lower: Vec<u32>,
    pub restore: Vec<u32>,
    /// untracked processes stuck at the low priority that are in use: back to normal
    pub repair: Vec<u32>,
    /// untracked processes that inherited the low priority from one Maquina lowered: tracked from now on, so they get
    /// it back with their parent
    pub adopt: Vec<u32>,
}

/// Processes a «Suave» cleaning would trim get a low memory priority (their pages are the first Windows reuses when
/// memory runs short, and nothing moves while it does not). A lowered process goes back to its priority as soon as it
/// is in front, on screen, used in the last minutes or excluded; a merely busy moment does not undo it.
/// `lowered`: the processes lowered earlier that are still alive.
/// `inherited`: processes Maquina does not track that sit exactly at the low priority it uses (they inherited it from
/// a parent it lowered, or an earlier Maquina left them so).
pub fn priority_plan(procs: &[ProcSample], ctx: &TrimContext, lowered: &HashSet<u32>, inherited: &HashSet<u32>) -> PriorityPlan {
    let light = TrimContext { level: Level::Light, ..*ctx };
    let active = active_pids(procs, &light);
    // the apps in use, what they started and what started them: lowering a parent would hand the low priority to
    // every program it opens next
    let mut family = family_below(&active, procs);
    family.extend(ancestors_of(&active, procs));
    let names: HashMap<u32, String> = procs.iter().map(|p| (p.pid, base_name(&p.name))).collect();
    let launcher = |pid: &u32| names.get(pid).is_some_and(|n| LAUNCHERS.contains(&n.as_str()));
    let excluded: HashSet<String> = ctx.exclusions.iter().map(|e| base_name(e)).collect();
    let keep = |pid: &u32| family.contains(pid) || launcher(pid) || names.get(pid).is_some_and(|n| excluded.contains(n));
    let lower = trim_targets(procs, &light).into_iter().filter(|pid| !lowered.contains(pid) && !inherited.contains(pid) && !keep(pid)).collect();
    let mut restore: Vec<u32> = procs.iter().map(|p| p.pid).filter(|pid| lowered.contains(pid) && keep(pid)).collect();
    restore.sort_unstable();
    // only what got the low priority from a parent (or a launcher, which hands it on): a process that chose it for
    // itself, like a browser's background tab, keeps it
    let from_parent: HashSet<u32> = inherited_from(procs, lowered, inherited).into_iter().collect();
    let mut repair: Vec<u32> = inherited.iter().copied().filter(|pid| keep(pid) && (launcher(pid) || from_parent.contains(pid))).collect();
    repair.sort_unstable();
    let mut adopt: Vec<u32> = from_parent.into_iter().filter(|pid| !keep(pid)).collect();
    adopt.sort_unstable();
    PriorityPlan { lower, restore, repair, adopt }
}

/// The `inherited` processes (low, untracked) with a low ancestor: they got it from there.
pub fn inherited_from(procs: &[ProcSample], lowered: &HashSet<u32>, inherited: &HashSet<u32>) -> Vec<u32> {
    let low: HashSet<u32> = lowered.iter().chain(inherited.iter()).copied().collect();
    let parent = parents(procs);
    let mut out: Vec<u32> = inherited
        .iter()
        .copied()
        .filter(|pid| {
            let mut current = *pid;
            for _ in 0..64 {
                let Some(&up) = parent.get(&current) else { return false };
                if up != *pid && low.contains(&up) {
                    return true;
                }
                current = up;
            }
            false
        })
        .collect();
    out.sort_unstable();
    out
}

/// During a game: everything in the background but launchers and whatever started the game.
pub fn game_lower_targets(procs: &[ProcSample], ctx: &TrimContext) -> Vec<u32> {
    let deep = TrimContext { level: Level::Deep, ..*ctx };
    let active = active_pids(procs, &deep);
    let up = ancestors_of(&active, procs);
    trim_targets(procs, &deep)
        .into_iter()
        .filter(|pid| !up.contains(pid) && !procs.iter().any(|p| p.pid == *pid && is_launcher(&p.name)))
        .collect()
}

// ------------------------------------------------------------------------------------------------- learning

/// Below this an app's working set says nothing about whether it needed its memory.
pub const LEARN_MIN: u64 = 64 * MB;
/// Times an app has to take its memory straight back before cleanings leave it alone.
pub const LEARN_STRIKES: u8 = 2;

/// After a trim: `before` is the app's working set before it, `later` the same 90 s after. An app back at 60 % or
/// more needed those pages (trimming it only made it fault them in again) and gets a strike; one that stayed under
/// 30 % loses one. Returns the new count, at most 5.
pub fn learn(strikes: u8, before: u64, later: u64) -> u8 {
    if before < LEARN_MIN {
        return strikes;
    }
    if later.saturating_mul(10) >= before.saturating_mul(6) {
        (strikes + 1).min(5)
    } else if later.saturating_mul(10) < before.saturating_mul(3) {
        strikes.saturating_sub(1)
    } else {
        strikes
    }
}

pub fn needs_memory(strikes: u8) -> bool {
    strikes >= LEARN_STRIKES
}

// ---------------------------------------------------------------------------------------------- diagnosis

/// One app in «qué usa la memoria»: its processes added up. Maquina's own tree (webviews, terminals, agents) is one
/// app called «Maquina».
#[derive(Clone, Debug, PartialEq)]
pub struct AppGroup {
    pub key: String,
    pub count: u32,
    pub private: u64,
    pub working_set: u64,
    pub own: bool,
    /// a pid of the group, for finding its executable
    pub sample_pid: u32,
}

/// `private`: private bytes by pid (processes missing from it count with 0). Largest first.
pub fn group_apps(procs: &[ProcSample], private: &HashMap<u32, u64>, own_pid: u32) -> Vec<AppGroup> {
    let own_tree = descendants_of(own_pid, procs);
    let mut groups: HashMap<String, AppGroup> = HashMap::new();
    for p in procs {
        let own = own_tree.contains(&p.pid);
        let key = if own { "maquina".to_string() } else { base_name(&p.name) };
        if key.is_empty() || (p.pid <= 4 && !own) {
            continue;
        }
        let g = groups.entry(key.clone()).or_insert(AppGroup { key, count: 0, private: 0, working_set: 0, own, sample_pid: p.pid });
        g.count += 1;
        g.private += private.get(&p.pid).copied().unwrap_or(0);
        g.working_set += p.working_set;
        if own && p.pid == own_pid {
            g.sample_pid = own_pid;
        }
    }
    let mut out: Vec<AppGroup> = groups.into_values().collect();
    out.sort_by(|a, b| b.private.cmp(&a.private).then_with(|| a.key.cmp(&b.key)));
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Severity {
    Ok,
    Info,
    Warn,
}

impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::Ok => "ok",
            Severity::Info => "info",
            Severity::Warn => "warn",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct CheckInput {
    pub total: u64,
    pub commit_limit: u64,
    /// highest commit charge (percent of the limit) in the last hour
    pub commit_peak_pct: f64,
    /// None where the system does not say (not Windows)
    pub compression: Option<bool>,
    pub other_cleaners: usize,
    pub startup_enabled: usize,
    /// median disk reads per second over the last hour
    pub faults_hour: Option<f64>,
    /// set on Linux: its own rules replace the page-file and commit ones (Linux overcommits by design)
    pub linux: Option<LinuxMemory>,
    /// the memory modules, when the firmware tells
    pub hardware: Option<RamInfo>,
}

/// What is wrong with the machine's memory set-up, most important first; «all_good» when nothing is.
pub fn checks(input: &CheckInput) -> Vec<(&'static str, Severity)> {
    let mut out = Vec::new();
    if input.other_cleaners > 0 {
        out.push(("other_cleaners", Severity::Warn));
    }
    if let Some(linux) = &input.linux {
        linux_checks(linux, &mut out);
    } else if input.total > 0 && input.commit_limit < input.total + 512 * MB {
        out.push(("pagefile_missing", Severity::Warn));
    } else if input.commit_peak_pct >= 90.0 {
        out.push(("commit_high", Severity::Warn));
    }
    if input.compression == Some(false) {
        out.push(("compression_off", Severity::Warn));
    }
    if input.faults_hour.is_some_and(|f| f >= FAULT_PRESSURE) {
        out.push(("paging", Severity::Warn));
    }
    if input.startup_enabled >= 12 {
        out.push(("startup_many", Severity::Info));
    }
    if input.total > 0 && input.total < 7 * 1024 * MB + 512 * MB {
        out.push(("low_ram", Severity::Info));
    }
    if let Some(hardware) = &input.hardware {
        out.extend(hardware_checks(hardware));
    }
    if out.is_empty() {
        out.push(("all_good", Severity::Ok));
    }
    out
}

// ------------------------------------------------------------------------------------------------- startup

/// `%ProgramFiles%\x` with the variables filled in by `lookup` (unknown ones stay as written).
pub fn expand_env(text: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) if end > 0 => match lookup(&after[..end]) {
                Some(value) => {
                    out.push_str(&value);
                    rest = &after[end + 1..];
                }
                None => {
                    out.push('%');
                    rest = after;
                }
            },
            _ => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// The program a «Run» command starts: the quoted path, or everything up to «.exe», or the first word.
pub fn exe_from_command(command: &str) -> Option<String> {
    let c = command.trim();
    if c.is_empty() {
        return None;
    }
    if let Some(quoted) = c.strip_prefix('"') {
        return quoted.split('"').next().map(str::trim).filter(|p| !p.is_empty()).map(str::to_string);
    }
    let lower = c.to_lowercase();
    if let Some(i) = lower.find(".exe") {
        return Some(c[..i + 4].to_string());
    }
    c.split_whitespace().next().map(str::to_string)
}

/// Whether a «StartupApproved» value says enabled. Windows writes 02/06 for enabled and 03/07 for disabled in the
/// first byte; no value means enabled.
pub fn approved_enabled(value: Option<&[u8]>) -> bool {
    value.and_then(|v| v.first()).map_or(true, |b| b & 1 == 0)
}

/// The «StartupApproved» value Windows itself writes: 12 bytes, the state and, when disabled, the moment (FILETIME).
pub fn approved_value(enabled: bool, filetime: u64) -> [u8; 12] {
    let mut v = [0u8; 12];
    if enabled {
        v[0] = 2;
    } else {
        v[0] = 3;
        v[4..].copy_from_slice(&filetime.to_le_bytes());
    }
    v
}

// ------------------------------------------------------------------------------------------------ game mode

/// Seconds in full screen before it counts as a game (a video opened for a moment is not one).
pub const GAME_START_SECS: f64 = 10.0;
/// Seconds out of full screen before the game counts as over (a quick Alt+Tab is not the end).
pub const GAME_END_SECS: f64 = 8.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GameEvent {
    Started,
    Ended,
}

#[derive(Default, Debug)]
pub struct GameWatch {
    pub active: bool,
    since: Option<f64>,
    gone_since: Option<f64>,
}

impl GameWatch {
    pub fn update(&mut self, now: f64, fullscreen: bool) -> Option<GameEvent> {
        if fullscreen {
            self.gone_since = None;
            let since = *self.since.get_or_insert(now);
            if !self.active && now - since >= GAME_START_SECS {
                self.active = true;
                return Some(GameEvent::Started);
            }
        } else {
            self.since = None;
            if self.active {
                let gone = *self.gone_since.get_or_insert(now);
                if now - gone >= GAME_END_SECS {
                    self.active = false;
                    self.gone_since = None;
                    return Some(GameEvent::Ended);
                }
            }
        }
        None
    }
}

/// During a game, with «vaciar caché si hace falta» on: free memory is under 1 GB (or 6 % of the RAM, whichever is
/// more), there is standby cache worth turning into free memory, and the last purge was a minute ago or more. This
/// is the one case where emptying the cache helps (a game asking for lots of memory at once can stutter while
/// Windows repurposes cache pages).
pub fn game_purge_due(total: u64, free: u64, standby: u64, secs_since_last: Option<f64>) -> bool {
    let floor = (1024 * MB).max(total / 100 * 6);
    free < floor && standby > 1024 * MB && secs_since_last.map_or(true, |s| s >= 60.0)
}

// ---------------------------------------------------------------------------------------------- leak groups

#[derive(Clone, Debug, PartialEq)]
pub struct LeakGroup {
    pub name: String,
    pub pids: Vec<u32>,
    pub current: u64,
    pub grown: u64,
    pub per_minute: f64,
    pub minutes: f64,
}

/// Leaks of the same app (several Chrome processes) as one row, largest growth first.
pub fn group_leaks(leaks: &[Leak]) -> Vec<LeakGroup> {
    let mut groups: Vec<LeakGroup> = Vec::new();
    for leak in leaks {
        let key = base_name(&leak.name);
        match groups.iter_mut().find(|g| base_name(&g.name) == key) {
            Some(g) => {
                g.pids.push(leak.pid);
                g.current += leak.current;
                g.grown += leak.growth.grown;
                g.per_minute += leak.growth.per_minute;
                g.minutes = g.minutes.max(leak.growth.minutes);
            }
            None => groups.push(LeakGroup {
                name: leak.name.clone(),
                pids: vec![leak.pid],
                current: leak.current,
                grown: leak.growth.grown,
                per_minute: leak.growth.per_minute,
                minutes: leak.growth.minutes,
            }),
        }
    }
    for g in &mut groups {
        g.pids.sort_unstable();
    }
    groups.sort_by(|a, b| b.grown.cmp(&a.grown));
    groups
}

/// A leak worth a Windows notification: 1 GB or more, and 1 GB more than when it was last notified.
pub fn leak_alert_due(current: u64, last_alerted: Option<u64>) -> bool {
    const GB: u64 = 1024 * MB;
    current >= GB && last_alerted.map_or(true, |at| current >= at + GB)
}

/// Other RAM cleaners, by process name. Running next to Maquina's, they keep throwing the standby cache away (the
/// machine then reads the same files from disk again and again), and two cleaners fight each other.
const OTHER_CLEANERS: &[(&str, &str)] = &[
    ("memreduct", "Mem Reduct"),
    ("intelligent standby list cleaner islc", "ISLC"),
    ("islc", "ISLC"),
    ("wisememoryoptimzer", "Wise Memory Optimizer"),
    ("wisememoryoptimizer", "Wise Memory Optimizer"),
    ("cleanmem", "CleanMem"),
    ("cleanmem mini monitor", "CleanMem"),
    ("mz ram booster", "Mz RAM Booster"),
    ("ramrush", "RAMRush"),
];

/// The other cleaner a process name belongs to, if any.
pub fn other_cleaner(name: &str) -> Option<&'static str> {
    let base = base_name(name);
    OTHER_CLEANERS.iter().find(|(key, _)| *key == base).map(|(_, label)| *label)
}

/// The other cleaners among these process names, each once, in a stable order.
pub fn other_cleaners<'a>(names: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for name in names {
        if let Some(label) = other_cleaner(name) {
            if !found.iter().any(|f| f == label) {
                found.push(label.to_string());
            }
        }
    }
    found.sort();
    found
}

// -------------------------------------------------------------------------------------------------- automatic mode

#[derive(Clone, Debug, PartialEq)]
pub struct AutoConfig {
    pub enabled: bool,
    /// RAM in use (percent) that starts a cleaning
    pub threshold_pct: f64,
    /// minimum seconds between two automatic cleanings
    pub cooldown_secs: u64,
    /// the strongest level the automatic mode may use («a fondo» is never automatic)
    pub max_level: Level,
    /// wait while a game, video or presentation fills the screen
    pub skip_fullscreen: bool,
}

#[derive(Clone, Debug)]
pub struct AutoInput {
    pub now_secs: u64,
    pub used_pct: f64,
    pub commit_pct: f64,
    /// pages read from disk per second lately (median of recent readings); None when not known yet
    pub faults: Option<f64>,
    pub fullscreen: bool,
    pub last_clean_secs: Option<u64>,
    /// automatic cleanings in a row that freed little or made the system read from disk; each one doubles the wait
    pub backoff: u32,
    /// at the pace of the last minutes, RAM fills up within five minutes: clean before it does
    pub soon_full: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AutoIdle {
    Disabled,
    BelowThreshold,
    /// RAM is over the threshold but Windows is not short of it (no disk reads, commit fine): nothing to gain
    Calm,
    Fullscreen,
    Cooldown { remaining_secs: u64 },
}

/// Commit charge (percent of the commit limit) where programs start failing to allocate: clean even if RAM looks fine.
pub const COMMIT_PRESSURE_PCT: f64 = 90.0;
/// Above the threshold by this much (or near the commit limit) the automatic mode goes one level up.
const ESCALATE_MARGIN_PCT: f64 = 7.0;
/// Pages read from disk per second (sustained) that mean programs are waiting for memory. An idle Windows reads a few
/// dozen; loading a game or compiling can go over a hundred for a moment, which the median of recent readings hides.
pub const FAULT_PRESSURE: f64 = 200.0;
/// RAM in use where there is too little left to wait for disk reads to show it.
pub const CRITICAL_USED_PCT: f64 = 95.0;

pub fn effective_cooldown(cfg: &AutoConfig, backoff: u32) -> u64 {
    cfg.cooldown_secs.max(30).saturating_mul(1u64 << backoff.min(4))
}

pub fn decide_auto(cfg: &AutoConfig, input: &AutoInput) -> Result<Level, AutoIdle> {
    if !cfg.enabled {
        return Err(AutoIdle::Disabled);
    }
    let commit = input.commit_pct >= COMMIT_PRESSURE_PCT;
    if !commit && input.used_pct < cfg.threshold_pct {
        return Err(AutoIdle::BelowThreshold);
    }
    // a full RAM alone is not pressure: Windows keeps it full of cache on purpose. It is when programs have to wait
    // for the disk (or the commit limit is near, or almost nothing is left) that a cleaning helps.
    let paging = input.faults.map_or(true, |f| f >= FAULT_PRESSURE) || input.soon_full;
    if !commit && !paging && input.used_pct < CRITICAL_USED_PCT {
        return Err(AutoIdle::Calm);
    }
    if let Some(last) = input.last_clean_secs {
        let wait = effective_cooldown(cfg, input.backoff);
        let since = input.now_secs.saturating_sub(last);
        if since < wait {
            return Err(AutoIdle::Cooldown { remaining_secs: wait - since });
        }
    }
    if cfg.skip_fullscreen && input.fullscreen {
        return Err(AutoIdle::Fullscreen);
    }
    let strong = input.used_pct >= cfg.threshold_pct + ESCALATE_MARGIN_PCT || input.commit_pct >= 95.0;
    let wanted = if strong { Level::Normal } else { Level::Light };
    Ok(wanted.min(cfg.max_level).min(Level::Normal))
}

// ------------------------------------------------------------------------------------------------------- verdict

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Pending,
    /// freed a useful amount and the system did not have to read it back from disk
    Useful,
    /// freed almost nothing
    Little,
    /// freed memory, but the programs took it back within the minute and a half after
    Temporary,
    /// the system went to disk much more than before: the cleaning threw away memory that was in use
    Counterproductive,
}

impl Verdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Verdict::Pending => "pending",
            Verdict::Useful => "useful",
            Verdict::Little => "little",
            Verdict::Temporary => "temporary",
            Verdict::Counterproductive => "counterproductive",
        }
    }
}

/// Less than this is not worth telling apart from the noise of a running machine.
pub const MEANINGFUL_FREED: i64 = 64 * MB as i64;

/// `freed`: RAM in use before minus right after. `kept`: RAM in use before minus 90 s later (None where it does not
/// apply). `faults_*`: pages read from disk per second before the cleaning and in the half minute after it, each the
/// median of several readings so one burst does not decide (None where the system does not tell).
pub fn judge(freed: i64, kept: Option<i64>, faults_before: Option<f64>, faults_after: Option<f64>) -> Verdict {
    if let (Some(before), Some(after)) = (faults_before, faults_after) {
        if after > before * 2.5 + 100.0 {
            return Verdict::Counterproductive;
        }
    }
    if freed < MEANINGFUL_FREED {
        return Verdict::Little;
    }
    // less than a quarter still free after 90 s: the programs needed it and took it back
    if kept.is_some_and(|k| k < freed / 4) {
        return Verdict::Temporary;
    }
    Verdict::Useful
}

/// Median rate (per second) of a cumulative counter, from readings `(seconds, count)` in time order, over the readings
/// of the last `window` seconds. Pairs closer than 1.5 s apart are skipped (too noisy). None without two usable readings.
pub fn median_rate(readings: &[(f64, u64)], window: f64) -> Option<f64> {
    let &(last, _) = readings.last()?;
    let recent: Vec<(f64, u64)> = readings.iter().copied().filter(|(t, _)| last - t <= window).collect();
    let mut rates: Vec<f64> = Vec::new();
    let mut anchor = *recent.first()?;
    for &(t, c) in &recent[1..] {
        if t - anchor.0 >= 1.5 {
            rates.push(c.saturating_sub(anchor.1) as f64 / (t - anchor.0));
            anchor = (t, c);
        }
    }
    if rates.is_empty() {
        return None;
    }
    rates.sort_by(|a, b| a.total_cmp(b));
    let mid = rates.len() / 2;
    Some(if rates.len() % 2 == 1 { rates[mid] } else { (rates[mid - 1] + rates[mid]) / 2.0 })
}

// --------------------------------------------------------------------------------------------------------- leaks

#[derive(Clone, Debug, PartialEq)]
pub struct Growth {
    /// bytes gained over the window
    pub grown: u64,
    pub per_minute: f64,
    pub minutes: f64,
}

/// Steady growth in (seconds, bytes) samples: at least 10 minutes and 8 samples, +256 MB and +30 %, a rising
/// straight line that explains the data well (R² ≥ 0.8) and mostly rising steps. A process that loads a project
/// and then stays flat does not pass the line test.
pub fn detect_growth(samples: &[(f64, u64)]) -> Option<Growth> {
    if samples.len() < 8 {
        return None;
    }
    let (t0, first) = samples[0];
    let (t1, last) = samples[samples.len() - 1];
    let minutes = (t1 - t0) / 60.0;
    if minutes < 10.0 || last <= first {
        return None;
    }
    let grown = last - first;
    if grown < 256 * MB || (last as f64) < first as f64 * 1.3 {
        return None;
    }
    let rising = samples.windows(2).filter(|w| w[1].1 >= w[0].1).count();
    if (rising as f64) < (samples.len() - 1) as f64 * 0.7 {
        return None;
    }
    let n = samples.len() as f64;
    let mean_x = samples.iter().map(|s| s.0).sum::<f64>() / n;
    let mean_y = samples.iter().map(|s| s.1 as f64).sum::<f64>() / n;
    let (mut sxy, mut sxx, mut syy) = (0.0, 0.0, 0.0);
    for &(x, y) in samples {
        let (dx, dy) = (x - mean_x, y as f64 - mean_y);
        sxy += dx * dy;
        sxx += dx * dx;
        syy += dy * dy;
    }
    if sxx <= 0.0 || syy <= 0.0 {
        return None;
    }
    let slope = sxy / sxx;
    let r2 = (sxy * sxy) / (sxx * syy);
    if slope <= 0.0 || r2 < 0.8 {
        return None;
    }
    Some(Growth { grown, per_minute: slope * 60.0, minutes })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Leak {
    pub pid: u32,
    pub name: String,
    pub current: u64,
    pub growth: Growth,
}

struct Track {
    name: String,
    samples: VecDeque<(f64, u64)>,
}

/// Follows the private memory of every process over time. A process is keyed by pid and start time, so a reused pid
/// starts a new history.
#[derive(Default)]
pub struct LeakTracker {
    tracks: HashMap<(u32, u64), Track>,
}

/// One sample a minute, forty minutes of history.
pub const LEAK_SAMPLE_SECS: f64 = 55.0;
const LEAK_WINDOW: usize = 40;
/// Smaller processes are not worth a warning, however they grow.
const LEAK_MIN_CURRENT: u64 = 300 * MB;

impl LeakTracker {
    /// `procs`: (pid, start time, name, private bytes)
    pub fn update(&mut self, now: f64, procs: &[(u32, u64, String, u64)]) {
        let alive: HashSet<(u32, u64)> = procs.iter().map(|p| (p.0, p.1)).collect();
        self.tracks.retain(|key, _| alive.contains(key));
        for (pid, start, name, bytes) in procs {
            let track = self
                .tracks
                .entry((*pid, *start))
                .or_insert_with(|| Track { name: name.clone(), samples: VecDeque::new() });
            if track.samples.back().map_or(true, |(t, _)| now - t >= LEAK_SAMPLE_SECS) {
                track.samples.push_back((now, *bytes));
                while track.samples.len() > LEAK_WINDOW {
                    track.samples.pop_front();
                }
            }
        }
    }

    pub fn leaks(&self, ignored: &HashSet<String>) -> Vec<Leak> {
        let mut out: Vec<Leak> = self
            .tracks
            .iter()
            .filter(|(_, t)| !ignored.contains(&base_name(&t.name)))
            .filter_map(|((pid, _), t)| {
                let current = t.samples.back()?.1;
                if current < LEAK_MIN_CURRENT {
                    return None;
                }
                let samples: Vec<(f64, u64)> = t.samples.iter().copied().collect();
                detect_growth(&samples).map(|growth| Leak { pid: *pid, name: t.name.clone(), current, growth })
            })
            .collect();
        out.sort_by(|a, b| b.growth.grown.cmp(&a.growth.grown));
        out
    }

    #[cfg(test)]
    pub fn tracked(&self) -> usize {
        self.tracks.len()
    }
}

// ------------------------------------------------------------------------------------------- automatic tuning

/// What the history of automatic cleanings says about the automatic mode.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AutoTuning {
    /// percentage points added to the user's threshold
    pub threshold_shift: f64,
    /// strongest level allowed from now on, when the history asks for a softer one
    pub max_level: Option<Level>,
    /// "counterproductive", "not_helping" or "little_effect"; None when nothing changes
    pub reason: Option<&'static str>,
}

/// How many of the latest judged automatic cleanings are weighed.
pub const TUNE_WINDOW: usize = 6;

/// Learns from the verdicts of the latest automatic cleanings (newest first; "pending" ones are skipped). Cleanings
/// that kept being thrown back or made Windows read from disk make the mode wait for more memory in use and stay at
/// «Suave»; useful ones leave it as the user set it. Older verdicts drop out, so it relaxes by itself.
pub fn tune_auto(verdicts: &[&str]) -> AutoTuning {
    let judged: Vec<&str> = verdicts.iter().copied().filter(|v| *v != "pending").take(TUNE_WINDOW).collect();
    let counter = judged.iter().filter(|v| **v == "counterproductive").count();
    let bad = judged.iter().filter(|v| matches!(**v, "counterproductive" | "temporary" | "little")).count();
    if counter >= 2 {
        AutoTuning { threshold_shift: 6.0, max_level: Some(Level::Light), reason: Some("counterproductive") }
    } else if judged.len() >= 4 && bad * 3 >= judged.len() * 2 {
        AutoTuning { threshold_shift: 4.0, max_level: Some(Level::Light), reason: Some("not_helping") }
    } else if judged.len() >= 3 && bad * 2 >= judged.len() {
        AutoTuning { threshold_shift: 2.0, max_level: None, reason: Some("little_effect") }
    } else {
        AutoTuning { threshold_shift: 0.0, max_level: None, reason: None }
    }
}

impl AutoConfig {
    /// The configuration with the tuning applied (the threshold never goes past 97 %).
    pub fn tuned(&self, tuning: &AutoTuning) -> AutoConfig {
        AutoConfig {
            threshold_pct: (self.threshold_pct + tuning.threshold_shift).min(97.0),
            max_level: tuning.max_level.map_or(self.max_level, |l| l.min(self.max_level)),
            ..self.clone()
        }
    }
}

// --------------------------------------------------------------------------------------------------- forecast

/// Seconds until a percentage reaches `limit`, from the straight line that best fits the readings `(seconds, pct)` of
/// the last `window` seconds. None when it is flat or going down, when it grows less than 3 points over the window
/// (noise), when there are fewer than 2 minutes of readings, or when it is further away than `horizon`.
pub fn forecast(points: &[(f64, f64)], limit: f64, window: f64, horizon: f64) -> Option<f64> {
    let (&(last_t, last_v), _) = points.split_last()?;
    if last_v >= limit {
        return Some(0.0);
    }
    let recent: Vec<(f64, f64)> = points.iter().copied().filter(|(t, _)| *t >= last_t - window).collect();
    if recent.len() < 6 || last_t - recent[0].0 < 120.0 {
        return None;
    }
    let n = recent.len() as f64;
    let mean_t = recent.iter().map(|p| p.0).sum::<f64>() / n;
    let mean_v = recent.iter().map(|p| p.1).sum::<f64>() / n;
    let num: f64 = recent.iter().map(|(t, v)| (t - mean_t) * (v - mean_v)).sum();
    let den: f64 = recent.iter().map(|(t, _)| (t - mean_t).powi(2)).sum();
    if den <= 0.0 {
        return None;
    }
    let slope = num / den;
    let span = last_t - recent[0].0;
    if slope <= 0.0 || slope * span < 3.0 {
        return None;
    }
    // from where the line is now, not from the last reading alone (one spike would move it)
    let now_v = mean_v + slope * (last_t - mean_t);
    let secs = ((limit - now_v) / slope).max(0.0);
    (secs <= horizon).then_some(secs)
}

/// The app whose memory grew the most between two readings `(app → bytes)`, if it grew at all.
pub fn top_grower(old: &HashMap<String, u64>, new: &HashMap<String, u64>) -> Option<(String, u64)> {
    new.iter()
        .filter_map(|(k, &now)| {
            let before = old.get(k).copied().unwrap_or(0);
            (now > before).then(|| (k.clone(), now - before))
        })
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
}

// ------------------------------------------------------------------------------------------------- app limits

/// Below this the limit is not taken seriously (a typo of «4» meaning MB).
pub const LIMIT_MIN: u64 = 256 * MB;

/// Which processes of an app over its memory limit get trimmed: largest first, until about the excess plus a tenth
/// of the limit is covered (so it does not trim again a moment later). `procs` are `(pid, working set)`; the
/// process in front is trimmed only if the others are not enough.
pub fn limit_trims(procs: &[(u32, u64)], limit: u64, front: Option<u32>) -> Vec<u32> {
    let total: u64 = procs.iter().map(|p| p.1).sum();
    if limit < LIMIT_MIN || total <= limit {
        return Vec::new();
    }
    let goal = total - limit + limit / 10;
    let mut sorted: Vec<(u32, u64)> = procs.to_vec();
    // the process in front goes last; the rest largest first
    sorted.sort_by(|a, b| (Some(a.0) == front).cmp(&(Some(b.0) == front)).then(b.1.cmp(&a.1)));
    let mut out = Vec::new();
    let mut covered = 0u64;
    for (pid, ws) in sorted {
        if covered >= goal {
            break;
        }
        if ws < 8 * MB {
            continue;
        }
        out.push(pid);
        covered += ws;
    }
    out
}

// ---------------------------------------------------------------------------------------------------- hardware

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RamModule {
    pub capacity: u64,
    /// rated MHz (MT/s)
    pub speed: u32,
    /// what it runs at
    pub configured: u32,
    /// «P0 CHANNEL A», «BANK 1»…
    pub bank: String,
    pub locator: String,
    /// "DDR4", "DDR5"… or "" when unknown
    pub kind: String,
    pub manufacturer: String,
    pub part: String,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RamInfo {
    pub modules: Vec<RamModule>,
    /// memory slots on the board (0 when unknown)
    pub slots: u32,
    /// the most the board takes (0 when unknown)
    pub max_capacity: u64,
}

/// SMBIOS memory type → name.
pub fn ram_kind(code: u32) -> &'static str {
    match code {
        20 => "DDR",
        21 => "DDR2",
        24 => "DDR3",
        26 => "DDR4",
        27 => "LPDDR",
        28 => "LPDDR2",
        29 => "LPDDR3",
        30 => "LPDDR4",
        34 => "DDR5",
        35 => "LPDDR5",
        _ => "",
    }
}

/// The channel letter in a bank label («P0 CHANNEL A» → 'A'), when the firmware names it.
fn channel_of(bank: &str) -> Option<char> {
    let upper = bank.to_uppercase();
    let at = upper.find("CHANNEL")?;
    upper[at + 7..].trim().chars().next().filter(|c| c.is_ascii_alphanumeric())
}

impl RamInfo {
    /// Channels in use: Some(1) with one module or all on the same named channel, Some(n) when the labels say so,
    /// None when the firmware does not tell (then nothing is claimed).
    pub fn channels(&self) -> Option<usize> {
        if self.modules.len() == 1 {
            return Some(1);
        }
        let named: Option<HashSet<char>> = self.modules.iter().map(|m| channel_of(&m.bank)).collect();
        named.map(|set| set.len())
    }
}

/// What the memory modules say: one channel (half the bandwidth), running below their rated speed, mixed modules.
pub fn hardware_checks(info: &RamInfo) -> Vec<(&'static str, Severity)> {
    let mut out = Vec::new();
    if info.modules.is_empty() {
        return out;
    }
    // soldered memory reports one module and is often dual channel inside: only a socket can be said to be alone
    let soldered = info.modules.iter().all(|m| m.kind.starts_with("LP"));
    if info.channels() == Some(1) && !soldered {
        out.push(("single_channel", Severity::Warn));
    }
    if info.modules.iter().any(|m| m.speed > 0 && m.configured > 0 && (m.configured as f64) < m.speed as f64 * 0.95) {
        out.push(("ram_slow", Severity::Info));
    }
    let first = &info.modules[0];
    if info.modules.iter().any(|m| m.capacity != first.capacity || (m.speed != first.speed && m.speed > 0 && first.speed > 0)) {
        out.push(("ram_mixed", Severity::Info));
    }
    out
}

// ------------------------------------------------------------------------------------------------------ Linux

/// What Linux says about its memory setup.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LinuxMemory {
    pub swap_total: u64,
    /// a zram device is used as swap
    pub zram: bool,
    /// share of the last minute some program waited for memory (PSI «some avg60»), percent
    pub stall_pct: Option<f64>,
}

#[cfg_attr(windows, allow(dead_code))] // used on Linux
/// `/proc/pressure/memory` → (some avg10, some avg60).
pub fn parse_psi(text: &str) -> Option<(f64, f64)> {
    let line = text.lines().find(|l| l.starts_with("some "))?;
    let field = |key: &str| line.split_whitespace().find_map(|w| w.strip_prefix(key)).and_then(|v| v.parse::<f64>().ok());
    Some((field("avg10=")?, field("avg60=")?))
}

#[cfg_attr(windows, allow(dead_code))] // used on Linux
/// `/proc/swaps` → (total bytes, uses zram).
pub fn parse_swaps(text: &str) -> (u64, bool) {
    let mut total = 0;
    let mut zram = false;
    for line in text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 3 {
            total += cols[2].parse::<u64>().unwrap_or(0) * 1024;
            zram |= cols[0].contains("zram");
        }
    }
    (total, zram)
}

fn linux_checks(linux: &LinuxMemory, out: &mut Vec<(&'static str, Severity)>) {
    if linux.swap_total == 0 {
        out.push(("no_swap", Severity::Warn));
    } else if !linux.zram {
        out.push(("zram_off", Severity::Info));
    }
    if linux.stall_pct.is_some_and(|p| p >= 10.0) {
        out.push(("stall", Severity::Warn));
    }
}

#[cfg_attr(windows, allow(dead_code))] // used on Linux
/// One autostart `.desktop` file, as Linux desktops read it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DesktopEntry {
    pub name: String,
    pub exec: String,
    pub hidden: bool,
    /// `X-GNOME-Autostart-enabled=false`
    pub gnome_disabled: bool,
}

#[cfg_attr(windows, allow(dead_code))] // used on Linux
impl DesktopEntry {
    pub fn enabled(&self) -> bool {
        !self.hidden && !self.gnome_disabled
    }
}

#[cfg_attr(windows, allow(dead_code))] // used on Linux
/// Reads the `[Desktop Entry]` group (other groups, like actions, are ignored; `Name[es]` is not `Name`).
pub fn parse_desktop(text: &str) -> DesktopEntry {
    let mut entry = DesktopEntry::default();
    let mut in_main = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_main = line == "[Desktop Entry]";
            continue;
        }
        if !in_main {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        let (key, value) = (key.trim(), value.trim());
        match key {
            "Name" => entry.name = value.to_string(),
            "Exec" => entry.exec = value.to_string(),
            "Hidden" => entry.hidden = value.eq_ignore_ascii_case("true"),
            "X-GNOME-Autostart-enabled" => entry.gnome_disabled = value.eq_ignore_ascii_case("false"),
            _ => {}
        }
    }
    entry
}

#[cfg_attr(windows, allow(dead_code))] // used on Linux
/// The program an `Exec=` line runs: the first word (or quoted path) without `env VAR=x` in front.
pub fn exec_program(exec: &str) -> Option<String> {
    let mut rest = exec.trim();
    if let Some(after) = rest.strip_prefix("env ") {
        rest = after.trim_start();
        while let Some(word) = rest.split_whitespace().next() {
            if word.contains('=') && !word.starts_with('/') && !word.starts_with('"') {
                rest = rest[word.len()..].trim_start();
            } else {
                break;
            }
        }
    }
    let program = match rest.strip_prefix('"') {
        Some(quoted) => quoted.split('"').next()?,
        None => rest.split_whitespace().next()?,
    };
    (!program.is_empty() && !program.starts_with('%')).then(|| program.to_string())
}

#[cfg_attr(windows, allow(dead_code))] // used on Linux
/// The file with the entry switched on or off: `Hidden=` set in `[Desktop Entry]` and the GNOME key, if present,
/// made to agree. Everything else is kept as written.
pub fn set_desktop_enabled(text: &str, enabled: bool) -> String {
    let hidden = if enabled { "false" } else { "true" };
    let mut out: Vec<String> = Vec::new();
    let mut in_main = false;
    let mut wrote = false;
    let mut saw_main = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            if in_main && !wrote {
                out.push(format!("Hidden={hidden}"));
                wrote = true;
            }
            in_main = trimmed == "[Desktop Entry]";
            saw_main |= in_main;
            out.push(line.to_string());
            continue;
        }
        if in_main {
            if let Some((key, _)) = trimmed.split_once('=') {
                match key.trim() {
                    "Hidden" => {
                        if !wrote {
                            out.push(format!("Hidden={hidden}"));
                            wrote = true;
                        }
                        continue;
                    }
                    "X-GNOME-Autostart-enabled" => {
                        out.push(format!("X-GNOME-Autostart-enabled={enabled}"));
                        continue;
                    }
                    _ => {}
                }
            }
        }
        out.push(line.to_string());
    }
    if !saw_main {
        out.insert(0, "[Desktop Entry]".to_string());
        in_main = true;
    }
    if in_main && !wrote {
        // the main group runs to the end: the key goes after its last line with content
        let at = out.iter().rposition(|l| !l.trim().is_empty()).map_or(out.len(), |i| i + 1);
        out.insert(at, format!("Hidden={hidden}"));
    }
    let mut text = out.join("\n");
    text.push('\n');
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc(pid: u32, parent: Option<u32>, name: &str, cpu: f32, mb: u64) -> ProcSample {
        ProcSample { pid, parent, name: name.into(), cpu, working_set: mb * MB }
    }

    #[test]
    fn levels_and_steps_round_trip() {
        for level in [Level::Light, Level::Normal, Level::Deep] {
            assert_eq!(Level::parse(level.as_str()), Some(level));
            assert_eq!(steps_for(level)[0], Step::TrimProcesses, "trimming runs first");
            for step in steps_for(level) {
                assert_eq!(Step::parse(step.as_str()), Some(step));
            }
            // no cleaning level throws the standby cache away: it is available memory already
            assert!(!steps_for(level).contains(&Step::PurgeStandby), "{level:?}");
            assert!(!steps_for(level).contains(&Step::PurgeLowPriorityStandby), "{level:?}");
        }
        assert_eq!(Level::parse("cache"), Some(Level::Cache));
        assert_eq!(Level::parse("fuerte"), None);
        // the separate «Vaciar caché» action is the only one that purges, and it trims nobody
        assert_eq!(steps_for(Level::Cache), vec![Step::FlushModified, Step::PurgeStandby]);
        assert!(steps_for(Level::Deep).contains(&Step::TrimFileCache));
        assert!(!steps_for(Level::Normal).contains(&Step::TrimFileCache));
        assert!(!Step::TrimProcesses.needs_admin());
        assert!(!Step::FlushModified.needs_admin());
        for level in [Level::Light, Level::Normal, Level::Deep] {
            let steps = steps_for(level);
            let trim = steps.iter().position(|s| *s == Step::TrimProcesses).unwrap();
            let flush = steps.iter().position(|s| *s == Step::FlushModified).expect("every level writes out what it trimmed");
            assert!(trim < flush);
        }
        assert!(Step::PurgeStandby.needs_admin());
    }

    #[test]
    fn trimming_keeps_the_front_app_maquina_and_the_system() {
        let procs = vec![
            proc(4, None, "System", 0.0, 500),
            proc(100, None, "explorer.exe", 0.0, 200),
            proc(200, Some(100), "maquina.exe", 0.0, 900),
            proc(201, Some(200), "msedgewebview2.exe", 0.0, 400),
            proc(202, Some(201), "pwsh.exe", 0.0, 120),
            proc(300, Some(100), "chrome.exe", 0.0, 600),
            proc(301, Some(300), "chrome.exe", 0.0, 300),
            proc(400, Some(100), "Discord.exe", 0.5, 350),
            proc(500, None, "dwm.exe", 0.0, 300),
            proc(501, None, "audiodg.exe", 0.0, 40),
            proc(600, Some(100), "Spotify.exe", 0.0, 250),
            proc(700, Some(100), "tiny.exe", 0.0, 8),
            proc(800, Some(100), "cargo.exe", 80.0, 900),
            proc(900, Some(100), "Code.exe", 10.0, 700),
        ];
        let exclusions = vec!["SPOTIFY".to_string()];
        let (visible, last_used) = (HashSet::new(), HashMap::new());
        let learned = HashSet::new();
        let ctx = TrimContext { level: Level::Light, own_pid: 200, foreground_pid: Some(300), exclusions: &exclusions, visible: &visible, last_used: &last_used, learned: &learned };
        // chrome is in front (every chrome process stays), maquina's tree stays, dwm/audiodg/system stay, Spotify is
        // excluded, tiny is too small, cargo and Code are busy
        assert_eq!(trim_targets(&procs, &ctx), vec![400, 100]);

        // normal trims moderately busy processes, still not the very busy one
        let ctx = TrimContext { level: Level::Normal, ..ctx };
        assert_eq!(trim_targets(&procs, &ctx), vec![900, 400, 100]);

        // deep trims busy ones and small ones too, but never the front app, Maquina or the system
        let ctx = TrimContext { level: Level::Deep, ..ctx };
        assert_eq!(trim_targets(&procs, &ctx), vec![800, 900, 400, 100, 700]);
    }

    #[test]
    fn other_cleaners_are_recognised_once() {
        let names = ["memreduct.exe", "Intelligent standby list cleaner ISLC.exe", "chrome.exe", "MEMREDUCT.EXE", "explorer.exe"];
        assert_eq!(other_cleaners(names), vec!["ISLC".to_string(), "Mem Reduct".to_string()]);
        assert!(other_cleaners(["maquina.exe", "memory compression"]).is_empty());
        assert_eq!(other_cleaner("MemReduct.EXE"), Some("Mem Reduct"));
        assert_eq!(other_cleaner("memreducer.exe"), None, "only exact names, never a lookalike");
    }

    #[test]
    fn a_parent_cycle_does_not_hang() {
        let procs = vec![proc(10, Some(11), "a.exe", 0.0, 100), proc(11, Some(10), "b.exe", 0.0, 100), proc(12, Some(12), "c.exe", 0.0, 100)];
        let (visible, last_used) = (HashSet::new(), HashMap::new());
        let learned = HashSet::new();
        let ctx = TrimContext { level: Level::Light, own_pid: 10, foreground_pid: None, exclusions: &[], visible: &visible, last_used: &last_used, learned: &learned };
        assert_eq!(trim_targets(&procs, &ctx), vec![12]);
    }

    fn desk() -> Vec<ProcSample> {
        vec![
            proc(5, None, "explorer.exe", 0.0, 200),
            proc(2, None, "maquina.exe", 0.0, 900),
            proc(10, Some(5), "Discord.exe", 0.5, 400),
            proc(11, Some(10), "Discord.exe", 0.1, 300),
            proc(20, Some(5), "vlc.exe", 1.0, 350),
            proc(30, Some(5), "Code.exe", 0.4, 700),
            proc(40, Some(5), "Steam.exe", 0.2, 250),
            proc(50, Some(5), "firefox.exe", 0.3, 600),
        ]
    }

    #[test]
    fn apps_on_screen_or_used_lately_keep_their_memory() {
        let procs = desk();
        // the video is on screen, Code was in front 2 minutes ago, Discord 30 minutes ago; Steam never was
        let visible = HashSet::from(["vlc".to_string()]);
        let last_used = HashMap::from([("code".to_string(), 120u64), ("discord".to_string(), 1800u64), ("firefox".to_string(), 400u64)]);
        let learned = HashSet::new();
        let base = TrimContext { level: Level::Light, own_pid: 2, foreground_pid: Some(50), exclusions: &[], visible: &visible, last_used: &last_used, learned: &learned };
        // Suave: 10 minutes idle and not on screen; firefox is in front
        assert_eq!(trim_targets(&procs, &base), vec![10, 11, 40, 5]);
        // Normal: 3 minutes is enough; still not the video on screen
        assert_eq!(trim_targets(&procs, &TrimContext { level: Level::Normal, ..base }), vec![10, 11, 40, 5]);
        let fresh = HashMap::from([("code".to_string(), 200u64)]);
        assert_eq!(trim_targets(&procs, &TrimContext { level: Level::Normal, last_used: &fresh, ..base }), vec![30, 10, 11, 40, 5]);
        // A fondo: everything but the app in front and Maquina, on screen or not
        assert_eq!(trim_targets(&procs, &TrimContext { level: Level::Deep, ..base }), vec![30, 10, 20, 11, 40, 5]);
    }

    #[test]
    fn automatic_cleanings_trim_only_what_they_need() {
        const GB: u64 = 1024 * MB;
        // 16 GB at 88 % with the threshold at 85: back to 80 % needs ~1.3 GB, so the budget is ~2.6 GB
        let budget = auto_budget(16 * GB, (16 * GB) * 88 / 100, 85.0);
        assert!(budget > 2 * GB && budget < 3 * GB, "{budget}");
        // tiny overshoot: at least 512 MB; huge one: at most a quarter of the RAM
        assert_eq!(auto_budget(16 * GB, (16 * GB) * 81 / 100, 85.0), 512 * MB);
        assert_eq!(auto_budget(16 * GB, 16 * GB, 60.0), 4 * GB);
        let procs = desk();
        let targets = vec![30, 50, 10, 20, 11, 40, 5];
        // 700 + 600 = 1300 MB crosses 1 GB: two processes
        assert_eq!(limit_by_budget(&targets, &procs, 1024 * MB), vec![30, 50]);
        assert_eq!(limit_by_budget(&targets, &procs, 100 * GB), targets);
        assert!(limit_by_budget(&targets, &procs, 0).is_empty());
    }

    #[test]
    fn memory_priority_follows_what_the_user_does() {
        let procs = desk();
        let visible = HashSet::from(["vlc".to_string()]);
        let last_used = HashMap::from([("code".to_string(), 60u64)]);
        let ctx = |fg: u32, last_used: &'static HashMap<String, u64>, exclusions: &'static [String]| -> TrimContext<'static> {
            TrimContext { level: Level::Deep, own_pid: 2, foreground_pid: Some(fg), exclusions, visible: Box::leak(Box::new(visible.clone())), last_used, learned: Box::leak(Box::new(HashSet::new())) }
        };
        let leak = |m: HashMap<String, u64>| -> &'static HashMap<String, u64> { Box::leak(Box::new(m)) };
        // whatever level the context says, lowering uses the «Suave» rules
        let plan = priority_plan(&procs, &ctx(50, leak(last_used.clone()), &[]), &HashSet::new(), &HashSet::new());
        // explorer (5) started everything: it is a launcher, and Steam (40) too; they never go low
        assert_eq!(plan, PriorityPlan { lower: vec![10, 11], restore: vec![], repair: vec![], adopt: vec![] });
        // already lowered ones are not lowered twice
        let lowered = HashSet::from([10, 11, 40]);
        assert_eq!(priority_plan(&procs, &ctx(50, leak(last_used.clone()), &[]), &lowered, &HashSet::new()).lower, Vec::<u32>::new());
        // Discord comes to the front: both its processes go back at once; Steam stays low
        assert_eq!(priority_plan(&procs, &ctx(11, leak(last_used.clone()), &[]), &lowered, &HashSet::new()).restore, vec![10, 11, 40]);
        // used a minute ago, or excluded by the user: back too
        let mut recent = last_used.clone();
        recent.insert("steam".into(), 30);
        let exclusions: &'static [String] = Box::leak(vec!["Discord.exe".to_string()].into_boxed_slice());
        assert_eq!(priority_plan(&procs, &ctx(50, leak(recent), exclusions), &lowered, &HashSet::new()).restore, vec![10, 11, 40]);
        // a busy moment alone does not restore it
        let mut busy = desk();
        busy[6].cpu = 90.0;
        let plan = priority_plan(&busy, &ctx(50, leak(HashMap::new()), &[]), &HashSet::from([10]), &HashSet::new());
        assert!(plan.restore.is_empty() && !plan.lower.contains(&10));
    }

    fn cfg() -> AutoConfig {
        AutoConfig { enabled: true, threshold_pct: 85.0, cooldown_secs: 300, max_level: Level::Normal, skip_fullscreen: true }
    }

    fn input(used: f64) -> AutoInput {
        AutoInput { now_secs: 10_000, used_pct: used, commit_pct: 50.0, faults: Some(500.0), fullscreen: false, last_clean_secs: None, backoff: 0, soon_full: false }
    }

    #[test]
    fn automatic_mode_waits_for_pressure_and_respects_the_cooldown() {
        assert_eq!(decide_auto(&AutoConfig { enabled: false, ..cfg() }, &input(99.0)), Err(AutoIdle::Disabled));
        assert_eq!(decide_auto(&cfg(), &input(70.0)), Err(AutoIdle::BelowThreshold));
        assert_eq!(decide_auto(&cfg(), &input(86.0)), Ok(Level::Light));
        assert_eq!(decide_auto(&cfg(), &input(93.0)), Ok(Level::Normal));
        // the commit limit counts even with RAM to spare
        assert_eq!(decide_auto(&cfg(), &AutoInput { commit_pct: 91.0, ..input(40.0) }), Ok(Level::Light));
        assert_eq!(decide_auto(&cfg(), &AutoInput { commit_pct: 96.0, ..input(40.0) }), Ok(Level::Normal));
        // over the threshold but Windows is not reading from disk: a full RAM is cache, nothing to gain
        assert_eq!(decide_auto(&cfg(), &AutoInput { faults: Some(20.0), ..input(90.0) }), Err(AutoIdle::Calm));
        // RAM about to fill up counts as pressure even before Windows reads from disk
        assert_eq!(decide_auto(&cfg(), &AutoInput { faults: Some(20.0), soon_full: true, ..input(90.0) }), Ok(Level::Light));
        assert_eq!(decide_auto(&cfg(), &AutoInput { faults: Some(20.0), commit_pct: 91.0, ..input(90.0) }), Ok(Level::Light));
        // almost nothing left: clean without waiting for the disk to show it
        assert_eq!(decide_auto(&cfg(), &AutoInput { faults: Some(20.0), ..input(96.0) }), Ok(Level::Normal));
        // no disk readings yet: the RAM alone decides, as before
        assert_eq!(decide_auto(&cfg(), &AutoInput { faults: None, ..input(86.0) }), Ok(Level::Light));
        // the commit limit wins over a calm disk below the threshold too
        assert_eq!(decide_auto(&cfg(), &AutoInput { faults: Some(5.0), ..input(70.0) }), Err(AutoIdle::BelowThreshold));
        // a light-only configuration never escalates, and «a fondo» is never automatic
        assert_eq!(decide_auto(&AutoConfig { max_level: Level::Light, ..cfg() }, &input(99.0)), Ok(Level::Light));
        assert_eq!(decide_auto(&AutoConfig { max_level: Level::Deep, ..cfg() }, &input(99.0)), Ok(Level::Normal));
        assert_eq!(decide_auto(&AutoConfig { max_level: Level::Cache, ..cfg() }, &input(99.0)), Ok(Level::Normal));
        // cooldown, and the wait doubles after cleanings that did not help
        assert_eq!(
            decide_auto(&cfg(), &AutoInput { last_clean_secs: Some(9_900), ..input(90.0) }),
            Err(AutoIdle::Cooldown { remaining_secs: 200 })
        );
        assert_eq!(decide_auto(&cfg(), &AutoInput { last_clean_secs: Some(9_600), ..input(90.0) }), Ok(Level::Light));
        assert_eq!(
            decide_auto(&cfg(), &AutoInput { last_clean_secs: Some(9_600), backoff: 2, ..input(90.0) }),
            Err(AutoIdle::Cooldown { remaining_secs: 800 })
        );
        assert_eq!(effective_cooldown(&cfg(), 9), 300 * 16, "the back-off stops growing");
        // games and presentations
        assert_eq!(decide_auto(&cfg(), &AutoInput { fullscreen: true, ..input(95.0) }), Err(AutoIdle::Fullscreen));
        assert_eq!(decide_auto(&AutoConfig { skip_fullscreen: false, ..cfg() }, &AutoInput { fullscreen: true, ..input(95.0) }), Ok(Level::Normal));
    }

    #[test]
    fn verdicts() {
        let mb = |n: i64| n * MB as i64;
        assert_eq!(judge(mb(800), Some(mb(600)), Some(5.0), Some(12.0)), Verdict::Useful);
        assert_eq!(judge(mb(800), None, None, None), Verdict::Useful);
        assert_eq!(judge(mb(20), Some(mb(20)), Some(5.0), Some(5.0)), Verdict::Little);
        assert_eq!(judge(mb(-50), None, Some(5.0), Some(5.0)), Verdict::Little);
        // a big number that made the machine read everything back from disk
        assert_eq!(judge(mb(2000), Some(mb(1500)), Some(10.0), Some(400.0)), Verdict::Counterproductive);
        // a busy disk before the cleaning is not blamed on it
        assert_eq!(judge(mb(500), Some(mb(400)), Some(300.0), Some(500.0)), Verdict::Useful);
        // the user's 20:40 cleaning: 2.5 GB freed, 90 s later 2.6 GB more in use than before. Not useful.
        assert_eq!(judge(mb(2555), Some(mb(-2606)), Some(6215.0), Some(4902.0)), Verdict::Temporary);
        // a quarter still free is enough to count
        assert_eq!(judge(mb(1000), Some(mb(260)), None, None), Verdict::Useful);
        assert_eq!(judge(mb(1000), Some(mb(240)), None, None), Verdict::Temporary);
        // disk reads beat everything else
        assert_eq!(judge(mb(1000), Some(mb(-10)), Some(100.0), Some(900.0)), Verdict::Counterproductive);
    }

    #[test]
    fn rates_are_medians_of_recent_readings() {
        // 10 reads/s, with one 2-second burst of 1000/s: the median ignores the burst
        let mut readings = vec![(0.0, 0u64)];
        let mut count = 0u64;
        for i in 1..=10 {
            count += if i == 5 { 2000 } else { 20 };
            readings.push((i as f64 * 2.0, count));
        }
        let rate = median_rate(&readings, 120.0).unwrap();
        assert!((rate - 10.0).abs() < 1e-9, "{rate}");
        // only the readings inside the window count
        let mut long = vec![(0.0, 0u64), (2.0, 10_000), (4.0, 20_000)];
        long.extend((0..5).map(|i| (100.0 + i as f64 * 2.0, 20_000 + i as u64 * 4)));
        assert!((median_rate(&long, 10.0).unwrap() - 2.0).abs() < 1e-9);
        // readings too close together are joined, not divided by a tiny time
        assert!((median_rate(&[(0.0, 0), (0.1, 50), (2.0, 60)], 60.0).unwrap() - 30.0).abs() < 1e-9);
        assert_eq!(median_rate(&[(0.0, 0), (1.0, 50)], 60.0), None);
        assert_eq!(median_rate(&[], 60.0), None);
        // an even number of rates averages the middle two
        assert!((median_rate(&[(0.0, 0), (2.0, 2), (4.0, 10), (6.0, 16), (8.0, 40)], 60.0).unwrap() - 3.5).abs() < 1e-9);
    }

    fn series(start_mb: u64, step_mb: i64, n: usize) -> Vec<(f64, u64)> {
        (0..n).map(|i| (i as f64 * 60.0, ((start_mb as i64 + step_mb * i as i64) as u64) * MB)).collect()
    }

    #[test]
    fn steady_growth_is_a_leak_and_a_plateau_is_not() {
        let leak = detect_growth(&series(800, 40, 15)).expect("+560 MB in 14 min");
        assert_eq!(leak.grown, 560 * MB);
        assert!((leak.per_minute - 40.0 * MB as f64).abs() < 1.0);
        assert!((leak.minutes - 14.0).abs() < 1e-9);
        // too short, too small, shrinking
        assert_eq!(detect_growth(&series(800, 40, 7)), None);
        assert_eq!(detect_growth(&series(800, 10, 15)), None);
        assert_eq!(detect_growth(&series(2000, -40, 15)), None);
        // loads a project (one jump) then stays flat: not a line
        let mut plateau: Vec<(f64, u64)> = (0..15).map(|i| (i as f64 * 60.0, 600 * MB)).collect();
        for s in plateau.iter_mut().skip(1) {
            s.1 = 1500 * MB;
        }
        assert_eq!(detect_growth(&plateau), None);
        // a sawtooth (garbage collection) that ends higher is not steady
        let saw: Vec<(f64, u64)> = (0..15).map(|i| (i as f64 * 60.0, (600 + if i % 2 == 0 { i * 60 } else { 0 }) as u64 * MB)).collect();
        assert_eq!(detect_growth(&saw), None);
    }

    #[test]
    fn the_tracker_follows_processes_and_forgets_dead_ones() {
        let mut tracker = LeakTracker::default();
        for minute in 0..16u64 {
            let t = minute as f64 * 60.0;
            let mut procs = vec![(10, 1, "leaky.exe".to_string(), (500 + minute * 50) * MB), (11, 1, "steady.exe".to_string(), 900 * MB)];
            if minute < 5 {
                procs.push((12, 1, "gone.exe".to_string(), 100 * MB));
            }
            tracker.update(t, &procs);
            // a second update inside the same minute adds no sample
            tracker.update(t + 5.0, &procs);
        }
        assert_eq!(tracker.tracked(), 2);
        let leaks = tracker.leaks(&HashSet::new());
        assert_eq!(leaks.len(), 1);
        assert_eq!(leaks[0].pid, 10);
        assert_eq!(leaks[0].current, 1250 * MB);
        assert_eq!(leaks[0].growth.grown, 750 * MB);
        // the user can hide a process by name
        assert!(tracker.leaks(&HashSet::from(["leaky".to_string()])).is_empty());
        // a reused pid with another start time starts over
        tracker.update(16.0 * 60.0, &[(10, 2, "leaky.exe".to_string(), 1300 * MB)]);
        assert!(tracker.leaks(&HashSet::new()).is_empty());
    }

    #[test]
    fn apps_that_take_their_memory_back_are_learned() {
        // back at 60 % or more: a strike; under 30 %: one less; in between: unchanged; tiny apps say nothing
        assert_eq!(learn(0, 500 * MB, 400 * MB), 1);
        assert_eq!(learn(1, 500 * MB, 300 * MB), 2);
        assert!(needs_memory(2) && !needs_memory(1));
        assert_eq!(learn(2, 500 * MB, 100 * MB), 1);
        assert_eq!(learn(1, 500 * MB, 200 * MB), 1);
        assert_eq!(learn(0, 500 * MB, 10 * MB), 0);
        assert_eq!(learn(1, 30 * MB, 30 * MB), 1);
        assert_eq!(learn(5, 500 * MB, 500 * MB), 5);
        // a learned app is left alone by every level but «a fondo»
        let procs = desk();
        let (visible, last_used) = (HashSet::new(), HashMap::new());
        let learned = HashSet::from(["discord".to_string()]);
        let ctx = TrimContext { level: Level::Normal, own_pid: 2, foreground_pid: Some(50), exclusions: &[], visible: &visible, last_used: &last_used, learned: &learned };
        assert!(!trim_targets(&procs, &ctx).contains(&10));
        assert!(trim_targets(&procs, &TrimContext { level: Level::Deep, ..ctx }).contains(&10));
        assert!(priority_plan(&procs, &ctx, &HashSet::new(), &HashSet::new()).lower.iter().all(|p| *p != 10 && *p != 11));
    }

    #[test]
    fn apps_are_added_up_and_maquina_is_one() {
        let procs = vec![
            proc(5, None, "explorer.exe", 0.0, 100),
            proc(200, Some(5), "maquina.exe", 0.0, 300),
            proc(201, Some(200), "msedgewebview2.exe", 0.0, 200),
            proc(202, Some(201), "msedgewebview2.exe", 0.0, 100),
            proc(300, Some(5), "msedgewebview2.exe", 0.0, 50),
            proc(400, Some(5), "chrome.exe", 0.0, 400),
            proc(401, Some(400), "chrome.exe", 0.0, 300),
            proc(4, None, "System", 0.0, 10),
        ];
        let private: HashMap<u32, u64> = procs.iter().map(|p| (p.pid, p.working_set)).collect();
        let groups = group_apps(&procs, &private, 200);
        let keys: Vec<(&str, u32, u64, bool)> = groups.iter().map(|g| (g.key.as_str(), g.count, g.private / MB, g.own)).collect();
        assert_eq!(keys, vec![("chrome", 2, 700, false), ("maquina", 3, 600, true), ("explorer", 1, 100, false), ("msedgewebview2", 1, 50, false)]);
        assert_eq!(groups[1].sample_pid, 200, "Maquina's group points at Maquina itself");
    }

    #[test]
    fn checks_point_at_what_matters() {
        const GB: u64 = 1024 * MB;
        let fine = CheckInput { total: 16 * GB, commit_limit: 36 * GB, commit_peak_pct: 50.0, compression: Some(true), other_cleaners: 0, startup_enabled: 5, faults_hour: Some(10.0), linux: None, hardware: None };
        assert_eq!(checks(&fine), vec![("all_good", Severity::Ok)]);
        // the user's machine: two other cleaners, 27 startup programs, the disk read all the time
        let user = CheckInput { other_cleaners: 2, startup_enabled: 27, faults_hour: Some(900.0), ..fine.clone() };
        assert_eq!(checks(&user), vec![("other_cleaners", Severity::Warn), ("paging", Severity::Warn), ("startup_many", Severity::Info)]);
        // no page file: the commit limit is the RAM
        let ids = |i: &CheckInput| checks(i).into_iter().map(|c| c.0).collect::<Vec<_>>();
        assert_eq!(ids(&CheckInput { commit_limit: 16 * GB, commit_peak_pct: 95.0, ..fine.clone() }), vec!["pagefile_missing"]);
        assert_eq!(ids(&CheckInput { commit_peak_pct: 93.0, ..fine.clone() }), vec!["commit_high"]);
        assert_eq!(ids(&CheckInput { compression: Some(false), ..fine.clone() }), vec!["compression_off"]);
        assert_eq!(ids(&CheckInput { compression: None, ..fine.clone() }), vec!["all_good"]);
        assert_eq!(ids(&CheckInput { total: 4 * GB, commit_limit: 8 * GB, ..fine.clone() }), vec!["low_ram"]);
        assert_eq!(ids(&CheckInput { total: 8 * GB - 200 * MB, commit_limit: 16 * GB, ..fine }), vec!["all_good"], "an «8 GB» machine shows a bit less");
    }

    #[test]
    fn startup_commands_are_read_like_windows_does() {
        let env = |k: &str| match k.to_lowercase().as_str() {
            "programfiles" => Some(r"C:\Program Files".to_string()),
            "localappdata" => Some(r"C:\Users\u\AppData\Local".to_string()),
            _ => None,
        };
        assert_eq!(expand_env(r"%ProgramFiles%\App\a.exe", env), r"C:\Program Files\App\a.exe");
        assert_eq!(expand_env(r"%NOPE%\x %LOCALAPPDATA%", env), r"%NOPE%\x C:\Users\u\AppData\Local");
        assert_eq!(expand_env("100% sure %", env), "100% sure %");
        assert_eq!(exe_from_command(r#""C:\Program Files\Steam\steam.exe" -silent"#).as_deref(), Some(r"C:\Program Files\Steam\steam.exe"));
        assert_eq!(exe_from_command(r"C:\Program Files\Opera GX\opera.exe --scheduledautoupdate").as_deref(), Some(r"C:\Program Files\Opera GX\opera.exe"));
        assert_eq!(exe_from_command(r"C:\Tools\RTKAUD.EXE /x").as_deref(), Some(r"C:\Tools\RTKAUD.EXE"));
        assert_eq!(exe_from_command("rundll32 shell32.dll,X").as_deref(), Some("rundll32"));
        assert_eq!(exe_from_command("  "), None);
        assert!(approved_enabled(None));
        assert!(approved_enabled(Some(&[2, 0, 0, 0])));
        assert!(approved_enabled(Some(&[6, 0, 0, 0])));
        assert!(!approved_enabled(Some(&[3, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8])));
        assert!(!approved_enabled(Some(&[7])));
        assert_eq!(approved_value(true, 99), [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        let off = approved_value(false, 0x0102030405060708);
        assert_eq!(off[0], 3);
        assert_eq!(&off[4..], &0x0102030405060708u64.to_le_bytes());
        assert!(!approved_enabled(Some(&off)) && approved_enabled(Some(&approved_value(true, 0))));
    }

    #[test]
    fn a_game_is_ten_seconds_of_full_screen() {
        let mut watch = GameWatch::default();
        let mut events = Vec::new();
        // a video for 6 s, then a game; a 5-second Alt+Tab in the middle; then it closes
        let timeline: Vec<(f64, bool)> = (0..=6).map(|t| (t as f64, true)).chain((7..9).map(|t| (t as f64, false))).chain((9..40).map(|t| (t as f64, !(25..30).contains(&t)))).chain((40..60).map(|t| (t as f64, false))).collect();
        for (t, fs) in timeline {
            if let Some(e) = watch.update(t, fs) {
                events.push((t, e));
            }
        }
        assert_eq!(events, vec![(19.0, GameEvent::Started), (48.0, GameEvent::Ended)]);
        assert!(!watch.active);
    }

    #[test]
    fn games_get_the_cache_emptied_only_when_short() {
        const GB: u64 = 1024 * MB;
        assert!(game_purge_due(16 * GB, 500 * MB, 3 * GB, None));
        assert!(!game_purge_due(16 * GB, 2 * GB, 3 * GB, None), "enough free memory");
        assert!(!game_purge_due(16 * GB, 500 * MB, 800 * MB, None), "little cache to win");
        assert!(!game_purge_due(16 * GB, 500 * MB, 3 * GB, Some(30.0)), "a minute between purges");
        assert!(game_purge_due(16 * GB, 500 * MB, 3 * GB, Some(61.0)));
        // 6 % of 32 GB is more than 1 GB
        assert!(game_purge_due(32 * GB, 1500 * MB, 3 * GB, None));
    }

    #[test]
    fn leaks_of_one_app_are_one_row() {
        let leak = |pid: u32, name: &str, mb: u64, grown: u64| Leak { pid, name: name.into(), current: mb * MB, growth: Growth { grown: grown * MB, per_minute: 10.0 * MB as f64, minutes: 12.0 + pid as f64 } };
        let groups = group_leaks(&[leak(9, "chrome.exe", 900, 300), leak(3, "node.exe", 1500, 600), leak(7, "Chrome.exe", 500, 400)]);
        assert_eq!(groups.len(), 2);
        assert_eq!((groups[0].name.as_str(), groups[0].pids.clone(), groups[0].grown / MB, groups[0].current / MB), ("chrome.exe", vec![7, 9], 700, 1400));
        assert_eq!(groups[0].minutes, 21.0);
        assert_eq!(groups[1].pids, vec![3]);
        const GB: u64 = 1024 * MB;
        assert!(!leak_alert_due(900 * MB, None));
        assert!(leak_alert_due(GB, None));
        assert!(!leak_alert_due(GB + 500 * MB, Some(GB)));
        assert!(leak_alert_due(2 * GB, Some(GB)));
    }

    #[test]
    fn low_priority_never_spreads_to_apps_in_use() {
        // a terminal on screen runs a shell that runs an agent that runs tools; Steam started a game; a tray app
        // started a helper
        let procs = vec![
            proc(5, None, "explorer.exe", 0.0, 200),
            proc(2, None, "maquina.exe", 0.0, 300),
            proc(60, Some(5), "WindowsTerminal.exe", 0.0, 120),
            proc(61, Some(60), "pwsh.exe", 0.0, 80),
            proc(62, Some(61), "claude.exe", 0.0, 400),
            proc(63, Some(62), "node.exe", 0.0, 90),
            proc(40, Some(5), "steam.exe", 0.0, 250),
            proc(41, Some(40), "game.exe", 0.0, 3000),
            proc(70, Some(5), "tray.exe", 0.0, 150),
            proc(71, Some(70), "trayhelper.exe", 0.0, 60),
            proc(72, Some(5), "old.exe", 0.0, 90),
        ];
        let visible = HashSet::from(["windowsterminal".to_string()]);
        let (last_used, learned) = (HashMap::new(), HashSet::new());
        let ctx = TrimContext { level: Level::Light, own_pid: 2, foreground_pid: Some(41), exclusions: &[], visible: &visible, last_used: &last_used, learned: &learned };
        // trimming leaves the terminal's whole tree and the game alone
        let targets = trim_targets(&procs, &ctx);
        assert!(!targets.iter().any(|p| [60, 61, 62, 63, 41].contains(p)), "{targets:?}");
        assert!(targets.contains(&70) && targets.contains(&5) && targets.contains(&40), "{targets:?}");
        // lowering: not the launchers, not the game's parent, not the terminal's tree; the tray app and its helper yes
        let plan = priority_plan(&procs, &ctx, &HashSet::new(), &HashSet::new());
        assert_eq!(plan.lower, vec![70, 72, 71]);
        // an earlier Maquina left explorer and the agent low; the tray helper inherited it from the tray app this one
        // lowered; old.exe was opened from the low explorer
        let lowered = HashSet::from([70]);
        let inherited = HashSet::from([5, 62, 71, 72]);
        let plan = priority_plan(&procs, &ctx, &lowered, &inherited);
        assert_eq!(plan.repair, vec![5, 62], "explorer and the agent in the visible terminal go back to normal");
        assert_eq!(plan.adopt, vec![71, 72], "idle ones that inherited it stay low but are tracked, so they get it back");
        assert!(plan.lower.is_empty(), "inherited ones are not lowered again: {:?}", plan.lower);
        assert!(plan.restore.is_empty());
        // a low process with no low ancestor is left as it is (it chose it), even inside an app in use
        let plan = priority_plan(&procs, &ctx, &HashSet::new(), &HashSet::from([71, 63]));
        assert!(plan.adopt.is_empty() && plan.repair.is_empty(), "{:?} {:?}", plan.adopt, plan.repair);
        assert!(is_launcher("Explorer.EXE") && is_launcher("steam.exe") && !is_launcher("discord.exe"));
        // during a game: not Steam (it started the game), not explorer or the terminal's shells; the agent yes
        let game = game_lower_targets(&procs, &ctx);
        assert!(!game.iter().any(|p| [40, 41, 5, 60, 61].contains(p)), "{game:?}");
        assert!(game.contains(&62) && game.contains(&70), "{game:?}");
        // what was started below a lowered process while it was low is found and tracked too
        assert_eq!(inherited_from(&procs, &HashSet::from([62]), &HashSet::from([63, 71])), vec![63]);
    }

    #[test]
    fn the_automatic_mode_learns_from_its_own_verdicts() {
        let none = AutoTuning { threshold_shift: 0.0, max_level: None, reason: None };
        assert_eq!(tune_auto(&[]), none);
        assert_eq!(tune_auto(&["useful", "useful", "little", "useful"]), none, "one weak cleaning changes nothing");
        // pending ones are not verdicts yet
        assert_eq!(tune_auto(&["pending", "pending", "pending", "useful"]), none);
        let t = tune_auto(&["temporary", "useful", "little"]);
        assert_eq!((t.threshold_shift, t.max_level, t.reason), (2.0, None, Some("little_effect")));
        let t = tune_auto(&["temporary", "little", "temporary", "useful"]);
        assert_eq!((t.threshold_shift, t.max_level, t.reason), (4.0, Some(Level::Light), Some("not_helping")));
        let t = tune_auto(&["counterproductive", "useful", "counterproductive"]);
        assert_eq!((t.threshold_shift, t.max_level, t.reason), (6.0, Some(Level::Light), Some("counterproductive")));
        // only the latest six count: old bad ones drop out and it relaxes
        let t = tune_auto(&["useful", "useful", "useful", "useful", "useful", "useful", "counterproductive", "counterproductive"]);
        assert_eq!(t, none);
        let cfg = AutoConfig { enabled: true, threshold_pct: 94.0, cooldown_secs: 600, max_level: Level::Normal, skip_fullscreen: true };
        let tuned = cfg.tuned(&tune_auto(&["counterproductive", "counterproductive"]));
        assert_eq!((tuned.threshold_pct, tuned.max_level), (97.0, Level::Light), "never past 97 %");
        let light = AutoConfig { max_level: Level::Light, ..cfg.clone() };
        assert_eq!(light.tuned(&tune_auto(&["little", "little", "useful"])).max_level, Level::Light, "a tuning never raises the level");
    }

    #[test]
    fn a_steady_climb_is_seen_before_it_arrives() {
        // commit going from 60 % up 1 point a minute, a reading every 10 s for 10 minutes
        let climb: Vec<(f64, f64)> = (0..=60).map(|i| (i as f64 * 10.0, 60.0 + i as f64 / 6.0)).collect();
        let secs = forecast(&climb, 90.0, 600.0, 3600.0).expect("reaches 90 %");
        assert!((secs - 1200.0).abs() < 1.0, "20 more points at 1 a minute: {secs}");
        assert_eq!(forecast(&climb, 90.0, 600.0, 900.0), None, "further than the horizon");
        // flat with noise, going down, or too short a history: nothing
        let noise: Vec<(f64, f64)> = (0..=60).map(|i| (i as f64 * 10.0, 70.0 + if i % 2 == 0 { 1.5 } else { -1.5 })).collect();
        assert_eq!(forecast(&noise, 90.0, 600.0, 3600.0), None);
        let down: Vec<(f64, f64)> = climb.iter().map(|(t, v)| (*t, 130.0 - v)).collect();
        assert_eq!(forecast(&down, 90.0, 600.0, 3600.0), None);
        assert_eq!(forecast(&climb[..8], 90.0, 600.0, 3600.0), None, "under two minutes of readings");
        // a creep of 2 points in 10 minutes is noise, not a trend
        let creep: Vec<(f64, f64)> = (0..=60).map(|i| (i as f64 * 10.0, 80.0 + i as f64 / 30.0)).collect();
        assert_eq!(forecast(&creep, 90.0, 600.0, 36_000.0), None);
        // already there
        assert_eq!(forecast(&[(0.0, 50.0), (10.0, 96.0)], 95.0, 600.0, 60.0), Some(0.0));
        // one spike at the end does not make it arrive now
        let mut spiky = climb.clone();
        spiky.last_mut().unwrap().1 = 89.0;
        assert!(forecast(&spiky, 90.0, 600.0, 3600.0).unwrap() > 300.0);
        // who grew
        let old = HashMap::from([("chrome".to_string(), 2 * GB), ("code".to_string(), GB)]);
        let new = HashMap::from([("chrome".to_string(), 2 * GB + 100 * MB), ("code".to_string(), 3 * GB), ("new".to_string(), 500 * MB)]);
        assert_eq!(top_grower(&old, &new), Some(("code".to_string(), 2 * GB)));
        assert_eq!(top_grower(&new, &old), None);
    }

    #[test]
    fn an_app_over_its_limit_loses_its_largest_background_processes_first() {
        let procs = [(1, 1500 * MB), (2, 900 * MB), (3, 400 * MB), (4, 4 * MB), (5, 1200 * MB)];
        // 4 GB in all, limit 3 GB: about 1.3 GB to cover; the front one (1) last
        assert_eq!(limit_trims(&procs, 3 * GB, Some(1)), vec![5, 2]);
        assert_eq!(limit_trims(&procs, 3 * GB, None), vec![1]);
        assert!(limit_trims(&procs, 5 * GB, None).is_empty(), "under the limit");
        assert!(limit_trims(&procs, 4 * MB, None).is_empty(), "a limit of a few MB is a typo, not a wish");
        // tiny processes are never worth it
        assert_eq!(limit_trims(&[(1, 300 * MB), (2, 5 * MB)], 256 * MB, None), vec![1]);
    }

    #[test]
    fn memory_modules_tell_channels_speed_and_mixes() {
        let module = |bank: &str, gb: u64, speed: u32, configured: u32| RamModule {
            capacity: gb * GB,
            speed,
            configured,
            bank: bank.into(),
            kind: "DDR5".into(),
            ..Default::default()
        };
        // this machine: two 8 GB on channels A and B, rated 5600, running 4800
        let here = RamInfo { modules: vec![module("P0 CHANNEL A", 8, 5600, 4800), module("P0 CHANNEL B", 8, 5600, 4800)], slots: 2, max_capacity: 64 * GB };
        assert_eq!(here.channels(), Some(2));
        assert_eq!(hardware_checks(&here), vec![("ram_slow", Severity::Info)]);
        let alone = RamInfo { modules: vec![module("BANK 0", 16, 3200, 3200)], slots: 2, max_capacity: 0 };
        assert_eq!(hardware_checks(&alone), vec![("single_channel", Severity::Warn)]);
        let same = RamInfo { modules: vec![module("P0 CHANNEL A", 8, 3200, 3200), module("P0 CHANNEL A", 8, 3200, 3200)], slots: 4, max_capacity: 0 };
        assert_eq!(same.channels(), Some(1));
        // labels that do not name channels: nothing claimed
        let unnamed = RamInfo { modules: vec![module("BANK 0", 8, 3200, 3200), module("BANK 2", 8, 3200, 3200)], slots: 4, max_capacity: 0 };
        assert_eq!(unnamed.channels(), None);
        assert!(hardware_checks(&unnamed).is_empty());
        let mixed = RamInfo { modules: vec![module("CHANNEL A", 8, 3200, 3200), module("CHANNEL B", 16, 3200, 3200)], slots: 2, max_capacity: 0 };
        assert_eq!(hardware_checks(&mixed), vec![("ram_mixed", Severity::Info)]);
        // soldered LPDDR shows as one module but is not «one channel»
        let soldered = RamInfo { modules: vec![RamModule { kind: "LPDDR5".into(), ..module("", 16, 6400, 6400) }], slots: 0, max_capacity: 0 };
        assert!(hardware_checks(&soldered).is_empty());
        assert_eq!((ram_kind(26), ram_kind(34), ram_kind(99)), ("DDR4", "DDR5", ""));
        // they reach the diagnosis
        let input = CheckInput { hardware: Some(alone), ..calm_input() };
        assert!(checks(&input).contains(&("single_channel", Severity::Warn)));
    }

    fn calm_input() -> CheckInput {
        CheckInput {
            total: 16 * GB,
            commit_limit: 32 * GB,
            commit_peak_pct: 40.0,
            compression: Some(true),
            other_cleaners: 0,
            startup_enabled: 3,
            faults_hour: Some(5.0),
            linux: None,
            hardware: None,
        }
    }

    #[test]
    fn linux_is_judged_by_linux_rules() {
        assert_eq!(parse_psi("some avg10=12.50 avg60=3.10 avg300=0.80 total=1234\nfull avg10=1.00 avg60=0.50 avg300=0.10 total=99\n"), Some((12.5, 3.1)));
        assert_eq!(parse_psi(""), None);
        let swaps = "Filename\tType\tSize\tUsed\tPriority\n/dev/zram0 partition 8388604 1024 100\n/swapfile file 2097148 0 -2\n";
        assert_eq!(parse_swaps(swaps), (10485752 * 1024, true));
        assert_eq!(parse_swaps("Filename\tType\tSize\tUsed\tPriority\n"), (0, false));
        // Linux's CommitLimit is below RAM by design (overcommit): no page-file or commit warnings there
        let base = CheckInput { commit_limit: 12 * GB, commit_peak_pct: 99.0, compression: None, ..calm_input() };
        let linux = |swap: u64, zram: bool, stall: Option<f64>| CheckInput { linux: Some(LinuxMemory { swap_total: swap, zram, stall_pct: stall }), ..base.clone() };
        assert_eq!(checks(&linux(0, false, None)), vec![("no_swap", Severity::Warn)]);
        assert_eq!(checks(&linux(8 * GB, false, Some(1.0))), vec![("zram_off", Severity::Info)]);
        assert_eq!(checks(&linux(8 * GB, true, Some(25.0))), vec![("stall", Severity::Warn)]);
        assert_eq!(checks(&linux(8 * GB, true, None)), vec![("all_good", Severity::Ok)]);
        // the same numbers on Windows do warn
        assert!(checks(&base).contains(&("pagefile_missing", Severity::Warn)));
    }

    #[test]
    fn autostart_files_are_read_and_switched_like_desktops_do() {
        let text = "[Desktop Entry]\nType=Application\nName=Discord\nName[es]=Discordia\nExec=env BAMF=1 /usr/bin/discord --start-minimized %U\nX-GNOME-Autostart-enabled=true\n\n[Desktop Action New]\nName=Nueva\nHidden=true\n";
        let entry = parse_desktop(text);
        assert_eq!((entry.name.as_str(), entry.enabled()), ("Discord", true), "Hidden of another group does not count");
        assert_eq!(exec_program(&entry.exec).as_deref(), Some("/usr/bin/discord"));
        assert_eq!(exec_program("\"/opt/My App/app\" --x").as_deref(), Some("/opt/My App/app"), "quoted paths with spaces");
        assert_eq!(exec_program("%U"), None);
        let off = set_desktop_enabled(text, false);
        let parsed = parse_desktop(&off);
        assert!(!parsed.enabled() && parsed.hidden && parsed.gnome_disabled);
        assert!(off.contains("[Desktop Action New]\nName=Nueva\nHidden=true"), "other groups untouched: {off}");
        assert!(off.contains("Name[es]=Discordia"));
        let on = set_desktop_enabled(&off, true);
        assert!(parse_desktop(&on).enabled());
        assert_eq!(on.matches("Hidden=").count(), 2, "one Hidden in the main group, the action's own kept: {on}");
        // a file with only the main group, and one with no header at all
        let simple = set_desktop_enabled("[Desktop Entry]\nName=X\nExec=x\n", false);
        assert_eq!(simple, "[Desktop Entry]\nName=X\nExec=x\nHidden=true\n");
        assert!(!parse_desktop(&set_desktop_enabled("Name=Y\n", false)).enabled());
        // real files from Ubuntu (WSL): tabs and spaces in /proc/swaps, a blank line inside the main group
        let ubuntu_swaps = "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/dev/sdc                                partition\t4194304\t\t0\t\t-2\n";
        assert_eq!(parse_swaps(ubuntu_swaps), (4 * GB, false));
        assert_eq!(parse_psi("some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n"), Some((0.0, 0.0)));
        let xdg = "[Desktop Entry]\nType=Application\nName=User folders update\nTryExec=xdg-user-dirs-update\nExec=xdg-user-dirs-update\nStartupNotify=false\nNoDisplay=true\n\nX-GNOME-Autostart-Phase=Initialization\nX-KDE-autostart-phase=1\nX-systemd-skip=true\n";
        let entry = parse_desktop(xdg);
        assert_eq!((entry.name.as_str(), entry.enabled(), exec_program(&entry.exec).as_deref()), ("User folders update", true, Some("xdg-user-dirs-update")));
        let off = set_desktop_enabled(xdg, false);
        assert!(off.ends_with("X-systemd-skip=true\nHidden=true\n"), "{off}");
        assert!(!parse_desktop(&off).enabled());
        assert!(parse_desktop(&set_desktop_enabled(&off, true)).enabled());
    }
}
