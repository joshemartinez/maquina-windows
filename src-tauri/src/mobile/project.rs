//! The project behind a terminal, seen from the phone: its git changes and their diffs, the changes of each agent
//! turn, its files (read only), and pictures the phone hands to an agent.
use super::terminal::{bad_request, error, gone, pane, ApiResult, Desk};
use super::*;
use base64::Engine as _;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};

const MAX_ENTRIES: usize = 2_000;
const MAX_FILE: u64 = 512 * 1024;
const MAX_IMAGE: usize = 4 * 1024 * 1024;

fn failed(message: String) -> (StatusCode, String) {
    error(StatusCode::CONFLICT, message)
}

/// The folder a pane works in: its shell's folder, or its space's.
fn folder(layout: &Value, id: &str) -> Result<String, (StatusCode, String)> {
    let pane = pane(layout, id).ok_or_else(gone)?;
    let cwd = pane["cwd"].as_str().unwrap_or_default();
    if !cwd.is_empty() {
        return Ok(cwd.to_string());
    }
    let tab = layout["tabs"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|tab| tab["panes"].as_array().is_some_and(|panes| panes.iter().any(|p| p["id"] == id)));
    let space = tab.and_then(|tab| {
        layout["spaces"].as_array().into_iter().flatten().find(|space| space["id"] == tab["space"])
    });
    space
        .and_then(|space| space["root"].as_str())
        .filter(|root| !root.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "Esta terminal no tiene una carpeta de proyecto"))
}

/// A path inside the project: relative, with no way out of it.
fn relative(path: &str) -> Result<PathBuf, (StatusCode, String)> {
    let path = Path::new(path.trim_start_matches(['/', '\\']));
    if path.components().any(|c| !matches!(c, Component::Normal(_))) && !path.as_os_str().is_empty() {
        return Err(bad_request());
    }
    Ok(path.to_path_buf())
}

fn block_on<T>(future: impl std::future::Future<Output = Result<T, String>>) -> Result<T, (StatusCode, String)> {
    tauri::async_runtime::block_on(future).map_err(failed)
}

#[derive(Deserialize)]
pub(crate) struct PaneOnly {
    id: String,
}

/// Branch, folder and changed files of the pane's repository (lines added and removed per file when git knows them).
pub(crate) fn git(desk: &dyn Desk, request: PaneOnly) -> ApiResult {
    let cwd = folder(&desk.layout(), &request.id)?;
    let status = block_on(crate::git_more::git_status_ex(cwd.clone()))?;
    let mut value = serde_json::to_value(&status).map_err(|e| failed(e.to_string()))?;
    value["folder"] = json!(Path::new(&cwd).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(cwd.clone()));
    if status.is_repo && status.has_commits {
        let numstat = crate::git_ops::run_git(&status.root, &["diff", "HEAD", "--numstat", "--no-renames", "-z"]).unwrap_or_default();
        let mut lines = std::collections::HashMap::new();
        for record in numstat.split('\0').filter(|r| !r.is_empty()) {
            let mut parts = record.splitn(3, '\t');
            let (added, removed, path) = (parts.next(), parts.next(), parts.next());
            if let (Some(a), Some(r), Some(p)) = (added, removed, path) {
                lines.insert(p.to_string(), (a.parse::<u64>().ok(), r.parse::<u64>().ok()));
            }
        }
        if let Some(files) = value["files"].as_array_mut() {
            for file in files {
                if let Some((a, r)) = file["path"].as_str().and_then(|p| lines.get(p)) {
                    file["added"] = json!(a);
                    file["removed"] = json!(r);
                }
            }
        }
    }
    Ok(value)
}

#[derive(Deserialize)]
pub(crate) struct DiffRequest {
    id: String,
    path: String,
    /// A turn recorded by the desktop: the diff of what the agent changed in it; absent for the working tree.
    turn: Option<String>,
}

/// The diff of one file: what a turn changed in it, or its uncommitted changes (staged and not).
pub(crate) fn diff(desk: &dyn Desk, request: DiffRequest) -> ApiResult {
    let layout = desk.layout();
    let path = relative(&request.path)?.to_string_lossy().replace('\\', "/");
    if path.is_empty() {
        return Err(bad_request());
    }
    if let Some(turn) = request.turn {
        let pane = pane(&layout, &request.id).ok_or_else(gone)?;
        let turn = pane["turns"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|t| t["id"] == turn.as_str())
            .ok_or_else(|| error(StatusCode::NOT_FOUND, "Ese turno ya no está en la PC"))?;
        let field = |key: &str| turn[key].as_str().unwrap_or_default().to_string();
        let diff = block_on(crate::git_ops::git_snapshot_file_diff(field("repo"), field("from"), field("to"), Some(path)))?;
        return Ok(json!({ "diff": diff }));
    }
    let cwd = folder(&layout, &request.id)?;
    let status = block_on(crate::git_more::git_status_ex(cwd))?;
    if !status.is_repo {
        return Err(error(StatusCode::NOT_FOUND, "Esta carpeta no es un repositorio git"));
    }
    let staged = block_on(crate::git_ops::git_file_diff(status.root.clone(), Some(path.clone()), true))?;
    let unstaged = block_on(crate::git_ops::git_file_diff(status.root, Some(path), false))?;
    let diff = [staged, unstaged].into_iter().filter(|d| !d.trim().is_empty()).collect::<Vec<_>>().join("\n");
    Ok(json!({ "diff": diff }))
}

#[derive(Deserialize)]
pub(crate) struct FilesRequest {
    id: String,
    #[serde(default)]
    path: String,
}

/// The project folder the files are browsed in: the repository root when there is one.
fn project_root(cwd: &str) -> Result<PathBuf, (StatusCode, String)> {
    let root = crate::git_ops::run_git(cwd, &["rev-parse", "--show-toplevel"]).ok().map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
    let root = PathBuf::from(root.unwrap_or_else(|| cwd.to_string()));
    root.canonicalize().map_err(|_| error(StatusCode::NOT_FOUND, "La carpeta del proyecto ya no existe"))
}

/// Resolves a path the phone asked for, refusing anything that ends outside the project (links included).
fn inside(root: &Path, path: &str) -> Result<PathBuf, (StatusCode, String)> {
    let full = root.join(relative(path)?).canonicalize().map_err(|_| error(StatusCode::NOT_FOUND, "Ese archivo ya no existe"))?;
    if !full.starts_with(root) {
        return Err(bad_request());
    }
    Ok(full)
}

/// What a folder of the project holds, folders first.
pub(crate) fn files(desk: &dyn Desk, request: FilesRequest) -> ApiResult {
    let root = project_root(&folder(&desk.layout(), &request.id)?)?;
    let dir = inside(&root, &request.path)?;
    let mut entries: Vec<(bool, String, u64)> = std::fs::read_dir(&dir)
        .map_err(|e| failed(e.to_string()))?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let meta = entry.metadata().ok()?;
            (name != ".git").then_some((meta.is_dir(), name, meta.len()))
        })
        .collect();
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase())));
    let truncated = entries.len() > MAX_ENTRIES;
    entries.truncate(MAX_ENTRIES);
    let base = dir.strip_prefix(&root).unwrap_or(Path::new("")).to_string_lossy().replace('\\', "/");
    Ok(json!({
        "root": root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        "path": base,
        "truncated": truncated,
        "entries": entries.into_iter().map(|(dir, name, size)| json!({ "name": name, "dir": dir, "size": size })).collect::<Vec<_>>(),
    }))
}

/// A text file of the project (its beginning when it is large); binaries only say so.
pub(crate) fn file(desk: &dyn Desk, request: FilesRequest) -> ApiResult {
    use std::io::Read;
    let root = project_root(&folder(&desk.layout(), &request.id)?)?;
    let path = inside(&root, &request.path)?;
    let size = std::fs::metadata(&path).map_err(|e| failed(e.to_string()))?.len();
    let mut bytes = Vec::new();
    std::fs::File::open(&path).and_then(|f| f.take(MAX_FILE).read_to_end(&mut bytes)).map_err(|e| failed(e.to_string()))?;
    if bytes.iter().take(8_192).any(|b| *b == 0) {
        return Ok(json!({ "binary": true, "size": size }));
    }
    Ok(json!({ "text": String::from_utf8_lossy(&bytes), "size": size, "truncated": size > MAX_FILE }))
}

#[derive(Deserialize)]
pub(crate) struct ImageRequest {
    id: String,
    /// The picture, base64
    data: String,
}

/// Saves a picture from the phone where pasted pictures go and returns its path, to be typed for the agent.
pub(crate) fn image(desk: &dyn Desk, request: ImageRequest) -> ApiResult {
    pane(&desk.layout(), &request.id).ok_or_else(gone)?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(request.data.trim()).map_err(|_| bad_request())?;
    if bytes.len() > MAX_IMAGE {
        return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "La imagen es demasiado grande"));
    }
    let path = crate::fs_ops::save_pasted_image_in(&crate::fs_ops::pasted_images_dir(), &bytes).map_err(failed)?;
    Ok(json!({ "path": path }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::terminal::tests::FakeDesk;

    #[test]
    fn paths_never_leave_the_project() {
        assert!(relative("../secreto").is_err());
        assert!(relative("src/../../x").is_err());
        assert!(relative("C:\\Windows").is_err());
        assert_eq!(relative("/src/main.rs").unwrap(), PathBuf::from("src/main.rs"));
        assert_eq!(relative("").unwrap(), PathBuf::new());
    }

    #[test]
    fn browses_and_reads_the_panes_project_only() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("src")).unwrap();
        std::fs::write(project.path().join("src").join("main.rs"), "fn main() {}").unwrap();
        std::fs::write(project.path().join("logo.png"), [0u8, 1, 2]).unwrap();
        let desk = FakeDesk::new();
        *desk.shell.lock() = json!({ "cwd": project.path().to_string_lossy() });
        let listed = files(&desk, FilesRequest { id: "shell-1".into(), path: String::new() }).unwrap();
        let names: Vec<_> = listed["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["src", "logo.png"]);
        let read = file(&desk, FilesRequest { id: "shell-1".into(), path: "src/main.rs".into() }).unwrap();
        assert_eq!(read["text"], "fn main() {}");
        assert_eq!(file(&desk, FilesRequest { id: "shell-1".into(), path: "logo.png".into() }).unwrap()["binary"], true);
        assert!(file(&desk, FilesRequest { id: "shell-1".into(), path: "../outside".into() }).is_err());
        assert!(files(&desk, FilesRequest { id: "web-1".into(), path: String::new() }).is_err());
    }
}
