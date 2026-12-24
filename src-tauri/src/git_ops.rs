use serde::Serialize;
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x08000000;

pub(crate) const MAX_DIFF_BYTES: usize = 1024 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES: u64 = 256 * 1024;

pub(crate) fn normalize_repo_path(repo_path: &str) -> String {
    let trimmed = repo_path.trim();
    if trimmed.is_empty() {
        return crate::fs_ops::get_default_cwd();
    }
    trimmed.to_string()
}

/// git never needs an interactive prompt here and must treat every path argument literally
/// (no `:(glob)` / `:(top)` pathspec magic coming from file names).
pub(crate) fn run_git(repo_path: &str, args: &[&str]) -> Result<String, String> {
    let clean_repo = normalize_repo_path(repo_path);
    let mut cmd = Command::new("git");
    cmd.current_dir(&clean_repo)
        .args(args)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        // read-only polling must not fight with the user's own git commands over index.lock
        .env("GIT_OPTIONAL_LOCKS", "0");
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd
        .output()
        .map_err(|e| format!("Error ejecutando git: {e}"))?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Err(if !stderr.is_empty() { stderr } else { stdout })
    }
}

/// git spawns block; keep them off the async runtime's worker threads so the UI/IPC never stalls.
pub(crate) async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Tarea git interrumpida: {e}"))?
}

/// Rejects branch names that git could read as an option or that are not valid ref names.
pub(crate) fn validate_branch_name(repo_path: &str, branch: &str) -> Result<(), String> {
    if branch.is_empty() {
        return Err("El nombre de la rama no puede estar vacío".to_string());
    }
    if branch.starts_with('-') || branch.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!("Nombre de rama inválido: '{branch}'"));
    }
    run_git(repo_path, &["check-ref-format", "--branch", branch])
        .map(|_| ())
        .map_err(|_| format!("Nombre de rama inválido: '{branch}'"))
}

/// Parses `git status --porcelain=v1 -z`: entries are `XY path\0`, renames/copies add `orig\0`.
fn parse_status_z(raw: &str) -> Vec<GitFileStatus> {
    let mut files = Vec::new();
    let mut parts = raw.split('\0');
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let mut chars = entry.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        let path: String = entry.chars().skip(3).collect();
        if matches!(x, 'R' | 'C') {
            parts.next(); // original path, not needed
        }
        files.push(GitFileStatus {
            path,
            index_status: x.to_string(),
            worktree_status: y.to_string(),
            staged: x != ' ' && x != '?',
        });
    }
    files
}

#[derive(Serialize, Clone)]
pub struct GitFileStatus {
    pub path: String,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
}

#[derive(Serialize, Clone)]
pub struct GitCommitItem {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub date: String,
    pub timestamp: i64,
    pub subject: String,
    pub refs: String,
}

#[derive(Serialize, Clone)]
pub struct GitWorktreeItem {
    pub path: String,
    pub head: String,
    pub branch: String,
}

#[derive(Serialize, Clone)]
pub struct GitRepoOverview {
    pub is_repo: bool,
    /// Top folder of the repository, also when asked from a subfolder
    pub root: String,
    pub branch: String,
    pub remote_url: String,
    pub files: Vec<GitFileStatus>,
    pub branches: Vec<String>,
    pub commits: Vec<GitCommitItem>,
    pub worktrees: Vec<GitWorktreeItem>,
}

#[tauri::command]
pub async fn git_repo_overview(repo_path: String) -> Result<GitRepoOverview, String> {
    blocking(move || repo_overview_blocking(repo_path)).await
}

fn repo_overview_blocking(repo_path: String) -> Result<GitRepoOverview, String> {
    let inside = run_git(&repo_path, &["rev-parse", "--is-inside-work-tree"]);
    if inside.is_err() {
        return Ok(GitRepoOverview {
            is_repo: false,
            root: String::new(),
            branch: String::new(),
            remote_url: String::new(),
            files: vec![],
            branches: vec![],
            commits: vec![],
            worktrees: vec![],
        });
    }

    // Status paths are relative to the top folder, so every later call runs there
    let root = run_git(&repo_path, &["rev-parse", "--show-toplevel"])
        .map(|r| r.trim().to_string())
        .ok()
        .filter(|r| !r.is_empty())
        .map(|r| if cfg!(windows) { r.replace('/', "\\") } else { r })
        .unwrap_or(repo_path);
    let repo_path = root.clone();

    let branch = run_git(&repo_path, &["branch", "--show-current"])
        .unwrap_or_else(|_| "HEAD".to_string())
        .trim()
        .to_string();

    let remote_url = run_git(&repo_path, &["remote", "get-url", "origin"])
        .unwrap_or_default()
        .trim()
        .to_string();

    let status_raw =
        run_git(&repo_path, &["status", "--porcelain=v1", "-z", "-uall"]).unwrap_or_default();
    let files = parse_status_z(&status_raw);

    let branches_raw =
        run_git(&repo_path, &["branch", "--format=%(refname:short)"]).unwrap_or_default();
    let branches: Vec<String> = branches_raw
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let log_raw = run_git(
        &repo_path,
        &[
            "log",
            "-n",
            "30",
            "--pretty=format:%H\t%h\t%an\t%ar\t%at\t%s\t%D",
        ],
    )
    .unwrap_or_default();

    let mut commits = Vec::new();
    for line in log_raw.lines() {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() >= 6 {
            commits.push(GitCommitItem {
                hash: parts[0].to_string(),
                short_hash: parts[1].to_string(),
                author: parts[2].to_string(),
                date: parts[3].to_string(),
                // seconds since the epoch: the UI words it in its own language ("%ar" is always English)
                timestamp: parts[4].trim().parse().unwrap_or(0),
                subject: parts[5].to_string(),
                refs: parts.get(6).copied().unwrap_or("").to_string(),
            });
        }
    }

    let wt_raw = run_git(&repo_path, &["worktree", "list", "--porcelain"]).unwrap_or_default();
    let mut worktrees = Vec::new();
    let mut cur_path = String::new();
    let mut cur_head = String::new();
    let mut cur_branch = String::new();

    for line in wt_raw.lines() {
        if let Some(rest) = line.strip_prefix("worktree ") {
            if !cur_path.is_empty() {
                worktrees.push(GitWorktreeItem {
                    path: cur_path.clone(),
                    head: cur_head.clone(),
                    branch: cur_branch.clone(),
                });
            }
            cur_path = rest.trim().to_string();
            cur_head.clear();
            cur_branch = "detached".to_string();
        } else if let Some(rest) = line.strip_prefix("HEAD ") {
            cur_head = rest.trim().chars().take(7).collect();
        } else if let Some(rest) = line.strip_prefix("branch ") {
            cur_branch = rest
                .trim()
                .strip_prefix("refs/heads/")
                .unwrap_or(rest.trim())
                .to_string();
        }
    }
    if !cur_path.is_empty() {
        worktrees.push(GitWorktreeItem {
            path: cur_path,
            head: cur_head,
            branch: cur_branch,
        });
    }

    Ok(GitRepoOverview {
        is_repo: true,
        root,
        branch: if branch.is_empty() {
            "main (sin commits)".to_string()
        } else {
            branch
        },
        remote_url,
        files,
        branches,
        commits,
        worktrees,
    })
}

#[tauri::command]
pub async fn git_file_diff(
    repo_path: String,
    file_path: Option<String>,
    staged: bool,
) -> Result<String, String> {
    blocking(move || {
        let clean_repo = normalize_repo_path(&repo_path);
        let mut args = vec!["diff"];
        if staged {
            args.push("--staged");
        }
        if let Some(ref fp) = file_path {
            if !fp.is_empty() {
                args.push("--");
                args.push(fp.as_str());
            }
        }
        let mut diff = run_git(&clean_repo, &args)?;
        if diff.len() > MAX_DIFF_BYTES {
            let mut cut = MAX_DIFF_BYTES;
            while !diff.is_char_boundary(cut) {
                cut -= 1;
            }
            diff.truncate(cut);
            diff.push_str("\n… diff truncado (supera 1 MB) …\n");
        }

        // Unstaged diff of an untracked file is empty: show its content as an "added" preview instead.
        if diff.trim().is_empty() && !staged {
            if let Some(fp) = file_path {
                let rel = std::path::Path::new(&fp);
                // Only repo-relative paths without `..`: this must never read arbitrary files
                let safe = rel.is_relative()
                    && !rel
                        .components()
                        .any(|c| matches!(c, std::path::Component::ParentDir));
                let full = std::path::Path::new(&clean_repo).join(rel);
                let small_enough = std::fs::metadata(&full)
                    .map(|m| m.len() <= MAX_UNTRACKED_PREVIEW_BYTES)
                    .unwrap_or(false);
                if safe && full.is_file() && small_enough {
                    if let Ok(content) = std::fs::read_to_string(&full) {
                        let formatted: String = content
                            .lines()
                            .take(200)
                            .map(|l| format!("+{l}\n"))
                            .collect();
                        return Ok(format!(
                            "--- /dev/null\n+++ b/{fp}\n@@ Archivo nuevo (untracked) @@\n{formatted}"
                        ));
                    }
                }
            }
        }
        Ok(diff)
    })
    .await
}

#[tauri::command]
pub async fn git_stage_file(repo_path: String, file_path: String) -> Result<(), String> {
    blocking(move || run_git(&repo_path, &["add", "--", &file_path]).map(|_| ())).await
}

#[tauri::command]
pub async fn git_unstage_file(repo_path: String, file_path: String) -> Result<(), String> {
    blocking(move || {
        run_git(&repo_path, &["restore", "--staged", "--", &file_path])
            // Repos without any commit have no HEAD to restore from
            .or_else(|_| run_git(&repo_path, &["rm", "--cached", "-q", "--", &file_path]))
            .map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn git_stage_all(repo_path: String) -> Result<(), String> {
    blocking(move || run_git(&repo_path, &["add", "-A"]).map(|_| ())).await
}

#[tauri::command]
pub async fn git_commit_changes(repo_path: String, message: String) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("El mensaje del commit no puede estar vacío".to_string());
    }
    blocking(move || run_git(&repo_path, &["commit", "-m", message.trim()])).await
}

#[tauri::command]
pub async fn git_checkout_branch(
    repo_path: String,
    branch: String,
    create_new: bool,
) -> Result<String, String> {
    blocking(move || {
        let branch = branch.trim().to_string();
        validate_branch_name(&repo_path, &branch)?;
        if create_new {
            run_git(&repo_path, &["checkout", "-b", &branch])
        } else {
            // `--` after the name makes git treat it strictly as a branch, never as a path
            run_git(&repo_path, &["checkout", &branch, "--"])
        }
    })
    .await
}

#[tauri::command]
pub async fn git_init_repo(repo_path: String) -> Result<String, String> {
    blocking(move || run_git(&repo_path, &["init"])).await
}

/// Turns a branch name into a folder name that is valid on every filesystem.
fn branch_slug(branch: &str) -> String {
    let slug: String = branch
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '-' })
        .collect();
    let slug = slug.trim_matches(|c| c == '-' || c == '.').to_string();
    if slug.is_empty() { "agente".to_string() } else { slug }
}

/// Where the isolated checkouts of `repo_root` live: a sibling folder, so they never pollute the repo itself.
fn worktrees_dir(repo_root: &str) -> std::path::PathBuf {
    let root = std::path::Path::new(repo_root);
    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "repo".to_string());
    root.parent()
        .unwrap_or(root)
        .join(format!("{name}.worktrees"))
}

/// Creates an isolated checkout on its own branch (created from the current HEAD when it does not exist yet)
/// and returns its absolute path. This is what lets several agents edit the same repo without colliding.
#[tauri::command]
pub async fn git_worktree_add(repo_path: String, branch: String) -> Result<String, String> {
    blocking(move || {
        let branch = branch.trim().to_string();
        validate_branch_name(&repo_path, &branch)?;
        let root = run_git(&repo_path, &["rev-parse", "--show-toplevel"])
            .map_err(|_| "Esta carpeta no es un repositorio git".to_string())?;
        let root = root.trim().to_string();
        // A repo without commits has no HEAD to branch from
        run_git(&root, &["rev-parse", "--verify", "HEAD"])
            .map_err(|_| "El repositorio necesita al menos un commit para crear worktrees".to_string())?;

        let dir = worktrees_dir(&root).join(branch_slug(&branch));
        let dir_str = dir.to_string_lossy().to_string();
        if dir.exists() {
            return Err(format!("Ya existe la carpeta {dir_str}"));
        }
        let exists = run_git(&root, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_ok();
        if exists {
            run_git(&root, &["worktree", "add", &dir_str, &branch])?;
        } else {
            run_git(&root, &["worktree", "add", "-b", &branch, &dir_str])?;
        }
        Ok(dir_str)
    })
    .await
}

/// Removes a checkout made by `git_worktree_add`; with `delete_branch` the branch goes too (only when merged
/// unless `force`).
#[tauri::command]
pub async fn git_worktree_remove(
    repo_path: String,
    worktree_path: String,
    branch: Option<String>,
    force: bool,
) -> Result<String, String> {
    blocking(move || {
        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(&worktree_path);
        run_git(&repo_path, &args)?;
        let mut note = String::from("Worktree eliminado");
        if let Some(b) = branch.filter(|b| !b.trim().is_empty()) {
            validate_branch_name(&repo_path, &b)?;
            match run_git(&repo_path, &["branch", if force { "-D" } else { "-d" }, b.as_str()]) {
                Ok(_) => note.push_str(&format!(" y rama {b} borrada")),
                Err(e) => note.push_str(&format!("; la rama {b} se conserva ({e})")),
            }
        }
        Ok(note)
    })
    .await
}

/// Merges `branch` into whatever the main checkout has out; a conflicted merge is aborted so nothing is left half-done.
#[tauri::command]
pub async fn git_merge_branch(repo_path: String, branch: String) -> Result<String, String> {
    blocking(move || {
        let branch = branch.trim().to_string();
        validate_branch_name(&repo_path, &branch)?;
        match run_git(&repo_path, &["merge", "--no-ff", "--no-edit", &branch]) {
            Ok(out) => Ok(out),
            Err(e) => {
                let _ = run_git(&repo_path, &["merge", "--abort"]);
                Err(format!("No se pudo fusionar {branch} (se deshizo): {e}"))
            }
        }
    })
    .await
}

/// Everything `branch` adds on top of the current HEAD (what a merge would bring in).
#[tauri::command]
pub async fn git_branch_diff(repo_path: String, branch: String) -> Result<String, String> {
    blocking(move || {
        let branch = branch.trim().to_string();
        validate_branch_name(&repo_path, &branch)?;
        let mut diff = run_git(&repo_path, &["diff", &format!("HEAD...{branch}")])?;
        if diff.len() > MAX_DIFF_BYTES {
            let mut cut = MAX_DIFF_BYTES;
            while !diff.is_char_boundary(cut) {
                cut -= 1;
            }
            diff.truncate(cut);
            diff.push_str("\n… diff truncado (supera 1 MB) …\n");
        }
        Ok(diff)
    })
    .await
}

#[derive(Serialize, Clone, Default)]
pub struct WorktreeStats {
    pub path: String,
    /// commits on the branch that the current HEAD does not have yet
    pub ahead: u32,
    pub files: u32,
    pub insertions: u32,
    pub deletions: u32,
    /// files with uncommitted changes inside the worktree
    pub dirty: u32,
}

fn parse_shortstat(s: &str) -> (u32, u32, u32) {
    // " 3 files changed, 10 insertions(+), 2 deletions(-)"
    let (mut f, mut i, mut d) = (0, 0, 0);
    for part in s.split(',') {
        let n: u32 = part
            .split_whitespace()
            .next()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        if part.contains("file") {
            f = n;
        } else if part.contains("insertion") {
            i = n;
        } else if part.contains("deletion") {
            d = n;
        }
    }
    (f, i, d)
}

/// What each agent's branch has produced compared with the main checkout, for the review list.
#[tauri::command]
pub async fn git_worktree_stats(
    repo_path: String,
    items: Vec<(String, String)>,
) -> Result<Vec<WorktreeStats>, String> {
    blocking(move || {
        let mut out = Vec::new();
        for (path, branch) in items {
            let mut st = WorktreeStats { path: path.clone(), ..Default::default() };
            if !branch.is_empty() && branch != "detached" && validate_branch_name(&repo_path, &branch).is_ok() {
                st.ahead = run_git(&repo_path, &["rev-list", "--count", &format!("HEAD..{branch}")])
                    .ok()
                    .and_then(|v| v.trim().parse().ok())
                    .unwrap_or(0);
                let short = run_git(&repo_path, &["diff", "--shortstat", &format!("HEAD...{branch}")]).unwrap_or_default();
                let (f, i, d) = parse_shortstat(&short);
                st.files = f;
                st.insertions = i;
                st.deletions = d;
            }
            st.dirty = run_git(&path, &["status", "--porcelain"])
                .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count() as u32)
                .unwrap_or(0);
            out.push(st);
        }
        Ok(out)
    })
    .await
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshots: a full copy of the working tree (untracked files included, .gitignore respected) stored as a commit
// under refs/maquina/snapshots/. They never touch the user's branch, index or stash, so an agent can be recorded
// and undone safely.

const SNAPSHOT_REF_PREFIX: &str = "refs/maquina/snapshots/";

pub(crate) fn run_git_env(repo_path: &str, args: &[&str], envs: &[(&str, &str)]) -> Result<String, String> {
    let clean_repo = normalize_repo_path(repo_path);
    let mut cmd = Command::new("git");
    cmd.current_dir(&clean_repo)
        .args(args)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1");
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().map_err(|e| format!("Error ejecutando git: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() { String::from_utf8_lossy(&output.stdout).trim().to_string() } else { stderr })
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct SnapshotInfo {
    pub hash: String,
    pub label: String,
    /// unix seconds
    pub at: i64,
}

fn create_snapshot_blocking(repo_path: &str, label: &str) -> Result<SnapshotInfo, String> {
    let root = run_git(repo_path, &["rev-parse", "--show-toplevel"])
        .map_err(|_| "Esta carpeta no es un repositorio git".to_string())?;
    let root = root.trim().to_string();
    let git_dir = run_git(&root, &["rev-parse", "--absolute-git-dir"])?.trim().to_string();

    // A private index: the user's staged state stays exactly as it was. Unique per call, because two agents in the
    // same repo can finish a turn at the same moment.
    let tmp_index = format!("{git_dir}/maquina-snapshot-index-{}-{}", std::process::id(), uuid::Uuid::new_v4().simple());
    let _ = std::fs::remove_file(&tmp_index);
    let result = (|| -> Result<SnapshotInfo, String> {
        let index_env = [("GIT_INDEX_FILE", tmp_index.as_str())];
        let has_head = run_git(&root, &["rev-parse", "--verify", "HEAD"]).is_ok();
        // Starting from a copy of the real index keeps its file timestamps, so `add -A` only re-reads files that
        // changed instead of hashing the whole repository (agent turns take two snapshots each). `add -A` then
        // brings it to the working tree either way, so what is staged does not change the result.
        let copied = std::fs::copy(std::path::Path::new(&git_dir).join("index"), &tmp_index).is_ok();
        if !copied && has_head {
            run_git_env(&root, &["read-tree", "HEAD"], &index_env)?;
        }
        run_git_env(&root, &["add", "-A"], &index_env)?;
        let tree = run_git_env(&root, &["write-tree"], &index_env)?.trim().to_string();
        let message = format!("maquina snapshot: {}", label.trim());
        let commit_env = [
            ("GIT_AUTHOR_NAME", "Maquina"),
            ("GIT_AUTHOR_EMAIL", "maquina@localhost"),
            ("GIT_COMMITTER_NAME", "Maquina"),
            ("GIT_COMMITTER_EMAIL", "maquina@localhost"),
        ];
        let head = if has_head { run_git(&root, &["rev-parse", "HEAD"])?.trim().to_string() } else { String::new() };
        let mut args = vec!["commit-tree", tree.as_str(), "-m", message.as_str()];
        if has_head {
            args.push("-p");
            args.push(head.as_str());
        }
        let hash = run_git_env(&root, &args, &commit_env)?.trim().to_string();
        let at = chrono::Utc::now().timestamp();
        let reference = format!("{SNAPSHOT_REF_PREFIX}{at}-{}", &hash[..hash.len().min(8)]);
        run_git(&root, &["update-ref", &reference, &hash])?;
        Ok(SnapshotInfo { hash, label: label.trim().to_string(), at })
    })();
    let _ = std::fs::remove_file(&tmp_index);
    result
}

#[tauri::command]
pub async fn git_snapshot_create(repo_path: String, label: String) -> Result<SnapshotInfo, String> {
    blocking(move || create_snapshot_blocking(&repo_path, &label)).await
}

#[tauri::command]
pub async fn git_snapshot_list(repo_path: String) -> Result<Vec<SnapshotInfo>, String> {
    blocking(move || {
        let raw = run_git(
            &repo_path,
            &[
                "for-each-ref",
                "--sort=-creatordate",
                "--format=%(objectname)\t%(creatordate:unix)\t%(contents:subject)",
                SNAPSHOT_REF_PREFIX,
            ],
        )
        .unwrap_or_default();
        Ok(raw
            .lines()
            .filter_map(|l| {
                let mut p = l.splitn(3, '\t');
                let hash = p.next()?.to_string();
                let at = p.next()?.parse().ok()?;
                let label = p.next().unwrap_or("").trim_start_matches("maquina snapshot: ").to_string();
                Some(SnapshotInfo { hash, label, at })
            })
            .collect())
    })
    .await
}

pub(crate) fn validate_hash(hash: &str) -> Result<(), String> {
    if hash.len() >= 7 && hash.len() <= 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("Identificador de instantánea inválido".to_string())
    }
}

/// What changed between two snapshots (or between a snapshot and the current files when `to` is empty).
#[tauri::command]
pub async fn git_snapshot_diff(repo_path: String, from: String, to: Option<String>) -> Result<String, String> {
    blocking(move || {
        validate_hash(&from)?;
        let mut args = vec!["diff".to_string(), "--no-color".to_string(), from.clone()];
        if let Some(t) = to.filter(|t| !t.is_empty()) {
            validate_hash(&t)?;
            args.push(t);
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let mut diff = run_git(&repo_path, &refs)?;
        if diff.len() > MAX_DIFF_BYTES {
            let mut cut = MAX_DIFF_BYTES;
            while !diff.is_char_boundary(cut) {
                cut -= 1;
            }
            diff.truncate(cut);
            diff.push_str("\n… diff truncado (supera 1 MB) …\n");
        }
        Ok(diff)
    })
    .await
}

/// Puts the working files back exactly as they were in the snapshot. A safety snapshot of the current state is taken
/// first, so the restore itself can be undone.
#[tauri::command]
pub async fn git_snapshot_restore(repo_path: String, hash: String) -> Result<SnapshotInfo, String> {
    blocking(move || {
        validate_hash(&hash)?;
        let root = run_git(&repo_path, &["rev-parse", "--show-toplevel"])?.trim().to_string();
        run_git(&root, &["cat-file", "-e", &format!("{hash}^{{commit}}")])
            .map_err(|_| "La instantánea ya no existe".to_string())?;
        let safety = create_snapshot_blocking(&root, "antes de restaurar")?;

        let wanted: std::collections::HashSet<String> = run_git(&root, &["ls-tree", "-r", "-z", "--name-only", &hash])?
            .split('\0')
            .filter(|p| !p.is_empty())
            .map(str::to_string)
            .collect();
        let present = run_git(&root, &["ls-files", "-z", "-c", "-o", "--exclude-standard"])?;
        for path in present.split('\0').filter(|p| !p.is_empty()) {
            if !wanted.contains(path) {
                let _ = std::fs::remove_file(std::path::Path::new(&root).join(path));
            }
        }
        run_git(&root, &["restore", "--source", &hash, "--worktree", "--", "."])?;
        Ok(safety)
    })
    .await
}

// ---------------------------------------------------------------------------------------------------------------
// Agent turns: the terminal takes a snapshot when an agent starts working and another when it stops. These commands
// summarise what one turn changed and put back only those files.

const TURN_LABEL_PREFIX: &str = "maquina snapshot: turno";

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SnapshotFileStat {
    pub path: String,
    /// A added, M modified, D deleted
    pub status: String,
    /// None for binary files
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

/// `git diff --numstat -z --no-renames`: `added\tremoved\tpath\0`, `-` for binary files.
pub(crate) fn parse_numstat_z(raw: &str) -> Vec<(String, Option<u32>, Option<u32>)> {
    raw.split('\0')
        .filter_map(|entry| {
            let entry = entry.trim_start_matches('\n');
            let mut parts = entry.splitn(3, '\t');
            let added = parts.next()?;
            let removed = parts.next()?;
            let path = parts.next()?.to_string();
            if path.is_empty() {
                return None;
            }
            Some((path, added.parse().ok(), removed.parse().ok()))
        })
        .collect()
}

/// `git diff --name-status -z --no-renames`: `X\0path\0` pairs.
pub(crate) fn parse_name_status_z(raw: &str) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    let mut parts = raw.split('\0').filter(|p| !p.is_empty());
    while let (Some(status), Some(path)) = (parts.next(), parts.next()) {
        out.insert(path.to_string(), status.trim().chars().next().unwrap_or('M').to_string());
    }
    out
}

fn snapshot_stat_blocking(repo_path: &str, from: &str, to: &str) -> Result<Vec<SnapshotFileStat>, String> {
    validate_hash(from)?;
    validate_hash(to)?;
    let numstat = run_git(repo_path, &["diff", "--numstat", "-z", "--no-renames", from, to])?;
    let names = run_git(repo_path, &["diff", "--name-status", "-z", "--no-renames", from, to])?;
    let statuses = parse_name_status_z(&names);
    Ok(parse_numstat_z(&numstat)
        .into_iter()
        .map(|(path, added, removed)| SnapshotFileStat {
            status: statuses.get(&path).cloned().unwrap_or_else(|| "M".to_string()),
            path,
            added,
            removed,
        })
        .collect())
}

/// The files one turn changed, with lines added and removed.
#[tauri::command]
pub async fn git_snapshot_stat(repo_path: String, from: String, to: String) -> Result<Vec<SnapshotFileStat>, String> {
    blocking(move || snapshot_stat_blocking(&repo_path, &from, &to)).await
}

/// Only what changed between two snapshots, limited to `path` when given.
#[tauri::command]
pub async fn git_snapshot_file_diff(repo_path: String, from: String, to: String, path: Option<String>) -> Result<String, String> {
    blocking(move || {
        validate_hash(&from)?;
        validate_hash(&to)?;
        let mut args = vec!["diff", "--no-color", "--no-renames", from.as_str(), to.as_str()];
        if let Some(p) = path.as_deref().filter(|p| !p.is_empty()) {
            args.push("--");
            args.push(p);
        }
        let mut diff = run_git(&repo_path, &args)?;
        if diff.len() > MAX_DIFF_BYTES {
            let mut cut = MAX_DIFF_BYTES;
            while !diff.is_char_boundary(cut) {
                cut -= 1;
            }
            diff.truncate(cut);
            diff.push_str("\n… diff truncado (supera 1 MB) …\n");
        }
        Ok(diff)
    })
    .await
}

#[derive(Serialize, Clone, Debug)]
pub struct TurnRevert {
    /// Files put back as they were before the turn
    pub reverted: Vec<String>,
    /// Files of the turn that changed again afterwards; nothing is touched while there are any and `force` is off
    pub conflicts: Vec<String>,
    /// Snapshot of the files just before undoing, so the undo itself can be undone
    pub safety: Option<SnapshotInfo>,
}

fn revert_turn_blocking(repo_path: &str, from: &str, to: &str, force: bool) -> Result<TurnRevert, String> {
    validate_hash(from)?;
    validate_hash(to)?;
    let root = run_git(repo_path, &["rev-parse", "--show-toplevel"])
        .map_err(|_| "Esta carpeta no es un repositorio git".to_string())?
        .trim()
        .to_string();
    for hash in [from, to] {
        run_git(&root, &["cat-file", "-e", &format!("{hash}^{{commit}}")])
            .map_err(|_| "Las instantáneas de este turno ya no existen".to_string())?;
    }
    let changed: Vec<String> = run_git(&root, &["diff", "--name-only", "-z", "--no-renames", from, to])?
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect();
    if changed.is_empty() {
        return Ok(TurnRevert { reverted: vec![], conflicts: vec![], safety: None });
    }
    let safety = create_snapshot_blocking(&root, "turno · antes de deshacer")?;
    let touched: std::collections::HashSet<String> = run_git(&root, &["diff", "--name-only", "-z", "--no-renames", to, &safety.hash])?
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect();
    let conflicts: Vec<String> = changed.iter().filter(|p| touched.contains(*p)).cloned().collect();
    if !conflicts.is_empty() && !force {
        return Ok(TurnRevert { reverted: vec![], conflicts, safety: Some(safety) });
    }

    let mut restore = Vec::new();
    for path in &changed {
        if run_git(&root, &["cat-file", "-e", &format!("{from}:{path}")]).is_ok() {
            restore.push(path.clone());
        } else {
            // created during the turn: undoing it removes the file
            let _ = std::fs::remove_file(std::path::Path::new(&root).join(path));
        }
    }
    for chunk in restore.chunks(100) {
        let mut args = vec!["restore", "--source", from, "--worktree", "--"];
        args.extend(chunk.iter().map(String::as_str));
        run_git(&root, &args)?;
    }
    Ok(TurnRevert { reverted: changed, conflicts, safety: Some(safety) })
}

/// Puts back, as they were before the turn, only the files the turn changed. Files changed again afterwards are
/// reported in `conflicts` and left alone unless `force`.
#[tauri::command]
pub async fn git_snapshot_revert_turn(repo_path: String, from: String, to: String, force: bool) -> Result<TurnRevert, String> {
    blocking(move || revert_turn_blocking(&repo_path, &from, &to, force)).await
}

/// Keeps the newest `keep` turn snapshots of the repository and forgets the rest (git collects them later).
#[tauri::command]
pub async fn git_snapshot_prune_turns(repo_path: String, keep: u32) -> Result<u32, String> {
    blocking(move || {
        let raw = run_git(
            &repo_path,
            &["for-each-ref", "--sort=-creatordate", "--format=%(refname)\t%(contents:subject)", SNAPSHOT_REF_PREFIX],
        )
        .unwrap_or_default();
        let mut removed = 0;
        for (index, line) in raw.lines().filter(|l| l.contains(TURN_LABEL_PREFIX)).enumerate() {
            if index < keep as usize {
                continue;
            }
            if let Some(reference) = line.split('\t').next().filter(|r| r.starts_with(SNAPSHOT_REF_PREFIX)) {
                if run_git(&repo_path, &["update-ref", "-d", reference]).is_ok() {
                    removed += 1;
                }
            }
        }
        Ok(removed)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_roundtrip_restores_files_and_leaves_the_branch_alone() {
        use tauri::async_runtime::block_on;
        let base = std::env::temp_dir().join(format!("maquina-snap-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let r = base.to_string_lossy().to_string();
        run_git(&r, &["init", "-q"]).unwrap();
        run_git(&r, &["config", "user.email", "t@t.t"]).unwrap();
        run_git(&r, &["config", "user.name", "t"]).unwrap();
        std::fs::write(base.join("a.txt"), "uno\n").unwrap();
        run_git(&r, &["add", "-A"]).unwrap();
        run_git(&r, &["commit", "-q", "-m", "init"]).unwrap();
        let head_before = run_git(&r, &["rev-parse", "HEAD"]).unwrap();

        // state A: edited tracked file + a new untracked one
        std::fs::write(base.join("a.txt"), "uno\ndos\n").unwrap();
        std::fs::write(base.join("nuevo.txt"), "hola\n").unwrap();
        let a = block_on(git_snapshot_create(r.clone(), "estado A".into())).unwrap();

        // state B: the agent "breaks" things
        std::fs::write(base.join("a.txt"), "roto\n").unwrap();
        std::fs::remove_file(base.join("nuevo.txt")).unwrap();
        std::fs::write(base.join("basura.txt"), "x\n").unwrap();
        let b = block_on(git_snapshot_create(r.clone(), "estado B".into())).unwrap();

        let diff = block_on(git_snapshot_diff(r.clone(), a.hash.clone(), Some(b.hash.clone()))).unwrap();
        assert!(diff.contains("-dos") && diff.contains("+roto"), "{diff}");
        let list = block_on(git_snapshot_list(r.clone())).unwrap();
        assert_eq!(list.len(), 2);

        block_on(git_snapshot_restore(r.clone(), a.hash.clone())).unwrap();
        // git may convert line endings (core.autocrlf) when it writes files back
        let read = |f: &str| std::fs::read_to_string(base.join(f)).unwrap().replace("\r\n", "\n");
        assert_eq!(read("a.txt"), "uno\ndos\n");
        assert_eq!(read("nuevo.txt"), "hola\n");
        assert!(!base.join("basura.txt").exists());
        // the restore left a safety snapshot of B, and the user's branch never moved
        assert_eq!(block_on(git_snapshot_list(r.clone())).unwrap().len(), 3);
        assert_eq!(run_git(&r, &["rev-parse", "HEAD"]).unwrap(), head_before);
        assert!(block_on(git_snapshot_restore(r.clone(), "zz".into())).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_turn_reports_its_files_and_undoes_only_them() {
        use tauri::async_runtime::block_on;
        let base = std::env::temp_dir().join(format!("maquina-turn-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let r = base.to_string_lossy().to_string();
        run_git(&r, &["init", "-q"]).unwrap();
        run_git(&r, &["config", "user.email", "t@t.t"]).unwrap();
        run_git(&r, &["config", "user.name", "t"]).unwrap();
        std::fs::write(base.join("a.txt"), "uno\n").unwrap();
        std::fs::write(base.join("ajeno.txt"), "mio\n").unwrap();
        run_git(&r, &["add", "-A"]).unwrap();
        run_git(&r, &["commit", "-q", "-m", "init"]).unwrap();
        let read = |f: &str| std::fs::read_to_string(base.join(f)).unwrap().replace("\r\n", "\n");

        let start = block_on(git_snapshot_create(r.clone(), "turno · prueba · inicio".into())).unwrap();
        std::fs::write(base.join("a.txt"), "uno\ndos\ntres\n").unwrap();
        std::fs::write(base.join("creado.txt"), "nuevo\n").unwrap();
        let end = block_on(git_snapshot_create(r.clone(), "turno · prueba · fin".into())).unwrap();

        let mut stat = block_on(git_snapshot_stat(r.clone(), start.hash.clone(), end.hash.clone())).unwrap();
        stat.sort_by(|a, b| a.path.cmp(&b.path));
        assert_eq!(stat.len(), 2);
        assert_eq!((stat[0].path.as_str(), stat[0].status.as_str(), stat[0].added, stat[0].removed), ("a.txt", "M", Some(2), Some(0)));
        assert_eq!((stat[1].path.as_str(), stat[1].status.as_str()), ("creado.txt", "A"));
        let one = block_on(git_snapshot_file_diff(r.clone(), start.hash.clone(), end.hash.clone(), Some("a.txt".into()))).unwrap();
        assert!(one.contains("+tres") && !one.contains("creado.txt"), "{one}");

        // the user edits a file of the turn and another one after it: undo stops and names the first
        std::fs::write(base.join("a.txt"), "editado a mano\n").unwrap();
        std::fs::write(base.join("ajeno.txt"), "cambio del usuario\n").unwrap();
        let blocked = block_on(git_snapshot_revert_turn(r.clone(), start.hash.clone(), end.hash.clone(), false)).unwrap();
        assert_eq!(blocked.conflicts, vec!["a.txt".to_string()]);
        assert!(blocked.reverted.is_empty());
        assert_eq!(read("a.txt"), "editado a mano\n");

        let done = block_on(git_snapshot_revert_turn(r.clone(), start.hash.clone(), end.hash.clone(), true)).unwrap();
        assert_eq!(done.reverted.len(), 2);
        assert_eq!(read("a.txt"), "uno\n");
        assert!(!base.join("creado.txt").exists());
        // what the turn did not touch stays as the user left it
        assert_eq!(read("ajeno.txt"), "cambio del usuario\n");

        // only turn snapshots are pruned
        block_on(git_snapshot_create(r.clone(), "otra cosa".into())).unwrap();
        let removed = block_on(git_snapshot_prune_turns(r.clone(), 1)).unwrap();
        // the two safety copies of the undo can be the very same commit (same files, same second): 2 or 3 go
        assert!(removed >= 2, "removed {removed}");
        let left = block_on(git_snapshot_list(r.clone())).unwrap();
        assert!(left.iter().any(|s| s.label == "otra cosa"));
        assert_eq!(left.iter().filter(|s| s.label.starts_with("turno")).count(), 1);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn numstat_and_name_status_parse_binary_and_spaces() {
        let stat = parse_numstat_z("3\t1\tsrc/a b.ts\0-\t-\timg.png\0");
        assert_eq!(stat, vec![("src/a b.ts".to_string(), Some(3), Some(1)), ("img.png".to_string(), None, None)]);
        let names = parse_name_status_z("M\0src/a b.ts\0A\0img.png\0D\0old.txt\0");
        assert_eq!(names.get("old.txt").map(String::as_str), Some("D"));
        assert_eq!(names.len(), 3);
    }


    #[test]
    fn worktree_lifecycle_add_stats_merge_remove() {
        use tauri::async_runtime::block_on;
        let base = std::env::temp_dir().join(format!("maquina-wt-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let r = repo.to_string_lossy().to_string();
        run_git(&r, &["init", "-q"]).unwrap();
        run_git(&r, &["config", "user.email", "t@t.t"]).unwrap();
        run_git(&r, &["config", "user.name", "t"]).unwrap();
        std::fs::write(repo.join("a.txt"), "uno\n").unwrap();
        run_git(&r, &["add", "-A"]).unwrap();
        run_git(&r, &["commit", "-q", "-m", "init"]).unwrap();

        let wt = block_on(git_worktree_add(r.clone(), "agente/claude-1".into())).unwrap();
        assert!(std::path::Path::new(&wt).join("a.txt").exists());
        // same branch again must not silently reuse the folder
        assert!(block_on(git_worktree_add(r.clone(), "agente/claude-1".into())).is_err());

        std::fs::write(std::path::Path::new(&wt).join("b.txt"), "dos\n").unwrap();
        run_git(&wt, &["add", "-A"]).unwrap();
        run_git(&wt, &["commit", "-q", "-m", "agente"]).unwrap();

        let stats = block_on(git_worktree_stats(r.clone(), vec![(wt.clone(), "agente/claude-1".into())])).unwrap();
        assert_eq!((stats[0].ahead, stats[0].files, stats[0].insertions, stats[0].dirty), (1, 1, 1, 0));
        let diff = block_on(git_branch_diff(r.clone(), "agente/claude-1".into())).unwrap();
        assert!(diff.contains("+dos"));

        block_on(git_merge_branch(r.clone(), "agente/claude-1".into())).unwrap();
        assert!(repo.join("b.txt").exists());

        block_on(git_worktree_remove(r.clone(), wt.clone(), Some("agente/claude-1".into()), false)).unwrap();
        assert!(!std::path::Path::new(&wt).exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn slug_and_shortstat() {
        assert_eq!(branch_slug("agente/claude-1"), "agente-claude-1");
        assert_eq!(branch_slug("///"), "agente");
        assert_eq!(parse_shortstat(" 3 files changed, 10 insertions(+), 2 deletions(-)"), (3, 10, 2));
        assert_eq!(parse_shortstat(" 1 file changed, 1 deletion(-)"), (1, 0, 1));
        assert_eq!(parse_shortstat(""), (0, 0, 0));
    }

    #[test]
    fn sidebar_stage_unstage_diff_commit() {
        use tauri::async_runtime::block_on;
        let base = std::env::temp_dir().join(format!("maquina-sidebar-git-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let r = base.to_string_lossy().to_string();
        block_on(git_init_repo(r.clone())).unwrap();
        run_git(&r, &["config", "user.email", "test@example.invalid"]).unwrap();
        run_git(&r, &["config", "user.name", "Sidebar test"]).unwrap();
        std::fs::write(base.join("a b.txt"), "uno\n").unwrap();
        block_on(git_stage_all(r.clone())).unwrap();
        block_on(git_commit_changes(r.clone(), "test: initial".into())).unwrap();
        std::fs::write(base.join("a b.txt"), "dos\n").unwrap();
        let overview = block_on(git_repo_overview(r.clone())).unwrap();
        assert!(overview.is_repo);
        assert_eq!(overview.files.len(), 1);
        assert!(!overview.files[0].staged);
        assert!(block_on(git_file_diff(r.clone(), Some("a b.txt".into()), false)).unwrap().contains("+dos"));
        block_on(git_stage_file(r.clone(), "a b.txt".into())).unwrap();
        assert!(block_on(git_repo_overview(r.clone())).unwrap().files[0].staged);
        assert!(block_on(git_file_diff(r.clone(), Some("a b.txt".into()), true)).unwrap().contains("+dos"));
        block_on(git_unstage_file(r.clone(), "a b.txt".into())).unwrap();
        assert!(!block_on(git_repo_overview(r.clone())).unwrap().files[0].staged);
        block_on(git_stage_all(r.clone())).unwrap();
        block_on(git_commit_changes(r.clone(), "test: edited".into())).unwrap();
        let overview = block_on(git_repo_overview(r)).unwrap();
        assert!(overview.files.is_empty());
        assert_eq!(overview.commits[0].subject, "test: edited");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn status_z_handles_spaces_unicode_and_renames() {
        let raw = "M  src/a b.rs\0?? ñandú.txt\0R  new.rs\0old.rs\0 M plain.rs\0";
        let files = parse_status_z(raw);
        let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["src/a b.rs", "ñandú.txt", "new.rs", "plain.rs"]);
        assert!(files[0].staged);
        assert!(!files[1].staged);
        assert!(files[2].staged);
        assert!(!files[3].staged);
        assert_eq!(files[3].worktree_status, "M");
    }
}
