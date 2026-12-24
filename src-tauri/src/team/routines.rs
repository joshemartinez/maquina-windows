//! Routines: saved instructions that run on a schedule, for an agent or for a channel.
//!
//! An agent routine runs as a message to the agent, in its own chat or in a thread of its own (`run_in`). Each run
//! starts a new CLI session that reads the thread's recent conversation as a handoff, so runs do not grow one endless
//! session. A run can end quiet (`routine_no_update`: nothing worth telling, the answer stays folded and unread counts
//! skip it) or failed (`routine_report_failure`). A channel routine posts its instruction in the channel, where the
//! usual routing decides who answers.
//!
//! Layout under `<app data>/team/`: `routines.json` (`{ version, routines }`) and `routine-runs.json` (the newest
//! runs of each routine).

use super::store::{self, now_ms, write_atomic, Message, MsgKind, Paths, Thread};
use super::{lane, parse_caller, Team};
use chrono::{DateTime, Datelike, Duration as ChronoDuration, Local, NaiveDate, NaiveTime, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

const SCHEMA_VERSION: u32 = 1;
/// Runs kept in the history of each routine
const KEEP_RUNS: usize = 30;
const MAX_ROUTINES: usize = 200;
const MAX_INSTRUCTION: usize = 20_000;
/// The shortest interval a routine may repeat at
const MIN_INTERVAL_MINUTES: u32 = 5;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Schedule {
    /// Once, at this moment (ms)
    Once { at: u64 },
    /// Every this many minutes
    Interval { minutes: u32 },
    /// Every day at `time` ("HH:MM", local time), only on `days` (0 = Monday … 6 = Sunday) when not empty
    Daily { time: String, #[serde(default)] days: Vec<u8> },
    /// A five-field cron line, local time: minute hour day-of-month month day-of-week
    Cron { expr: String },
    /// Never by the clock: only by hand or by its webhook
    Manual,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Routine {
    pub id: String,
    /// "agent" or "channel"
    pub owner_kind: String,
    /// The agent or channel id
    pub owner: String,
    pub name: String,
    pub instruction: String,
    pub schedule: Schedule,
    /// For an agent: "chat" (its own chat) or "thread" (a thread of the routine)
    pub run_in: String,
    pub paused: bool,
    pub created_at: u64,
    pub updated_at: u64,
    /// When it runs next; None once it is done (a past "once") or paused
    pub next_run: Option<u64>,
    /// Agents that get the answer of each run that succeeds, to go on with their part (a routine flow)
    pub then: Vec<String>,
    /// The secret of its webhook: a POST to /hooks/<token> on Maquina's local server runs it
    pub webhook: Option<String>,
}

impl Default for Routine {
    fn default() -> Self {
        Self {
            id: String::new(),
            owner_kind: "agent".into(),
            owner: String::new(),
            name: String::new(),
            instruction: String::new(),
            schedule: Schedule::Daily { time: "09:00".into(), days: vec![] },
            run_in: "chat".into(),
            paused: false,
            created_at: 0,
            updated_at: 0,
            next_run: None,
            then: vec![],
            webhook: None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RoutineRun {
    pub id: String,
    pub routine_id: String,
    /// "schedule" or "test" (run by hand)
    pub source: String,
    /// queued, running, succeeded, quiet, failed, skipped, interrupted or sent (a channel routine)
    pub status: String,
    pub error: Option<String>,
    /// The start of the answer
    pub summary: String,
    /// The agent thread the run went to ("" = its own chat)
    pub thread: String,
    pub started_at: u64,
    pub finished_at: Option<u64>,
}

impl Default for RoutineRun {
    fn default() -> Self {
        Self {
            id: String::new(),
            routine_id: String::new(),
            source: "schedule".into(),
            status: "queued".into(),
            error: None,
            summary: String::new(),
            thread: String::new(),
            started_at: 0,
            finished_at: None,
        }
    }
}

impl RoutineRun {
    fn open(&self) -> bool {
        self.status == "queued" || self.status == "running"
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RoutineView {
    #[serde(flatten)]
    pub routine: Routine,
    /// The address of its webhook on this computer
    pub webhook_url: Option<String>,
    /// Newest first
    pub runs: Vec<RoutineRun>,
}

#[derive(Serialize, Deserialize)]
struct RoutinesFile {
    version: u32,
    routines: Vec<Routine>,
}

/// In-memory state of the routines, kept inside the team's data.
#[derive(Default)]
pub(super) struct RoutineData {
    pub list: Vec<Routine>,
    /// routine id -> its runs, newest last
    pub runs: HashMap<String, Vec<RoutineRun>>,
    /// runs whose agent called `routine_no_update`
    pub quiet: HashSet<String>,
    /// runs whose agent called `routine_report_failure`, with the reason
    pub failed: HashMap<String, String>,
}

/* ---------- schedules ---------- */

fn local(ms: u64) -> DateTime<Local> {
    Local.timestamp_millis_opt(ms as i64).single().unwrap_or_else(Local::now)
}

fn at_local(date: NaiveDate, time: NaiveTime) -> Option<u64> {
    // a time that a DST change skips has no moment; one it repeats takes the first
    Local.from_local_datetime(&date.and_time(time)).earliest().map(|d| d.timestamp_millis().max(0) as u64)
}

fn parse_hhmm(s: &str) -> Option<NaiveTime> {
    let (h, m) = s.trim().split_once(':')?;
    NaiveTime::from_hms_opt(h.trim().parse().ok()?, m.trim().parse().ok()?, 0)
}

/// One field of a cron line as the set of values it allows.
fn cron_field(field: &str, min: u32, max: u32) -> Option<Vec<bool>> {
    let mut on = vec![false; (max + 1) as usize];
    for part in field.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => (r, s.parse::<u32>().ok().filter(|s| *s > 0)?),
            None => (part, 1),
        };
        let (lo, hi) = if range == "*" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            (a.parse().ok()?, b.parse().ok()?)
        } else {
            let v: u32 = range.parse().ok()?;
            (v, if part.contains('/') { max } else { v })
        };
        if lo < min || hi > max || lo > hi {
            return None;
        }
        let mut v = lo;
        while v <= hi {
            on[v as usize] = true;
            v += step;
        }
    }
    Some(on)
}

pub struct Cron {
    minute: Vec<bool>,
    hour: Vec<bool>,
    dom: Vec<bool>,
    month: Vec<bool>,
    dow: Vec<bool>,
    dom_any: bool,
    dow_any: bool,
}

impl Cron {
    pub fn parse(expr: &str) -> Option<Cron> {
        let f: Vec<&str> = expr.split_whitespace().collect();
        if f.len() != 5 {
            return None;
        }
        let mut dow = cron_field(f[4], 0, 7)?;
        // 7 is Sunday too
        if dow[7] {
            dow[0] = true;
        }
        Some(Cron {
            minute: cron_field(f[0], 0, 59)?,
            hour: cron_field(f[1], 0, 23)?,
            dom: cron_field(f[2], 1, 31)?,
            month: cron_field(f[3], 1, 12)?,
            dow,
            dom_any: f[2] == "*",
            dow_any: f[4] == "*",
        })
    }

    fn day_ok(&self, d: NaiveDate) -> bool {
        let dom = self.dom[d.day() as usize];
        let dow = self.dow[d.weekday().num_days_from_sunday() as usize];
        // standard cron: when both are restricted, either one matching is enough
        match (self.dom_any, self.dow_any) {
            (true, true) => true,
            (true, false) => dow,
            (false, true) => dom,
            (false, false) => dom || dow,
        }
    }

    /// The first matching minute after `after` (local time), within about a year.
    pub fn next_after(&self, after: u64) -> Option<u64> {
        let start = local(after) + ChronoDuration::minutes(1);
        let mut date = start.date_naive();
        let mut first_day = true;
        for _ in 0..400 {
            if self.month[date.month() as usize] && self.day_ok(date) {
                let from_hour = if first_day { start.hour() } else { 0 };
                for h in from_hour..24 {
                    if !self.hour[h as usize] {
                        continue;
                    }
                    let from_min = if first_day && h == start.hour() { start.minute() } else { 0 };
                    for m in from_min..60 {
                        if self.minute[m as usize] {
                            if let Some(t) = at_local(date, NaiveTime::from_hms_opt(h, m, 0)?) {
                                if t > after {
                                    return Some(t);
                                }
                            }
                        }
                    }
                }
            }
            date = date.succ_opt()?;
            first_day = false;
        }
        None
    }
}

/// When a schedule fires next, after `after` (ms).
pub fn next_run(s: &Schedule, after: u64) -> Option<u64> {
    match s {
        Schedule::Once { at } => (*at > after).then_some(*at),
        Schedule::Interval { minutes } => Some(after + (*minutes).max(1) as u64 * 60_000),
        Schedule::Daily { time, days } => {
            let t = parse_hhmm(time)?;
            let mut date = local(after).date_naive();
            for _ in 0..9 {
                let wd = date.weekday().num_days_from_monday() as u8;
                if days.is_empty() || days.contains(&wd) {
                    if let Some(at) = at_local(date, t) {
                        if at > after {
                            return Some(at);
                        }
                    }
                }
                date = date.succ_opt()?;
            }
            None
        }
        Schedule::Cron { expr } => Cron::parse(expr)?.next_after(after),
        Schedule::Manual => None,
    }
}

pub(super) fn validate_schedule(s: &Schedule) -> Result<(), String> {
    match s {
        Schedule::Once { .. } => Ok(()),
        Schedule::Interval { minutes } if *minutes < MIN_INTERVAL_MINUTES => Err(format!("El intervalo mínimo es de {MIN_INTERVAL_MINUTES} minutos")),
        Schedule::Interval { minutes } if *minutes > 60 * 24 * 31 => Err("El intervalo máximo es de 31 días".into()),
        Schedule::Interval { .. } => Ok(()),
        Schedule::Daily { time, days } => {
            parse_hhmm(time).ok_or("La hora debe ser HH:MM")?;
            if days.iter().any(|d| *d > 6) {
                return Err("Día de la semana no válido".into());
            }
            Ok(())
        }
        Schedule::Cron { expr } => Cron::parse(expr).map(|_| ()).ok_or_else(|| "Línea cron no válida: usa 5 campos (minuto hora día mes día-de-la-semana)".into()),
        Schedule::Manual => Ok(()),
    }
}

/* ---------- files ---------- */

fn routines_file(paths: &Paths) -> PathBuf {
    paths.root.join("routines.json")
}

fn runs_file(paths: &Paths) -> PathBuf {
    paths.root.join("routine-runs.json")
}

/// Reads the routines. Runs that were open when the app closed ended with it.
pub(super) fn load(paths: &Paths) -> RoutineData {
    let path = routines_file(paths);
    let list: Vec<Routine> = match std::fs::read_to_string(&path) {
        Err(_) => vec![],
        Ok(raw) => match serde_json::from_str::<RoutinesFile>(&raw) {
            Ok(f) if f.version <= SCHEMA_VERSION => f.routines,
            _ => {
                let _ = std::fs::rename(&path, path.with_extension(format!("json.unreadable-{}", now_ms())));
                vec![]
            }
        },
    };
    let mut runs: HashMap<String, Vec<RoutineRun>> =
        std::fs::read_to_string(runs_file(paths)).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default();
    for r in runs.values_mut().flat_map(|l| l.iter_mut()).filter(|r| r.open()) {
        r.status = "interrupted".into();
        r.error = Some("La app se cerró durante la ejecución".into());
        r.finished_at = Some(now_ms());
    }
    RoutineData { list, runs, ..RoutineData::default() }
}

fn save_list(paths: &Paths, list: &[Routine]) -> Result<(), String> {
    let body = serde_json::to_string_pretty(&RoutinesFile { version: SCHEMA_VERSION, routines: list.to_vec() }).map_err(|e| e.to_string())?;
    write_atomic(&routines_file(paths), body.as_bytes())
}

fn save_runs(paths: &Paths, runs: &HashMap<String, Vec<RoutineRun>>) {
    if let Ok(body) = serde_json::to_string(runs) {
        let _ = write_atomic(&runs_file(paths), body.as_bytes());
    }
}

fn clip(text: &str, max: usize) -> String {
    let t = text.trim();
    if t.chars().count() <= max {
        t.to_string()
    } else {
        t.chars().take(max).collect::<String>() + "…"
    }
}

/// The sender id a routine's messages carry
pub fn sender(routine: &str) -> String {
    format!("routine:{routine}")
}

/* ---------- the team's routines ---------- */

impl Team {
    fn routines_changed(&self) {
        (self.emit)("team-routines-changed", Value::Null);
    }

    pub fn routines(&self, owner: Option<&str>) -> Vec<RoutineView> {
        let any_hook = self.data.lock().routines.list.iter().any(|r| r.webhook.is_some());
        // asking for the port starts the local server: only when a webhook needs it
        let port = if any_hook { (self.mcp_port)().ok() } else { None };
        let d = self.data.lock();
        d.routines
            .list
            .iter()
            .filter(|r| owner.map(|o| r.owner == o).unwrap_or(true))
            .map(|r| RoutineView {
                webhook_url: r.webhook.as_ref().zip(port).map(|(t, p)| format!("http://127.0.0.1:{p}/hooks/{t}")),
                routine: r.clone(),
                runs: d.routines.runs.get(&r.id).map(|l| l.iter().rev().take(10).cloned().collect()).unwrap_or_default(),
            })
            .collect()
    }

    pub fn routine_runs(&self, id: &str) -> Vec<RoutineRun> {
        self.data.lock().routines.runs.get(id).map(|l| l.iter().rev().cloned().collect()).unwrap_or_default()
    }

    /// The name of a routine, for the prompts and the UI
    pub(super) fn routine_name(&self, id: &str) -> Option<String> {
        self.data.lock().routines.list.iter().find(|r| r.id == id).map(|r| r.name.clone())
    }

    /// Creates (empty id) or saves a routine.
    pub fn routine_save(&self, draft: Routine) -> Result<RoutineView, String> {
        let name = draft.name.trim().to_string();
        if name.is_empty() || name.chars().count() > 80 {
            return Err("El nombre debe tener entre 1 y 80 caracteres".into());
        }
        let instruction = draft.instruction.trim().to_string();
        if instruction.is_empty() || instruction.chars().count() > MAX_INSTRUCTION {
            return Err(format!("La instrucción debe tener entre 1 y {MAX_INSTRUCTION} caracteres"));
        }
        validate_schedule(&draft.schedule)?;
        let run_in = if draft.run_in == "thread" { "thread" } else { "chat" };
        let now = now_ms();
        let then: Vec<String> = {
            let d = self.data.lock();
            let mut v: Vec<String> = vec![];
            for a in &draft.then {
                if !d.profiles.iter().any(|p| &p.id == a) {
                    return Err(format!("No existe el bot `{a}`"));
                }
                if !v.contains(a) && !(draft.owner_kind == "agent" && a == &draft.owner) {
                    v.push(a.clone());
                }
            }
            v
        };
        let id = {
            let mut d = self.data.lock();
            match draft.owner_kind.as_str() {
                "agent" if d.profiles.iter().any(|p| p.id == draft.owner) => {}
                "channel" if d.channels.iter().any(|c| c.id == draft.owner) => {}
                _ => return Err("El dueño de la rutina no existe".into()),
            }
            let existing = d.routines.list.iter().position(|r| !draft.id.is_empty() && r.id == draft.id);
            let id = match existing {
                Some(i) => {
                    let r = &mut d.routines.list[i];
                    let rescheduled = r.schedule != draft.schedule || r.paused != draft.paused;
                    r.name = name;
                    r.instruction = instruction;
                    r.run_in = run_in.into();
                    r.owner_kind = draft.owner_kind.clone();
                    r.owner = draft.owner.clone();
                    r.paused = draft.paused;
                    r.schedule = draft.schedule.clone();
                    r.then = then.clone();
                    // the client cannot choose a token: it keeps the current one or asks for a new one
                    r.webhook = match &draft.webhook {
                        None => None,
                        Some(t) if r.webhook.as_deref() == Some(t.as_str()) => Some(t.clone()),
                        Some(_) => Some(new_hook_token()),
                    };
                    r.updated_at = now;
                    // a new schedule counts from now; the same one keeps its due time
                    if rescheduled || r.next_run.is_none() {
                        r.next_run = if r.paused { None } else { next_run(&r.schedule, now) };
                    }
                    r.id.clone()
                }
                None => {
                    if d.routines.list.len() >= MAX_ROUTINES {
                        return Err(format!("Ya hay {MAX_ROUTINES} rutinas"));
                    }
                    let id = format!("rt-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
                    d.routines.list.push(Routine {
                        id: id.clone(),
                        owner_kind: draft.owner_kind.clone(),
                        owner: draft.owner.clone(),
                        name,
                        instruction,
                        next_run: if draft.paused { None } else { next_run(&draft.schedule, now) },
                        schedule: draft.schedule,
                        run_in: run_in.into(),
                        paused: draft.paused,
                        created_at: now,
                        updated_at: now,
                        then: then.clone(),
                        webhook: draft.webhook.as_ref().map(|_| new_hook_token()),
                    });
                    id
                }
            };
            save_list(&self.paths, &d.routines.list)?;
            id
        };
        self.routines_changed();
        self.routines(None).into_iter().find(|r| r.routine.id == id).ok_or_else(|| "La rutina ya no existe".into())
    }

    pub fn routine_set_paused(&self, id: &str, paused: bool) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            let r = d.routines.list.iter_mut().find(|r| r.id == id).ok_or("Esa rutina ya no existe")?;
            r.paused = paused;
            r.next_run = if paused { None } else { next_run(&r.schedule, now_ms()) };
            r.updated_at = now_ms();
            save_list(&self.paths, &d.routines.list)?;
        }
        self.routines_changed();
        Ok(())
    }

    /// Deletes a routine and its history; its thread is archived, not deleted.
    pub fn routine_delete(&self, id: &str) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            let before = d.routines.list.len();
            let owner = d.routines.list.iter().find(|r| r.id == id).map(|r| r.owner.clone());
            d.routines.list.retain(|r| r.id != id);
            if d.routines.list.len() == before {
                return Err("Esa rutina ya no existe".into());
            }
            d.routines.runs.remove(id);
            save_list(&self.paths, &d.routines.list)?;
            save_runs(&self.paths, &d.routines.runs);
            if let Some(owner) = owner {
                if let Some(list) = d.threads.get_mut(&owner) {
                    if let Some(t) = list.iter_mut().find(|t| t.routine_id.as_deref() == Some(id)) {
                        t.archived = true;
                        let list = list.clone();
                        let _ = self.paths.save_threads(&owner, &list);
                    }
                }
            }
        }
        self.routines_changed();
        self.changed();
        Ok(())
    }

    /// The routines of a deleted agent or channel go with it.
    pub(super) fn forget_routines_of(&self, owner: &str) {
        let mut d = self.data.lock();
        let gone: Vec<String> = d.routines.list.iter().filter(|r| r.owner == owner).map(|r| r.id.clone()).collect();
        if gone.is_empty() {
            return;
        }
        d.routines.list.retain(|r| r.owner != owner);
        for id in &gone {
            d.routines.runs.remove(id);
        }
        let _ = save_list(&self.paths, &d.routines.list);
        save_runs(&self.paths, &d.routines.runs);
    }

    /// Starts the routines that are due. Called by the scheduler every few seconds (and by the tests with a clock).
    pub fn routines_tick(self: &Arc<Self>, now: u64) {
        let due: Vec<String> = {
            let mut d = self.data.lock();
            if d.closing {
                return;
            }
            let mut due = vec![];
            for r in d.routines.list.iter_mut() {
                if r.paused {
                    continue;
                }
                match r.next_run {
                    Some(t) if t <= now => {
                        due.push(r.id.clone());
                        // a run missed while the app was closed runs once, then the schedule goes on from now
                        r.next_run = next_run(&r.schedule, now.max(t));
                        if matches!(r.schedule, Schedule::Once { .. }) {
                            r.paused = true;
                            r.next_run = None;
                        }
                    }
                    _ => {}
                }
            }
            if !due.is_empty() {
                let _ = save_list(&self.paths, &d.routines.list);
            }
            due
        };
        for id in due {
            let _ = self.routine_fire(&id, "schedule");
        }
        if !self.data.lock().routines.list.is_empty() {
            // the next due times moved
            self.routines_changed();
        }
    }

    fn record_run(&self, run: RoutineRun) {
        let mut d = self.data.lock();
        self.record_run_locked(&mut d, run);
    }

    fn record_run_locked(&self, d: &mut super::Data, run: RoutineRun) {
        let list = d.routines.runs.entry(run.routine_id.clone()).or_default();
        match list.iter_mut().find(|r| r.id == run.id) {
            Some(r) => *r = run,
            None => list.push(run),
        }
        let excess = list.len().saturating_sub(KEEP_RUNS);
        list.drain(..excess);
        save_runs(&self.paths, &d.routines.runs);
    }

    fn update_run(&self, run: &str, f: impl FnOnce(&mut RoutineRun)) -> Option<RoutineRun> {
        let out = {
            let mut d = self.data.lock();
            let r = d.routines.runs.values_mut().flat_map(|l| l.iter_mut()).find(|r| r.id == run)?;
            f(r);
            let r = r.clone();
            save_runs(&self.paths, &d.routines.runs);
            r
        };
        self.routines_changed();
        Some(out)
    }

    /// Runs a routine now: "schedule" (from the scheduler) or "test" (the user's "Ejecutar ahora").
    pub fn routine_fire(self: &Arc<Self>, id: &str, source: &str) -> Result<RoutineRun, String> {
        self.routine_fire_with(id, source, None)
    }

    /// A POST to a routine's webhook runs it with the request's body after its instruction.
    pub fn fire_webhook(self: &Arc<Self>, token: &str, body: &str) -> bool {
        let id = self.data.lock().routines.list.iter().find(|r| r.webhook.as_deref() == Some(token) && !r.paused).map(|r| r.id.clone());
        match id {
            Some(id) => self.routine_fire_with(&id, "webhook", Some(body)).is_ok(),
            None => false,
        }
    }

    fn routine_fire_with(self: &Arc<Self>, id: &str, source: &str, payload: Option<&str>) -> Result<RoutineRun, String> {
        let mut r = self.data.lock().routines.list.iter().find(|r| r.id == id).cloned().ok_or("Esa rutina ya no existe")?;
        if let Some(p) = payload.map(str::trim).filter(|p| !p.is_empty()) {
            r.instruction = format!("{}\n\n[Datos que llegaron por el webhook]\n{}", r.instruction, clip(p, 20_000));
        }
        let mut run = RoutineRun {
            id: format!("rr-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
            routine_id: r.id.clone(),
            source: source.into(),
            started_at: now_ms(),
            ..RoutineRun::default()
        };
        // a run that is still going holds the next one back, so slow routines do not pile up
        let busy = {
            let mut d = self.data.lock();
            let busy = d.routines.runs.get(id).map(|l| l.iter().any(|x| x.open())).unwrap_or(false);
            if !busy {
                // Reserve under the same lock as the check, before posting or delivering anything.
                self.record_run_locked(&mut d, run.clone());
            }
            busy
        };
        if busy {
            if source == "test" {
                return Err("La ejecución anterior de esta rutina sigue en marcha".into());
            }
            run.status = "skipped".into();
            run.error = Some("La ejecución anterior seguía en marcha".into());
            run.finished_at = Some(now_ms());
            self.record_run(run.clone());
            self.routines_changed();
            return Ok(run);
        }
        if r.owner_kind == "channel" {
            let posted = self.channel_post_as(&r.owner, &sender(&r.id), &r.instruction);
            run.finished_at = Some(now_ms());
            match posted {
                Ok(()) => {
                    run.status = "sent".into();
                    run.summary = "Publicada en el canal".into();
                }
                Err(e) => {
                    run.status = "failed".into();
                    run.error = Some(e);
                }
            }
            self.record_run(run.clone());
            self.routines_changed();
            return Ok(run);
        }
        let thread = if r.run_in == "thread" {
            match self.routine_thread(&r) {
                Ok(thread) => thread,
                Err(e) => {
                    self.update_run(&run.id, |x| {
                        x.status = "failed".into();
                        x.error = Some(e.clone());
                        x.finished_at = Some(now_ms());
                    });
                    return Err(e);
                }
            }
        } else { String::new() };
        run.thread = thread.clone();
        self.record_run(run.clone());
        let mut msg = Message::new(&r.owner, &sender(&r.id), &r.owner, MsgKind::In, r.instruction.clone()).in_thread(&thread);
        msg.routine_run = Some(run.id.clone());
        if let Err(e) = self.deliver(msg) {
            self.update_run(&run.id, |x| {
                x.status = "failed".into();
                x.error = Some(e.clone());
                x.finished_at = Some(now_ms());
            });
            return Err(e);
        }
        self.routines_changed();
        Ok(run)
    }

    /// The thread a routine runs in, made on its first run; a run brings an archived one back.
    fn routine_thread(&self, r: &Routine) -> Result<String, String> {
        let mut d = self.data.lock();
        let list = d.threads.entry(r.owner.clone()).or_default();
        let id = match list.iter_mut().find(|t| t.routine_id.as_deref() == Some(r.id.as_str())) {
            Some(t) => {
                t.archived = false;
                if t.title_source != "user" {
                    t.title = r.name.clone();
                }
                t.id.clone()
            }
            None => {
                let now = now_ms();
                let t = Thread {
                    id: store::new_thread_id(),
                    title: r.name.clone(),
                    title_source: "agent".into(),
                    created_at: now,
                    updated_at: now,
                    read_at: now,
                    started_by: sender(&r.id),
                    routine_id: Some(r.id.clone()),
                    ..Thread::default()
                };
                list.push(t.clone());
                t.id
            }
        };
        let list = list.clone();
        self.paths.save_threads(&r.owner, &list)?;
        Ok(id)
    }

    pub(super) fn routine_run_started(&self, run: &str) {
        self.update_run(run, |r| r.status = "running".into());
    }

    /// The turn of a routine run ended. Returns true when the answer is quiet (nothing worth showing).
    pub(super) fn routine_run_done(&self, run: &str, result: &Result<super::runner::TurnOutput, String>, stopped: bool) -> bool {
        let (quiet_call, failure) = {
            let mut d = self.data.lock();
            (d.routines.quiet.remove(run), d.routines.failed.remove(run))
        };
        let mut quiet = false;
        self.update_run(run, |r| {
            r.finished_at = Some(now_ms());
            match result {
                Err(e) => {
                    r.status = if stopped { "interrupted".into() } else { "failed".into() };
                    r.error = Some(clip(e, 1_000));
                }
                Ok(out) => {
                    r.summary = clip(&out.text, 400);
                    if let Some(reason) = failure {
                        r.status = "failed".into();
                        r.error = Some(clip(&reason, 1_000));
                    } else if r.source != "test" && (quiet_call || out.text.trim() == "[[no-update]]") {
                        r.status = "quiet".into();
                        quiet = true;
                    } else {
                        r.status = "succeeded".into();
                    }
                }
            }
        });
        quiet
    }

    /// A routine flow: the answer of a run that succeeded goes to the agents its routine names.
    pub(super) fn routine_flow(self: &Arc<Self>, run: &str, answer: &str) {
        let found = {
            let d = self.data.lock();
            let r = d.routines.runs.values().flat_map(|l| l.iter()).find(|x| x.id == run).filter(|x| x.status == "succeeded").map(|x| x.routine_id.clone());
            r.and_then(|rid| d.routines.list.iter().find(|x| x.id == rid).cloned())
        };
        let Some(r) = found else { return };
        for target in &r.then {
            let text = format!("Resultado de la rutina «{}» para que sigas con tu parte:\n\n{}", r.name, clip(answer, 30_000));
            let _ = self.deliver(Message::new(target, &r.owner, target, MsgKind::In, text));
        }
    }

    /// The run that a caller's running turn works on, if it is a routine run.
    fn caller_run(&self, caller: &str) -> Option<String> {
        let (agent, thread) = parse_caller(caller);
        self.data.lock().working.get(&lane(agent, thread))?.routine_run.clone()
    }

    pub(super) fn tool_routine_no_update(&self, caller: &str) -> Result<String, String> {
        let run = self.caller_run(caller).ok_or("Solo funciona durante la ejecución de una rutina")?;
        self.data.lock().routines.quiet.insert(run);
        Ok("Anotado: esta ejecución no tiene novedades. Termina tu turno con una frase corta.".into())
    }

    pub(super) fn tool_routine_report_failure(&self, caller: &str, reason: &str) -> Result<String, String> {
        let run = self.caller_run(caller).ok_or("Solo funciona durante la ejecución de una rutina")?;
        if reason.trim().is_empty() {
            return Err("Falta el motivo".into());
        }
        self.data.lock().routines.failed.insert(run, reason.trim().to_string());
        Ok("Anotado: la ejecución queda como fallida. Explica en tu respuesta qué pasó y qué lo desbloquea.".into())
    }

    /// `list_routines`: the routines of an agent (the caller when no id is given).
    pub(super) fn tool_list_routines(&self, caller: &str, agent: Option<&str>) -> Value {
        let owner = agent.unwrap_or(parse_caller(caller).0).to_string();
        json!(self
            .routines(Some(&owner))
            .into_iter()
            .map(|v| json!({
                "id": v.routine.id,
                "name": v.routine.name,
                "instruction": clip(&v.routine.instruction, 600),
                "schedule": v.routine.schedule,
                "runIn": v.routine.run_in,
                "paused": v.routine.paused,
                "nextRun": v.routine.next_run.map(|t| local(t).format("%Y-%m-%d %H:%M").to_string()),
                "lastRun": v.runs.first().map(|r| json!({ "status": r.status, "error": r.error })),
            }))
            .collect::<Vec<_>>())
    }

    /// `create_routine` / `update_routine`: the schedule comes as JSON ({kind: "daily", time, days} …).
    pub(super) fn tool_save_routine(&self, caller: &str, args: &Value, update: bool) -> Result<String, String> {
        let me = parse_caller(caller).0;
        let mut draft = if update {
            let id = args.get("id").and_then(Value::as_str).ok_or("Falta el id de la rutina")?;
            let d = self.data.lock();
            let r = d.routines.list.iter().find(|r| r.id == id).cloned().ok_or("Esa rutina ya no existe")?;
            if r.owner_kind != "agent" {
                return Err("Las rutinas de canal se cambian en los ajustes del canal".into());
            }
            r
        } else {
            let owner = args.get("agentId").and_then(Value::as_str).unwrap_or(me).to_string();
            Routine { owner_kind: "agent".into(), owner, ..Routine::default() }
        };
        if let Some(v) = args.get("name").and_then(Value::as_str) {
            draft.name = v.to_string();
        }
        if let Some(v) = args.get("instruction").and_then(Value::as_str) {
            draft.instruction = v.to_string();
        }
        if let Some(v) = args.get("runIn").and_then(Value::as_str) {
            draft.run_in = v.to_string();
        }
        if let Some(v) = args.get("paused").and_then(Value::as_bool) {
            draft.paused = v;
        }
        if let Some(s) = args.get("schedule") {
            draft.schedule = serde_json::from_value(s.clone()).map_err(|e| format!("Horario no válido: {e}"))?;
        } else if !update {
            return Err("Falta el horario (schedule)".into());
        }
        let saved = self.routine_save(draft)?;
        let next = saved.routine.next_run.map(|t| local(t).format("%Y-%m-%d %H:%M").to_string()).unwrap_or_else(|| "—".into());
        Ok(format!("Rutina «{}» guardada (`{}`). Próxima ejecución: {next}.", saved.routine.name, saved.routine.id))
    }
}

fn new_hook_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), &uuid::Uuid::new_v4().simple().to_string()[..8])
}

/// Runs the routines while the app is open.
pub fn start_scheduler(team: Arc<Team>) {
    std::thread::spawn(move || {
        let mut ticks = 0;
        loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
        if team.data.lock().closing {
            return;
        }
        team.workflows_tick(now_ms());
        ticks += 1;
        if ticks % 15 == 0 { team.routines_tick(now_ms()); }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> u64 {
        at_local(NaiveDate::from_ymd_opt(y, mo, d).unwrap(), NaiveTime::from_hms_opt(h, mi, 0).unwrap()).unwrap()
    }

    #[test]
    fn daily_schedules_pick_the_next_allowed_day() {
        // 2026-11-05 is a Thursday (3)
        let thu_10 = at(2026, 11, 5, 10, 0);
        let s = Schedule::Daily { time: "09:30".into(), days: vec![] };
        assert_eq!(next_run(&s, thu_10), Some(at(2026, 11, 6, 9, 30)));
        let s = Schedule::Daily { time: "11:00".into(), days: vec![] };
        assert_eq!(next_run(&s, thu_10), Some(at(2026, 11, 5, 11, 0)));
        // Mondays only
        let s = Schedule::Daily { time: "09:00".into(), days: vec![0] };
        assert_eq!(next_run(&s, thu_10), Some(at(2026, 11, 9, 9, 0)));
    }

    #[test]
    fn cron_lines_match_like_cron() {
        let thu_10 = at(2026, 11, 5, 10, 0);
        assert_eq!(Cron::parse("*/15 * * * *").unwrap().next_after(thu_10), Some(at(2026, 11, 5, 10, 15)));
        assert_eq!(Cron::parse("0 9 * * 1-5").unwrap().next_after(thu_10), Some(at(2026, 11, 6, 9, 0)));
        assert_eq!(Cron::parse("30 8 1 * *").unwrap().next_after(thu_10), Some(at(2026, 12, 1, 8, 30)));
        assert_eq!(Cron::parse("0 0 * * 7").unwrap().next_after(thu_10), Some(at(2026, 11, 8, 0, 0)), "7 is Sunday");
        assert!(Cron::parse("61 * * * *").is_none());
        assert!(Cron::parse("* * *").is_none());
    }

    #[test]
    fn schedules_are_checked() {
        assert!(validate_schedule(&Schedule::Interval { minutes: 1 }).is_err());
        assert!(validate_schedule(&Schedule::Daily { time: "25:00".into(), days: vec![] }).is_err());
        assert!(validate_schedule(&Schedule::Cron { expr: "nope".into() }).is_err());
        assert!(validate_schedule(&Schedule::Interval { minutes: 30 }).is_ok());
        let once = Schedule::Once { at: 10 };
        assert_eq!(next_run(&once, 5), Some(10));
        assert_eq!(next_run(&once, 10), None);
    }
}
