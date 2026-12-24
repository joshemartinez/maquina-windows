//! The bots' schedule as a calendar: the coming runs of every active routine and scheduled workflow, as an iCalendar
//! file. It can be saved to Downloads (to import anywhere) or followed at `/calendar/<token>.ics` on Maquina's local
//! server by a calendar app on this computer, which then refreshes it by itself.

use super::routines::{next_run, Schedule};
use super::store::{now_ms, write_atomic};
use super::Team;
use serde::{Deserialize, Serialize};

/// How far ahead the calendar looks
const HORIZON_MS: u64 = 14 * 24 * 60 * 60 * 1000;
const PER_ITEM: usize = 60;
const TOTAL: usize = 2000;
/// Each run shows as a short event
const EVENT_MS: u64 = 15 * 60 * 1000;

#[derive(Serialize, Deserialize, Default)]
struct CalendarFile {
    token: String,
}

/// Text as an iCalendar value: escaped, on one logical line.
fn esc(s: &str) -> String {
    s.replace('\\', "\\\\").replace(';', "\\;").replace(',', "\\,").replace("\r\n", "\\n").replace(['\n', '\r'], "\\n")
}

/// Lines longer than 75 bytes continue on the next one, starting with a space.
fn fold(line: &str) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in line.chars() {
        let n = c.len_utf8();
        if used + n > 75 {
            out.push_str("\r\n ");
            used = 1;
        }
        out.push(c);
        used += n;
    }
    out.push_str("\r\n");
    out
}

fn stamp(ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64).map(|d| d.format("%Y%m%dT%H%M%SZ").to_string()).unwrap_or_default()
}

/// The runs of a schedule from `first` until `until`.
fn occurrences(schedule: &Schedule, first: Option<u64>, until: u64) -> Vec<u64> {
    let mut out = vec![];
    let mut t = first;
    while let Some(at) = t {
        if at > until || out.len() >= PER_ITEM {
            break;
        }
        out.push(at);
        t = next_run(schedule, at).filter(|n| *n > at);
    }
    out
}

/// (uid prefix, title, description, schedule, next run) of everything that runs by the clock.
type Item = (String, String, String, Schedule, Option<u64>);

pub(super) fn ics(items: &[Item], now: u64) -> String {
    let mut s = String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Maquina//Bots//ES\r\nCALSCALE:GREGORIAN\r\nMETHOD:PUBLISH\r\n");
    s.push_str(&fold("X-WR-CALNAME:Maquina · rutinas de los bots"));
    let mut count = 0;
    'all: for (uid, title, desc, schedule, first) in items {
        for at in occurrences(schedule, *first, now + HORIZON_MS) {
            if count >= TOTAL {
                break 'all;
            }
            count += 1;
            s.push_str("BEGIN:VEVENT\r\n");
            s.push_str(&fold(&format!("UID:{uid}-{at}@maquina")));
            s.push_str(&format!("DTSTAMP:{}\r\nDTSTART:{}\r\nDTEND:{}\r\n", stamp(now), stamp(at), stamp(at + EVENT_MS)));
            s.push_str(&fold(&format!("SUMMARY:{}", esc(title))));
            if !desc.is_empty() {
                s.push_str(&fold(&format!("DESCRIPTION:{}", esc(desc))));
            }
            s.push_str("END:VEVENT\r\n");
        }
    }
    s.push_str("END:VCALENDAR\r\n");
    s
}

impl Team {
    fn calendar_items(&self) -> Vec<Item> {
        let d = self.data.lock();
        let name = |kind: &str, id: &str| -> String {
            if kind == "channel" {
                d.channels.iter().find(|c| c.id == id).map(|c| format!("#{}", c.name)).unwrap_or_else(|| id.to_string())
            } else {
                d.profiles.iter().find(|p| p.id == id).map(|p| p.name.clone()).unwrap_or_else(|| id.to_string())
            }
        };
        let mut items: Vec<Item> = d
            .routines
            .list
            .iter()
            .filter(|r| !r.paused && r.next_run.is_some())
            .map(|r| {
                let desc: String = r.instruction.chars().take(500).collect();
                (format!("routine-{}", r.id), format!("{} · {}", r.name, name(&r.owner_kind, &r.owner)), desc, r.schedule.clone(), r.next_run)
            })
            .collect();
        items.extend(d.workflows.list.iter().filter(|w| !w.paused && w.published.is_some() && w.next_run.is_some()).map(|w| {
            (format!("workflow-{}", w.id), format!("Workflow · {}", w.name), String::new(), w.schedule.clone(), w.next_run)
        }));
        items
    }

    /// The calendar of the coming runs.
    pub fn calendar_ics(&self) -> String {
        ics(&self.calendar_items(), now_ms())
    }

    /// The secret in the address of the calendar feed, made the first time it is asked for.
    pub fn calendar_token(&self) -> Result<String, String> {
        let path = self.paths.root.join("calendar.json");
        if let Some(f) = std::fs::read(&path).ok().and_then(|raw| serde_json::from_slice::<CalendarFile>(&raw).ok()) {
            if !f.token.is_empty() {
                return Ok(f.token);
            }
        }
        let token = super::new_token();
        write_atomic(&path, &serde_json::to_vec(&CalendarFile { token: token.clone() }).map_err(|e| e.to_string())?)?;
        Ok(token)
    }

    /// The feed for a GET on `/calendar/<token>.ics`; None when the token is not the calendar's.
    pub fn calendar_feed(&self, token: &str) -> Option<String> {
        let mine = self.calendar_token().ok()?;
        (!token.is_empty() && token == mine).then(|| self.calendar_ics())
    }

    /// Saves the calendar as a file in `dir`; returns its path.
    pub fn calendar_export_to(&self, dir: &std::path::Path) -> Result<String, String> {
        let path = dir.join("maquina-rutinas.ics");
        std::fs::write(&path, self.calendar_ics()).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_lists_the_coming_runs() {
        let now = 1_800_000_000_000;
        let items: Vec<Item> = vec![
            ("routine-a".into(), "Resumen, diario; con \\ raro".into(), "línea 1\nlínea 2".into(), Schedule::Interval { minutes: 60 * 24 }, Some(now + 1000)),
            ("routine-b".into(), "Cada minuto".into(), String::new(), Schedule::Interval { minutes: 1 }, Some(now + 1000)),
            ("routine-c".into(), "Una vez".into(), String::new(), Schedule::Once { at: now + 5000 }, Some(now + 5000)),
            ("routine-d".into(), "Lejos".into(), String::new(), Schedule::Once { at: now + HORIZON_MS + 1 }, Some(now + HORIZON_MS + 1)),
        ];
        let s = ics(&items, now);
        assert!(s.starts_with("BEGIN:VCALENDAR\r\n") && s.ends_with("END:VCALENDAR\r\n"));
        assert_eq!(s.matches("UID:routine-a-").count(), 14);
        assert_eq!(s.matches("UID:routine-b-").count(), PER_ITEM);
        assert_eq!(s.matches("UID:routine-c-").count(), 1);
        assert_eq!(s.matches("UID:routine-d-").count(), 0);
        assert!(s.contains("SUMMARY:Resumen\\, diario\\; con \\\\ raro"));
        assert!(s.contains("DESCRIPTION:línea 1\\nlínea 2"));
        assert!(s.lines().all(|l| l.len() <= 75), "folded");
        assert!(s.contains(&format!("DTSTART:{}", stamp(now + 1000))));
    }
}
