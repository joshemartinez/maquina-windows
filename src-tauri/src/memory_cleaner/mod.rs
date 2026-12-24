//! «Liberar memoria»: Maquina's own memory cleaner, inside the machine-status widget of Terminal.
//!
//! What it does differently from the usual RAM cleaners:
//! - it reads the real memory split (in use, modified, standby, free, compressed, commit) before touching anything;
//! - it trims only background processes that are idle, never the app in front, Maquina's own tree, the compositor
//!   or the audio engine, and it keeps the standby cache unless the user asks for «a fondo»;
//! - the automatic mode looks at RAM and at the commit limit, waits between cleanings, backs off when cleanings do
//!   not help and stays away from full-screen games and presentations;
//! - every cleaning is measured afterwards (memory still free after 90 s, pages read back from disk, each against the
//!   median of several readings) and judged, and memory the programs take straight back counts as «temporal»;
//! - no cleaning level purges the standby cache (it is available memory already); «Vaciar caché» does it on its own;
//! - it follows private memory over time and points at processes that keep growing (likely leaks);
//! - it remembers when each app was last in front: «Suave» and «Normal» only trim apps unused for a while and never
//!   one with a window on screen, and an automatic cleaning trims only about what it needs;
//! - it names other RAM cleaners running next to it (they purge the cache over and over) and can close them;
//! - background programs get a low memory priority (Windows reuses their pages first, only when memory runs short)
//!   and get their own back as soon as they are in front again.
//!
//! The decisions live in `logic` (no OS), the system calls in `platform_*`, and the administrator-only steps in an
//! elevated helper (`agent`) started through UAC when the user allows it.

mod agent;
mod logic;
#[cfg(not(windows))]
#[path = "platform_linux.rs"]
mod platform;
#[cfg(windows)]
#[path = "platform_windows.rs"]
mod platform;
mod own;
mod startup;
mod types;

pub use agent::run_agent;

use logic::{
    auto_budget, checks, decide_auto, forecast, game_lower_targets, game_purge_due, inherited_from, limit_trims, top_grower, tune_auto, group_apps, group_leaks, judge, leak_alert_due, learn, limit_by_budget, median_rate,
    needs_memory, priority_plan, steps_for, trim_targets, AutoConfig, AutoIdle, AutoInput, CheckInput, GameEvent, GameWatch, Level, LeakTracker,
    ProcSample, Step, TrimContext, Verdict,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use sysinfo::{ProcessesToUpdate, System};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
pub use types::{Execution, Snapshot, StepResult};

const EVENT: &str = "memory-cleaner-record";
const LEAK_EVENT: &str = "memory-cleaner-leak";
const FORECAST_EVENT: &str = "memory-cleaner-forecast";
/// warn when the commit charge will reach this (programs start failing to allocate near 100 %)
const FORECAST_LIMIT_PCT: f64 = 95.0;
/// the readings a forecast fits a line to, and how far ahead it looks
const FORECAST_WINDOW_SECS: f64 = 600.0;
const FORECAST_HORIZON_SECS: f64 = 900.0;
/// the automatic mode treats RAM filling up within this as pressure
const SOON_FULL_SECS: f64 = 300.0;
/// app limits are checked this often, and one app is trimmed at most this often
const LIMIT_CHECK_SECS: f64 = 15.0;
const LIMIT_TRIM_EVERY_SECS: f64 = 30.0;
/// app totals kept for «who is growing» (one a minute)
const APP_TOTALS_KEEP: usize = 12;
/// one reading every 10 s for the last hour
const TIMELINE_EVERY_SECS: f64 = 10.0;
const TIMELINE_KEEP: usize = 360;
/// what the window gets: one point every 30 s
const TIMELINE_SENT_STEP: usize = 3;
const HISTORY_KEEP: usize = 100;
const HISTORY_SENT: usize = 30;
const FOLLOWUP_FAULTS_SECS: u64 = 30;
/// the half minute after a cleaning is read in slices this long, and judged by their median
const FOLLOWUP_SLICE_SECS: u64 = 5;
const FOLLOWUP_KEEP_SECS: u64 = 90;
/// how often the monitor looks at the app in front
const TICK_SECS: u64 = 5;
const AUTO_CHECK_SECS: f64 = 10.0;
const PRIORITY_PASS_SECS: f64 = 60.0;
/// MEMORY_PRIORITY_LOW: pages of these processes are reused first; nothing moves while memory is plentiful
const LOW_MEMORY_PRIORITY: u32 = 2;
const NORMAL_MEMORY_PRIORITY: u32 = 5;

// ------------------------------------------------------------------------------------------------------- settings

/// What the window's settings say. Sent whole on startup and on every change.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub auto: bool,
    /// RAM in use (percent) that starts an automatic cleaning
    pub threshold: f64,
    pub cooldown_min: u64,
    /// strongest automatic level: "light" or "normal"
    pub auto_level: String,
    pub skip_fullscreen: bool,
    pub leak_watch: bool,
    /// give background programs a low memory priority
    pub lower_priority: bool,
    /// a Windows notification when a program leaks a lot
    pub leak_notify: bool,
    /// when a game fills the screen: memory priority for it, one cleaning at the start
    pub game_mode: bool,
    /// during a game, empty the standby cache when free memory runs out (what ISLC does, only when it helps)
    pub game_purge: bool,
    /// Maquina's own windows use little memory after two minutes minimized or hidden
    pub own_saver: bool,
    /// most memory (in RAM) an app may hold; over it, its largest background processes are trimmed
    pub limits: Vec<AppLimit>,
    /// process names that are never trimmed
    pub exclusions: Vec<String>,
    /// global shortcut (Tauri accelerator), empty for none
    pub shortcut: String,
    pub shortcut_level: String,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            auto: false,
            threshold: 85.0,
            cooldown_min: 10,
            auto_level: "normal".into(),
            skip_fullscreen: true,
            leak_watch: true,
            lower_priority: true,
            leak_notify: true,
            game_mode: true,
            game_purge: false,
            own_saver: true,
            limits: Vec::new(),
            exclusions: Vec::new(),
            shortcut: String::new(),
            shortcut_level: "normal".into(),
        }
    }
}

impl Config {
    fn auto_config(&self) -> AutoConfig {
        AutoConfig {
            enabled: self.auto,
            threshold_pct: self.threshold.clamp(50.0, 98.0),
            cooldown_secs: self.cooldown_min.clamp(1, 240) * 60,
            max_level: Level::parse(&self.auto_level).unwrap_or(Level::Normal).min(Level::Normal),
            skip_fullscreen: self.skip_fullscreen,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppLimit {
    pub name: String,
    pub mb: u64,
}

// -------------------------------------------------------------------------------------------------------- records

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Followup {
    /// RAM in use 90 s after the cleaning
    pub used_later: u64,
    /// how much of the freed memory was still free then (negative: more in use than before)
    pub kept: i64,
    /// pages read from disk per second before the cleaning and in the 30 s after it
    pub faults_before: Option<f64>,
    pub faults_after: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanRecord {
    pub id: u64,
    /// Unix milliseconds
    pub at: i64,
    /// "light", "normal", "deep", or "cache" for the separate «Vaciar caché»
    pub level: String,
    /// "manual", "auto" or "shortcut"
    pub source: String,
    /// whether administrator steps could run
    pub admin: bool,
    pub before: Snapshot,
    pub after: Snapshot,
    /// RAM in use before minus right after
    pub freed: i64,
    /// free memory (the zeroed and free lists) right after minus before: what «Vaciar caché» turns into free memory
    #[serde(default)]
    pub to_free: i64,
    pub steps: Vec<StepResult>,
    pub duration_ms: u64,
    pub followup: Option<Followup>,
    /// "pending", "useful", "little", "temporary" or "counterproductive"
    pub verdict: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    history: Vec<CleanRecord>,
    ignored_leaks: Vec<String>,
    /// base process name → strikes (see logic::learn)
    learned: HashMap<String, u8>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimePoint {
    /// Unix milliseconds
    pub at: i64,
    pub used: f32,
    pub commit: f32,
    pub faults: Option<f32>,
}

// ---------------------------------------------------------------------------------------------------------- state

struct State {
    config: Config,
    history: Vec<CleanRecord>,
    next_id: u64,
    ignored: HashSet<String>,
    leaks: LeakTracker,
    last_leak_sample: Option<Instant>,
    last_auto: Option<Instant>,
    backoff: u32,
    idle: Option<AutoIdle>,
    agent: Option<agent::AgentClient>,
    /// (seconds since start, pages read from disk since boot)
    faults: VecDeque<(f64, u64)>,
    compression_pid: Option<u32>,
    /// other RAM cleaners seen in the last process list
    others: Vec<String>,
    shortcut: Option<Shortcut>,
    /// base process name → when it was last in front
    last_used: HashMap<String, Instant>,
    last_front: Option<String>,
    /// processes whose memory priority Maquina lowered → (their priority before, their name)
    lowered: HashMap<u32, (u32, String)>,
    last_priority_pass: Option<Instant>,
    last_auto_check: Option<Instant>,
    learned: HashMap<String, u8>,
    timeline: VecDeque<TimePoint>,
    last_timeline: Option<Instant>,
    game: GameWatch,
    game_app: Option<String>,
    game_purges: u32,
    last_game_purge: Option<Instant>,
    /// base name → private bytes when its leak was last notified
    leak_alerted: HashMap<String, u64>,
    /// what the latest automatic cleanings taught (threshold shift, softer level)
    tuning: logic::AutoTuning,
    /// seconds until RAM in use / the commit charge reach their limit at the current pace
    forecast_ram: Option<f64>,
    forecast_commit: Option<f64>,
    /// a warning was sent for this climb; armed again once it calms down
    forecast_warned: bool,
    /// app → private bytes, one reading a minute (newest last)
    app_totals: VecDeque<HashMap<String, u64>>,
    last_limit_check: Option<Instant>,
    /// app → (last trim, trims so far, memory at the last check)
    limit_stats: HashMap<String, (Option<Instant>, u32, u64)>,
    /// Maquina's web views using little memory now
    own_low: usize,
}

struct Procs {
    sys: System,
    refreshed: Option<Instant>,
}

static STATE: OnceLock<Mutex<State>> = OnceLock::new();
static PROCS: OnceLock<Mutex<Procs>> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();
static DIR: OnceLock<PathBuf> = OnceLock::new();
static CLEANING: AtomicBool = AtomicBool::new(false);
static MONITOR: OnceLock<std::thread::Thread> = OnceLock::new();

fn state() -> &'static Mutex<State> {
    STATE.get_or_init(|| {
        let saved: Saved = DIR
            .get()
            .and_then(|d| std::fs::read_to_string(d.join("state.json")).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Mutex::new(State {
            config: Config::default(),
            next_id: saved.history.iter().map(|r| r.id).max().unwrap_or(0) + 1,
            history: saved.history,
            ignored: saved.ignored_leaks.into_iter().collect(),
            learned: saved.learned,
            leaks: LeakTracker::default(),
            last_leak_sample: None,
            last_auto: None,
            backoff: 0,
            idle: None,
            agent: None,
            faults: VecDeque::new(),
            compression_pid: None,
            others: Vec::new(),
            shortcut: None,
            last_used: HashMap::new(),
            last_front: None,
            lowered: HashMap::new(),
            last_priority_pass: None,
            last_auto_check: None,
            timeline: VecDeque::new(),
            last_timeline: None,
            game: GameWatch::default(),
            game_app: None,
            game_purges: 0,
            last_game_purge: None,
            leak_alerted: HashMap::new(),
            tuning: tune_auto(&[]),
            forecast_ram: None,
            forecast_commit: None,
            forecast_warned: false,
            app_totals: VecDeque::new(),
            last_limit_check: None,
            limit_stats: HashMap::new(),
            own_low: 0,
        })
    })
}

fn procs() -> &'static Mutex<Procs> {
    PROCS.get_or_init(|| Mutex::new(Procs { sys: System::new(), refreshed: None }))
}

fn clock() -> f64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs_f64()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn save(s: &State) {
    let Some(dir) = DIR.get() else { return };
    let mut ignored: Vec<String> = s.ignored.iter().cloned().collect();
    ignored.sort();
    let saved = Saved { history: s.history.clone(), ignored_leaks: ignored, learned: s.learned.clone() };
    if let Ok(text) = serde_json::to_string(&saved) {
        let _ = std::fs::create_dir_all(dir);
        let partial = dir.join("state.json.part");
        if std::fs::write(&partial, text).is_ok() {
            let _ = std::fs::rename(&partial, dir.join("state.json"));
        }
    }
}

fn emit(record: &CleanRecord) {
    if let Some(app) = APP.get() {
        let _ = app.emit(EVENT, record);
    }
}

// -------------------------------------------------------------------------------------------------------- reading

/// Reads the memory split and remembers the disk-read counter for rates.
fn read() -> Result<Snapshot, String> {
    let compression = state().lock().compression_pid;
    let reading = platform::read(compression)?;
    if let Some(count) = reading.page_reads {
        let mut s = state().lock();
        let now = clock();
        s.faults.push_back((now, count));
        while s.faults.len() > 400 || s.faults.front().is_some_and(|(t, _)| now - t > 600.0) {
            s.faults.pop_front();
        }
    }
    Ok(reading.snapshot)
}

/// Pages read from disk per second over (about) the last `window` seconds: the median of the rates between the
/// remembered readings, so one burst (a program starting) does not stand for the whole window.
fn fault_rate(window: f64) -> Option<f64> {
    let s = state().lock();
    let readings: Vec<(f64, u64)> = s.faults.iter().copied().collect();
    median_rate(&readings, window)
}

/// Refreshes the process list. CPU use is averaged since the previous refresh, so a fresh list gets a second sample
/// one second later.
fn refresh_procs(p: &mut Procs) {
    let stale = p.refreshed.map_or(true, |t| t.elapsed() > Duration::from_secs(120));
    p.sys.refresh_processes(ProcessesToUpdate::All, true);
    if stale {
        std::thread::sleep(Duration::from_secs(1));
        p.sys.refresh_processes(ProcessesToUpdate::All, true);
    }
    p.refreshed = Some(Instant::now());
    let names: Vec<String> = p.sys.processes().values().map(|proc| proc.name().to_string_lossy().to_string()).collect();
    let compression = p
        .sys
        .processes()
        .iter()
        .find(|(_, proc)| logic::base_name(&proc.name().to_string_lossy()) == "memory compression")
        .map(|(pid, _)| pid.as_u32());
    let others = logic::other_cleaners(names.iter().map(String::as_str));
    let mut s = state().lock();
    s.compression_pid = compression;
    s.others = others;
}

/// Refreshes the process list unless it is only a few seconds old (the leak watch and the memory priority share it).
fn fresh_procs(p: &mut Procs) {
    if p.refreshed.map_or(true, |t| t.elapsed() > Duration::from_secs(5)) {
        refresh_procs(p);
    }
}

/// What the user is doing, for choosing what to trim: base names of the apps on screen, and seconds since each app
/// was last in front.
fn usage(procs: &[ProcSample]) -> (HashSet<String>, HashMap<String, u64>) {
    let on_screen = platform::visible_window_pids();
    let visible = procs.iter().filter(|p| on_screen.contains(&p.pid)).map(|p| logic::base_name(&p.name)).collect();
    let last_used = state().lock().last_used.iter().map(|(name, at)| (name.clone(), at.elapsed().as_secs())).collect();
    (visible, last_used)
}

fn samples(p: &Procs) -> Vec<ProcSample> {
    p.sys
        .processes()
        .iter()
        .map(|(pid, proc)| ProcSample {
            pid: pid.as_u32(),
            parent: proc.parent().map(|pp| pp.as_u32()),
            name: proc.name().to_string_lossy().to_string(),
            cpu: proc.cpu_usage(),
            working_set: proc.memory(),
        })
        .collect()
}

// ------------------------------------------------------------------------------------------------------- cleaning

fn admin_available() -> (bool, Option<agent::AgentClient>) {
    if platform::is_elevated() {
        return (true, None);
    }
    let agent = state().lock().agent.clone();
    (agent.is_some(), agent)
}

fn run_steps(steps: &[Step], pids: &[u32]) -> (Execution, bool) {
    match admin_available() {
        (true, None) => (platform::execute(steps, pids, true), true),
        (true, Some(agent)) => match agent.run(steps, pids) {
            Ok(execution) => (execution, true),
            Err(_) => {
                // the helper is gone (closed by hand, killed): forget it and do what works without it
                state().lock().agent = None;
                (platform::execute(steps, pids, false), false)
            }
        },
        _ => (platform::execute(steps, pids, false), false),
    }
}

struct Busy;

impl Drop for Busy {
    fn drop(&mut self) {
        CLEANING.store(false, Ordering::SeqCst);
    }
}

fn clean(level: Level, source: &str) -> Result<CleanRecord, String> {
    if !platform::SUPPORTED {
        return Err("unsupported".into());
    }
    if CLEANING.swap(true, Ordering::SeqCst) {
        return Err("busy".into());
    }
    let _busy = Busy;
    let started = Instant::now();
    let mut before = read()?;
    let mut faults_before = fault_rate(120.0);
    if faults_before.is_none() {
        // nothing read lately to compare with: a few seconds of baseline, in slices for a median
        for _ in 0..2 {
            std::thread::sleep(Duration::from_millis(1600));
            before = read()?;
        }
        faults_before = fault_rate(120.0);
    }
    let (exclusions, threshold) = {
        let s = state().lock();
        (s.config.exclusions.clone(), s.config.auto_config().threshold_pct)
    };
    let learned = learned_names();
    // (pid, app, working set before) of every process it chose, for learning from them afterwards
    let mut chosen: Vec<(u32, String, u64)> = Vec::new();
    let targets = if steps_for(level).contains(&Step::TrimProcesses) {
        let mut p = procs().lock();
        refresh_procs(&mut p);
        let procs = samples(&p);
        drop(p);
        let (visible, last_used) = usage(&procs);
        let ctx = TrimContext {
            level,
            own_pid: std::process::id(),
            foreground_pid: platform::foreground_pid(),
            exclusions: &exclusions,
            visible: &visible,
            last_used: &last_used,
            learned: &learned,
        };
        let targets = trim_targets(&procs, &ctx);
        let targets = if source == "auto" {
            // an automatic cleaning takes only about what gets the machine back under the threshold
            limit_by_budget(&targets, &procs, auto_budget(before.total, before.used(), threshold))
        } else {
            targets
        };
        let by_pid: HashMap<u32, &ProcSample> = procs.iter().map(|p| (p.pid, p)).collect();
        chosen = targets.iter().filter_map(|pid| by_pid.get(pid).map(|p| (p.pid, logic::base_name(&p.name), p.working_set))).collect();
        targets
    } else {
        Vec::new()
    };
    let (execution, admin) = run_steps(&steps_for(level), &targets);
    let trimmed: HashSet<u32> = execution.trimmed.iter().copied().collect();
    chosen.retain(|(pid, _, _)| trimmed.contains(pid));
    // the counters settle a moment after the lists change
    std::thread::sleep(Duration::from_millis(400));
    let after = read()?;
    let freed = before.used() as i64 - after.used() as i64;
    let to_free = after.free.zip(before.free).map(|(a, b)| a as i64 - b as i64).unwrap_or(0);
    let record = {
        let mut s = state().lock();
        let record = CleanRecord {
            id: s.next_id,
            at: now_ms(),
            level: level.as_str().into(),
            source: source.into(),
            admin,
            before: before.clone(),
            after,
            freed,
            to_free,
            steps: execution.results,
            duration_ms: started.elapsed().as_millis() as u64,
            followup: None,
            verdict: Verdict::Pending.as_str().into(),
        };
        s.next_id += 1;
        s.history.insert(0, record.clone());
        s.history.truncate(HISTORY_KEEP);
        if source == "auto" {
            s.last_auto = Some(Instant::now());
        }
        save(&s);
        record
    };
    emit(&record);
    let (id, used_before, auto) = (record.id, before.used(), source == "auto");
    // «Vaciar caché» does not change the available memory: judge what it turned into free memory, and not by whether
    // it stayed free (Windows fills free memory with cache again on purpose)
    let (gain, judge_kept) = if level == Level::Cache { (to_free, false) } else { (freed, true) };
    std::thread::spawn(move || follow_up(id, used_before, gain, judge_kept, faults_before, auto, chosen));
    Ok(record)
}

fn learned_names() -> HashSet<String> {
    state().lock().learned.iter().filter(|(_, strikes)| needs_memory(**strikes)).map(|(name, _)| name.clone()).collect()
}

/// After a cleaning: how much each trimmed app took back in the 90 s, added up per app, and what that teaches.
fn learn_from(trimmed: &[(u32, String, u64)]) {
    let mut per_app: HashMap<String, (u64, u64)> = HashMap::new();
    for (pid, name, before) in trimmed {
        // a process that closed in between says nothing
        let Some(later) = platform::working_set(*pid) else { continue };
        let entry = per_app.entry(name.clone()).or_default();
        entry.0 += before;
        entry.1 += later;
    }
    let mut s = state().lock();
    for (name, (before, later)) in per_app {
        let strikes = s.learned.get(&name).copied().unwrap_or(0);
        let next = learn(strikes, before, later);
        if next == 0 {
            s.learned.remove(&name);
        } else {
            s.learned.insert(name, next);
        }
    }
}

/// Judges a cleaning: disk reads in the 30 s after it (the median of 5-second slices), and how much was still free
/// after 90 s.
fn follow_up(id: u64, used_before: u64, gain: i64, judge_kept: bool, faults_before: Option<f64>, auto: bool, trimmed: Vec<(u32, String, u64)>) {
    let started = Instant::now();
    let mut readings: Vec<(f64, u64)> = Vec::new();
    for slice in 0..=FOLLOWUP_FAULTS_SECS / FOLLOWUP_SLICE_SECS {
        if slice > 0 {
            std::thread::sleep(Duration::from_secs(FOLLOWUP_SLICE_SECS));
        }
        if let Some(count) = platform::read(None).ok().and_then(|r| r.page_reads) {
            readings.push((started.elapsed().as_secs_f64(), count));
        }
    }
    let faults_after = median_rate(&readings, FOLLOWUP_FAULTS_SECS as f64 + 5.0);
    std::thread::sleep(Duration::from_secs(FOLLOWUP_KEEP_SECS).saturating_sub(started.elapsed()));
    learn_from(&trimmed);
    let Ok(later) = read() else { return };
    let kept = used_before as i64 - later.used() as i64;
    let verdict = judge(gain, judge_kept.then_some(kept), faults_before, faults_after);
    let updated = {
        let mut s = state().lock();
        if auto {
            s.backoff = if verdict == Verdict::Useful { 0 } else { (s.backoff + 1).min(4) };
        }
        let Some(record) = s.history.iter_mut().find(|r| r.id == id) else { return };
        record.followup = Some(Followup {
            used_later: later.used(),
            kept,
            faults_before,
            faults_after,
        });
        record.verdict = verdict.as_str().into();
        let updated = record.clone();
        save(&s);
        updated
    };
    emit(&updated);
}

// ------------------------------------------------------------------------------------------- automatic + leaks

/// One background thread: every 5 s it notes the app in front (and gives it back its memory priority), every 10 s it
/// checks the automatic mode, every minute it samples private memory for the leak watch and lowers the memory priority
/// of background programs.
fn start_monitor() {
    if MONITOR.get().is_some() {
        return;
    }
    let handle = std::thread::Builder::new()
        .name("memory-cleaner".into())
        .spawn(|| {
            // leave startup alone, then one look at the processes (compressed memory, other cleaners)
            std::thread::sleep(Duration::from_secs(20));
            refresh_procs(&mut procs().lock());
            loop {
                let config = state().lock().config.clone();
                track_foreground();
                if sample_timeline() {
                    forecast_tick(&config);
                }
                if let Some(app) = APP.get() {
                    let low = own::tick(app, config.own_saver);
                    state().lock().own_low = low;
                }
                if !config.limits.is_empty() && platform::SUPPORTED {
                    limits_tick(&config);
                }
                if config.game_mode {
                    game_tick(&config);
                } else if state().lock().game.active {
                    end_game();
                }
                if config.leak_watch {
                    sample_leaks();
                }
                if !config.lower_priority && !state().lock().lowered.is_empty() {
                    restore_priorities();
                }
                // with the option off it still repairs: apps in use left at the low priority get theirs back
                priority_pass(&config);
                if config.auto {
                    let due = state().lock().last_auto_check.map_or(true, |t| t.elapsed().as_secs_f64() >= AUTO_CHECK_SECS - 0.5);
                    if due {
                        state().lock().last_auto_check = Some(Instant::now());
                        check_auto(&config);
                    }
                }
                std::thread::park_timeout(Duration::from_secs(TICK_SECS));
            }
        });
    if let Ok(handle) = handle {
        let _ = MONITOR.set(handle.thread().clone());
    }
}

fn wake_monitor() {
    if let Some(t) = MONITOR.get() {
        t.unpark();
    }
}

/// One point of the last hour's graph every 10 s (it also keeps the disk-read readings fresh). True when it took one.
fn sample_timeline() -> bool {
    let due = state().lock().last_timeline.map_or(true, |t| t.elapsed().as_secs_f64() >= TIMELINE_EVERY_SECS - 0.5);
    if !due {
        return false;
    }
    let Ok(snapshot) = read() else { return false };
    let faults = fault_rate(25.0);
    let mut s = state().lock();
    s.last_timeline = Some(Instant::now());
    s.timeline.push_back(TimePoint { at: now_ms(), used: snapshot.used_pct() as f32, commit: snapshot.commit_pct() as f32, faults: faults.map(|f| f as f32) });
    while s.timeline.len() > TIMELINE_KEEP {
        s.timeline.pop_front();
    }
    true
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForecastAlert {
    /// "commit" (programs will fail to get memory) or "ram" (RAM fills up, with the automatic mode off)
    pub kind: String,
    pub secs: u64,
    /// the app that grew the most in the last minutes
    pub app: Option<String>,
    pub grown: u64,
}

/// Where the last ten minutes lead: the commit charge reaching 95 % within a quarter of an hour is told once (with the
/// app that grows the most); RAM filling within five minutes makes the automatic mode act early, or is told when the
/// mode is off.
fn forecast_tick(config: &Config) {
    let alert = {
        let mut s = state().lock();
        let first = s.timeline.front().map(|p| p.at).unwrap_or(0);
        let series = |f: &dyn Fn(&TimePoint) -> f32| -> Vec<(f64, f64)> {
            s.timeline.iter().map(|p| ((p.at - first) as f64 / 1000.0, f(p) as f64)).collect()
        };
        let ram = forecast(&series(&|p| p.used), FORECAST_LIMIT_PCT, FORECAST_WINDOW_SECS, FORECAST_HORIZON_SECS);
        let commit = forecast(&series(&|p| p.commit), FORECAST_LIMIT_PCT, FORECAST_WINDOW_SECS, FORECAST_HORIZON_SECS);
        s.forecast_ram = ram;
        s.forecast_commit = commit;
        let ram_soon = ram.filter(|secs| *secs <= SOON_FULL_SECS && !config.auto);
        let now_commit = s.timeline.back().map(|p| p.commit).unwrap_or(0.0);
        let now_used = s.timeline.back().map(|p| p.used).unwrap_or(0.0);
        if commit.is_none() && ram_soon.is_none() {
            // calm again: the next climb is told too
            if now_commit < 85.0 && now_used < 85.0 {
                s.forecast_warned = false;
            }
            None
        } else if s.forecast_warned {
            None
        } else {
            s.forecast_warned = true;
            let (kind, secs) = match commit {
                Some(secs) => ("commit", secs),
                None => ("ram", ram_soon.unwrap_or(0.0)),
            };
            let grower = match (s.app_totals.front(), s.app_totals.back()) {
                (Some(old), Some(new)) if s.app_totals.len() >= 2 => top_grower(old, new),
                _ => None,
            };
            Some(ForecastAlert { kind: kind.into(), secs: secs as u64, app: grower.as_ref().map(|g| g.0.clone()), grown: grower.map_or(0, |g| g.1) })
        }
    };
    if let (Some(alert), Some(app)) = (alert, APP.get()) {
        let _ = app.emit(FORECAST_EVENT, alert);
    }
}

// --------------------------------------------------------------------------------------------------- app limits

/// Apps over the limit the user gave them lose their largest background processes' pages, at most every 30 s each.
fn limits_tick(config: &Config) {
    let due = state().lock().last_limit_check.map_or(true, |t| t.elapsed().as_secs_f64() >= LIMIT_CHECK_SECS);
    if !due || CLEANING.load(Ordering::SeqCst) {
        return;
    }
    state().lock().last_limit_check = Some(Instant::now());
    let procs = {
        let mut p = procs().lock();
        fresh_procs(&mut p);
        samples(&p)
    };
    let own_tree: HashSet<u32> = logic::descendants_of(std::process::id(), &procs).into_iter().collect();
    let front = platform::foreground_pid();
    for limit in &config.limits {
        let key = logic::base_name(&limit.name);
        if key.is_empty() || key == "maquina" {
            continue;
        }
        let members: Vec<(u32, u64)> = procs
            .iter()
            .filter(|p| !own_tree.contains(&p.pid) && logic::base_name(&p.name) == key)
            .map(|p| (p.pid, p.working_set))
            .collect();
        let total: u64 = members.iter().map(|m| m.1).sum();
        let recent = {
            let mut s = state().lock();
            let stat = s.limit_stats.entry(key.clone()).or_insert((None, 0, 0));
            stat.2 = total;
            stat.0.is_some_and(|t| t.elapsed().as_secs_f64() < LIMIT_TRIM_EVERY_SECS)
        };
        if recent {
            continue;
        }
        let trims = limit_trims(&members, limit.mb.saturating_mul(1024 * 1024), front);
        if trims.is_empty() {
            continue;
        }
        let mut done = 0;
        for pid in trims {
            if platform::trim_process(pid).is_ok() {
                done += 1;
            }
        }
        let mut s = state().lock();
        let stat = s.limit_stats.entry(key).or_insert((None, 0, 0));
        stat.0 = Some(Instant::now());
        stat.1 += u32::from(done > 0);
    }
    let names: HashSet<String> = config.limits.iter().map(|l| logic::base_name(&l.name)).collect();
    state().lock().limit_stats.retain(|k, _| names.contains(k));
}

// ------------------------------------------------------------------------------------------------- game mode

fn game_tick(config: &Config) {
    let fullscreen = platform::fullscreen_busy(std::process::id());
    let event = state().lock().game.update(clock(), fullscreen);
    match event {
        Some(GameEvent::Started) => {
            let app = platform::foreground_pid().and_then(platform::process_name);
            {
                let mut s = state().lock();
                s.game_app = app;
                s.game_purges = 0;
            }
            std::thread::spawn(start_game);
        }
        Some(GameEvent::Ended) => end_game(),
        None => {}
    }
    if config.game_purge && state().lock().game.active {
        game_purge();
    }
}

/// A game took the screen: everything else in the background gets a low memory priority (its pages go first when the
/// game wants memory), and if RAM is well used, one «Normal» cleaning while the game loads.
fn start_game() {
    let procs = {
        let mut p = procs().lock();
        refresh_procs(&mut p);
        samples(&p)
    };
    let (config, lowered) = {
        let s = state().lock();
        (s.config.clone(), s.lowered.keys().copied().collect::<HashSet<u32>>())
    };
    let (visible, last_used, learned) = (HashSet::new(), HashMap::new(), HashSet::new());
    let ctx = TrimContext {
        level: Level::Deep,
        own_pid: std::process::id(),
        foreground_pid: platform::foreground_pid(),
        exclusions: &config.exclusions,
        visible: &visible,
        last_used: &last_used,
        learned: &learned,
    };
    let names: HashMap<u32, String> = procs.iter().map(|p| (p.pid, logic::base_name(&p.name))).collect();
    for pid in game_lower_targets(&procs, &ctx).into_iter().filter(|pid| !lowered.contains(pid)) {
        let Some(original) = platform::memory_priority(pid) else { continue };
        if original > LOW_MEMORY_PRIORITY && platform::set_memory_priority(pid, LOW_MEMORY_PRIORITY) {
            state().lock().lowered.insert(pid, (original, names.get(&pid).cloned().unwrap_or_default()));
        }
    }
    if read().is_ok_and(|snap| snap.used_pct() >= 70.0) {
        let _ = clean(Level::Normal, "game");
    }
}

/// The game is over: everything gets its priority back; the regular pass lowers the idle ones again a moment later.
fn end_game() {
    {
        let mut s = state().lock();
        s.game.active = false;
        s.game_app = None;
        s.last_priority_pass = None;
    }
    restore_priorities();
}

/// During a game, with the option on and administrator rights: empties the standby cache when free memory runs out.
fn game_purge() {
    let since = state().lock().last_game_purge.map(|t| t.elapsed().as_secs_f64());
    let Ok(snap) = read() else { return };
    let (Some(free), Some(standby)) = (snap.free, snap.standby) else { return };
    if !game_purge_due(snap.total, free, standby, since) || !admin_available().0 || CLEANING.load(Ordering::SeqCst) {
        return;
    }
    state().lock().last_game_purge = Some(Instant::now());
    let (execution, _) = run_steps(&[Step::PurgeStandby], &[]);
    if execution.results.first().is_some_and(|r| r.ok) {
        state().lock().game_purges += 1;
    }
}

/// Notes the app in front; if Maquina had lowered its memory priority, it gets it back right away.
fn track_foreground() {
    let Some(pid) = platform::foreground_pid() else { return };
    let Some(name) = platform::process_name(pid).map(|n| logic::base_name(&n)) else { return };
    let back: Vec<(u32, u32)> = {
        let mut s = state().lock();
        s.last_used.insert(name.clone(), Instant::now());
        if s.last_front.as_deref() == Some(name.as_str()) {
            return;
        }
        s.last_front = Some(name.clone());
        let pids: Vec<u32> = s.lowered.iter().filter(|(_, (_, n))| *n == name).map(|(pid, _)| *pid).collect();
        let mut back: Vec<(u32, u32)> = pids.into_iter().filter_map(|pid| s.lowered.remove(&pid).map(|(original, _)| (pid, original))).collect();
        // an app opened from a parent that was low inherited it: the app in front never stays low
        if !back.iter().any(|(p, _)| *p == pid) && platform::memory_priority(pid) == Some(LOW_MEMORY_PRIORITY) {
            back.push((pid, NORMAL_MEMORY_PRIORITY));
        }
        back
    };
    for (pid, original) in back {
        platform::set_memory_priority(pid, original);
    }
}

/// Once a minute: lowers the memory priority of idle background programs and restores the ones the user came back to.
fn priority_pass(config: &Config) {
    // during a game everything in the background is already low; the pass resumes when it ends
    if state().lock().game.active {
        return;
    }
    let due = state().lock().last_priority_pass.map_or(true, |t| t.elapsed().as_secs_f64() >= PRIORITY_PASS_SECS);
    if !due || CLEANING.load(Ordering::SeqCst) {
        return;
    }
    state().lock().last_priority_pass = Some(Instant::now());
    let procs = {
        let mut p = procs().lock();
        fresh_procs(&mut p);
        samples(&p)
    };
    let alive: HashSet<u32> = procs.iter().map(|p| p.pid).collect();
    let lowered: HashSet<u32> = {
        let mut s = state().lock();
        s.lowered.retain(|pid, _| alive.contains(pid));
        s.lowered.keys().copied().collect()
    };
    let (visible, last_used) = usage(&procs);
    let learned = learned_names();
    let ctx = TrimContext {
        level: Level::Light,
        own_pid: std::process::id(),
        foreground_pid: platform::foreground_pid(),
        exclusions: &config.exclusions,
        visible: &visible,
        last_used: &last_used,
        learned: &learned,
    };
    let inherited = untracked_low(&procs, &lowered);
    let plan = priority_plan(&procs, &ctx, &lowered, &inherited);
    let names: HashMap<u32, String> = procs.iter().map(|p| (p.pid, logic::base_name(&p.name))).collect();
    for pid in &plan.repair {
        platform::set_memory_priority(*pid, NORMAL_MEMORY_PRIORITY);
    }
    if !config.lower_priority {
        return;
    }
    let mut done: Vec<(u32, u32, String)> = plan.adopt.iter().map(|pid| (*pid, NORMAL_MEMORY_PRIORITY, names.get(pid).cloned().unwrap_or_default())).collect();
    for pid in plan.lower {
        // a program that already asked for a low priority is its own business: leave it, and never restore it
        let Some(original) = platform::memory_priority(pid) else { continue };
        if original <= LOW_MEMORY_PRIORITY {
            continue;
        }
        if platform::set_memory_priority(pid, LOW_MEMORY_PRIORITY) {
            done.push((pid, original, names.get(&pid).cloned().unwrap_or_default()));
        }
    }
    let restored: Vec<(u32, u32)> = {
        let mut s = state().lock();
        for (pid, original, name) in done {
            s.lowered.insert(pid, (original, name));
        }
        plan.restore.iter().filter_map(|pid| s.lowered.remove(pid).map(|(original, _)| (*pid, original))).collect()
    };
    for (pid, original) in restored {
        platform::set_memory_priority(pid, original);
    }
}

/// Processes Maquina does not track that sit exactly at the low priority it uses.
fn untracked_low(procs: &[ProcSample], tracked: &HashSet<u32>) -> HashSet<u32> {
    procs
        .iter()
        .filter(|p| p.pid > 4 && !tracked.contains(&p.pid))
        .filter(|p| platform::memory_priority(p.pid) == Some(LOW_MEMORY_PRIORITY))
        .map(|p| p.pid)
        .collect()
}

/// Before giving priorities back: what the lowered processes started meanwhile inherited the low priority; it is
/// tracked too, so it gets it back with them.
fn adopt_children() {
    let tracked: HashSet<u32> = state().lock().lowered.keys().copied().collect();
    if tracked.is_empty() {
        return;
    }
    let procs = {
        let mut p = procs().lock();
        refresh_procs(&mut p);
        samples(&p)
    };
    let inherited = untracked_low(&procs, &tracked);
    let names: HashMap<u32, String> = procs.iter().map(|p| (p.pid, logic::base_name(&p.name))).collect();
    let mut s = state().lock();
    for pid in inherited_from(&procs, &tracked, &inherited) {
        s.lowered.insert(pid, (NORMAL_MEMORY_PRIORITY, names.get(&pid).cloned().unwrap_or_default()));
    }
}

/// Gives every lowered process its memory priority back (the option was turned off, or Maquina is closing).
fn restore_priorities() {
    adopt_children();
    let lowered: Vec<(u32, u32)> = state().lock().lowered.drain().map(|(pid, (original, _))| (pid, original)).collect();
    for (pid, original) in lowered {
        platform::set_memory_priority(pid, original);
    }
}

/// Maquina is closing: nothing it lowered stays lowered.
pub fn shutdown() {
    if STATE.get().is_some() {
        restore_priorities();
    }
    if let Some(app) = APP.get() {
        own::restore_all(app);
    }
}

fn sample_leaks() {
    let due = state().lock().last_leak_sample.map_or(true, |t| t.elapsed().as_secs_f64() >= logic::LEAK_SAMPLE_SECS);
    if !due || CLEANING.load(Ordering::SeqCst) {
        return;
    }
    let rows: Vec<(u32, u64, String, u64)> = {
        let mut p = procs().lock();
        fresh_procs(&mut p);
        p.sys
            .processes()
            .iter()
            .filter(|(_, proc)| proc.memory() >= 16 * 1024 * 1024)
            .filter_map(|(pid, proc)| {
                let bytes = platform::private_bytes(pid.as_u32())?;
                Some((pid.as_u32(), proc.start_time(), proc.name().to_string_lossy().to_string(), bytes))
            })
            .collect()
    };
    let mut totals: HashMap<String, u64> = HashMap::new();
    for (_, _, name, bytes) in &rows {
        *totals.entry(logic::base_name(name)).or_default() += bytes;
    }
    let alerts: Vec<LeakInfo> = {
        let mut s = state().lock();
        s.app_totals.push_back(totals);
        while s.app_totals.len() > APP_TOTALS_KEEP {
            s.app_totals.pop_front();
        }
        s.leaks.update(clock(), &rows);
        s.last_leak_sample = Some(Instant::now());
        if !s.config.leak_notify {
            Vec::new()
        } else {
            let groups = group_leaks(&s.leaks.leaks(&s.ignored));
            let mut due = Vec::new();
            for g in groups {
                let key = logic::base_name(&g.name);
                if leak_alert_due(g.current, s.leak_alerted.get(&key).copied()) {
                    s.leak_alerted.insert(key, g.current);
                    due.push(leak_info(g));
                }
            }
            due
        }
    };
    if let Some(app) = APP.get() {
        for alert in alerts {
            let _ = app.emit(LEAK_EVENT, alert);
        }
    }
}

fn leak_info(g: logic::LeakGroup) -> LeakInfo {
    LeakInfo { pid: g.pids[0], count: g.pids.len(), pids: g.pids, name: g.name, current: g.current, grown: g.grown, per_minute: g.per_minute, minutes: g.minutes }
}

fn check_auto(config: &Config) {
    let Ok(snapshot) = read() else { return };
    let (last, backoff, soon_full, tuning) = {
        let mut s = state().lock();
        let verdicts: Vec<&str> = s.history.iter().filter(|r| r.source == "auto").map(|r| r.verdict.as_str()).collect();
        let tuning = tune_auto(&verdicts);
        s.tuning = tuning;
        (s.last_auto, s.backoff, s.forecast_ram.is_some_and(|secs| secs <= SOON_FULL_SECS), tuning)
    };
    let now = clock();
    let input = AutoInput {
        now_secs: now as u64,
        used_pct: snapshot.used_pct(),
        commit_pct: snapshot.commit_pct(),
        // a minute of readings (one every 10 s here), so a program starting does not count as pressure
        faults: fault_rate(65.0),
        fullscreen: config.skip_fullscreen && platform::fullscreen_busy(std::process::id()),
        last_clean_secs: last.map(|t| (now - t.elapsed().as_secs_f64()).max(0.0) as u64),
        backoff,
        soon_full,
    };
    match decide_auto(&config.auto_config().tuned(&tuning), &input) {
        Ok(level) => {
            state().lock().idle = None;
            let _ = clean(level, "auto");
        }
        Err(idle) => state().lock().idle = Some(idle),
    }
}

// ------------------------------------------------------------------------------------------------------- shortcut

fn apply_shortcut(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    let registry = app.global_shortcut();
    let wanted: Option<Shortcut> = if accelerator.trim().is_empty() {
        None
    } else {
        Some(accelerator.trim().parse().map_err(|e| format!("Atajo inválido '{accelerator}': {e}"))?)
    };
    // Registering waits for the main thread, which takes this lock when the shortcut is pressed: never both at once.
    let old = {
        let mut s = state().lock();
        if s.shortcut == wanted {
            return Ok(());
        }
        s.shortcut.take()
    };
    if let Some(old) = old {
        let _ = registry.unregister(old);
    }
    if let Some(shortcut) = wanted {
        registry
            .on_shortcut(shortcut, |_app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    let level = Level::parse(&state().lock().config.shortcut_level).unwrap_or(Level::Normal);
                    std::thread::spawn(move || {
                        let _ = clean(level, "shortcut");
                    });
                }
            })
            .map_err(|e| {
                if e.to_string().contains("already registered") {
                    format!("El atajo '{accelerator}' ya lo usa otro programa.")
                } else {
                    format!("No se pudo registrar el atajo '{accelerator}': {e}")
                }
            })?;
        state().lock().shortcut = Some(shortcut);
    }
    Ok(())
}

// --------------------------------------------------------------------------------------------------------- setup

pub fn setup(app: &AppHandle) {
    let _ = APP.set(app.clone());
    if let Ok(dir) = app.path().app_data_dir() {
        let dir = dir.join("memory-cleaner");
        agent::remove_stale(&dir);
        let _ = DIR.set(dir);
    }
    state();
    start_monitor();
}

// ------------------------------------------------------------------------------------------------------- commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminStatus {
    /// Maquina itself runs as administrator
    pub elevated: bool,
    /// the elevated helper is running
    pub agent: bool,
    pub privileges: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoStatus {
    pub enabled: bool,
    /// "disabled", "below", "calm", "cooldown", "fullscreen" or "armed"
    pub state: String,
    pub remaining_secs: Option<u64>,
    /// the threshold in use: the user's, or higher when the latest automatic cleanings did not help
    pub threshold: f64,
    /// why it was raised: "counterproductive", "not_helping" or "little_effect"
    pub tuned: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeakInfo {
    /// the first process; `pids` has them all (one app, several processes)
    pub pid: u32,
    pub pids: Vec<u32>,
    pub count: usize,
    pub name: String,
    pub current: u64,
    pub grown: u64,
    pub per_minute: f64,
    pub minutes: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStatus {
    /// cleaning works on this system
    pub supported: bool,
    pub snapshot: Option<Snapshot>,
    /// pages read from disk per second lately (memory pressure)
    pub faults_per_sec: Option<f64>,
    pub admin: AdminStatus,
    pub cleaning: bool,
    pub auto: AutoStatus,
    pub leak_watch: bool,
    pub history: Vec<CleanRecord>,
    pub leaks: Vec<LeakInfo>,
    /// other RAM cleaners running (they purge the cache over and over)
    pub other_cleaners: Vec<String>,
    pub lower_priority: bool,
    /// background programs whose memory priority Maquina lowered
    pub lowered: usize,
    /// the last hour, one point every 30 s
    pub timeline: Vec<TimePoint>,
    pub game: GameStatus,
    /// apps that took their memory straight back after trims; only «a fondo» trims them
    pub learned: Vec<String>,
    /// seconds until RAM in use / the commit charge reach 95 % at the pace of the last ten minutes
    pub forecast: ForecastStatus,
    /// the app limits the user set, with what each app holds now
    pub limits: Vec<LimitStatus>,
    /// Maquina's own web views using little memory (their windows are minimized or hidden)
    pub own_low: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForecastStatus {
    pub ram: Option<u64>,
    pub commit: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitStatus {
    pub name: String,
    pub limit: u64,
    pub current: u64,
    /// times it was trimmed for going over
    pub trims: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameStatus {
    pub enabled: bool,
    pub active: bool,
    pub app: Option<String>,
    /// times the standby cache was emptied during this game
    pub purges: u32,
}

fn admin_status() -> AdminStatus {
    let elevated = platform::is_elevated();
    let agent = state().lock().agent.clone();
    AdminStatus {
        elevated,
        agent: agent.is_some(),
        privileges: if elevated { platform::enable_privileges() } else { agent.map(|a| a.privileges).unwrap_or_default() },
    }
}

fn status() -> MemoryStatus {
    let snapshot = read().ok();
    let faults_per_sec = fault_rate(30.0);
    let s = state().lock();
    let auto = if !s.config.auto {
        AutoStatus { enabled: false, state: "disabled".into(), remaining_secs: None, threshold: s.config.threshold, tuned: None }
    } else {
        let (name, remaining) = match s.idle {
            Some(AutoIdle::Cooldown { remaining_secs }) => ("cooldown", Some(remaining_secs)),
            Some(AutoIdle::Fullscreen) => ("fullscreen", None),
            Some(AutoIdle::Calm) => ("calm", None),
            Some(AutoIdle::BelowThreshold) | None => ("below", None),
            Some(AutoIdle::Disabled) => ("disabled", None),
        };
        let tuned = s.config.auto_config().tuned(&s.tuning);
        AutoStatus { enabled: true, state: name.into(), remaining_secs: remaining, threshold: tuned.threshold_pct, tuned: s.tuning.reason.map(String::from) }
    };
    let leaks = if s.config.leak_watch { group_leaks(&s.leaks.leaks(&s.ignored)).into_iter().take(5).map(leak_info).collect() } else { Vec::new() };
    let history = s.history.iter().take(HISTORY_SENT).cloned().collect();
    let leak_watch = s.config.leak_watch;
    let other_cleaners = s.others.clone();
    let (lower_priority, lowered) = (s.config.lower_priority, s.lowered.len());
    let timeline = s.timeline.iter().rev().step_by(TIMELINE_SENT_STEP).cloned().collect::<Vec<_>>().into_iter().rev().collect();
    let game = GameStatus { enabled: s.config.game_mode, active: s.game.active, app: s.game_app.clone(), purges: s.game_purges };
    let mut learned: Vec<String> = s.learned.iter().filter(|(_, k)| needs_memory(**k)).map(|(n, _)| n.clone()).collect();
    learned.sort();
    let forecast = ForecastStatus { ram: s.forecast_ram.map(|x| x as u64), commit: s.forecast_commit.map(|x| x as u64) };
    let limits = s
        .config
        .limits
        .iter()
        .map(|l| {
            let stat = s.limit_stats.get(&logic::base_name(&l.name)).copied().unwrap_or((None, 0, 0));
            LimitStatus { name: l.name.clone(), limit: l.mb * 1024 * 1024, current: stat.2, trims: stat.1 }
        })
        .collect();
    let own_low = s.own_low;
    drop(s);
    MemoryStatus {
        supported: platform::SUPPORTED,
        snapshot,
        faults_per_sec,
        admin: admin_status(),
        cleaning: CLEANING.load(Ordering::SeqCst),
        auto,
        leak_watch,
        history,
        leaks,
        other_cleaners,
        lower_priority,
        lowered,
        timeline,
        game,
        learned,
        forecast,
        limits,
        own_low,
    }
}

// --------------------------------------------------------------------------------------------------- diagnosis

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub key: String,
    /// the executable's description («Google Chrome») or its name
    pub name: String,
    pub count: u32,
    pub private: u64,
    pub working_set: u64,
    /// Maquina itself, with its webviews, terminals and agents
    pub own: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckInfo {
    pub id: String,
    /// "ok", "info" or "warn"
    pub severity: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnosis {
    pub apps: Vec<AppInfo>,
    pub checks: Vec<CheckInfo>,
    pub startup_enabled: usize,
    pub startup_total: usize,
    /// commit limit minus RAM: about the page file's size
    pub pagefile: u64,
    pub compression: Option<bool>,
    pub total: u64,
    /// the memory modules, when the firmware tells (Windows)
    pub hardware: Option<logic::RamInfo>,
    /// swap in bytes and whether it is zram (Linux)
    pub swap: Option<u64>,
    pub zram: Option<bool>,
}

fn private_by_pid(procs: &[ProcSample]) -> HashMap<u32, u64> {
    procs.iter().filter_map(|p| platform::private_bytes(p.pid).map(|b| (p.pid, b))).collect()
}

fn diagnosis() -> Result<Diagnosis, String> {
    let snap = read()?;
    let procs = {
        let mut p = procs().lock();
        fresh_procs(&mut p);
        samples(&p)
    };
    let private = private_by_pid(&procs);
    let apps = group_apps(&procs, &private, std::process::id())
        .into_iter()
        .take(10)
        .map(|g| {
            let name = if g.own {
                "Maquina".to_string()
            } else {
                platform::process_path(g.sample_pid).and_then(|p| platform::file_description(&p)).unwrap_or_else(|| g.key.clone())
            };
            AppInfo { key: g.key, name, count: g.count, private: g.private, working_set: g.working_set, own: g.own }
        })
        .collect();
    let startup = startup::list();
    let (compression, others, commit_peak, faults_hour) = {
        let s = state().lock();
        let peak = s.timeline.iter().map(|p| p.commit as f64).fold(snap.commit_pct(), f64::max);
        let mut faults: Vec<f64> = s.timeline.iter().filter_map(|p| p.faults.map(|f| f as f64)).collect();
        faults.sort_by(|a, b| a.total_cmp(b));
        let median = (!faults.is_empty()).then(|| faults[faults.len() / 2]);
        (cfg!(windows).then(|| s.compression_pid.is_some()), s.others.len(), peak, median)
    };
    let input = CheckInput {
        total: snap.total,
        commit_limit: snap.commit_limit,
        commit_peak_pct: commit_peak,
        compression,
        other_cleaners: others,
        startup_enabled: startup.iter().filter(|e| e.enabled).count(),
        faults_hour,
        linux: platform::linux_memory(),
        hardware: platform::ram_info(),
    };
    Ok(Diagnosis {
        apps,
        checks: checks(&input).into_iter().map(|(id, sev)| CheckInfo { id: id.into(), severity: sev.as_str().into() }).collect(),
        startup_enabled: input.startup_enabled,
        startup_total: startup.len(),
        pagefile: snap.commit_limit.saturating_sub(snap.total),
        compression,
        total: snap.total,
        swap: input.linux.as_ref().map(|l| l.swap_total),
        zram: input.linux.as_ref().map(|l| l.zram),
        hardware: input.hardware.clone(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupInfo {
    #[serde(flatten)]
    pub entry: startup::StartupEntry,
    /// the program's description, or the entry's name
    pub display_name: String,
    /// running now, with this many processes and this much private memory
    pub running: bool,
    pub processes: u32,
    pub memory: u64,
}

fn startup_list() -> Vec<StartupInfo> {
    let procs = {
        let mut p = procs().lock();
        fresh_procs(&mut p);
        samples(&p)
    };
    let mut by_exe: HashMap<String, (u32, u64)> = HashMap::new();
    for p in &procs {
        if let Some(path) = platform::process_path(p.pid) {
            let entry = by_exe.entry(path.to_lowercase()).or_default();
            entry.0 += 1;
            entry.1 += platform::private_bytes(p.pid).unwrap_or(0);
        }
    }
    let mut out: Vec<StartupInfo> = startup::list()
        .into_iter()
        .map(|entry| {
            let (processes, memory) = entry.exe.as_ref().and_then(|e| by_exe.get(&e.to_lowercase())).copied().unwrap_or((0, 0));
            let display_name = entry
                .exe
                .as_deref()
                .filter(|e| e.contains('\\') || e.contains('/'))
                .and_then(platform::file_description)
                .unwrap_or_else(|| entry.name.trim_end_matches(".lnk").to_string());
            StartupInfo { display_name, running: processes > 0, processes, memory, entry }
        })
        .collect();
    out.sort_by(|a, b| b.memory.cmp(&a.memory).then_with(|| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase())));
    out
}

#[tauri::command]
pub async fn memory_diagnosis() -> Result<Diagnosis, String> {
    blocking(diagnosis).await?
}

#[tauri::command]
pub async fn memory_startup_list() -> Result<Vec<StartupInfo>, String> {
    blocking(startup_list).await
}

/// Switches a startup entry; the machine's need administrator rights (the helper does it). "needs_admin" without.
#[tauri::command]
pub async fn memory_startup_set(id: String, enabled: bool) -> Result<(), String> {
    blocking(move || match startup::set(&id, enabled) {
        Err(e) if e == "needs_admin" => match admin_available() {
            (true, Some(agent)) => agent.startup_set(&id, enabled),
            _ => Err(e),
        },
        other => other,
    })
    .await?
}

/// Turns Windows' memory compression on (administrator; takes effect after a restart).
#[tauri::command]
pub async fn memory_enable_compression() -> Result<(), String> {
    blocking(|| match admin_available() {
        (true, None) => agent::enable_compression(),
        (true, Some(agent)) => agent.enable_compression(),
        _ => Err("needs_admin".into()),
    })
    .await?
}

/// Forgets what was learned about one app (or about all of them with no name): cleanings trim it again.
#[tauri::command]
pub async fn memory_forget_learned(name: Option<String>) -> Result<(), String> {
    let mut s = state().lock();
    match name {
        Some(n) => {
            s.learned.remove(&logic::base_name(&n));
        }
        None => s.learned.clear(),
    }
    save(&s);
    Ok(())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("Error interno: {e}"))
}

#[tauri::command]
pub async fn memory_status() -> Result<MemoryStatus, String> {
    blocking(status).await
}

#[tauri::command]
pub async fn memory_clean(level: String) -> Result<CleanRecord, String> {
    let level = Level::parse(&level).ok_or_else(|| format!("nivel desconocido: {level}"))?;
    blocking(move || clean(level, "manual")).await?
}

#[tauri::command]
pub async fn memory_configure(app: AppHandle, config: Config) -> Result<(), String> {
    let shortcut = config.shortcut.clone();
    {
        let mut s = state().lock();
        if s.config.auto != config.auto {
            s.backoff = 0;
            s.idle = None;
        }
        s.config = config;
    }
    // turning the memory priority off gives everything back at once (the monitor does it on its next tick too)
    if !state().lock().config.lower_priority {
        std::thread::spawn(restore_priorities);
    }
    wake_monitor();
    apply_shortcut(&app, &shortcut)
}

/// Starts the elevated helper (one UAC prompt). Maquina already elevated needs none.
#[tauri::command]
pub async fn memory_agent_start() -> Result<AdminStatus, String> {
    if platform::is_elevated() {
        return Ok(admin_status());
    }
    let dir = DIR.get().cloned().ok_or("Maquina no terminó de arrancar")?;
    let client = blocking(move || agent::launch_elevated(&dir)).await??;
    state().lock().agent = Some(client);
    Ok(admin_status())
}

#[tauri::command]
pub async fn memory_agent_stop() -> Result<AdminStatus, String> {
    let agent = state().lock().agent.take();
    if let Some(agent) = agent {
        blocking(move || agent.quit()).await?;
    }
    Ok(admin_status())
}

/// Trims one process and writes its pages out (the leak list's «Recortar»). Returns the bytes it gave back.
#[tauri::command]
pub async fn memory_trim_process(pid: u32) -> Result<u64, String> {
    if pid <= 4 || pid == std::process::id() {
        return Err("denied".into());
    }
    let (execution, _) = blocking(move || run_steps(&[Step::TrimProcesses, Step::FlushModified], &[pid])).await?;
    let trim = execution.results.into_iter().next().ok_or("denied")?;
    if trim.ok {
        Ok(trim.bytes.unwrap_or(0))
    } else {
        Err(trim.detail.unwrap_or_else(|| "denied".into()))
    }
}

/// Hides a process from the leak list (by name), until the list is reset.
#[tauri::command]
pub async fn memory_ignore_leak(name: String) -> Result<(), String> {
    let mut s = state().lock();
    s.ignored.insert(logic::base_name(&name));
    save(&s);
    Ok(())
}

#[tauri::command]
pub async fn memory_reset_ignored() -> Result<(), String> {
    let mut s = state().lock();
    s.ignored.clear();
    save(&s);
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseReport {
    /// cleaners closed, by name
    pub closed: Vec<String>,
    /// cleaners still running because they run as administrator and Maquina has no rights
    pub needs_admin: Vec<String>,
}

/// Closes the other RAM cleaners (ISLC, Mem Reduct…). They often run as administrator: then the elevated helper
/// closes them, or the report says rights are needed.
#[tauri::command]
pub async fn memory_close_others() -> Result<CloseReport, String> {
    blocking(|| {
        let (mut closed, denied) = agent::close_cleaners();
        let mut needs_admin = Vec::new();
        if !denied.is_empty() {
            let (admin, client) = admin_available();
            match client {
                Some(client) if admin => match client.close_cleaners() {
                    Ok(more) => closed.extend(more),
                    Err(_) => needs_admin = denied,
                },
                _ => needs_admin = denied,
            }
        }
        closed.sort();
        closed.dedup();
        needs_admin.retain(|n| !closed.contains(n));
        // the warning goes away with them
        refresh_procs(&mut procs().lock());
        CloseReport { closed, needs_admin }
    })
    .await
}

#[tauri::command]
pub async fn memory_clear_history() -> Result<(), String> {
    let mut s = state().lock();
    s.history.clear();
    save(&s);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_arrive_partial_and_are_kept_in_range() {
        let config: Config = serde_json::from_str(r#"{"auto":true,"threshold":120,"cooldownMin":0,"autoLevel":"deep"}"#).unwrap();
        assert!(config.leak_watch, "missing fields take the defaults");
        let auto = config.auto_config();
        assert_eq!(auto.threshold_pct, 98.0);
        assert_eq!(auto.cooldown_secs, 60);
        assert_eq!(auto.max_level, Level::Normal, "«a fondo» is never automatic");
    }

    #[test]
    fn records_travel_in_camel_case() {
        let record = CleanRecord {
            id: 1,
            at: 0,
            level: "light".into(),
            source: "manual".into(),
            admin: false,
            before: Snapshot { total: 10, available: 4, commit_limit: 20, commit_used: 5, ..Default::default() },
            after: Snapshot::default(),
            freed: 0,
            to_free: 0,
            steps: vec![StepResult::skipped("purge_standby", "needs_admin")],
            duration_ms: 3,
            followup: None,
            verdict: "pending".into(),
        };
        let json = serde_json::to_value(&record).unwrap();
        assert_eq!(json["durationMs"], 3);
        assert_eq!(json["before"]["commitLimit"], 20);
        assert_eq!(json["steps"][0]["skipped"], true);
        let back: CleanRecord = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(back.before.used(), 6);
        // records saved before «toFree» existed still load
        let mut old = json;
        old.as_object_mut().unwrap().remove("toFree");
        assert_eq!(serde_json::from_value::<CleanRecord>(old).unwrap().to_free, 0);
    }

    #[cfg(windows)]
    /// Tests that change memory priorities run one at a time: `shutdown()` in one restores what another just lowered.
    fn priority_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn test_dir() {
        let _ = DIR.set(std::env::temp_dir().join(format!("maquina-memory-test-{}", std::process::id())));
    }

    #[cfg(windows)]
    #[test]
    fn status_reads_this_machine() {
        test_dir();
        let first = status();
        let snap = first.snapshot.expect("memory split");
        assert!(snap.total > 1 << 30 && snap.available <= snap.total);
        assert!(snap.standby.is_some() && snap.modified.is_some() && snap.free.is_some(), "performance counters: {snap:?}");
        assert!(snap.commit_limit >= snap.total);
        assert!(first.supported);
        std::thread::sleep(Duration::from_millis(2100));
        assert!(status().faults_per_sec.is_some(), "a rate after two readings");
    }

    /// Trims one process that this test starts, as the leak list's «Recortar» does: its pages leave RAM in use.
    #[cfg(windows)]
    #[test]
    fn trimming_one_process_gives_its_memory_back() {
        test_dir();
        let mut child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", "$b = New-Object byte[] (300MB); for ($i = 0; $i -lt $b.Length; $i += 4096) { $b[$i] = 1 }; Start-Sleep 20"])
            .spawn()
            .unwrap();
        let pid = child.id();
        let deadline = Instant::now() + Duration::from_secs(15);
        while platform::working_set(pid).unwrap_or(0) < 250 << 20 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(200));
        }
        // wait until it stops filling the array: trimming mid-loop only sees the loop touch the pages again
        let mut last = 0;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(400));
            let now = platform::working_set(pid).unwrap_or(0);
            if now.abs_diff(last) < 4 << 20 {
                break;
            }
            last = now;
        }
        let before = platform::working_set(pid).unwrap();
        let (execution, admin) = run_steps(&[Step::TrimProcesses, Step::FlushModified], &[pid]);
        let after = platform::working_set(pid).unwrap();
        let _ = child.kill();
        assert!(!admin);
        assert!(execution.results.iter().all(|r| r.ok), "{:?}", execution.results);
        assert!(after < before / 4, "working set {before} -> {after}");
        assert!(execution.results[0].bytes.unwrap() > 200 << 20);
    }

    /// The memory priority of a process this test starts goes down and back up, and its name is read without a list.
    #[cfg(windows)]
    #[test]
    fn memory_priority_goes_down_and_back() {
        let _serial = priority_lock();
        let mut child = std::process::Command::new("powershell").args(["-NoProfile", "-Command", "Start-Sleep 15"]).spawn().unwrap();
        let pid = child.id();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(platform::process_name(pid).map(|n| n.to_lowercase()).as_deref(), Some("powershell.exe"));
        // a child inherits its parent's memory priority (that is why launchers are never lowered): start it at normal
        assert!(platform::memory_priority(pid).is_some(), "readable");
        assert!(platform::set_memory_priority(pid, NORMAL_MEMORY_PRIORITY));
        let original = platform::memory_priority(pid).unwrap();
        assert_eq!(original, NORMAL_MEMORY_PRIORITY);
        assert!(platform::set_memory_priority(pid, LOW_MEMORY_PRIORITY));
        assert_eq!(platform::memory_priority(pid), Some(LOW_MEMORY_PRIORITY));
        // the bookkeeping gives it back when Maquina closes
        state().lock().lowered.insert(pid, (original, "powershell".into()));
        shutdown();
        assert_eq!(platform::memory_priority(pid), Some(original));
        assert!(state().lock().lowered.is_empty());
        let _ = child.kill();
        // the screen has at least one real window in an interactive session; the call never fails either way
        let _ = platform::visible_window_pids();
    }

    /// Address files of helpers whose Maquina is gone are deleted; this Maquina's own and unrelated files stay.
    #[cfg(windows)]
    #[test]
    fn stale_helper_files_are_removed() {
        let dir = std::env::temp_dir().join(format!("maquina-memory-stale-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let own = dir.join(format!("agent-{}.json", std::process::id()));
        let dead = dir.join("agent-4000000000.json");
        let dead_part = dir.join("agent-4000000001.json.part");
        // a live process that is not this executable: its pid was reused, the file is stale too
        let reused = dir.join("agent-4.json");
        let other = dir.join("state.json");
        for f in [&own, &dead, &dead_part, &reused, &other] {
            std::fs::write(f, "{}").unwrap();
        }
        agent::remove_stale(&dir);
        assert!(own.exists() && other.exists());
        assert!(!dead.exists() && !dead_part.exists() && !reused.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Reads this machine's startup programs and memory diagnosis (read only; nothing is switched).
    #[cfg(windows)]
    #[test]
    fn startup_and_diagnosis_read_this_machine() {
        test_dir();
        let list = startup_list();
        for e in &list {
            println!("{:>6} MB {:<5} {:<14} {:<40} {:?}", e.memory >> 20, e.entry.enabled, e.entry.location, e.display_name, e.entry.exe);
        }
        assert!(!list.is_empty(), "this machine starts programs with Windows");
        assert!(list.iter().all(|e| startup::split_id(&e.entry.id).is_some()));
        let d = diagnosis().unwrap();
        for a in &d.apps {
            println!("app {:<28} x{:<3} {:>6} MB own={}", a.name, a.count, a.private >> 20, a.own);
        }
        println!("checks {:?} compression {:?} pagefile {} MB startup {}/{}", d.checks.iter().map(|c| (&c.id, &c.severity)).collect::<Vec<_>>(), d.compression, d.pagefile >> 20, d.startup_enabled, d.startup_total);
        assert!(!d.apps.is_empty() && !d.checks.is_empty());
        // this machine has compression turned off (no «Memory Compression» process), and the check says so
        assert!(d.compression.is_some());
        assert_eq!(d.checks.iter().any(|c| c.id == "compression_off"), d.compression == Some(false));
        assert!(d.apps.iter().all(|a| !a.name.contains('\0') &&a.name.chars().all(|c| !c.is_control())), "clean names");
        assert!(platform::file_description(r"C:\Windows\explorer.exe").is_some());
    }

    /// A real «Suave» cleaning of this machine, then its 90-second measurement. Run on purpose:
    /// `cargo test --lib memory_cleaner -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn a_real_light_cleaning_is_recorded_and_judged() {
        test_dir();
        let record = clean(Level::Light, "manual").expect("cleaning runs");
        println!("{}", serde_json::to_string_pretty(&record).unwrap());
        assert_eq!(record.level, "light");
        assert!(!record.admin);
        let step = |name: &str| record.steps.iter().find(|s| s.step == name).unwrap().clone();
        assert!(step("trim_processes").ok && step("trim_processes").count.unwrap_or(0) > 0, "some idle process was trimmed");
        assert!(step("flush_modified").ok);
        assert_eq!(step("combine_pages").detail.as_deref(), Some("needs_admin"));
        // a second cleaning while one runs is refused, not queued
        CLEANING.store(true, Ordering::SeqCst);
        assert_eq!(clean(Level::Light, "manual").err().as_deref(), Some("busy"));
        CLEANING.store(false, Ordering::SeqCst);
        assert_eq!(state().lock().history[0].id, record.id);
        std::thread::sleep(Duration::from_secs(FOLLOWUP_KEEP_SECS + 5));
        let judged = state().lock().history[0].clone();
        println!("verdict {} followup {:?}", judged.verdict, judged.followup);
        assert_ne!(judged.verdict, "pending");
        assert!(judged.followup.is_some());
        // what each trimmed app took back was weighed; apps that took back nearly everything now carry strikes
        let learned = state().lock().learned.clone();
        println!("learned {learned:?}");
        assert!(learned.values().all(|k| (1..=5).contains(k)));
        let saved = std::fs::read_to_string(DIR.get().unwrap().join("state.json")).unwrap();
        assert!(saved.contains("\"learned\""), "what was learned is saved");
        assert!(saved.contains(&format!("\"id\":{}", record.id)));
    }

    /// A startup entry of its own (an HKCU «Run» value pointing nowhere) is listed, switched off and on the way Task
    /// Manager does it, and removed again. The user's real entries are never touched.
    #[cfg(windows)]
    #[test]
    fn a_test_startup_entry_is_switched_and_removed() {
        const RUN: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        const APPROVED: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
        let name = format!("MaquinaTestEntry{}", std::process::id());
        let reg = |args: &[&str]| std::process::Command::new("reg").args(args).output().unwrap().status.success();
        assert!(reg(&["add", RUN, "/v", &name, "/d", r#""C:\maquina-test\nowhere.exe" --quiet"#, "/f"]));
        let cleanup = || {
            reg(&["delete", RUN, "/v", &name, "/f"]);
            reg(&["delete", APPROVED, "/v", &name, "/f"]);
        };
        let result = std::panic::catch_unwind(|| {
            let id = format!("user_run|{name}");
            let find = || startup::list().into_iter().find(|e| e.id == id);
            let entry = find().expect("listed");
            assert!(entry.enabled && !entry.machine);
            assert_eq!(entry.exe.as_deref(), Some(r"C:\maquina-test\nowhere.exe"));
            startup::set(&id, false).unwrap();
            assert!(!find().unwrap().enabled, "switched off");
            startup::set(&id, true).unwrap();
            assert!(find().unwrap().enabled, "switched on again");
            assert_eq!(startup::set("user_run|NoSuchEntryAtAll", false).err().as_deref(), Some("not_found"));
        });
        cleanup();
        assert!(startup::list().iter().all(|e| !e.id.ends_with(&name)), "removed");
        result.unwrap();
    }

    /// The bug of the first version, reproduced live: a program started by a process at low memory priority inherits
    /// it. Maquina must notice it came from there.
    #[cfg(windows)]
    #[test]
    fn a_child_inherits_the_low_priority_and_is_found() {
        let _serial = priority_lock();
        // cmd waits ~2 s (ping), then starts powershell: by then cmd is already low
        // start from normal: this test may itself run under a shell that was left low
        assert!(platform::set_memory_priority(std::process::id(), NORMAL_MEMORY_PRIORITY));
        // the parent waits 2 s, then starts the child: by then the parent is already low
        let mut cmd = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", "Start-Sleep 2; & powershell -NoProfile -Command 'Start-Sleep 6'"])
            .spawn()
            .unwrap();
        let parent = cmd.id();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(platform::memory_priority(parent), Some(NORMAL_MEMORY_PRIORITY), "the parent started normal");
        assert!(platform::set_memory_priority(parent, LOW_MEMORY_PRIORITY));
        let mut child = None;
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(200));
            let mut p = procs().lock();
            refresh_procs(&mut p);
            child = samples(&p).into_iter().find(|s| s.parent == Some(parent) && logic::base_name(&s.name) == "powershell").map(|s| s.pid);
            if child.is_some() {
                break;
            }
        }
        let child = child.expect("the child powershell");
        assert_eq!(platform::memory_priority(child), Some(LOW_MEMORY_PRIORITY), "it inherited the low priority");
        let procs = {
            let mut p = procs().lock();
            refresh_procs(&mut p);
            samples(&p)
        };
        let lowered = HashSet::from([parent]);
        let inherited = untracked_low(&procs, &lowered);
        assert!(inherited.contains(&child));
        assert_eq!(inherited_from(&procs, &lowered, &HashSet::from([child])), vec![child], "traced back to cmd");
        // and the repair puts it back
        assert!(platform::set_memory_priority(child, NORMAL_MEMORY_PRIORITY));
        assert_eq!(platform::memory_priority(child), Some(NORMAL_MEMORY_PRIORITY));
        let _ = platform::terminate(child);
        let _ = cmd.kill();
    }

    /// The memory modules of this machine, from the firmware (read only).
    #[cfg(windows)]
    #[test]
    fn this_machines_memory_modules_are_read() {
        let info = platform::ram_info().expect("Windows publishes the modules");
        println!("{info:?}");
        assert!(!info.modules.is_empty());
        assert!(info.modules.iter().all(|m| m.capacity >= 512 * 1024 * 1024));
        let total: u64 = info.modules.iter().map(|m| m.capacity).sum();
        let ram = read().unwrap().total;
        assert!(total >= ram && total < ram * 2, "modules {total} add up to about the RAM {ram}");
        // this machine: two DDR5 modules on channels A and B, rated 5600, running 4800
        assert_eq!(info.channels(), Some(2));
        assert!(info.modules.iter().all(|m| m.kind == "DDR5"));
        assert_eq!(logic::hardware_checks(&info), vec![("ram_slow", logic::Severity::Info)]);
        assert!(info.max_capacity >= total);
    }

    /// A borderless window over the whole screen in front counts as «a game»; when it goes, it does not. Shows a black
    /// window for about two seconds, so it runs on purpose:
    /// `cargo test --lib memory_cleaner::tests::a_full_screen_window -- --ignored`
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn a_full_screen_window_is_seen_as_a_game() {
        use windows::core::w;
        use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::WindowsAndMessaging::*;
        unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
            unsafe { DefWindowProcW(h, m, w, l) }
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let ui = std::thread::spawn(move || unsafe {
            let instance = GetModuleHandleW(None).unwrap();
            let class = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: instance.into(), lpszClassName: w!("MaquinaGameTest"), ..Default::default() };
            RegisterClassW(&class);
            let (cx, cy) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
            let hwnd = CreateWindowExW(WS_EX_TOPMOST, w!("MaquinaGameTest"), w!("game"), WS_POPUP | WS_VISIBLE, 0, 0, cx, cy, None, None, Some(instance.into()), None).unwrap();
            let _ = SetForegroundWindow(hwnd);
            let start = Instant::now();
            let mut msg = MSG::default();
            while start.elapsed() < Duration::from_millis(2500) {
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                if start.elapsed() > Duration::from_millis(1200) {
                    let _ = tx.send(GetForegroundWindow() == hwnd);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = DestroyWindow(hwnd);
        });
        let in_front = rx.recv_timeout(Duration::from_secs(5)).unwrap_or(false);
        // the test process is not Maquina: pass a pid that is not it
        let busy = platform::fullscreen_busy(0);
        ui.join().unwrap();
        if !in_front {
            println!("Windows did not let the test window come to the front (focus lock); nothing to judge");
            return;
        }
        assert!(busy, "a full-screen window in front is busy");
        let mut watch = logic::GameWatch::default();
        assert_eq!(watch.update(0.0, busy), None);
        assert_eq!(watch.update(10.0, busy), Some(logic::GameEvent::Started));
        std::thread::sleep(Duration::from_millis(500));
        assert!(!platform::fullscreen_busy(0) || platform::foreground_pid() != Some(std::process::id()), "gone with the window");
    }
}
