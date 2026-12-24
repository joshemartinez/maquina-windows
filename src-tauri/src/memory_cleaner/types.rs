//! Data the memory cleaner passes between the operating-system layer, the elevated helper and the window.

use serde::{Deserialize, Serialize};

/// How the machine's memory is split right now, in bytes. `None` where the system does not say.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub total: u64,
    /// free + standby: what programs can get without anything being written to disk
    pub available: u64,
    /// free and zeroed pages, really empty
    pub free: Option<u64>,
    /// cache of files and of trimmed programs, reusable at once
    pub standby: Option<u64>,
    /// changed pages that must be written to disk before they can be reused
    pub modified: Option<u64>,
    /// held by the memory compression store
    pub compressed: Option<u64>,
    pub commit_used: u64,
    pub commit_limit: u64,
    /// system file cache working set
    pub file_cache: Option<u64>,
}

impl Snapshot {
    /// What the widget shows as RAM in use.
    pub fn used(&self) -> u64 {
        self.total.saturating_sub(self.available)
    }

    pub fn used_pct(&self) -> f64 {
        if self.total == 0 {
            0.0
        } else {
            self.used() as f64 * 100.0 / self.total as f64
        }
    }

    pub fn commit_pct(&self) -> f64 {
        if self.commit_limit == 0 {
            0.0
        } else {
            self.commit_used as f64 * 100.0 / self.commit_limit as f64
        }
    }
}

/// What one step of a cleaning did.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StepResult {
    pub step: String,
    pub ok: bool,
    /// not attempted (needs administrator rights, or the system lacks it)
    pub skipped: bool,
    pub detail: Option<String>,
    /// bytes the step reports (working sets trimmed, file cache released)
    pub bytes: Option<u64>,
    /// how many processes or pages it touched
    pub count: Option<u64>,
}

impl StepResult {
    pub fn done(step: &str, bytes: Option<u64>, count: Option<u64>, detail: Option<String>) -> Self {
        StepResult { step: step.into(), ok: true, skipped: false, detail, bytes, count }
    }

    pub fn failed(step: &str, detail: impl Into<String>) -> Self {
        StepResult { step: step.into(), ok: false, skipped: false, detail: Some(detail.into()), bytes: None, count: None }
    }

    pub fn skipped(step: &str, detail: impl Into<String>) -> Self {
        StepResult { step: step.into(), ok: false, skipped: true, detail: Some(detail.into()), bytes: None, count: None }
    }
}

/// The steps an executor ran, with the processes it trimmed.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Execution {
    pub results: Vec<StepResult>,
    /// the processes whose working set was really emptied (not the ones it had no access to)
    #[serde(default)]
    pub trimmed: Vec<u32>,
}

/// Message the window sends to the elevated helper (one JSON line).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AgentRequest {
    pub token: String,
    /// "ping", "run", "close_cleaners" or "quit"
    pub op: String,
    #[serde(default)]
    pub steps: Vec<String>,
    #[serde(default)]
    pub pids: Vec<u32>,
    /// «startup_set»: the entry's id and "1" or "0"
    #[serde(default)]
    pub args: Vec<String>,
}

/// The helper's answer (one JSON line).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AgentReply {
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub execution: Option<Execution>,
    /// which privileges the helper holds
    #[serde(default)]
    pub privileges: Vec<String>,
    /// «close_cleaners»: the cleaners it closed, by name
    #[serde(default)]
    pub closed: Vec<String>,
}

/// Where the helper listens; written by the helper next to the app data.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AgentInfo {
    pub port: u16,
    pub token: String,
    pub pid: u32,
}
