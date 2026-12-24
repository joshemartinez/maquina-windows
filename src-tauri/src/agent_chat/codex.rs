//! Persistent bidirectional Codex driver over `codex app-server` (JSON-RPC 2.0 on stdio).
//! Queries live models (`model/list`) with
//! per-model `supportedReasoningEfforts` and `serviceTiers`, starts/resumes a thread (`thread/start`),
//! submits turns (`turn/start`) with live model, effort, serviceTier, approvalPolicy and sandboxPolicy,
//! streams item deltas (text, reasoning, commands, file changes, plans, token usage), and handles
//! server approval & user-input requests natively.

use super::codex_turn::CodexTurn;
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

pub fn codex_permission_modes() -> Vec<AgentPermissionModeOption> {
    vec![
        AgentPermissionModeOption {
            id: "ask".into(),
            label: "Preguntar".into(),
            description: "Pide aprobación para comandos y cambios de archivos".into(),
        },
        AgentPermissionModeOption {
            id: "accept-edits".into(),
            label: "Aceptar ediciones".into(),
            description: "Permite escribir en el workspace y pregunta para comandos externos".into(),
        },
        AgentPermissionModeOption {
            id: "auto".into(),
            label: "Auto".into(),
            description: "Revisión automática de acciones rutinarias (Auto Review de Codex)".into(),
        },
        AgentPermissionModeOption {
            id: "full".into(),
            label: "Acceso total".into(),
            description: "Sin sandbox ni aprobaciones (danger-full-access)".into(),
        },
    ]
}

fn codex_policies(mode: &str) -> (&'static str, &'static str, &'static str) {
    // (approvalPolicy, sandbox, approvalsReviewer)
    match mode {
        "full" | "yolo" => ("never", "danger-full-access", "user"),
        "auto" => ("on-request", "workspace-write", "auto_review"),
        "accept-edits" | "edits" => ("on-request", "workspace-write", "user"),
        _ => ("on-request", "workspace-write", "user"),
    }
}

fn codex_turn_sandbox_policy(mode: &str, cwd: &str) -> Value {
    match mode {
        "full" | "yolo" => json!({ "type": "dangerFullAccess" }),
        "ask" => json!({ "type": "readOnly" }),
        _ => json!({ "type": "workspaceWrite", "writableRoots": [cwd] }),
    }
}

fn build_codex_options(
    models: &[AgentModelOption],
    current_model: &str,
    current_effort: &str,
    current_tier: &str,
) -> Vec<AgentConfigOption> {
    let model = models
        .iter()
        .find(|m| m.id == current_model)
        .or_else(|| models.iter().find(|m| m.is_default))
        .or_else(|| models.first());

    let mut opts = Vec::new();
    let efforts: Vec<String> = model
        .map(|m| m.effort_levels.clone())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()]);

    if !efforts.is_empty() {
        let mut choices = vec![AgentOptionChoice {
            value: "default".into(),
            label: "Predeterminado".into(),
            description: None,
        }];
        for e in &efforts {
            choices.push(AgentOptionChoice {
                value: e.clone(),
                label: effort_label(e),
                description: None,
            });
        }
        let val = if current_effort == "default" || efforts.iter().any(|x| x == current_effort) {
            current_effort.to_string()
        } else {
            model
                .and_then(|m| m.default_effort.clone())
                .unwrap_or_else(|| "medium".into())
        };
        opts.push(AgentConfigOption {
            id: "effort".into(),
            label: "Razonamiento".into(),
            category: "thought_level".into(),
            kind: "select".into(),
            choices,
            current_value: val,
        });
    }

    if let Some(m) = model {
        if !m.service_tiers.is_empty() {
            let mut choices = vec![AgentOptionChoice {
                value: "default".into(),
                label: "Estándar".into(),
                description: Some("Velocidad normal".into()),
            }];
            choices.extend(m.service_tiers.clone());
            let val = if current_tier == "default" || m.service_tiers.iter().any(|t| t.value == current_tier) {
                current_tier.to_string()
            } else {
                "default".into()
            };
            opts.push(AgentConfigOption {
                id: "serviceTier".into(),
                label: "Velocidad".into(),
                category: "speed".into(),
                kind: "select".into(),
                choices,
                current_value: val,
            });
        }
    }

    opts
}

fn parse_codex_models(result: &Value) -> Vec<AgentModelOption> {
    let Some(arr) = result.get("data").and_then(Value::as_array) else {
        return vec![];
    };
    let mut out = Vec::new();
    for m in arr {
        if m.get("hidden").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let Some(id) = m.get("model").and_then(Value::as_str).or_else(|| m.get("id").and_then(Value::as_str)) else {
            continue;
        };
        let label = m
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string();
        let description = m.get("description").and_then(Value::as_str).map(str::to_string);
        let is_default = m.get("isDefault").and_then(Value::as_bool).unwrap_or(false);
        let default_effort = m.get("defaultReasoningEffort").and_then(Value::as_str).map(str::to_string);
        let effort_levels: Vec<String> = m
            .get("supportedReasoningEfforts")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|e| {
                        e.get("reasoningEffort")
                            .and_then(Value::as_str)
                            .or_else(|| e.as_str())
                            .map(str::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let service_tiers: Vec<AgentOptionChoice> = m
            .get("serviceTiers")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|t| {
                        let tid = t.get("id").and_then(Value::as_str)?.to_string();
                        let name = t.get("name").and_then(Value::as_str).unwrap_or(&tid).to_string();
                        let desc = t.get("description").and_then(Value::as_str).map(str::to_string);
                        Some(AgentOptionChoice { value: tid, label: name, description: desc })
                    })
                    .collect()
            })
            .unwrap_or_default();
        out.push(AgentModelOption {
            id: id.to_string(),
            label,
            description,
            resolved_model: Some(id.to_string()),
            is_default,
            overflow: false,
            effort_levels,
            default_effort,
            supports_fast_mode: !service_tiers.is_empty(),
            service_tiers,
        });
    }
    out
}

fn codex_slash_commands() -> Vec<AgentSlashCommand> {
    vec![
        AgentSlashCommand { name: "clear".into(), description: "Empieza un hilo nuevo".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
        AgentSlashCommand { name: "compact".into(), description: "Compacta el contexto del hilo actual".into(), argument_hint: "".into(), group: "Sesión".into(), trigger: "/".into() },
        AgentSlashCommand { name: "review".into(), description: "Revisa los cambios en el repositorio".into(), argument_hint: "".into(), group: "Codex".into(), trigger: "/".into() },
        AgentSlashCommand { name: "plan".into(), description: "Pide un plan antes de modificar archivos".into(), argument_hint: "".into(), group: "Codex".into(), trigger: "/".into() },
        AgentSlashCommand { name: "init".into(), description: "Genera AGENTS.md para el proyecto".into(), argument_hint: "".into(), group: "Codex".into(), trigger: "/".into() },
    ]
}

struct PendingCodexApproval {
    rpc_id: Value,
    method: String,
    questions: Vec<AgentQuestionItem>,
}

pub fn spawn(
    params: StartSessionParams,
    sink: EventSink,
) -> Result<(mpsc::Sender<DriverCommand>, Arc<AtomicU32>), String> {
    let cwd = PathBuf::from(&params.cwd);
    if !cwd.is_dir() {
        return Err(format!("Carpeta no válida: {}", params.cwd));
    }

    let mut args = Vec::new();
    for server in &params.mcp_servers {
        args.push("-c".into());
        args.push(format!("mcp_servers.{}.url={}", server.name, json!(server.url)));
    }
    args.extend(["app-server".into(), "--stdio".into()]);
    let mut cmd = resolve_direct_command("codex", &args, &cwd)?;
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("No se pudo iniciar Codex app-server: {e}"))?;
    let pid_val = child.id();
    let pid = Arc::new(AtomicU32::new(pid_val));
    let mut stdin = child.stdin.take().ok_or("No se pudo abrir stdin de Codex")?;
    let stdout = child.stdout.take().ok_or("No se pudo abrir stdout de Codex")?;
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

        // Step 1: initialize
        send_req(
            &mut stdin,
            "initialize",
            json!({
                "clientInfo": { "name": "maquina", "version": "1.0.0" },
                "capabilities": { "experimentalApi": true }
            }),
            "initialize",
        );

        let mut models: Vec<AgentModelOption> = vec![];
        let mut current_model = params.model.clone().unwrap_or_default();
        let mut current_effort = params.effort.clone().unwrap_or_else(|| "default".into());
        let mut current_tier = params.service_tier.clone().unwrap_or_else(|| "default".into());
        let mut current_perm = params.permission_mode.clone().unwrap_or_else(|| "accept-edits".into());
        let mut thread_id: Option<String> = params.resume_session_id.clone().filter(|s| !s.trim().is_empty());
        let mut remote = CodexTurn::default();
        let interrupt = |stdin: &mut std::process::ChildStdin, seq: &mut u64,
                         pending: &mut HashMap<u64, String>, thread: Option<&str>, target: Option<&str>| {
            if let (Some(th), Some(ct)) = (thread, target) {
                let id = *seq;
                *seq += 1;
                pending.insert(id, format!("turn/interrupt:{ct}"));
                let _ = send_json(stdin, &json!({
                    "jsonrpc": "2.0", "id": id, "method": "turn/interrupt",
                    "params": { "threadId": th, "turnId": ct }
                }));
            }
        };
        let mut active_ui_turn_id: Option<String> = None;
        let mut turn_started_at: Option<Instant> = None;
        let mut streamed_msg_items: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut pending_approvals: HashMap<String, PendingCodexApproval> = HashMap::new();
        let mut queued_before_ready: Vec<DriverCommand> = Vec::new();
        let mut ready = false;
        let mut native_skills = Vec::new();

        let start_or_resume_thread = |stdin: &mut std::process::ChildStdin,
                                          pending_rpc: &mut HashMap<u64, String>,
                                          rpc_seq: &mut u64,
                                          tid: Option<&str>,
                                          cwd_str: &str,
                                          model: &str,
                                          tier: &str,
                                          perm: &str| {
            let (approval_policy, sandbox, reviewer) = codex_policies(perm);
            let id = *rpc_seq;
            *rpc_seq += 1;
            if let Some(existing) = tid {
                pending_rpc.insert(id, "thread/resume".into());
                let mut p = json!({
                    "threadId": existing,
                    "cwd": cwd_str,
                    "approvalPolicy": approval_policy,
                    "approvalsReviewer": reviewer,
                    "sandbox": sandbox,
                });
                if !model.is_empty() && model != "default" {
                    p["model"] = json!(model);
                }
                if !tier.is_empty() && tier != "default" {
                    p["serviceTier"] = json!(tier);
                }
                let _ = send_json(stdin, &json!({ "jsonrpc": "2.0", "id": id, "method": "thread/resume", "params": p }));
            } else {
                pending_rpc.insert(id, "thread/start".into());
                let mut p = json!({
                    "cwd": cwd_str,
                    "approvalPolicy": approval_policy,
                    "approvalsReviewer": reviewer,
                    "sandbox": sandbox,
                });
                if !model.is_empty() && model != "default" {
                    p["model"] = json!(model);
                }
                if !tier.is_empty() && tier != "default" {
                    p["serviceTier"] = json!(tier);
                }
                let _ = send_json(stdin, &json!({ "jsonrpc": "2.0", "id": id, "method": "thread/start", "params": p }));
            }
        };

        while let Ok(msg) = loop_rx.recv() {
            match msg {
                LoopMsg::Cmd(DriverCommand::Close) => break,
                LoopMsg::Cmd(cmd) if !ready && matches!(cmd, DriverCommand::SendTurn { .. }) => {
                    queued_before_ready.push(cmd);
                }
                LoopMsg::Cmd(DriverCommand::StopTurn) => {
                    // Wait for turn/completed before releasing the UI turn and its queue.
                    if active_ui_turn_id.is_some() {
                        interrupt(&mut stdin, &mut rpc_seq, &mut pending_rpc, thread_id.as_deref(), remote.stop());
                    }
                }
                LoopMsg::Cmd(DriverCommand::Compact) => {
                    if let Some(th) = thread_id.as_deref() {
                        let id = rpc_seq;
                        rpc_seq += 1;
                        pending_rpc.insert(id, "thread/compact/start".into());
                        let _ = send_json(
                            &mut stdin,
                            &json!({ "jsonrpc": "2.0", "id": id, "method": "thread/compact/start", "params": { "threadId": th } }),
                        );
                    }
                }
                LoopMsg::Cmd(DriverCommand::SetOption { key, value }) => {
                    match key.as_str() {
                        "model" => {
                            current_model = value;
                            let opts = build_codex_options(&models, &current_model, &current_effort, &current_tier);
                            if let Some(eff) = opts.iter().find(|o| o.id == "effort") {
                                current_effort = eff.current_value.clone();
                            }
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: Some(current_model.clone()),
                                options: Some(opts),
                                permission_modes: None,
                                current_permission_mode: None,
                            });
                        }
                        "effort" | "thought_level" => {
                            current_effort = value;
                            let opts = build_codex_options(&models, &current_model, &current_effort, &current_tier);
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: None,
                                options: Some(opts),
                                permission_modes: None,
                                current_permission_mode: None,
                            });
                        }
                        "serviceTier" | "speed" => {
                            current_tier = value;
                            let opts = build_codex_options(&models, &current_model, &current_effort, &current_tier);
                            sink(AgentChatEvent::OptionsUpdated {
                                models: None,
                                current_model: None,
                                options: Some(opts),
                                permission_modes: None,
                                current_permission_mode: None,
                            });
                        }
                        "permission_mode" | "mode" => {
                            current_perm = value;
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
                    if let Some(pending) = pending_approvals.remove(&request_id) {
                        let result = if pending.method == "item/tool/requestUserInput" {
                            let mut ans_map = serde_json::Map::new();
                            if let Some(user_ans) = answers {
                                for (k, v) in user_ans {
                                    ans_map.insert(k, json!({ "answers": [v] }));
                                }
                            } else {
                                for q in &pending.questions {
                                    ans_map.insert(q.header.clone(), json!({ "answers": [option_id.clone()] }));
                                }
                            }
                            json!({ "answers": ans_map })
                        } else {
                            let decision = match option_id.as_str() {
                                "allow_always" | "acceptForSession" => "acceptForSession",
                                "allow_once" | "accept" => "accept",
                                "cancel" => "cancel",
                                _ => "decline",
                            };
                            json!({ "decision": decision })
                        };
                        let _ = send_json(
                            &mut stdin,
                            &json!({ "jsonrpc": "2.0", "id": pending.rpc_id, "result": result }),
                        );
                        sink(AgentChatEvent::PermissionResolved { request_id, decision: option_id });
                        if active_ui_turn_id.is_some() {
                            sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });
                        }
                    }
                }
                LoopMsg::Cmd(DriverCommand::SendTurn {
                    turn_id,
                    prompt,
                    attachments,
                    model,
                    effort,
                    service_tier,
                    permission_mode,
                    ..
                }) => {
                    if let Some(m) = model.filter(|s| !s.is_empty()) {
                        current_model = m;
                    }
                    if let Some(e) = effort.filter(|s| !s.is_empty()) {
                        current_effort = e;
                    }
                    if let Some(st) = service_tier.filter(|s| !s.is_empty()) {
                        current_tier = st;
                    }
                    if let Some(pm) = permission_mode.filter(|s| !s.is_empty()) {
                        current_perm = pm;
                    }
                    let Some(th) = thread_id.clone() else {
                        sink(AgentChatEvent::TurnCompleted {
                            turn_id,
                            status: "failed".into(),
                            error: Some("El hilo de Codex todavía no está listo.".into()),
                            duration_ms: None,
                        });
                        continue;
                    };

                    remote = CodexTurn::default();
                    active_ui_turn_id = Some(turn_id.clone());
                    turn_started_at = Some(Instant::now());
                    streamed_msg_items.clear();
                    sink(AgentChatEvent::TurnStarted { turn_id: turn_id.clone() });
                    sink(AgentChatEvent::SessionStatus { status: "working".into(), message: None });

                    let (images, other_files) = split_image_attachments(&attachments);
                    let full_prompt = format_prompt_with_attachments(&prompt, &other_files);
                    let mut input_items: Vec<Value> = images
                        .into_iter()
                        .map(|img| json!({ "type": "localImage", "path": img.path }))
                        .collect();
                    let text = if full_prompt.trim().is_empty() && !input_items.is_empty() {
                        "Analiza la imagen adjunta.".to_string()
                    } else {
                        full_prompt
                    };
                    input_items.push(json!({ "type": "text", "text": text }));
                    input_items.extend(super::integrations::codex_skill_inputs(&prompt, &native_skills));
                    let (approval_policy, _sandbox, reviewer) = codex_policies(&current_perm);
                    let mut p = json!({
                        "threadId": th,
                        "cwd": params.cwd,
                        "input": input_items,
                        "approvalPolicy": approval_policy,
                        "approvalsReviewer": reviewer,
                        "sandboxPolicy": codex_turn_sandbox_policy(&current_perm, &params.cwd),
                    });
                    if !current_model.is_empty() && current_model != "default" {
                        p["model"] = json!(current_model);
                    }
                    if !current_effort.is_empty() && current_effort != "default" {
                        p["effort"] = json!(current_effort);
                    }
                    if !current_tier.is_empty() && current_tier != "default" {
                        p["serviceTier"] = json!(current_tier);
                    }
                    let id = rpc_seq;
                    rpc_seq += 1;
                    pending_rpc.insert(id, format!("turn/start:{turn_id}"));
                    let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": id, "method": "turn/start", "params": p }));
                }
                LoopMsg::Stdout(v) => {
                    // 1) Response to one of our requests
                    if v.get("method").is_none() {
                        if let Some(id) = v.get("id").and_then(Value::as_u64) {
                            if let Some(tag) = pending_rpc.remove(&id) {
                                if let Some(ui_id) = tag.strip_prefix("turn/start:") {
                                    if active_ui_turn_id.as_deref() != Some(ui_id) {
                                        continue;
                                    }
                                }
                                if let Some(err) = v.get("error") {
                                    let emsg = err.get("message").and_then(Value::as_str).unwrap_or("Error de Codex").to_string();
                                    if let Some(ct) = tag.strip_prefix("turn/interrupt:") {
                                        if active_ui_turn_id.is_some() && remote.accepts(Some(ct)) {
                                            remote.interrupt_failed();
                                            sink(AgentChatEvent::SessionStatus {
                                                status: "working".into(),
                                                message: Some(format!("No se pudo detener el turno: {emsg}")),
                                            });
                                        }
                                    } else if tag == "thread/resume" {
                                        // Stale thread id: start a fresh thread
                                        thread_id = None;
                                        start_or_resume_thread(&mut stdin, &mut pending_rpc, &mut rpc_seq, None, &params.cwd, &current_model, &current_tier, &current_perm);
                                    } else if let Some(ui_tid) = tag.strip_prefix("turn/start:") {
                                        active_ui_turn_id = None;
                                        pending_approvals.clear();
                                        sink(AgentChatEvent::TurnCompleted {
                                            turn_id: ui_tid.to_string(),
                                            status: "failed".into(),
                                            error: Some(emsg),
                                            duration_ms: turn_started_at.take().map(|t| t.elapsed().as_millis() as u64),
                                        });
                                        sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                                    } else if tag == "initialize" || tag == "thread/start" {
                                        sink(AgentChatEvent::SessionStatus { status: "error".into(), message: Some(emsg) });
                                    }
                                    continue;
                                }
                                let res = v.get("result").cloned().unwrap_or(Value::Null);
                                match tag.as_str() {
                                    "initialize" => {
                                        let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }));
                                        let mid = rpc_seq;
                                        rpc_seq += 1;
                                        pending_rpc.insert(mid, "model/list".into());
                                        let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": mid, "method": "model/list", "params": {} }));
                                    }
                                    "model/list" => {
                                        models = parse_codex_models(&res);
                                        if current_model.is_empty() || current_model == "default" {
                                            if let Some(def) = models.iter().find(|m| m.is_default).or_else(|| models.first()) {
                                                current_model = def.id.clone();
                                                if current_effort == "default" {
                                                    if let Some(ref de) = def.default_effort {
                                                        current_effort = de.clone();
                                                    }
                                                }
                                            }
                                        }
                                        start_or_resume_thread(
                                            &mut stdin,
                                            &mut pending_rpc,
                                            &mut rpc_seq,
                                            thread_id.as_deref(),
                                            &params.cwd,
                                            &current_model,
                                            &current_tier,
                                            &current_perm,
                                        );
                                    }
                                    "thread/start" | "thread/resume" => {
                                        if let Some(tid) = res.pointer("/thread/id").and_then(Value::as_str).or_else(|| res.get("threadId").and_then(Value::as_str)) {
                                            thread_id = Some(tid.to_string());
                                        }
                                        if let Some(m) = res.get("model").and_then(Value::as_str) {
                                            if current_model.is_empty() || current_model == "default" {
                                                current_model = m.to_string();
                                            }
                                        }
                                        let opts = build_codex_options(&models, &current_model, &current_effort, &current_tier);
                                        ready = true;
                                        sink(AgentChatEvent::SessionReady {
                                            session_id: thread_id.clone().unwrap_or_default(),
                                            agent_id: "codex".into(),
                                            transport: "codex-app-server".into(),
                                            models: models.clone(),
                                            current_model: current_model.clone(),
                                            options: opts,
                                            permission_modes: codex_permission_modes(),
                                            current_permission_mode: current_perm.clone(),
                                            slash_commands: codex_slash_commands(),
                                            account_label: None,
                                        });
                                        sink(AgentChatEvent::SessionStatus { status: "ready".into(), message: None });
                                        // Flush any turn queued during startup
                                        let mid = rpc_seq;
                                        rpc_seq += 1;
                                        pending_rpc.insert(mid, "mcpServerStatus/list".into());
                                        let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": mid, "method": "mcpServerStatus/list", "params": { "threadId": thread_id, "limit": 100 } }));
                                        let sid = rpc_seq;
                                        rpc_seq += 1;
                                        pending_rpc.insert(sid, "skills/list".into());
                                        let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": sid, "method": "skills/list", "params": { "cwds": [&params.cwd] } }));
                                        for queued in queued_before_ready.drain(..) {
                                            let _ = loop_tx.send(LoopMsg::Cmd(queued));
                                        }
                                    }
                                    "skills/list" => {
                                        native_skills = super::integrations::codex_skills(&res);
                                        sink(AgentChatEvent::SkillsList { skills: native_skills.clone() });
                                    }
                                    "mcpServerStatus/list" => {
                                        sink(super::integrations::codex_status(&res));
                                    }
                                    other if other.starts_with("turn/start:") => {
                                        if let Some(ctid) = res.pointer("/turn/id").and_then(Value::as_str).or_else(|| res.get("turnId").and_then(Value::as_str)) {
                                            interrupt(&mut stdin, &mut rpc_seq, &mut pending_rpc, thread_id.as_deref(), remote.bind(ctid));
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        continue;
                    }

                    // 2) Server request (needs JSON-RPC response from us)
                    let method = v.get("method").and_then(Value::as_str).unwrap_or("");
                    let p = v.get("params").cloned().unwrap_or(Value::Null);
                    if let Some(rpc_id) = v.get("id").cloned() {
                        let req_id = format!("codex-req-{}", rpc_id);
                        match method {
                            "item/commandExecution/requestApproval" | "execCommandApproval" => {
                                if current_perm == "full" {
                                    let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": rpc_id, "result": { "decision": "accept" } }));
                                    continue;
                                }
                                let command = p.get("command").and_then(Value::as_str).map(str::to_string);
                                let cmd_cwd = p.get("cwd").and_then(Value::as_str).map(str::to_string);
                                let reason = p.get("reason").and_then(Value::as_str).map(str::to_string);
                                let title = command
                                    .as_deref()
                                    .map(|c| format!("$ {}", c.chars().take(90).collect::<String>()))
                                    .unwrap_or_else(|| "Ejecutar comando".into());
                                pending_approvals.insert(req_id.clone(), PendingCodexApproval { rpc_id, method: method.into(), questions: vec![] });
                                sink(AgentChatEvent::PermissionRequest {
                                    request_id: req_id,
                                    kind: "permission".into(),
                                    title,
                                    description: reason,
                                    tool_name: Some("commandExecution".into()),
                                    command,
                                    cwd: cmd_cwd.or_else(|| Some(params.cwd.clone())),
                                    input: Some(p),
                                    options: vec![
                                        AgentPermissionOption { id: "allow_once".into(), label: "Permitir".into(), kind: "allow_once".into() },
                                        AgentPermissionOption { id: "allow_always".into(), label: "Permitir en esta sesión".into(), kind: "allow_always".into() },
                                        AgentPermissionOption { id: "reject_once".into(), label: "Rechazar".into(), kind: "reject_once".into() },
                                    ],
                                    questions: vec![],
                                });
                                sink(AgentChatEvent::SessionStatus { status: "waiting".into(), message: None });
                            }
                            "item/fileChange/requestApproval" | "applyPatchApproval" => {
                                if current_perm == "full" || current_perm == "accept-edits" {
                                    let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": rpc_id, "result": { "decision": "accept" } }));
                                    continue;
                                }
                                let reason = p.get("reason").and_then(Value::as_str).map(str::to_string);
                                let root = p.get("grantRoot").and_then(Value::as_str).map(str::to_string);
                                pending_approvals.insert(req_id.clone(), PendingCodexApproval { rpc_id, method: method.into(), questions: vec![] });
                                sink(AgentChatEvent::PermissionRequest {
                                    request_id: req_id,
                                    kind: "permission".into(),
                                    title: root.as_ref().map(|r| format!("Modificar archivos en {r}")).unwrap_or_else(|| "Modificar archivos".into()),
                                    description: reason,
                                    tool_name: Some("fileChange".into()),
                                    command: None,
                                    cwd: root.or_else(|| Some(params.cwd.clone())),
                                    input: Some(p),
                                    options: vec![
                                        AgentPermissionOption { id: "allow_once".into(), label: "Aprobar cambios".into(), kind: "allow_once".into() },
                                        AgentPermissionOption { id: "allow_always".into(), label: "Aprobar siempre en sesión".into(), kind: "allow_always".into() },
                                        AgentPermissionOption { id: "reject_once".into(), label: "Rechazar".into(), kind: "reject_once".into() },
                                    ],
                                    questions: vec![],
                                });
                                sink(AgentChatEvent::SessionStatus { status: "waiting".into(), message: None });
                            }
                            "item/tool/requestUserInput" => {
                                let questions = parse_codex_questions(&p);
                                pending_approvals.insert(req_id.clone(), PendingCodexApproval { rpc_id, method: method.into(), questions: questions.clone() });
                                sink(AgentChatEvent::PermissionRequest {
                                    request_id: req_id,
                                    kind: "question".into(),
                                    title: "Codex necesita tu respuesta".into(),
                                    description: None,
                                    tool_name: Some("requestUserInput".into()),
                                    command: None,
                                    cwd: Some(params.cwd.clone()),
                                    input: Some(p),
                                    options: vec![],
                                    questions,
                                });
                                sink(AgentChatEvent::SessionStatus { status: "waiting".into(), message: None });
                            }
                            _ => {
                                let _ = send_json(&mut stdin, &json!({ "jsonrpc": "2.0", "id": rpc_id, "error": { "code": -32601, "message": "Method not supported" } }));
                            }
                        }
                        continue;
                    }

                    // 3) Server notifications
                    let incoming = p.pointer("/turn/id").or_else(|| p.get("turnId")).and_then(Value::as_str);
                    if incoming.is_some() && (active_ui_turn_id.is_none() || !remote.accepts(incoming)) {
                        continue;
                    }
                    let turn_id = active_ui_turn_id.clone().unwrap_or_else(|| "turn-0".into());
                    match method {
                        "turn/started" => {
                            if let Some(ctid) = p.pointer("/turn/id").and_then(Value::as_str).or_else(|| p.get("turnId").and_then(Value::as_str)) {
                                interrupt(&mut stdin, &mut rpc_seq, &mut pending_rpc, thread_id.as_deref(), remote.bind(ctid));
                            }
                        }
                        "item/started" => {
                            let item = &p["item"];
                            let item_id = item.get("id").and_then(Value::as_str).unwrap_or("item").to_string();
                            let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                            match itype {
                                "agentMessage" => {
                                    if !streamed_msg_items.contains(&item_id) {
                                        if let Some(text) = item.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                            sink(AgentChatEvent::TextDelta { turn_id, item_id, text: text.to_string() });
                                        }
                                    }
                                }
                                "commandExecution" => {
                                    let cmd_str = item.get("command").and_then(Value::as_str).unwrap_or("");
                                    let title = if cmd_str.is_empty() { "Ejecutando comando".into() } else { format!("$ {}", cmd_str.chars().take(90).collect::<String>()) };
                                    sink(AgentChatEvent::ToolStarted {
                                        turn_id,
                                        item_id: item_id.clone(),
                                        call_id: item_id,
                                        name: "commandExecution".into(),
                                        title,
                                        kind: "command".into(),
                                        input: Some(item.clone()),
                                    });
                                }
                                "fileChange" => {
                                    let title = codex_file_change_title(item);
                                    sink(AgentChatEvent::ToolStarted {
                                        turn_id,
                                        item_id: item_id.clone(),
                                        call_id: item_id,
                                        name: "fileChange".into(),
                                        title,
                                        kind: "edit".into(),
                                        input: Some(item.clone()),
                                    });
                                }
                                "mcpToolCall" => {
                                    let tool = item.get("tool").and_then(Value::as_str).unwrap_or("mcp");
                                    let server = item.get("server").and_then(Value::as_str).unwrap_or("");
                                    let title = if server.is_empty() { tool.to_string() } else { format!("{server} · {tool}") };
                                    sink(AgentChatEvent::ToolStarted {
                                        turn_id,
                                        item_id: item_id.clone(),
                                        call_id: item_id,
                                        name: tool.to_string(),
                                        title,
                                        kind: "mcp".into(),
                                        input: item.get("arguments").cloned(),
                                    });
                                }
                                "webSearch" => {
                                    let q = item.get("query").and_then(Value::as_str).unwrap_or("");
                                    sink(AgentChatEvent::ToolStarted {
                                        turn_id,
                                        item_id: item_id.clone(),
                                        call_id: item_id,
                                        name: "webSearch".into(),
                                        title: if q.is_empty() { "Buscando en la web".into() } else { format!("Buscando en la web: {q}") },
                                        kind: "web".into(),
                                        input: Some(item.clone()),
                                    });
                                }
                                _ => {}
                            }
                        }
                        "item/agentMessage/delta" => {
                            let item_id = p.get("itemId").and_then(Value::as_str).unwrap_or("msg").to_string();
                            if let Some(delta) = p.get("delta").and_then(Value::as_str) {
                                streamed_msg_items.insert(item_id.clone());
                                sink(AgentChatEvent::TextDelta { turn_id, item_id, text: delta.to_string() });
                            }
                        }
                        "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                            let item_id = p.get("itemId").and_then(Value::as_str).unwrap_or("reason").to_string();
                            if let Some(delta) = p.get("delta").and_then(Value::as_str) {
                                sink(AgentChatEvent::ThinkingDelta { turn_id, item_id, text: delta.to_string() });
                            }
                        }
                        "item/commandExecution/outputDelta" | "item/fileChange/outputDelta" => {
                            let item_id = p.get("itemId").and_then(Value::as_str).unwrap_or("tool").to_string();
                            if let Some(delta) = p.get("delta").and_then(Value::as_str) {
                                sink(AgentChatEvent::ToolDelta {
                                    turn_id,
                                    item_id: item_id.clone(),
                                    call_id: item_id,
                                    output_delta: Some(delta.to_string()),
                                    title: None,
                                });
                            }
                        }
                        "item/completed" => {
                            let item = &p["item"];
                            let item_id = item.get("id").and_then(Value::as_str).unwrap_or("item").to_string();
                            let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                            let status_str = item.get("status").and_then(Value::as_str).unwrap_or("completed");
                            let failed = status_str == "failed" || status_str == "declined" || item.get("exitCode").and_then(Value::as_i64).is_some_and(|c| c != 0);
                            match itype {
                                "agentMessage" => {
                                    if !streamed_msg_items.contains(&item_id) {
                                        if let Some(text) = item.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                            sink(AgentChatEvent::TextDelta { turn_id, item_id, text: text.to_string() });
                                        }
                                    }
                                }
                                "commandExecution" => {
                                    let out = item.get("aggregatedOutput").and_then(Value::as_str).map(|s| s.chars().take(16_000).collect());
                                    sink(AgentChatEvent::ToolCompleted {
                                        turn_id,
                                        item_id: item_id.clone(),
                                        call_id: item_id,
                                        status: if failed { "failed".into() } else { "completed".into() },
                                        output: out,
                                        diff: None,
                                        file_changes: vec![],
                                    });
                                }
                                "fileChange" => {
                                    let (diff, changes) = parse_codex_file_changes(item);
                                    sink(AgentChatEvent::ToolCompleted {
                                        turn_id,
                                        item_id: item_id.clone(),
                                        call_id: item_id,
                                        status: if failed { "failed".into() } else { "completed".into() },
                                        output: None,
                                        diff,
                                        file_changes: changes,
                                    });
                                }
                                "mcpToolCall" | "webSearch" => {
                                    let out = item.get("result").or_else(|| item.get("error")).map(|v| {
                                        if let Some(s) = v.as_str() { s.to_string() } else { v.to_string() }
                                    });
                                    sink(AgentChatEvent::ToolCompleted {
                                        turn_id,
                                        item_id: item_id.clone(),
                                        call_id: item_id,
                                        status: if failed { "failed".into() } else { "completed".into() },
                                        output: out.map(|s| s.chars().take(16_000).collect()),
                                        diff: None,
                                        file_changes: vec![],
                                    });
                                }
                                _ => {}
                            }
                        }
                        "turn/diff/updated" => {
                            if let Some(diff_text) = p.get("diff").and_then(Value::as_str) {
                                let files = split_unified_diff_files(diff_text);
                                if !files.is_empty() {
                                    sink(AgentChatEvent::DiffUpdated { turn_id, files });
                                }
                            }
                        }
                        "turn/plan/updated" => {
                            if let Some(plan) = p.get("plan").and_then(Value::as_array) {
                                let entries: Vec<AgentPlanEntry> = plan
                                    .iter()
                                    .filter_map(|e| {
                                        let title = e.get("step").or_else(|| e.get("title")).and_then(Value::as_str)?.to_string();
                                        let status = match e.get("status").and_then(Value::as_str).unwrap_or("pending") {
                                            "completed" => "completed",
                                            "inProgress" | "in_progress" => "in_progress",
                                            _ => "pending",
                                        };
                                        Some(AgentPlanEntry { title, status: status.into() })
                                    })
                                    .collect();
                                if !entries.is_empty() {
                                    sink(AgentChatEvent::PlanUpdated { turn_id, entries });
                                }
                            }
                        }
                        "thread/tokenUsage/updated" => {
                            let tu = &p["tokenUsage"];
                            let last = &tu["last"];
                            let total = &tu["total"];
                            let input = last.get("inputTokens").or_else(|| total.get("inputTokens")).and_then(Value::as_u64).unwrap_or(0);
                            let output = last.get("outputTokens").or_else(|| total.get("outputTokens")).and_then(Value::as_u64).unwrap_or(0);
                            let used = last.get("totalTokens").or_else(|| total.get("totalTokens")).and_then(Value::as_u64).unwrap_or(input + output);
                            let window = tu.get("modelContextWindow").and_then(Value::as_u64).unwrap_or(200_000);
                            if used > 0 {
                                sink(AgentChatEvent::TokenUsage { used_tokens: used, context_window: window, input_tokens: input, output_tokens: output, compact_at: None });
                            }
                        }
                        "turn/completed" => {
                            let turn_obj = &p["turn"];
                            let st = turn_obj.get("status").and_then(Value::as_str).unwrap_or("completed");
                            let err = turn_obj.pointer("/error/message").and_then(Value::as_str).map(str::to_string);
                            let status = match st {
                                "failed" => "failed",
                                "interrupted" => "cancelled",
                                _ => "completed",
                            };
                            pending_approvals.clear();
                            if let Some(ui_tid) = active_ui_turn_id.take() {
                                sink(AgentChatEvent::TurnCompleted {
                                    turn_id: ui_tid,
                                    status: status.into(),
                                    error: err,
                                    duration_ms: turn_started_at.take().map(|t| t.elapsed().as_millis() as u64),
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
                        "Codex app-server cerró la sesión.".to_string()
                    } else {
                        tail.lines().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n")
                    };
                    if let Some(ui_tid) = active_ui_turn_id.take() {
                        sink(AgentChatEvent::TurnCompleted {
                            turn_id: ui_tid,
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

fn codex_file_change_title(item: &Value) -> String {
    if let Some(changes) = item.get("changes").and_then(Value::as_array) {
        if let Some(first) = changes.first().and_then(|c| c.get("path").and_then(Value::as_str)) {
            let name = std::path::Path::new(first).file_name().and_then(|s| s.to_str()).unwrap_or(first);
            if changes.len() > 1 {
                return format!("Editando {name} (+{} más)", changes.len() - 1);
            }
            return format!("Editando {name}");
        }
    }
    "Editando archivos".into()
}

fn parse_codex_file_changes(item: &Value) -> (Option<String>, Vec<AgentFileChange>) {
    let Some(changes) = item.get("changes").and_then(Value::as_array) else {
        return (None, vec![]);
    };
    let mut out = Vec::new();
    let mut all_diff = Vec::new();
    for ch in changes {
        let Some(path) = ch.get("path").and_then(Value::as_str) else { continue };
        let diff = ch.get("diff").and_then(Value::as_str).unwrap_or("");
        let (added, removed) = count_diff_stats(diff);
        let status = ch.pointer("/kind/type").and_then(Value::as_str).unwrap_or("modified").to_string();
        if !diff.is_empty() {
            all_diff.push(diff.to_string());
        }
        out.push(AgentFileChange {
            path: path.to_string(),
            added,
            removed,
            status,
            diff: (!diff.is_empty()).then(|| diff.to_string()),
        });
    }
    let combined = (!all_diff.is_empty()).then(|| all_diff.join("\n"));
    (combined, out)
}

pub fn split_unified_diff_files(diff_text: &str) -> Vec<AgentFileChange> {
    let mut files = Vec::new();
    let mut current_path: Option<String> = None;
    let mut current_lines: Vec<&str> = Vec::new();
    let flush = |path: Option<String>, lines: &mut Vec<&str>, files: &mut Vec<AgentFileChange>| {
        if let Some(p) = path {
            let diff = lines.join("\n");
            let (added, removed) = count_diff_stats(&diff);
            files.push(AgentFileChange {
                path: p,
                added,
                removed,
                status: "modified".into(),
                diff: Some(diff),
            });
        }
        lines.clear();
    };
    for line in diff_text.lines() {
        if line.starts_with("diff --git ") {
            flush(current_path.take(), &mut current_lines, &mut files);
            if let Some(b) = line.split(" b/").nth(1) {
                current_path = Some(b.trim().to_string());
            }
            current_lines.push(line);
        } else {
            if current_path.is_none() && line.starts_with("+++ b/") {
                current_path = Some(line.trim_start_matches("+++ b/").trim().to_string());
            }
            current_lines.push(line);
        }
    }
    flush(current_path.take(), &mut current_lines, &mut files);
    files
}

fn parse_codex_questions(params: &Value) -> Vec<AgentQuestionItem> {
    params
        .get("questions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|q| {
                    let question = q.get("question").and_then(Value::as_str)?.to_string();
                    let header = q.get("id").or_else(|| q.get("header")).and_then(Value::as_str).unwrap_or("").to_string();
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
                    Some(AgentQuestionItem { question, header, multi_select: false, options })
                })
                .collect()
        })
        .unwrap_or_default()
}
