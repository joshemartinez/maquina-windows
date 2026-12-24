//! Persistent bidirectional Claude Code driver over `--input-format stream-json --output-format stream-json`.
//! Probes exact account models, effort levels,
//! fast mode support and slash commands via `control_request: initialize`, supports live mid-session
//! model / effort / fast-mode / permission switching, streams partial deltas, and handles interactive
//! `can_use_tool` permission & `AskUserQuestion` prompts.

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

struct PendingClaudePerm {
    tool_name: String,
    input: Value,
    suggestions: Value,
}

struct ActiveBlock {
    kind: String,
    item_id: String,
    call_id: String,
    name: String,
    json_buf: String,
}

pub fn claude_permission_modes() -> Vec<AgentPermissionModeOption> {
    vec![
        AgentPermissionModeOption {
            id: "ask".into(),
            label: "Preguntar".into(),
            description: "Pide confirmación antes de editar archivos o ejecutar comandos".into(),
        },
        AgentPermissionModeOption {
            id: "accept-edits".into(),
            label: "Aceptar ediciones".into(),
            description: "Aprueba ediciones de archivos y pregunta antes de ejecutar comandos".into(),
        },
        AgentPermissionModeOption {
            id: "auto".into(),
            label: "Auto".into(),
            description: "Aprueba acciones seguras automáticamente según el clasificador de Claude".into(),
        },
        AgentPermissionModeOption {
            id: "plan".into(),
            label: "Plan".into(),
            description: "Modo solo lectura para explorar y diseñar el plan antes de actuar".into(),
        },
        AgentPermissionModeOption {
            id: "full".into(),
            label: "Acceso total".into(),
            description: "Omite confirmaciones y permite todas las herramientas (YOLO)".into(),
        },
    ]
}

fn to_claude_perm_mode(unified: &str) -> &'static str {
    match unified {
        "accept-edits" | "acceptEdits" | "edits" => "acceptEdits",
        "auto" => "auto",
        "plan" => "plan",
        "full" | "bypassPermissions" | "yolo" => "bypassPermissions",
        _ => "manual",
    }
}

fn from_claude_perm_mode(mode: &str) -> String {
    match mode {
        "acceptEdits" => "accept-edits".into(),
        "auto" => "auto".into(),
        "plan" => "plan".into(),
        "bypassPermissions" => "full".into(),
        _ => "ask".into(),
    }
}

fn build_claude_options(models: &[AgentModelOption], current_model: &str, current_effort: &str, fast_mode: bool) -> Vec<AgentConfigOption> {
    let model = models
        .iter()
        .find(|m| m.id == current_model || m.resolved_model.as_deref() == Some(current_model))
        .or_else(|| models.iter().find(|m| m.is_default))
        .or_else(|| models.first());

    let mut opts = Vec::new();
    let effort_levels: Vec<String> = model
        .map(|m| m.effort_levels.clone())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| vec!["low".into(), "medium".into(), "high".into(), "xhigh".into(), "max".into()]);

    if !effort_levels.is_empty() {
        let mut choices = vec![AgentOptionChoice {
            value: "default".into(),
            label: "Predeterminado".into(),
            description: Some("Nivel por defecto del modelo".into()),
        }];
        for lvl in &effort_levels {
            choices.push(AgentOptionChoice {
                value: lvl.clone(),
                label: effort_label(lvl),
                description: None,
            });
        }
        let val = if current_effort == "default" || effort_levels.iter().any(|l| l == current_effort) {
            current_effort.to_string()
        } else {
            "high".to_string()
        };
        opts.push(AgentConfigOption {
            id: "effort".into(),
            label: "Esfuerzo".into(),
            category: "thought_level".into(),
            kind: "select".into(),
            choices,
            current_value: val,
        });
    }

    let supports_fast = model.map(|m| m.supports_fast_mode).unwrap_or(true);
    if supports_fast {
        opts.push(AgentConfigOption {
            id: "fastMode".into(),
            label: "Modo rápido".into(),
            category: "toggle".into(),
            kind: "boolean".into(),
            choices: vec![
                AgentOptionChoice { value: "false".into(), label: "Desactivado".into(), description: None },
                AgentOptionChoice { value: "true".into(), label: "Activado".into(), description: None },
            ],
            current_value: if fast_mode { "true".into() } else { "false".into() },
        });
    }
    opts
}

fn seed_claude_models() -> Vec<AgentModelOption> {
    let extended = vec!["low".into(), "medium".into(), "high".into(), "xhigh".into(), "max".into()];
    vec![
        AgentModelOption {
            id: "default".into(),
            label: "Predeterminado".into(),
            description: Some("Modelo recomendado de tu cuenta Claude".into()),
            resolved_model: None,
            is_default: true,
            overflow: false,
            effort_levels: extended.clone(),
            default_effort: Some("high".into()),
            supports_fast_mode: true,
            service_tiers: vec![],
        },
        AgentModelOption {
            id: "opus".into(),
            label: "Opus".into(),
            description: Some("Mejor para tareas complejas".into()),
            resolved_model: None,
            is_default: false,
            overflow: false,
            effort_levels: extended.clone(),
            default_effort: Some("high".into()),
            supports_fast_mode: true,
            service_tiers: vec![],
        },
        AgentModelOption {
            id: "sonnet".into(),
            label: "Sonnet".into(),
            description: Some("Equilibrado y ágil".into()),
            resolved_model: None,
            is_default: false,
            overflow: false,
            effort_levels: extended.clone(),
            default_effort: Some("high".into()),
            supports_fast_mode: true,
            service_tiers: vec![],
        },
        AgentModelOption {
            id: "fable".into(),
            label: "Fable".into(),
            description: Some("Máxima capacidad para tareas largas y difíciles".into()),
            resolved_model: None,
            is_default: false,
            overflow: false,
            effort_levels: extended,
            default_effort: Some("high".into()),
            supports_fast_mode: true,
            service_tiers: vec![],
        },
        AgentModelOption {
            id: "haiku".into(),
            label: "Haiku".into(),
            description: Some("El más rápido para respuestas cortas".into()),
            resolved_model: None,
            is_default: false,
            overflow: false,
            effort_levels: vec![],
            default_effort: None,
            supports_fast_mode: false,
            service_tiers: vec![],
        },
    ]
}

fn parse_claude_init_models(resp: &Value) -> Vec<AgentModelOption> {
    let Some(arr) = resp.get("models").and_then(Value::as_array) else {
        return seed_claude_models();
    };
    let mut out = Vec::new();
    for (idx, m) in arr.iter().enumerate() {
        let Some(id) = m.get("value").and_then(Value::as_str).or_else(|| m.get("id").and_then(Value::as_str)) else {
            continue;
        };
        let label = m
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string();
        let description = m.get("description").and_then(Value::as_str).map(str::to_string);
        let resolved_model = m.get("resolvedModel").and_then(Value::as_str).map(str::to_string);
        let overflow = m.get("overflow").and_then(Value::as_bool).unwrap_or(false);
        let effort_levels: Vec<String> = m
            .get("supportedEffortLevels")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default();
        let supports_fast_mode = m.get("supportsFastMode").and_then(Value::as_bool).unwrap_or(false);
        out.push(AgentModelOption {
            id: id.to_string(),
            label,
            description,
            resolved_model,
            is_default: id == "default" || idx == 0,
            overflow,
            effort_levels,
            default_effort: Some("high".into()),
            supports_fast_mode,
            service_tiers: vec![],
        });
    }
    if out.is_empty() {
        seed_claude_models()
    } else {
        out
    }
}

fn parse_claude_commands(resp: &Value) -> Vec<AgentSlashCommand> {
    let mut out = vec![
        AgentSlashCommand { name: "clear".into(), description: "Empieza una conversación nueva".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
        AgentSlashCommand { name: "compact".into(), description: "Compacta el historial para ahorrar contexto".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
        AgentSlashCommand { name: "plan".into(), description: "Cambia al modo Plan (solo lectura)".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
        AgentSlashCommand { name: "review".into(), description: "Revisa los cambios actuales".into(), argument_hint: "".into(), group: "Claude".into(), trigger: "/".into() },
        AgentSlashCommand { name: "init".into(), description: "Crea o actualiza CLAUDE.md".into(), argument_hint: "".into(), group: "Claude".into(), trigger: "/".into() },
    ];
    let mut seen: std::collections::HashSet<String> = out.iter().map(|c| c.name.clone()).collect();
    if let Some(arr) = resp.get("commands").and_then(Value::as_array) {
        for item in arr {
            if let Some(name) = item.get("name").and_then(Value::as_str) {
                if seen.insert(name.to_string()) {
                    out.push(AgentSlashCommand {
                        name: name.to_string(),
                        description: item.get("description").and_then(Value::as_str).unwrap_or("").to_string(),
                        argument_hint: item.get("argumentHint").and_then(Value::as_str).unwrap_or("").to_string(),
                        group: "Skills y comandos".into(),
                        trigger: "/".into(),
                    });
                }
            }
        }
    }
    out
}

pub fn spawn(
    params: StartSessionParams,
    sink: EventSink,
) -> Result<(mpsc::Sender<DriverCommand>, Arc<AtomicU32>), String> {
    let cwd = PathBuf::from(&params.cwd);
    if !cwd.is_dir() {
        return Err(format!("Carpeta no válida: {}", params.cwd));
    }

    let mut args: Vec<String> = vec![
        "--print".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--include-partial-messages".into(),
        "--verbose".into(),
        "--replay-user-messages".into(),
        "--permission-prompts".into(),
        "host".into(),
        // Without this the CLI never sends `can_use_tool` to Maquina: every edit or command that needs
        // approval is denied on the spot ("…but you haven't granted it yet") and no card is shown.
        "--permission-prompt-tool".into(),
        "stdio".into(),
    ];

    let initial_perm = params.permission_mode.clone().unwrap_or_else(|| "ask".into());
    args.push("--permission-mode".into());
    args.push(to_claude_perm_mode(&initial_perm).into());

    if let Some(ref m) = params.model {
        let m = m.trim();
        if !m.is_empty() && m != "default" {
            args.push("--model".into());
            args.push(m.to_string());
        }
    }
    if let Some(ref e) = params.effort {
        let e = e.trim();
        if !e.is_empty() && e != "default" {
            args.push("--effort".into());
            args.push(e.to_string());
        }
    }
    if params.fast_mode == Some(true) {
        args.push("--settings".into());
        args.push(r#"{"fastMode":true}"#.into());
    }
    if let Some(ref sid) = params.resume_session_id {
        if !sid.trim().is_empty() {
            args.push("--resume".into());
            args.push(sid.trim().to_string());
        }
    }

    if !params.mcp_servers.is_empty() {
        let servers: serde_json::Map<String, Value> = params.mcp_servers.iter().map(|s| {
            (s.name.clone(), json!({ "type": "http", "url": s.url }))
        }).collect();
        args.push("--mcp-config".into());
        args.push(json!({ "mcpServers": servers }).to_string());
    }
    let mut cmd = resolve_direct_command("claude", &args, &cwd)?;
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("No se pudo iniciar Claude Code: {e}"))?;
    let pid_val = child.id();
    let pid = Arc::new(AtomicU32::new(pid_val));
    let mut stdin = child.stdin.take().ok_or("No se pudo abrir stdin de Claude")?;
    let stdout = child.stdout.take().ok_or("No se pudo abrir stdout de Claude")?;
    let stderr = child.stderr.take();

    let (cmd_tx, cmd_rx) = mpsc::channel::<DriverCommand>();
    let (loop_tx, loop_rx) = mpsc::channel::<LoopMsg>();

    // Forward commands into the unified event loop
    let loop_tx_cmd = loop_tx.clone();
    std::thread::spawn(move || {
        while let Ok(c) = cmd_rx.recv() {
            let is_close = matches!(c, DriverCommand::Close);
            if loop_tx_cmd.send(LoopMsg::Cmd(c)).is_err() || is_close {
                break;
            }
        }
    });

    // Read JSON lines from Claude stdout
    let loop_tx_out = loop_tx.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                if loop_tx_out.send(LoopMsg::Stdout(v)).is_err() {
                    break;
                }
            }
        }
        let _ = loop_tx_out.send(LoopMsg::StdoutClosed);
    });

    // Capture stderr tail for clear error reporting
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
    std::thread::spawn(move || {
        let mut req_seq: u64 = 1;
        let send_json = |stdin: &mut std::process::ChildStdin, val: &Value| -> bool {
            let mut s = val.to_string();
            s.push('\n');
            stdin.write_all(s.as_bytes()).and_then(|_| stdin.flush()).is_ok()
        };

        // Kick off initialize handshake immediately
        let init_req_id = format!("init-{}", req_seq);
        req_seq += 1;
        let _ = send_json(
            &mut stdin,
            &json!({
                "type": "control_request",
                "request_id": init_req_id,
                "request": { "subtype": "initialize" }
            }),
        );

        let mut session_id = params.resume_session_id.clone().unwrap_or_default();
        let mut models = seed_claude_models();
        let mut current_model = params.model.clone().unwrap_or_else(|| "default".into());
        let mut current_effort = params.effort.clone().unwrap_or_else(|| "default".into());
        let mut current_perm = initial_perm.clone();
        let mut fast_mode = params.fast_mode.unwrap_or(false);
        // Last window a Claude session reported (the account decides it: 200K or 1M), so new chats start right.
        let mut context_window: u64 = match LAST_CONTEXT_WINDOW.load(Ordering::Relaxed) { 0 => 200_000, w => w };
        // The model's own window as the last result reported it (`modelUsage.contextWindow`), and where the CLI
        // compacts on its own. Claude Code can compact much earlier than the window: an experiment on some
        // accounts makes `get_context_usage` answer 400K (compacting at 367K) on 1M models after the first turn.
        let mut model_window: u64 = 0;
        let mut compact_at: Option<u64> = match LAST_COMPACT_AT.load(Ordering::Relaxed) { 0 => None, c => Some(c) };
        // What the last model call actually read (prompt + cache) and wrote: that is the context in use.
        let mut ctx_input: u64 = 0;
        let mut ctx_output: u64 = 0;

        let mut active_turn_id: Option<String> = None;
        let mut turn_started_at: Option<Instant> = None;
        let mut step_seq: u64 = 0;
        let mut blocks: HashMap<u64, ActiveBlock> = HashMap::new();
        let mut tool_items: HashMap<String, (String, String)> = HashMap::new(); // call_id -> (item_id, name)
        let mut pending_perms: HashMap<String, PendingClaudePerm> = HashMap::new();
        let mut streamed_any_in_turn = false;
        // Background tasks the agent started (task id -> description) and the latest one that finished while
        // the chat was idle: the CLI then runs a turn by itself, which must show up instead of being dropped.
        let mut background_tasks: HashMap<String, String> = HashMap::new();
        let mut pending_notice: Option<(String, String)> = None;
        // after Stop, what is left of the cancelled turn still streams in until its result: not a new turn
        let mut draining_cancelled = false;
        let mut init_emitted = false;

        sink(AgentChatEvent::SessionStatus { status: "starting".into(), message: None });

        while let Ok(msg) = loop_rx.recv() {
            match msg {
                LoopMsg::Cmd(DriverCommand::Close) => {
                    break;
                }
                LoopMsg::Cmd(DriverCommand::StopTurn) => {
                    let rid = format!("ctrl-{}", req_seq);
                    req_seq += 1;
                    let _ = send_json(
                        &mut stdin,
                        &json!({
                            "type": "control_request",
                            "request_id": rid,
                            "request": { "subtype": "interrupt" }
                        }),
                    );
                    if let Some(tid) = active_turn_id.take() {
                        draining_cancelled = true;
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
                    let tid = format!("compact-{}", uuid::Uuid::new_v4());
                    active_turn_id = Some(tid.clone());
                    turn_started_at = Some(Instant::now());
                    streamed_any_in_turn = false;
                    sink(AgentChatEvent::TurnStarted { turn_id: tid });
                    sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });
                    let _ = send_json(
                        &mut stdin,
                        &json!({
                            "type": "user",
                            "message": { "role": "user", "content": "/compact" }
                        }),
                    );
                }
                LoopMsg::Cmd(DriverCommand::SetOption { key, value }) => {
                    let rid = format!("ctrl-{}", req_seq);
                    req_seq += 1;
                    match key.as_str() {
                        "model" => {
                            current_model = value.clone();
                            let _ = send_json(
                                &mut stdin,
                                &json!({
                                    "type": "control_request",
                                    "request_id": rid,
                                    "request": { "subtype": "set_model", "model": value }
                                }),
                            );
                            // another model can have another window (Haiku 200K, Opus 1M)
                            let ctx_rid = format!("ctx-{}", req_seq);
                            req_seq += 1;
                            let _ = send_json(&mut stdin, &context_usage_request(&ctx_rid));
                            let options = build_claude_options(&models, &current_model, &current_effort, fast_mode);
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: Some(current_model.clone()),
                                options: Some(options),
                                permission_modes: None,
                                current_permission_mode: None,
                            });
                        }
                        "effort" | "thought_level" => {
                            current_effort = value.clone();
                            let settings = if value == "default" {
                                json!({ "effortLevel": Value::Null })
                            } else {
                                json!({ "effortLevel": value })
                            };
                            let _ = send_json(
                                &mut stdin,
                                &json!({
                                    "type": "control_request",
                                    "request_id": rid,
                                    "request": { "subtype": "apply_flag_settings", "settings": settings }
                                }),
                            );
                            let options = build_claude_options(&models, &current_model, &current_effort, fast_mode);
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: None,
                                options: Some(options),
                                permission_modes: None,
                                current_permission_mode: None,
                            });
                        }
                        "fastMode" => {
                            fast_mode = value == "true";
                            let _ = send_json(
                                &mut stdin,
                                &json!({
                                    "type": "control_request",
                                    "request_id": rid,
                                    "request": { "subtype": "apply_flag_settings", "settings": { "fastMode": fast_mode } }
                                }),
                            );
                            let options = build_claude_options(&models, &current_model, &current_effort, fast_mode);
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: None,
                                options: Some(options),
                                permission_modes: None,
                                current_permission_mode: None,
                            });
                        }
                        "permission_mode" | "mode" => {
                            current_perm = value.clone();
                            let mode = to_claude_perm_mode(&value);
                            let _ = send_json(
                                &mut stdin,
                                &json!({
                                    "type": "control_request",
                                    "request_id": rid,
                                    "request": { "subtype": "set_permission_mode", "mode": mode }
                                }),
                            );
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: None,
                                options: None,
                                permission_modes: None,
                                current_permission_mode: Some(current_perm.clone()),
                            });
                        }
                        _ => {}
                    }
                }
                LoopMsg::Cmd(DriverCommand::RespondPermission { request_id, option_id, answers }) => {
                    let pending = pending_perms.remove(&request_id);
                    let response_body = if let Some(p) = pending {
                        if p.tool_name == "AskUserQuestion" {
                            let mut updated = p.input.clone();
                            if let (Some(obj), Some(ans)) = (updated.as_object_mut(), answers) {
                                obj.insert("answers".into(), json!(ans));
                            }
                            json!({
                                "behavior": "allow",
                                "updatedInput": updated
                            })
                        } else if option_id == "allow_always" {
                            let mut body = json!({
                                "behavior": "allow",
                                "updatedInput": p.input
                            });
                            if p.suggestions.is_array() && !p.suggestions.as_array().map(|a| a.is_empty()).unwrap_or(true) {
                                body["updatedPermissions"] = p.suggestions;
                            }
                            body
                        } else if option_id == "allow_once" || option_id == "allow" {
                            json!({
                                "behavior": "allow",
                                "updatedInput": p.input
                            })
                        } else {
                            json!({
                                "behavior": "deny",
                                "message": "El usuario rechazó esta acción."
                            })
                        }
                    } else {
                        json!({
                            "behavior": "deny",
                            "message": "Solicitud no encontrada."
                        })
                    };
                    let _ = send_json(
                        &mut stdin,
                        &json!({
                            "type": "control_response",
                            "response": {
                                "subtype": "success",
                                "request_id": request_id,
                                "response": response_body
                            }
                        }),
                    );
                    sink(AgentChatEvent::PermissionResolved {
                        request_id,
                        decision: option_id,
                    });
                    if active_turn_id.is_some() {
                        sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });
                    }
                }
                LoopMsg::Cmd(DriverCommand::SendTurn {
                    turn_id,
                    prompt,
                    attachments,
                    model,
                    effort,
                    permission_mode,
                    fast_mode: fm,
                    ..
                }) => {
                    // Apply any per-turn overrides silently before sending the user message
                    if let Some(m) = model.filter(|m| !m.is_empty() && m != &current_model) {
                        current_model = m.clone();
                        let rid = format!("ctrl-{}", req_seq);
                        req_seq += 1;
                        let _ = send_json(&mut stdin, &json!({ "type": "control_request", "request_id": rid, "request": { "subtype": "set_model", "model": m } }));
                    }
                    if let Some(e) = effort.filter(|e| !e.is_empty() && e != &current_effort) {
                        current_effort = e.clone();
                        let rid = format!("ctrl-{}", req_seq);
                        req_seq += 1;
                        let settings = if e == "default" { json!({ "effortLevel": Value::Null }) } else { json!({ "effortLevel": e }) };
                        let _ = send_json(&mut stdin, &json!({ "type": "control_request", "request_id": rid, "request": { "subtype": "apply_flag_settings", "settings": settings } }));
                    }
                    if let Some(p) = permission_mode.filter(|p| !p.is_empty() && p != &current_perm) {
                        current_perm = p.clone();
                        let rid = format!("ctrl-{}", req_seq);
                        req_seq += 1;
                        let _ = send_json(&mut stdin, &json!({ "type": "control_request", "request_id": rid, "request": { "subtype": "set_permission_mode", "mode": to_claude_perm_mode(&p) } }));
                    }
                    if let Some(f) = fm.filter(|f| *f != fast_mode) {
                        fast_mode = f;
                        let rid = format!("ctrl-{}", req_seq);
                        req_seq += 1;
                        let _ = send_json(&mut stdin, &json!({ "type": "control_request", "request_id": rid, "request": { "subtype": "apply_flag_settings", "settings": { "fastMode": fast_mode } } }));
                    }

                    active_turn_id = Some(turn_id.clone());
                    turn_started_at = Some(Instant::now());
                    step_seq = 0;
                    blocks.clear();
                    streamed_any_in_turn = false;
                    sink(AgentChatEvent::TurnStarted { turn_id: turn_id.clone() });
                    sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });

                    let (images, other_files) = split_image_attachments(&attachments);
                    let full_prompt = format_prompt_with_attachments(&prompt, &other_files);
                    let content_val = if images.is_empty() {
                        json!(full_prompt)
                    } else {
                        let mut blocks: Vec<Value> = images
                            .into_iter()
                            .map(|img| {
                                json!({
                                    "type": "image",
                                    "source": {
                                        "type": "base64",
                                        "media_type": img.mime,
                                        "data": img.base64
                                    }
                                })
                            })
                            .collect();
                        let text = if full_prompt.trim().is_empty() {
                            "Analiza la imagen adjunta.".to_string()
                        } else {
                            full_prompt
                        };
                        blocks.push(json!({ "type": "text", "text": text }));
                        Value::Array(blocks)
                    };
                    if !send_json(
                        &mut stdin,
                        &json!({
                            "type": "user",
                            "message": { "role": "user", "content": content_val }
                        }),
                    ) {
                        sink(AgentChatEvent::TurnCompleted {
                            turn_id,
                            status: "failed".into(),
                            error: Some("Claude Code cerró la conexión inesperadamente.".into()),
                            duration_ms: None,
                        });
                        break;
                    }
                }
                LoopMsg::Stdout(v) => {
                    if let Some(sid) = v.get("session_id").and_then(Value::as_str) {
                        if !sid.is_empty() {
                            session_id = sid.to_string();
                        }
                    }
                    let msg_type = v.get("type").and_then(Value::as_str).unwrap_or("");
                    // The CLI answers on its own after a background task ends (or a timer fires): it streams a
                    // whole turn without a prompt from us. Open a turn for it so the reply reaches the chat.
                    let starts_reply = (msg_type == "stream_event" && v.pointer("/event/type").and_then(Value::as_str) == Some("message_start"))
                        || msg_type == "assistant";
                    if msg_type == "result" && active_turn_id.is_none() {
                        draining_cancelled = false;
                    }
                    if starts_reply && active_turn_id.is_none() && init_emitted && !draining_cancelled && v.get("parent_tool_use_id").map_or(true, Value::is_null) {
                        let tid = format!("auto-{}", uuid::Uuid::new_v4());
                        active_turn_id = Some(tid.clone());
                        turn_started_at = Some(Instant::now());
                        streamed_any_in_turn = false;
                        ctx_input = 0;
                        ctx_output = 0;
                        let (task, task_status) = pending_notice.take().map_or((None, None), |(t, s)| (Some(t), Some(s)));
                        sink(AgentChatEvent::AutoTurnStarted { turn_id: tid, task, task_status });
                        sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });
                    }
                    match msg_type {
                        "control_response" => {
                            let resp = &v["response"];
                            if resp.get("request_id").and_then(Value::as_str) == Some(init_req_id.as_str()) {
                                let body = &resp["response"];
                                models = parse_claude_init_models(body);
                                if let Some(pm) = body.get("current_permission_mode").and_then(Value::as_str) {
                                    current_perm = from_claude_perm_mode(pm);
                                }
                                if let Some(fs) = body.get("fast_mode_state").and_then(Value::as_str) {
                                    fast_mode = fs == "on" || fs == "enabled";
                                }
                                let slash_commands = parse_claude_commands(body);
                                let account_label = body
                                    .pointer("/account/email")
                                    .and_then(Value::as_str)
                                    .or_else(|| body.pointer("/account/subscriptionType").and_then(Value::as_str))
                                    .map(str::to_string);
                                let options = build_claude_options(&models, &current_model, &current_effort, fast_mode);
                                init_emitted = true;
                                sink(AgentChatEvent::SessionReady {
                                    session_id: session_id.clone(),
                                    agent_id: "claude".into(),
                                    transport: "claude-stream-json".into(),
                                    models: models.clone(),
                                    current_model: current_model.clone(),
                                    options,
                                    permission_modes: claude_permission_modes(),
                                    current_permission_mode: current_perm.clone(),
                                    slash_commands,
                                    account_label,
                                });
                                sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                                let rid = format!("ctx-{}", req_seq);
                                req_seq += 1;
                                let _ = send_json(&mut stdin, &context_usage_request(&rid));
                                let _ = send_json(&mut stdin, &json!({ "type": "control_request", "request_id": "maquina-mcp-status", "request": { "subtype": "mcp_status" } }));
                            } else if resp.get("request_id").and_then(Value::as_str) == Some("maquina-mcp-status") {
                                if let Some(status) = super::integrations::claude_status(&resp["response"]) { sink(status); }
                            } else if resp.get("request_id").and_then(Value::as_str).is_some_and(|id| id.starts_with("ctx-")) {
                                let body = &resp["response"];
                                if let Some(max) = body.get("maxTokens").and_then(Value::as_u64).filter(|m| *m > 0) {
                                    // maxTokens is the CLI's compaction window, not the model's: keep the larger one
                                    context_window = max.max(model_window);
                                    LAST_CONTEXT_WINDOW.store(context_window, Ordering::Relaxed);
                                    compact_at = compact_threshold(body, context_window);
                                    LAST_COMPACT_AT.store(compact_at.unwrap_or(0), Ordering::Relaxed);
                                    let total = body.get("totalTokens").and_then(Value::as_u64).unwrap_or(0);
                                    if total > 0 {
                                        ctx_input = total;
                                        ctx_output = 0;
                                    }
                                    sink(AgentChatEvent::TokenUsage {
                                        used_tokens: ctx_input + ctx_output,
                                        context_window,
                                        input_tokens: ctx_input,
                                        output_tokens: ctx_output,
                                        compact_at,
                                    });
                                }
                            }
                        }
                        "control_request" => {
                            let req_id = v.get("request_id").and_then(Value::as_str).unwrap_or("").to_string();
                            let req = &v["request"];
                            let subtype = req.get("subtype").and_then(Value::as_str).unwrap_or("");
                            if subtype == "can_use_tool" && !req_id.is_empty() {
                                let tool_name = req.get("tool_name").and_then(Value::as_str).unwrap_or("herramienta").to_string();
                                let input = req.get("input").cloned().unwrap_or(Value::Null);
                                let suggestions = req.get("permission_suggestions").cloned().unwrap_or(Value::Null);

                                // Auto-approve in full access mode (except explicit user questions)
                                if current_perm == "full" && tool_name != "AskUserQuestion" {
                                    let _ = send_json(
                                        &mut stdin,
                                        &json!({
                                            "type": "control_response",
                                            "response": {
                                                "subtype": "success",
                                                "request_id": req_id,
                                                "response": { "behavior": "allow", "updatedInput": input }
                                            }
                                        }),
                                    );
                                    continue;
                                }

                                pending_perms.insert(
                                    req_id.clone(),
                                    PendingClaudePerm {
                                        tool_name: tool_name.clone(),
                                        input: input.clone(),
                                        suggestions,
                                    },
                                );

                                if tool_name == "AskUserQuestion" {
                                    let questions = parse_claude_questions(&input);
                                    sink(AgentChatEvent::PermissionRequest {
                                        request_id: req_id,
                                        kind: "question".into(),
                                        title: "Claude necesita tu respuesta".into(),
                                        description: None,
                                        tool_name: Some(tool_name),
                                        command: None,
                                        cwd: Some(params.cwd.clone()),
                                        input: Some(input),
                                        options: vec![],
                                        questions,
                                    });
                                } else {
                                    let command = input.get("command").and_then(Value::as_str).map(str::to_string);
                                    let title = humanize_tool_title(&tool_name, &input);
                                    let desc = req.get("decision_reason").and_then(Value::as_str).map(str::to_string);
                                    sink(AgentChatEvent::PermissionRequest {
                                        request_id: req_id,
                                        kind: "permission".into(),
                                        title,
                                        description: desc,
                                        tool_name: Some(tool_name),
                                        command,
                                        cwd: Some(params.cwd.clone()),
                                        input: Some(input),
                                        options: vec![
                                            AgentPermissionOption { id: "allow_once".into(), label: "Permitir".into(), kind: "allow_once".into() },
                                            AgentPermissionOption { id: "allow_always".into(), label: "Permitir siempre".into(), kind: "allow_always".into() },
                                            AgentPermissionOption { id: "reject_once".into(), label: "Rechazar".into(), kind: "reject_once".into() },
                                        ],
                                        questions: vec![],
                                    });
                                }
                                sink(AgentChatEvent::SessionStatus { status: "waiting".into(), message: None });
                            }
                        }
                        "system" => {
                            let subtype = v.get("subtype").and_then(Value::as_str).unwrap_or("");
                            if subtype == "task_started" {
                                if let (Some(id), Some(desc)) = (v.get("task_id").and_then(Value::as_str), v.get("description").and_then(Value::as_str)) {
                                    background_tasks.insert(id.to_string(), desc.to_string());
                                }
                            }
                            if subtype == "task_notification" && active_turn_id.is_none() {
                                let id = v.get("task_id").and_then(Value::as_str).unwrap_or("");
                                let status = v.get("status").and_then(Value::as_str).unwrap_or("completed");
                                let what = background_tasks.remove(id)
                                    .or_else(|| v.get("summary").and_then(Value::as_str).map(str::to_string))
                                    .unwrap_or_default();
                                let status = match status { "completed" => "completed", "failed" => "failed", _ => "stopped" };
                                pending_notice = Some((what, status.to_string()));
                            }
                            if subtype == "init" {
                                if let Some(m) = v.get("model").and_then(Value::as_str) {
                                    if current_model == "default" {
                                        current_model = m.to_string();
                                    }
                                }
                                if !init_emitted {
                                    init_emitted = true;
                                    let options = build_claude_options(&models, &current_model, &current_effort, fast_mode);
                                    sink(AgentChatEvent::SessionReady {
                                        session_id: session_id.clone(),
                                        agent_id: "claude".into(),
                                        transport: "claude-stream-json".into(),
                                        models: models.clone(),
                                        current_model: current_model.clone(),
                                        options,
                                        permission_modes: claude_permission_modes(),
                                        current_permission_mode: current_perm.clone(),
                                        slash_commands: parse_claude_commands(&v),
                                        account_label: None,
                                    });
                                    sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                                }
                            }
                        }
                        "stream_event" => {
                            let Some(ref turn_id) = active_turn_id else { continue };
                            let ev = &v["event"];
                            let etype = ev.get("type").and_then(Value::as_str).unwrap_or("");
                            match etype {
                                "message_start" => {
                                    step_seq += 1;
                                    // Subagent calls have their own context: they must not move the main gauge.
                                    let from_subagent = v.get("parent_tool_use_id").map_or(false, |p| !p.is_null());
                                    if let (false, Some(usage)) = (from_subagent, ev.pointer("/message/usage")) {
                                        let input = usage_input(usage);
                                        if input > 0 {
                                            ctx_input = input;
                                            ctx_output = usage_u64(usage, "output_tokens");
                                            emit_claude_usage(ctx_input, ctx_output, context_window, compact_at, &sink);
                                        }
                                    }
                                }
                                "message_delta" => {
                                    let from_subagent = v.get("parent_tool_use_id").map_or(false, |p| !p.is_null());
                                    if let (false, Some(usage)) = (from_subagent, ev.get("usage")) {
                                        let input = usage_input(usage);
                                        if input > 0 {
                                            ctx_input = input;
                                        }
                                        ctx_output = usage_u64(usage, "output_tokens").max(ctx_output);
                                        emit_claude_usage(ctx_input, ctx_output, context_window, compact_at, &sink);
                                    }
                                }
                                "content_block_start" => {
                                    let idx = ev.get("index").and_then(Value::as_u64).unwrap_or(0);
                                    let cb = &ev["content_block"];
                                    let btype = cb.get("type").and_then(Value::as_str).unwrap_or("");
                                    let item_id = format!("b-{}-{}-{}", turn_id, step_seq, idx);
                                    match btype {
                                        "text" => {
                                            blocks.insert(idx, ActiveBlock { kind: "text".into(), item_id: item_id.clone(), call_id: String::new(), name: String::new(), json_buf: String::new() });
                                            if let Some(t) = cb.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                                streamed_any_in_turn = true;
                                                sink(AgentChatEvent::TextDelta { turn_id: turn_id.clone(), item_id, text: t.to_string() });
                                            }
                                        }
                                        "thinking" => {
                                            blocks.insert(idx, ActiveBlock { kind: "thinking".into(), item_id: item_id.clone(), call_id: String::new(), name: String::new(), json_buf: String::new() });
                                            if let Some(t) = cb.get("thinking").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                                streamed_any_in_turn = true;
                                                sink(AgentChatEvent::ThinkingDelta { turn_id: turn_id.clone(), item_id, text: t.to_string() });
                                            }
                                        }
                                        "tool_use" => {
                                            let call_id = cb.get("id").and_then(Value::as_str).unwrap_or(&item_id).to_string();
                                            let name = cb.get("name").and_then(Value::as_str).unwrap_or("herramienta").to_string();
                                            tool_items.insert(call_id.clone(), (item_id.clone(), name.clone()));
                                            blocks.insert(idx, ActiveBlock { kind: "tool_use".into(), item_id: item_id.clone(), call_id: call_id.clone(), name: name.clone(), json_buf: String::new() });
                                            streamed_any_in_turn = true;
                                            sink(AgentChatEvent::ToolStarted {
                                                turn_id: turn_id.clone(),
                                                item_id,
                                                call_id,
                                                kind: classify_tool_kind(&name, None),
                                                title: name.clone(),
                                                name,
                                                input: None,
                                            });
                                        }
                                        _ => {}
                                    }
                                }
                                "content_block_delta" => {
                                    let idx = ev.get("index").and_then(Value::as_u64).unwrap_or(0);
                                    let delta = &ev["delta"];
                                    let dtype = delta.get("type").and_then(Value::as_str).unwrap_or("");
                                    if let Some(block) = blocks.get_mut(&idx) {
                                        match dtype {
                                            "text_delta" => {
                                                if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                                    streamed_any_in_turn = true;
                                                    sink(AgentChatEvent::TextDelta { turn_id: turn_id.clone(), item_id: block.item_id.clone(), text: t.to_string() });
                                                }
                                            }
                                            "thinking_delta" => {
                                                if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                                                    streamed_any_in_turn = true;
                                                    sink(AgentChatEvent::ThinkingDelta { turn_id: turn_id.clone(), item_id: block.item_id.clone(), text: t.to_string() });
                                                }
                                            }
                                            "input_json_delta" => {
                                                if let Some(part) = delta.get("partial_json").and_then(Value::as_str) {
                                                    block.json_buf.push_str(part);
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                "content_block_stop" => {
                                    let idx = ev.get("index").and_then(Value::as_u64).unwrap_or(0);
                                    if let Some(block) = blocks.remove(&idx) {
                                        if block.kind == "tool_use" && !block.json_buf.is_empty() {
                                            if let Ok(parsed) = serde_json::from_str::<Value>(&block.json_buf) {
                                                let title = humanize_tool_title(&block.name, &parsed);
                                                sink(AgentChatEvent::ToolDelta {
                                                    turn_id: turn_id.clone(),
                                                    item_id: block.item_id.clone(),
                                                    call_id: block.call_id.clone(),
                                                    output_delta: None,
                                                    title: Some(title),
                                                });
                                                if block.name == "TodoWrite" {
                                                    if let Some(entries) = parse_claude_todos(&parsed) {
                                                        sink(AgentChatEvent::PlanUpdated { turn_id: turn_id.clone(), entries });
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                        "assistant" => {
                            // Ensure non-streamed messages (e.g. instant slash-command responses) also render
                            let Some(ref turn_id) = active_turn_id else { continue };
                            if !streamed_any_in_turn {
                                if let Some(arr) = v.pointer("/message/content").and_then(Value::as_array) {
                                    for (i, blk) in arr.iter().enumerate() {
                                        let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
                                        let item_id = format!("a-{}-{}", turn_id, i);
                                        if btype == "text" {
                                            if let Some(t) = blk.get("text").and_then(Value::as_str) {
                                                sink(AgentChatEvent::TextDelta { turn_id: turn_id.clone(), item_id, text: t.to_string() });
                                            }
                                        } else if btype == "tool_use" {
                                            let call_id = blk.get("id").and_then(Value::as_str).unwrap_or(&item_id).to_string();
                                            let name = blk.get("name").and_then(Value::as_str).unwrap_or("herramienta").to_string();
                                            let input = blk.get("input").cloned().unwrap_or(Value::Null);
                                            tool_items.insert(call_id.clone(), (item_id.clone(), name.clone()));
                                            sink(AgentChatEvent::ToolStarted {
                                                turn_id: turn_id.clone(),
                                                item_id,
                                                call_id,
                                                kind: classify_tool_kind(&name, None),
                                                title: humanize_tool_title(&name, &input),
                                                name,
                                                input: Some(input),
                                            });
                                        }
                                    }
                                }
                            }
                            streamed_any_in_turn = false; // reset for next assistant step in multi-step tool loop
                        }
                        "user" => {
                            let Some(ref turn_id) = active_turn_id else { continue };
                            if let Some(arr) = v.pointer("/message/content").and_then(Value::as_array) {
                                for blk in arr {
                                    if blk.get("type").and_then(Value::as_str) == Some("tool_result") {
                                        let call_id = blk.get("tool_use_id").and_then(Value::as_str).unwrap_or("").to_string();
                                        let (item_id, _name) = tool_items
                                            .get(&call_id)
                                            .cloned()
                                            .unwrap_or_else(|| (format!("tr-{}", call_id), "tool".into()));
                                        let is_err = blk.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                                        let output = extract_tool_result_text(&blk["content"]);
                                        let (diff, file_changes) = extract_claude_patch(&v["tool_use_result"]);
                                        sink(AgentChatEvent::ToolCompleted {
                                            turn_id: turn_id.clone(),
                                            item_id,
                                            call_id,
                                            status: if is_err { "failed".into() } else { "completed".into() },
                                            output: (!output.is_empty()).then_some(output),
                                            diff,
                                            file_changes,
                                        });
                                    }
                                }
                            }
                        }
                        "result" => {
                            // modelUsage lists every model the turn touched (Haiku for titles too): the session's
                            // window is the largest one, never the first in the list.
                            if let Some(mu) = v.get("modelUsage").and_then(Value::as_object) {
                                if let Some(win) = mu.values().filter_map(|m| m.get("contextWindow").and_then(Value::as_u64)).max() {
                                    if win > 0 {
                                        model_window = win;
                                        context_window = win;
                                        LAST_CONTEXT_WINDOW.store(win, Ordering::Relaxed);
                                    }
                                }
                            }
                            // `result.usage` adds up every call of the turn, so it is not the context in use. Only
                            // fall back to it when no stream event reported the last call.
                            if ctx_input == 0 {
                                if let Some(usage) = v.get("usage") {
                                    ctx_input = usage_input(usage);
                                    ctx_output = usage_u64(usage, "output_tokens");
                                }
                            }
                            emit_claude_usage(ctx_input, ctx_output, context_window, compact_at, &sink);
                            // the CLI's own count is exact (and follows /compact); it corrects the estimate above
                            let ctx_rid = format!("ctx-{}", req_seq);
                            req_seq += 1;
                            let _ = send_json(&mut stdin, &context_usage_request(&ctx_rid));
                            let is_err = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                            let err_text = if is_err {
                                v.get("result")
                                    .and_then(Value::as_str)
                                    .or_else(|| v.pointer("/errors/0").and_then(Value::as_str))
                                    .map(str::to_string)
                            } else {
                                None
                            };
                            let duration_ms = v
                                .get("duration_ms")
                                .and_then(Value::as_u64)
                                .or_else(|| turn_started_at.take().map(|t| t.elapsed().as_millis() as u64));
                            if let Some(tid) = active_turn_id.take() {
                                sink(AgentChatEvent::TurnCompleted {
                                    turn_id: tid,
                                    status: if is_err { "failed".into() } else { "completed".into() },
                                    error: err_text,
                                    duration_ms,
                                });
                            }
                            sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                        }
                        _ => {}
                    }
                }
                LoopMsg::StdoutClosed => {
                    let tail = stderr_buf.lock().trim().to_string();
                    let err_msg = if tail.is_empty() {
                        "La sesión de Claude Code finalizó.".to_string()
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
                        status: if init_emitted { "closed".into() } else { "error".into() },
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

static LAST_CONTEXT_WINDOW: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static LAST_COMPACT_AT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Where Claude Code compacts on its own, from a `get_context_usage` answer: only while auto-compact is on and
/// below the window.
fn compact_threshold(body: &Value, window: u64) -> Option<u64> {
    if body.get("isAutoCompactEnabled").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    body.get("autoCompactThreshold").and_then(Value::as_u64).filter(|t| *t > 0 && *t < window)
}

/// Asks the CLI how big the context is and how much of it is in use. It answers before any turn (maxTokens is the
/// account's real window, e.g. 1M for Opus), where `result.modelUsage` only arrives once a turn ends.
fn context_usage_request(rid: &str) -> Value {
    json!({ "type": "control_request", "request_id": rid, "request": { "subtype": "get_context_usage" } })
}

fn usage_u64(usage: &Value, key: &str) -> u64 {
    usage.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// Prompt tokens of one call, cached or not.
fn usage_input(usage: &Value) -> u64 {
    usage_u64(usage, "input_tokens") + usage_u64(usage, "cache_read_input_tokens") + usage_u64(usage, "cache_creation_input_tokens")
}

fn emit_claude_usage(input: u64, output: u64, context_window: u64, compact_at: Option<u64>, sink: &EventSink) {
    let used = input + output;
    if used > 0 {
        sink(AgentChatEvent::TokenUsage {
            used_tokens: used,
            context_window,
            input_tokens: input,
            output_tokens: output,
            compact_at,
        });
    }
}

fn parse_claude_questions(input: &Value) -> Vec<AgentQuestionItem> {
    input
        .get("questions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|q| {
                    let question = q.get("question").and_then(Value::as_str)?.to_string();
                    let header = q.get("header").and_then(Value::as_str).unwrap_or("").to_string();
                    let multi_select = q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false);
                    let options = q
                        .get("options")
                        .and_then(Value::as_array)
                        .map(|opts| {
                            opts.iter()
                                .filter_map(|o| {
                                    Some(AgentQuestionOption {
                                        label: o.get("label").and_then(Value::as_str)?.to_string(),
                                        description: o.get("description").and_then(Value::as_str).unwrap_or("").to_string(),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    Some(AgentQuestionItem { question, header, multi_select, options })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_claude_todos(input: &Value) -> Option<Vec<AgentPlanEntry>> {
    let arr = input.get("todos").and_then(Value::as_array)?;
    let entries: Vec<AgentPlanEntry> = arr
        .iter()
        .filter_map(|item| {
            let title = item.get("content").and_then(Value::as_str)?.to_string();
            let status = item.get("status").and_then(Value::as_str).unwrap_or("pending").to_string();
            Some(AgentPlanEntry { title, status })
        })
        .collect();
    (!entries.is_empty()).then_some(entries)
}

fn extract_tool_result_text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.chars().take(16_000).collect();
    }
    if let Some(arr) = content.as_array() {
        let joined: String = arr
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        return joined.chars().take(16_000).collect();
    }
    String::new()
}

fn extract_claude_patch(tool_use_result: &Value) -> (Option<String>, Vec<AgentFileChange>) {
    let Some(file_path) = tool_use_result.get("filePath").and_then(Value::as_str) else {
        return (None, vec![]);
    };
    let mut diff_lines = Vec::new();
    if let Some(hunks) = tool_use_result.get("structuredPatch").and_then(Value::as_array) {
        diff_lines.push(format!("--- a/{file_path}"));
        diff_lines.push(format!("+++ b/{file_path}"));
        for h in hunks {
            let os = h.get("oldStart").and_then(Value::as_u64).unwrap_or(1);
            let ol = h.get("oldLines").and_then(Value::as_u64).unwrap_or(0);
            let ns = h.get("newStart").and_then(Value::as_u64).unwrap_or(1);
            let nl = h.get("newLines").and_then(Value::as_u64).unwrap_or(0);
            diff_lines.push(format!("@@ -{os},{ol} +{ns},{nl} @@"));
            if let Some(lines) = h.get("lines").and_then(Value::as_array) {
                for l in lines.iter().filter_map(Value::as_str) {
                    diff_lines.push(l.to_string());
                }
            }
        }
    }
    if diff_lines.is_empty() {
        return (None, vec![]);
    }
    let diff = diff_lines.join("\n");
    let (added, removed) = count_diff_stats(&diff);
    let change = AgentFileChange {
        path: file_path.to_string(),
        added,
        removed,
        status: "modified".into(),
        diff: Some(diff.clone()),
    };
    (Some(diff), vec![change])
}

#[cfg(test)]
mod context_tests {
    use super::*;

    #[test]
    fn the_compaction_point_comes_from_the_cli_answer() {
        // what Claude Code 2.1.341 answers after a turn on an account with the 400K experiment
        let experiment = json!({ "maxTokens": 400000, "autoCompactThreshold": 367000, "isAutoCompactEnabled": true, "autocompactSource": "experiment" });
        assert_eq!(compact_threshold(&experiment, 1_000_000), Some(367_000));
        assert_eq!(compact_threshold(&json!({ "autoCompactThreshold": 967000, "isAutoCompactEnabled": false }), 1_000_000), None);
        assert_eq!(compact_threshold(&json!({ "autoCompactThreshold": 1_200_000 }), 1_000_000), None);
        assert_eq!(compact_threshold(&json!({}), 1_000_000), None);
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;
    use std::sync::Mutex;
    use std::time::Duration;

    /// Runs the real `claude` CLI (Haiku, a few cents): a background `sleep` finishes after the turn ended, the CLI
    /// answers by itself, and that answer must reach the chat as a turn instead of being dropped.
    /// `cargo test --lib agent_chat::claude::live_tests -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn a_reply_after_a_background_task_reaches_the_chat() {
        let dir = std::env::temp_dir().join(format!("maquina-auto-turn-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let events: Arc<Mutex<Vec<AgentChatEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let sink: EventSink = Arc::new(move |ev| seen.lock().unwrap().push(ev));
        let params: StartSessionParams = serde_json::from_value(json!({
            "paneId": "live", "agentId": "claude", "cwd": dir.to_string_lossy(), "model": "haiku", "permissionMode": "full",
        })).unwrap();
        let (tx, _pid) = spawn(params, sink).expect("claude did not start");
        let wait = |what: &str, secs: u64, ok: &dyn Fn(&[AgentChatEvent]) -> bool| {
            let end = Instant::now() + Duration::from_secs(secs);
            while Instant::now() < end {
                if ok(&events.lock().unwrap()) { return; }
                std::thread::sleep(Duration::from_millis(200));
            }
            panic!("timed out waiting for {what}: {:#?}", events.lock().unwrap().iter().map(|e| format!("{e:?}").chars().take(160).collect::<String>()).collect::<Vec<_>>());
        };
        wait("session", 60, &|e| e.iter().any(|e| matches!(e, AgentChatEvent::SessionReady { .. })));
        tx.send(DriverCommand::SendTurn {
            turn_id: "t1".into(),
            prompt: "Run this exact command with the Bash tool in the background (run_in_background true): sleep 8 && echo listo . Then reply only: esperando. When it finishes, reply only: terminado.".into(),
            attachments: vec![], model: None, effort: None, service_tier: None, permission_mode: None, fast_mode: None,
        }).unwrap();
        wait("the first turn", 90, &|e| e.iter().any(|e| matches!(e, AgentChatEvent::TurnCompleted { turn_id, .. } if turn_id == "t1")));
        wait("the self-started reply", 90, &|e| {
            let Some(auto) = e.iter().find_map(|e| match e { AgentChatEvent::AutoTurnStarted { turn_id, .. } => Some(turn_id.clone()), _ => None }) else { return false };
            let text: String = e.iter().filter_map(|e| match e { AgentChatEvent::TextDelta { turn_id, text, .. } if *turn_id == auto => Some(text.as_str()), _ => None }).collect();
            text.to_lowercase().contains("terminado") && e.iter().any(|e| matches!(e, AgentChatEvent::TurnCompleted { turn_id, .. } if *turn_id == auto))
        });
        let evs = events.lock().unwrap();
        let notice = evs.iter().find_map(|e| match e { AgentChatEvent::AutoTurnStarted { task, task_status, .. } => Some((task.clone(), task_status.clone())), _ => None });
        println!("auto turn notice: {notice:?}");
        assert_eq!(notice.and_then(|n| n.1).as_deref(), Some("completed"), "the notice should name the finished task");
        drop(evs);
        let _ = tx.send(DriverCommand::Close);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
