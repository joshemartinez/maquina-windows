//! Token usage of the coding agents the user runs in terminals. Claude Code and Codex both keep a JSON-lines log of
//! every session on disk with the exact token counts the provider reported, so nothing has to be intercepted:
//! this just reads those logs (read-only) and adds them up per day and model.

use chrono::{DateTime, Local, NaiveDate, Timelike};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

use crate::cli_chat::output_within;

/// How long a CLI may take to say how much of its quota is used.
const CLI_LIMIT: Duration = Duration::from_secs(90);

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct UsageRow {
    pub day: String,
    pub source: String,
    pub model: String,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub messages: u64,
    /// What the agent itself says it cost, when it knows (OpenCode does, per model)
    pub cost: Option<f64>,
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn local_day(timestamp: &str) -> Option<String> {
    let t: DateTime<chrono::FixedOffset> = DateTime::parse_from_rfc3339(timestamp).ok()?;
    Some(t.with_timezone(&Local).format("%Y-%m-%d").to_string())
}

pub(crate) fn ts_ms(timestamp: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|t| t.timestamp_millis())
}

fn n(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// Every `*.jsonl` under `root` modified within the window (recursively; sessions are nested by project or date).
pub(crate) fn recent_logs(root: &Path, max_age: Duration) -> Vec<PathBuf> {
    let cutoff = SystemTime::now().checked_sub(max_age);
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(path);
            } else if path.extension().map(|e| e == "jsonl").unwrap_or(false) {
                let fresh = match (cutoff, meta.modified()) {
                    (Some(c), Ok(m)) => m >= c,
                    _ => true,
                };
                if fresh {
                    out.push(path);
                }
            }
        }
    }
    out
}

// ------------------------------------------------------------------------------------------------ Claude Code

struct ClaudeMessage {
    day: String,
    /// ms since the epoch
    at: i64,
    model: String,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    /// the folder Claude Code was working in
    cwd: String,
}

/// One assistant message of a Claude Code log, if the line carries usage. The same message is written once per
/// content block with growing counters, so callers keep the largest per message id.
fn parse_claude_line(line: &str) -> Option<(String, ClaudeMessage)> {
    if !line.contains("\"output_tokens\"") {
        return None; // cheap filter: most lines are not assistant messages
    }
    let v: Value = serde_json::from_str(line).ok()?;
    let message = v.get("message")?;
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let model = message.get("model").and_then(Value::as_str)?.to_string();
    if model.starts_with('<') {
        return None; // "<synthetic>" placeholder messages
    }
    let id = message.get("id").and_then(Value::as_str)?.to_string();
    let usage = message.get("usage")?;
    let stamp = v.get("timestamp").and_then(Value::as_str)?;
    let day = local_day(stamp)?;
    Some((
        id,
        ClaudeMessage {
            day,
            at: ts_ms(stamp).unwrap_or(0),
            model,
            input: n(usage, "input_tokens"),
            output: n(usage, "output_tokens"),
            cache_read: n(usage, "cache_read_input_tokens"),
            cache_write: n(usage, "cache_creation_input_tokens"),
            cwd: v.get("cwd").and_then(Value::as_str).unwrap_or_default().to_string(),
        },
    ))
}

/// Every assistant message of the recent logs, once (its largest report)
fn claude_messages(root: &Path, max_age: Duration) -> HashMap<String, ClaudeMessage> {
    let mut best: HashMap<String, ClaudeMessage> = HashMap::new();
    for path in recent_logs(root, max_age) {
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Some((id, msg)) = parse_claude_line(&line) else {
                continue;
            };
            match best.get(&id) {
                Some(old) if old.output >= msg.output => {}
                _ => {
                    best.insert(id, msg);
                }
            }
        }
    }
    best
}

fn scan_claude(root: &Path, since: &str, max_age: Duration) -> Vec<UsageRow> {
    let best = claude_messages(root, max_age);
    let mut grouped: HashMap<(String, String), UsageRow> = HashMap::new();
    for m in best.into_values().filter(|m| m.day.as_str() >= since) {
        let row = grouped
            .entry((m.day.clone(), m.model.clone()))
            .or_insert_with(|| UsageRow {
                day: m.day.clone(),
                source: "claude-code".into(),
                model: m.model.clone(),
                ..Default::default()
            });
        row.input += m.input;
        row.output += m.output;
        row.cache_read += m.cache_read;
        row.cache_write += m.cache_write;
        row.messages += 1;
    }
    grouped.into_values().collect()
}

// ------------------------------------------------------------------------------------------------------ Codex

/// One model call of a Codex session: the growth of its cumulative totals since the previous report.
struct CodexEvent {
    /// ms since the epoch
    at: i64,
    day: String,
    model: String,
    /// the folder the session works in
    cwd: String,
    /// input including the cached part
    input: u64,
    cached: u64,
    output: u64,
    cache_write: u64,
}

/// Codex logs cumulative totals per session; the usage of an event is the growth since the previous one.
fn codex_events(path: &Path) -> Vec<CodexEvent> {
    let mut out = Vec::new();
    let Ok(file) = std::fs::File::open(path) else {
        return out;
    };
    let mut model = String::from("codex");
    let mut cwd = String::new();
    let mut prev = (0u64, 0u64, 0u64, 0u64); // input, cached, output, cache_write
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let is_turn = line.contains("\"turn_context\"");
        let is_meta = !is_turn && line.contains("\"session_meta\"");
        if !is_turn && !is_meta && !line.contains("\"token_count\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let payload = &v["payload"];
        if is_turn || is_meta {
            if let Some(m) = payload.get("model").and_then(Value::as_str) {
                model = m.to_string();
            }
            if let Some(c) = payload.get("cwd").and_then(Value::as_str) {
                cwd = c.to_string();
            }
            continue;
        }
        let Some(total) = payload.pointer("/info/total_token_usage") else {
            continue;
        };
        let now = (
            n(total, "input_tokens"),
            n(total, "cached_input_tokens"),
            n(total, "output_tokens") + n(total, "reasoning_output_tokens"),
            n(total, "cache_write_input_tokens"),
        );
        let Some(stamp) = v.get("timestamp").and_then(Value::as_str) else {
            continue;
        };
        let Some(day) = local_day(stamp) else {
            continue;
        };
        let delta = (
            now.0.saturating_sub(prev.0),
            now.1.saturating_sub(prev.1),
            now.2.saturating_sub(prev.2),
            now.3.saturating_sub(prev.3),
        );
        prev = now;
        if delta.0 == 0 && delta.2 == 0 {
            continue;
        }
        out.push(CodexEvent {
            at: ts_ms(stamp).unwrap_or(0),
            day,
            model: model.clone(),
            cwd: cwd.clone(),
            input: delta.0,
            cached: delta.1,
            output: delta.2,
            cache_write: delta.3,
        });
    }
    out
}

fn scan_codex_file(path: &Path, since: &str, rows: &mut HashMap<(String, String), UsageRow>) {
    for e in codex_events(path) {
        if e.day.as_str() < since {
            continue;
        }
        let row = rows
            .entry((e.day.clone(), e.model.clone()))
            .or_insert_with(|| UsageRow {
                day: e.day.clone(),
                source: "codex".into(),
                model: e.model.clone(),
                ..Default::default()
            });
        // Codex counts cached tokens inside input_tokens; keep "input" as the fresh part
        row.input += e.input.saturating_sub(e.cached);
        row.cache_read += e.cached;
        row.output += e.output;
        row.cache_write += e.cache_write;
        row.messages += 1;
    }
}

fn scan_codex(root: &Path, since: &str, max_age: Duration) -> Vec<UsageRow> {
    let mut rows = HashMap::new();
    for path in recent_logs(root, max_age) {
        scan_codex_file(&path, since, &mut rows);
    }
    rows.into_values().collect()
}

// ---------------------------------------------------------------------------------------- OpenCode

/// OpenCode keeps its own local count of every step's tokens and cost (`opencode stats`), whatever the provider
/// (its own Go models, or an API key like Mistral). It reports the whole period at once, not per day, so the rows
/// carry today's date; the panel's per-model lines and totals are exact, only its per-day chart is not.
fn scan_opencode(days: u32) -> Vec<UsageRow> {
    let Some(bin) = crate::cli_chat::resolve("opencode") else {
        return Vec::new();
    };
    let Ok(out) = output_within(&mut opencode_command(&bin, &["stats", "--days", &days.to_string(), "--json"]), CLI_LIMIT) else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let Ok(v) = serde_json::from_slice::<Value>(&out.stdout) else {
        return Vec::new();
    };
    let Some(models) = v.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };
    let today = Local::now().date_naive().format("%Y-%m-%d").to_string();
    // the same model can appear several times (variants, providers): add them up
    let mut rows: HashMap<String, UsageRow> = HashMap::new();
    for m in models {
        let Some(id) = m.pointer("/model/id").and_then(Value::as_str) else {
            continue;
        };
        let tokens = &m["tokens"];
        let (input, output) = (n(tokens, "input"), n(tokens, "output"));
        if input == 0 && output == 0 {
            continue;
        }
        let row = rows.entry(id.to_string()).or_insert_with(|| UsageRow {
            day: today.clone(),
            source: "opencode".into(),
            model: id.to_string(),
            ..Default::default()
        });
        row.input += input;
        row.output += output;
        row.cache_read += tokens.pointer("/cache/read").and_then(Value::as_u64).unwrap_or(0);
        row.cache_write += tokens.pointer("/cache/write").and_then(Value::as_u64).unwrap_or(0);
        row.messages += m.get("steps").and_then(Value::as_u64).unwrap_or(0);
        row.cost = Some(row.cost.unwrap_or(0.0) + m.get("cost").and_then(Value::as_f64).unwrap_or(0.0));
    }
    rows.into_values().collect()
}

// ------------------------------------------------------------------------------------- limit windows

/// A usage limit as the CLI last reported it.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct UsageLimit {
    pub used_percent: f64,
    pub window_minutes: u64,
    /// ms since the epoch, when known
    pub resets_at: Option<i64>,
    /// Provider/model bucket when one CLI has several independent quotas.
    pub label: Option<String>,
}

/// Activity and subscription limits over the two windows most CLIs expose (5 hours and 7 days).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct UsageWindows {
    pub source: String,
    /// "tokens" for CLIs that expose counts, "turns" when the local history only records prompts.
    pub unit: String,
    pub last_5h: u64,
    pub last_7d: u64,
    pub primary: Option<UsageLimit>,
    pub secondary: Option<UsageLimit>,
    /// ms since the epoch of the log line the limits come from
    pub limits_at: Option<i64>,
}

const FIVE_HOURS: i64 = 5 * 3_600_000;
const SEVEN_DAYS: i64 = 7 * 86_400_000;

fn add_window(w: &mut UsageWindows, at: i64, tokens: u64, now: i64) {
    if now - at <= SEVEN_DAYS {
        w.last_7d += tokens;
        if now - at <= FIVE_HOURS {
            w.last_5h += tokens;
        }
    }
}

fn claude_windows(root: &Path, now: i64) -> UsageWindows {
    let mut best: HashMap<String, ClaudeMessage> = HashMap::new();
    for path in recent_logs(root, Duration::from_secs(8 * 86_400)) {
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Some((id, msg)) = parse_claude_line(&line) else {
                continue;
            };
            if best
                .get(&id)
                .map(|old| old.output >= msg.output)
                .unwrap_or(false)
            {
                continue;
            }
            best.insert(id, msg);
        }
    }
    let mut w = UsageWindows {
        source: "claude-code".into(),
        unit: "tokens".into(),
        ..Default::default()
    };
    for m in best.values() {
        add_window(&mut w, m.at, m.input + m.output + m.cache_write, now);
    }
    if let Some(bin) = crate::cli_chat::resolve("claude") {
        let mut cmd = Command::new(bin);
        cmd.args([
            "-p",
            "/usage",
            "--output-format",
            "json",
            "--no-session-persistence",
            "--tools=",
        ])
        .current_dir(crate::cli_chat::work_dir())
        .stdin(Stdio::null());
        crate::cli_chat::hide(&mut cmd);
        if let Ok(out) = output_within(&mut cmd, CLI_LIMIT) {
            if out.status.success() {
                if let Ok(text) = std::str::from_utf8(&out.stdout) {
                    if let Some((primary, secondary)) = parse_claude_limits(text, now) {
                        w.primary = Some(primary);
                        w.secondary = Some(secondary);
                        w.limits_at = Some(now);
                    }
                }
            }
        }
    }
    w
}

fn percent_from_line(line: &str) -> Option<f64> {
    let (_, rest) = line.split_once(':')?;
    let (percent, _) = rest.split_once("% used")?;
    percent.trim().parse::<f64>().ok()
}

fn claude_reset_at(line: &str, now: i64) -> Option<i64> {
    let reset = line.split_once("resets ")?.1.trim();
    let (date, zone) = reset.rsplit_once(" (")?;
    let zone = jiff::tz::TimeZone::get(zone.strip_suffix(')')?).ok()?;
    let year = jiff::Timestamp::from_millisecond(now).ok()?.to_zoned(zone.clone()).year();
    (year - 1..=year + 1).filter_map(|year| {
        let date = chrono::NaiveDateTime::parse_from_str(
            &format!("{} {}", year, date.trim()), "%Y %b %e, %I:%M%P"
        ).ok()?;
        let civil: jiff::civil::DateTime = date.format("%Y-%m-%dT%H:%M:%S").to_string().parse().ok()?;
        Some(civil.to_zoned(zone.clone()).ok()?.timestamp().as_millisecond())
    }).min_by_key(|at| at.abs_diff(now))
}

fn parse_claude_limits(text: &str, now: i64) -> Option<(UsageLimit, UsageLimit)> {
    let value: Value = serde_json::from_str(text).ok()?;
    let result = value.get("result")?.as_str()?;
    let primary_line = result
        .lines()
        .find(|line| line.starts_with("Current session:"))?;
    let secondary_line = result
        .lines()
        .find(|line| line.starts_with("Current week"))?;
    let primary = percent_from_line(primary_line)?;
    let secondary = percent_from_line(secondary_line)?;
    Some((
        UsageLimit {
            used_percent: primary,
            window_minutes: 300,
            resets_at: claude_reset_at(primary_line, now),
            label: None,
        },
        UsageLimit {
            used_percent: secondary,
            window_minutes: 10_080,
            resets_at: claude_reset_at(secondary_line, now),
            label: None,
        },
    ))
}

fn limit_of(v: &Value, at: i64) -> Option<UsageLimit> {
    let used = v.get("used_percent").and_then(Value::as_f64)?;
    let resets_at = v
        .get("resets_at")
        .and_then(Value::as_i64)
        .map(|s| if s < 10_000_000_000 { s * 1000 } else { s })
        .or_else(|| {
            v.get("resets_in_seconds")
                .and_then(Value::as_i64)
                .map(|s| at + s * 1000)
        });
    Some(UsageLimit {
        used_percent: used,
        window_minutes: n(v, "window_minutes"),
        resets_at,
        label: None,
    })
}

fn codex_windows(root: &Path, now: i64) -> UsageWindows {
    let mut w = UsageWindows {
        source: "codex".into(),
        unit: "tokens".into(),
        ..Default::default()
    };
    for path in recent_logs(root, Duration::from_secs(8 * 86_400)) {
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        let mut prev = (0u64, 0u64, 0u64);
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if !line.contains("\"token_count\"") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let Some(at) = v.get("timestamp").and_then(Value::as_str).and_then(ts_ms) else {
                continue;
            };
            let payload = &v["payload"];
            if let Some(total) = payload.pointer("/info/total_token_usage") {
                let cur = (
                    n(total, "input_tokens"),
                    n(total, "cached_input_tokens"),
                    n(total, "output_tokens") + n(total, "reasoning_output_tokens"),
                );
                let fresh = cur
                    .0
                    .saturating_sub(prev.0)
                    .saturating_sub(cur.1.saturating_sub(prev.1));
                add_window(&mut w, at, fresh + cur.2.saturating_sub(prev.2), now);
                prev = cur;
            }
            let limits = &payload["rate_limits"];
            let primary = limit_of(&limits["primary"], at);
            if primary.is_some() && w.limits_at.map(|t| at > t).unwrap_or(true) {
                w.primary = primary;
                w.secondary = limit_of(&limits["secondary"], at);
                w.limits_at = Some(at);
            }
        }
    }
    w
}

/// One window of the app server's `rateLimits` (`usedPercent`, `windowDurationMins`, `resetsAt` in seconds).
fn codex_live_limit(v: &Value) -> Option<UsageLimit> {
    let used = v.get("usedPercent").and_then(Value::as_f64)?;
    Some(UsageLimit {
        used_percent: used,
        window_minutes: n(v, "windowDurationMins"),
        resets_at: v
            .get("resetsAt")
            .and_then(Value::as_i64)
            .map(|s| if s < 10_000_000_000 { s * 1000 } else { s }),
        label: None,
    })
}

/// The last live read of the Codex account limits and when it was made; a failed read is kept too, so a machine
/// without a ChatGPT login does not start `codex app-server` on every refresh.
static CODEX_LIVE: std::sync::Mutex<Option<(std::time::Instant, Option<(UsageLimit, Option<UsageLimit>)>)>> =
    std::sync::Mutex::new(None);

/// Codex's subscription limits asked to its app server, so they show without a Codex session running.
fn codex_live_limits() -> Option<(UsageLimit, Option<UsageLimit>)> {
    const FRESH: Duration = Duration::from_secs(50);
    const RETRY: Duration = Duration::from_secs(5 * 60);
    if let Ok(cache) = CODEX_LIVE.lock() {
        if let Some((at, value)) = cache.as_ref() {
            if at.elapsed() < if value.is_some() { FRESH } else { RETRY } {
                return value.clone();
            }
        }
    }
    let value = crate::pack_ops::codex_rate_limits().ok().and_then(|limits| {
        Some((codex_live_limit(&limits["primary"])?, codex_live_limit(&limits["secondary"])))
    });
    if let Ok(mut cache) = CODEX_LIVE.lock() {
        *cache = Some((std::time::Instant::now(), value.clone()));
    }
    value
}

/// A hidden OpenCode call that never starts its shared background server (see `cli_chat::opencode_standalone`):
/// Maquina asks for these numbers as soon as it opens, and that server would come up in a visible console window.
fn opencode_command(bin: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(bin);
    if crate::cli_chat::opencode_standalone(bin) {
        cmd.arg("--standalone");
    }
    cmd.args(args).stdin(Stdio::null());
    crate::cli_chat::hide(&mut cmd);
    cmd
}

/// OpenCode exposes its local SQLite history through `stats --json`; this command only reads that local database.
fn opencode_total(days: u32) -> u64 {
    let Some(bin) = crate::cli_chat::resolve("opencode") else {
        return 0;
    };
    let Ok(out) = output_within(&mut opencode_command(&bin, &["stats", "--days", &days.to_string(), "--json"]), CLI_LIMIT) else {
        return 0;
    };
    if !out.status.success() {
        return 0;
    }
    let Ok(v) = serde_json::from_slice::<Value>(&out.stdout) else {
        return 0;
    };
    let t = &v["tokens"];
    n(t, "input") + n(t, "output") + n(t, "reasoning")
}

fn parse_opencode_limits(value: &Value) -> Option<(UsageLimit, UsageLimit)> {
    let go = value.pointer("/data/go")?;
    let meter = |name: &str, minutes: u64| -> Option<UsageLimit> {
        let value = go.get(name)?;
        Some(UsageLimit {
            used_percent: value.get("percent")?.as_f64()?,
            window_minutes: minutes,
            resets_at: value.get("resetsAt").and_then(Value::as_i64),
            label: Some("OpenCode Go".into()),
        })
    };
    Some((meter("rolling", 300)?, meter("weekly", 10_080)?))
}

fn opencode_windows(now: i64) -> UsageWindows {
    let mut w = UsageWindows {
        source: "opencode".into(),
        unit: "tokens".into(),
        // OpenCode can report today and N days, but not an exact rolling five-hour window.
        last_5h: opencode_total(0),
        last_7d: opencode_total(7),
        ..Default::default()
    };
    if let Some(bin) = crate::cli_chat::resolve("opencode") {
        let mut cmd = opencode_command(&bin, &["api", "GET", "/api/experimental/usage/limits"]);
        cmd.current_dir(crate::cli_chat::work_dir());
        if let Ok(out) = output_within(&mut cmd, CLI_LIMIT) {
            if out.status.success() {
                if let Ok(value) = serde_json::from_slice::<Value>(&out.stdout) {
                    if let Some((primary, secondary)) = parse_opencode_limits(&value) {
                        w.primary = Some(primary);
                        w.secondary = Some(secondary);
                        w.limits_at = Some(now);
                    }
                }
            }
        }
    }
    w
}

fn parse_antigravity_limits(value: &Value) -> Option<(UsageLimit, UsageLimit)> {
    let groups = value.pointer("/command/data/groups")?.as_array()?;
    let mut primary: Option<UsageLimit> = None;
    let mut secondary: Option<UsageLimit> = None;
    for group in groups {
        let label = group.get("name").and_then(Value::as_str).map(str::to_owned);
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            let (slot, minutes) = match bucket.get("window").and_then(Value::as_str) {
                Some("5h") => (&mut primary, 300),
                Some("weekly") => (&mut secondary, 10_080),
                _ => continue,
            };
            let Some(remaining) = bucket.get("remaining_fraction").and_then(Value::as_f64) else {
                continue;
            };
            let used = ((1.0 - remaining) * 100.0).clamp(0.0, 100.0);
            if slot
                .as_ref()
                .map(|current| current.used_percent >= used)
                .unwrap_or(false)
            {
                continue;
            }
            *slot = Some(UsageLimit {
                used_percent: used,
                window_minutes: minutes,
                resets_at: bucket
                    .get("reset_time")
                    .and_then(Value::as_str)
                    .and_then(ts_ms),
                label: label.clone(),
            });
        }
    }
    Some((primary?, secondary?))
}

/// Antigravity's local history records prompts and timestamps but no token totals. Count completed user turns instead.
fn antigravity_windows(home: &Path, now: i64) -> UsageWindows {
    let mut w = UsageWindows {
        source: "antigravity".into(),
        unit: "turns".into(),
        ..Default::default()
    };
    let path = home
        .join(".gemini")
        .join("antigravity-cli")
        .join("history.jsonl");
    if let Ok(file) = std::fs::File::open(path) {
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if v.get("conversationId").and_then(Value::as_str).is_none()
                || v.get("type").and_then(Value::as_str) == Some("slash_command")
            {
                continue;
            }
            if let Some(at) = v.get("timestamp").and_then(Value::as_i64) {
                add_window(&mut w, at, 1, now);
            }
        }
    }
    if let Some(bin) = crate::cli_chat::resolve("agy") {
        let mut cmd = Command::new(bin);
        cmd.args([
            "-p",
            "/usage",
            "--output-format",
            "json",
            "--print-timeout",
            "20s",
        ])
        .current_dir(crate::cli_chat::work_dir())
        .stdin(Stdio::null());
        crate::cli_chat::hide(&mut cmd);
        if let Ok(out) = output_within(&mut cmd, CLI_LIMIT) {
            if out.status.success() {
                if let Ok(value) = serde_json::from_slice::<Value>(&out.stdout) {
                    if let Some((primary, secondary)) = parse_antigravity_limits(&value) {
                        w.primary = Some(primary);
                        w.secondary = Some(secondary);
                        w.limits_at = Some(now);
                    }
                }
            }
        }
    }
    w
}

// ---------------------------------------------------------------------------------------- Antigravity history

/// One field of a protobuf message: a number, or bytes (a string or a nested message).
enum PbValue<'a> {
    Int(u64),
    Bytes(&'a [u8]),
}

fn pb_varint(b: &[u8], i: &mut usize) -> Option<u64> {
    let mut out = 0u64;
    for shift in (0..64).step_by(7) {
        let byte = *b.get(*i)?;
        *i += 1;
        out |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Some(out);
        }
    }
    None
}

/// The top-level fields of a protobuf message, without a schema; None if it does not parse.
fn pb_fields(b: &[u8]) -> Option<Vec<(u64, PbValue<'_>)>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let key = pb_varint(b, &mut i)?;
        let (field, wire) = (key >> 3, key & 7);
        match wire {
            0 => out.push((field, PbValue::Int(pb_varint(b, &mut i)?))),
            1 => i += 8,
            2 => {
                let n = pb_varint(b, &mut i)? as usize;
                let end = i.checked_add(n).filter(|&e| e <= b.len())?;
                out.push((field, PbValue::Bytes(&b[i..end])));
                i = end;
            }
            5 => i += 4,
            _ => return None,
        }
    }
    (i == b.len()).then_some(out)
}

fn pb_int(fields: &[(u64, PbValue<'_>)], field: u64) -> u64 {
    fields
        .iter()
        .find_map(|(f, v)| match v {
            PbValue::Int(n) if *f == field => Some(*n),
            _ => None,
        })
        .unwrap_or(0)
}

fn pb_bytes<'a>(fields: &[(u64, PbValue<'a>)], field: u64) -> Option<&'a [u8]> {
    fields.iter().find_map(|(f, v)| match v {
        PbValue::Bytes(b) if *f == field => Some(*b),
        _ => None,
    })
}

/// What one model call of Antigravity used, as its conversation store records it (`gen_metadata`).
#[derive(Debug, PartialEq)]
struct AgyGeneration {
    model: String,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    /// the step that made this call (`last_step_index`), to date it
    step: Option<i64>,
}

/// `gen_metadata.data`: field 1 is the generation; in it, 4 is the usage (2 new input, 3 output — thinking included —,
/// 4 cache written, 5 cache read), 19 the model id, 21 its display name and 20 a list of key/value notes.
fn parse_agy_generation(data: &[u8]) -> Option<AgyGeneration> {
    let top = pb_fields(data)?;
    let gen = pb_fields(pb_bytes(&top, 1)?)?;
    let usage = pb_fields(pb_bytes(&gen, 4)?)?;
    let text = |field| pb_bytes(&gen, field).and_then(|b| std::str::from_utf8(b).ok()).filter(|s| !s.is_empty());
    let model = text(19).or_else(|| text(21)).unwrap_or("antigravity").to_string();
    let step = gen
        .iter()
        .filter_map(|(f, v)| match v {
            PbValue::Bytes(b) if *f == 20 => pb_fields(b),
            _ => None,
        })
        .find(|kv| pb_bytes(kv, 1) == Some(b"last_step_index".as_slice()))
        .and_then(|kv| pb_bytes(&kv, 2).and_then(|b| std::str::from_utf8(b).ok()?.parse().ok()));
    Some(AgyGeneration {
        model,
        input: pb_int(&usage, 2),
        output: pb_int(&usage, 3),
        cache_write: pb_int(&usage, 4),
        cache_read: pb_int(&usage, 5),
        step,
    })
}

/// When a step happened: `steps.metadata` field 1 is a timestamp whose field 1 holds the seconds.
fn agy_step_seconds(metadata: &[u8]) -> Option<i64> {
    let meta = pb_fields(metadata)?;
    let secs = pb_int(&pb_fields(pb_bytes(&meta, 1)?)?, 1);
    (secs > 1_000_000_000).then_some(secs as i64)
}

/// The step type of a model reply; Antigravity writes one `gen_metadata` row per such step, in the same order.
const AGY_REPLY_STEP: i64 = 15;

/// The folder an Antigravity conversation works in: `trajectory_metadata_blob` field 1 → field 1, a file:// URI.
fn agy_workspace(blob: &[u8]) -> Option<String> {
    let top = pb_fields(blob)?;
    let meta = pb_fields(pb_bytes(&top, 1)?)?;
    let uri = std::str::from_utf8(pb_bytes(&meta, 1)?).ok()?;
    uri.starts_with("file:").then(|| uri.to_string())
}

/// Every model call of one conversation store with when it happened (seconds), and the conversation's folder.
fn agy_db_events(path: &Path) -> (Vec<(i64, AgyGeneration)>, Option<String>) {
    use rusqlite::{Connection, OpenFlags};
    let mut out = Vec::new();
    let Ok(db) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX) else {
        return (out, None);
    };
    let _ = db.busy_timeout(Duration::from_millis(500));
    let workspace = db
        .query_row("SELECT data FROM trajectory_metadata_blob LIMIT 1", [], |r| r.get::<_, Vec<u8>>(0))
        .ok()
        .and_then(|b| agy_workspace(&b));
    let mut step_time: HashMap<i64, i64> = HashMap::new();
    let mut reply_times: Vec<i64> = Vec::new();
    if let Ok(mut q) = db.prepare("SELECT idx, step_type, metadata FROM steps ORDER BY idx") {
        let found = q.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<Vec<u8>>>(2)?)));
        if let Ok(found) = found {
            for (idx, kind, meta) in found.flatten() {
                if let Some(at) = meta.as_deref().and_then(agy_step_seconds) {
                    step_time.insert(idx, at);
                    if kind == AGY_REPLY_STEP {
                        reply_times.push(at);
                    }
                }
            }
        }
    }
    let fallback = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|m| m.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64);
    let Ok(mut q) = db.prepare("SELECT data FROM gen_metadata ORDER BY idx") else {
        return (out, workspace);
    };
    let Ok(found) = q.query_map([], |r| r.get::<_, Vec<u8>>(0)) else {
        return (out, workspace);
    };
    for (n, data) in found.flatten().enumerate() {
        let Some(g) = parse_agy_generation(&data) else { continue };
        let at = g
            .step
            .and_then(|s| step_time.get(&s).copied())
            .or_else(|| reply_times.get(n).copied())
            .or(fallback);
        if let Some(at) = at {
            out.push((at, g));
        }
    }
    (out, workspace)
}

fn scan_agy_db(path: &Path, since: &str, rows: &mut HashMap<(String, String), UsageRow>) {
    for (at, g) in agy_db_events(path).0 {
        let Some(day) = DateTime::from_timestamp(at, 0).map(|t| t.with_timezone(&Local).format("%Y-%m-%d").to_string()) else {
            continue;
        };
        if day.as_str() < since {
            continue;
        }
        let row = rows.entry((day.clone(), g.model.clone())).or_insert_with(|| UsageRow {
            day,
            source: "antigravity".into(),
            model: g.model.clone(),
            ..Default::default()
        });
        row.input += g.input;
        row.output += g.output;
        row.cache_read += g.cache_read;
        row.cache_write += g.cache_write;
        row.messages += 1;
    }
}

/// The conversation stores of Antigravity touched within the window
fn agy_recent_dbs(root: &Path, max_age: Duration) -> Vec<PathBuf> {
    let cutoff = SystemTime::now().checked_sub(max_age);
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.path().extension().map(|e| e == "db").unwrap_or(false))
        .filter(|entry| match (cutoff, entry.metadata().and_then(|m| m.modified())) {
            (Some(c), Ok(m)) => m >= c,
            _ => true,
        })
        .map(|entry| entry.path())
        .collect()
}

/// Antigravity's CLI keeps one SQLite store per conversation with the usage of every model call.
fn scan_antigravity(root: &Path, since: &str, max_age: Duration) -> Vec<UsageRow> {
    let mut rows = HashMap::new();
    for path in agy_recent_dbs(root, max_age) {
        scan_agy_db(&path, since, &mut rows);
    }
    rows.into_values().collect()
}

// ---------------------------------------------------------------------------------------- Activity by hour and folder

/// How much one tool worked in one folder during one hour of one day: what the weekly summary is made of
/// (active hours, the busiest tool, the star project).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct UsageActivity {
    pub day: String,
    /// 0–23, local time
    pub hour: u32,
    pub source: String,
    /// the working folder as the tool wrote it ("" when it did not say)
    pub project: String,
    /// new input + output + cache written, like the panel's totals
    pub tokens: u64,
    pub messages: u64,
}

/// "file:///d%3A/WEB2/maquina/" or "d:\\WEB2\\maquina" → "D:\\WEB2\\maquina": one spelling per folder.
fn project_path(raw: &str) -> String {
    let mut path = raw.trim().to_string();
    if let Some(rest) = path.strip_prefix("file://") {
        let rest = rest.strip_prefix('/').filter(|r| r.get(1..2) == Some(":") || r.get(1..4) == Some("%3A") || r.get(1..4) == Some("%3a")).unwrap_or(rest);
        // percent-decoding of the URI
        let bytes = rest.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' && i + 2 < bytes.len() {
                if let Some(b) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i]);
            i += 1;
        }
        path = String::from_utf8_lossy(&out).into_owned();
    }
    let windows = path.get(1..2) == Some(":");
    if windows {
        path = path.replace('/', "\\");
        path.replace_range(0..1, &path[0..1].to_ascii_uppercase());
    }
    while path.len() > 3 && (path.ends_with('\\') || path.ends_with('/')) {
        path.pop();
    }
    path
}

#[derive(Default)]
struct ActivitySink {
    buckets: HashMap<(String, u32, &'static str, String), UsageActivity>,
}

impl ActivitySink {
    fn add(&mut self, at_ms: i64, since: &str, source: &'static str, project: &str, tokens: u64) {
        let Some(t) = DateTime::from_timestamp_millis(at_ms).map(|t| t.with_timezone(&Local)) else {
            return;
        };
        let day = t.format("%Y-%m-%d").to_string();
        if day.as_str() < since {
            return;
        }
        let project = if project.is_empty() { String::new() } else { project_path(project) };
        let key = (day.clone(), t.hour(), source, project.to_lowercase());
        let b = self.buckets.entry(key).or_insert_with(|| UsageActivity {
            day,
            hour: t.hour(),
            source: source.into(),
            project,
            ..Default::default()
        });
        b.tokens += tokens;
        b.messages += 1;
    }
}

/// Antigravity's own prompt history names the folder of conversations whose store does not
fn agy_history_workspaces(home: &Path) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let path = home.join(".gemini").join("antigravity-cli").join("history.jsonl");
    let Ok(file) = std::fs::File::open(path) else {
        return out;
    };
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if let (Some(id), Some(ws)) = (
            v.get("conversationId").and_then(Value::as_str),
            v.get("workspace").and_then(Value::as_str).filter(|w| !w.is_empty()),
        ) {
            out.insert(id.to_string(), ws.to_string());
        }
    }
    out
}

/// Activity of the last `days` days by hour, tool and folder (Claude Code, Codex and Antigravity; OpenCode only
/// reports totals). Newest first.
#[tauri::command]
pub async fn usage_activity(days: u32) -> Result<Vec<UsageActivity>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let days = days.clamp(1, 365);
        let since: NaiveDate = Local::now().date_naive() - chrono::Days::new(days as u64 - 1);
        let since = since.format("%Y-%m-%d").to_string();
        let max_age = Duration::from_secs((days as u64 + 1) * 86_400);
        let Some(home) = home_dir() else {
            return Ok(Vec::new());
        };
        let mut sink = ActivitySink::default();
        for m in claude_messages(&home.join(".claude").join("projects"), max_age).into_values() {
            sink.add(m.at, &since, "claude-code", &m.cwd, m.input + m.output + m.cache_write);
        }
        for path in recent_logs(&home.join(".codex").join("sessions"), max_age) {
            for e in codex_events(&path) {
                sink.add(e.at, &since, "codex", &e.cwd, e.input.saturating_sub(e.cached) + e.output + e.cache_write);
            }
        }
        let history = agy_history_workspaces(&home);
        let agy_root = home.join(".gemini").join("antigravity-cli").join("conversations");
        for path in agy_recent_dbs(&agy_root, max_age) {
            let (events, workspace) = agy_db_events(&path);
            let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
            let folder = workspace.or_else(|| history.get(id).cloned()).unwrap_or_default();
            for (at, g) in events {
                sink.add(at * 1000, &since, "antigravity", &folder, g.input + g.output + g.cache_write);
            }
        }
        let mut out: Vec<UsageActivity> = sink.buckets.into_values().collect();
        out.sort_by(|a, b| b.day.cmp(&a.day).then(b.hour.cmp(&a.hour)).then(a.source.cmp(&b.source)));
        Ok(out)
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

// ---------------------------------------------------------------------------------------- Mistral Vibe

/// The monthly Vibe Code budget out of the billing answer (`vibe_budget`), if it is there.
fn parse_mistral_budget(v: &Value) -> Option<UsageLimit> {
    let budget = v.get("vibe_budget")?;
    Some(UsageLimit {
        used_percent: budget.get("usage_percentage")?.as_f64()?,
        // a month, give or take: the exact length comes from resets_at
        window_minutes: 43_200,
        resets_at: budget.get("reset_at").and_then(Value::as_str).and_then(ts_ms),
        label: Some("Vibe Code".into()),
    })
}

/// Mistral's Vibe keeps its API key in the system credential store (where `vibe --setup` left it) and its monthly
/// Vibe Code budget is a public billing endpoint, so the quota is asked directly — no CLI, no session.
fn mistral_windows(now: i64) -> UsageWindows {
    let mut w = UsageWindows {
        source: "mistral".into(),
        unit: "tokens".into(),
        ..Default::default()
    };
    // Vibe keeps the key with the credential target Python's keyring uses (the service alone), while Rust's
    // keyring looks for "user.service" by default: name the target so both read the same credential.
    let Ok(key) = keyring::Entry::new_with_target("ai.mistral.vibe", "ai.mistral.vibe", "MISTRAL_API_KEY").and_then(|e| e.get_password()) else {
        return w;
    };
    if key.is_empty() {
        return w;
    }
    let Ok(client) = reqwest::blocking::Client::builder().timeout(Duration::from_secs(3)).build() else {
        return w;
    };
    let Ok(resp) = client
        .get("https://api.mistral.ai/v1/billing/budget")
        .bearer_auth(&key)
        .send()
    else {
        return w;
    };
    if !resp.status().is_success() {
        return w;
    }
    let Ok(v) = resp.json::<Value>() else {
        return w;
    };
    if let Some(secondary) = parse_mistral_budget(&v) {
        w.secondary = Some(secondary);
        w.limits_at = Some(now);
    }
    w
}

/// Local activity plus subscription limits from each CLI's read-only usage command.
#[tauri::command]
pub async fn usage_windows() -> Result<Vec<UsageWindows>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(home) = home_dir() else {
            return Ok(Vec::new());
        };
        let now = Local::now().timestamp_millis();
        let claude_logs = home.join(".claude").join("projects");
        let codex_logs = home.join(".codex").join("sessions");
        // each CLI is asked on its own thread, so one slow CLI does not hold up the rest
        std::thread::scope(|scope| {
            let claude = scope.spawn(|| claude_windows(&claude_logs, now));
            let codex = scope.spawn(|| {
                let mut w = codex_windows(&codex_logs, now);
                // the account's own answer is current; the session logs only know the last turn of a session
                if let Some((primary, secondary)) = codex_live_limits() {
                    w.primary = Some(primary);
                    w.secondary = secondary;
                    w.limits_at = Some(now);
                }
                w
            });
            let opencode = scope.spawn(|| opencode_windows(now));
            let antigravity = scope.spawn(|| antigravity_windows(&home, now));
            let mistral = scope.spawn(|| mistral_windows(now));
            let mut out = Vec::new();
            for handle in [claude, codex, opencode, antigravity, mistral] {
                if let Ok(w) = handle.join() {
                    out.push(w);
                }
            }
            Ok(out)
        })
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

// ------------------------------------------------------------------------------------- usage of one turn

/// Tokens one model used during an agent's turn.
#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct TurnUsage {
    pub model: String,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub messages: u64,
}

/// How Claude Code names the folder of a project's logs: every character that is not a letter or a digit is a dash.
pub fn claude_project_dir(cwd: &str) -> String {
    cwd.trim_end_matches(['\\', '/']).chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

pub(crate) fn same_folder(a: &str, b: &str) -> bool {
    let norm = |p: &str| p.trim().replace('\\', "/").trim_end_matches('/').to_lowercase();
    !a.trim().is_empty() && norm(a) == norm(b)
}

fn add_usage(rows: &mut HashMap<String, TurnUsage>, model: &str, input: u64, output: u64, cache_read: u64, cache_write: u64) {
    let row = rows.entry(model.to_string()).or_insert_with(|| TurnUsage { model: model.to_string(), ..Default::default() });
    row.input += input;
    row.output += output;
    row.cache_read += cache_read;
    row.cache_write += cache_write;
    row.messages += 1;
}

/// Claude Code messages of the project in `cwd` written between `from` and `to` (ms).
fn claude_between(root: &Path, cwd: &str, from: i64, to: i64) -> Vec<TurnUsage> {
    let dir = root.join(claude_project_dir(cwd));
    let age = Duration::from_millis((chrono::Utc::now().timestamp_millis() - from).max(0) as u64 + 3_600_000);
    let mut best: HashMap<String, ClaudeMessage> = HashMap::new();
    for path in recent_logs(&dir, age) {
        let Ok(file) = std::fs::File::open(&path) else { continue };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Some((id, msg)) = parse_claude_line(&line) else { continue };
            if msg.at < from || msg.at > to {
                continue;
            }
            match best.get(&id) {
                Some(old) if old.output >= msg.output => {}
                _ => {
                    best.insert(id, msg);
                }
            }
        }
    }
    let mut rows = HashMap::new();
    for m in best.into_values() {
        add_usage(&mut rows, &m.model, m.input, m.output, m.cache_read, m.cache_write);
    }
    rows.into_values().collect()
}

/// Codex sessions started in `cwd`: the growth of their running totals between `from` and `to` (ms).
fn codex_between_file(path: &Path, cwd: &str, from: i64, to: i64, rows: &mut HashMap<String, TurnUsage>) {
    let Ok(file) = std::fs::File::open(path) else { return };
    let mut model = String::from("codex");
    let mut matches = false;
    let mut prev = (0u64, 0u64, 0u64, 0u64);
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let meta = line.contains("\"session_meta\"");
        let turn = line.contains("\"turn_context\"");
        if !meta && !turn && !line.contains("\"token_count\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        let payload = &v["payload"];
        if meta || turn {
            if let Some(folder) = payload.get("cwd").and_then(Value::as_str) {
                matches = same_folder(folder, cwd);
            }
            if let Some(m) = payload.get("model").and_then(Value::as_str) {
                model = m.to_string();
            }
            continue;
        }
        let Some(total) = payload.pointer("/info/total_token_usage") else { continue };
        let now = (
            n(total, "input_tokens"),
            n(total, "cached_input_tokens"),
            n(total, "output_tokens") + n(total, "reasoning_output_tokens"),
            n(total, "cache_write_input_tokens"),
        );
        let delta = (now.0.saturating_sub(prev.0), now.1.saturating_sub(prev.1), now.2.saturating_sub(prev.2), now.3.saturating_sub(prev.3));
        prev = now;
        let at = v.get("timestamp").and_then(Value::as_str).and_then(ts_ms).unwrap_or(0);
        if !matches || at < from || at > to || (delta.0 == 0 && delta.2 == 0) {
            continue;
        }
        add_usage(rows, &model, delta.0.saturating_sub(delta.1), delta.2, delta.1, delta.3);
    }
}

fn codex_between(root: &Path, cwd: &str, from: i64, to: i64) -> Vec<TurnUsage> {
    let age = Duration::from_millis((chrono::Utc::now().timestamp_millis() - from).max(0) as u64 + 3_600_000);
    let mut rows = HashMap::new();
    for path in recent_logs(root, age) {
        codex_between_file(&path, cwd, from, to, &mut rows);
    }
    rows.into_values().collect()
}

/// Tokens an agent (claude or codex) used in `cwd` between two moments (ms since the epoch), read from its own logs.
/// Other agents keep no per-session log Maquina can read, so they report nothing.
#[tauri::command]
pub async fn usage_between(agent: String, cwd: String, from_ms: i64, to_ms: i64) -> Result<Vec<TurnUsage>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = home_dir() else { return Ok(Vec::new()) };
        // a few seconds of slack: the log line is written a moment after the screen shows the reply
        let (from, to) = (from_ms - 5_000, to_ms + 15_000);
        let mut rows = match agent.as_str() {
            "claude" => claude_between(&home.join(".claude").join("projects"), &cwd, from, to),
            "codex" => codex_between(&home.join(".codex").join("sessions"), &cwd, from, to),
            _ => Vec::new(),
        };
        rows.sort_by(|a, b| b.output.cmp(&a.output));
        Ok(rows)
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

/// Usage of the last `days` days (today counts as day 1), newest first.
#[tauri::command]
pub async fn usage_scan(days: u32) -> Result<Vec<UsageRow>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let days = days.clamp(1, 365);
        let since: NaiveDate = Local::now().date_naive() - chrono::Days::new(days as u64 - 1);
        let since = since.format("%Y-%m-%d").to_string();
        // A log last touched before the window cannot hold usage inside it (a day of slack for time zones)
        let max_age = Duration::from_secs((days as u64 + 1) * 86_400);
        let Some(home) = home_dir() else {
            return Ok(Vec::new());
        };
        let mut rows = scan_claude(&home.join(".claude").join("projects"), &since, max_age);
        rows.extend(scan_codex(
            &home.join(".codex").join("sessions"),
            &since,
            max_age,
        ));
        rows.extend(scan_opencode(days));
        rows.extend(scan_antigravity(
            &home.join(".gemini").join("antigravity-cli").join("conversations"),
            &since,
            max_age,
        ));
        rows.sort_by(|a, b| {
            b.day
                .cmp(&a.day)
                .then(a.source.cmp(&b.source))
                .then(a.model.cmp(&b.model))
        });
        Ok(rows)
    })
    .await
    .map_err(|e| format!("Tarea interrumpida: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_generation_reads_usage_model_and_step() {
        fn varint(mut n: u64, out: &mut Vec<u8>) {
            while n >= 0x80 {
                out.push((n as u8) | 0x80);
                n >>= 7;
            }
            out.push(n as u8);
        }
        fn int(field: u64, n: u64, out: &mut Vec<u8>) {
            varint(field << 3, out);
            varint(n, out);
        }
        fn bytes(field: u64, b: &[u8], out: &mut Vec<u8>) {
            varint(field << 3 | 2, out);
            varint(b.len() as u64, out);
            out.extend_from_slice(b);
        }
        let mut usage = Vec::new();
        int(1, 1535, &mut usage);
        int(2, 2385, &mut usage);
        int(3, 69, &mut usage);
        int(5, 16954, &mut usage);
        int(9, 30, &mut usage);
        int(10, 39, &mut usage);
        let mut note = Vec::new();
        bytes(1, b"last_step_index", &mut note);
        bytes(2, b"7", &mut note);
        let mut gen = Vec::new();
        bytes(4, &usage, &mut gen);
        bytes(19, b"gemini-4-neon", &mut gen);
        bytes(20, &note, &mut gen);
        bytes(21, b"Gemini 4 Neon (XHigh)", &mut gen);
        let mut data = Vec::new();
        bytes(1, &gen, &mut data);
        bytes(4, b"e544a095", &mut data);
        let g = parse_agy_generation(&data).unwrap();
        assert_eq!(
            g,
            AgyGeneration { model: "gemini-4-neon".into(), input: 2385, output: 69, cache_read: 16954, cache_write: 0, step: Some(7) }
        );
        let mut ts = Vec::new();
        int(1, 1_795_312_483, &mut ts);
        int(2, 5, &mut ts);
        let mut meta = Vec::new();
        bytes(1, &ts, &mut meta);
        assert_eq!(agy_step_seconds(&meta), Some(1_795_312_483));
        assert!(parse_agy_generation(&[0xff, 0xff]).is_none());
    }

    #[test]
    fn project_paths_have_one_spelling_per_folder() {
        assert_eq!(project_path("file:///d%3A/WEB2/maquina/"), "D:\\WEB2\\maquina");
        assert_eq!(project_path("file:///d:/WEB2/maquina"), "D:\\WEB2\\maquina");
        assert_eq!(project_path("d:\\WEB2\\maquina\\"), "D:\\WEB2\\maquina");
        assert_eq!(project_path("/home/me/app/"), "/home/me/app");
        assert_eq!(project_path("file:///home/me/my%20app"), "/home/me/my app");
    }

    #[test]
    fn activity_buckets_split_by_hour_tool_and_folder() {
        let mut sink = ActivitySink::default();
        let at = Local::now().timestamp_millis();
        sink.add(at, "2000-01-01", "codex", "D:\\a", 10);
        sink.add(at, "2000-01-01", "codex", "d:/a/", 5);
        sink.add(at, "2000-01-01", "claude-code", "D:\\a", 7);
        sink.add(at, "9999-01-01", "codex", "D:\\a", 99); // before `since`
        let mut b: Vec<_> = sink.buckets.into_values().collect();
        b.sort_by(|x, y| x.source.cmp(&y.source));
        assert_eq!(b.len(), 2);
        assert_eq!((b[1].source.as_str(), b[1].project.as_str(), b[1].tokens, b[1].messages), ("codex", "D:\\a", 15, 2));
        assert_eq!(b[0].tokens, 7);
    }

    #[test]
    fn mistral_budget_reads_the_vibe_code_monthly_window() {
        let v: Value = serde_json::from_str(
            r#"{"vibe_budget":{"usage_percentage":5.5,"initial_budget":150.0,"currency":"USD","reset_at":"2026-12-01T00:00:00Z","payg_enabled":false},"api_budget":{"usage_percentage":0.1}}"#,
        )
        .unwrap();
        let limit = parse_mistral_budget(&v).unwrap();
        assert_eq!(limit.used_percent, 5.5);
        assert_eq!(limit.window_minutes, 43_200);
        assert_eq!(limit.label.as_deref(), Some("Vibe Code"));
        assert_eq!(
            limit.resets_at,
            Some(DateTime::parse_from_rfc3339("2026-12-01T00:00:00Z").unwrap().timestamp_millis())
        );
        // no vibe_budget, or a number missing: nothing to show
        assert!(parse_mistral_budget(&serde_json::json!({"api_budget": {}})).is_none());
        assert!(parse_mistral_budget(&serde_json::json!({"vibe_budget": {"initial_budget": 150.0}})).is_none());
    }

    /// Reads this machine's real logs: `cargo test --lib real_logs -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_antigravity_store() {
        let home = home_dir().unwrap();
        let started = std::time::Instant::now();
        let rows = scan_antigravity(&home.join(".gemini").join("antigravity-cli").join("conversations"), "2025-01-01", Duration::from_secs(400 * 86_400));
        let days: std::collections::BTreeSet<_> = rows.iter().map(|r| r.day.clone()).collect();
        let total: u64 = rows.iter().map(|r| r.input + r.output).sum();
        let calls: u64 = rows.iter().map(|r| r.messages).sum();
        println!("{} rows, {} days ({:?} .. {:?}), {calls} calls, {total} tokens in {:?}", rows.len(), days.len(), days.first(), days.last(), started.elapsed());
    }

    #[test]
    #[ignore]
    fn real_activity_week() {
        let started = std::time::Instant::now();
        let rows = tauri::async_runtime::block_on(usage_activity(7)).unwrap();
        let hours: std::collections::BTreeSet<_> = rows.iter().map(|r| (r.day.clone(), r.hour)).collect();
        let mut by_project: HashMap<String, u64> = HashMap::new();
        let mut by_source: HashMap<String, u64> = HashMap::new();
        for r in &rows {
            *by_project.entry(r.project.rsplit(['\\', '/']).next().unwrap_or("").to_string()).or_default() += r.tokens;
            *by_source.entry(r.source.clone()).or_default() += r.tokens;
        }
        let mut p: Vec<_> = by_project.into_iter().collect();
        p.sort_by(|a, b| b.1.cmp(&a.1));
        println!("{} buckets, {} active hours in {:?}; sources {:?}; top folders {:?}", rows.len(), hours.len(), started.elapsed(), by_source, &p[..p.len().min(4)]);
    }

    #[test]
    #[ignore]
    fn real_logs() {
        let started = std::time::Instant::now();
        let rows = tauri::async_runtime::block_on(usage_scan(30)).unwrap();
        let (mut i, mut o, mut cr) = (0u64, 0u64, 0u64);
        for r in &rows {
            i += r.input;
            o += r.output;
            cr += r.cache_read;
        }
        println!(
            "{} rows in {:?}; input {i} output {o} cache_read {cr}",
            rows.len(),
            started.elapsed()
        );
        for r in rows.iter().take(6) {
            println!("{r:?}");
        }
    }

    #[test]
    fn claude_lines_are_parsed_and_noise_is_ignored() {
        let line = r#"{"timestamp":"2026-06-02T12:00:00.000Z","message":{"id":"msg_1","role":"assistant","model":"claude-opus-5-5","usage":{"input_tokens":2,"cache_creation_input_tokens":100,"cache_read_input_tokens":50,"output_tokens":762}}}"#;
        let (id, m) = parse_claude_line(line).unwrap();
        assert_eq!(id, "msg_1");
        assert_eq!(
            (m.input, m.output, m.cache_read, m.cache_write),
            (2, 762, 50, 100)
        );
        assert_eq!(m.model, "claude-opus-5-5");
        assert!(
            parse_claude_line(r#"{"type":"user","message":{"role":"user","content":"hola"}}"#)
                .is_none()
        );
        let synthetic = line.replace("claude-opus-5-5", "<synthetic>");
        assert!(parse_claude_line(&synthetic).is_none());
        assert!(parse_claude_line("not json but has \"output_tokens\"").is_none());
    }

    #[test]
    fn a_message_written_per_block_counts_once_with_its_largest_usage() {
        let dir = std::env::temp_dir().join(format!("maquina-usage-claude-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("proj")).unwrap();
        let mk = |out: u64| {
            format!(
                r#"{{"timestamp":"2026-06-02T12:00:00.000Z","message":{{"id":"m1","role":"assistant","model":"claude-sonnet-5-5","usage":{{"input_tokens":10,"output_tokens":{out}}}}}}}"#
            )
        };
        let other = r#"{"timestamp":"2026-06-02T13:00:00.000Z","message":{"id":"m2","role":"assistant","model":"claude-sonnet-5-5","usage":{"input_tokens":5,"output_tokens":7}}}"#;
        std::fs::write(
            dir.join("proj").join("a.jsonl"),
            format!("{}\n{}\n{}\n", mk(3), mk(30), other),
        )
        .unwrap();
        let rows = scan_claude(&dir, "2000-01-01", Duration::from_secs(3600));
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].output, rows[0].input, rows[0].messages),
            (37, 15, 2)
        );
        assert!(scan_claude(&dir, "2999-01-01", Duration::from_secs(3600)).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn codex_uses_the_growth_of_cumulative_totals_per_model() {
        let dir = std::env::temp_dir().join(format!("maquina-usage-codex-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log = [
            r#"{"timestamp":"2026-06-02T10:00:00.000Z","type":"turn_context","payload":{"model":"gpt-x"}}"#,
            r#"{"timestamp":"2026-06-02T10:00:05.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":100,"reasoning_output_tokens":20}}}}"#,
            r#"{"timestamp":"2026-06-02T10:01:00.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1500,"cached_input_tokens":900,"output_tokens":160,"reasoning_output_tokens":20}}}}"#,
            r#"{"timestamp":"2026-06-02T10:01:30.000Z","type":"event_msg","payload":{"type":"token_count","info":null}}"#,
        ]
        .join("\n");
        std::fs::write(dir.join("rollout.jsonl"), log).unwrap();
        let rows = scan_codex(&dir, "2000-01-01", Duration::from_secs(3600));
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!((r.model.as_str(), r.source.as_str()), ("gpt-x", "codex"));
        // totals: input 1500 (900 cached) -> 600 fresh; output 160 + 20 reasoning
        assert_eq!(
            (r.input, r.cache_read, r.output, r.messages),
            (600, 900, 180, 2)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn codex_windows_count_recent_tokens_and_keep_the_newest_limits() {
        let dir = std::env::temp_dir().join(format!("maquina-usage-win-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let now = Local::now();
        let at = |mins: i64| (now - chrono::Duration::minutes(mins)).to_rfc3339();
        let lines = [
            format!(
                r#"{{"timestamp":"{}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}}},"rate_limits":{{"primary":{{"used_percent":20.0,"window_minutes":300}}}}}}}}"#,
                at(60 * 24 * 2)
            ),
            format!(
                r#"{{"timestamp":"{}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":300,"cached_input_tokens":50,"output_tokens":30}}}},"rate_limits":{{"primary":{{"used_percent":42.5,"window_minutes":300,"resets_in_seconds":600}},"secondary":{{"used_percent":7.0,"window_minutes":10080}}}}}}}}"#,
                at(30)
            ),
            format!(
                r#"{{"timestamp":"{}","type":"event_msg","payload":{{"type":"token_count","info":null,"rate_limits":{{"primary":null}}}}}}"#,
                at(5)
            ),
        ];
        std::fs::write(dir.join("rollout.jsonl"), lines.join("\n")).unwrap();
        let w = codex_windows(&dir, now.timestamp_millis());
        // 110 two days ago; then 150 fresh input + 20 output half an hour ago
        assert_eq!((w.last_7d, w.last_5h), (280, 170));
        let p = w.primary.unwrap();
        assert_eq!((p.used_percent, p.window_minutes), (42.5, 300));
        assert!(p.resets_at.unwrap() > now.timestamp_millis() - 30 * 60_000);
        assert_eq!(w.secondary.unwrap().window_minutes, 10080);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn antigravity_counts_local_prompt_turns_in_both_windows() {
        let home =
            std::env::temp_dir().join(format!("maquina-usage-antigravity-{}", std::process::id()));
        let dir = home.join(".gemini").join("antigravity-cli");
        std::fs::create_dir_all(&dir).unwrap();
        let now = Local::now().timestamp_millis();
        let rows = [
            serde_json::json!({"timestamp": now - 60_000, "conversationId": "a", "display": "hola"}),
            serde_json::json!({"timestamp": now - 2 * 86_400_000, "conversationId": "b", "display": "otra"}),
            serde_json::json!({"timestamp": now - 60_000, "conversationId": "a", "type": "slash_command", "display": "/model"}),
        ];
        std::fs::write(
            dir.join("history.jsonl"),
            rows.iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        let w = antigravity_windows(&home, now);
        assert_eq!((w.last_5h, w.last_7d, w.unit.as_str()), (1, 2, "turns"));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn claude_usage_command_exposes_session_and_weekly_limits() {
        let output = serde_json::json!({
            "result": "Current session: 100% used · resets Nov 4, 9:39pm (America/Denver)\nCurrent week (all models): 9% used · resets Nov 11, 11:59am (America/Denver)"
        });
        let now = DateTime::parse_from_rfc3339("2026-11-04T20:00:00-07:00").unwrap().timestamp_millis();
        let (session, weekly) = parse_claude_limits(&output.to_string(), now).unwrap();
        assert_eq!((session.used_percent, session.window_minutes), (100.0, 300));
        assert_eq!((weekly.used_percent, weekly.window_minutes), (9.0, 10_080));
        assert_eq!(session.resets_at, Some(DateTime::parse_from_rfc3339("2026-11-04T21:39:00-07:00").unwrap().timestamp_millis()));
        assert_eq!(weekly.resets_at, Some(DateTime::parse_from_rfc3339("2026-11-11T11:59:00-07:00").unwrap().timestamp_millis()));
    }

    #[test]
    fn antigravity_usage_command_uses_the_most_consumed_bucket_per_window() {
        let output = serde_json::json!({
            "command": { "data": { "groups": [
                { "name": "Gemini Models", "buckets": [
                    { "window": "weekly", "remaining_fraction": 0.85, "reset_time": "2026-11-06T04:50:32Z" },
                    { "window": "5h", "remaining_fraction": 0.94, "reset_time": "2026-11-05T04:43:05Z" }
                ]},
                { "name": "Claude and GPT models", "buckets": [
                    { "window": "weekly", "remaining_fraction": 0.70, "reset_time": "2026-11-08T04:33:02Z" },
                    { "window": "5h", "remaining_fraction": 0.45, "reset_time": "2026-11-05T06:01:57Z" }
                ]}
            ]}}
        });
        let (session, weekly) = parse_antigravity_limits(&output).unwrap();
        assert!((session.used_percent - 55.0).abs() < 0.001);
        assert!((weekly.used_percent - 30.0).abs() < 0.001);
        assert_eq!(session.label.as_deref(), Some("Claude and GPT models"));
        assert_eq!(weekly.label.as_deref(), Some("Claude and GPT models"));
    }

    #[test]
    fn opencode_usage_api_exposes_rolling_and_weekly_limits() {
        let output = serde_json::json!({ "data": { "go": {
            "rolling": { "percent": 23.5, "limited": true, "resetsAt": 1_800_000_000_000_i64 },
            "weekly": { "percent": 61.0, "limited": true, "resetsAt": 1_800_100_000_000_i64 },
            "monthly": { "percent": 72.0, "limited": true, "resetsAt": 1_801_000_000_000_i64 }
        }}});
        let (session, weekly) = parse_opencode_limits(&output).unwrap();
        assert_eq!((session.used_percent, session.window_minutes), (23.5, 300));
        assert_eq!((weekly.used_percent, weekly.window_minutes), (61.0, 10_080));
    }

    #[test]
    fn codex_app_server_limits_are_read_in_milliseconds() {
        let limits = serde_json::json!({
            "primary": { "usedPercent": 12.0, "windowDurationMins": 300, "resetsAt": 1_800_000_000_i64 },
            "secondary": { "usedPercent": 40.5, "windowDurationMins": 10080, "resetsAt": null },
            "planType": "plus"
        });
        let p = codex_live_limit(&limits["primary"]).unwrap();
        assert_eq!((p.used_percent, p.window_minutes, p.resets_at), (12.0, 300, Some(1_800_000_000_000)));
        let s = codex_live_limit(&limits["secondary"]).unwrap();
        assert_eq!((s.used_percent, s.window_minutes, s.resets_at), (40.5, 10_080, None));
        assert!(codex_live_limit(&Value::Null).is_none());
    }

    #[test]
    #[ignore = "starts the installed Codex app server and asks the account limits"]
    fn local_codex_limits_are_readable_without_a_session() {
        let live = codex_live_limits();
        println!("Codex: {live:?}");
        assert!(live.is_some());
    }

    #[test]
    #[ignore = "reads the installed OpenCode CLI and its local database"]
    fn local_opencode_stats_are_readable() {
        let w = opencode_windows(Local::now().timestamp_millis());
        println!("OpenCode today={} seven_days={}", w.last_5h, w.last_7d);
        assert_eq!((w.source.as_str(), w.unit.as_str()), ("opencode", "tokens"));
        assert!(w.last_7d >= w.last_5h);
    }

    #[test]
    #[ignore = "queries the installed CLIs' read-only usage commands"]
    fn local_subscription_limits_are_readable() {
        let home = home_dir().unwrap();
        let now = Local::now().timestamp_millis();
        let claude = claude_windows(&home.join(".claude").join("projects"), now);
        let antigravity = antigravity_windows(&home, now);
        println!("Claude: {:?} / {:?}", claude.primary, claude.secondary);
        println!(
            "Antigravity: {:?} / {:?}",
            antigravity.primary, antigravity.secondary
        );
        assert!(claude.primary.is_some() && claude.secondary.is_some());
        assert!(antigravity.primary.is_some() && antigravity.secondary.is_some());
    }

    #[test]
    fn claude_log_folders_are_named_after_the_project() {
        assert_eq!(claude_project_dir("D:\\WEB2\\maquina"), "D--WEB2-maquina");
        assert_eq!(claude_project_dir("C:\\Users\\a.b\\mi proyecto\\"), "C--Users-a-b-mi-proyecto");
    }

    #[test]
    fn the_usage_of_a_turn_is_read_from_the_agents_logs() {
        let root = std::env::temp_dir().join(format!("maquina-usage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let cwd = "D:\\proyecto\\demo";
        // Claude: two messages inside the turn (one written twice with growing counters), one before it
        let claude_dir = root.join("claude").join(claude_project_dir(cwd));
        std::fs::create_dir_all(&claude_dir).unwrap();
        let msg = |id: &str, at: &str, out: u64| {
            format!(
                r#"{{"timestamp":"{at}","message":{{"id":"{id}","role":"assistant","model":"claude-test","usage":{{"input_tokens":10,"output_tokens":{out},"cache_read_input_tokens":100,"cache_creation_input_tokens":5}}}}}}"#
            )
        };
        let lines = [
            msg("m0", "2026-11-20T09:00:00Z", 999),
            msg("m1", "2026-11-20T10:00:01Z", 3),
            msg("m1", "2026-11-20T10:00:02Z", 30),
            msg("m2", "2026-11-20T10:01:00Z", 20),
        ];
        std::fs::write(claude_dir.join("s.jsonl"), lines.join("\n")).unwrap();
        let from = ts_ms("2026-11-20T10:00:00Z").unwrap();
        let to = ts_ms("2026-11-20T10:02:00Z").unwrap();
        let rows = claude_between(&root.join("claude"), cwd, from, to);
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].output, rows[0].input, rows[0].cache_read, rows[0].messages), (50, 20, 200, 2));

        // Codex: running totals; only the growth inside the turn of the session started in this folder counts
        let codex_dir = root.join("codex").join("2026").join("11").join("20");
        std::fs::create_dir_all(&codex_dir).unwrap();
        let tok = |at: &str, input: u64, cached: u64, out: u64| {
            format!(
                r#"{{"timestamp":"{at}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{input},"cached_input_tokens":{cached},"output_tokens":{out},"reasoning_output_tokens":0}}}}}}}}"#
            )
        };
        let session = [
            r#"{"timestamp":"2026-11-20T09:59:00Z","type":"session_meta","payload":{"cwd":"d:/proyecto/demo/","model":"gpt-test"}}"#.to_string(),
            tok("2026-11-20T09:59:30Z", 100, 0, 10),
            tok("2026-11-20T10:00:30Z", 300, 50, 40),
            tok("2026-11-20T10:01:30Z", 500, 150, 70),
        ];
        std::fs::write(codex_dir.join("rollout-a.jsonl"), session.join("\n")).unwrap();
        let other = [
            r#"{"timestamp":"2026-11-20T09:59:00Z","type":"session_meta","payload":{"cwd":"D:\\otro"}}"#.to_string(),
            tok("2026-11-20T10:00:30Z", 9000, 0, 900),
        ];
        std::fs::write(codex_dir.join("rollout-b.jsonl"), other.join("\n")).unwrap();
        let rows = codex_between(&root.join("codex"), cwd, from, to);
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!(r.model, "gpt-test");
        // growth 200 input (50 cached) + 200 input (100 cached), 30 + 30 output
        assert_eq!((r.input, r.cache_read, r.output, r.messages), (250, 150, 60, 2));
        let _ = std::fs::remove_dir_all(&root);
    }
}
