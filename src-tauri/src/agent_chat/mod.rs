//! Structured IDE Agent Chat runtime for Maquina's Terminal section.
//!
//! Manages persistent bidirectional sessions for coding agents (Claude Code, Codex,
//! Antigravity/agy, OpenCode, Pi, Mistral Vibe, Gemini, Grok, Qwen, Kimi, Copilot,
//! Cursor, Cline, Goose, Devin, Hermes, Kiro, DeepSeek Harness, Kilo, etc.) behind one
//! uniform Tauri event stream (`agent-chat-event`) and command surface.

pub mod acp;
pub mod claude;
pub mod codex;
mod codex_turn;
pub mod history;
pub mod integrations;
pub mod pi_vibe;
pub mod types;

use crate::cli_chat::{clean_path, hide, kill_tree};
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use types::*;

pub const EVENT_NAME: &str = "agent-chat-event";

#[derive(Default)]
pub struct AgentChatManager {
    sessions: Mutex<HashMap<String, SessionHandle>>,
}

impl AgentChatManager {
    pub fn shutdown(&self) {
        let drained: Vec<SessionHandle> = {
            let mut map = self.sessions.lock();
            map.drain().map(|(_, v)| v).collect()
        };
        let mut pids = Vec::new();
        for handle in drained {
            let _ = handle.tx.send(DriverCommand::Close);
            let p = handle.pid.swap(0, Ordering::SeqCst);
            if p != 0 {
                pids.push(p);
            }
        }
        crate::cli_chat::kill_trees(&pids);
    }

    pub fn close_pane(&self, pane_id: &str) {
        let removed = self.sessions.lock().remove(pane_id);
        if let Some(handle) = removed {
            let _ = handle.tx.send(DriverCommand::Close);
            let p = handle.pid.swap(0, Ordering::SeqCst);
            if p != 0 {
                kill_tree(p);
            }
        }
    }
}

/// Normalizes CLI aliases/commands (e.g. `agy` -> `antigravity`, `vibe` -> `mistral`) to canonical ids.
pub fn normalize_agent_id(agent_id: &str) -> String {
    match agent_id.trim().to_ascii_lowercase().as_str() {
        "agy" | "antigravity" => "antigravity".into(),
        "vibe" | "mistral" | "mistral-vibe" => "mistral".into(),
        "claude" | "claude-code" => "claude".into(),
        "codex" => "codex".into(),
        "opencode" | "opencode2" => "opencode".into(),
        "pi" => "pi".into(),
        "cursor-agent" | "cursor" => "cursor".into(),
        "kiro-cli" | "kiro" => "kiro".into(),
        "dsh" | "deepseek-harness" => "deepseek-harness".into(),
        other => other.to_string(),
    }
}

/// Returns whether an agent id has a native structured IDE chat transport.
pub fn supports_ide_chat(agent_id: &str) -> bool {
    let norm = normalize_agent_id(agent_id);
    matches!(norm.as_str(), "claude" | "codex" | "pi" | "mistral") || acp::is_acp_agent(&norm)
}

#[tauri::command]
pub async fn agent_chat_start(
    app: AppHandle,
    state: State<'_, AgentChatManager>,
    params: StartSessionParams,
) -> Result<(), String> {
    integrations::validate_servers(&params.mcp_servers)?;
    let pane_id = params.pane_id.clone();
    let agent_id = normalize_agent_id(&params.agent_id);
    let cwd = params.cwd.clone();

    // Stop any previous process attached to this pane cleanly
    state.close_pane(&pane_id);

    let run_id = params.run_id.clone();
    let emit_pane = pane_id.clone();
    let sink: EventSink = Arc::new(move |event| {
        let _ = app.emit(
            EVENT_NAME,
            AgentChatEnvelope {
                run_id: run_id.clone(),
                pane_id: emit_pane.clone(),
                event,
            },
        );
    });

    let normalized = StartSessionParams {
        agent_id: agent_id.clone(),
        ..params
    };

    let (tx, pid) = match agent_id.as_str() {
        "claude" => claude::spawn(normalized, sink)?,
        "codex" => codex::spawn(normalized, sink)?,
        "pi" => pi_vibe::spawn_pi(normalized, sink)?,
        "mistral" => pi_vibe::spawn_vibe(normalized, sink)?,
        _ if acp::is_acp_agent(&agent_id) || normalized.custom_command.is_some() => {
            acp::spawn(normalized, sink)?
        }
        other => {
            return Err(format!(
                "{other} todavía no tiene transporte estructurado de chat IDE; ábrelo en modo Terminal."
            ));
        }
    };

    state.sessions.lock().insert(
        pane_id,
        SessionHandle {
            agent_id,
            cwd,
            tx,
            pid,
        },
    );
    Ok(())
}

/// Saved sessions of an agent in a folder, newest first, for the IDE chat's `/resume`.
#[tauri::command]
pub async fn agent_chat_list_sessions(
    agent_id: String,
    cwd: String,
    custom_command: Option<String>,
) -> Result<Vec<history::StoredSession>, String> {
    let agent = normalize_agent_id(&agent_id);
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(found) = history::list_from_files(&agent, &cwd) {
            return Ok(found);
        }
        if acp::is_acp_agent(&agent) || custom_command.is_some() {
            return acp::list_sessions(&agent, custom_command.as_deref(), &cwd);
        }
        Err(format!("{agent} no guarda conversaciones que Maquina pueda abrir."))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// What was said in a saved session. Empty for ACP agents: they replay it themselves when it is
/// resumed (see the `HistoryLoaded` event).
#[tauri::command]
pub async fn agent_chat_load_history(
    agent_id: String,
    cwd: String,
    session_id: String,
) -> Result<Vec<history::HistoryTurn>, String> {
    let agent = normalize_agent_id(&agent_id);
    tauri::async_runtime::spawn_blocking(move || history::history_from_files(&agent, &cwd, &session_id).unwrap_or(Ok(Vec::new())))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn agent_chat_send(
    state: State<'_, AgentChatManager>,
    params: SendTurnParams,
) -> Result<(), String> {
    let tx = state
        .sessions
        .lock()
        .get(&params.pane_id)
        .map(|h| h.tx.clone())
        .ok_or("La sesión del agente no está activa")?;
    tx.send(DriverCommand::SendTurn {
        turn_id: params.turn_id,
        prompt: params.prompt,
        attachments: params.attachments,
        model: params.model,
        effort: params.effort,
        service_tier: params.service_tier,
        permission_mode: params.permission_mode,
        fast_mode: params.fast_mode,
    })
    .map_err(|_| "El proceso del agente ya no está activo".to_string())
}

#[tauri::command]
pub async fn agent_chat_stop_turn(
    state: State<'_, AgentChatManager>,
    pane_id: String,
) -> Result<(), String> {
    let tx = state.sessions.lock().get(&pane_id).map(|h| h.tx.clone());
    if let Some(tx) = tx {
        let _ = tx.send(DriverCommand::StopTurn);
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_chat_compact(
    state: State<'_, AgentChatManager>,
    pane_id: String,
) -> Result<(), String> {
    let tx = state
        .sessions
        .lock()
        .get(&pane_id)
        .map(|h| h.tx.clone())
        .ok_or("La sesión del agente no está activa")?;
    tx.send(DriverCommand::Compact)
        .map_err(|_| "El proceso del agente ya no está activo".to_string())
}

#[tauri::command]
pub async fn agent_chat_close(
    state: State<'_, AgentChatManager>,
    pane_id: String,
) -> Result<(), String> {
    state.close_pane(&pane_id);
    Ok(())
}

#[tauri::command]
pub async fn agent_chat_set_option(
    state: State<'_, AgentChatManager>,
    pane_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    let tx = state
        .sessions
        .lock()
        .get(&pane_id)
        .map(|h| h.tx.clone())
        .ok_or("La sesión del agente no está activa")?;
    tx.send(DriverCommand::SetOption { key, value })
        .map_err(|_| "El proceso del agente ya no está activo".to_string())
}

#[tauri::command]
pub async fn agent_chat_respond_permission(
    state: State<'_, AgentChatManager>,
    pane_id: String,
    request_id: String,
    option_id: String,
    answers: Option<HashMap<String, String>>,
) -> Result<(), String> {
    let tx = state
        .sessions
        .lock()
        .get(&pane_id)
        .map(|h| h.tx.clone())
        .ok_or("La sesión del agente no está activa")?;
    tx.send(DriverCommand::RespondPermission {
        request_id,
        option_id,
        answers,
    })
    .map_err(|_| "El proceso del agente ya no está activo".to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileMatch {
    pub path: String,
    pub rel_path: String,
    pub is_dir: bool,
}

/// Fast `.gitignore`-aware file search for `@` mentions in the IDE chat composer.
#[tauri::command]
pub async fn agent_chat_list_files(cwd: String, query: String) -> Result<Vec<WorkspaceFileMatch>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&cwd);
        if !root.is_dir() {
            return Ok(vec![]);
        }
        let needle = query.trim().to_ascii_lowercase();
        let mut results = Vec::new();
        let walker = ignore::WalkBuilder::new(&root)
            .hidden(false)
            .git_ignore(true)
            .git_global(true)
            .max_depth(Some(7))
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy();
                name != ".git" && name != "node_modules" && name != "target" && name != ".tmp"
            })
            .build();

        for entry in walker.flatten() {
            if entry.path() == root {
                continue;
            }
            let Ok(rel) = entry.path().strip_prefix(&root) else { continue };
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if !needle.is_empty() && !rel_str.to_ascii_lowercase().contains(&needle) {
                continue;
            }
            results.push(WorkspaceFileMatch {
                path: entry.path().to_string_lossy().into_owned(),
                rel_path: rel_str,
                is_dir: entry.file_type().map(|t| t.is_dir()).unwrap_or(false),
            });
            if results.len() >= 40 {
                break;
            }
        }
        results.sort_by(|a, b| {
            let a_exact = !needle.is_empty() && a.rel_path.to_ascii_lowercase().ends_with(&needle);
            let b_exact = !needle.is_empty() && b.rel_path.to_ascii_lowercase().ends_with(&needle);
            b_exact
                .cmp(&a_exact)
                .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
                .then_with(|| a.rel_path.cmp(&b.rel_path))
        });
        Ok(results)
    })
    .await
    .map_err(|e| format!("Error buscando archivos: {e}"))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkspaceSummary {
    pub branch: String,
    pub files: Vec<AgentFileChange>,
}

/// Reads current git branch and optionally working-tree changed files with unified diffs.
/// By default (`include_files` = false/None) only resolves the branch name so clean Q&A turns stay fast.
#[tauri::command]
pub async fn agent_chat_git_summary(cwd: String, include_files: Option<bool>) -> Result<GitWorkspaceSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = PathBuf::from(&cwd);
        if !dir.is_dir() {
            return Ok(GitWorkspaceSummary { branch: String::new(), files: vec![] });
        }

        let run_git = |args: &[&str]| -> Option<String> {
            let mut cmd = Command::new("git");
            cmd.args(args)
                .current_dir(&dir)
                .env("PATH", clean_path())
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            hide(&mut cmd);
            let out = cmd.output().ok()?;
            out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
        };

        let branch = run_git(&["rev-parse", "--abbrev-ref", "HEAD"])
            .map(|s| s.trim().to_string())
            .unwrap_or_default();

        if !include_files.unwrap_or(false) {
            return Ok(GitWorkspaceSummary { branch, files: vec![] });
        }

        let diff_raw = run_git(&["diff", "--no-color", "HEAD"]).or_else(|| run_git(&["diff", "--no-color"])).unwrap_or_default();
        let mut files = codex::split_unified_diff_files(&diff_raw);

        // Include untracked files so newly created files also show up in the changed-files summary
        if let Some(status_out) = run_git(&["status", "--porcelain=v1", "-uall"]) {
            for line in status_out.lines() {
                if let Some(path) = line.strip_prefix("?? ") {
                    let clean = path.trim().trim_matches('"').to_string();
                    if clean.is_empty() || files.iter().any(|f| f.path == clean) {
                        continue;
                    }
                    let full = dir.join(&clean);
                    let content = std::fs::read_to_string(&full).unwrap_or_default();
                    let line_count = content.lines().count();
                    let preview_diff = if line_count > 0 && line_count <= 400 {
                        let mut d = vec![
                            "--- /dev/null".to_string(),
                            format!("+++ b/{clean}"),
                            format!("@@ -0,0 +1,{line_count} @@"),
                        ];
                        for l in content.lines() {
                            d.push(format!("+{l}"));
                        }
                        Some(d.join("\n"))
                    } else {
                        None
                    };
                    files.push(AgentFileChange {
                        path: clean,
                        added: line_count,
                        removed: 0,
                        status: "added".into(),
                        diff: preview_diff,
                    });
                }
            }
        }

        Ok(GitWorkspaceSummary { branch, files })
    })
    .await
    .map_err(|e| format!("Error leyendo git: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_agent_aliases_and_ide_support() {
        assert_eq!(normalize_agent_id("agy"), "antigravity");
        assert_eq!(normalize_agent_id("vibe"), "mistral");
        assert_eq!(normalize_agent_id("claude-code"), "claude");
        assert!(supports_ide_chat("claude"));
        assert!(supports_ide_chat("codex"));
        assert!(supports_ide_chat("opencode"));
        assert!(supports_ide_chat("agy"));
        assert!(supports_ide_chat("pi"));
        assert!(supports_ide_chat("mistral"));
        assert!(supports_ide_chat("gemini"));
        assert!(supports_ide_chat("grok"));
    }

    #[test]
    fn classifies_and_humanizes_tools() {
        assert_eq!(classify_tool_kind("Bash", None), "command");
        assert_eq!(classify_tool_kind("Edit", None), "edit");
        assert_eq!(classify_tool_kind("Read", None), "read");
        assert_eq!(classify_tool_kind("Grep", None), "search");
        assert_eq!(classify_tool_kind("WebSearch", None), "web");
        assert_eq!(classify_tool_kind("mcp__maquina__foo", None), "mcp");
        assert_eq!(
            humanize_tool_title("Bash", &serde_json::json!({ "command": "pnpm test:unit" })),
            "$ pnpm test:unit"
        );
        assert_eq!(
            humanize_tool_title("Edit", &serde_json::json!({ "file_path": "D:/repo/src/App.tsx" })),
            "Editando App.tsx"
        );
    }

    #[test]
    fn splits_unified_diff_and_counts_lines() {
        let diff = "diff --git a/foo.ts b/foo.ts\n--- a/foo.ts\n+++ b/foo.ts\n@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n";
        let files = codex::split_unified_diff_files(diff);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "foo.ts");
        assert_eq!(files[0].added, 2);
        assert_eq!(files[0].removed, 1);
    }

    #[test]
    fn splits_image_attachments_from_regular_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let png_path = dir.path().join("captura.png");
        let jpg_path = dir.path().join("foto.jpeg");
        let txt_path = dir.path().join("notas.txt");
        let png_bytes = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3];
        let jpg_bytes = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];
        std::fs::write(&png_path, &png_bytes).unwrap();
        std::fs::write(&jpg_path, &jpg_bytes).unwrap();
        std::fs::write(&txt_path, b"hola mundo").unwrap();

        let (images, others) = split_image_attachments(&[
            png_path.to_string_lossy().into_owned(),
            txt_path.to_string_lossy().into_owned(),
            jpg_path.to_string_lossy().into_owned(),
            dir.path().join("missing.png").to_string_lossy().into_owned(),
        ]);

        assert_eq!(images.len(), 2);
        assert_eq!(images[0].mime, "image/png");
        assert!(!images[0].base64.is_empty());
        assert_eq!(images[1].mime, "image/jpeg");
        assert_eq!(others.len(), 2);
        assert!(others[0].ends_with("notas.txt"));
        assert!(others[1].ends_with("missing.png"));
    }

    #[test]
    #[ignore = "spawns real locally installed claude, codex, agy, opencode and pi CLIs"]
    fn live_all_installed_drivers_handshake_and_switch_options() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = tempfile::tempdir().expect("tempdir");
        let cwd = dir.path().to_string_lossy().into_owned();

        let cases: &[(&str, &str, &str)] = &[
            ("claude", "effort", "low"),
            ("codex", "effort", "xhigh"),
            ("antigravity", "thought_level", "xhigh"),
            ("opencode", "effort", "high"),
            ("pi", "effort", "high"),
        ];

        for (agent_id, opt_key, opt_val) in cases {
            let (ev_tx, ev_rx) = mpsc::channel::<AgentChatEvent>();
            let sink: EventSink = Arc::new(move |ev| {
                let _ = ev_tx.send(ev);
            });
            let params = StartSessionParams {
                run_id: None,
                mcp_servers: vec![],
                pane_id: format!("test-{agent_id}"),
                agent_id: (*agent_id).into(),
                cwd: cwd.clone(),
                model: None,
                effort: None,
                permission_mode: Some("ask".into()),
                fast_mode: None,
                service_tier: None,
                resume_session_id: None,
                custom_command: None,
            };
            let (cmd_tx, pid) = match *agent_id {
                "claude" => claude::spawn(params, sink).expect("spawn claude"),
                "codex" => codex::spawn(params, sink).expect("spawn codex"),
                "pi" => pi_vibe::spawn_pi(params, sink).expect("spawn pi"),
                _ => acp::spawn(params, sink).expect("spawn acp"),
            };

            let mut ready_info = None;
            let deadline = std::time::Instant::now() + Duration::from_secs(25);
            while std::time::Instant::now() < deadline {
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                match ev_rx.recv_timeout(left) {
                    Ok(AgentChatEvent::SessionReady {
                        transport,
                        models,
                        current_model,
                        options,
                        permission_modes,
                        slash_commands,
                        ..
                    }) => {
                        println!(
                            "[LIVE OK] {agent_id} ({transport}): {} models (current={current_model}), {} options ({:?}), {} perms, {} slash cmds",
                            models.len(),
                            options.len(),
                            options.iter().map(|o| format!("{}={}", o.id, o.current_value)).collect::<Vec<_>>(),
                            permission_modes.len(),
                            slash_commands.len()
                        );
                        assert!(!models.is_empty(), "{agent_id} should advertise models");
                        ready_info = Some((models.len(), options.len()));
                        break;
                    }
                    Ok(AgentChatEvent::SessionStatus { status, message }) if status == "error" => {
                        panic!("{agent_id} failed to start: {message:?}");
                    }
                    Ok(_) => continue,
                    Err(_) => break,
                }
            }
            assert!(ready_info.is_some(), "{agent_id} timed out before SessionReady");

            // Verify live option change works without crashing
            cmd_tx
                .send(DriverCommand::SetOption {
                    key: (*opt_key).into(),
                    value: (*opt_val).into(),
                })
                .expect("send SetOption");
            let mut updated = false;
            let opt_deadline = std::time::Instant::now() + Duration::from_secs(5);
            while std::time::Instant::now() < opt_deadline {
                match ev_rx.recv_timeout(Duration::from_millis(500)) {
                    Ok(AgentChatEvent::OptionsUpdated { .. }) => {
                        updated = true;
                        break;
                    }
                    Ok(_) => continue,
                    Err(_) => break,
                }
            }
            assert!(updated, "{agent_id} did not emit OptionsUpdated after SetOption({opt_key}={opt_val})");

            let _ = cmd_tx.send(DriverCommand::Close);
            std::thread::sleep(Duration::from_millis(200));
            let p = pid.swap(0, Ordering::SeqCst);
            if p != 0 {
                kill_tree(p);
            }
        }
    }
}
