//! Structured IDE chat drivers for Pi (`pi --mode rpc`, persistent JSON-RPC over stdio)
//! and Mistral Vibe (`vibe -p --output streaming`, multi-turn with `--resume`).

use super::types::*;
use crate::cli_chat::kill_tree;
use serde_json::{json, Value};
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

/* ==================== Pi (--mode rpc) ==================== */

const PI_THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

fn build_pi_options(thinking_level: &str) -> Vec<AgentConfigOption> {
    let choices = PI_THINKING_LEVELS
        .iter()
        .map(|l| AgentOptionChoice {
            value: (*l).to_string(),
            label: effort_label(l),
            description: None,
        })
        .collect();
    vec![AgentConfigOption {
        id: "effort".into(),
        label: "Pensamiento".into(),
        category: "thought_level".into(),
        kind: "select".into(),
        choices,
        current_value: if thinking_level.is_empty() { "medium".into() } else { thinking_level.to_string() },
    }]
}

pub fn spawn_pi(
    params: StartSessionParams,
    sink: EventSink,
) -> Result<(mpsc::Sender<DriverCommand>, Arc<AtomicU32>), String> {
    let cwd = PathBuf::from(&params.cwd);
    if !cwd.is_dir() {
        return Err(format!("Carpeta no válida: {}", params.cwd));
    }

    let mut args = vec!["--mode".to_string(), "rpc".to_string()];
    if let Some(ref m) = params.model.as_deref().filter(|s| !s.is_empty() && *s != "default") {
        args.push("--model".into());
        args.push((*m).to_string());
    }
    if let Some(ref e) = params.effort.as_deref().filter(|s| !s.is_empty() && *s != "default") {
        args.push("--thinking".into());
        args.push((*e).to_string());
    }
    if let Some(ref sid) = params.resume_session_id.as_deref().filter(|s| !s.is_empty()) {
        args.push("--session".into());
        args.push((*sid).to_string());
    }

    let mut cmd = resolve_direct_command("pi", &args, &cwd)?;
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("No se pudo iniciar Pi en modo IDE: {e}"))?;
    let pid_val = child.id();
    let pid = Arc::new(AtomicU32::new(pid_val));
    let mut stdin = child.stdin.take().ok_or("No se pudo abrir stdin de Pi")?;
    let stdout = child.stdout.take().ok_or("No se pudo abrir stdout de Pi")?;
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
                if loop_tx_out.send(LoopMsg::Stdout(v)).is_err() {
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

        sink(AgentChatEvent::SessionStatus { status: "starting".into(), message: None });
        let _ = send_json(&mut stdin, &json!({ "id": "init-state", "type": "get_state" }));
        let _ = send_json(&mut stdin, &json!({ "id": "init-models", "type": "get_available_models" }));

        let mut models: Vec<AgentModelOption> = vec![];
        let mut current_model = params.model.clone().unwrap_or_default();
        let mut current_thinking = params.effort.clone().unwrap_or_else(|| "medium".into());
        let mut session_id = params.resume_session_id.clone().unwrap_or_default();
        let mut context_window: u64 = 200_000;
        let mut got_state = false;
        let mut got_models = false;
        let mut ready = false;
        let mut active_turn_id: Option<String> = None;
        let mut turn_started_at: Option<Instant> = None;
        let mut text_seq: u64 = 0;

        while let Ok(msg) = loop_rx.recv() {
            match msg {
                LoopMsg::Cmd(DriverCommand::Close) => break,
                LoopMsg::Cmd(DriverCommand::StopTurn) => {
                    req_seq += 1;
                    let _ = send_json(&mut stdin, &json!({ "id": format!("abort-{req_seq}"), "type": "abort" }));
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
                    req_seq += 1;
                    let _ = send_json(&mut stdin, &json!({ "id": format!("compact-{req_seq}"), "type": "compact" }));
                }
                LoopMsg::Cmd(DriverCommand::SetOption { key, value }) => {
                    req_seq += 1;
                    match key.as_str() {
                        "model" => {
                            current_model = value.clone();
                            let (provider, model_id) = match value.split_once('/') {
                                Some((p, m)) => (p, m),
                                None => ("", value.as_str()),
                            };
                            let _ = send_json(&mut stdin, &json!({
                                "id": format!("model-{req_seq}"),
                                "type": "set_model",
                                "provider": provider,
                                "modelId": model_id
                            }));
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: Some(current_model.clone()),
                                options: None,
                                permission_modes: None,
                                current_permission_mode: None,
                            });
                        }
                        "effort" | "thought_level" => {
                            current_thinking = value.clone();
                            let _ = send_json(&mut stdin, &json!({
                                "id": format!("think-{req_seq}"),
                                "type": "set_thinking_level",
                                "level": value
                            }));
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: None,
                                options: Some(build_pi_options(&current_thinking)),
                                permission_modes: None,
                                current_permission_mode: None,
                            });
                        }
                        _ => {}
                    }
                }
                LoopMsg::Cmd(DriverCommand::SendTurn { turn_id, prompt, attachments, .. }) => {
                    active_turn_id = Some(turn_id.clone());
                    turn_started_at = Some(Instant::now());
                    text_seq += 1;
                    sink(AgentChatEvent::TurnStarted { turn_id: turn_id.clone() });
                    sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });
                    let (images, other_files) = split_image_attachments(&attachments);
                    let full = format_prompt_with_attachments(&prompt, &other_files);
                    req_seq += 1;
                    let mut payload = json!({
                        "id": format!("prompt-{req_seq}"),
                        "type": "prompt",
                        "message": if full.trim().is_empty() && !images.is_empty() { "Analiza la imagen adjunta.".to_string() } else { full }
                    });
                    if !images.is_empty() {
                        payload["images"] = Value::Array(
                            images
                                .into_iter()
                                .map(|img| json!({ "type": "image", "data": img.base64, "mimeType": img.mime }))
                                .collect(),
                        );
                    }
                    let _ = send_json(&mut stdin, &payload);
                }
                LoopMsg::Cmd(DriverCommand::RespondPermission { .. }) => {}
                LoopMsg::Stdout(v) => {
                    let ev_type = v.get("type").and_then(Value::as_str).unwrap_or("");
                    match ev_type {
                        "response" => {
                            let rid = v.get("id").and_then(Value::as_str).unwrap_or("");
                            if rid == "init-state" {
                                got_state = true;
                                if let Some(data) = v.get("data") {
                                    if let (Some(prov), Some(mid)) = (data.pointer("/model/provider").and_then(Value::as_str), data.pointer("/model/id").and_then(Value::as_str)) {
                                        current_model = format!("{prov}/{mid}");
                                    }
                                    if let Some(cw) = data.pointer("/model/contextWindow").and_then(Value::as_u64) {
                                        context_window = cw;
                                    }
                                    if let Some(tl) = data.get("thinkingLevel").and_then(Value::as_str) {
                                        current_thinking = tl.to_string();
                                    }
                                    if let Some(sid) = data.get("sessionId").and_then(Value::as_str) {
                                        session_id = sid.to_string();
                                    }
                                }
                            } else if rid == "init-models" {
                                got_models = true;
                                if let Some(arr) = v.pointer("/data/models").and_then(Value::as_array) {
                                    models = arr
                                        .iter()
                                        .filter_map(|m| {
                                            let mid = m.get("id").and_then(Value::as_str)?;
                                            let prov = m.get("provider").and_then(Value::as_str).unwrap_or("");
                                            let full_id = if prov.is_empty() { mid.to_string() } else { format!("{prov}/{mid}") };
                                            let label = m.get("name").and_then(Value::as_str).unwrap_or(mid).to_string();
                                            let thinks = m.get("reasoning").and_then(Value::as_bool).unwrap_or(true);
                                            Some(AgentModelOption {
                                                is_default: full_id == current_model,
                                                id: full_id,
                                                label,
                                                description: (!prov.is_empty()).then(|| prov.to_string()),
                                                resolved_model: None,
                                                overflow: false,
                                                effort_levels: if thinks { PI_THINKING_LEVELS.iter().map(|s| s.to_string()).collect() } else { vec![] },
                                                default_effort: thinks.then(|| "medium".into()),
                                                supports_fast_mode: false,
                                                service_tiers: vec![],
                                            })
                                        })
                                        .collect();
                                }
                            }
                            if got_state && got_models && !ready {
                                ready = true;
                                sink(AgentChatEvent::SessionReady {
                                    session_id: session_id.clone(),
                                    agent_id: "pi".into(),
                                    transport: "pi-rpc".into(),
                                    models: models.clone(),
                                    current_model: current_model.clone(),
                                    options: build_pi_options(&current_thinking),
                                    permission_modes: vec![AgentPermissionModeOption {
                                        id: "full".into(),
                                        label: "Estándar (Pi)".into(),
                                        description: "Pi ejecuta sus herramientas directamente en el workspace".into(),
                                    }],
                                    current_permission_mode: "full".into(),
                                    slash_commands: vec![
                                        AgentSlashCommand { name: "clear".into(), description: "Nueva sesión".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
                                        AgentSlashCommand { name: "compact".into(), description: "Compacta el historial".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
                                    ],
                                    account_label: None,
                                });
                                sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                            }
                        }
                        "message_update" => {
                            let Some(ref turn_id) = active_turn_id else { continue };
                            let ae = &v["assistantMessageEvent"];
                            let atype = ae.get("type").and_then(Value::as_str).unwrap_or("");
                            match atype {
                                "text_delta" => {
                                    if let Some(d) = ae.get("delta").and_then(Value::as_str) {
                                        sink(AgentChatEvent::TextDelta {
                                            turn_id: turn_id.clone(),
                                            item_id: format!("pi-text-{text_seq}"),
                                            text: d.to_string(),
                                        });
                                    }
                                }
                                "thinking_delta" => {
                                    if let Some(d) = ae.get("delta").and_then(Value::as_str) {
                                        sink(AgentChatEvent::ThinkingDelta {
                                            turn_id: turn_id.clone(),
                                            item_id: format!("pi-think-{text_seq}"),
                                            text: d.to_string(),
                                        });
                                    }
                                }
                                _ => {}
                            }
                        }
                        "tool_execution_start" => {
                            let Some(ref turn_id) = active_turn_id else { continue };
                            text_seq += 1;
                            let call_id = v.get("toolCallId").and_then(Value::as_str).unwrap_or("tc").to_string();
                            let name = v.get("toolName").and_then(Value::as_str).unwrap_or("tool").to_string();
                            let args_val = v.get("args").cloned().unwrap_or(Value::Null);
                            sink(AgentChatEvent::ToolStarted {
                                turn_id: turn_id.clone(),
                                item_id: call_id.clone(),
                                call_id,
                                kind: classify_tool_kind(&name, None),
                                title: humanize_tool_title(&name, &args_val),
                                name,
                                input: (!args_val.is_null()).then_some(args_val),
                            });
                        }
                        "tool_execution_update" => {
                            let Some(ref turn_id) = active_turn_id else { continue };
                            let call_id = v.get("toolCallId").and_then(Value::as_str).unwrap_or("tc").to_string();
                            if let Some(delta) = v.pointer("/partialResult/content/0/text").and_then(Value::as_str) {
                                sink(AgentChatEvent::ToolDelta {
                                    turn_id: turn_id.clone(),
                                    item_id: call_id.clone(),
                                    call_id,
                                    output_delta: Some(delta.to_string()),
                                    title: None,
                                });
                            }
                        }
                        "tool_execution_end" => {
                            let Some(ref turn_id) = active_turn_id else { continue };
                            let call_id = v.get("toolCallId").and_then(Value::as_str).unwrap_or("tc").to_string();
                            let is_err = v.get("isError").and_then(Value::as_bool).unwrap_or(false);
                            let out = v
                                .pointer("/result/content/0/text")
                                .and_then(Value::as_str)
                                .map(|s| s.chars().take(16_000).collect());
                            sink(AgentChatEvent::ToolCompleted {
                                turn_id: turn_id.clone(),
                                item_id: call_id.clone(),
                                call_id,
                                status: if is_err { "failed".into() } else { "completed".into() },
                                output: out,
                                diff: None,
                                file_changes: vec![],
                            });
                        }
                        "turn_end" | "agent_end" => {
                            if let Some(usage) = v.pointer("/message/usage") {
                                let input = usage.get("input").and_then(Value::as_u64).unwrap_or(0);
                                let output = usage.get("output").and_then(Value::as_u64).unwrap_or(0);
                                let used = usage.get("totalTokens").and_then(Value::as_u64).unwrap_or(input + output);
                                if used > 0 {
                                    sink(AgentChatEvent::TokenUsage { used_tokens: used, context_window, input_tokens: input, output_tokens: output, compact_at: None });
                                }
                            }
                            if ev_type == "agent_end" {
                                if let Some(tid) = active_turn_id.take() {
                                    sink(AgentChatEvent::TurnCompleted {
                                        turn_id: tid,
                                        status: "completed".into(),
                                        error: None,
                                        duration_ms: turn_started_at.take().map(|t| t.elapsed().as_millis() as u64),
                                    });
                                }
                                sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                            }
                        }
                        _ => {}
                    }
                }
                LoopMsg::StdoutClosed => {
                    let tail = stderr_buf.lock().trim().to_string();
                    if let Some(tid) = active_turn_id.take() {
                        sink(AgentChatEvent::TurnCompleted {
                            turn_id: tid,
                            status: "failed".into(),
                            error: Some(if tail.is_empty() { "Pi cerró la sesión.".into() } else { tail.clone() }),
                            duration_ms: None,
                        });
                    }
                    sink(AgentChatEvent::SessionStatus {
                        status: if ready { "closed".into() } else { "error".into() },
                        message: (!tail.is_empty()).then_some(tail),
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

/* ==================== Mistral Vibe (-p --output streaming) ==================== */

const VIBE_THINKING_LEVELS: [&str; 6] = ["off", "low", "medium", "high", "xhigh", "max"];

fn vibe_permission_modes() -> Vec<AgentPermissionModeOption> {
    vec![
        AgentPermissionModeOption { id: "accept-edits".into(), label: "Aceptar ediciones".into(), description: "Aprueba ediciones en el workspace".into() },
        AgentPermissionModeOption { id: "auto".into(), label: "Smart Approve".into(), description: "Clasifica automáticamente acciones seguras".into() },
        AgentPermissionModeOption { id: "full".into(), label: "Auto-approve".into(), description: "Aprueba todas las herramientas automáticamente".into() },
    ]
}

fn build_vibe_options(thinking: &str) -> Vec<AgentConfigOption> {
    let mut choices = vec![AgentOptionChoice { value: "default".into(), label: "Predeterminado".into(), description: None }];
    for l in VIBE_THINKING_LEVELS {
        choices.push(AgentOptionChoice { value: l.into(), label: effort_label(l), description: None });
    }
    vec![AgentConfigOption {
        id: "effort".into(),
        label: "Pensamiento".into(),
        category: "thought_level".into(),
        kind: "select".into(),
        choices,
        current_value: if thinking.is_empty() { "default".into() } else { thinking.to_string() },
    }]
}

pub fn spawn_vibe(
    params: StartSessionParams,
    sink: EventSink,
) -> Result<(mpsc::Sender<DriverCommand>, Arc<AtomicU32>), String> {
    let cwd = PathBuf::from(&params.cwd);
    if !cwd.is_dir() {
        return Err(format!("Carpeta no válida: {}", params.cwd));
    }
    // Verify vibe is installed right away
    let _ = crate::cli_chat::resolve("vibe").ok_or("Mistral Vibe (vibe) no está instalado o no está en el PATH")?;

    let (cmd_tx, cmd_rx) = mpsc::channel::<DriverCommand>();
    let pid = Arc::new(AtomicU32::new(0));
    let pid_thread = pid.clone();

    std::thread::spawn(move || {
        let mut current_model = params.model.clone().unwrap_or_else(|| "default".into());
        let mut current_effort = params.effort.clone().unwrap_or_else(|| "default".into());
        let mut current_perm = params.permission_mode.clone().unwrap_or_else(|| "auto".into());
        let mut session_id = params.resume_session_id.clone().unwrap_or_default();

        // Fetch available Vibe models via existing cli_chat helper
        let models = tauri::async_runtime::block_on(crate::cli_chat::ai_cli_models("mistral".into()))
            .unwrap_or_default()
            .into_iter()
            .map(|m| AgentModelOption {
                is_default: m.id == "default",
                id: m.id,
                label: m.name,
                description: None,
                resolved_model: None,
                overflow: false,
                effort_levels: VIBE_THINKING_LEVELS.iter().map(|s| s.to_string()).collect(),
                default_effort: Some("medium".into()),
                supports_fast_mode: false,
                service_tiers: vec![],
            })
            .collect();

        sink(AgentChatEvent::SessionReady {
            session_id: session_id.clone(),
            agent_id: "mistral".into(),
            transport: "vibe-streaming".into(),
            models,
            current_model: current_model.clone(),
            options: build_vibe_options(&current_effort),
            permission_modes: vibe_permission_modes(),
            current_permission_mode: current_perm.clone(),
            slash_commands: vec![
                AgentSlashCommand { name: "clear".into(), description: "Nueva sesión".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
            ],
            account_label: None,
        });
        sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });

        while let Ok(cmd) = cmd_rx.recv() {
            match cmd {
                DriverCommand::Close => {
                    let p = pid_thread.swap(0, Ordering::SeqCst);
                    if p != 0 {
                        kill_tree(p);
                    }
                    break;
                }
                DriverCommand::StopTurn => {
                    let p = pid_thread.swap(0, Ordering::SeqCst);
                    if p != 0 {
                        kill_tree(p);
                    }
                    sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                }
                DriverCommand::SetOption { key, value } => match key.as_str() {
                    "model" => {
                        current_model = value;
                        sink(AgentChatEvent::OptionsUpdated { models: None, current_model: Some(current_model.clone()), options: None, permission_modes: None, current_permission_mode: None });
                    }
                    "effort" | "thought_level" => {
                        current_effort = value;
                        sink(AgentChatEvent::OptionsUpdated { models: None, current_model: None, options: Some(build_vibe_options(&current_effort)), permission_modes: None, current_permission_mode: None });
                    }
                    "permission_mode" => {
                        current_perm = value;
                        sink(AgentChatEvent::OptionsUpdated { models: None, current_model: None, options: None, permission_modes: None, current_permission_mode: Some(current_perm.clone()) });
                    }
                    _ => {}
                },
                DriverCommand::SendTurn { turn_id, prompt, attachments, model, effort, permission_mode, .. } => {
                    if let Some(m) = model.filter(|s| !s.is_empty()) { current_model = m; }
                    if let Some(e) = effort.filter(|s| !s.is_empty()) { current_effort = e; }
                    if let Some(pm) = permission_mode.filter(|s| !s.is_empty()) { current_perm = pm; }

                    let started = Instant::now();
                    sink(AgentChatEvent::TurnStarted { turn_id: turn_id.clone() });
                    sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });

                    let full_prompt = format_prompt_with_attachments(&prompt, &attachments);
                    let mut args = vec!["-p".into(), full_prompt, "--output".into(), "streaming".into()];
                    if !session_id.is_empty() {
                        args.push("--resume".into());
                        args.push(session_id.clone());
                    }
                    if current_model != "default" && !current_model.is_empty() {
                        args.push("--model".into());
                        args.push(current_model.clone());
                    }
                    if current_effort != "default" && !current_effort.is_empty() {
                        args.push("--thinking".into());
                        args.push(current_effort.clone());
                    }
                    match current_perm.as_str() {
                        "full" => args.push("--auto-approve".into()),
                        "accept-edits" => { args.push("--approval-policy".into()); args.push("accept-edits".into()); }
                        _ => { args.push("--approval-policy".into()); args.push("smart-approve".into()); }
                    }

                    let mut c = match resolve_direct_command("vibe", &args, &cwd) {
                        Ok(c) => c,
                        Err(e) => {
                            sink(AgentChatEvent::TurnCompleted { turn_id, status: "failed".into(), error: Some(e), duration_ms: None });
                            sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                            continue;
                        }
                    };
                    c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
                    let mut child = match c.spawn() {
                        Ok(ch) => ch,
                        Err(e) => {
                            sink(AgentChatEvent::TurnCompleted { turn_id, status: "failed".into(), error: Some(e.to_string()), duration_ms: None });
                            sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                            continue;
                        }
                    };
                    pid_thread.store(child.id(), Ordering::SeqCst);
                    if let Some(out) = child.stdout.take() {
                        let mut step = 0u64;
                        for line in BufReader::new(out).lines().map_while(Result::ok) {
                            let trimmed = line.trim();
                            if trimmed.is_empty() { continue; }
                            if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                                if let Some(sid) = v.get("session_id").and_then(Value::as_str) {
                                    if !sid.is_empty() { session_id = sid.to_string(); }
                                }
                                let role = v.get("role").and_then(Value::as_str).unwrap_or("");
                                if role == "assistant" {
                                    if let Some(rc) = v.get("reasoning_content").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                        sink(AgentChatEvent::ThinkingDelta { turn_id: turn_id.clone(), item_id: format!("vibe-r-{step}"), text: rc.to_string() });
                                    }
                                    if let Some(content) = v.get("content").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                        sink(AgentChatEvent::TextDelta { turn_id: turn_id.clone(), item_id: format!("vibe-t-{step}"), text: content.to_string() });
                                    }
                                    if let Some(tcs) = v.get("tool_calls").and_then(Value::as_array) {
                                        for tc in tcs {
                                            let cid = tc.get("id").and_then(Value::as_str).unwrap_or("tc").to_string();
                                            let name = tc.pointer("/function/name").and_then(Value::as_str).unwrap_or("tool").to_string();
                                            let args_str = tc.pointer("/function/arguments").and_then(Value::as_str).unwrap_or("{}");
                                            let input: Value = serde_json::from_str(args_str).unwrap_or(Value::Null);
                                            sink(AgentChatEvent::ToolStarted {
                                                turn_id: turn_id.clone(),
                                                item_id: cid.clone(),
                                                call_id: cid,
                                                kind: classify_tool_kind(&name, None),
                                                title: humanize_tool_title(&name, &input),
                                                name,
                                                input: (!input.is_null()).then_some(input),
                                            });
                                        }
                                    }
                                    step += 1;
                                } else if role == "tool" {
                                    let cid = v.get("tool_call_id").and_then(Value::as_str).unwrap_or("tc").to_string();
                                    let content = v.get("content").and_then(Value::as_str).map(|s| s.chars().take(16_000).collect());
                                    sink(AgentChatEvent::ToolCompleted {
                                        turn_id: turn_id.clone(),
                                        item_id: cid.clone(),
                                        call_id: cid,
                                        status: "completed".into(),
                                        output: content,
                                        diff: None,
                                        file_changes: vec![],
                                    });
                                }
                            } else {
                                sink(AgentChatEvent::TextDelta { turn_id: turn_id.clone(), item_id: format!("vibe-raw-{step}"), text: format!("{trimmed}\n") });
                            }
                        }
                    }
                    let status = child.wait().ok();
                    pid_thread.store(0, Ordering::SeqCst);
                    let ok = status.map(|s| s.success()).unwrap_or(false);
                    sink(AgentChatEvent::TurnCompleted {
                        turn_id,
                        status: if ok { "completed".into() } else { "failed".into() },
                        error: (!ok).then(|| "Mistral Vibe terminó con error.".into()),
                        duration_ms: Some(started.elapsed().as_millis() as u64),
                    });
                    sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                }
                DriverCommand::Compact | DriverCommand::RespondPermission { .. } => {}
            }
        }
    });

    Ok((cmd_tx, pid))
}
