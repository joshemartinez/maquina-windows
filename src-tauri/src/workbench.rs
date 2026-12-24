//! The terminal's project panel: the list of a project's files (quick open), search and replace across them, and a
//! watcher that tells the interface when files change on disk (an agent writing, a `git checkout`…).
//! Every walk honours `.gitignore`, also outside a repository, and never enters `.git` or `node_modules`.

use ignore::{overrides::OverrideBuilder, WalkBuilder, WalkState};
use parking_lot::Mutex;
use regex::{NoExpand, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const MAX_LISTED_FILES: usize = 60_000;
const MAX_SEARCHED_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 600;
const DEFAULT_MAX_MATCHES: usize = 3_000;

/// Folders no project panel wants to walk, even when no .gitignore names them.
fn skipped_dir(name: &str) -> bool {
    matches!(name, ".git" | "node_modules")
}

fn walker(root: &Path, overrides: Option<ignore::overrides::Override>) -> WalkBuilder {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .ignore(true)
        .parents(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| !(entry.file_type().map(|t| t.is_dir()).unwrap_or(false) && skipped_dir(&entry.file_name().to_string_lossy())));
    if let Some(overrides) = overrides {
        builder.overrides(overrides);
    }
    builder
}

/// `root/a/b.ts` → `a/b.ts`, always with forward slashes.
fn relative(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let text = rel.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join("/");
    if text.is_empty() { None } else { Some(text) }
}

/// A path given by the interface, relative to `root`, that must stay inside it.
fn inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() || rel_path.components().any(|c| matches!(c, Component::ParentDir | Component::Prefix(_) | Component::RootDir)) {
        return Err(format!("Ruta fuera del proyecto: {rel}"));
    }
    Ok(root.join(rel_path))
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|b| *b == 0)
}

fn project_root(root: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(root.trim());
    if root.trim().is_empty() || !path.is_dir() {
        return Err(format!("La carpeta '{root}' no existe"));
    }
    Ok(path)
}

#[derive(Serialize)]
pub struct ProjectFiles {
    pub files: Vec<String>,
    pub truncated: bool,
}

/// Every file of a project (relative paths), for "go to file".
#[tauri::command]
pub async fn wb_list_files(root: String) -> Result<ProjectFiles, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = project_root(&root)?;
        let files = Arc::new(Mutex::new(Vec::new()));
        let full = Arc::new(AtomicBool::new(false));
        walker(&root, None).build_parallel().run(|| {
            let files = files.clone();
            let full = full.clone();
            let root = root.clone();
            Box::new(move |entry| {
                let Ok(entry) = entry else { return WalkState::Continue };
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    return WalkState::Continue;
                }
                let Some(rel) = relative(&root, entry.path()) else { return WalkState::Continue };
                let mut list = files.lock();
                if list.len() >= MAX_LISTED_FILES {
                    full.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                list.push(rel);
                WalkState::Continue
            })
        });
        let mut files = Arc::try_unwrap(files).map(|m| m.into_inner()).unwrap_or_default();
        files.sort_unstable();
        Ok(ProjectFiles { files, truncated: full.load(Ordering::Relaxed) })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    pub root: String,
    pub query: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    /// Comma-separated globs: only files that match one of them (`src/**, *.ts`)
    #[serde(default)]
    pub include: String,
    /// Comma-separated globs left out (`*.test.ts, dist`)
    #[serde(default)]
    pub exclude: String,
    #[serde(default)]
    pub max_matches: Option<usize>,
}

#[derive(Serialize, Clone)]
pub struct LineMatch {
    /// 1-based
    pub line: usize,
    pub text: String,
    /// [start, end) in UTF-16 units of `text`, as JavaScript counts them
    pub ranges: Vec<(usize, usize)>,
}

#[derive(Serialize, Clone)]
pub struct FileMatches {
    pub path: String,
    pub matches: Vec<LineMatch>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults {
    pub files: Vec<FileMatches>,
    pub total: usize,
    pub truncated: bool,
    pub searched_files: usize,
}

pub(crate) fn build_regex(query: &str, regex: bool, case_sensitive: bool, whole_word: bool) -> Result<Regex, String> {
    if query.is_empty() {
        return Err("Escribe algo para buscar".to_string());
    }
    let pattern = if regex { query.to_string() } else { regex::escape(query) };
    let pattern = if whole_word { format!(r"\b(?:{pattern})\b") } else { pattern };
    RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .multi_line(true)
        .crlf(true)
        .size_limit(8 * 1024 * 1024)
        .build()
        .map_err(|e| format!("Expresión no válida: {e}"))
}

fn globs(root: &Path, include: &str, exclude: &str) -> Result<Option<ignore::overrides::Override>, String> {
    let split = |text: &str| text.split(',').map(|g| g.trim().to_string()).filter(|g| !g.is_empty()).collect::<Vec<_>>();
    let (inc, exc) = (split(include), split(exclude));
    if inc.is_empty() && exc.is_empty() {
        return Ok(None);
    }
    let mut builder = OverrideBuilder::new(root);
    // a bare folder or name matches it anywhere, like most editors do
    let widen = |g: &str| if g.contains('/') || g.contains('*') { g.to_string() } else { format!("**/{g}") };
    for g in &inc {
        builder.add(&widen(g)).map_err(|e| e.to_string())?;
        if !g.contains('*') && !g.contains('.') {
            builder.add(&format!("{}/**", widen(g))).map_err(|e| e.to_string())?;
        }
    }
    for g in &exc {
        builder.add(&format!("!{}", widen(g))).map_err(|e| e.to_string())?;
        if !g.contains('*') && !g.contains('.') {
            builder.add(&format!("!{}/**", widen(g))).map_err(|e| e.to_string())?;
        }
    }
    builder.build().map(Some).map_err(|e| e.to_string())
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The matches of one file, line by line.
pub(crate) fn search_text(text: &str, re: &Regex, limit: usize) -> Vec<LineMatch> {
    let mut out = Vec::new();
    for (index, raw) in text.split('\n').enumerate() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let mut ranges = Vec::new();
        let shown: String = if line.chars().count() > MAX_LINE_CHARS { line.chars().take(MAX_LINE_CHARS).collect() } else { line.to_string() };
        for m in re.find_iter(line) {
            if m.start() == m.end() {
                continue;
            }
            if m.end() > shown.len() {
                break;
            }
            ranges.push((utf16_len(&line[..m.start()]), utf16_len(&line[..m.end()])));
        }
        if !ranges.is_empty() {
            out.push(LineMatch { line: index + 1, text: shown, ranges });
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

/// Search every text file of a project.
#[tauri::command]
pub async fn wb_search(query: SearchQuery) -> Result<SearchResults, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = project_root(&query.root)?;
        let re = build_regex(&query.query, query.regex, query.case_sensitive, query.whole_word)?;
        let overrides = globs(&root, &query.include, &query.exclude)?;
        let max = query.max_matches.unwrap_or(DEFAULT_MAX_MATCHES).clamp(1, 20_000);
        let found = Arc::new(Mutex::new(Vec::<FileMatches>::new()));
        let total = Arc::new(AtomicUsize::new(0));
        let searched = Arc::new(AtomicUsize::new(0));
        let truncated = Arc::new(AtomicBool::new(false));
        walker(&root, overrides).build_parallel().run(|| {
            let (found, total, searched, truncated, re, root) = (found.clone(), total.clone(), searched.clone(), truncated.clone(), re.clone(), root.clone());
            Box::new(move |entry| {
                let Ok(entry) = entry else { return WalkState::Continue };
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    return WalkState::Continue;
                }
                if entry.metadata().map(|m| m.len() > MAX_SEARCHED_FILE_BYTES).unwrap_or(true) {
                    return WalkState::Continue;
                }
                let Ok(bytes) = std::fs::read(entry.path()) else { return WalkState::Continue };
                if looks_binary(&bytes) {
                    return WalkState::Continue;
                }
                searched.fetch_add(1, Ordering::Relaxed);
                let text = String::from_utf8_lossy(&bytes);
                let left = max.saturating_sub(total.load(Ordering::Relaxed));
                if left == 0 {
                    truncated.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                let matches = search_text(&text, &re, left);
                if matches.is_empty() {
                    return WalkState::Continue;
                }
                let count: usize = matches.iter().map(|m| m.ranges.len()).sum();
                if total.fetch_add(count, Ordering::Relaxed) + count >= max {
                    truncated.store(true, Ordering::Relaxed);
                }
                if let Some(path) = relative(&root, entry.path()) {
                    found.lock().push(FileMatches { path, matches });
                }
                WalkState::Continue
            })
        });
        let mut files = Arc::try_unwrap(found).map(|m| m.into_inner()).unwrap_or_default();
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(SearchResults { files, total: total.load(Ordering::Relaxed), truncated: truncated.load(Ordering::Relaxed), searched_files: searched.load(Ordering::Relaxed) })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceRequest {
    pub root: String,
    /// Relative paths of the files to change
    pub files: Vec<String>,
    pub query: String,
    pub replacement: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceResult {
    pub files_changed: usize,
    pub replacements: usize,
    pub failed: Vec<String>,
}

/// The text with every match replaced: `$1` groups work in regular-expression mode, plain text is taken literally.
pub(crate) fn replace_text(text: &str, re: &Regex, replacement: &str, regex: bool) -> (String, usize) {
    let count = re.find_iter(text).filter(|m| m.start() != m.end()).count();
    if count == 0 {
        return (text.to_string(), 0);
    }
    let out = if regex { re.replace_all(text, replacement).into_owned() } else { re.replace_all(text, NoExpand(replacement)).into_owned() };
    (out, count)
}

#[tauri::command]
pub async fn wb_replace(request: ReplaceRequest) -> Result<ReplaceResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = project_root(&request.root)?;
        let re = build_regex(&request.query, request.regex, request.case_sensitive, request.whole_word)?;
        let mut result = ReplaceResult { files_changed: 0, replacements: 0, failed: vec![] };
        for rel in &request.files {
            let path = match inside(&root, rel) {
                Ok(p) => p,
                Err(_) => { result.failed.push(rel.clone()); continue; }
            };
            let Ok(bytes) = std::fs::read(&path) else { result.failed.push(rel.clone()); continue };
            if looks_binary(&bytes) {
                continue;
            }
            let Ok(text) = String::from_utf8(bytes) else { result.failed.push(rel.clone()); continue };
            let (next, count) = replace_text(&text, &re, &request.replacement, request.regex);
            if count == 0 {
                continue;
            }
            if std::fs::write(&path, next).is_err() {
                result.failed.push(rel.clone());
                continue;
            }
            result.files_changed += 1;
            result.replacements += count;
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Which of these paths (absolute, or relative to `base`) are files that exist; the answer keeps the order, with the
/// absolute path or null. Used to make `src/app.ts:12` in a terminal clickable only when that file is real.
#[tauri::command]
pub async fn wb_paths_exist(base: String, candidates: Vec<String>) -> Vec<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        candidates
            .into_iter()
            .take(200)
            .map(|candidate| {
                let raw = candidate.trim();
                if raw.is_empty() || raw.len() > 1024 {
                    return None;
                }
                let path = Path::new(raw);
                let full = if path.is_absolute() { path.to_path_buf() } else if base.trim().is_empty() { return None } else { Path::new(base.trim()).join(path) };
                if full.is_file() { Some(full.to_string_lossy().to_string()) } else { None }
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to).map(|_| ())
    }
}

/// Copies a file or a whole folder (duplicate, paste). Never overwrites: the target must not exist.
#[tauri::command]
pub async fn wb_copy_path(from: String, to: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (from, to) = (PathBuf::from(from.trim()), PathBuf::from(to.trim()));
        if !from.exists() {
            return Err(format!("'{}' no existe", from.display()));
        }
        if to.exists() {
            return Err(format!("'{}' ya existe", to.display()));
        }
        if to.starts_with(&from) {
            return Err("No se puede copiar una carpeta dentro de sí misma".into());
        }
        copy_recursive(&from, &to).map_err(|e| format!("No se pudo copiar: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- watching ----------

struct Watch {
    /// none while the folder is still being walked
    watcher: Option<notify::RecommendedWatcher>,
    users: usize,
}

fn watches() -> &'static Mutex<HashMap<String, Watch>> {
    static WATCHES: OnceLock<Mutex<HashMap<String, Watch>>> = OnceLock::new();
    WATCHES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FsChange {
    pub root: String,
    /// Relative paths of what changed (files and folders), at most a few hundred
    pub paths: Vec<String>,
    /// More changed than `paths` lists: reload everything
    pub overflow: bool,
    /// Something in `.git` changed (a commit, a checkout, the index): refresh git views
    pub git: bool,
}

/// What a change inside the project means: None to ignore it, Some(true) for git's own files, Some(false) otherwise.
pub(crate) fn classify(rel: &str) -> Option<bool> {
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.iter().any(|p| *p == "node_modules") {
        return None;
    }
    if parts.first() == Some(&".git") {
        // objects and logs change on every git command; the index, HEAD and refs are what views show
        return match parts.get(1).copied() {
            Some("objects") | Some("logs") | Some("hooks") | Some("lfs") => None,
            Some(name) if name.ends_with(".lock") => None,
            _ => Some(true),
        };
    }
    if parts.iter().any(|p| *p == "target" || *p == ".git") {
        return None;
    }
    Some(false)
}

/// Starts telling the interface about changes under `root` (`workbench-fs` events, grouped every 250 ms). Several
/// panels on the same folder share one watcher.
#[tauri::command]
pub async fn wb_watch(app: AppHandle, root: String) -> Result<(), String> {
    // counted before the watcher exists: a panel closed while its folder is still being walked must leave nothing behind
    if !join_watch(&mut watches().lock(), &root) {
        return Ok(());
    }
    let asked = root.clone();
    // On Linux the recommended watcher is inotify: `watch` walks the whole tree and adds one watch per
    // folder, which can take seconds on a big project. A synchronous command would run that walk on the
    // main thread, freezing every window of the app while it goes.
    let made = tauri::async_runtime::spawn_blocking(move || -> Result<(String, notify::RecommendedWatcher), String> {
        use notify::{RecursiveMode, Watcher};
        let root_path = project_root(&root)?;
        let (tx, rx) = mpsc::channel::<PathBuf>();
        let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            if let Ok(event) = event {
                if matches!(event.kind, notify::EventKind::Access(_)) {
                    return;
                }
                for path in event.paths {
                    let _ = tx.send(path);
                }
            }
        })
        .map_err(|e| format!("No se pudo vigilar la carpeta: {e}"))?;
        watcher.watch(&root_path, RecursiveMode::Recursive).map_err(|e| format!("No se pudo vigilar la carpeta: {e}"))?;
        let key = root.clone();
        let watched_root = root_path.clone();
        let app = app.clone();
        std::thread::spawn(move || {
            // ends when the watcher (and with it the sender) is dropped
            while let Ok(first) = rx.recv() {
                let mut batch = vec![first];
                let deadline = std::time::Instant::now() + Duration::from_millis(250);
                while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
                    match rx.recv_timeout(left) {
                        Ok(path) => batch.push(path),
                        Err(mpsc::RecvTimeoutError::Timeout) => break,
                        Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    }
                }
                let mut paths: Vec<String> = Vec::new();
                let mut git = false;
                for path in batch {
                    let Some(rel) = relative(&watched_root, &path) else { continue };
                    match classify(&rel) {
                        Some(true) => git = true,
                        Some(false) => {
                            if !paths.contains(&rel) {
                                paths.push(rel);
                            }
                        }
                        None => {}
                    }
                }
                if paths.is_empty() && !git {
                    continue;
                }
                let overflow = paths.len() > 400;
                paths.truncate(400);
                let _ = app.emit("workbench-fs", FsChange { root: key.clone(), paths, overflow, git });
            }
        });
        Ok((root, watcher))
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))
    .and_then(|made| made);
    match made {
        Ok((key, watcher)) => {
            let unwanted = {
                let mut map = watches().lock();
                match map.get_mut(&key) {
                    Some(watch) if watch.watcher.is_none() => {
                        watch.watcher = Some(watcher);
                        None
                    }
                    // everybody left meanwhile, or a later request finished first
                    _ => Some(watcher),
                }
            };
            drop(unwanted);
            Ok(())
        }
        Err(error) => {
            let mut map = watches().lock();
            if map.get(&asked).is_some_and(|watch| watch.watcher.is_none()) {
                map.remove(&asked);
            }
            Err(error)
        }
    }
}

/// One more panel looks at this folder. Whether it is the first one, which has to start the watcher.
fn join_watch(map: &mut HashMap<String, Watch>, root: &str) -> bool {
    let watch = map.entry(root.to_string()).or_insert(Watch { watcher: None, users: 0 });
    watch.users += 1;
    watch.users == 1
}

/// One panel less; the last one takes the watcher with it.
fn leave_watch(map: &mut HashMap<String, Watch>, root: &str) -> Option<Watch> {
    let watch = map.get_mut(root)?;
    watch.users = watch.users.saturating_sub(1);
    if watch.users == 0 { map.remove(root) } else { None }
}

/// Async so that it does not run on the main thread: closing the watcher of a big folder takes a moment.
#[tauri::command]
pub async fn wb_unwatch(root: String) {
    let left = leave_watch(&mut watches().lock(), &root);
    if left.is_some() {
        let _ = tauri::async_runtime::spawn_blocking(move || drop(left)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_is_watched_once_and_let_go_by_the_last_panel() {
        let mut map = HashMap::new();
        assert!(join_watch(&mut map, "a"), "the first panel starts the watcher");
        assert!(!join_watch(&mut map, "a"), "the second one shares it");
        assert!(leave_watch(&mut map, "a").is_none());
        assert!(leave_watch(&mut map, "a").is_some());
        assert!(map.is_empty(), "nothing stays behind, even if the watcher was never finished");
        assert!(leave_watch(&mut map, "a").is_none(), "leaving twice does nothing");
        assert!(join_watch(&mut map, "a"), "and it can start again");
    }

    #[test]
    fn search_reports_utf16_ranges_per_line() {
        let re = build_regex("niño", false, false, false).unwrap();
        let found = search_text("uno\r\nel NIÑO y el niño\nfin", &re, 10);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 2);
        assert_eq!(found[0].text, "el NIÑO y el niño");
        assert_eq!(found[0].ranges, vec![(3, 7), (13, 17)]);
    }

    #[test]
    fn whole_words_and_regex() {
        let re = build_regex("cat", false, true, true).unwrap();
        assert_eq!(search_text("cat concat cat", &re, 10)[0].ranges.len(), 2);
        let re = build_regex(r"fn (\w+)", true, true, false).unwrap();
        let (out, n) = replace_text("fn uno() {}\nfn dos() {}", &re, "func $1", true);
        assert_eq!((out.as_str(), n), ("func uno() {}\nfunc dos() {}", 2));
        // plain text never expands $1
        let re = build_regex("a", false, true, false).unwrap();
        assert_eq!(replace_text("a", &re, "$1", false).0, "$1");
    }

    #[test]
    fn invalid_regex_is_an_error_not_a_panic() {
        assert!(build_regex("(", true, false, false).is_err());
        assert!(build_regex("", false, false, false).is_err());
    }

    #[test]
    fn paths_must_stay_inside_the_project() {
        let root = Path::new("C:/p");
        assert!(inside(root, "src/a.ts").is_ok());
        assert!(inside(root, "../x").is_err());
        // a drive-prefixed path is only absolute on Windows; on Unix the equivalent is /etc-style
        #[cfg(windows)]
        assert!(inside(root, "C:/Windows/x").is_err());
        #[cfg(not(windows))]
        assert!(inside(root, "/etc/passwd").is_err());
    }

    #[test]
    fn changes_inside_git_and_dependencies() {
        assert_eq!(classify("src/a.ts"), Some(false));
        assert_eq!(classify(".git/index"), Some(true));
        assert_eq!(classify(".git/refs/heads/main"), Some(true));
        assert_eq!(classify(".git/objects/ab/cd"), None);
        assert_eq!(classify(".git/index.lock"), None);
        assert_eq!(classify("web/node_modules/x/y.js"), None);
        assert_eq!(classify("src-tauri/target/debug/x"), None);
    }

    #[test]
    fn walking_honours_gitignore_outside_a_repository() {
        let base = std::env::temp_dir().join(format!("maquina-wb-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("src")).unwrap();
        std::fs::create_dir_all(base.join("dist")).unwrap();
        std::fs::create_dir_all(base.join("node_modules/x")).unwrap();
        std::fs::write(base.join(".gitignore"), "dist\n").unwrap();
        std::fs::write(base.join("src/a.ts"), "const hola = 1;\n").unwrap();
        std::fs::write(base.join("dist/a.js"), "hola\n").unwrap();
        std::fs::write(base.join("node_modules/x/i.js"), "hola\n").unwrap();
        let listed = tauri::async_runtime::block_on(wb_list_files(base.to_string_lossy().to_string())).unwrap();
        assert_eq!(listed.files, vec![".gitignore".to_string(), "src/a.ts".to_string()]);
        let found = tauri::async_runtime::block_on(wb_search(SearchQuery {
            root: base.to_string_lossy().to_string(), query: "hola".into(), regex: false, case_sensitive: false, whole_word: false,
            include: String::new(), exclude: String::new(), max_matches: None,
        })).unwrap();
        assert_eq!(found.files.len(), 1);
        assert_eq!(found.files[0].path, "src/a.ts");
        let replaced = tauri::async_runtime::block_on(wb_replace(ReplaceRequest {
            root: base.to_string_lossy().to_string(), files: vec!["src/a.ts".into(), "../fuera.txt".into()], query: "hola".into(),
            replacement: "adios".into(), regex: false, case_sensitive: false, whole_word: false,
        })).unwrap();
        assert_eq!((replaced.files_changed, replaced.replacements), (1, 1));
        assert_eq!(replaced.failed, vec!["../fuera.txt".to_string()]);
        assert_eq!(std::fs::read_to_string(base.join("src/a.ts")).unwrap(), "const adios = 1;\n");
        let _ = std::fs::remove_dir_all(&base);
    }
}
