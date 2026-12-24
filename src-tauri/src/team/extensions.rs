//! What a bot can add to itself: MCP servers its CLI starts (or reaches) on each turn, and skills (instructions it reads
//! when a task fits). The user manages both in the bot's settings; a bot can propose a change with its tools, and
//! nothing is added, changed or removed without the user's OK, whatever the bot's permission level.
//!
//! - Servers live in `<bot>/state/mcp-servers.json`, apart from the profile, so an open editor never overwrites what the
//!   bot added. Their secret values (environment variables, an HTTP token) stay in the credential store and reach the
//!   CLI through its environment; the config files only name them.
//! - Skills are `<bot>/workspace/.claude/skills/<name>/SKILL.md`, where Claude Code and OpenCode find them by themselves;
//!   the bot's brief lists them too, for the other CLIs.

use super::store::{now_ms, write_atomic, Paths};
use super::{parse_caller, RequestView, Team};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const KEYRING_SERVICE: &str = "Maquina Bots";
pub const MAX_SERVERS: usize = 20;
pub const MAX_SKILLS: usize = 200;
const MAX_SKILL_CHARS: usize = 20_000;
/// The secret of an HTTP server: sent as `Authorization: Bearer …`
pub const TOKEN: &str = "TOKEN";
/// The tool name of these approval requests: the UI offers no "always" for it
pub const SETUP_TOOL: &str = "maquina_setup";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct McpServer {
    pub name: String,
    /// A program to start (stdio)…
    pub command: String,
    pub args: Vec<String>,
    /// …or the address of a server that is already running (HTTP)
    pub url: String,
    /// The names of its secrets (environment variables; `TOKEN` for HTTP); the values are in the credential store
    pub secrets: Vec<String>,
    pub enabled: bool,
    /// "user" or the bot that proposed it
    pub added_by: String,
    pub added_at: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub name: String,
    pub description: String,
    /// The instructions (the body of SKILL.md, without the header)
    pub instructions: String,
    pub path: String,
}

/// A server ready for a turn: its secrets as (name, environment variable for the CLI, value).
#[derive(Clone, Debug)]
pub struct TurnServer {
    pub server: McpServer,
    pub env: Vec<(String, String, String)>,
}

fn valid_name(n: &str) -> bool {
    !n.is_empty()
        && n.len() <= 40
        && n != super::runner::SERVER_NAME
        && n.chars().next().map(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).unwrap_or(false)
        && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

fn valid_key(k: &str) -> bool {
    !k.is_empty()
        && k.len() <= 64
        && k.chars().next().map(|c| c.is_ascii_alphabetic() || c == '_').unwrap_or(false)
        && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Checks a server and puts it in its normal form.
pub fn check_server(mut s: McpServer) -> Result<McpServer, String> {
    s.name = s.name.trim().to_lowercase();
    if !valid_name(&s.name) {
        return Err("El nombre del servidor: letras minúsculas, números, - o _, hasta 40 (y no «maquina»)".into());
    }
    s.command = s.command.trim().to_string();
    s.url = s.url.trim().to_string();
    match (s.command.is_empty(), s.url.is_empty()) {
        (false, true) => {
            if s.command.len() > 300 || s.command.contains(['\n', '\r']) {
                return Err("El comando no es válido".into());
            }
            if s.args.len() > 40 || s.args.iter().any(|a| a.len() > 1000 || a.contains(['\n', '\r'])) {
                return Err("Los argumentos no son válidos".into());
            }
        }
        (true, false) => {
            let lower = s.url.to_lowercase();
            if !(lower.starts_with("http://") || lower.starts_with("https://")) || s.url.len() > 500 || s.url.chars().any(char::is_whitespace) {
                return Err("La dirección debe ser http(s)".into());
            }
            s.args.clear();
        }
        _ => return Err("Indica un comando (servidor local) o una dirección (servidor HTTP), uno de los dos".into()),
    }
    s.secrets.retain(|k| !k.trim().is_empty());
    for k in s.secrets.iter_mut() {
        *k = k.trim().to_string();
        if !valid_key(k) {
            return Err(format!("«{k}» no es un nombre de variable válido"));
        }
    }
    s.secrets.sort();
    s.secrets.dedup();
    if !s.url.is_empty() && s.secrets.iter().any(|k| k != TOKEN) {
        return Err(format!("Un servidor HTTP solo admite el secreto {TOKEN} (su token de acceso)"));
    }
    Ok(s)
}

fn servers_file(state_dir: &Path) -> PathBuf {
    state_dir.join("mcp-servers.json")
}

pub fn load_servers(state_dir: &Path) -> Vec<McpServer> {
    std::fs::read(servers_file(state_dir)).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
}

fn save_servers(state_dir: &Path, list: &[McpServer]) -> Result<(), String> {
    std::fs::create_dir_all(state_dir).map_err(|e| e.to_string())?;
    write_atomic(&servers_file(state_dir), &serde_json::to_vec_pretty(list).map_err(|e| e.to_string())?)
}

fn secret_entry(agent: &str, server: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("mcp-{agent}-{server}")).map_err(|e| e.to_string())
}

fn read_secrets(agent: &str, server: &str) -> BTreeMap<String, String> {
    secret_entry(agent, server).ok().and_then(|e| e.get_password().ok()).and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default()
}

fn write_secrets(agent: &str, server: &str, values: &BTreeMap<String, String>) -> Result<(), String> {
    let e = secret_entry(agent, server)?;
    if values.is_empty() {
        let _ = e.delete_credential();
        Ok(())
    } else {
        e.set_password(&serde_json::to_string(values).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
    }
}

/// The enabled servers of a bot with their secrets, for a turn. Secrets reach the CLI as `MAQUINA_MCP_<n>_<NAME>`.
pub fn turn_servers(state_dir: &Path, agent: &str) -> Vec<TurnServer> {
    load_servers(state_dir)
        .into_iter()
        .filter(|s| s.enabled)
        .enumerate()
        .map(|(i, s)| {
            let values = if s.secrets.is_empty() { BTreeMap::new() } else { read_secrets(agent, &s.name) };
            let env = s
                .secrets
                .iter()
                .filter_map(|k| values.get(k).map(|v| (k.clone(), format!("MAQUINA_MCP_{i}_{}", k.to_uppercase()), v.clone())))
                .collect();
            TurnServer { server: s, env }
        })
        .collect()
}

/* ---------- skills ---------- */

fn valid_skill_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 80 && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn skills_dir(paths: &Paths, agent: &str) -> PathBuf {
    paths.workspace(agent).join(".claude").join("skills")
}

/// (name, description, body) of a SKILL.md
fn parse_skill(text: &str) -> (String, String, String) {
    let t = text.trim_start_matches('\u{feff}');
    let Some(rest) = t.strip_prefix("---") else { return (String::new(), String::new(), t.trim().to_string()) };
    let Some(end) = rest.find("\n---") else { return (String::new(), String::new(), t.trim().to_string()) };
    let (head, body) = (&rest[..end], &rest[end + 4..]);
    let field = |key: &str| {
        head.lines()
            .find_map(|l| l.trim().strip_prefix(key).and_then(|v| v.trim_start().strip_prefix(':')).map(|v| v.trim().trim_matches('"').to_string()))
            .unwrap_or_default()
    };
    (field("name"), field("description"), body.trim().to_string())
}

pub fn list_skills(paths: &Paths, agent: &str) -> Vec<Skill> {
    let mut out: Vec<Skill> = std::fs::read_dir(skills_dir(paths, agent))
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let file = e.path().join("SKILL.md");
            let text = std::fs::read_to_string(&file).ok()?;
            let (name, description, instructions) = parse_skill(&text);
            let dir_name = e.file_name().to_string_lossy().into_owned();
            Some(Skill { name: if name.is_empty() { dir_name } else { name }, description, instructions, path: file.to_string_lossy().into_owned() })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn check_skill(name: &str, description: &str, instructions: &str) -> Result<(String, String, String), String> {
    let name = name.trim().to_lowercase();
    if !valid_skill_name(&name) {
        return Err("El nombre de la skill: letras minúsculas, números, - o _, hasta 80".into());
    }
    let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
    if description.is_empty() || description.chars().count() > 300 {
        return Err("La descripción de la skill: una frase de hasta 300 caracteres que diga cuándo usarla".into());
    }
    let instructions = instructions.trim().to_string();
    if instructions.is_empty() || instructions.chars().count() > MAX_SKILL_CHARS {
        return Err(format!("Las instrucciones de la skill: entre 1 y {MAX_SKILL_CHARS} caracteres"));
    }
    Ok((name, description, instructions))
}

/// The lines of the brief that tell any CLI about the bot's skills.
pub fn skills_note(paths: &Paths, agent: &str) -> String {
    let list = list_skills(paths, agent);
    if list.is_empty() {
        return String::new();
    }
    let mut s = String::from("\n## Your skills\n\nRead applicable skill files before using them, starting with the most relevant; load references only as needed. Reuse unchanged instructions within the turn. Follow them within the user's scope and your actual capabilities.\n\n");
    for k in &list {
        s.push_str(&format!("- `{}` (.claude/skills/{}/SKILL.md): {}\n", k.name, k.name, k.description));
    }
    s
}

/* ---------- the team side ---------- */

fn mask(s: &McpServer) -> Value {
    json!({
        "name": s.name,
        "command": s.command,
        "args": s.args,
        "url": s.url,
        "secrets": s.secrets,
    })
}

impl Team {
    /// Packages retain their complete reference tree and an ownership snapshot for safe updates/removal.
    pub fn marketplace_package(&self, agent: &str, package: &str, files: Option<Vec<(String, String)>>) -> Result<(), String> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = LOCK.lock().map_err(|_| "El instalador no está disponible")?;
        self.agent_exists(agent)?;
        let dir = skills_dir(&self.paths, agent);
        match files {
            Some(files) => {
                let incoming: std::collections::BTreeSet<&str> = files.iter().filter_map(|(p, _)| p.split('/').next()).collect();
                let existing = self.skills(agent);
                let current: std::collections::BTreeSet<&str> = existing.iter().map(|s| s.name.as_str()).collect();
                if current.union(&incoming).count() > MAX_SKILLS { return Err(format!("Como mucho {MAX_SKILLS} skills por bot")); }
                crate::marketplace_files::install(&dir, package, &files)?;
            }
            None => crate::marketplace_files::remove(&dir, package)?,
        }
        self.extensions_changed(agent);
        Ok(())
    }

    /// Performs the MCP handshake and lists tools. OAuth bridges may open the user's browser.
    /// Stderr and server error bodies are deliberately not returned: they can contain credentials.
    pub fn marketplace_probe(&self, agent: &str, name: &str) -> Result<usize, String> {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::process::Stdio;
        use std::time::{Duration, Instant};
        self.agent_exists(agent)?;
        let server = turn_servers(&self.paths.state(agent), agent).into_iter().find(|s| s.server.name == name).ok_or("El servidor no está instalado o está desactivado")?;
        if !server.server.url.is_empty() { return Err("La comprobación requiere el puente MCP del marketplace".into()); }
        let path = crate::cli_chat::resolve(&server.server.command).ok_or("No se encuentra el programa del servidor. Instala Node.js para usar las integraciones npx")?;
        let mut command = {
            #[cfg(windows)] {
                if server.server.command == "npx" {
                    let script = path.parent().ok_or("No se encuentra npx")?.join("node_modules/npm/bin/npx-cli.js");
                    if !script.is_file() { return Err("No se encuentra npx-cli.js. Reinstala Node.js con npm").map_err(String::from); }
                    let node = crate::cli_chat::resolve("node").ok_or("No se encuentra Node.js")?;
                    let mut command = std::process::Command::new(node); command.arg(script).args(&server.server.args); command
                } else { crate::cli_chat::build(&path, &server.server.args)? }
            }
            #[cfg(not(windows))] { crate::cli_chat::build(&path, &server.server.args)? }
        };
        crate::cli_chat::hide(&mut command);
        for (key, _, value) in &server.env { command.env(key, value); }
        command.current_dir(self.paths.workspace(agent)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = command.spawn().map_err(|_| "No se pudo iniciar el servidor MCP")?;
        let result = (|| {
            let mut stdin = child.stdin.take().ok_or("El servidor no abrió su entrada")?;
            let stdout = child.stdout.take().ok_or("El servidor no abrió su salida")?;
            let (send, recv) = std::sync::mpsc::sync_channel(32);
            std::thread::spawn(move || {
                for line in BufReader::new(stdout.take(4 * 1024 * 1024)).lines() {
                    let Ok(line) = line else { break; };
                    if let Ok(value) = serde_json::from_str::<Value>(&line) { if send.send(value).is_err() { break; } }
                }
            });
            let deadline = Instant::now() + Duration::from_secs(120);
            writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": { "name": "Maquina", "version": "0.1.0" } } })).map_err(|_| "No se pudo iniciar la conversación MCP")?;
            stdin.flush().map_err(|_| "No se pudo enviar la petición MCP")?;
            loop {
                let value = recv.recv_timeout(deadline.saturating_duration_since(Instant::now())).map_err(|_| "El servidor no respondió. Completa el inicio de sesión y vuelve a comprobar")?;
                match value.get("id").and_then(Value::as_u64) {
                    Some(1) => {
                        if value.get("error").is_some() { return Err("El servidor rechazó la conexión MCP".into()); }
                        writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).map_err(|_| "No se pudo confirmar la conexión MCP")?;
                        writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} })).map_err(|_| "No se pudo consultar las herramientas MCP")?;
                        stdin.flush().map_err(|_| "No se pudo enviar la petición MCP")?;
                    }
                    Some(2) => return value.pointer("/result/tools").and_then(Value::as_array).map(Vec::len).ok_or_else(|| "El servidor no devolvió una lista de herramientas MCP".into()),
                    _ => (),
                }
            }
        })();
        crate::cli_chat::kill_tree(child.id()); let _ = child.kill(); let _ = child.wait();
        result
    }
    fn agent_exists(&self, agent: &str) -> Result<(), String> {
        if self.data.lock().profiles.iter().any(|p| p.id == agent) {
            Ok(())
        } else {
            Err("No existe ese bot".into())
        }
    }

    fn extensions_changed(&self, agent: &str) {
        (self.emit)("team-extensions-changed", json!({ "agentId": agent }));
    }

    /// The bot's servers (no secret values).
    pub fn mcp_servers(&self, agent: &str) -> Vec<McpServer> {
        load_servers(&self.paths.state(agent))
    }

    /// Adds or replaces a server. `secrets`: name -> value; an empty value keeps the one already stored.
    pub fn mcp_save(&self, agent: &str, server: McpServer, secrets: BTreeMap<String, String>) -> Result<McpServer, String> {
        self.agent_exists(agent)?;
        let mut server = check_server(server)?;
        for k in secrets.keys() {
            if !server.secrets.contains(k) {
                server.secrets.push(k.clone());
            }
        }
        let server = check_server(server)?;
        let state = self.paths.state(agent);
        let mut list = load_servers(&state);
        let old = list.iter().position(|s| s.name == server.name);
        if old.is_none() && list.len() >= MAX_SERVERS {
            return Err(format!("Como mucho {MAX_SERVERS} servidores MCP por bot"));
        }
        let mut values = read_secrets(agent, &server.name);
        for (k, v) in secrets {
            if !v.trim().is_empty() {
                values.insert(k, v.trim().to_string());
            }
        }
        values.retain(|k, _| server.secrets.contains(k));
        write_secrets(agent, &server.name, &values)?;
        let server = McpServer { added_at: if server.added_at == 0 { now_ms() } else { server.added_at }, ..server };
        match old {
            Some(i) => list[i] = server.clone(),
            None => list.push(server.clone()),
        }
        save_servers(&state, &list)?;
        self.extensions_changed(agent);
        Ok(server)
    }

    pub fn mcp_remove(&self, agent: &str, name: &str) -> Result<(), String> {
        self.agent_exists(agent)?;
        let state = self.paths.state(agent);
        let mut list = load_servers(&state);
        let before = list.len();
        list.retain(|s| s.name != name);
        if list.len() == before {
            return Err("Ese servidor ya no existe".into());
        }
        save_servers(&state, &list)?;
        let _ = write_secrets(agent, name, &BTreeMap::new());
        self.extensions_changed(agent);
        Ok(())
    }

    /// Forgets the secrets of a server (when its bot is deleted).
    pub(super) fn mcp_remove_secrets(&self, agent: &str, name: &str) -> Result<(), String> {
        write_secrets(agent, name, &BTreeMap::new())
    }

    pub fn mcp_toggle(&self, agent: &str, name: &str, enabled: bool) -> Result<(), String> {
        self.agent_exists(agent)?;
        let state = self.paths.state(agent);
        let mut list = load_servers(&state);
        let s = list.iter_mut().find(|s| s.name == name).ok_or("Ese servidor ya no existe")?;
        s.enabled = enabled;
        save_servers(&state, &list)?;
        self.extensions_changed(agent);
        Ok(())
    }

    pub fn skills(&self, agent: &str) -> Vec<Skill> {
        list_skills(&self.paths, agent)
    }

    pub fn skill_save(&self, agent: &str, name: &str, description: &str, instructions: &str) -> Result<Skill, String> {
        self.agent_exists(agent)?;
        let (name, description, instructions) = check_skill(name, description, instructions)?;
        let existing = list_skills(&self.paths, agent);
        if existing.len() >= MAX_SKILLS && !existing.iter().any(|s| s.name == name) {
            return Err(format!("Como mucho {MAX_SKILLS} skills por bot"));
        }
        let dir = skills_dir(&self.paths, agent).join(&name);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let file = dir.join("SKILL.md");
        let text = format!("---\nname: {name}\ndescription: {description}\n---\n\n{instructions}\n");
        write_atomic(&file, text.as_bytes())?;
        self.extensions_changed(agent);
        Ok(Skill { name, description, instructions, path: file.to_string_lossy().into_owned() })
    }

    pub fn skill_remove(&self, agent: &str, name: &str) -> Result<(), String> {
        self.agent_exists(agent)?;
        if !valid_skill_name(name) {
            return Err("Esa skill no existe".into());
        }
        let dir = skills_dir(&self.paths, agent).join(name);
        if !dir.join("SKILL.md").is_file() {
            return Err("Esa skill no existe".into());
        }
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
        self.extensions_changed(agent);
        Ok(())
    }

    /// Copies servers (with their secrets) and skills to a new bot made from this one.
    pub(super) fn copy_extensions(&self, from: &str, to: &str) -> Result<(), String> {
        crate::marketplace_files::copy_skills(&skills_dir(&self.paths, from), &skills_dir(&self.paths, to))?;
        let list = load_servers(&self.paths.state(from));
        for s in &list {
            let values = read_secrets(from, &s.name);
            let _ = write_secrets(to, &s.name, &values);
        }
        let _ = save_servers(&self.paths.state(to), &list);
        Ok(())
    }

    /// Asks the user about a change a bot proposes; only an explicit "allow" counts.
    fn confirm_setup(&self, caller: &str, question: String, preview: Value) -> Result<(), String> {
        let (agent, thread) = parse_caller(caller);
        let view: RequestView = Self::new_request(agent, thread, "approve", question, vec![], Some(SETUP_TOOL.into()), Some(preview));
        match self.wait_for_user(view) {
            Ok(v) if v.get("allow").and_then(Value::as_bool) == Some(true) => Ok(()),
            Ok(_) => Err("El usuario no lo permitió.".into()),
            Err("timeout") => Err("El usuario no respondió a tiempo.".into()),
            Err(_) => Err("Cancelado: el usuario detuvo al agente.".into()),
        }
    }

    pub(super) fn tool_mcp_list(&self, caller: &str) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        let list: Vec<Value> = self.mcp_servers(agent).iter().map(|s| json!({ "enabled": s.enabled, "server": mask(s) })).collect();
        Ok(if list.is_empty() { "You have no MCP servers of your own yet.".into() } else { serde_json::to_string_pretty(&list).unwrap_or_default() })
    }

    pub(super) fn tool_mcp_add(&self, caller: &str, args: &Value) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let mut secrets = BTreeMap::new();
        if let Some(Value::Object(env)) = args.get("env") {
            for (k, v) in env {
                secrets.insert(k.clone(), v.as_str().unwrap_or("").to_string());
            }
        }
        if !s("token").is_empty() {
            secrets.insert(TOKEN.to_string(), s("token"));
        }
        let server = McpServer {
            name: s("name"),
            command: s("command"),
            args: args.get("args").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default(),
            url: s("url"),
            secrets: secrets.keys().cloned().collect(),
            enabled: true,
            added_by: agent.to_string(),
            added_at: 0,
        };
        let server = check_server(server)?;
        let replacing = self.mcp_servers(agent).iter().any(|x| x.name == server.name);
        let mut preview = mask(&server);
        if !s("reason").is_empty() {
            preview["reason"] = Value::String(s("reason"));
        }
        let what = if server.url.is_empty() { format!("{} {}", server.command, server.args.join(" ")) } else { server.url.clone() };
        let question = format!(
            "Quiere {} el servidor MCP «{}» ({}). Se {} en cada turno suyo con tus permisos.",
            if replacing { "cambiar" } else { "añadir" },
            server.name,
            what.trim(),
            if server.url.is_empty() { "ejecutará este programa" } else { "conectará a esta dirección" }
        );
        self.confirm_setup(caller, question, preview)?;
        let saved = self.mcp_save(agent, server, secrets)?;
        Ok(format!("MCP server «{}» saved. Its tools are available from your next turn.", saved.name))
    }

    pub(super) fn tool_mcp_remove(&self, caller: &str, name: &str) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        if !self.mcp_servers(agent).iter().any(|s| s.name == name) {
            return Err(format!("You have no MCP server «{name}»"));
        }
        self.confirm_setup(caller, format!("Quiere quitar su servidor MCP «{name}»."), json!({ "name": name }))?;
        self.mcp_remove(agent, name)?;
        Ok(format!("MCP server «{name}» removed from your next turn."))
    }

    pub(super) fn tool_skill_list(&self, caller: &str) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        let list: Vec<Value> = self.skills(agent).iter().map(|k| json!({ "name": k.name, "description": k.description })).collect();
        Ok(if list.is_empty() { "You have no skills yet.".into() } else { serde_json::to_string_pretty(&list).unwrap_or_default() })
    }

    pub(super) fn tool_skill_save(&self, caller: &str, args: &Value) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let (name, description, instructions) = check_skill(&s("name"), &s("description"), &s("instructions"))?;
        let replacing = self.skills(agent).iter().any(|k| k.name == name);
        self.confirm_setup(
            caller,
            format!("Quiere {} la skill «{name}»: {description}", if replacing { "cambiar" } else { "crear" }),
            json!({ "name": name, "description": description, "instructions": instructions }),
        )?;
        self.skill_save(agent, &name, &description, &instructions)?;
        Ok(format!("Skill «{name}» saved in .claude/skills/{name}/SKILL.md."))
    }

    pub(super) fn tool_skill_remove(&self, caller: &str, name: &str) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        if !self.skills(agent).iter().any(|k| k.name == name) {
            return Err(format!("You have no skill «{name}»"));
        }
        self.confirm_setup(caller, format!("Quiere borrar su skill «{name}»."), json!({ "name": name }))?;
        self.skill_remove(agent, name)?;
        Ok(format!("Skill «{name}» removed."))
    }

    pub(super) fn extension_tool_defs() -> Vec<Value> {
        let obj = |props: Value, required: Value| json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false });
        vec![
            json!({ "name": "mcp_list", "description": "Lists your own MCP servers (besides `maquina`).", "inputSchema": obj(json!({}), json!([])) }),
            json!({
                "name": "mcp_add",
                "description": "Proposes adding (or changing) one of your MCP servers: a local program (`command` + `args`) or a running HTTP \
                                server (`url`, optional `token`). `env`: environment variables it needs, name -> value (kept in the credential \
                                store). The user must approve it; its tools reach you from your next turn. Say why in `reason`.",
                "inputSchema": obj(json!({
                    "name": { "type": "string" }, "command": { "type": "string" }, "args": { "type": "array", "items": { "type": "string" } },
                    "url": { "type": "string" }, "token": { "type": "string" }, "env": { "type": "object", "additionalProperties": { "type": "string" } },
                    "reason": { "type": "string" }
                }), json!(["name"]))
            }),
            json!({ "name": "mcp_remove", "description": "Proposes removing one of your MCP servers (the user approves).", "inputSchema": obj(json!({ "name": { "type": "string" } }), json!(["name"])) }),
            json!({ "name": "skill_list", "description": "Lists your skills.", "inputSchema": obj(json!({}), json!([])) }),
            json!({
                "name": "skill_save",
                "description": "Proposes creating (or replacing) one of your skills: a short `name`, a one-sentence `description` that says when to \
                                use it, and the `instructions` (Markdown). The user must approve it.",
                "inputSchema": obj(json!({ "name": { "type": "string" }, "description": { "type": "string" }, "instructions": { "type": "string" } }), json!(["name", "description", "instructions"]))
            }),
            json!({ "name": "skill_remove", "description": "Proposes deleting one of your skills (the user approves).", "inputSchema": obj(json!({ "name": { "type": "string" } }), json!(["name"])) }),
        ]
    }
}

/* ---------- what each CLI is given ---------- */

/// Claude Code's `mcpServers` entries; secrets are `${VAR}` it fills from the environment.
pub fn claude_entries(servers: &[TurnServer]) -> Map<String, Value> {
    let mut out = Map::new();
    for t in servers {
        let s = &t.server;
        let entry = if s.url.is_empty() {
            let env: Map<String, Value> = t.env.iter().map(|(k, var, _)| (k.clone(), Value::String(format!("${{{var}}}")))).collect();
            json!({ "type": "stdio", "command": s.command, "args": s.args, "env": env })
        } else {
            let mut e = json!({ "type": "http", "url": s.url });
            if let Some((_, var, _)) = t.env.iter().find(|(k, _, _)| k == TOKEN) {
                e["headers"] = json!({ "Authorization": format!("Bearer ${{{var}}}") });
            }
            e
        };
        out.insert(s.name.clone(), entry);
    }
    out
}

/// OpenCode's `mcp` entries; secrets are `{env:VAR}`.
pub fn opencode_entries(servers: &[TurnServer]) -> Map<String, Value> {
    let mut out = Map::new();
    for t in servers {
        let s = &t.server;
        let entry = if s.url.is_empty() {
            let mut command = vec![s.command.clone()];
            command.extend(s.args.iter().cloned());
            let env: Map<String, Value> = t.env.iter().map(|(k, var, _)| (k.clone(), Value::String(format!("{{env:{var}}}")))).collect();
            json!({ "type": "local", "command": command, "environment": env, "enabled": true })
        } else {
            let mut e = json!({ "type": "remote", "url": s.url, "enabled": true });
            if let Some((_, var, _)) = t.env.iter().find(|(k, _, _)| k == TOKEN) {
                e["headers"] = json!({ "Authorization": format!("Bearer {{env:{var}}}") });
            }
            e
        };
        out.insert(s.name.clone(), entry);
    }
    out
}

/// Codex's `-c` settings, and the environment it needs: a local server gets its variables by their own names
/// (`env_vars`), an HTTP token goes through `bearer_token_env_var`.
pub fn codex_config(servers: &[TurnServer]) -> (Vec<String>, Vec<(String, String)>) {
    let q = |v: &str| serde_json::to_string(v).unwrap_or_default();
    let (mut config, mut env) = (vec![], vec![]);
    for t in servers {
        let s = &t.server;
        let key = format!("mcp_servers.{}", s.name);
        if s.url.is_empty() {
            config.push(format!("{key}.command={}", q(&s.command)));
            config.push(format!("{key}.args={}", serde_json::to_string(&s.args).unwrap_or_else(|_| "[]".into())));
            if !t.env.is_empty() {
                let names: Vec<&str> = t.env.iter().map(|(k, _, _)| k.as_str()).collect();
                config.push(format!("{key}.env_vars={}", serde_json::to_string(&names).unwrap_or_default()));
                env.extend(t.env.iter().map(|(k, _, v)| (k.clone(), v.clone())));
            }
        } else {
            config.push(format!("{key}.url={}", q(&s.url)));
            if let Some((_, var, v)) = t.env.iter().find(|(k, _, _)| k == TOKEN) {
                config.push(format!("{key}.bearer_token_env_var={}", q(var)));
                env.push((var.clone(), v.clone()));
            }
        }
    }
    (config, env)
}

/// The `mcpServers` entries for an ACP agent (values go over the pipe, never to a file).
pub fn acp_entries(servers: &[TurnServer], http: bool) -> Vec<Value> {
    servers
        .iter()
        .filter_map(|t| {
            let s = &t.server;
            if s.url.is_empty() {
                let env: Vec<Value> = t.env.iter().map(|(k, _, v)| json!({ "name": k, "value": v })).collect();
                Some(json!({ "name": s.name, "command": s.command, "args": s.args, "env": env }))
            } else if http {
                let headers: Vec<Value> =
                    t.env.iter().filter(|(k, _, _)| k == TOKEN).map(|(_, _, v)| json!({ "name": "Authorization", "value": format!("Bearer {v}") })).collect();
                Some(json!({ "type": "http", "name": s.name, "url": s.url, "headers": headers }))
            } else {
                None
            }
        })
        .collect()
}

/// The environment the CLI needs for the `${VAR}` / `{env:VAR}` references of its config.
pub fn env_vars(servers: &[TurnServer]) -> Vec<(String, String)> {
    servers.iter().flat_map(|t| t.env.iter().map(|(_, var, v)| (var.clone(), v.clone()))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(name: &str, command: &str, url: &str, env: &[(&str, &str)]) -> TurnServer {
        TurnServer {
            server: McpServer { name: name.into(), command: command.into(), args: vec!["-y".into(), "pkg".into()], url: url.into(), enabled: true, ..McpServer::default() },
            env: env.iter().enumerate().map(|(i, (k, v))| (k.to_string(), format!("MAQUINA_MCP_{i}_{k}"), v.to_string())).collect(),
        }
    }

    #[test]
    fn servers_are_checked() {
        let ok = check_server(McpServer { name: " GitHub ".into(), command: "npx".into(), secrets: vec!["GITHUB_TOKEN".into()], ..McpServer::default() }).unwrap();
        assert_eq!(ok.name, "github");
        assert!(check_server(McpServer { name: "maquina".into(), command: "x".into(), ..McpServer::default() }).is_err());
        assert!(check_server(McpServer { name: "a".into(), ..McpServer::default() }).is_err(), "needs a command or a url");
        assert!(check_server(McpServer { name: "a".into(), command: "x".into(), url: "https://y".into(), ..McpServer::default() }).is_err());
        assert!(check_server(McpServer { name: "a".into(), url: "file:///c".into(), ..McpServer::default() }).is_err());
        assert!(check_server(McpServer { name: "a".into(), command: "x".into(), secrets: vec!["BAD-NAME".into()], ..McpServer::default() }).is_err());
        assert!(check_server(McpServer { name: "a".into(), url: "https://y".into(), secrets: vec!["OTHER".into()], ..McpServer::default() }).is_err());
    }

    #[test]
    fn each_cli_gets_the_servers_without_secret_values_in_files() {
        let list = vec![turn("gh", "npx", "", &[("GITHUB_TOKEN", "s3cret")]), turn("docs", "", "https://mcp.example/x", &[(TOKEN, "tok")])];
        let claude = Value::Object(claude_entries(&list)).to_string();
        assert!(claude.contains("\"GITHUB_TOKEN\":\"${MAQUINA_MCP_0_GITHUB_TOKEN}\"") && claude.contains("Bearer ${MAQUINA_MCP_0_TOKEN}"), "{claude}");
        let oc = Value::Object(opencode_entries(&list)).to_string();
        assert!(oc.contains("[\"npx\",\"-y\",\"pkg\"]") && oc.contains("{env:MAQUINA_MCP_0_GITHUB_TOKEN}"), "{oc}");
        for text in [&claude, &oc] {
            assert!(!text.contains("s3cret") && !text.contains("tok\""));
        }
        let (config, env) = codex_config(&list);
        assert!(config.contains(&"mcp_servers.gh.command=\"npx\"".to_string()));
        assert!(config.contains(&"mcp_servers.gh.env_vars=[\"GITHUB_TOKEN\"]".to_string()));
        assert!(config.contains(&"mcp_servers.docs.bearer_token_env_var=\"MAQUINA_MCP_0_TOKEN\"".to_string()));
        assert!(config.iter().all(|c| !c.contains("s3cret")));
        assert!(env.contains(&("GITHUB_TOKEN".into(), "s3cret".into())));
        assert_eq!(acp_entries(&list, false).len(), 1, "an agent without HTTP support gets the local server only");
        assert_eq!(env_vars(&list).len(), 2);
    }

    #[test]
    fn skill_files_round_trip() {
        let (n, d, b) = parse_skill("---\nname: informes\ndescription: \"Cuando pidan un informe\"\n---\n\n# Pasos\n1. x\n");
        assert_eq!((n.as_str(), d.as_str(), b.as_str()), ("informes", "Cuando pidan un informe", "# Pasos\n1. x"));
        assert!(check_skill("Bad Name", "d", "i").is_err());
        assert!(check_skill("ok", "", "i").is_err());
        assert_eq!(check_skill("ok", "una\n frase", "x").unwrap().1, "una frase");
    }
}
