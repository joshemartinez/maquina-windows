//! What each agent CLI offers behind `/` (commands), `@` (agents, servers) and `$` (Codex skills), so the director's chat
//! can show them. Claude Code reports everything itself when it starts; for the others the agents, skills and custom
//! commands are read from their folders, and the built-in commands come from a reference list (the CLIs do not print
//! them outside their interactive screen).

use crate::cli_chat::{clean_path, hide, resolve};
use serde::Serialize;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

#[derive(Serialize, Clone)]
pub struct CatalogEntry {
    /// `/`, `@` or `$`: what the user types to reach it
    pub trigger: String,
    pub name: String,
    pub description: String,
    pub group: String,
}

#[derive(Serialize, Clone, Default)]
pub struct Catalog {
    pub entries: Vec<CatalogEntry>,
    /// Anything the user should know about the list (e.g. that part of it is a reference)
    pub note: String,
}

fn entry(trigger: &str, name: &str, description: &str, group: &str) -> CatalogEntry {
    CatalogEntry { trigger: trigger.to_string(), name: name.to_string(), description: description.to_string(), group: group.to_string() }
}

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

/// `description:` of a markdown file's front matter, or its first text line.
fn md_description(path: &Path) -> String {
    let Ok(text) = std::fs::read_to_string(path) else { return String::new() };
    let mut lines = text.lines();
    if lines.next().map(str::trim) == Some("---") {
        for l in lines.by_ref() {
            let l = l.trim();
            if l == "---" {
                break;
            }
            if let Some(v) = l.strip_prefix("description:") {
                return clean_value(v);
            }
        }
    }
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && *l != "---" && !l.contains(':') && !l.starts_with('#'))
        .map(|l| l.chars().take(140).collect())
        .unwrap_or_default()
}

fn clean_value(v: &str) -> String {
    let v = v.trim().trim_matches(|c| c == '"' || c == '\'');
    let one: String = v.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > 160 {
        one.chars().take(159).collect::<String>() + "…"
    } else {
        one
    }
}

/// Files with the given extension in a folder, sorted by name: (stem, path)
fn files_in(dir: &Path, ext: &str) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some(ext) {
                return None;
            }
            let stem = p.file_stem()?.to_string_lossy().to_string();
            Some((stem, p))
        })
        .collect();
    out.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    out
}

/// Sub-folders that hold a SKILL.md: (folder name, path of SKILL.md)
fn skills_in(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let skill = e.path().join("SKILL.md");
            skill.is_file().then(|| (e.file_name().to_string_lossy().to_string(), skill))
        })
        .collect();
    out.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    out
}

fn toml_field(text: &str, key: &str) -> Option<String> {
    text.lines().find_map(|l| {
        let (k, v) = l.split_once('=')?;
        (k.trim() == key).then(|| clean_value(v))
    })
}

const REFERENCE_NOTE: &str = "Los comandos integrados son una lista de referencia (la CLI no los muestra fuera de su pantalla interactiva) y pueden variar según tu versión. Los agentes, skills y comandos propios se leen de tus carpetas.";

fn builtin(list: &[(&str, &str)], group: &str) -> Vec<CatalogEntry> {
    list.iter().map(|(n, d)| entry("/", n, d, group)).collect()
}

const CODEX_BUILTIN: &[(&str, &str)] = &[
    ("init", "Crea un AGENTS.md con instrucciones para Codex"),
    ("status", "Muestra la configuración de la sesión actual"),
    ("permissions", "Elige qué puede hacer Codex"),
    ("model", "Elige el modelo y el esfuerzo de razonamiento"),
    ("review", "Revisa los cambios y busca problemas"),
    ("plan", "Cambia al modo Plan"),
    ("goal", "Fija o muestra el objetivo de una tarea larga"),
    ("new", "Empieza un chat nuevo"),
    ("resume", "Retoma un chat guardado"),
    ("fork", "Bifurca el chat actual"),
    ("rename", "Renombra el hilo actual"),
    ("compact", "Resume la conversación para no llegar al límite de contexto"),
    ("diff", "Muestra el git diff (con los archivos sin seguimiento)"),
    ("copy", "Copia la última respuesta como Markdown"),
    ("hooks", "Ve y gestiona los hooks del ciclo de vida"),
    ("mcp", "Lista los servidores y herramientas MCP"),
    ("feedback", "Envía comentarios sobre Codex"),
];

const OPENCODE_BUILTIN: &[(&str, &str)] = &[
    ("connect", "Añade un proveedor y su clave de API"),
    ("compact", "Compacta la sesión actual (alias: /summarize)"),
    ("details", "Muestra u oculta los detalles de las herramientas"),
    ("editor", "Abre tu editor externo para redactar el mensaje"),
    ("exit", "Sale de OpenCode (alias: /quit, /q)"),
    ("export", "Exporta la conversación a Markdown"),
    ("help", "Muestra la ayuda"),
    ("init", "Crea o actualiza el AGENTS.md con un asistente"),
    ("models", "Lista los modelos disponibles"),
    ("new", "Empieza una sesión nueva (alias: /clear)"),
    ("redo", "Recupera un mensaje deshecho con /undo"),
    ("sessions", "Lista y cambia de sesión (alias: /resume, /continue)"),
    ("themes", "Lista los temas"),
    ("thinking", "Muestra u oculta los bloques de razonamiento"),
    ("undo", "Quita el último mensaje y sus cambios en archivos"),
    ("update", "Busca e instala una versión nueva de OpenCode"),
];

const OPENCODE_AGENTS: &[(&str, &str)] = &[
    ("build", "Agente principal con todas las herramientas"),
    ("plan", "Agente de planificación, solo lectura"),
    ("general", "Subagente para tareas de varios pasos"),
    ("explore", "Subagente rápido para explorar el código"),
];

const AGY_BUILTIN: &[(&str, &str)] = &[
    ("help", "Panel de comandos y atajos"),
    ("clear", "Reinicia la conversación (alias: /new)"),
    ("model", "Elige el modelo"),
    ("btw", "Pregunta algo aparte en segundo plano sin interrumpir"),
    ("config", "Editor de ajustes"),
    ("context", "Uso de la ventana de contexto"),
    ("fork", "Bifurca la conversación"),
    ("hooks", "Gestiona los hooks"),
    ("mcp", "Gestiona los servidores MCP"),
    ("agents", "Gestor de agentes y subagentes en segundo plano"),
    ("skills", "Lista las skills"),
    ("logout", "Cierra la sesión"),
];

fn codex(home: &Path) -> Catalog {
    let base = home.join(".codex");
    let mut entries = builtin(CODEX_BUILTIN, "Integrados");
    for (stem, path) in files_in(&base.join("prompts"), "md") {
        entries.push(entry("/", &format!("prompts:{stem}"), &md_description(&path), "Prompts propios"));
    }
    for (stem, path) in files_in(&base.join("agents"), "toml") {
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let name = toml_field(&text, "name").unwrap_or(stem);
        entries.push(entry("@", &name, &toml_field(&text, "description").unwrap_or_default(), "Agentes"));
    }
    for (name, path) in skills_in(&base.join("skills")) {
        entries.push(entry("$", &name, &md_description(&path), "Skills"));
    }
    Catalog { entries, note: REFERENCE_NOTE.to_string() }
}

fn opencode(home: &Path) -> Catalog {
    let base = home.join(".config").join("opencode");
    let mut entries = builtin(OPENCODE_BUILTIN, "Integrados");
    for (stem, path) in files_in(&base.join("commands"), "md").into_iter().chain(files_in(&base.join("command"), "md")) {
        entries.push(entry("/", &stem, &md_description(&path), "Comandos propios"));
    }
    // commands declared in the config file
    if let Ok(text) = std::fs::read_to_string(base.join("opencode.json")) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
            for (name, def) in json["command"].as_object().into_iter().flatten() {
                if !entries.iter().any(|e| e.trigger == "/" && &e.name == name) {
                    entries.push(entry("/", name, def["description"].as_str().unwrap_or_default(), "Comandos propios"));
                }
            }
        }
    }
    for (n, d) in OPENCODE_AGENTS {
        entries.push(entry("@", n, d, "Integrados"));
    }
    for dir in ["agents", "agent"] {
        for (stem, path) in files_in(&base.join(dir), "md") {
            entries.push(entry("@", &stem, &md_description(&path), "Agentes"));
        }
    }
    Catalog { entries, note: REFERENCE_NOTE.to_string() }
}

fn antigravity() -> Catalog {
    let mut entries = builtin(AGY_BUILTIN, "Integrados");
    // `agy agents` prints the agents it knows; read it as "name  description" lines
    if let Some(path) = resolve("agy") {
        let mut cmd = Command::new(path);
        cmd.arg("agents").env("PATH", clean_path()).stdin(Stdio::null());
        hide(&mut cmd);
        if let Some(out) = crate::cli_chat::output_within(&mut cmd, std::time::Duration::from_secs(20)).ok().filter(|o| o.status.success()) {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let line = line.trim();
                let (name, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
                let ok = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c));
                if ok {
                    entries.push(entry("@", name, rest.trim(), "Agentes"));
                }
            }
        }
    }
    Catalog { entries, note: REFERENCE_NOTE.to_string() }
}

/// Claude Code lists its commands, skills, agents and MCP servers in the first message it prints on start: read that
/// message and stop the process before it reaches the model.
fn claude() -> Result<Catalog, String> {
    let path = resolve("claude").ok_or("claude no está instalado o no está en el PATH")?;
    let mut cmd = Command::new(path);
    cmd.args(["-p", "--output-format", "stream-json", "--verbose", "--tools", "", "--no-session-persistence"])
        .current_dir(crate::cli_chat::work_dir())
        .env("PATH", clean_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    hide(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo lanzar claude: {e}"))?;
    if let Some(mut si) = child.stdin.take() {
        std::thread::spawn(move || {
            let _ = si.write_all(b".");
        });
    }
    let stdout = child.stdout.take().ok_or("claude no abrió su salida")?;
    let (tx, rx) = mpsc::channel::<serde_json::Value>();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v["type"] == "system" && v["subtype"] == "init" {
                    let _ = tx.send(v);
                    break;
                }
            }
        }
    });
    let init = rx.recv_timeout(Duration::from_secs(40));
    let pid = child.id();
    let _ = child.kill();
    let _ = child.wait();
    if cfg!(target_os = "windows") {
        // claude starts helpers (MCP servers…): take the whole tree down
        let mut k = Command::new("taskkill");
        k.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        hide(&mut k);
        let _ = k.status();
    }
    let init = init.map_err(|_| "claude no respondió a tiempo".to_string())?;

    let list = |key: &str| -> Vec<String> {
        init[key].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect()
    };
    let skills = list("skills");
    let mut entries = Vec::new();
    for name in list("slash_commands") {
        let group = if skills.contains(&name) { "Skills" } else { "Comandos" };
        entries.push(entry("/", &name, "", group));
    }
    for name in list("agents") {
        entries.push(entry("@", &name, "", "Agentes"));
    }
    for s in init["mcp_servers"].as_array().into_iter().flatten() {
        if let Some(name) = s["name"].as_str() {
            entries.push(entry("@", &name.replace(' ', "-"), "Servidor MCP", "Servidores MCP"));
        }
    }
    Ok(Catalog { entries, note: String::new() })
}

/// Commands, agents and skills of one agent CLI.
#[tauri::command]
pub async fn ai_cli_catalog(agent: String) -> Result<Catalog, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = home().ok_or("No se encontró tu carpeta de usuario")?;
        match agent.as_str() {
            "claude" => claude(),
            "codex" => Ok(codex(&home)),
            "opencode" => Ok(opencode(&home)),
            "antigravity" => Ok(antigravity()),
            other => Err(format!("Agente desconocido: {other}")),
        }
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn front_matter_description_is_read() {
        let dir = std::env::temp_dir().join("maquina-catalog-test");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("a.md");
        std::fs::write(&file, "---\nname: x\ndescription: \"Hace cosas\"\n---\n# Título\ncuerpo").unwrap();
        assert_eq!(md_description(&file), "Hace cosas");
    }

    #[test]
    fn toml_fields_are_read() {
        let t = "name = \"backend-architect\"\ndescription = 'Diseña APIs'\n";
        assert_eq!(toml_field(t, "name").as_deref(), Some("backend-architect"));
        assert_eq!(toml_field(t, "description").as_deref(), Some("Diseña APIs"));
    }

    /// Reads the real folders and starts claude, so it only runs on demand.
    #[test]
    #[ignore]
    fn catalogs_of_this_machine() {
        for a in ["claude", "codex", "opencode", "antigravity"] {
            let c = tauri::async_runtime::block_on(ai_cli_catalog(a.into())).unwrap();
            let count = |t: &str| c.entries.iter().filter(|e| e.trigger == t).count();
            println!("{a}: / {} | @ {} | $ {}", count("/"), count("@"), count("$"));
            assert!(count("/") > 0);
        }
    }
}
