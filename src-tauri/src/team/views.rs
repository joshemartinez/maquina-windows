//! Visual answers: an HTML page a bot shows inside the chat (a chart, a table, a small interactive page). It is stored
//! with the bot's state (`<bot>/state/views/`), travels as an attachment marked `view`, and is served by the `mqwidget`
//! protocol under `/__botview/` with a policy that forbids every network request and sandboxes the page into an opaque
//! origin. A bot makes one with the `show_view` tool or with a ```maquina-view block in its answer.

use super::files::{safe_name, store, Attachment, MAX_PER_MESSAGE};
use super::store::now_ms;
use super::{lane, parse_caller, Team};
use serde_json::{json, Value};
use std::path::{Component, Path};

pub const MAX_VIEW: usize = 2 * 1024 * 1024;
const FENCE: &str = "```maquina-view";

/// Offline and sandboxed whatever the page says: inline scripts and styles, data: images, nothing from the network.
pub const VIEW_CSP: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; \
img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

/// Tells the chat how tall the page is, so the frame fits it.
const RESIZE: &str = "<script>(function(){var l=0;function s(){var h=Math.ceil(document.documentElement.scrollHeight);\
if(h!==l){l=h;parent.postMessage({maquinaView:h},'*')}}addEventListener('load',s);\
if(window.ResizeObserver)new ResizeObserver(s).observe(document.documentElement);s()})()</script>";

/// The `<title>` of a page, if it has one.
fn title_of(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title>")? + 7;
    let end = start + lower[start..].find("</title>")?;
    let t = html[start..end].trim();
    (!t.is_empty()).then(|| t.chars().take(80).collect())
}

/// Where a view sits on disk must be `<root>/<bot>/state/views/…/*.html`.
fn is_view_path(real: &Path, root: &Path) -> bool {
    let Ok(rel) = real.strip_prefix(root) else { return false };
    let parts: Vec<_> = rel.components().collect();
    let is = |i: usize, s: &str| matches!(parts.get(i), Some(Component::Normal(n)) if *n == s);
    parts.len() >= 4
        && is(1, "state")
        && is(2, "views")
        && real.extension().map(|e| e.eq_ignore_ascii_case("html")).unwrap_or(false)
}

impl Team {
    /// Saves a page for a bot and returns it as a view attachment.
    pub(super) fn save_view(&self, agent: &str, title: &str, html: &str) -> Result<Attachment, String> {
        if html.trim().is_empty() {
            return Err("La vista está vacía".into());
        }
        if html.len() > MAX_VIEW {
            return Err(format!("La vista supera {} MB", MAX_VIEW / 1024 / 1024));
        }
        let title = if title.trim().is_empty() { title_of(html).unwrap_or_else(|| "Vista".into()) } else { title.trim().to_string() };
        let name = safe_name(&format!("{}.html", title.trim_end_matches(".html")));
        let mut a = store(&self.paths.state(agent).join("views").join(now_ms().to_string()), &name, html.as_bytes())?;
        a.view = true;
        Ok(a)
    }

    /// `show_view`: a page (written out or from a file of the bot) shows in the chat with this turn's answer.
    pub(super) fn tool_show_view(&self, caller: &str, title: &str, html: &str, path: &str) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        let html = if !html.trim().is_empty() {
            html.to_string()
        } else if !path.trim().is_empty() {
            let p = self.agent_file(agent, path)?;
            if std::fs::metadata(&p).map(|m| m.len() as usize > MAX_VIEW).unwrap_or(true) {
                return Err(format!("La vista supera {} MB", MAX_VIEW / 1024 / 1024));
            }
            std::fs::read_to_string(&p).map_err(|_| "Ese archivo no es texto HTML".to_string())?
        } else {
            return Err("Pasa `html` o `path`".into());
        };
        if self.data.lock().answer_files.get(&lane(agent, thread)).map(|l| l.len() >= MAX_PER_MESSAGE).unwrap_or(false) {
            return Err(format!("Como mucho {MAX_PER_MESSAGE} archivos y vistas por respuesta"));
        }
        let a = self.save_view(agent, title, &html)?;
        let name = a.name.trim_end_matches(".html").to_string();
        self.data.lock().answer_files.entry(lane(agent, thread)).or_default().push(a);
        Ok(format!("The view «{name}» will show in the chat with your answer of this turn."))
    }

    /// Pulls the ```maquina-view blocks out of an answer: the text without them, and the views they became. A block
    /// that cannot be saved stays out of the text with a short note; an unclosed block is left as text.
    pub(super) fn extract_views(&self, agent: &str, text: &str, room: usize) -> (String, Vec<Attachment>) {
        if !text.contains(FENCE) {
            return (text.to_string(), vec![]);
        }
        let mut out = String::new();
        let mut views = vec![];
        let mut rest = text;
        while let Some(at) = rest.find(FENCE) {
            let after = &rest[at + FENCE.len()..];
            let Some(nl) = after.find('\n') else { break };
            let body = &after[nl + 1..];
            let Some(close) = body.find("\n```").or_else(|| body.starts_with("```").then_some(0)) else { break };
            out.push_str(&rest[..at]);
            let html = &body[..close];
            if views.len() >= room {
                out.push_str("(Vista omitida: demasiadas en una respuesta)");
            } else {
                match self.save_view(agent, after[..nl].trim(), html) {
                    Ok(a) => views.push(a),
                    Err(e) => out.push_str(&format!("(No se pudo mostrar la vista: {e})")),
                }
            }
            let skip = if close == 0 { 3 } else { close + 4 };
            rest = &body[skip.min(body.len())..];
        }
        out.push_str(rest);
        let mut out = out.trim().to_string();
        if out.is_empty() && !views.is_empty() {
            out = "(vista)".into();
        }
        (out, views)
    }

    /// The page of a view, with the resize script, for the `mqwidget` protocol: (status, body).
    pub fn view_page(&self, path: &str) -> (u16, Vec<u8>) {
        let not_found = || (404, b"No encontrado".to_vec());
        let (Ok(real), Ok(root)) = (Path::new(path).canonicalize(), self.paths.root.canonicalize()) else { return not_found() };
        if !real.is_file() || !is_view_path(&real, &root) {
            return not_found();
        }
        if std::fs::metadata(&real).map(|m| m.len() as usize > MAX_VIEW).unwrap_or(true) {
            return (413, b"Vista demasiado grande".to_vec());
        }
        let Ok(bytes) = std::fs::read(&real) else { return not_found() };
        let mut html = String::from_utf8_lossy(&bytes).into_owned();
        html.push_str(RESIZE);
        (200, html.into_bytes())
    }

    pub(super) fn view_tool_defs() -> Vec<Value> {
        vec![json!({
            "name": "show_view",
            "description": "Shows the user an HTML page inside the chat with your answer of this turn: a chart, a table, a small interactive page. \
                            Pass the full page in `html`, or `path` to an .html file of your folder. It runs offline in a sandbox: inline every \
                            script, style and image (data: URLs); nothing can be loaded from the network, and forms and links do not navigate.",
            "inputSchema": {
                "type": "object",
                "properties": { "title": { "type": "string" }, "html": { "type": "string" }, "path": { "type": "string" } },
                "additionalProperties": false
            }
        })]
    }
}

/// Answers `GET /__botview/?p=<path>` for the `mqwidget` protocol: (status, body).
pub fn serve(app: &tauri::AppHandle, query: &str) -> (u16, Vec<u8>) {
    use tauri::Manager;
    let path = tauri::Url::parse(&format!("http://x/?{query}"))
        .ok()
        .and_then(|u| u.query_pairs().find(|(k, _)| k == "p").map(|(_, v)| v.into_owned()))
        .unwrap_or_default();
    match app.try_state::<super::TeamState>() {
        Some(state) if !path.is_empty() => state.0.view_page(&path),
        _ => (404, b"No encontrado".to_vec()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_and_view_paths() {
        assert_eq!(title_of("<html><head><TITLE> Ventas </TITLE>").as_deref(), Some("Ventas"));
        assert_eq!(title_of("<p>x</p>"), None);
        // paths are built with the platform's own separators: backslash literals only split on Windows
        let root = if cfg!(windows) { Path::new("C:\\t") } else { Path::new("/t") };
        let under = |base: &Path| base.join("bot").join("state").join("views").join("1").join("a.html");
        assert!(is_view_path(&under(root), root));
        assert!(!is_view_path(&root.join("bot").join("workspace").join("views").join("1").join("a.html"), root));
        assert!(!is_view_path(&root.join("bot").join("state").join("views").join("1").join("a.js"), root));
        assert!(!is_view_path(&under(if cfg!(windows) { Path::new("C:\\otra") } else { Path::new("/otra") }), root));
        assert!(VIEW_CSP.starts_with("sandbox allow-scripts;") && VIEW_CSP.contains("connect-src 'none'") && !VIEW_CSP.contains("http"));
    }
}
