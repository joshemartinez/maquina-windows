use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use super::types::AgentChatEvent;

#[derive(Clone, Debug, Deserialize)]
pub struct RemoteServer {
    pub name: String,
    pub url: String,
}

pub fn validate_servers(servers: &[RemoteServer]) -> Result<(), String> {
    let mut seen = BTreeSet::new();
    if servers.len() > 20 {
        return Err("Este chat admite hasta 20 servidores MCP adicionales.".into());
    }
    for server in servers {
        if server.name.is_empty()
            || server.name.len() > 48
            || !server
                .name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
            || !seen.insert(&server.name)
        {
            return Err("Usa un nombre único con letras, números, guiones o guiones bajos.".into());
        }
        let url = reqwest::Url::parse(&server.url).map_err(|_| "URL MCP no válida.")?;
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if (url.scheme() != "https" && !(local && url.scheme() == "http"))
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(
                "Usa HTTPS o HTTP local, sin credenciales, consultas ni fragmentos en la URL."
                    .into(),
            );
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
pub struct ServerStatus {
    name: String,
    status: String,
    tools: Vec<String>,
}

pub fn codex_status(result: &Value) -> AgentChatEvent {
    let servers = result["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            Some(ServerStatus {
                name: item["name"].as_str()?.into(),
                status: if item["serverCapabilities"].is_object() {
                    "connected"
                } else {
                    "configured"
                }
                .into(),
                tools: item["tools"]
                    .as_object()
                    .into_iter()
                    .flat_map(|tools| tools.keys().take(100).cloned())
                    .collect(),
            })
        })
        .collect();
    AgentChatEvent::McpStatus {
        servers,
        http_supported: Some(true),
    }
}

pub fn claude_status(result: &Value) -> Option<AgentChatEvent> {
    let list = result
        .get("mcpServers")
        .or_else(|| result.get("mcp_servers"))?
        .as_array()?;
    let servers = list
        .iter()
        .filter_map(|item| {
            let status = match item["status"].as_str() {
                Some(s @ ("connected" | "disabled" | "failed" | "pending" | "needs-auth")) => s,
                _ => "configured",
            };
            Some(ServerStatus {
                name: item["name"].as_str()?.into(),
                status: status.into(),
                tools: item["tools"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|t| t["name"].as_str().map(str::to_owned))
                    .take(100)
                    .collect(),
            })
        })
        .collect();
    Some(AgentChatEvent::McpStatus {
        servers,
        http_supported: Some(true),
    })
}

#[derive(Clone, Debug, Serialize)]
pub struct Skill {
    pub name: String,
    description: String,
    pub path: PathBuf,
    native: bool,
}

pub fn codex_skills(result: &Value) -> Vec<Skill> {
    result["data"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|entry| entry["skills"].as_array().into_iter().flatten())
        .filter_map(|skill| {
            let name = skill["name"].as_str()?;
            if skill["enabled"] == false
                || name.is_empty()
                || !name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
            {
                return None;
            }
            Some(Skill {
                name: name.into(),
                description: skill["description"]
                    .as_str()
                    .unwrap_or_default()
                    .chars()
                    .take(240)
                    .collect(),
                path: skill["path"].as_str()?.into(),
                native: true,
            })
        })
        .take(1000)
        .collect()
}

pub fn codex_skill_inputs(prompt: &str, skills: &[Skill]) -> Vec<Value> {
    let names: BTreeSet<_> = prompt
        .split(|c: char| !(c.is_ascii_alphanumeric() || "_-$".contains(c)))
        .filter_map(|word| word.strip_prefix('$'))
        .collect();
    let mut emitted = BTreeSet::new();
    skills
        .iter()
        .filter(|skill| names.contains(skill.name.as_str()) && emitted.insert(skill.name.as_str()))
        .map(|skill| serde_json::json!({ "type": "skill", "name": skill.name, "path": skill.path }))
        .collect()
}

#[derive(Serialize, Default)]
pub struct Integrations {
    skills: Vec<Skill>,
    servers: Vec<ServerStatus>,
}

fn read(path: &Path, limit: u64) -> Option<String> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > limit {
        return None;
    }
    let mut text = String::new();
    file.take(limit).read_to_string(&mut text).ok()?;
    Some(text)
}

fn skill(path: PathBuf) -> Option<Skill> {
    let content = read(&path, 192 * 1024)?;
    let mut name = path.parent()?.file_name()?.to_str()?.to_owned();
    let mut description = String::new();
    let mut lines = content.trim_start_matches('\u{feff}').lines();
    if lines.next().is_some_and(|line| line.trim() == "---") {
        for line in lines.take(60).take_while(|line| line.trim() != "---") {
            if let Some(value) = line.strip_prefix("name:") {
                let value = value.trim().trim_matches(['"', '\'']);
                if !value.is_empty() {
                    name = value.chars().take(100).collect();
                }
            }
            if let Some(value) = line.strip_prefix("description:") {
                let value = value.trim().trim_matches(['"', '\'']);
                if !matches!(value, "|" | ">" | "|-" | ">-") {
                    description = value.chars().take(240).collect();
                }
            }
        }
    }
    Some(Skill {
        name,
        description,
        path,
        native: false,
    })
}

fn scan_skills(roots: &[PathBuf]) -> Vec<Skill> {
    let mut entries = BTreeMap::new();
    for root in roots {
        let mut folders: Vec<_> = std::fs::read_dir(root)
            .into_iter()
            .flatten()
            .flatten()
            .take(1000)
            .map(|e| e.path())
            .collect();
        folders.sort();
        for folder in folders {
            if let Some(skill) = skill(folder.join("SKILL.md")) {
                entries.entry(skill.name.to_lowercase()).or_insert(skill);
            }
        }
    }
    entries.into_values().take(1000).collect()
}

fn home_override(var: &str, fallback: PathBuf) -> PathBuf {
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or(fallback)
}

fn settings(path: &Path) -> Option<Value> {
    let text = read(path, 2 * 1024 * 1024)?;
    let text = text.trim_start_matches('\u{feff}');
    if path.extension().is_some_and(|ext| ext == "toml") {
        return serde_json::to_value(toml::from_str::<toml::Value>(text).ok()?).ok();
    }
    serde_json::from_str(text).ok()
}

fn scan_servers(configs: Vec<(PathBuf, &str)>) -> Vec<ServerStatus> {
    let mut out = BTreeMap::new();
    for (path, pointer) in configs {
        let Some(config) = settings(&path) else {
            continue;
        };
        let Some(mcp) = config.pointer(pointer) else {
            continue;
        };
        let mut add = |name: &str, entry: &Value| {
            if entry.is_object() {
                let status = if entry["enabled"] == false || entry["disabled"] == true {
                    "disabled"
                } else {
                    "configured"
                };
                out.entry(name.to_owned()).or_insert(ServerStatus {
                    name: name.into(),
                    status: status.into(),
                    tools: vec![],
                });
            }
        };
        if let Some(entries) = mcp.as_object() {
            for (name, entry) in entries {
                add(name, entry);
            }
        }
        if let Some(entries) = mcp.as_array() {
            for entry in entries {
                if let Some(name) = entry["name"].as_str() {
                    add(name, entry);
                }
            }
        }
    }
    out.into_values().take(300).collect()
}

fn discover(agent: &str, cwd: &Path, home: &Path) -> Integrations {
    let repo = cwd
        .ancestors()
        .find(|p| p.join(".git").exists())
        .unwrap_or(cwd);
    let levels: Vec<_> = cwd
        .ancestors()
        .take_while(|p| p.starts_with(repo))
        .collect();
    let claude = home_override("CLAUDE_CONFIG_DIR", home.join(".claude"));
    let codex = home_override("CODEX_HOME", home.join(".codex"));
    let config = home_override("XDG_CONFIG_HOME", home.join(".config"));
    let pi = home_override("PI_CODING_AGENT_DIR", home.join(".pi/agent"));
    let vibe = home_override("VIBE_HOME", home.join(".vibe"));
    let extra: &[&str] = match agent {
        "claude" => &[".claude/skills"],
        "codex" => &[".codex/skills"],
        "antigravity" => &[".agent/skills"],
        "opencode" => &[".opencode/skills", ".opencode/skill", ".claude/skills"],
        "gemini" => &[".gemini/skills"],
        "cursor" => &[".cursor/skills"],
        "pi" => &[".pi/skills"],
        "mistral" => &[".vibe/skills"],
        _ => &[],
    };
    let mut goals = Vec::new();
    for base in &levels {
        goals.push(base.join(".agents/skills"));
        goals.extend(extra.iter().map(|path| base.join(path)));
    }
    goals.extend(match agent {
        "claude" => vec![claude.join("skills")],
        "codex" => vec![codex.join("skills")],
        "antigravity" => vec![
            home.join(".gemini/antigravity-cli/skills"),
            home.join(".gemini/config/skills"),
            home.join(".gemini/skills"),
        ],
        "opencode" => vec![config.join("opencode/skills"), claude.join("skills")],
        "gemini" => vec![home.join(".gemini/skills")],
        "cursor" => vec![home.join(".cursor/skills")],
        "pi" => vec![pi.join("skills")],
        "mistral" => vec![vibe.join("skills")],
        _ => vec![],
    });
    // Portable Agent Skills can be selected even when the current CLI doesn't scan this folder.
    goals.push(home.join(".agents/skills"));
    let configs = match agent {
        "claude" => vec![
            (repo.join(".mcp.json"), "/mcpServers"),
            (home.join(".claude.json"), "/mcpServers"),
        ],
        "codex" => levels
            .iter()
            .map(|p| (p.join(".codex/config.toml"), "/mcp_servers"))
            .chain([(codex.join("config.toml"), "/mcp_servers")])
            .collect(),
        "antigravity" => vec![
            (repo.join(".agents/mcp_config.json"), "/mcpServers"),
            (home.join(".gemini/config/mcp_config.json"), "/mcpServers"),
        ],
        "opencode" => vec![
            (cwd.join("opencode.json"), "/mcp"),
            (repo.join("opencode.json"), "/mcp"),
            (config.join("opencode/opencode.json"), "/mcp"),
        ],
        "gemini" => vec![
            (repo.join(".gemini/settings.json"), "/mcpServers"),
            (home.join(".gemini/settings.json"), "/mcpServers"),
        ],
        "cursor" => vec![
            (repo.join(".cursor/mcp.json"), "/mcpServers"),
            (home.join(".cursor/mcp.json"), "/mcpServers"),
        ],
        "pi" => vec![
            (repo.join(".pi/mcp.json"), "/mcpServers"),
            (pi.join("mcp.json"), "/mcpServers"),
        ],
        "mistral" => vec![
            (repo.join(".vibe/config.toml"), "/mcp_servers"),
            (vibe.join("config.toml"), "/mcp_servers"),
        ],
        _ => vec![],
    };
    Integrations {
        skills: scan_skills(&goals),
        servers: scan_servers(configs),
    }
}

#[tauri::command]
pub async fn agent_chat_integrations(
    agent_id: String,
    cwd: String,
) -> Result<Integrations, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = PathBuf::from(cwd);
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from);
        let Some(home) = home else {
            return Integrations::default();
        };
        if !cwd.is_absolute() {
            return Integrations::default();
        }
        discover(&super::normalize_agent_id(&agent_id), &cwd, &home)
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_public_and_local_endpoints_and_rejects_secret_urls() {
        let server = |name: &str, url: &str| RemoteServer {
            name: name.into(),
            url: url.into(),
        };
        assert!(validate_servers(&[
            server("docs", "https://example.com/mcp"),
            server("local", "http://localhost:9000/mcp")
        ])
        .is_ok());
        for url in [
            "http://example.com/mcp",
            "https://me:secret@example.com",
            "https://example.com/mcp?token=x",
            "file:///mcp",
        ] {
            assert!(validate_servers(&[server("docs", url)]).is_err());
        }
        assert!(validate_servers(&[server("a.b", "https://example.com/mcp")]).is_err());
    }

    #[test]
    fn codex_attaches_only_explicit_enabled_skill_mentions() {
        let skills = codex_skills(&serde_json::json!({"data": [{"skills": [
            {"name": "review", "path": "/skills/review/SKILL.md", "enabled": true},
            {"name": "private", "path": "/skills/private/SKILL.md", "enabled": false}
        ]}]}));
        assert!(codex_skill_inputs("review $private $review-tool", &skills).is_empty());
        assert_eq!(
            codex_skill_inputs("Usa $review y $review.", &skills),
            vec![
                serde_json::json!({"type": "skill", "name": "review", "path": "/skills/review/SKILL.md"})
            ]
        );
    }

    #[test]
    fn native_mcp_inventory_does_not_return_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        std::fs::write(&path, "[mcp_servers.docs]\nurl='https://example.com/mcp'\n[mcp_servers.docs.http_headers]\nAuthorization='Bearer secret'").unwrap();
        let servers = scan_servers(vec![(path, "/mcp_servers")]);
        assert_eq!(servers[0].name, "docs");
        assert!(!serde_json::to_string(&servers).unwrap().contains("secret"));
    }
}
