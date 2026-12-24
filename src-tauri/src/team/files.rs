//! Files in the bots' conversations: what the user attaches (copied into the agent's folder, `adjuntos/`, where its CLI
//! can open it), files agents pass to each other (`send_file`), and files an agent gives the user with its answer
//! (`attach_file`, kept in its state folder so a later edit in its workspace does not change what was given).

use super::store::{now_ms, Message, MsgKind};
use super::{lane, parse_caller, Team};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const MAX_FILE: u64 = 25 * 1024 * 1024;
pub const MAX_PER_MESSAGE: usize = 10;
const MAX_PREVIEW: u64 = 8 * 1024 * 1024;
pub const FOLDER: &str = "adjuntos";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub name: String,
    /// Absolute path of the stored copy
    pub path: String,
    pub size: u64,
    pub mime: String,
    /// A page a bot shows inside the chat (`views.rs`), not a file to open
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub view: bool,
    /// Immutable provider observation displayed as a native market card in every chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub market_quote: Option<crate::market_data::MarketQuote>,
}

/// A file name that is only a name: no folders, no control characters, not too long.
pub fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let clean: String = base.chars().filter(|c| !c.is_control() && !"<>:\"|?*".contains(*c)).collect();
    let clean = clean.trim().trim_matches('.').to_string();
    let clean = if clean.is_empty() { "archivo".to_string() } else { clean };
    if clean.chars().count() <= 80 {
        clean
    } else {
        let ext = Path::new(&clean).extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
        clean.chars().take(80 - ext.chars().count().min(20)).collect::<String>() + &ext
    }
}

pub fn mime_of(name: &str) -> String {
    let ext = Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "zip" => "application/zip",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    }
    .into()
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

pub fn b64_decode(text: &str) -> Result<Vec<u8>, String> {
    // a data URL brings its header along
    let text = text.split_once(',').filter(|(h, _)| h.starts_with("data:")).map(|(_, b)| b).unwrap_or(text);
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let mut buf = 0u32;
    let mut bits = 0;
    for c in text.bytes().filter(|c| !c.is_ascii_whitespace()) {
        if c == b'=' {
            break;
        }
        let v = B64.iter().position(|x| *x == c).ok_or("Los datos del archivo no son base64")? as u32;
        buf = buf << 6 | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Ok(out)
}

/// A free path for `name` in `dir`: "informe.pdf", then "informe-2.pdf"…
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let stem = Path::new(name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| name.into());
    let ext = Path::new(name).extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..).map(|n| dir.join(format!("{stem}-{n}{ext}"))).find(|p| !p.exists()).expect("some name is free")
}

pub(super) fn store(dir: &Path, name: &str, bytes: &[u8]) -> Result<Attachment, String> {
    if bytes.len() as u64 > MAX_FILE {
        return Err(format!("«{name}» supera {} MB", MAX_FILE / 1024 / 1024));
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let name = safe_name(name);
    let path = free_path(dir, &name);
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(name);
    Ok(Attachment { mime: mime_of(&name), name, path: path.to_string_lossy().into_owned(), size: bytes.len() as u64, view: false, market_quote: None })
}

fn copy_file(dir: &Path, src: &Path, name: &str) -> Result<Attachment, String> {
    let size = std::fs::metadata(src).map_err(|_| format!("No existe {}", src.display()))?.len();
    if size > MAX_FILE {
        return Err(format!("«{name}» supera {} MB", MAX_FILE / 1024 / 1024));
    }
    let bytes = std::fs::read(src).map_err(|e| e.to_string())?;
    store(dir, name, &bytes)
}

fn inside(path: &Path, dir: &Path) -> bool {
    match (path.canonicalize(), dir.canonicalize()) {
        (Ok(p), Ok(d)) => p.starts_with(d),
        _ => false,
    }
}

pub fn size_label(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / 1024.0 / 1024.0)
    } else {
        format!("{} KB", bytes.div_ceil(1024))
    }
}

impl Team {
    /// Where files for an owner go: an agent's `adjuntos/` (its CLI can open them) or a channel's `files/`.
    fn upload_dir(&self, owner_kind: &str, owner: &str) -> Result<PathBuf, String> {
        let d = self.data.lock();
        match owner_kind {
            "agent" if d.profiles.iter().any(|p| p.id == owner) => Ok(self.paths.workspace(owner).join(FOLDER)),
            "channel" if d.channels.iter().any(|c| c.id == owner) => Ok(self.paths.root.join("channels").join(owner).join("files")),
            _ => Err("No existe ese bot o canal".into()),
        }
    }

    /// Saves a file the user attached (base64 data) for an agent or a channel.
    pub fn upload(&self, owner_kind: &str, owner: &str, name: &str, data: &str) -> Result<Attachment, String> {
        let dir = self.upload_dir(owner_kind, owner)?;
        store(&dir, name, &b64_decode(data)?)
    }

    /// Only files this team stored for that owner can travel with a message.
    pub(super) fn check_attachments(&self, owner_kind: &str, owner: &str, list: Vec<Attachment>) -> Result<Vec<Attachment>, String> {
        if list.len() > MAX_PER_MESSAGE {
            return Err(format!("Como mucho {MAX_PER_MESSAGE} archivos por mensaje"));
        }
        let dir = self.upload_dir(owner_kind, owner)?;
        list.into_iter()
            .map(|a| {
                let p = PathBuf::from(&a.path);
                if !inside(&p, &dir) {
                    return Err(format!("«{}» no es un adjunto de este chat", a.name));
                }
                let size = std::fs::metadata(&p).map(|m| m.len()).map_err(|_| format!("«{}» ya no existe", a.name))?;
                Ok(Attachment { size, mime: mime_of(&a.name), view: false, market_quote: None, ..a })
            })
            .collect()
    }

    /// An image of the team's folders as a data URL, for the chat's thumbnails.
    pub fn file_preview(&self, path: &str) -> Result<String, String> {
        let p = PathBuf::from(path);
        let in_team = inside(&p, &self.paths.root);
        let in_project = {
            let d = self.data.lock();
            d.profiles.iter().flat_map(|x| x.project_dirs.iter()).any(|dir| inside(&p, Path::new(dir)))
        };
        if !in_team && !in_project {
            return Err("Ese archivo no es de los bots".into());
        }
        let mime = mime_of(path);
        if !mime.starts_with("image/") {
            return Err("No es una imagen".into());
        }
        if std::fs::metadata(&p).map(|m| m.len()).unwrap_or(u64::MAX) > MAX_PREVIEW {
            return Err("Imagen demasiado grande para la vista previa".into());
        }
        Ok(format!("data:{mime};base64,{}", b64_encode(&std::fs::read(&p).map_err(|e| e.to_string())?)))
    }

    /// Copies files into an agent's `adjuntos/`, where its CLI can open them.
    pub(super) fn give_files(&self, agent: &str, files: &[Attachment]) -> Vec<Attachment> {
        let dir = self.paths.workspace(agent).join(FOLDER);
        files.iter().filter_map(|a| copy_file(&dir, Path::new(&a.path), &a.name).ok()).collect()
    }

    /// The lines that tell an agent about the files of its message.
    pub(super) fn files_note(&self, agent: &str, files: &[Attachment]) -> String {
        if files.is_empty() {
            return String::new();
        }
        let ws = self.paths.workspace(agent);
        let lines: Vec<String> = files
            .iter()
            .map(|a| {
                let shown = Path::new(&a.path).strip_prefix(&ws).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_else(|_| a.path.clone());
                format!("- {shown} ({}, {})", a.mime, size_label(a.size))
            })
            .collect();
        format!("[Maquina · files attached to this message, open them with your tools]\n{}\n\n", lines.join("\n"))
    }

    /// A file an agent names: relative to its folder, or inside its folder or project folders.
    pub(super) fn agent_file(&self, agent: &str, path: &str) -> Result<PathBuf, String> {
        let ws = self.paths.workspace(agent);
        let p = if Path::new(path).is_absolute() { PathBuf::from(path) } else { ws.join(path) };
        let dirs: Vec<String> = self.data.lock().profiles.iter().find(|x| x.id == agent).map(|x| x.project_dirs.clone()).unwrap_or_default();
        if !p.is_file() {
            return Err(format!("No existe el archivo {path}"));
        }
        if !inside(&p, &ws) && !dirs.iter().any(|d| inside(&p, Path::new(d))) {
            return Err("Solo puedes compartir archivos de tu carpeta o de tus carpetas de proyecto".into());
        }
        Ok(p)
    }

    /// `attach_file`: a file goes to the user with this turn's answer.
    pub(super) fn tool_attach_file(&self, caller: &str, path: &str) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        let p = self.agent_file(agent, path)?;
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "archivo".into());
        let a = copy_file(&self.paths.state(agent).join("files").join(now_ms().to_string()), &p, &name)?;
        let mut d = self.data.lock();
        let list = d.answer_files.entry(lane(agent, thread)).or_default();
        if list.len() >= MAX_PER_MESSAGE {
            return Err(format!("Como mucho {MAX_PER_MESSAGE} archivos por respuesta"));
        }
        list.push(a);
        Ok(format!("«{name}» irá adjunto a tu respuesta de este turno."))
    }

    /// The files an agent attached during a turn; taken once, by the answer.
    pub(super) fn take_answer_files(&self, agent: &str, thread: &str) -> Vec<Attachment> {
        self.data.lock().answer_files.remove(&lane(agent, thread)).unwrap_or_default()
    }

    /// `send_file`: a copy of a file goes to a teammate's folder, with a message.
    pub(super) fn tool_send_file(self: &Arc<Self>, caller: &str, to: &str, path: &str, text: &str) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        let p = self.agent_file(agent, path)?;
        let (target, target_name) = {
            let d = self.data.lock();
            let t = d.profiles.iter().find(|x| x.id == to || x.name.eq_ignore_ascii_case(to)).ok_or_else(|| format!("No hay ningún compañero «{to}»"))?;
            (t.id.clone(), t.name.clone())
        };
        if target == agent {
            return Err("No puedes enviarte un archivo a ti mismo".into());
        }
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "archivo".into());
        let copy = copy_file(&self.paths.workspace(&target).join(FOLDER), &p, &name)?;
        let body = if text.trim().is_empty() { format!("Te paso «{name}».") } else { text.trim().to_string() };
        let mut sent = Message::new(agent, agent, &target, MsgKind::Sent, body.clone()).in_thread(thread);
        sent.attachments = vec![copy.clone()];
        self.log(&sent);
        let mut incoming = Message::new(&target, agent, &target, MsgKind::In, body);
        incoming.attachments = vec![copy];
        incoming.reply_thread = thread.to_string();
        self.deliver(incoming)?;
        Ok(format!("«{name}» enviado a {target_name}; está en su carpeta {FOLDER}/."))
    }

    pub(super) fn file_tool_defs() -> Vec<Value> {
        vec![
            json!({
                "name": "attach_file",
                "description": "Attaches a file from your folder (or your project folders) to your answer of this turn, so the user gets it in the chat. Path relative to your folder or absolute.",
                "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"], "additionalProperties": false }
            }),
            json!({
                "name": "send_file",
                "description": "Sends a copy of a file from your folder (or your project folders) to a teammate, with a short message. It lands in their adjuntos/ folder. No reply is expected; use team_send to ask for work.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "to": { "type": "string" }, "path": { "type": "string" }, "text": { "type": "string" } },
                    "required": ["to", "path"],
                    "additionalProperties": false
                }
            }),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips() {
        for data in [&b""[..], b"a", b"ab", b"abc", b"hola mundo \x00\xff"] {
            assert_eq!(b64_decode(&b64_encode(data)).unwrap(), data);
        }
        assert_eq!(b64_decode("data:text/plain;base64,aG9sYQ==").unwrap(), b"hola");
        assert!(b64_decode("@@@").is_err());
    }

    #[test]
    fn names_are_only_names() {
        assert_eq!(safe_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_name("C:\\x\\in<f>o.pdf"), "info.pdf");
        assert_eq!(safe_name("..."), "archivo");
        assert_eq!(mime_of("Foto.JPG"), "image/jpeg");
    }
}
