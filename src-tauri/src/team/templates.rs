//! Bot templates: a bot's profile, standing instructions and routines in one JSON file that can be shared and
//! imported, like OpenBot's agent templates. A template carries no workspace files, memories or conversation.
//!
//! What comes from a file is not trusted: an imported bot always starts asking permission, a custom ACP command is
//! dropped (it would run a program the user never chose), and its routines come paused.

use super::routines::{Routine, Schedule};
use super::store::{Backup, Profile};
use super::{AgentView, Team};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const FORMAT: &str = "maquina-bot-v1";
pub const EXTENSION: &str = ".maquina-bot.json";
const MAX_FILE: u64 = 2 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TemplateProfile {
    pub name: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default = "cli_default")]
    pub connection: String,
    #[serde(default = "claude")]
    pub cli: String,
    #[serde(default = "anthropic")]
    pub provider: String,
    #[serde(default)]
    pub avatar: Option<Value>,
    #[serde(default = "default_str")]
    pub model: String,
    #[serde(default = "default_str")]
    pub effort: String,
    #[serde(default)]
    pub task_limit: u32,
    #[serde(default)]
    pub backups: Vec<Backup>,
}

fn cli_default() -> String {
    "cli".into()
}
fn claude() -> String {
    "claude".into()
}
fn anthropic() -> String {
    "anthropic".into()
}
fn default_str() -> String {
    "default".into()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRoutine {
    pub name: String,
    pub instruction: String,
    pub schedule: Schedule,
    #[serde(default)]
    pub run_in: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub format: String,
    pub profile: TemplateProfile,
    #[serde(default)]
    pub routines: Vec<TemplateRoutine>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TemplateFile {
    pub path: String,
    pub name: String,
    pub modified: u64,
}

fn slug(name: &str) -> String {
    let s: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let s = s.split('-').filter(|x| !x.is_empty()).collect::<Vec<_>>().join("-");
    if s.is_empty() {
        "bot".into()
    } else {
        s.chars().take(40).collect()
    }
}

/// The template files in a folder (the user's Downloads), newest first.
pub fn list_files(dir: &Path) -> Vec<TemplateFile> {
    let mut out: Vec<TemplateFile> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(EXTENSION))
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
            Some(TemplateFile { path: e.path().to_string_lossy().into_owned(), name: e.file_name().to_string_lossy().trim_end_matches(EXTENSION).to_string(), modified })
        })
        .collect();
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    out
}

/// Reads a template file, only from `dir` and only with the template extension.
pub fn read_file(dir: &Path, path: &str) -> Result<String, String> {
    let p = PathBuf::from(path);
    let canon = p.canonicalize().map_err(|_| "No se encuentra ese archivo".to_string())?;
    let base = dir.canonicalize().map_err(|e| e.to_string())?;
    if !canon.starts_with(&base) || !canon.to_string_lossy().ends_with(EXTENSION) {
        return Err("Solo se importan plantillas de bot de tu carpeta de descargas".into());
    }
    if std::fs::metadata(&canon).map(|m| m.len()).unwrap_or(u64::MAX) > MAX_FILE {
        return Err("La plantilla es demasiado grande".into());
    }
    std::fs::read_to_string(canon).map_err(|e| e.to_string())
}

impl Team {
    /// A bot's template, as JSON text.
    pub fn export_template(&self, id: &str) -> Result<String, String> {
        let d = self.data.lock();
        let p = d.profiles.iter().find(|p| p.id == id).ok_or("No existe ese agente")?;
        let t = Template {
            format: FORMAT.into(),
            profile: TemplateProfile {
                name: p.name.clone(),
                title: p.title.clone(),
                description: p.description.clone(),
                instructions: p.instructions.clone(),
                connection: p.connection.clone(),
                // a custom ACP command is the user's own machine: it does not travel
                cli: if p.cli == "acp" { "claude".into() } else { p.cli.clone() },
                provider: p.provider.clone(),
                avatar: p.avatar.clone(),
                model: if p.cli == "acp" { "default".into() } else { p.model.clone() },
                effort: p.effort.clone(),
                task_limit: p.task_limit,
                backups: p.backups.clone(),
            },
            routines: d
                .routines
                .list
                .iter()
                .filter(|r| r.owner_kind == "agent" && r.owner == id)
                .map(|r| TemplateRoutine { name: r.name.clone(), instruction: r.instruction.clone(), schedule: r.schedule.clone(), run_in: r.run_in.clone() })
                .collect(),
        };
        serde_json::to_string_pretty(&t).map_err(|e| e.to_string())
    }

    /// Writes a bot's template into `dir` and returns the file's path.
    pub fn export_template_to(&self, id: &str, dir: &Path) -> Result<String, String> {
        let json = self.export_template(id)?;
        let name = self.data.lock().profiles.iter().find(|p| p.id == id).map(|p| p.name.clone()).unwrap_or_default();
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let mut path = dir.join(format!("{}{EXTENSION}", slug(&name)));
        let mut n = 2;
        while path.exists() {
            path = dir.join(format!("{}-{n}{EXTENSION}", slug(&name)));
            n += 1;
        }
        std::fs::write(&path, json).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    }

    /// A new bot from a template's text. Returns it with how many routines came along (paused).
    pub fn import_template(self: &Arc<Self>, json: &str) -> Result<(AgentView, usize), String> {
        if json.len() as u64 > MAX_FILE {
            return Err("La plantilla es demasiado grande".into());
        }
        let t: Template = serde_json::from_str(json.trim()).map_err(|e| format!("No es una plantilla de bot válida: {e}"))?;
        if t.format != FORMAT {
            return Err(format!("Formato de plantilla desconocido: {}", t.format));
        }
        let p = t.profile;
        let profile = Profile {
            name: p.name,
            title: p.title,
            description: p.description,
            instructions: p.instructions,
            connection: p.connection,
            cli: if p.cli == "acp" { "claude".into() } else { p.cli },
            provider: p.provider,
            avatar: p.avatar,
            model: p.model,
            effort: p.effort,
            // a bot from outside asks before anything risky, whatever its author used
            permission: "ask".into(),
            task_limit: p.task_limit,
            backups: p.backups,
            ..Profile::default()
        };
        let view = self.save(profile)?;
        let mut added = 0;
        for r in t.routines {
            let draft = Routine { owner_kind: "agent".into(), owner: view.profile.id.clone(), name: r.name, instruction: r.instruction, schedule: r.schedule, run_in: r.run_in, paused: true, ..Routine::default() };
            if self.routine_save(draft).is_ok() {
                added += 1;
            }
        }
        Ok((view, added))
    }

    /// A copy of one of the user's own bots: same setup and memories, its routines paused, no conversation.
    pub fn duplicate(self: &Arc<Self>, id: &str) -> Result<AgentView, String> {
        let (mut p, routines) = {
            let d = self.data.lock();
            let p = d.profiles.iter().find(|p| p.id == id).cloned().ok_or("No existe ese agente")?;
            let r: Vec<Routine> = d.routines.list.iter().filter(|r| r.owner_kind == "agent" && r.owner == id).cloned().collect();
            (p, r)
        };
        p.id = String::new();
        p.name = format!("{} (copia)", p.name).chars().take(60).collect();
        p.session_id = None;
        p.queue_paused = false;
        let view = self.save(p)?;
        let _ = self.paths.save_memories(&view.profile.id, &self.paths.memories(id));
        if let Err(error) = self.copy_extensions(id, &view.profile.id) {
            let _ = self.delete(&view.profile.id);
            return Err(error);
        }
        for r in routines {
            let _ = self.routine_save(Routine { id: String::new(), owner: view.profile.id.clone(), paused: true, ..r });
        }
        Ok(view)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_are_file_names() {
        assert_eq!(slug("Diseño Web 2"), "dise-o-web-2");
        assert_eq!(slug("!!!"), "bot");
    }

    #[test]
    fn only_template_files_of_the_folder_are_read() {
        let dir = std::env::temp_dir().join(format!("maquina-tpl-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("a{EXTENSION}")), "{}").unwrap();
        std::fs::write(dir.join("b.json"), "{}").unwrap();
        assert_eq!(list_files(&dir).len(), 1);
        assert!(read_file(&dir, &dir.join(format!("a{EXTENSION}")).to_string_lossy()).is_ok());
        assert!(read_file(&dir, &dir.join("b.json").to_string_lossy()).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
