//! Git for the terminal's project panel: detailed status, sync with the remote, partial staging, stash, a history
//! graph, blame, conflicts, a check before committing, agent turns turned into commits and pull requests through
//! GitHub's `gh` command. Every path argument is passed after `--` with literal pathspecs (see `run_git`).

use crate::git_ops::{blocking, normalize_repo_path, run_git, run_git_env, validate_branch_name, validate_hash, MAX_DIFF_BYTES};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const NO_EDITOR: &[(&str, &str)] = &[("GIT_EDITOR", "true"), ("GIT_SEQUENCE_EDITOR", "true"), ("GIT_MERGE_AUTOEDIT", "no")];

fn truncate_diff(mut diff: String) -> String {
    if diff.len() > MAX_DIFF_BYTES {
        let mut cut = MAX_DIFF_BYTES;
        while !diff.is_char_boundary(cut) {
            cut -= 1;
        }
        diff.truncate(cut);
        diff.push_str("\n… diff truncado (supera 1 MB) …\n");
    }
    diff
}

/// git with text on its standard input (patches, the editor's unsaved buffer for blame).
fn run_git_stdin(repo_path: &str, args: &[&str], input: &str) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(normalize_repo_path(repo_path))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1");
    #[cfg(target_os = "windows")]
    cmd.creation_flags(crate::git_ops::CREATE_NO_WINDOW);
    let mut child = cmd.spawn().map_err(|e| format!("Error ejecutando git: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let data = input.as_bytes().to_vec();
        // written on its own thread so a large input cannot deadlock against a full stdout pipe
        std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
        });
    }
    let output = child.wait_with_output().map_err(|e| format!("Error ejecutando git: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() { String::from_utf8_lossy(&output.stdout).trim().to_string() } else { stderr })
    }
}

fn repo_root(repo_path: &str) -> Result<String, String> {
    let root = run_git(repo_path, &["rev-parse", "--show-toplevel"]).map_err(|_| "Esta carpeta no tiene un repositorio Git".to_string())?;
    let root = root.trim().to_string();
    Ok(if cfg!(windows) { root.replace('/', "\\") } else { root })
}

/// A repository-relative path coming from the interface: forward slashes, no `..`, never an option.
fn rel_path(path: &str) -> Result<String, String> {
    let clean = path.trim().replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') || clean.starts_with('-') || clean.contains(':') || clean.split('/').any(|p| p == "..") {
        return Err(format!("Ruta no válida: {path}"));
    }
    Ok(clean)
}

/// A commit given by hash or by a simple name (HEAD, a branch, a tag), resolved to its full hash.
fn resolve_commit(repo: &str, rev: &str) -> Result<String, String> {
    let rev = rev.trim();
    if rev.is_empty() || rev.starts_with('-') || rev.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("Referencia no válida: {rev}"));
    }
    run_git(repo, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")])
        .map(|h| h.trim().to_string())
        .map_err(|_| format!("No existe el commit {rev}"))
}

fn git_dir(repo: &str) -> Result<PathBuf, String> {
    let dir = run_git(repo, &["rev-parse", "--absolute-git-dir"])?;
    Ok(PathBuf::from(dir.trim()))
}

/// What git is in the middle of: "merge", "rebase", "cherry-pick", "revert" or "".
fn operation_in_progress(repo: &str) -> String {
    let Ok(dir) = git_dir(repo) else { return String::new() };
    if dir.join("rebase-merge").exists() || dir.join("rebase-apply").exists() {
        "rebase".into()
    } else if dir.join("MERGE_HEAD").exists() {
        "merge".into()
    } else if dir.join("CHERRY_PICK_HEAD").exists() {
        "cherry-pick".into()
    } else if dir.join("REVERT_HEAD").exists() {
        "revert".into()
    } else {
        String::new()
    }
}

// ---------- status ----------

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StatusEntry {
    pub path: String,
    pub orig_path: Option<String>,
    /// index status letter (' ' when unchanged)
    pub index: String,
    /// working tree status letter (' ' when unchanged)
    pub worktree: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflicted: bool,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct StatusEx {
    pub is_repo: bool,
    pub root: String,
    pub branch: String,
    pub detached: bool,
    pub head: String,
    pub has_commits: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<StatusEntry>,
    /// "merge", "rebase", "cherry-pick", "revert" or ""
    pub operation: String,
    pub stash_count: u32,
    pub remotes: Vec<String>,
}

/// `git status --porcelain=v2 --branch -z`.
pub(crate) fn parse_status_v2(raw: &str) -> StatusEx {
    let mut out = StatusEx { is_repo: true, ..Default::default() };
    let letter = |c: char| if c == '.' { " ".to_string() } else { c.to_string() };
    let mut parts = raw.split('\0');
    while let Some(entry) = parts.next() {
        if entry.is_empty() {
            continue;
        }
        if let Some(rest) = entry.strip_prefix("# ") {
            if let Some(oid) = rest.strip_prefix("branch.oid ") {
                out.has_commits = oid != "(initial)";
                out.head = oid.chars().take(7).collect();
            } else if let Some(head) = rest.strip_prefix("branch.head ") {
                out.detached = head == "(detached)";
                out.branch = head.to_string();
            } else if let Some(up) = rest.strip_prefix("branch.upstream ") {
                out.upstream = Some(up.to_string());
            } else if let Some(ab) = rest.strip_prefix("branch.ab ") {
                for part in ab.split_whitespace() {
                    if let Some(n) = part.strip_prefix('+') {
                        out.ahead = n.parse().unwrap_or(0);
                    } else if let Some(n) = part.strip_prefix('-') {
                        out.behind = n.parse().unwrap_or(0);
                    }
                }
            }
            continue;
        }
        let kind = entry.chars().next().unwrap_or(' ');
        match kind {
            '1' | '2' | 'u' => {
                let fields = match kind { '1' => 9, '2' => 10, _ => 11 };
                let cols: Vec<&str> = entry.splitn(fields, ' ').collect();
                if cols.len() < fields {
                    continue;
                }
                let xy: Vec<char> = cols[1].chars().collect();
                let (x, y) = (xy.first().copied().unwrap_or('.'), xy.get(1).copied().unwrap_or('.'));
                let path = cols[fields - 1].to_string();
                let orig_path = if kind == '2' { parts.next().map(|p| p.to_string()) } else { None };
                let conflicted = kind == 'u';
                out.files.push(StatusEntry {
                    path,
                    orig_path,
                    index: letter(x),
                    worktree: letter(y),
                    staged: !conflicted && x != '.',
                    unstaged: !conflicted && y != '.',
                    untracked: false,
                    conflicted,
                });
            }
            '?' => out.files.push(StatusEntry {
                path: entry[2..].to_string(),
                orig_path: None,
                index: "?".into(),
                worktree: "?".into(),
                staged: false,
                unstaged: true,
                untracked: true,
                conflicted: false,
            }),
            _ => {}
        }
    }
    out
}

#[tauri::command]
pub async fn git_status_ex(repo_path: String) -> Result<StatusEx, String> {
    blocking(move || {
        let Ok(root) = repo_root(&repo_path) else { return Ok(StatusEx::default()) };
        let raw = run_git(&root, &["status", "--porcelain=v2", "--branch", "-z", "-uall"])?;
        let mut status = parse_status_v2(&raw);
        status.root = root.clone();
        status.operation = operation_in_progress(&root);
        status.stash_count = run_git(&root, &["stash", "list", "--format=%gd"]).map(|s| s.lines().filter(|l| !l.is_empty()).count() as u32).unwrap_or(0);
        status.remotes = run_git(&root, &["remote"]).map(|s| s.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()).unwrap_or_default();
        Ok(status)
    })
    .await
}

// ---------- actions ----------

#[derive(Deserialize, Debug)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GitAction {
    Fetch,
    Pull { rebase: bool },
    Push { set_upstream: bool, force_with_lease: bool },
    /// Throws away the working-tree changes of tracked files (what is staged stays)
    Discard { paths: Vec<String> },
    /// Deletes untracked files
    Clean { paths: Vec<String> },
    Commit { message: String, amend: bool },
    /// Moves the last commit's changes back to the staging area
    UndoLastCommit,
    StashPush { message: Option<String>, include_untracked: bool, paths: Option<Vec<String>> },
    StashApply { index: u32, pop: bool },
    StashDrop { index: u32 },
    Checkout { target: String },
    CheckoutRemote { remote_branch: String },
    BranchCreate { name: String, start: Option<String>, checkout: bool },
    BranchDelete { name: String, force: bool },
    BranchRename { from: String, to: String },
    /// Merges into the current branch and, unlike the worktree merge, leaves conflicts for the user to resolve
    Merge { branch: String },
    Revert { hash: String },
    CherryPick { hash: String },
    TagCreate { name: String, target: String, message: Option<String> },
    TagDelete { name: String },
    PushTag { name: String },
    /// Abandons the merge, rebase, cherry-pick or revert in progress
    Abort,
    /// Finishes it once every conflict is resolved
    Continue,
    /// Resolves a conflicted file with one side
    TakeSide { path: String, theirs: bool },
    MarkResolved { paths: Vec<String> },
}

fn default_remote(repo: &str) -> Result<String, String> {
    let remotes = run_git(repo, &["remote"])?;
    let list: Vec<&str> = remotes.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
    if list.contains(&"origin") {
        return Ok("origin".into());
    }
    list.first().map(|r| r.to_string()).ok_or_else(|| "Este repositorio no tiene ningún remoto".to_string())
}

fn ref_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.starts_with('-') || name.chars().any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c)) {
        return Err(format!("Nombre no válido: {name}"));
    }
    Ok(())
}

fn with_paths<'a>(mut args: Vec<&'a str>, paths: &'a [String]) -> Vec<&'a str> {
    args.push("--");
    for p in paths {
        args.push(p.as_str());
    }
    args
}

fn run_action(repo: &str, action: GitAction) -> Result<String, String> {
    match action {
        GitAction::Fetch => run_git(repo, &["fetch", "--all", "--prune"]),
        GitAction::Pull { rebase } => run_git_env(repo, &["pull", if rebase { "--rebase" } else { "--no-rebase" }], NO_EDITOR),
        GitAction::Push { set_upstream, force_with_lease } => {
            let mut args = vec!["push"];
            if force_with_lease {
                args.push("--force-with-lease");
            }
            let remote;
            if set_upstream {
                remote = default_remote(repo)?;
                args.extend(["-u", remote.as_str(), "HEAD"]);
            }
            run_git(repo, &args)
        }
        GitAction::Discard { paths } => {
            let paths = paths.iter().map(|p| rel_path(p)).collect::<Result<Vec<_>, _>>()?;
            if paths.is_empty() {
                return Ok(String::new());
            }
            run_git(repo, &with_paths(vec!["restore", "--worktree"], &paths))
        }
        GitAction::Clean { paths } => {
            let paths = paths.iter().map(|p| rel_path(p)).collect::<Result<Vec<_>, _>>()?;
            if paths.is_empty() {
                return Ok(String::new());
            }
            run_git(repo, &with_paths(vec!["clean", "-f", "-q"], &paths))
        }
        GitAction::Commit { message, amend } => {
            let message = message.trim().to_string();
            if message.is_empty() {
                return Err("El mensaje del commit no puede estar vacío".into());
            }
            let mut args = vec!["commit", "-m", message.as_str()];
            if amend {
                args.push("--amend");
            }
            run_git_env(repo, &args, NO_EDITOR)
        }
        GitAction::UndoLastCommit => {
            run_git(repo, &["rev-parse", "--verify", "--quiet", "HEAD~1"]).map_err(|_| "El primer commit no se puede deshacer así".to_string())?;
            run_git(repo, &["reset", "--soft", "HEAD~1"])
        }
        GitAction::StashPush { message, include_untracked, paths } => {
            let mut args = vec!["stash", "push"];
            if include_untracked {
                args.push("--include-untracked");
            }
            let msg;
            if let Some(m) = message.filter(|m| !m.trim().is_empty()) {
                msg = m.trim().to_string();
                args.extend(["-m", msg.as_str()]);
            }
            let paths = paths.unwrap_or_default().iter().map(|p| rel_path(p)).collect::<Result<Vec<_>, _>>()?;
            if paths.is_empty() { run_git(repo, &args) } else { run_git(repo, &with_paths(args, &paths)) }
        }
        GitAction::StashApply { index, pop } => {
            let reference = format!("stash@{{{index}}}");
            run_git(repo, &["stash", if pop { "pop" } else { "apply" }, &reference])
        }
        GitAction::StashDrop { index } => run_git(repo, &["stash", "drop", &format!("stash@{{{index}}}")]),
        GitAction::Checkout { target } => {
            let target = target.trim().to_string();
            if validate_branch_name(repo, &target).is_ok() && run_git(repo, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{target}")]).is_ok() {
                return run_git(repo, &["switch", &target]);
            }
            let hash = resolve_commit(repo, &target)?;
            run_git(repo, &["switch", "--detach", &hash])
        }
        GitAction::CheckoutRemote { remote_branch } => {
            ref_name(&remote_branch)?;
            let local = remote_branch.split_once('/').map(|(_, b)| b.to_string()).unwrap_or_else(|| remote_branch.clone());
            if run_git(repo, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{local}")]).is_ok() {
                run_git(repo, &["switch", &local])
            } else {
                run_git(repo, &["switch", "--track", &remote_branch])
            }
        }
        GitAction::BranchCreate { name, start, checkout } => {
            let name = name.trim().to_string();
            validate_branch_name(repo, &name)?;
            let start = match start.filter(|s| !s.trim().is_empty()) { Some(s) => resolve_commit(repo, &s)?, None => "HEAD".into() };
            if checkout { run_git(repo, &["switch", "-c", &name, &start]) } else { run_git(repo, &["branch", &name, &start]) }
        }
        GitAction::BranchDelete { name, force } => {
            validate_branch_name(repo, &name)?;
            run_git(repo, &["branch", if force { "-D" } else { "-d" }, &name])
        }
        GitAction::BranchRename { from, to } => {
            validate_branch_name(repo, &from)?;
            validate_branch_name(repo, &to)?;
            run_git(repo, &["branch", "-m", &from, &to])
        }
        GitAction::Merge { branch } => {
            ref_name(&branch)?;
            run_git_env(repo, &["merge", "--no-edit", &branch], NO_EDITOR)
        }
        GitAction::Revert { hash } => {
            let hash = resolve_commit(repo, &hash)?;
            run_git_env(repo, &["revert", "--no-edit", &hash], NO_EDITOR)
        }
        GitAction::CherryPick { hash } => {
            let hash = resolve_commit(repo, &hash)?;
            run_git_env(repo, &["cherry-pick", &hash], NO_EDITOR)
        }
        GitAction::TagCreate { name, target, message } => {
            ref_name(&name)?;
            let target = resolve_commit(repo, &target)?;
            match message.filter(|m| !m.trim().is_empty()) {
                Some(m) => run_git(repo, &["tag", "-a", &name, "-m", m.trim(), &target]),
                None => run_git(repo, &["tag", &name, &target]),
            }
        }
        GitAction::TagDelete { name } => {
            ref_name(&name)?;
            run_git(repo, &["tag", "-d", &name])
        }
        GitAction::PushTag { name } => {
            ref_name(&name)?;
            let remote = default_remote(repo)?;
            run_git(repo, &["push", &remote, &format!("refs/tags/{name}")])
        }
        GitAction::Abort => match operation_in_progress(repo).as_str() {
            "merge" => run_git(repo, &["merge", "--abort"]),
            "rebase" => run_git(repo, &["rebase", "--abort"]),
            "cherry-pick" => run_git(repo, &["cherry-pick", "--abort"]),
            "revert" => run_git(repo, &["revert", "--abort"]),
            _ => Err("No hay ninguna operación en curso".into()),
        },
        GitAction::Continue => match operation_in_progress(repo).as_str() {
            "merge" => run_git_env(repo, &["commit", "--no-edit"], NO_EDITOR),
            "rebase" => run_git_env(repo, &["rebase", "--continue"], NO_EDITOR),
            "cherry-pick" => run_git_env(repo, &["cherry-pick", "--continue"], NO_EDITOR),
            "revert" => run_git_env(repo, &["revert", "--continue"], NO_EDITOR),
            _ => Err("No hay ninguna operación en curso".into()),
        },
        GitAction::TakeSide { path, theirs } => {
            let path = rel_path(&path)?;
            run_git(repo, &["checkout", if theirs { "--theirs" } else { "--ours" }, "--", &path])?;
            run_git(repo, &["add", "--", &path])
        }
        GitAction::MarkResolved { paths } => {
            let paths = paths.iter().map(|p| rel_path(p)).collect::<Result<Vec<_>, _>>()?;
            run_git(repo, &with_paths(vec!["add"], &paths))
        }
    }
}

#[tauri::command]
pub async fn git_action(repo_path: String, action: GitAction) -> Result<String, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        run_action(&root, action).map(|out| out.trim().to_string())
    })
    .await
}

/// Applies a patch made by the interface (one hunk of a diff): to the staging area (`cached`), to the files, or
/// backwards to take a change out.
#[tauri::command]
pub async fn git_apply_patch(repo_path: String, patch: String, cached: bool, reverse: bool) -> Result<(), String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let mut args = vec!["apply", "--whitespace=nowarn", "--recount"];
        if cached {
            args.push("--cached");
        }
        if reverse {
            args.push("--reverse");
        }
        args.push("-");
        let patch = if patch.ends_with('\n') { patch } else { format!("{patch}\n") };
        run_git_stdin(&root, &args, &patch).map(|_| ()).map_err(|e| format!("No se pudo aplicar el cambio: {e}"))
    })
    .await
}

// ---------- history ----------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GraphCommit {
    pub hash: String,
    pub short: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub timestamp: i64,
    pub subject: String,
    pub refs: Vec<String>,
}

fn parse_log(raw: &str) -> Vec<GraphCommit> {
    raw.split('\u{1e}')
        .filter_map(|record| {
            let record = record.trim_start_matches(['\n', '\r']);
            let f: Vec<&str> = record.split('\u{1f}').collect();
            if f.len() < 8 || f[0].is_empty() {
                return None;
            }
            Some(GraphCommit {
                hash: f[0].to_string(),
                short: f[1].to_string(),
                parents: f[2].split_whitespace().map(|s| s.to_string()).collect(),
                author: f[3].to_string(),
                email: f[4].to_string(),
                timestamp: f[5].trim().parse().unwrap_or(0),
                subject: f[6].to_string(),
                refs: f[7].split(", ").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
            })
        })
        .collect()
}

const LOG_FORMAT: &str = "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%D%x1e";

/// Commits for the history graph, newest first; `all` adds every branch, `path` keeps the commits of one file.
#[tauri::command]
pub async fn git_log_graph(repo_path: String, limit: u32, skip: u32, all: bool, path: Option<String>) -> Result<Vec<GraphCommit>, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        if run_git(&root, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_err() {
            return Ok(vec![]);
        }
        let limit = format!("-n{}", limit.clamp(1, 2000));
        let skip = format!("--skip={skip}");
        let mut args = vec!["log", LOG_FORMAT, "--topo-order", limit.as_str(), skip.as_str()];
        if all {
            // our own snapshots are refs too: keep them out of the graph (an exclusion applies to the --all after it)
            args.push("--exclude=refs/maquina/*");
            args.push("--all");
        }
        let rel;
        if let Some(p) = path.filter(|p| !p.trim().is_empty()) {
            rel = rel_path(&p)?;
            args.extend(["--follow", "--", rel.as_str()]);
        }
        Ok(parse_log(&run_git(&root, &args)?))
    })
    .await
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    pub path: String,
    pub status: String,
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub timestamp: i64,
    pub message: String,
    pub files: Vec<CommitFile>,
}

#[tauri::command]
pub async fn git_commit_details(repo_path: String, hash: String) -> Result<CommitDetails, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let hash = resolve_commit(&root, &hash)?;
        let head = run_git(&root, &["show", "--no-patch", "--format=%P%x1f%an%x1f%ae%x1f%at%x1f%B", &hash])?;
        let f: Vec<&str> = head.splitn(5, '\u{1f}').collect();
        let parents: Vec<String> = f.first().map(|p| p.split_whitespace().map(|s| s.to_string()).collect()).unwrap_or_default();
        let range: Vec<String> = match parents.first() {
            Some(first) => vec![first.clone(), hash.clone()],
            None => vec!["--root".into(), hash.clone()],
        };
        let (numstat, names) = if parents.is_empty() {
            (
                run_git(&root, &["diff-tree", "-r", "--root", "--no-commit-id", "--numstat", "-z", "--no-renames", &hash])?,
                run_git(&root, &["diff-tree", "-r", "--root", "--no-commit-id", "--name-status", "-z", "--no-renames", &hash])?,
            )
        } else {
            (
                run_git(&root, &["diff", "--numstat", "-z", "--no-renames", &range[0], &range[1]])?,
                run_git(&root, &["diff", "--name-status", "-z", "--no-renames", &range[0], &range[1]])?,
            )
        };
        let statuses = crate::git_ops::parse_name_status_z(&names);
        let files = crate::git_ops::parse_numstat_z(&numstat)
            .into_iter()
            .map(|(path, added, removed)| CommitFile { status: statuses.get(&path).cloned().unwrap_or_else(|| "M".into()), path, added, removed })
            .collect();
        Ok(CommitDetails {
            hash,
            parents,
            author: f.get(1).unwrap_or(&"").to_string(),
            email: f.get(2).unwrap_or(&"").to_string(),
            timestamp: f.get(3).and_then(|t| t.trim().parse().ok()).unwrap_or(0),
            message: f.get(4).unwrap_or(&"").trim().to_string(),
            files,
        })
    })
    .await
}

/// What a commit did to one file (or to every file when `path` is empty), against its first parent.
#[tauri::command]
pub async fn git_commit_diff(repo_path: String, hash: String, path: Option<String>) -> Result<String, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let hash = resolve_commit(&root, &hash)?;
        let parent = run_git(&root, &["rev-parse", "--verify", "--quiet", &format!("{hash}^1")]).map(|p| p.trim().to_string()).ok();
        let rel = path.filter(|p| !p.trim().is_empty()).map(|p| rel_path(&p)).transpose()?;
        let mut args: Vec<&str> = match &parent {
            Some(p) => vec!["diff", "--no-color", p.as_str(), hash.as_str()],
            None => vec!["show", "--no-color", "--format=", hash.as_str()],
        };
        if let Some(r) = &rel {
            args.extend(["--", r.as_str()]);
        }
        Ok(truncate_diff(run_git(&root, &args)?))
    })
    .await
}

/// A file as it is in a commit (`rev` = hash, HEAD…), in the staging area (`:0`) or on one side of a conflict
/// (`:1` base, `:2` ours, `:3` theirs). None when the file does not exist there.
#[tauri::command]
pub async fn git_show_file(repo_path: String, rev: String, path: String) -> Result<Option<String>, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let rel = rel_path(&path)?;
        let spec = match rev.trim() {
            stage @ (":0" | ":1" | ":2" | ":3") => format!("{stage}:{rel}"),
            other => format!("{}:{rel}", resolve_commit(&root, other)?),
        };
        let size = run_git(&root, &["cat-file", "-s", &spec]);
        let Ok(size) = size else { return Ok(None) };
        if size.trim().parse::<u64>().unwrap_or(0) > 4 * 1024 * 1024 {
            return Err("El archivo es demasiado grande para mostrarlo".into());
        }
        Ok(run_git(&root, &["cat-file", "-p", &spec]).ok())
    })
    .await
}

// ---------- blame ----------

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlameRange {
    /// 1-based first line in the file (or the buffer given)
    pub start: u32,
    pub count: u32,
    pub hash: String,
    pub author: String,
    pub timestamp: i64,
    pub summary: String,
}

pub(crate) fn parse_blame(raw: &str) -> Vec<BlameRange> {
    let mut out: Vec<BlameRange> = Vec::new();
    let mut known: std::collections::HashMap<String, (String, i64, String)> = std::collections::HashMap::new();
    let mut current: Option<(String, u32, u32)> = None;
    let mut author = String::new();
    let mut time = 0i64;
    let mut summary = String::new();
    for line in raw.lines() {
        if line.starts_with('\t') {
            if let Some((hash, start, count)) = current.take() {
                let info = known.entry(hash.clone()).or_insert((author.clone(), time, summary.clone())).clone();
                out.push(BlameRange { start, count, hash, author: info.0, timestamp: info.1, summary: info.2 });
            }
            continue;
        }
        let cols: Vec<&str> = line.split(' ').collect();
        if cols.len() >= 3 && cols[0].len() == 40 && cols[0].chars().all(|c| c.is_ascii_hexdigit()) {
            // "<hash> <orig> <final> [<group count>]": a group header carries the count
            if cols.len() >= 4 {
                author.clear();
                summary.clear();
                time = 0;
                if let Some(info) = known.get(cols[0]) {
                    author = info.0.clone();
                    time = info.1;
                    summary = info.2.clone();
                }
                current = Some((cols[0].to_string(), cols[2].parse().unwrap_or(1), cols[3].parse().unwrap_or(1)));
            } else {
                current = None;
            }
        } else if let Some(rest) = line.strip_prefix("author ") {
            author = rest.to_string();
        } else if let Some(rest) = line.strip_prefix("author-time ") {
            time = rest.trim().parse().unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("summary ") {
            summary = rest.to_string();
        }
    }
    out
}

/// Who last changed each line. With `contents`, the editor's text is blamed instead of the saved file, so unsaved
/// lines show as not committed.
#[tauri::command]
pub async fn git_blame(repo_path: String, path: String, contents: Option<String>) -> Result<Vec<BlameRange>, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let rel = rel_path(&path)?;
        match contents {
            Some(text) => parse_blame_ok(run_git_stdin(&root, &["blame", "--porcelain", "--contents", "-", "--", &rel], &text)),
            None => parse_blame_ok(run_git(&root, &["blame", "--porcelain", "--", &rel])),
        }
    })
    .await
}

fn parse_blame_ok(raw: Result<String, String>) -> Result<Vec<BlameRange>, String> {
    raw.map(|r| parse_blame(&r))
}

// ---------- refs and stash ----------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BranchRef {
    pub name: String,
    pub hash: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub gone: bool,
    pub current: bool,
    pub timestamp: i64,
    pub subject: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Refs {
    pub local: Vec<BranchRef>,
    pub remote: Vec<BranchRef>,
    pub tags: Vec<BranchRef>,
}

pub(crate) fn parse_track(track: &str) -> (u32, u32, bool) {
    let mut ahead = 0;
    let mut behind = 0;
    for part in track.trim_matches(|c| c == '[' || c == ']').split(", ") {
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.parse().unwrap_or(0);
        }
    }
    (ahead, behind, track.contains("gone"))
}

#[tauri::command]
pub async fn git_refs(repo_path: String) -> Result<Refs, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let raw = run_git(&root, &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(HEAD)%1f%(committerdate:unix)%1f%(contents:subject)",
            "refs/heads", "refs/remotes", "refs/tags",
        ])?;
        let mut refs = Refs::default();
        for line in raw.lines() {
            let f: Vec<&str> = line.split('\u{1f}').collect();
            if f.len() < 7 {
                continue;
            }
            let (ahead, behind, gone) = parse_track(f[3]);
            let make = |name: &str| BranchRef {
                name: name.to_string(),
                hash: f[1].to_string(),
                upstream: if f[2].is_empty() { None } else { Some(f[2].to_string()) },
                ahead,
                behind,
                gone,
                current: f[4] == "*",
                timestamp: f[5].trim().parse().unwrap_or(0),
                subject: f[6].to_string(),
            };
            if let Some(name) = f[0].strip_prefix("refs/heads/") {
                refs.local.push(make(name));
            } else if let Some(name) = f[0].strip_prefix("refs/remotes/") {
                if !name.ends_with("/HEAD") {
                    refs.remote.push(make(name));
                }
            } else if let Some(name) = f[0].strip_prefix("refs/tags/") {
                refs.tags.push(make(name));
            }
        }
        Ok(refs)
    })
    .await
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StashItem {
    pub index: u32,
    pub message: String,
    pub timestamp: i64,
}

#[tauri::command]
pub async fn git_stash_list(repo_path: String) -> Result<Vec<StashItem>, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let raw = run_git(&root, &["stash", "list", "--format=%gd%x1f%ct%x1f%gs"]).unwrap_or_default();
        Ok(raw
            .lines()
            .filter_map(|line| {
                let f: Vec<&str> = line.split('\u{1f}').collect();
                let index = f.first()?.trim_start_matches("stash@{").trim_end_matches('}').parse().ok()?;
                Some(StashItem { index, timestamp: f.get(1).and_then(|t| t.parse().ok()).unwrap_or(0), message: f.get(2).unwrap_or(&"").to_string() })
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn git_stash_diff(repo_path: String, index: u32) -> Result<String, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let reference = format!("stash@{{{index}}}");
        let diff = run_git(&root, &["stash", "show", "-p", "--no-color", "--include-untracked", &reference])
            .or_else(|_| run_git(&root, &["stash", "show", "-p", "--no-color", &reference]))?;
        Ok(truncate_diff(diff))
    })
    .await
}

// ---------- check before committing ----------

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    /// "secret", "debug", "conflict", "large" or "env"
    pub kind: String,
    pub path: String,
    pub line: u32,
    pub text: String,
}

fn secret_patterns() -> &'static [(regex::Regex, &'static str)] {
    static PATTERNS: std::sync::OnceLock<Vec<(regex::Regex, &'static str)>> = std::sync::OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            (r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY", "Clave privada"),
            (r"\bAKIA[0-9A-Z]{16}\b", "Clave de AWS"),
            (r"\bgh[pousr]_[A-Za-z0-9]{36,}\b", "Token de GitHub"),
            (r"\bgithub_pat_[A-Za-z0-9_]{50,}\b", "Token de GitHub"),
            (r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b", "Clave de API de IA"),
            (r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b", "Token de Slack"),
            (r"\bAIza[0-9A-Za-z_-]{35}\b", "Clave de Google"),
            (r#"(?i)\b(?:api[_-]?key|secret|passw(?:or)?d|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*["'][^"'\s]{12,}["']"#, "Contraseña o token escrito en el código"),
        ]
        .iter()
        .filter_map(|(p, label)| regex::Regex::new(p).ok().map(|r| (r, *label)))
        .collect()
    })
}

fn debug_pattern() -> &'static regex::Regex {
    static PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    PATTERN.get_or_init(|| regex::Regex::new(r"(?:\bconsole\.log\(|^\s*debugger;?\s*$|\bdbg!\(|\bbinding\.pry\b|\bpdb\.set_trace\(\)|^\s*breakpoint\(\)\s*$)").unwrap())
}

/// Looks at the added lines of a staged diff (`git diff --staged -U0`).
pub(crate) fn scan_diff(diff: &str) -> Vec<Finding> {
    let mut out = Vec::new();
    let mut path = String::new();
    let mut line_no: u32 = 0;
    for line in diff.lines() {
        if let Some(rest) = line.strip_prefix("+++ ") {
            path = rest.strip_prefix("b/").unwrap_or(rest).to_string();
            continue;
        }
        if line.starts_with("--- ") || line.starts_with("diff ") || line.starts_with("index ") {
            continue;
        }
        if let Some(rest) = line.strip_prefix("@@ ") {
            // @@ -a,b +c,d @@
            line_no = rest.split_whitespace().nth(1).and_then(|p| p.trim_start_matches('+').split(',').next()?.parse().ok()).unwrap_or(1);
            continue;
        }
        if let Some(added) = line.strip_prefix('+') {
            let shown: String = added.trim().chars().take(160).collect();
            if let Some((_, label)) = secret_patterns().iter().find(|(re, _)| re.is_match(added)) {
                out.push(Finding { kind: "secret".into(), path: path.clone(), line: line_no, text: format!("{label}: {shown}") });
            } else if added.starts_with("<<<<<<< ") || added == "=======" || added.starts_with(">>>>>>> ") {
                out.push(Finding { kind: "conflict".into(), path: path.clone(), line: line_no, text: shown });
            } else if debug_pattern().is_match(added) {
                out.push(Finding { kind: "debug".into(), path: path.clone(), line: line_no, text: shown });
            }
            line_no += 1;
            if out.len() >= 200 {
                break;
            }
        }
    }
    out
}

#[tauri::command]
pub async fn git_precommit_scan(repo_path: String) -> Result<Vec<Finding>, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let diff = run_git(&root, &["diff", "--staged", "-U0", "--no-color", "--no-ext-diff"]).unwrap_or_default();
        let mut findings = scan_diff(&diff);
        let names = run_git(&root, &["diff", "--staged", "--name-only", "--diff-filter=AM", "-z"]).unwrap_or_default();
        for name in names.split('\0').filter(|n| !n.is_empty()) {
            let file = name.rsplit('/').next().unwrap_or(name);
            if file == ".env" || (file.starts_with(".env.") && !file.ends_with(".example") && !file.ends_with(".sample")) {
                findings.push(Finding { kind: "env".into(), path: name.to_string(), line: 0, text: String::new() });
            }
            let size = run_git(&root, &["cat-file", "-s", &format!(":0:{name}")]).ok().and_then(|s| s.trim().parse::<u64>().ok()).unwrap_or(0);
            if size > 5 * 1024 * 1024 {
                findings.push(Finding { kind: "large".into(), path: name.to_string(), line: 0, text: format!("{:.1} MB", size as f64 / 1_048_576.0) });
            }
        }
        Ok(findings)
    })
    .await
}

// ---------- agents: overlapping worktrees and turns as commits ----------

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Overlap {
    pub path: String,
    /// The branches (or "principal" for the main checkout's own changes) that touch this file
    pub owners: Vec<String>,
}

fn changed_files(checkout: &str, base: Option<&str>) -> std::collections::BTreeSet<String> {
    let mut files = std::collections::BTreeSet::new();
    let status = run_git(checkout, &["status", "--porcelain=v1", "-z", "-uall"]).unwrap_or_default();
    let mut parts = status.split('\0');
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        if entry.starts_with('R') || entry.starts_with('C') {
            parts.next();
        }
        files.insert(entry[3..].to_string());
    }
    if let Some(base) = base {
        let committed = run_git(checkout, &["diff", "--name-only", "-z", &format!("{base}...HEAD")]).unwrap_or_default();
        files.extend(committed.split('\0').filter(|f| !f.is_empty()).map(|f| f.to_string()));
    }
    files
}

/// Files that more than one worktree (one agent each) is changing: they will collide when merged.
#[tauri::command]
pub async fn git_worktree_overlap(repo_path: String) -> Result<Vec<Overlap>, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        let list = run_git(&root, &["worktree", "list", "--porcelain"])?;
        let mut checkouts: Vec<(String, String)> = Vec::new();
        let mut path = String::new();
        for line in list.lines().chain(std::iter::once("")) {
            if let Some(rest) = line.strip_prefix("worktree ") {
                path = rest.trim().to_string();
            } else if let Some(rest) = line.strip_prefix("branch ") {
                checkouts.push((path.clone(), rest.trim().trim_start_matches("refs/heads/").to_string()));
            } else if line == "detached" {
                checkouts.push((path.clone(), "detached".into()));
            }
        }
        if checkouts.len() < 2 {
            return Ok(vec![]);
        }
        let main_head = run_git(&checkouts[0].0, &["rev-parse", "HEAD"]).map(|h| h.trim().to_string()).ok();
        let mut owners: std::collections::BTreeMap<String, Vec<String>> = std::collections::BTreeMap::new();
        for (index, (checkout, branch)) in checkouts.iter().enumerate() {
            if !Path::new(checkout).is_dir() {
                continue;
            }
            let label = if index == 0 { "principal".to_string() } else { branch.clone() };
            let base = if index == 0 { None } else { main_head.as_deref() };
            for file in changed_files(checkout, base) {
                owners.entry(file).or_default().push(label.clone());
            }
        }
        Ok(owners.into_iter().filter(|(_, o)| o.len() > 1).map(|(path, owners)| Overlap { path, owners }).collect())
    })
    .await
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TurnCommit {
    /// The snapshot taken when the turn ended
    pub to: String,
    pub files: Vec<String>,
    pub message: String,
}

/// Turns agent turns into one commit each, in order, on the current branch: every commit takes the files of its
/// turn as they were when the turn ended. Changes made after the turns stay in the working tree, and what was
/// staged for other files stays staged. Commit hooks do not run (the commits are built directly).
#[tauri::command]
pub async fn git_commit_turns(repo_path: String, turns: Vec<TurnCommit>) -> Result<Vec<String>, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        if !operation_in_progress(&root).is_empty() {
            return Err("Termina primero la operación de git en curso".into());
        }
        let head = run_git(&root, &["rev-parse", "--verify", "HEAD"]).map_err(|_| "El repositorio necesita al menos un commit".to_string())?.trim().to_string();
        let index_file = git_dir(&root)?.join("maquina-turns-index");
        let index_env = index_file.to_string_lossy().to_string();
        let env: &[(&str, &str)] = &[("GIT_INDEX_FILE", index_env.as_str())];
        let result = (|| {
            run_git_env(&root, &["read-tree", &head], env)?;
            let mut parent = head.clone();
            let mut parent_tree = run_git(&root, &["rev-parse", &format!("{head}^{{tree}}")])?.trim().to_string();
            let mut made = Vec::new();
            let mut touched: Vec<String> = Vec::new();
            for turn in &turns {
                validate_hash(&turn.to)?;
                for file in &turn.files {
                    let rel = rel_path(file)?;
                    let entry = run_git(&root, &["ls-tree", "-z", &turn.to, "--", &rel])?;
                    let entry = entry.trim_end_matches('\0');
                    if let Some((meta, _)) = entry.split_once('\t') {
                        let f: Vec<&str> = meta.split_whitespace().collect();
                        if f.len() == 3 {
                            run_git_env(&root, &["update-index", "--add", "--cacheinfo", &format!("{},{},{}", f[0], f[2], rel)], env)?;
                        }
                    } else {
                        run_git_env(&root, &["update-index", "--force-remove", "--", &rel], env)?;
                    }
                    if !touched.contains(&rel) {
                        touched.push(rel);
                    }
                }
                let tree = run_git_env(&root, &["write-tree"], env)?.trim().to_string();
                if tree == parent_tree {
                    continue;
                }
                let message = if turn.message.trim().is_empty() { "Cambios de un agente".to_string() } else { turn.message.trim().to_string() };
                let commit = run_git(&root, &["commit-tree", &tree, "-p", &parent, "-m", &message])?.trim().to_string();
                made.push(commit.clone());
                parent = commit;
                parent_tree = tree;
            }
            if made.is_empty() {
                return Err("Esos turnos no tienen cambios que no estén ya en el último commit".to_string());
            }
            // only moves the branch if nobody committed meanwhile
            run_git(&root, &["update-ref", "-m", "maquina: commits de turnos de agentes", "HEAD", &parent, &head])?;
            // the real staging area now matches the new commits for those files; everything else stays as it was
            let mut reset = vec!["reset", "-q", "HEAD", "--"];
            reset.extend(touched.iter().map(|s| s.as_str()));
            let _ = run_git(&root, &reset);
            Ok(made)
        })();
        let _ = std::fs::remove_file(&index_file);
        result
    })
    .await
}

// ---------- GitHub pull requests through `gh` ----------

#[derive(Deserialize, Debug)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GhAction {
    Status,
    PrList,
    PrView { number: u32 },
    PrCreate { title: String, body: String, base: Option<String>, draft: bool },
    PrCheckout { number: u32 },
    PrComment { number: u32, body: String },
    PrMerge { number: u32, method: String },
}

fn run_gh(repo: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("gh");
    cmd.current_dir(repo)
        .args(args)
        .stdin(Stdio::null())
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1");
    #[cfg(target_os = "windows")]
    cmd.creation_flags(crate::git_ops::CREATE_NO_WINDOW);
    let output = cmd.output().map_err(|_| "gh no está instalado. Instálalo desde cli.github.com y ejecuta «gh auth login».".to_string())?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() { String::from_utf8_lossy(&output.stdout).trim().to_string() } else { stderr })
    }
}

fn json(text: &str) -> Result<serde_json::Value, String> {
    serde_json::from_str(text).map_err(|e| format!("Respuesta de gh no válida: {e}"))
}

#[tauri::command]
pub async fn gh_action(repo_path: String, action: GhAction) -> Result<serde_json::Value, String> {
    blocking(move || {
        let root = repo_root(&repo_path)?;
        match action {
            GhAction::Status => {
                let installed = run_gh(&root, &["--version"]).is_ok();
                let authenticated = installed && run_gh(&root, &["auth", "status"]).is_ok();
                let repo = if authenticated { run_gh(&root, &["repo", "view", "--json", "nameWithOwner,defaultBranchRef,url"]).ok().and_then(|t| json(&t).ok()) } else { None };
                Ok(serde_json::json!({ "installed": installed, "authenticated": authenticated, "repo": repo }))
            }
            GhAction::PrList => json(&run_gh(&root, &[
                "pr", "list", "--state", "open", "--limit", "40",
                "--json", "number,title,state,isDraft,headRefName,baseRefName,author,url,updatedAt,reviewDecision,statusCheckRollup,additions,deletions",
            ])?),
            GhAction::PrView { number } => json(&run_gh(&root, &[
                "pr", "view", &number.to_string(),
                "--json", "number,title,body,state,isDraft,url,headRefName,baseRefName,author,comments,reviews,statusCheckRollup,additions,deletions,changedFiles,mergeable,reviewDecision",
            ])?),
            GhAction::PrCreate { title, body, base, draft } => {
                if title.trim().is_empty() {
                    return Err("El pull request necesita un título".into());
                }
                let mut args = vec!["pr", "create", "--title", title.trim(), "--body", body.as_str()];
                let base_name;
                if let Some(b) = base.filter(|b| !b.trim().is_empty()) {
                    ref_name(b.trim())?;
                    base_name = b.trim().to_string();
                    args.extend(["--base", base_name.as_str()]);
                }
                if draft {
                    args.push("--draft");
                }
                let url = run_gh(&root, &args)?;
                Ok(serde_json::json!({ "url": url.trim().lines().last().unwrap_or("").to_string() }))
            }
            GhAction::PrCheckout { number } => run_gh(&root, &["pr", "checkout", &number.to_string()]).map(|o| serde_json::json!({ "output": o.trim() })),
            GhAction::PrComment { number, body } => {
                if body.trim().is_empty() {
                    return Err("El comentario está vacío".into());
                }
                run_gh(&root, &["pr", "comment", &number.to_string(), "--body", body.trim()]).map(|o| serde_json::json!({ "output": o.trim() }))
            }
            GhAction::PrMerge { number, method } => {
                let flag = match method.as_str() { "squash" => "--squash", "rebase" => "--rebase", _ => "--merge" };
                run_gh(&root, &["pr", "merge", &number.to_string(), flag]).map(|o| serde_json::json!({ "output": o.trim() }))
            }
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_repo(name: &str) -> (PathBuf, String) {
        let base = std::env::temp_dir().join(format!("maquina-gitmore-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let r = base.to_string_lossy().to_string();
        run_git(&r, &["init", "-q", "-b", "main"]).unwrap();
        run_git(&r, &["config", "user.email", "t@t.t"]).unwrap();
        run_git(&r, &["config", "user.name", "t"]).unwrap();
        run_git(&r, &["config", "core.autocrlf", "false"]).unwrap();
        (base, r)
    }

    #[test]
    fn status_v2_reads_branch_counts_renames_and_conflicts() {
        let raw = "# branch.oid 0123456789abcdef\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
1 .M N... 100644 100644 100644 aaa bbb src/a b.ts\0\
2 R. N... 100644 100644 100644 aaa bbb R100 nuevo.ts\0viejo.ts\0\
u UU N... 100644 100644 100644 100644 aaa bbb ccc conflicto.ts\0? suelto.txt\0";
        let s = parse_status_v2(raw);
        assert_eq!((s.branch.as_str(), s.head.as_str(), s.ahead, s.behind), ("main", "0123456", 2, 1));
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert!(s.has_commits);
        assert_eq!(s.files.len(), 4);
        assert_eq!(s.files[0].path, "src/a b.ts");
        assert!(s.files[0].unstaged && !s.files[0].staged);
        assert_eq!(s.files[1].orig_path.as_deref(), Some("viejo.ts"));
        assert!(s.files[1].staged && !s.files[1].unstaged);
        assert!(s.files[2].conflicted);
        assert!(s.files[3].untracked);
    }

    #[test]
    fn blame_groups_carry_their_commit_details() {
        let h1 = "a".repeat(40);
        let h2 = "b".repeat(40);
        let raw = format!("{h1} 1 1 2\nauthor Ana\nauthor-time 100\nsummary uno\nfilename f\n\tl1\n{h1} 2 2\n\tl2\n{h2} 3 3 1\nauthor Bo\nauthor-time 200\nsummary dos\nfilename f\n\tl3\n{h1} 4 4 1\nfilename f\n\tl4\n");
        let b = parse_blame(&raw);
        assert_eq!(b.len(), 3);
        assert_eq!((b[0].start, b[0].count, b[0].author.as_str()), (1, 2, "Ana"));
        assert_eq!((b[1].start, b[1].author.as_str(), b[1].summary.as_str()), (3, "Bo", "dos"));
        assert_eq!((b[2].start, b[2].author.as_str(), b[2].timestamp), (4, "Ana", 100));
    }

    #[test]
    fn scan_finds_secrets_debug_lines_and_conflict_markers() {
        let diff = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -0,0 +10,4 @@\n+const k = \"sk-ant-abcdefghijklmnopqrstuvwxyz012345\";\n+console.log(k);\n+<<<<<<< HEAD\n+const ok = 1;\n";
        let f = scan_diff(diff);
        assert_eq!(f.iter().map(|x| (x.kind.as_str(), x.line)).collect::<Vec<_>>(), vec![("secret", 10), ("debug", 11), ("conflict", 12)]);
        assert!(f.iter().all(|x| x.path == "x.ts"));
    }

    #[test]
    fn tracking_text() {
        assert_eq!(parse_track("[ahead 3, behind 1]"), (3, 1, false));
        assert_eq!(parse_track("[gone]"), (0, 0, true));
        assert_eq!(parse_track(""), (0, 0, false));
    }

    #[test]
    fn hunk_patches_stage_and_discard_part_of_a_file() {
        let (base, r) = temp_repo("hunk");
        let lines: Vec<String> = (1..=30).map(|n| format!("l{n}")).collect();
        std::fs::write(base.join("a.txt"), lines.join("\n") + "\n").unwrap();
        run_git(&r, &["add", "-A"]).unwrap();
        run_git(&r, &["commit", "-q", "-m", "init"]).unwrap();
        let mut changed = lines.clone();
        changed[1] = "DOS".into();
        changed[27] = "VEINTIOCHO".into();
        std::fs::write(base.join("a.txt"), changed.join("\n") + "\n").unwrap();
        let first_hunk = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n l1\n-l2\n+DOS\n l3\n";
        tauri::async_runtime::block_on(git_apply_patch(r.clone(), first_hunk.into(), true, false)).unwrap();
        let staged = run_git(&r, &["diff", "--staged"]).unwrap();
        assert!(staged.contains("+DOS") && !staged.contains("VEINTIOCHO"), "{staged}");
        let second = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -27,3 +27,3 @@\n l27\n-l28\n+VEINTIOCHO\n l29\n";
        tauri::async_runtime::block_on(git_apply_patch(r.clone(), second.into(), false, true)).unwrap();
        let text = std::fs::read_to_string(base.join("a.txt")).unwrap();
        assert!(text.contains("DOS") && text.contains("l28\n") && !text.contains("VEINTIOCHO"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn turns_become_commits_and_later_edits_stay_uncommitted() {
        let (base, r) = temp_repo("turns");
        std::fs::write(base.join("a.txt"), "uno\n").unwrap();
        std::fs::write(base.join("b.txt"), "b\n").unwrap();
        run_git(&r, &["add", "-A"]).unwrap();
        run_git(&r, &["commit", "-q", "-m", "init"]).unwrap();
        use tauri::async_runtime::block_on;
        // turn 1 edits a.txt, turn 2 creates c.txt and deletes b.txt, then the user edits a.txt again
        std::fs::write(base.join("a.txt"), "dos\n").unwrap();
        let t1 = block_on(crate::git_ops::git_snapshot_create(r.clone(), "t1".into())).unwrap();
        std::fs::write(base.join("c.txt"), "c\n").unwrap();
        std::fs::remove_file(base.join("b.txt")).unwrap();
        let t2 = block_on(crate::git_ops::git_snapshot_create(r.clone(), "t2".into())).unwrap();
        std::fs::write(base.join("a.txt"), "tres\n").unwrap();
        let made = block_on(git_commit_turns(r.clone(), vec![
            TurnCommit { to: t1.hash.clone(), files: vec!["a.txt".into()], message: "turno uno".into() },
            TurnCommit { to: t2.hash.clone(), files: vec!["c.txt".into(), "b.txt".into()], message: "turno dos".into() },
        ])).unwrap();
        assert_eq!(made.len(), 2);
        let log = run_git(&r, &["log", "--format=%s"]).unwrap();
        assert_eq!(log.lines().collect::<Vec<_>>(), vec!["turno dos", "turno uno", "init"]);
        assert_eq!(run_git(&r, &["show", "HEAD~1:a.txt"]).unwrap(), "dos\n");
        assert!(run_git(&r, &["show", "HEAD:b.txt"]).is_err());
        assert_eq!(run_git(&r, &["show", "HEAD:c.txt"]).unwrap(), "c\n");
        // only the later edit is left
        let status = run_git(&r, &["status", "--porcelain"]).unwrap();
        assert_eq!(status.trim(), "M a.txt");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn actions_commit_stash_undo_and_conflicts() {
        let (base, r) = temp_repo("actions");
        use tauri::async_runtime::block_on;
        std::fs::write(base.join("a.txt"), "base\n").unwrap();
        run_git(&r, &["add", "-A"]).unwrap();
        run_git(&r, &["commit", "-q", "-m", "init"]).unwrap();
        // stash and get it back
        std::fs::write(base.join("a.txt"), "cambio\n").unwrap();
        block_on(git_action(r.clone(), GitAction::StashPush { message: Some("guardado".into()), include_untracked: true, paths: None })).unwrap();
        assert_eq!(std::fs::read_to_string(base.join("a.txt")).unwrap(), "base\n");
        let stashes = block_on(git_stash_list(r.clone())).unwrap();
        assert_eq!(stashes.len(), 1);
        assert!(stashes[0].message.contains("guardado"));
        block_on(git_action(r.clone(), GitAction::StashApply { index: 0, pop: true })).unwrap();
        assert_eq!(std::fs::read_to_string(base.join("a.txt")).unwrap(), "cambio\n");
        // commit, then undo it: the change goes back to the staging area
        run_git(&r, &["add", "-A"]).unwrap();
        block_on(git_action(r.clone(), GitAction::Commit { message: "segundo".into(), amend: false })).unwrap();
        block_on(git_action(r.clone(), GitAction::UndoLastCommit)).unwrap();
        let s = block_on(git_status_ex(r.clone())).unwrap();
        assert!(s.files.iter().any(|f| f.path == "a.txt" && f.staged));
        block_on(git_action(r.clone(), GitAction::Commit { message: "segundo".into(), amend: false })).unwrap();
        // a conflicting merge stays open, then one side wins and it finishes
        block_on(git_action(r.clone(), GitAction::BranchCreate { name: "otra".into(), start: Some("HEAD~1".into()), checkout: true })).unwrap();
        std::fs::write(base.join("a.txt"), "suya\n").unwrap();
        run_git(&r, &["commit", "-qam", "suya"]).unwrap();
        block_on(git_action(r.clone(), GitAction::Checkout { target: "main".into() })).unwrap();
        assert!(block_on(git_action(r.clone(), GitAction::Merge { branch: "otra".into() })).is_err());
        let s = block_on(git_status_ex(r.clone())).unwrap();
        assert_eq!(s.operation, "merge");
        assert!(s.files.iter().any(|f| f.path == "a.txt" && f.conflicted));
        assert_eq!(block_on(git_show_file(r.clone(), ":3".into(), "a.txt".into())).unwrap().as_deref(), Some("suya\n"));
        block_on(git_action(r.clone(), GitAction::TakeSide { path: "a.txt".into(), theirs: true })).unwrap();
        block_on(git_action(r.clone(), GitAction::Continue)).unwrap();
        let s = block_on(git_status_ex(r.clone())).unwrap();
        assert_eq!(s.operation, "");
        assert_eq!(std::fs::read_to_string(base.join("a.txt")).unwrap(), "suya\n");
        let graph = block_on(git_log_graph(r.clone(), 50, 0, true, None)).unwrap();
        assert_eq!(graph[0].parents.len(), 2);
        let details = block_on(git_commit_details(r.clone(), graph[0].parents[1].clone())).unwrap();
        assert_eq!(details.files.len(), 1);
        assert!(block_on(git_action(r.clone(), GitAction::Discard { paths: vec!["../fuera".into()] })).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn overlap_spots_two_worktrees_on_the_same_file() {
        let (base, r) = temp_repo("overlap");
        use tauri::async_runtime::block_on;
        std::fs::write(base.join("a.txt"), "a\n").unwrap();
        run_git(&r, &["add", "-A"]).unwrap();
        run_git(&r, &["commit", "-q", "-m", "init"]).unwrap();
        let wt = std::env::temp_dir().join(format!("maquina-gitmore-overlap-wt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&wt);
        run_git(&r, &["worktree", "add", "-q", "-b", "agente/x", &wt.to_string_lossy()]).unwrap();
        std::fs::write(wt.join("a.txt"), "x\n").unwrap();
        std::fs::write(base.join("a.txt"), "main\n").unwrap();
        let o = block_on(git_worktree_overlap(r.clone())).unwrap();
        assert_eq!(o, vec![Overlap { path: "a.txt".into(), owners: vec!["principal".into(), "agente/x".into()] }]);
        let _ = run_git(&r, &["worktree", "remove", "--force", &wt.to_string_lossy()]);
        let _ = std::fs::remove_dir_all(&base);
    }
}
