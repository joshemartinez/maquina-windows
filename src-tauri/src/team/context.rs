//! How full each conversation's context is, from the token counts the CLIs and providers report after a turn. A count
//! belongs to the session it was measured in: once the conversation is compacted or starts afresh it no longer shows.

use super::store::{now_ms, Paths, Profile};
use super::{lane, Team};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ContextUse {
    /// The session the count was measured in (none for API bots, which keep no session)
    pub session: Option<String>,
    pub tokens: u64,
    pub at: u64,
    /// The window the CLI reported for the model in that turn, when it says
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<u64>,
}

fn file(paths: &Paths) -> std::path::PathBuf {
    paths.root.join("context.json")
}

pub(super) fn load(paths: &Paths) -> HashMap<String, ContextUse> {
    std::fs::read(file(paths)).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
}

/// The model's context window: what the model catalog says (OpenCode's models.dev cache and the user's OpenCode
/// config), else a rough table; 0 when it cannot be known (a local model or a custom endpoint).
pub fn window(p: &Profile) -> u64 {
    let m = p.model.to_lowercase();
    if m.contains("[1m]") || m.ends_with("-1m") {
        return 1_000_000;
    }
    let provider = if p.connection == "api" { p.provider.as_str() } else { "" };
    if let Some(w) = catalog::lookup(provider, p.model.trim()) {
        return w;
    }
    table(p, &m)
}

fn table(p: &Profile, m: &str) -> u64 {
    let by_model = |m: &str| -> Option<u64> {
        if m.contains("claude") || m.contains("sonnet") || m.contains("opus") || m.contains("haiku") {
            Some(200_000)
        } else if m.contains("gemini") {
            Some(1_000_000)
        } else if m.contains("gpt-5") || m.contains("codex") {
            Some(400_000)
        } else if m.contains("gpt-4.1") {
            Some(1_000_000)
        } else if m.contains("deepseek") {
            Some(128_000)
        } else {
            None
        }
    };
    if p.connection == "api" {
        return match p.provider.as_str() {
            "anthropic" => 200_000,
            "gemini" => 1_000_000,
            "deepseek" => 128_000,
            "openai" | "openrouter" | "opencode" => by_model(m).unwrap_or(128_000),
            _ => 0,
        };
    }
    match p.cli.as_str() {
        "claude" => 200_000,
        "codex" => 400_000,
        "gemini" | "antigravity" => 1_000_000,
        _ => by_model(m).unwrap_or(200_000),
    }
}

/// Context limits and reasoning levels from the model catalogs on this machine, read at most once a minute.
pub mod catalog {
    use serde_json::Value;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    /// provider -> model id -> value
    pub type Catalog<T> = HashMap<String, HashMap<String, T>>;
    pub type Limits = Catalog<u64>;
    pub type Efforts = Catalog<Vec<String>>;
    struct Loaded {
        at: Instant,
        limits: Limits,
        efforts: Efforts,
    }
    static CACHE: Mutex<Option<Loaded>> = Mutex::new(None);

    fn home() -> Option<PathBuf> {
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
    }

    /// `{provider: {models: {id: {limit: {context}, reasoning_options}}}}`, the shape of both models.dev and OpenCode's
    /// `provider` config
    fn add(limits: &mut Limits, efforts: &mut Efforts, providers: &Value) {
        for (prov, v) in providers.as_object().into_iter().flatten() {
            for (id, model) in v["models"].as_object().into_iter().flatten() {
                let (prov, id) = (prov.to_lowercase(), id.to_lowercase());
                if let Some(c) = model["limit"]["context"].as_u64().filter(|c| *c > 0) {
                    limits.entry(prov.clone()).or_default().insert(id.clone(), c);
                }
                let levels: Vec<String> = model["reasoning_options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|o| o["type"] == "effort")
                    .flat_map(|o| o["values"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string))
                    .collect();
                if !levels.is_empty() {
                    efforts.entry(prov).or_default().insert(id, levels);
                }
            }
        }
    }

    /// Drops `//` and `/* */` comments outside strings, enough for opencode.jsonc
    pub(super) fn strip_comments(s: &str) -> String {
        let (mut out, mut chars, mut in_str) = (String::with_capacity(s.len()), s.chars().peekable(), false);
        while let Some(c) = chars.next() {
            if in_str {
                out.push(c);
                if c == '\\' {
                    if let Some(n) = chars.next() {
                        out.push(n);
                    }
                } else if c == '"' {
                    in_str = false;
                }
            } else if c == '"' {
                in_str = true;
                out.push(c);
            } else if c == '/' && chars.peek() == Some(&'/') {
                while chars.peek().is_some_and(|n| *n != '\n') {
                    chars.next();
                }
            } else if c == '/' && chars.peek() == Some(&'*') {
                chars.next();
                let mut prev = ' ';
                for n in chars.by_ref() {
                    if prev == '*' && n == '/' {
                        break;
                    }
                    prev = n;
                }
            } else {
                out.push(c);
            }
        }
        out
    }

    fn read(path: PathBuf) -> Option<Value> {
        let raw = std::fs::read_to_string(path).ok()?;
        serde_json::from_str(&raw).ok().or_else(|| serde_json::from_str(&strip_comments(&raw)).ok())
    }

    fn load() -> (Limits, Efforts) {
        let (mut limits, mut efforts) = (Limits::new(), Efforts::new());
        let Some(home) = home() else { return (limits, efforts) };
        if let Some(v) = read(home.join(".cache").join("opencode").join("models.json")) {
            add(&mut limits, &mut efforts, &v);
        }
        // the user's own provider entries win over the public catalog
        for name in ["opencode.json", "opencode.jsonc"] {
            if let Some(v) = read(home.join(".config").join("opencode").join(name)) {
                add(&mut limits, &mut efforts, &v["provider"]);
            }
        }
        (limits, efforts)
    }

    fn with<R>(f: impl FnOnce(&Loaded) -> R) -> Option<R> {
        let mut guard = CACHE.lock().ok()?;
        if guard.as_ref().map_or(true, |l| l.at.elapsed() > Duration::from_secs(60)) {
            let (limits, efforts) = load();
            *guard = Some(Loaded { at: Instant::now(), limits, efforts });
        }
        guard.as_ref().map(f)
    }

    /// `provider` names the API provider; for CLI bots the model may carry it as `provider/model`.
    pub fn lookup(provider: &str, model: &str) -> Option<u64> {
        if model.is_empty() {
            return None;
        }
        with(|l| find(&l.limits, provider, model)).flatten()
    }

    /// The reasoning efforts a model accepts (OpenCode variants), in the catalog's order; empty when unknown.
    pub fn efforts(provider: &str, model: &str) -> Vec<String> {
        if model.is_empty() {
            return vec![];
        }
        with(|l| find_efforts(&l.efforts, provider, model)).unwrap_or_default()
    }

    pub fn find(limits: &Limits, provider: &str, model: &str) -> Option<u64> {
        // the same model served elsewhere: its largest listed window (some resellers cap it)
        resolve(limits, provider, model, |found| found.into_iter().copied().max())
    }

    pub fn find_efforts(efforts: &Efforts, provider: &str, model: &str) -> Vec<String> {
        // served elsewhere: only the levels every one of them accepts
        resolve(efforts, provider, model, |found| {
            let (first, rest) = found.split_first()?;
            let common: Vec<String> = first.iter().filter(|e| rest.iter().all(|r| r.contains(e))).cloned().collect();
            (!common.is_empty()).then_some(common)
        })
        .unwrap_or_default()
    }

    /// The provider's own entry, else the same id at other providers (combined), else the undated id.
    fn resolve<T: Clone>(map: &Catalog<T>, provider: &str, model: &str, combine: impl Fn(Vec<&T>) -> Option<T>) -> Option<T> {
        let model = model.to_lowercase();
        let (prov, id) = match model.split_once('/') {
            Some((p, id)) if provider.is_empty() && map.contains_key(p) => (p.to_string(), id.to_string()),
            _ => (provider.to_lowercase(), model.clone()),
        };
        if let Some(v) = map.get(&prov).and_then(|m| m.get(&id)) {
            return Some(v.clone());
        }
        let bare = id.rsplit('/').next().unwrap_or(&id).to_string();
        let anywhere = |key: &str| {
            let found: Vec<&T> = map.values().filter_map(|m| m.get(key)).collect();
            if found.is_empty() { None } else { combine(found) }
        };
        anywhere(&id).or_else(|| anywhere(&bare)).or_else(|| {
            // a dated snapshot (`-1017`, `-20251017`, `-2025-10-17`) the catalog lists only undated
            let undated = undated(&bare);
            (undated != bare).then(|| map.get(&prov).and_then(|m| m.get(undated)).cloned().or_else(|| anywhere(undated))).flatten()
        })
    }

    fn undated(id: &str) -> &str {
        let mut s = id;
        // up to three numeric parts: -2025-10-17
        for _ in 0..3 {
            match s.rsplit_once('-') {
                Some((head, tail)) if !head.is_empty() && tail.len() >= 2 && tail.chars().all(|c| c.is_ascii_digit()) => s = head,
                _ => break,
            }
        }
        s
    }
}

impl Team {
    /// Keeps the context size a turn reported for its conversation, with the window when the CLI said it.
    pub(super) fn record_context(&self, agent: &str, thread: &str, session: Option<String>, tokens: u64, window: u64) {
        let mut d = self.data.lock();
        d.context.insert(lane(agent, thread), ContextUse { session, tokens, at: now_ms(), window: (window > 0).then_some(window) });
        if let Ok(raw) = serde_json::to_vec(&d.context) {
            let _ = super::store::write_atomic(&file(&self.paths), &raw);
        }
    }

    /// lane -> {tokens, window} for the conversations whose current session the count was measured in.
    pub fn context_use(&self) -> Value {
        let d = self.data.lock();
        let mut out = Map::new();
        for (key, c) in &d.context {
            let (agent, thread) = super::parse_caller(key);
            let Some(p) = d.profiles.iter().find(|p| p.id == agent) else { continue };
            let current = if thread.is_empty() {
                p.session_id.clone()
            } else {
                match d.threads.get(agent).and_then(|l| l.iter().find(|t| t.id == thread)) {
                    Some(t) => t.session_id.clone(),
                    None => continue,
                }
            };
            if current == c.session {
                out.insert(key.clone(), json!({ "tokens": c.tokens, "window": c.window.unwrap_or_else(|| window(p)) }));
            }
        }
        Value::Object(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_follow_the_cli_and_the_model() {
        let p = |connection: &str, cli: &str, provider: &str, model: &str| Profile {
            connection: connection.into(),
            cli: cli.into(),
            provider: provider.into(),
            model: model.into(),
            ..Profile::default()
        };
        let m = |p: &Profile| table(p, &p.model.to_lowercase());
        assert_eq!(m(&p("cli", "claude", "", "default")), 200_000);
        assert_eq!(window(&p("cli", "claude", "", "sonnet[1m]")), 1_000_000);
        assert_eq!(m(&p("cli", "opencode", "", "google/gemini-2.5-pro")), 1_000_000);
        assert_eq!(m(&p("api", "", "openai", "gpt-5")), 400_000);
        assert_eq!(m(&p("api", "", "ollama", "llama3")), 0);
    }

    #[test]
    fn the_catalog_knows_each_providers_window() {
        let limits: catalog::Limits = [
            ("mistral".to_string(), [("deepseek-v4-1-flash-1017".to_string(), 1_000_000)].into()),
            ("engy".to_string(), [("deepseek-v4.1-flash".to_string(), 327_680)].into()),
            ("empiriolabs".to_string(), [("deepseek-v4.1-flash".to_string(), 1_000_000)].into()),
            ("anthropic".to_string(), [("claude-opus-5-5".to_string(), 1_000_000)].into()),
        ]
        .into();
        assert_eq!(catalog::find(&limits, "", "mistral/deepseek-v4-1-flash-1017"), Some(1_000_000));
        assert_eq!(catalog::find(&limits, "anthropic", "claude-opus-5-5"), Some(1_000_000));
        // a provider that does not list it: the model served elsewhere
        assert_eq!(catalog::find(&limits, "", "zen/deepseek-v4.1-flash"), Some(1_000_000));
        assert_eq!(catalog::find(&limits, "", "unknown-model"), None);
        // a dated snapshot the catalog lists without the date
        assert_eq!(catalog::find(&limits, "", "venice/deepseek-v4.1-flash-1017"), Some(1_000_000));
        assert_eq!(catalog::find(&limits, "anthropic", "claude-opus-5-5-20261017"), Some(1_000_000));

        let v = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let efforts: catalog::Efforts = [
            ("anthropic".to_string(), [("claude-opus-5-5".to_string(), v(&["low", "medium", "high", "xhigh", "max"]))].into()),
            ("venice".to_string(), [("deepseek-v4-1-flash".to_string(), v(&["none", "low", "high", "max"]))].into()),
            ("kenari".to_string(), [("deepseek-v4-1-flash".to_string(), v(&["low", "high", "max"]))].into()),
        ]
        .into();
        assert_eq!(catalog::find_efforts(&efforts, "", "anthropic/claude-opus-5-5"), v(&["low", "medium", "high", "xhigh", "max"]));
        // served by several providers: what they all accept
        assert_eq!(catalog::find_efforts(&efforts, "", "mistral/deepseek-v4-1-flash-1017"), v(&["low", "high", "max"]));
        assert!(catalog::find_efforts(&efforts, "", "nobody/unknown").is_empty());
    }

    #[test]
    fn jsonc_comments_are_dropped_but_strings_kept() {
        let raw = "{\n // note\n \"url\": \"https://x.dev/a\", /* block */ \"n\": 1\n}";
        let v: Value = serde_json::from_str(&catalog::strip_comments(raw)).unwrap();
        assert_eq!(v["url"], "https://x.dev/a");
        assert_eq!(v["n"], 1);
    }

    #[test]
    fn a_reported_window_is_kept_and_old_files_still_load() {
        let old: HashMap<String, ContextUse> = serde_json::from_str(r#"{"a/main":{"session":"s","tokens":5,"at":1}}"#).unwrap();
        assert_eq!(old["a/main"].window, None);
    }
}
