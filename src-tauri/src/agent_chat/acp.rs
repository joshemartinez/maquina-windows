//! Persistent bidirectional ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) driver.
//! Covers Antigravity (`agy acp`), OpenCode (`opencode acp`), Gemini CLI (`gemini --acp`),
//! Grok (`grok agent stdio`), Qwen (`qwen --experimental-acp`), Kimi (`kimi acp`),
//! GitHub Copilot (`copilot --acp`), Cursor (`cursor-agent acp`), Cline (`cline --acp`),
//! Goose (`goose acp`), Devin (`devin acp`), Hermes (`hermes acp`), Kiro (`kiro-cli acp`),
//! DeepSeek Harness (`dsh --profile acp`), and custom ACP commands.
//!
//! Reads live `configOptions` (model, thought_level/effort, mode) and `modes` directly from
//! `session/new` / `session/load`, applies changes live via `session/set_config_option` /
//! `session/set_mode` / `session/set_model`, streams `session/update` notifications, and handles
//! `session/request_permission` interactively.

use super::types::*;
use crate::cli_chat::kill_tree;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Instant;

enum LoopMsg {
    Cmd(DriverCommand),
    Stdout(Value),
    StdoutClosed,
}

struct AcpLaunchSpec {
    bin: &'static str,
    args: &'static [&'static str],
    env: &'static [(&'static str, &'static str)],
    skip_perm_flag: Option<&'static str>,
}

fn spec_for(agent_id: &str) -> Option<AcpLaunchSpec> {
    match agent_id {
        "antigravity" | "agy" => Some(AcpLaunchSpec {
            bin: "agy",
            args: &["acp"],
            env: &[],
            skip_perm_flag: Some("--dangerously-skip-permissions"),
        }),
        "opencode" => Some(AcpLaunchSpec {
            bin: "opencode",
            args: &["acp"],
            env: &[("OPENCODE_CLIENT", "acp"), ("OPENCODE_ENABLE_QUESTION_TOOL", "false")],
            skip_perm_flag: None,
        }),
        "gemini" => Some(AcpLaunchSpec {
            bin: "gemini",
            args: &["--experimental-acp"],
            env: &[("NO_BROWSER", "true")],
            skip_perm_flag: None,
        }),
        "grok" => Some(AcpLaunchSpec {
            bin: "grok",
            args: &["agent", "stdio"],
            env: &[],
            skip_perm_flag: None,
        }),
        "qwen" => Some(AcpLaunchSpec {
            bin: "qwen",
            args: &["--experimental-acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "kimi" => Some(AcpLaunchSpec {
            bin: "kimi",
            args: &["acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "copilot" => Some(AcpLaunchSpec {
            bin: "copilot",
            args: &["--acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "cursor" => Some(AcpLaunchSpec {
            bin: "cursor-agent",
            args: &["acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "cline" => Some(AcpLaunchSpec {
            bin: "cline",
            args: &["--acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "goose" => Some(AcpLaunchSpec {
            bin: "goose",
            args: &["acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "devin" => Some(AcpLaunchSpec {
            bin: "devin",
            args: &["acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "hermes" => Some(AcpLaunchSpec {
            bin: "hermes",
            args: &["acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "kiro" => Some(AcpLaunchSpec {
            bin: "kiro-cli",
            args: &["acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "deepseek-harness" => Some(AcpLaunchSpec {
            bin: "dsh",
            args: &["--profile", "acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        "kilo" => Some(AcpLaunchSpec {
            bin: "kilo",
            args: &["acp"],
            env: &[],
            skip_perm_flag: None,
        }),
        _ => None,
    }
}

pub fn is_acp_agent(agent_id: &str) -> bool {
    spec_for(agent_id).is_some()
}

pub fn acp_permission_modes(agent_id: &str) -> Vec<AgentPermissionModeOption> {
    if agent_id == "antigravity" || agent_id == "agy" {
        return vec![
            AgentPermissionModeOption { id: "ask".into(), label: "Preguntar".into(), description: "Pregunta antes de editar archivos o ejecutar comandos".into() },
            AgentPermissionModeOption { id: "accept-edits".into(), label: "Aceptar ediciones".into(), description: "Aprueba ediciones de archivos en el workspace automáticamente".into() },
            AgentPermissionModeOption { id: "auto".into(), label: "Auto".into(), description: "Aprueba ediciones y comandos seguros automáticamente".into() },
            AgentPermissionModeOption { id: "plan".into(), label: "Plan".into(), description: "Planifica en detalle antes de ejecutar cambios".into() },
            AgentPermissionModeOption { id: "full".into(), label: "Acceso total".into(), description: "Aprueba automáticamente todas las solicitudes de permisos".into() },
        ];
    }
    vec![
        AgentPermissionModeOption { id: "ask".into(), label: "Preguntar".into(), description: "Pregunta antes de editar archivos o ejecutar comandos".into() },
        AgentPermissionModeOption { id: "accept-edits".into(), label: "Aceptar ediciones".into(), description: "Aprueba ediciones de archivos automáticamente".into() },
        AgentPermissionModeOption { id: "full".into(), label: "Acceso total".into(), description: "Aprueba automáticamente todas las acciones".into() },
    ]
}

fn acp_slash_commands(agent_id: &str) -> Vec<AgentSlashCommand> {
    let mut cmds = vec![
        AgentSlashCommand { name: "clear".into(), description: "Empieza una conversación nueva".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
        AgentSlashCommand { name: "compact".into(), description: "Resume el historial para liberar contexto".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
    ];
    if agent_id == "antigravity" || agent_id == "agy" {
        cmds.extend([
            AgentSlashCommand { name: "plan".into(), description: "Cambia a modo Plan".into(), argument_hint: "".into(), group: "Antigravity".into(), trigger: "/".into() },
            AgentSlashCommand { name: "context".into(), description: "Muestra el uso de contexto".into(), argument_hint: "".into(), group: "Antigravity".into(), trigger: "/".into() },
            AgentSlashCommand { name: "skills".into(), description: "Lista las skills disponibles".into(), argument_hint: "".into(), group: "Antigravity".into(), trigger: "/".into() },
        ]);
    } else if agent_id == "opencode" {
        cmds.extend([
            AgentSlashCommand { name: "init".into(), description: "Crea o actualiza AGENTS.md".into(), argument_hint: "".into(), group: "OpenCode".into(), trigger: "/".into() },
            AgentSlashCommand { name: "undo".into(), description: "Deshace el último turno y sus cambios".into(), argument_hint: "".into(), group: "OpenCode".into(), trigger: "/".into() },
        ]);
    }
    cmds
}

struct PendingAcpPerm {
    rpc_id: Value,
    options: Vec<AgentPermissionOption>,
}

fn acp_command(agent_id: &str, custom_command: Option<&str>, cwd: &std::path::Path, skip_permissions: bool) -> Result<std::process::Command, String> {
    if let Some(spec) = spec_for(agent_id) {
        let mut args: Vec<String> = spec.args.iter().map(|s| s.to_string()).collect();
        if skip_permissions {
            if let Some(flag) = spec.skip_perm_flag {
                args.push(flag.to_string());
            }
        }
        let mut c = resolve_direct_command(spec.bin, &args, cwd)?;
        for (k, v) in spec.env {
            c.env(k, v);
        }
        Ok(c)
    } else if let Some(custom) = custom_command {
        let parts: Vec<String> = custom.split_whitespace().map(str::to_string).collect();
        let (first, rest) = parts.split_first().ok_or("Comando ACP vacío")?;
        resolve_direct_command(first, rest, cwd)
    } else {
        Err(format!("Agente ACP no soportado: {agent_id}"))
    }
}

/// Asks the agent itself for its saved sessions in `cwd` (`session/list`), then stops it.
pub fn list_sessions(agent_id: &str, custom_command: Option<&str>, cwd: &str) -> Result<Vec<super::history::StoredSession>, String> {
    use std::time::Duration;
    let dir = PathBuf::from(cwd);
    if !dir.is_dir() {
        return Err(format!("Carpeta no válida: {cwd}"));
    }
    let mut cmd = acp_command(agent_id, custom_command, &dir, false)?;
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo iniciar {agent_id}: {e}"))?;
    let pid = child.id();
    let mut stdin = child.stdin.take().ok_or("Sin stdin")?;
    let stdout = child.stdout.take().ok_or("Sin stdout")?;
    let (tx, rx) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
                if tx.send(v).is_err() {
                    break;
                }
            }
        }
    });
    let send = |stdin: &mut std::process::ChildStdin, v: Value| {
        let _ = stdin.write_all(format!("{v}\n").as_bytes()).and_then(|_| stdin.flush());
    };
    // Waits for the answer to request `id`, skipping notifications; agents can take a while to boot.
    let wait = |id: u64, secs: u64| -> Result<Value, String> {
        let deadline = Instant::now() + Duration::from_secs(secs);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let v = rx.recv_timeout(left).map_err(|_| format!("{agent_id} no respondió a tiempo"))?;
            if v.get("method").is_none() && v.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(err) = v.get("error") {
                    return Err(err.get("message").and_then(Value::as_str).unwrap_or("Error del agente").to_string());
                }
                return Ok(v.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    };
    let result = (|| {
        send(&mut stdin, json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false }
        }}));
        let init = wait(1, 45)?;
        let caps = init.get("agentCapabilities").cloned().unwrap_or(Value::Null);
        let can_list = ["/sessionCapabilities/list", "/session_capabilities/list"].iter().any(|p| caps.pointer(p).is_some());
        if !can_list {
            return Err(format!("{} no permite listar sus conversaciones guardadas.", super::normalize_agent_id(agent_id)));
        }
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        for page in 0..5u64 {
            let mut p = json!({ "cwd": cwd });
            if let Some(ref c) = cursor {
                p["cursor"] = json!(c);
            }
            let id = 2 + page;
            send(&mut stdin, json!({ "jsonrpc": "2.0", "id": id, "method": "session/list", "params": p }));
            let res = wait(id, 30)?;
            for s in res.get("sessions").and_then(Value::as_array).into_iter().flatten() {
                let Some(sid) = s.get("sessionId").and_then(Value::as_str) else { continue };
                if let Some(c) = s.get("cwd").and_then(Value::as_str) {
                    if !super::history::same_dir(c, cwd) {
                        continue;
                    }
                }
                let updated_at = s
                    .get("updatedAt")
                    .and_then(Value::as_str)
                    .and_then(crate::usage_ops::ts_ms)
                    .unwrap_or(0);
                let title = s.get("title").and_then(Value::as_str).filter(|t| !t.trim().is_empty()).unwrap_or(sid);
                out.push(super::history::StoredSession { id: sid.to_string(), title: title.split_whitespace().collect::<Vec<_>>().join(" "), updated_at, origin: String::new() });
            }
            cursor = res.get("nextCursor").and_then(Value::as_str).map(str::to_string);
            if cursor.is_none() || out.len() >= 200 {
                break;
            }
        }
        out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        out.truncate(200);
        Ok(out)
    })();
    drop(stdin);
    kill_tree(pid);
    let _ = child.wait();
    result
}

pub fn spawn(
    params: StartSessionParams,
    sink: EventSink,
) -> Result<(mpsc::Sender<DriverCommand>, Arc<AtomicU32>), String> {
    let cwd = PathBuf::from(&params.cwd);
    if !cwd.is_dir() {
        return Err(format!("Carpeta no válida: {}", params.cwd));
    }

    let initial_perm = params.permission_mode.clone().unwrap_or_else(|| "ask".into());

    let mut cmd = acp_command(&params.agent_id, params.custom_command.as_deref(), &cwd, initial_perm == "full")?;

    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo iniciar {} en modo IDE: {e}", params.agent_id))?;
    let pid_val = child.id();
    let pid = Arc::new(AtomicU32::new(pid_val));
    let mut stdin = child.stdin.take().ok_or("No se pudo abrir stdin del agente ACP")?;
    let stdout = child.stdout.take().ok_or("No se pudo abrir stdout del agente ACP")?;
    let stderr = child.stderr.take();

    let (cmd_tx, cmd_rx) = mpsc::channel::<DriverCommand>();
    let (loop_tx, loop_rx) = mpsc::channel::<LoopMsg>();

    let loop_tx_cmd = loop_tx.clone();
    std::thread::spawn(move || {
        while let Ok(c) = cmd_rx.recv() {
            let is_close = matches!(c, DriverCommand::Close);
            if loop_tx_cmd.send(LoopMsg::Cmd(c)).is_err() || is_close {
                break;
            }
        }
    });

    let loop_tx_out = loop_tx.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                if v.is_object() && loop_tx_out.send(LoopMsg::Stdout(v)).is_err() {
                    break;
                }
            }
        }
        let _ = loop_tx_out.send(LoopMsg::StdoutClosed);
    });

    let stderr_buf = Arc::new(parking_lot::Mutex::new(String::new()));
    if let Some(mut err) = stderr {
        let sink_err = stderr_buf.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let mut s = sink_err.lock();
                s.push_str(&String::from_utf8_lossy(&buf[..n]));
                if s.len() > 16384 {
                    let cut = s.len() - 8192;
                    let cut = (cut..s.len()).find(|i| s.is_char_boundary(*i)).unwrap_or(s.len());
                    s.drain(..cut);
                }
            }
        });
    }

    let pid_thread = pid.clone();
    let agent_id = params.agent_id.clone();
    std::thread::spawn(move || {
        let mut rpc_seq: u64 = 1;
        let send_json = |stdin: &mut std::process::ChildStdin, val: &Value| -> bool {
            let mut s = val.to_string();
            s.push('\n');
            stdin.write_all(s.as_bytes()).and_then(|_| stdin.flush()).is_ok()
        };

        let mut pending_rpc: HashMap<u64, String> = HashMap::new();
        let mut send_req = |stdin: &mut std::process::ChildStdin, method: &str, p: Value, tag: &str| -> u64 {
            let id = rpc_seq;
            rpc_seq += 1;
            pending_rpc.insert(id, tag.to_string());
            let _ = send_json(stdin, &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": p }));
            id
        };

        sink(AgentChatEvent::SessionStatus { status: "starting".into(), message: None });

        send_req(
            &mut stdin,
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientInfo": { "name": "maquina", "version": "1.0.0" },
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false
                }
            }),
            "initialize",
        );

        let mut session_id = String::new();
        let mut models: Vec<AgentModelOption> = vec![];
        let mut current_model = params.model.clone().unwrap_or_default();
        let mut options: Vec<AgentConfigOption> = vec![];
        let mut current_perm = initial_perm.clone();
        let mut model_config_id: Option<String> = None;
        let mut mode_config_id: Option<String> = None;
        let mut has_native_modes = false;
        let mut slash_commands = acp_slash_commands(&agent_id);
        let mut ready = false;
        let mut queued_before_ready: Vec<DriverCommand> = Vec::new();

        let mut active_turn_id: Option<String> = None;
        let mut turn_started_at: Option<Instant> = None;
        let mut text_seq: u64 = 0;
        let mut thought_seq: u64 = 0;
        let mut pending_perms: HashMap<String, PendingAcpPerm> = HashMap::new();
        // While `session/load` runs the agent replays the old conversation as session/update
        // notifications: they become the chat's history instead of text in the current turn.
        let mut shared_mcp = Vec::new();
        let mut replaying = false;
        let mut replay: Vec<super::history::HistoryTurn> = Vec::new();

        let apply_session_state = |res: &Value,
                                       models: &mut Vec<AgentModelOption>,
                                       current_model: &mut String,
                                       options: &mut Vec<AgentConfigOption>,
                                       model_config_id: &mut Option<String>,
                                       mode_config_id: &mut Option<String>,
                                       has_native_modes: &mut bool| {
            let (parsed_models, parsed_current_model, parsed_opts, m_cid, mode_cid, modes_present) = parse_acp_session_options(res);
            if !parsed_models.is_empty() {
                *models = parsed_models;
            }
            if !parsed_current_model.is_empty() {
                *current_model = parsed_current_model;
            }
            *options = parsed_opts;
            if m_cid.is_some() {
                *model_config_id = m_cid;
            }
            if mode_cid.is_some() {
                *mode_config_id = mode_cid;
            }
            if modes_present {
                *has_native_modes = true;
            }
        };

        while let Ok(msg) = loop_rx.recv() {
            match msg {
                LoopMsg::Cmd(DriverCommand::Close) => break,
                LoopMsg::Cmd(cmd) if !ready && matches!(cmd, DriverCommand::SendTurn { .. }) => {
                    queued_before_ready.push(cmd);
                }
                LoopMsg::Cmd(DriverCommand::StopTurn) => {
                    if !session_id.is_empty() {
                        let _ = send_json(
                            &mut stdin,
                            &json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": session_id } }),
                        );
                    }
                    if let Some(tid) = active_turn_id.take() {
                        sink(AgentChatEvent::TurnCompleted {
                            turn_id: tid,
                            status: "cancelled".into(),
                            error: None,
                            duration_ms: turn_started_at.take().map(|t| t.elapsed().as_millis() as u64),
                        });
                    }
                    sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                }
                LoopMsg::Cmd(DriverCommand::Compact) => {
                    if !session_id.is_empty() {
                        let tid = format!("compact-{}", uuid::Uuid::new_v4());
                        active_turn_id = Some(tid.clone());
                        turn_started_at = Some(Instant::now());
                        sink(AgentChatEvent::TurnStarted { turn_id: tid.clone() });
                        sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });
                        let id = rpc_seq;
                        rpc_seq += 1;
                        pending_rpc.insert(id, format!("session/prompt:{tid}"));
                        let _ = send_json(
                            &mut stdin,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "method": "session/prompt",
                                "params": {
                                    "sessionId": session_id,
                                    "prompt": [{ "type": "text", "text": "/compact" }]
                                }
                            }),
                        );
                    }
                }
                LoopMsg::Cmd(DriverCommand::SetOption { key, value }) => {
                    if session_id.is_empty() {
                        continue;
                    }
                    if key == "permission_mode" {
                        current_perm = value.clone();
                        // Also map to native ACP mode if available (e.g. Antigravity's default / accept-edits / auto / plan)
                        let acp_mode = match value.as_str() {
                            "ask" => Some("default"),
                            "accept-edits" => Some("accept-edits"),
                            "auto" => Some("auto"),
                            "plan" => Some("plan"),
                            _ => None,
                        };
                        if let Some(m) = acp_mode {
                            if let Some(ref cid) = mode_config_id {
                                let has_choice = options.iter().any(|o| &o.id == cid && o.choices.iter().any(|c| c.value == m));
                                if has_choice {
                                    let id = rpc_seq;
                                    rpc_seq += 1;
                                    pending_rpc.insert(id, "session/set_config_option".into());
                                    let _ = send_json(&mut stdin, &json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "method": "session/set_config_option",
                                        "params": { "sessionId": session_id, "configId": cid, "value": m }
                                    }));
                                }
                            } else if has_native_modes {
                                let id = rpc_seq;
                                rpc_seq += 1;
                                pending_rpc.insert(id, "session/set_mode".into());
                                let _ = send_json(&mut stdin, &json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "method": "session/set_mode",
                                    "params": { "sessionId": session_id, "modeId": m }
                                }));
                            }
                        }
                        sink(AgentChatEvent::OptionsUpdated {
                            models: None,
                            current_model: None,
                            options: None,
                            permission_modes: None,
                            current_permission_mode: Some(current_perm.clone()),
                        });
                    } else if key == "model" {
                        current_model = value.clone();
                        let id = rpc_seq;
                        rpc_seq += 1;
                        if let Some(ref cid) = model_config_id {
                            pending_rpc.insert(id, "session/set_config_option".into());
                            let _ = send_json(&mut stdin, &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "method": "session/set_config_option",
                                "params": { "sessionId": session_id, "configId": cid, "value": value }
                            }));
                        } else {
                            pending_rpc.insert(id, "session/set_model".into());
                            let _ = send_json(&mut stdin, &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "method": "session/set_model",
                                "params": { "sessionId": session_id, "modelId": value }
                            }));
                        }
                        sink(AgentChatEvent::OptionsUpdated {
                            models: None,
                            current_model: Some(current_model.clone()),
                            options: None,
                            permission_modes: None,
                            current_permission_mode: None,
                        });
                    } else {
                        // Direct ACP configOption (thought_level / effort / mode / etc.)
                        let config_id = if options.iter().any(|o| o.id == key) {
                            key.clone()
                        } else if key == "effort" || key == "thought_level" {
                            options
                                .iter()
                                .find(|o| o.category == "thought_level")
                                .map(|o| o.id.clone())
                                .unwrap_or(key.clone())
                        } else {
                            key.clone()
                        };
                        let id = rpc_seq;
                        rpc_seq += 1;
                        pending_rpc.insert(id, "session/set_config_option".into());
                        let _ = send_json(&mut stdin, &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "method": "session/set_config_option",
                            "params": { "sessionId": session_id, "configId": config_id, "value": value }
                        }));
                        for o in &mut options {
                            if o.id == config_id {
                                o.current_value = value.clone();
                            }
                        }
                        sink(AgentChatEvent::OptionsUpdated {
                            models: None,
                            current_model: None,
                            options: Some(options.clone()),
                            permission_modes: None,
                            current_permission_mode: None,
                        });
                    }
                }
                LoopMsg::Cmd(DriverCommand::RespondPermission { request_id, option_id, .. }) => {
                    if let Some(pending) = pending_perms.remove(&request_id) {
                        let chosen = pending
                            .options
                            .iter()
                            .find(|o| o.id == option_id || o.kind == option_id)
                            .map(|o| o.id.clone());
                        let outcome = match chosen {
                            Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
                            None => json!({ "outcome": { "outcome": "cancelled" } }),
                        };
                        let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": pending.rpc_id, "result": outcome }));
                        sink(AgentChatEvent::PermissionResolved { request_id, decision: option_id });
                        if active_turn_id.is_some() {
                            sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });
                        }
                    }
                }
                LoopMsg::Cmd(DriverCommand::SendTurn { turn_id, prompt, attachments, .. }) => {
                    if session_id.is_empty() {
                        sink(AgentChatEvent::TurnCompleted {
                            turn_id,
                            status: "failed".into(),
                            error: Some("La sesión ACP todavía no está lista.".into()),
                            duration_ms: None,
                        });
                        continue;
                    }
                    active_turn_id = Some(turn_id.clone());
                    turn_started_at = Some(Instant::now());
                    text_seq += 1;
                    thought_seq += 1;
                    sink(AgentChatEvent::TurnStarted { turn_id: turn_id.clone() });
                    sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });

                    let (images, other_files) = split_image_attachments(&attachments);
                    let full_prompt = format_prompt_with_attachments(&prompt, &other_files);
                    let mut prompt_blocks: Vec<Value> = images
                        .into_iter()
                        .map(|img| json!({ "type": "image", "data": img.base64, "mimeType": img.mime }))
                        .collect();
                    let text = if full_prompt.trim().is_empty() && !prompt_blocks.is_empty() {
                        "Analiza la imagen adjunta.".to_string()
                    } else {
                        full_prompt
                    };
                    prompt_blocks.push(json!({ "type": "text", "text": text }));
                    let id = rpc_seq;
                    rpc_seq += 1;
                    pending_rpc.insert(id, format!("session/prompt:{turn_id}"));
                    let _ = send_json(
                        &mut stdin,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "method": "session/prompt",
                            "params": {
                                "sessionId": session_id,
                                "prompt": prompt_blocks
                            }
                        }),
                    );
                }
                LoopMsg::Stdout(v) => {
                    // 1) Response to one of our RPC requests
                    if v.get("method").is_none() {
                        if let Some(id) = v.get("id").and_then(Value::as_u64) {
                            if let Some(tag) = pending_rpc.remove(&id) {
                                if let Some(err) = v.get("error") {
                                    let emsg = err
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .unwrap_or("Error del agente ACP")
                                        .to_string();
                                    if tag == "session/load" {
                                        replaying = false;
                                        replay.clear();
                                        // Could not resume: start a fresh session
                                        let nid = rpc_seq;
                                        rpc_seq += 1;
                                        pending_rpc.insert(nid, "session/new".into());
                                        let _ = send_json(&mut stdin, &json!({
                                            "jsonrpc": "2.0",
                                            "id": nid,
                                            "method": "session/new",
                                            "params": { "cwd": params.cwd, "mcpServers": shared_mcp }
                                        }));
                                    } else if let Some(tid) = tag.strip_prefix("session/prompt:") {
                                        active_turn_id = None;
                                        sink(AgentChatEvent::TurnCompleted {
                                            turn_id: tid.to_string(),
                                            status: "failed".into(),
                                            error: Some(emsg),
                                            duration_ms: turn_started_at.take().map(|t| t.elapsed().as_millis() as u64),
                                        });
                                        sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                                    } else if tag == "initialize" || tag == "session/new" {
                                        sink(AgentChatEvent::SessionStatus { status: "error".into(), message: Some(emsg) });
                                    }
                                    continue;
                                }
                                let res = v.get("result").cloned().unwrap_or(Value::Null);
                                match tag.as_str() {
                                    "initialize" => {
                                        let http = res.pointer("/agentCapabilities/mcpCapabilities/http").and_then(Value::as_bool).unwrap_or(false);
                                        if http {
                                            shared_mcp = params.mcp_servers.iter().map(|server| json!({
                                                "type": "http", "name": server.name, "url": server.url, "headers": []
                                            })).collect();
                                        }
                                        sink(AgentChatEvent::McpStatus { servers: vec![], http_supported: Some(http) });
                                        let can_load = res.pointer("/agentCapabilities/loadSession").and_then(Value::as_bool).unwrap_or(false);
                                        if let (true, Some(ref resume_sid)) = (can_load, params.resume_session_id.as_ref().filter(|s| !s.trim().is_empty())) {
                                            let nid = rpc_seq;
                                            rpc_seq += 1;
                                            pending_rpc.insert(nid, "session/load".into());
                                            replaying = true;
                                            replay.clear();
                                            let _ = send_json(&mut stdin, &json!({
                                                "jsonrpc": "2.0",
                                                "id": nid,
                                                "method": "session/load",
                                                "params": { "sessionId": resume_sid, "cwd": params.cwd, "mcpServers": shared_mcp }
                                            }));
                                        } else {
                                            let nid = rpc_seq;
                                            rpc_seq += 1;
                                            pending_rpc.insert(nid, "session/new".into());
                                            let _ = send_json(&mut stdin, &json!({
                                                "jsonrpc": "2.0",
                                                "id": nid,
                                                "method": "session/new",
                                                "params": { "cwd": params.cwd, "mcpServers": shared_mcp }
                                            }));
                                        }
                                    }
                                    "session/new" | "session/load" => {
                                        if replaying {
                                            replaying = false;
                                            let mut turns = std::mem::take(&mut replay);
                                            for t in &mut turns {
                                                t.prompt = t.prompt.trim().to_string();
                                                t.reply = t.reply.trim().to_string();
                                            }
                                            turns.retain(|t| !t.prompt.is_empty());
                                            sink(AgentChatEvent::HistoryLoaded { turns });
                                        }
                                        session_id = res
                                            .get("sessionId")
                                            .and_then(Value::as_str)
                                            .or(params.resume_session_id.as_deref())
                                            .unwrap_or("")
                                            .to_string();
                                        apply_session_state(
                                            &res,
                                            &mut models,
                                            &mut current_model,
                                            &mut options,
                                            &mut model_config_id,
                                            &mut mode_config_id,
                                            &mut has_native_modes,
                                        );
                                        // Apply initial requested model / effort if different
                                        if let Some(ref req_m) = params.model {
                                            if !req_m.is_empty() && req_m != "default" && req_m != &current_model {
                                                let _ = loop_tx.send(LoopMsg::Cmd(DriverCommand::SetOption { key: "model".into(), value: req_m.clone() }));
                                            }
                                        }
                                        if let Some(ref req_e) = params.effort {
                                            if !req_e.is_empty() && req_e != "default" {
                                                let _ = loop_tx.send(LoopMsg::Cmd(DriverCommand::SetOption { key: "thought_level".into(), value: req_e.clone() }));
                                            }
                                        }
                                        ready = true;
                                        sink(AgentChatEvent::SessionReady {
                                            session_id: session_id.clone(),
                                            agent_id: agent_id.clone(),
                                            transport: "acp".into(),
                                            models: models.clone(),
                                            current_model: current_model.clone(),
                                            options: options.clone(),
                                            permission_modes: acp_permission_modes(&agent_id),
                                            current_permission_mode: current_perm.clone(),
                                            slash_commands: slash_commands.clone(),
                                            account_label: None,
                                        });
                                        sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                                        for queued in queued_before_ready.drain(..) {
                                            let _ = loop_tx.send(LoopMsg::Cmd(queued));
                                        }
                                    }
                                    "session/set_config_option" => {
                                        // ACP returns the refreshed configOptions array (model change can change thought_level choices!)
                                        if res.get("configOptions").is_some() {
                                            apply_session_state(
                                                &res,
                                                &mut models,
                                                &mut current_model,
                                                &mut options,
                                                &mut model_config_id,
                                                &mut mode_config_id,
                                                &mut has_native_modes,
                                            );
                                            sink(AgentChatEvent::OptionsUpdated {
                                                models: Some(models.clone()),
                                                current_model: Some(current_model.clone()),
                                                options: Some(options.clone()),
                                                permission_modes: None,
                                                current_permission_mode: None,
                                            });
                                        }
                                    }
                                    other if other.starts_with("session/prompt:") => {
                                        let tid = other.strip_prefix("session/prompt:").unwrap_or("turn-0").to_string();
                                        let stop_reason = res.get("stopReason").and_then(Value::as_str).unwrap_or("end_turn");
                                        let status = if stop_reason == "cancelled" { "cancelled" } else { "completed" };
                                        active_turn_id = None;
                                        sink(AgentChatEvent::TurnCompleted {
                                            turn_id: tid,
                                            status: status.into(),
                                            error: None,
                                            duration_ms: turn_started_at.take().map(|t| t.elapsed().as_millis() as u64),
                                        });
                                        sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                                    }
                                    _ => {}
                                }
                            }
                        }
                        continue;
                    }

                    // 2) Server requests & notifications
                    let method = v.get("method").and_then(Value::as_str).unwrap_or("");
                    let p = v.get("params").cloned().unwrap_or(Value::Null);
                    if let Some(rpc_id) = v.get("id").cloned() {
                        if method == "session/request_permission" {
                            let call = &p["toolCall"];
                            let raw_kind = call.get("kind").and_then(Value::as_str).unwrap_or("other");
                            let kind = classify_tool_kind(raw_kind, Some(raw_kind));
                            let raw_input = call.get("rawInput").cloned().unwrap_or_else(|| call.clone());
                            let title = call
                                .get("title")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| humanize_tool_title(raw_kind, &raw_input));
                            let opts: Vec<AgentPermissionOption> = p
                                .get("options")
                                .and_then(Value::as_array)
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|o| {
                                            let oid = o.get("optionId").and_then(Value::as_str)?.to_string();
                                            let label = o.get("name").and_then(Value::as_str).unwrap_or(&oid).to_string();
                                            let okind = o.get("kind").and_then(Value::as_str).unwrap_or("allow_once").to_string();
                                            Some(AgentPermissionOption { id: oid, label, kind: okind })
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();

                            // Auto-approve safe operations according to selected permission mode
                            let auto_allow = match current_perm.as_str() {
                                "full" => true,
                                "accept-edits" => matches!(kind.as_str(), "read" | "search" | "edit"),
                                "auto" => matches!(kind.as_str(), "read" | "search" | "edit"),
                                _ => matches!(kind.as_str(), "read" | "search"),
                            };
                            if auto_allow {
                                if let Some(allow_opt) = opts.iter().find(|o| o.kind == "allow_once" || o.kind == "allow_always") {
                                    let _ = send_json(&mut stdin, &json!({
                                        "jsonrpc": "2.0",
                                        "id": rpc_id,
                                        "result": { "outcome": { "outcome": "selected", "optionId": allow_opt.id } }
                                    }));
                                    continue;
                                }
                            }

                            let req_id = format!("acp-perm-{}", rpc_id);
                            let command = raw_input
                                .get("command")
                                .or_else(|| raw_input.get("CommandLine"))
                                .or_else(|| raw_input.get("command_line"))
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            pending_perms.insert(req_id.clone(), PendingAcpPerm { rpc_id, options: opts.clone() });
                            sink(AgentChatEvent::PermissionRequest {
                                request_id: req_id,
                                kind: "permission".into(),
                                title,
                                description: None,
                                tool_name: Some(raw_kind.to_string()),
                                command,
                                cwd: Some(params.cwd.clone()),
                                input: Some(raw_input),
                                options: opts,
                                questions: vec![],
                            });
                            sink(AgentChatEvent::SessionStatus { status: "waiting".into(), message: None });
                        } else {
                            let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": rpc_id, "error": { "code": -32601, "message": "Method not found" } }));
                        }
                        continue;
                    }

                    if method == "session/update" {
                        let u = &p["update"];
                        let utype = u.get("sessionUpdate").and_then(Value::as_str).unwrap_or("");
                        let mut replaying_passthrough = false;
                        if replaying {
                            let chunk = u.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                            match utype {
                                "user_message_chunk" => {
                                    // A user message after the agent spoke starts a new turn; chunks of the same message join.
                                    let starts_turn = replay.last().map_or(true, |t| !t.reply.is_empty() || t.tools > 0);
                                    if starts_turn {
                                        replay.push(super::history::HistoryTurn { prompt: String::new(), reply: String::new(), tools: 0, created_at: 0 });
                                    }
                                    if let Some(t) = replay.last_mut() {
                                        t.prompt.push_str(chunk);
                                    }
                                }
                                "agent_message_chunk" => {
                                    if let Some(t) = replay.last_mut() {
                                        t.reply.push_str(chunk);
                                    }
                                }
                                "tool_call" => {
                                    if let Some(t) = replay.last_mut() {
                                        t.tools += 1;
                                        // Text after a tool call is a new paragraph.
                                        if !t.reply.is_empty() && !t.reply.ends_with("\n\n") {
                                            t.reply.push_str("\n\n");
                                        }
                                    }
                                }
                                // Thoughts and tool progress of old turns are not shown again.
                                "agent_thought_chunk" | "tool_call_update" | "plan" => {}
                                // Anything else (usage, commands, mode) still applies to the live session.
                                _ => replaying_passthrough = true,
                            }
                            if !replaying_passthrough {
                                continue;
                            }
                        }
                        let turn_id = active_turn_id.clone().unwrap_or_else(|| "turn-0".into());
                        match utype {
                            "agent_message_chunk" => {
                                if let Some(text) = u.pointer("/content/text").and_then(Value::as_str) {
                                    sink(AgentChatEvent::TextDelta {
                                        turn_id,
                                        item_id: format!("acp-text-{text_seq}"),
                                        text: text.to_string(),
                                    });
                                }
                            }
                            "agent_thought_chunk" => {
                                if let Some(text) = u.pointer("/content/text").and_then(Value::as_str) {
                                    sink(AgentChatEvent::ThinkingDelta {
                                        turn_id,
                                        item_id: format!("acp-thought-{thought_seq}"),
                                        text: text.to_string(),
                                    });
                                }
                            }
                            "tool_call" => {
                                // Start new text & thought segments after a tool call so steps interleave cleanly
                                text_seq += 1;
                                thought_seq += 1;
                                let call_id = u.get("toolCallId").and_then(Value::as_str).unwrap_or("tc").to_string();
                                let raw_kind = u.get("kind").and_then(Value::as_str);
                                let raw_input = normalize_acp_input(u.get("rawInput").cloned().unwrap_or(Value::Null));
                                let name = u.get("title").and_then(Value::as_str).or(raw_kind).unwrap_or("herramienta").to_string();
                                let title = if name == raw_kind.unwrap_or("") || name == "herramienta" {
                                    humanize_tool_title(&name, &raw_input)
                                } else {
                                    name.clone()
                                };
                                sink(AgentChatEvent::ToolStarted {
                                    turn_id,
                                    item_id: call_id.clone(),
                                    call_id,
                                    kind: classify_tool_kind(&name, raw_kind),
                                    title,
                                    name,
                                    input: (!raw_input.is_null()).then_some(raw_input),
                                });
                            }
                            "tool_call_update" => {
                                let call_id = u.get("toolCallId").and_then(Value::as_str).unwrap_or("tc").to_string();
                                let status = u.get("status").and_then(Value::as_str).unwrap_or("");
                                let title = u.get("title").and_then(Value::as_str).map(str::to_string);
                                let (output_text, diff_text, file_changes) = extract_acp_tool_content(u);
                                if status == "completed" || status == "failed" {
                                    sink(AgentChatEvent::ToolCompleted {
                                        turn_id,
                                        item_id: call_id.clone(),
                                        call_id,
                                        status: status.to_string(),
                                        output: output_text,
                                        diff: diff_text,
                                        file_changes,
                                    });
                                } else if output_text.is_some() || title.is_some() {
                                    sink(AgentChatEvent::ToolDelta {
                                        turn_id,
                                        item_id: call_id.clone(),
                                        call_id,
                                        output_delta: output_text,
                                        title,
                                    });
                                }
                            }
                            "plan" => {
                                if let Some(arr) = u.get("entries").and_then(Value::as_array) {
                                    let entries: Vec<AgentPlanEntry> = arr
                                        .iter()
                                        .filter_map(|e| {
                                            let title = e.get("content").or_else(|| e.get("title")).and_then(Value::as_str)?.to_string();
                                            let status = e.get("status").and_then(Value::as_str).unwrap_or("pending").to_string();
                                            Some(AgentPlanEntry { title, status })
                                        })
                                        .collect();
                                    if !entries.is_empty() {
                                        sink(AgentChatEvent::PlanUpdated { turn_id, entries });
                                    }
                                }
                            }
                            "config_option_update" => {
                                apply_session_state(
                                    u,
                                    &mut models,
                                    &mut current_model,
                                    &mut options,
                                    &mut model_config_id,
                                    &mut mode_config_id,
                                    &mut has_native_modes,
                                );
                                sink(AgentChatEvent::OptionsUpdated {
                                    models: Some(models.clone()),
                                    current_model: Some(current_model.clone()),
                                    options: Some(options.clone()),
                                    permission_modes: None,
                                    current_permission_mode: None,
                                });
                            }
                            "usage_update" => {
                                let used = u.get("used").or_else(|| u.get("usedTokens")).and_then(Value::as_u64).unwrap_or(0);
                                let size = u.get("size").or_else(|| u.get("contextWindow")).and_then(Value::as_u64).unwrap_or(200_000);
                                if used > 0 {
                                    sink(AgentChatEvent::TokenUsage { used_tokens: used, context_window: size, input_tokens: used, output_tokens: 0, compact_at: None });
                                }
                            }
                            "available_commands_update" => {
                                if let Some(arr) = u.get("availableCommands").and_then(Value::as_array) {
                                    let mut seen: std::collections::HashSet<String> = slash_commands.iter().map(|c| c.name.clone()).collect();
                                    for c in arr {
                                        if let Some(name) = c.get("name").and_then(Value::as_str) {
                                            if seen.insert(name.to_string()) {
                                                slash_commands.push(AgentSlashCommand {
                                                    name: name.to_string(),
                                                    description: c.get("description").and_then(Value::as_str).unwrap_or("").to_string(),
                                                    argument_hint: c.pointer("/input/hint").and_then(Value::as_str).unwrap_or("").to_string(),
                                                    group: "Agente".into(),
                                                    trigger: "/".into(),
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                LoopMsg::StdoutClosed => {
                    let tail = stderr_buf.lock().trim().to_string();
                    let err_msg = if tail.is_empty() {
                        format!("El agente {agent_id} cerró la sesión.")
                    } else {
                        tail.lines().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n")
                    };
                    if let Some(tid) = active_turn_id.take() {
                        sink(AgentChatEvent::TurnCompleted {
                            turn_id: tid,
                            status: "failed".into(),
                            error: Some(err_msg.clone()),
                            duration_ms: None,
                        });
                    }
                    sink(AgentChatEvent::SessionStatus {
                        status: if ready { "closed".into() } else { "error".into() },
                        message: Some(err_msg),
                    });
                    break;
                }
            }
        }

        let p = pid_thread.swap(0, Ordering::SeqCst);
        if p != 0 {
            kill_tree(p);
        }
        let _ = child.wait();
    });

    Ok((cmd_tx, pid))
}

fn parse_acp_session_options(
    res: &Value,
) -> (Vec<AgentModelOption>, String, Vec<AgentConfigOption>, Option<String>, Option<String>, bool) {
    let mut models = Vec::new();
    let mut current_model = String::new();
    let mut options = Vec::new();
    let mut model_config_id = None;
    let mut mode_config_id = None;

    if let Some(arr) = res.get("configOptions").and_then(Value::as_array) {
        for opt in arr {
            let Some(id) = opt.get("id").and_then(Value::as_str) else { continue };
            let name = opt.get("name").and_then(Value::as_str).unwrap_or(id);
            let category = opt.get("category").and_then(Value::as_str).unwrap_or("other");
            let current_val = opt.get("currentValue").and_then(Value::as_str).unwrap_or("").to_string();
            let choices = flatten_acp_choices(opt.get("options"));

            if category == "model" || id == "model" {
                model_config_id = Some(id.to_string());
                current_model = current_val.clone();
                for ch in choices {
                    models.push(AgentModelOption {
                        is_default: ch.value == current_val,
                        id: ch.value,
                        label: ch.label,
                        description: ch.description,
                        resolved_model: None,
                        overflow: false,
                        effort_levels: vec![],
                        default_effort: None,
                        supports_fast_mode: false,
                        service_tiers: vec![],
                    });
                }
            } else {
                if category == "mode" || id == "mode" {
                    mode_config_id = Some(id.to_string());
                }
                let ui_cat = match category {
                    "thought_level" => "thought_level",
                    "mode" => "mode",
                    _ if id.contains("effort") || id.contains("thought") || id.contains("think") => "thought_level",
                    _ => "other",
                };
                options.push(AgentConfigOption {
                    id: id.to_string(),
                    label: localize_acp_opt_label(name, ui_cat),
                    category: ui_cat.into(),
                    kind: "select".into(),
                    choices,
                    current_value: current_val,
                });
            }
        }
    }

    // Fallback: older ACP servers expose `models: { availableModels, currentModelId }` without configOptions
    if models.is_empty() {
        if let Some(m_obj) = res.get("models") {
            if let Some(cm) = m_obj.get("currentModelId").and_then(Value::as_str) {
                current_model = cm.to_string();
            }
            if let Some(arr) = m_obj.get("availableModels").and_then(Value::as_array) {
                for m in arr {
                    let Some(mid) = m.get("modelId").and_then(Value::as_str) else { continue };
                    let mname = m.get("name").and_then(Value::as_str).unwrap_or(mid).to_string();
                    let desc = m.get("description").and_then(Value::as_str).map(str::to_string);
                    models.push(AgentModelOption {
                        id: mid.to_string(),
                        label: mname,
                        description: desc,
                        resolved_model: None,
                        is_default: mid == current_model,
                        overflow: false,
                        effort_levels: vec![],
                        default_effort: None,
                        supports_fast_mode: false,
                        service_tiers: vec![],
                    });
                }
            }
        }
    }

    let has_modes = res.pointer("/modes/availableModes").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
    if has_modes && mode_config_id.is_none() {
        let cur_mode = res.pointer("/modes/currentModeId").and_then(Value::as_str).unwrap_or("").to_string();
        let choices: Vec<AgentOptionChoice> = res
            .pointer("/modes/availableModes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let id = m.get("id").and_then(Value::as_str)?.to_string();
                let name = m.get("name").and_then(Value::as_str).unwrap_or(&id).to_string();
                let desc = m.get("description").and_then(Value::as_str).map(str::to_string);
                Some(AgentOptionChoice { value: id, label: name, description: desc })
            })
            .collect();
        if !choices.is_empty() {
            options.push(AgentConfigOption {
                id: "mode".into(),
                label: "Modo".into(),
                category: "mode".into(),
                kind: "select".into(),
                choices,
                current_value: cur_mode,
            });
        }
    }

    (models, current_model, options, model_config_id, mode_config_id, has_modes)
}

fn flatten_acp_choices(opt_val: Option<&Value>) -> Vec<AgentOptionChoice> {
    let Some(arr) = opt_val.and_then(Value::as_array) else {
        return vec![];
    };
    let mut out = Vec::new();
    for item in arr {
        if let Some(sub) = item.get("options").and_then(Value::as_array) {
            let group = item.get("name").and_then(Value::as_str).unwrap_or("");
            for s in sub {
                if let Some(val) = s.get("value").and_then(Value::as_str) {
                    let name = s.get("name").and_then(Value::as_str).unwrap_or(val);
                    let label = if group.is_empty() { name.to_string() } else { format!("{group} / {name}") };
                    let desc = s.get("description").and_then(Value::as_str).map(str::to_string);
                    out.push(AgentOptionChoice { value: val.to_string(), label, description: desc });
                }
            }
        } else if let Some(val) = item.get("value").and_then(Value::as_str) {
            let label = item.get("name").and_then(Value::as_str).unwrap_or(val).to_string();
            let desc = item.get("description").and_then(Value::as_str).map(str::to_string);
            out.push(AgentOptionChoice { value: val.to_string(), label, description: desc });
        }
    }
    out
}

fn localize_acp_opt_label(name: &str, category: &str) -> String {
    match category {
        "thought_level" => "Pensamiento".into(),
        "mode" => "Modo".into(),
        _ => name.to_string(),
    }
}

/// Normalizes Antigravity (`agy`) capitalized tool input keys like `CommandLine`, `Cwd`, `Path`.
fn normalize_acp_input(raw: Value) -> Value {
    let Some(obj) = raw.as_object() else { return raw };
    if let Some(cmd) = obj.get("CommandLine").or_else(|| obj.get("command_line")).or_else(|| obj.get("commandLine")).and_then(Value::as_str) {
        let cwd = obj.get("Cwd").or_else(|| obj.get("WorkingDirectory")).or_else(|| obj.get("cwd")).and_then(Value::as_str);
        return match cwd {
            Some(c) => json!({ "command": cmd, "cwd": c }),
            None => json!({ "command": cmd }),
        };
    }
    raw
}

fn extract_acp_tool_content(u: &Value) -> (Option<String>, Option<String>, Vec<AgentFileChange>) {
    let mut texts = Vec::new();
    let mut diffs = Vec::new();
    let mut changes = Vec::new();

    if let Some(arr) = u.get("content").and_then(Value::as_array) {
        for item in arr {
            let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
            if itype == "diff" {
                if let Some(path) = item.get("path").and_then(Value::as_str) {
                    let old_t = item.get("oldText").and_then(Value::as_str).unwrap_or("");
                    let new_t = item.get("newText").and_then(Value::as_str).unwrap_or("");
                    let diff = simple_unified_diff(path, old_t, new_t);
                    let (added, removed) = count_diff_stats(&diff);
                    diffs.push(diff.clone());
                    changes.push(AgentFileChange {
                        path: path.to_string(),
                        added,
                        removed,
                        status: if old_t.is_empty() { "added".into() } else { "modified".into() },
                        diff: Some(diff),
                    });
                }
            } else if let Some(t) = item.pointer("/content/text").and_then(Value::as_str).or_else(|| item.get("text").and_then(Value::as_str)) {
                if !t.is_empty() {
                    texts.push(t.to_string());
                }
            }
        }
    }

    if texts.is_empty() {
        if let Some(ro) = u.get("rawOutput") {
            if let Some(out) = ro.get("combinedOutput").or_else(|| ro.get("combined_output")).or_else(|| ro.get("stdout")).and_then(Value::as_str) {
                if !out.is_empty() {
                    texts.push(out.to_string());
                }
            } else if let Some(s) = ro.as_str() {
                if !s.is_empty() {
                    texts.push(s.to_string());
                }
            }
        }
    }

    let out_text = (!texts.is_empty()).then(|| texts.join("\n").chars().take(16_000).collect());
    let out_diff = (!diffs.is_empty()).then(|| diffs.join("\n"));
    (out_text, out_diff, changes)
}

fn simple_unified_diff(path: &str, old_text: &str, new_text: &str) -> String {
    let old_lines: Vec<&str> = if old_text.is_empty() { vec![] } else { old_text.lines().collect() };
    let new_lines: Vec<&str> = if new_text.is_empty() { vec![] } else { new_text.lines().collect() };
    let mut out = vec![
        format!("--- a/{path}"),
        format!("+++ b/{path}"),
        format!("@@ -1,{} +1,{} @@", old_lines.len(), new_lines.len()),
    ];
    for l in old_lines.iter().take(200) {
        out.push(format!("-{l}"));
    }
    for l in new_lines.iter().take(200) {
        out.push(format!("+{l}"));
    }
    out.join("\n")
}
