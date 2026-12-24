//! The MCP tools an agent gets on top of the workspace ones: the team roster, messages to teammates, questions and
//! approvals for the user, and its own memories. `mcp.rs` routes calls here when the caller is an agent.

use super::store::{self, now_ms, Memory, Message, MsgKind};
use super::{lane, parse_caller, Pending, RequestView, Team, MAX_DEPTH};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use std::time::Duration;

/// How long a question or an approval waits for the user before giving up.
const USER_WAIT: Duration = Duration::from_secs(30 * 60);
/// Open side threads an agent may have started itself
const MAX_AGENT_TASKS: usize = 8;
const MAX_MEMORIES: usize = 300;
const MAX_MEMORY_CHARS: usize = 2_000;
const MAX_MESSAGE_CHARS: usize = 60_000;

fn text(t: impl Into<String>) -> Value {
    json!({ "content": [{ "type": "text", "text": t.into() }], "isError": false })
}

fn error(t: impl Into<String>) -> Value {
    json!({ "content": [{ "type": "text", "text": t.into() }], "isError": true })
}

pub fn tool_defs() -> Value {
    let mut defs = base_defs();
    if let Some(list) = defs.as_array_mut() {
        list.push(Team::update_instructions_def());
        list.extend(Team::file_tool_defs());
        list.extend(Team::view_tool_defs());
        list.extend(Team::market_tool_defs());
        list.extend(Team::web_read_tool_defs());
        list.extend(Team::extension_tool_defs());
        list.extend(Team::table_tool_defs());
        list.extend(Team::browser_tool_defs());
        list.extend(Team::wallet_tool_defs());
        list.extend(Team::computer_tool_defs());
        list.extend(Team::admin_tool_defs());
        list.extend(Team::agent_creation_tool_defs());
        list.extend(Team::channel_extra_tool_defs());
    }
    defs
}

fn base_defs() -> Value {
    json!([
        {
            "name": "team_members",
            "description": "Lists the agents of the team: id, name, role, which CLI they run on and whether they are idle, working or waiting for the user.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "team_send",
            "description": "Sends a message to a teammate. Write it so it stands alone: goal, context, limits and what a finished result looks like. With expects_reply true (default) end your turn after sending: their final answer arrives later as a new message.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Teammate id from team_members" },
                    "text": { "type": "string" },
                    "expects_reply": { "type": "boolean", "description": "Deliver their final answer back to you (default true)" }
                },
                "required": ["to", "text"],
                "additionalProperties": false
            }
        },
        {
            "name": "user_ask",
            "description": "Asks the user a question in Maquina and waits for the answer. Only for decisions that are genuinely the user's. Give 2-4 short options when you can; the user may still write their own answer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": { "type": "string" },
                    "options": { "type": "array", "items": { "type": "string" }, "maxItems": 6 }
                },
                "required": ["question"],
                "additionalProperties": false
            }
        },
        {
            "name": "permission_check",
            "description": "Used by the CLI itself to ask the user whether a tool call may run. Do not call it directly.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tool_name": { "type": "string" },
                    "input": { "type": "object" },
                    "tool_use_id": { "type": "string" }
                },
                "required": ["tool_name"]
            }
        },
        {
            "name": "start_task",
            "description": "Starts a side thread of your own for a separate piece of work: it runs beside this conversation, with its own context, and the user sees it as a tab. Write the brief so it stands alone. Side threads share your folder and nothing locks files, so give each one separate files. Not available inside a channel.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Short title for the tab" },
                    "text": { "type": "string", "description": "The complete brief of the work" }
                },
                "required": ["text"],
                "additionalProperties": false
            }
        },
        {
            "name": "list_channels",
            "description": "Lists the open channels: shared chats where several teammates work on requests with the user. Each has a purpose, members and a lead.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "send_to_channel",
            "description": "Posts a complete request in a channel, as you. Its members answer there (the ones you name in `to`, or the ones the channel's lead picks). Not available inside a channel: there use channel_assign.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel": { "type": "string", "description": "Channel id or name from list_channels" },
                    "text": { "type": "string" },
                    "to": { "type": "array", "items": { "type": "string" }, "description": "Optional member ids that should answer" }
                },
                "required": ["channel", "text"],
                "additionalProperties": false
            }
        },
        {
            "name": "channel_history",
            "description": "Inside a channel task: the channel's messages, newest last, beyond the recent ones your assignment shows.",
            "inputSchema": {
                "type": "object",
                "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 200 } },
                "additionalProperties": false
            }
        },
        {
            "name": "channel_assign",
            "description": "Inside a channel task: gives part of your task to another member of the channel. The request is posted in the channel; their answer is posted there too and comes back to you as a follow-up of your task. End your turn after assigning.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Member id or name" },
                    "text": { "type": "string", "description": "What they should do, written so it stands alone" }
                },
                "required": ["to", "text"],
                "additionalProperties": false
            }
        },
        {
            "name": "list_routines",
            "description": "Lists the routines (scheduled instructions) of an agent: you, or the teammate in agentId. Shows schedule, next run and last result.",
            "inputSchema": {
                "type": "object",
                "properties": { "agentId": { "type": "string" } },
                "additionalProperties": false
            }
        },
        {
            "name": "create_routine",
            "description": "Creates a routine: an instruction that runs on a schedule for you (or the teammate in agentId). Only when the user asks for it. Each run starts a new session that reads your recent conversation. Schedules: {\"kind\":\"once\",\"at\":<ms epoch>}, {\"kind\":\"interval\",\"minutes\":N} (5 or more), {\"kind\":\"daily\",\"time\":\"HH:MM\",\"days\":[0-6, Monday=0; empty = every day]}, {\"kind\":\"cron\",\"expr\":\"m h dom mon dow\"}. Local time.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "instruction": { "type": "string", "description": "What to do on each run, written so it stands alone" },
                    "schedule": { "type": "object" },
                    "runIn": { "type": "string", "enum": ["chat", "thread"], "description": "chat (default): your own chat; thread: a thread of the routine" },
                    "agentId": { "type": "string" }
                },
                "required": ["name", "instruction", "schedule"],
                "additionalProperties": false
            }
        },
        {
            "name": "update_routine",
            "description": "Changes a routine: any of name, instruction, schedule, runIn, paused.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "name": { "type": "string" },
                    "instruction": { "type": "string" },
                    "schedule": { "type": "object" },
                    "runIn": { "type": "string", "enum": ["chat", "thread"] },
                    "paused": { "type": "boolean" }
                },
                "required": ["id"],
                "additionalProperties": false
            }
        },
        {
            "name": "delete_routine",
            "description": "Deletes a routine of an agent. Only when the user asks for it.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"],
                "additionalProperties": false
            }
        },
        {
            "name": "routine_no_update",
            "description": "During a routine run: there is nothing worth reporting this time. The run's answer stays folded and does not notify the user.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "routine_report_failure",
            "description": "During a routine run: the task could not be done. Give a short reason; your answer still reaches the user.",
            "inputSchema": {
                "type": "object",
                "properties": { "reason": { "type": "string" } },
                "required": ["reason"],
                "additionalProperties": false
            }
        },
        {
            "name": "memory_save",
            "description": "Saves a durable fact, preference or decision. Recent memories are included within your instruction context budget; retrieve other relevant memories with memory_search.",
            "inputSchema": {
                "type": "object",
                "properties": { "text": { "type": "string" } },
                "required": ["text"],
                "additionalProperties": false
            }
        },
        {
            "name": "memory_search",
            "description": "Finds saved memories containing all the words of the query; an empty query lists them all.",
            "inputSchema": {
                "type": "object",
                "properties": { "query": { "type": "string" } },
                "additionalProperties": false
            }
        },
        {
            "name": "memory_forget",
            "description": "Deletes a saved memory by its id.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"],
                "additionalProperties": false
            }
        }
    ])
}

impl Team {
    /// Runs one of the team tools for `caller` ("agent/thread", or a bare agent id for its main thread); `None` when
    /// `name` is not a team tool.
    pub fn call_tool(self: &Arc<Self>, caller: &str, name: &str, args: &Value) -> Option<Value> {
        let mut out = self.run_tool(caller, name, args)?;
        // what the user sent into this turn reaches the bot with its next tool result
        if name != "permission_check" {
            self.attach_steers(caller, &mut out);
        }
        Some(out)
    }

    fn run_tool(self: &Arc<Self>, caller: &str, name: &str, args: &Value) -> Option<Value> {
        let (agent, thread) = parse_caller(caller);
        let s = |k: &str| args.get(k).and_then(Value::as_str).map(str::trim).unwrap_or("");
        let done = |r: Result<String, String>| match r {
            Ok(t) => text(t),
            Err(e) => error(e),
        };
        Some(match name {
            "team_members" => self.tool_members(agent),
            "team_send" => self.tool_send(agent, thread, s("to"), args.get("text").and_then(Value::as_str).unwrap_or(""), args.get("expects_reply").and_then(Value::as_bool).unwrap_or(true)),
            "user_ask" => {
                let options: Vec<String> = args
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(|o| o.trim().chars().take(200).collect()).filter(|o: &String| !o.is_empty()).take(6).collect())
                    .unwrap_or_default();
                self.tool_ask(agent, thread, s("question"), options)
            }
            "permission_check" => self.tool_permission(agent, thread, s("tool_name"), args.get("input").cloned().unwrap_or_else(|| json!({}))),
            "start_task" => done(self.tool_start_task(agent, thread, s("title"), args.get("text").and_then(Value::as_str).unwrap_or(""))),
            "list_channels" => text(serde_json::to_string_pretty(&self.tool_list_channels()).unwrap_or_default()),
            "send_to_channel" => {
                let to: Vec<String> = args.get("to").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
                done(self.tool_send_to_channel(caller, s("channel"), args.get("text").and_then(Value::as_str).unwrap_or(""), to))
            }
            "channel_history" => done(self.tool_channel_history(caller, args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize)),
            "channel_assign" => done(self.tool_channel_assign(caller, s("to"), args.get("text").and_then(Value::as_str).unwrap_or(""))),
            "list_routines" => text(serde_json::to_string_pretty(&self.tool_list_routines(caller, args.get("agentId").and_then(Value::as_str))).unwrap_or_default()),
            "create_routine" => done(self.tool_save_routine(caller, args, false)),
            "update_routine" => done(self.tool_save_routine(caller, args, true)),
            "delete_routine" => {
                let id = s("id");
                let agent_routine = self.data.lock().routines.list.iter().any(|r| r.id == id && r.owner_kind == "agent");
                if !agent_routine {
                    error("No hay ninguna rutina de bot con ese id")
                } else {
                    done(self.routine_delete(id).map(|_| "Rutina borrada".to_string()))
                }
            }
            "routine_no_update" => done(self.tool_routine_no_update(caller)),
            "routine_report_failure" => done(self.tool_routine_report_failure(caller, s("reason"))),
            "channel_remember" => done(self.tool_channel_remember(caller, s("text"))),
            "channel_reply" => done(self.tool_channel_reply(caller, s("message_id"), args.get("text").and_then(Value::as_str).unwrap_or(""))),
            "interrupt_agent" => done(self.tool_interrupt_agent(caller, s("agent"), s("reason"))),
            "create_channel" => done(self.tool_create_channel(caller, args)),
            "create_agent" => done(self.tool_create_agent(caller, args)),
            "list_bot_avatars" => done(self.tool_list_bot_avatars()),
            "update_channel" => done(self.tool_update_channel(caller, args)),
            n if n.starts_with("computer_") => done(self.tool_computer(caller, n, args)),
            n if n.starts_with("browser_") => done(self.tool_browser(caller, n, args)),
            "wallet_payment" => done(self.tool_wallet_payment(caller,args).map(|v|v.to_string())),
            "wallet_shop" => done(self.tool_wallet_shop(caller,args).map(|v|v.to_string())),
            "vault_list" => {
                let items = self.vault_list();
                done(Ok(if items.is_empty() {
                    "La bóveda está vacía: pide al usuario que guarde contraseñas o tarjetas en Bots > Bóveda.".to_string()
                } else {
                    format!(
                        "Guardado en la bóveda (accesos: browser_sign_in; tarjetas: browser_fill_card; billeteras: wallet_payment + browser_fill_wallet, o wallet_shop para Shop/UCP). La conexión real se autoriza en Bots > Bóveda; guardar un correo no autoriza una compra:\n{}",
                        items
                            .iter()
                            .map(|i| {
                                if i.kind == "card" {
                                    format!("- tarjeta •••• {} · titular {} · vence {}{}", i.last4, i.username, i.expiry, if i.name != format!("Tarjeta •••• {}", i.last4) { format!(" («{}»)", i.name) } else { String::new() })
                                } else if let Some((provider, _)) = super::vault::wallet_provider(&i.kind) {
                                    format!("- billetera {provider} · cuenta {} («{}»). Usa wallet_payment y browser_fill_wallet para una compra en navegador, o wallet_shop para Shop/UCP. El proveedor verifica la sesión; si falta, el usuario debe pulsar Conectar en Bóveda. Esta entrada no autoriza una compra. Para una verificación adicional del comercio usa browser_takeover; no pidas códigos en el chat.", i.username, i.name)
                                } else {
                                    format!(
                                        "- {} · usuario {}{}{}",
                                        i.host,
                                        i.username,
                                        if i.name != i.host { format!(" («{}»)", i.name) } else { String::new() },
                                        if i.has_totp { " · con 2FA" } else { "" }
                                    )
                                }
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    )
                }))
            }
            n if n.starts_with("table_") => done(self.tool_table(caller, n, args)),
            "mcp_list" => done(self.tool_mcp_list(caller)),
            "mcp_add" => done(self.tool_mcp_add(caller, args)),
            "mcp_remove" => done(self.tool_mcp_remove(caller, s("name"))),
            "skill_list" => done(self.tool_skill_list(caller)),
            "skill_save" => done(self.tool_skill_save(caller, args)),
            "skill_remove" => done(self.tool_skill_remove(caller, s("name"))),
            "show_view" => done(self.tool_show_view(caller, s("title"), s("html"), s("path"))),
            "market_quote" => done(self.tool_market_quote(caller, s("query"), s("symbol"))),
            "web_read" => done(self.tool_web_read(s("url"))),
            "web_read_many" => {
                let urls: Vec<String> = args
                    .get("urls")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(|u| u.trim().to_string()).filter(|u| !u.is_empty()).collect())
                    .unwrap_or_default();
                done(self.tool_web_read_many(&urls))
            }
            "attach_file" => done(self.tool_attach_file(caller, s("path"))),
            "send_file" => done(self.tool_send_file(caller, s("to"), s("path"), args.get("text").and_then(Value::as_str).unwrap_or(""))),
            "update_instructions" => done(self.tool_update_instructions(caller, args.get("instructions").and_then(Value::as_str).unwrap_or(""))),
            "memory_save" => self.tool_remember(agent, s("text")),
            "memory_search" => self.tool_search(agent, s("query")),
            "memory_forget" => match self.forget(agent, s("id")) {
                Ok(()) => text("Olvidado"),
                Err(e) => error(e),
            },
            _ => return None,
        })
    }

    fn tool_members(&self, agent: &str) -> Value {
        let d = self.data.lock();
        let list: Vec<Value> = d
            .profiles
            .iter()
            .map(|p| {
                let desc: String = p.description.chars().take(300).collect();
                json!({
                    "id": p.id,
                    "name": p.name,
                    "title": p.title,
                    "description": desc,
                    "cli": p.cli,
                    "status": Self::status_of(&d, &p.id),
                    "queuedMessages": d.queues.get(&p.id).map(|q| q.iter().filter(|m| m.channel_task.is_none()).count()).unwrap_or(0),
                    "you": p.id == agent,
                })
            })
            .collect();
        text(serde_json::to_string_pretty(&list).unwrap_or_default())
    }

    fn tool_start_task(self: &Arc<Self>, agent: &str, thread: &str, title: &str, body: &str) -> Result<String, String> {
        let body = body.trim();
        if body.is_empty() {
            return Err("Falta el encargo del hilo".into());
        }
        if body.chars().count() > MAX_MESSAGE_CHARS {
            return Err(format!("El encargo supera {MAX_MESSAGE_CHARS} caracteres"));
        }
        if thread.starts_with("c-") {
            return Err("Dentro de un canal no se abren hilos: usa channel_assign".into());
        }
        let started = {
            let d = self.data.lock();
            d.threads.get(agent).map(|l| l.iter().filter(|t| t.kind == "task" && !t.archived && t.started_by == agent).count()).unwrap_or(0)
        };
        if started >= MAX_AGENT_TASKS {
            return Err(format!("Ya tienes {MAX_AGENT_TASKS} hilos abiertos que empezaste tú; espera a que el usuario archive alguno"));
        }
        let title = if title.is_empty() { store::auto_title(body) } else { title.chars().take(80).collect() };
        let t = self.create_thread(agent, &title, agent, None)?;
        self.deliver(Message::new(agent, agent, agent, MsgKind::In, body).in_thread(&t.id))?;
        self.changed();
        Ok(format!("Hilo «{title}» (`{}`) empezado. Corre aparte; su resultado queda en ese hilo para el usuario.", t.id))
    }

    fn tool_send(self: &Arc<Self>, agent: &str, thread: &str, to: &str, body: &str, expects_reply: bool) -> Value {
        if thread.starts_with("c-") {
            return error("Dentro de un canal usa channel_assign para pedir algo a otro miembro");
        }
        let body = body.trim();
        if body.is_empty() {
            return error("El mensaje está vacío");
        }
        if body.chars().count() > MAX_MESSAGE_CHARS {
            return error(format!("El mensaje supera {MAX_MESSAGE_CHARS} caracteres; resume o deja el detalle en un archivo"));
        }
        let (target, target_name, busy, depth) = {
            let d = self.data.lock();
            // accept the id or, as a convenience, the exact name
            let Some(t) = d.profiles.iter().find(|p| p.id == to).or_else(|| d.profiles.iter().find(|p| p.name.eq_ignore_ascii_case(to))) else {
                return error(format!("No hay ningún compañero «{to}». Usa team_members para ver los ids."));
            };
            if t.id == agent {
                return error("No puedes enviarte un mensaje a ti mismo");
            }
            let depth = d.working.get(&lane(agent, thread)).map(|m| m.depth + 1).unwrap_or(1);
            (t.id.clone(), t.name.clone(), Self::status_of(&d, &t.id) != "idle", depth)
        };
        if depth > MAX_DEPTH {
            return error("Demasiados pasos de delegación encadenados para este encargo; termina con lo que tienes y explica qué falta");
        }
        let mut sent = Message::new(agent, agent, &target, MsgKind::Sent, body).in_thread(thread);
        sent.expects_reply = expects_reply;
        sent.depth = depth;
        self.log(&sent);

        let mut incoming = Message::new(&target, agent, &target, MsgKind::In, body);
        incoming.expects_reply = expects_reply;
        incoming.depth = depth;
        incoming.reply_thread = thread.to_string();
        if let Err(e) = self.deliver(incoming) {
            return error(e);
        }
        let queue = if busy { " Está ocupado: lo atenderá en cuanto termine lo actual." } else { "" };
        if expects_reply {
            text(format!("Entregado a {target_name} (`{target}`).{queue} Su respuesta llegará como un mensaje nuevo en otro turno: termina tu turno ahora, sin esperar ni consultar."))
        } else {
            text(format!("Entregado a {target_name} (`{target}`).{queue} No se espera respuesta."))
        }
    }

    /// Opens a request in the UI and blocks until the user answers, the agent is stopped or the wait runs out.
    pub(super) fn wait_for_user(&self, view: RequestView) -> Result<Value, &'static str> {
        let (tx, rx) = mpsc::channel();
        let id = view.id.clone();
        let payload = serde_json::to_value(&view).unwrap_or(Value::Null);
        // Register before notifying the UI: it can answer immediately after receiving this event.
        let asked = view.clone();
        self.data.lock().requests.push(Pending { view, tx });
        (self.emit)("team-request", payload);
        // a conversation that comes from Telegram is asked there too
        self.messaging_request(&asked);
        self.changed();
        let answer = rx.recv_timeout(USER_WAIT);
        let still_open = {
            let mut d = self.data.lock();
            let before = d.requests.len();
            d.requests.retain(|r| r.view.id != id);
            before != d.requests.len()
        };
        if still_open {
            (self.emit)("team-request-done", json!({ "id": id }));
            self.changed();
        }
        match answer {
            Ok(v) => Ok(v),
            Err(mpsc::RecvTimeoutError::Timeout) => Err("timeout"),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("cancelled"),
        }
    }

    pub(super) fn new_request(agent: &str, thread: &str, kind: &'static str, question: String, options: Vec<String>, tool: Option<String>, input: Option<Value>) -> RequestView {
        RequestView {
            id: uuid::Uuid::new_v4().simple().to_string(),
            agent_id: agent.into(),
            thread: thread.into(),
            kind,
            question,
            options,
            tool,
            input,
            at: now_ms(),
        }
    }

    fn tool_ask(&self, agent: &str, thread: &str, question: &str, options: Vec<String>) -> Value {
        if question.is_empty() {
            return error("Falta la pregunta");
        }
        let view = Self::new_request(agent, thread, "ask", question.chars().take(4_000).collect(), options, None, None);
        match self.wait_for_user(view) {
            Ok(v) => {
                let answer = v.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
                if answer.is_empty() {
                    text("El usuario cerró la pregunta sin responder")
                } else {
                    text(format!("El usuario respondió: {answer}"))
                }
            }
            Err("timeout") => text("El usuario no respondió a tiempo. Sigue con lo que no dependa de esa decisión o termina explicando qué falta."),
            Err(_) => text("La pregunta se canceló (el usuario detuvo al agente)."),
        }
    }

    /// Claude Code's permission prompt: the answer must be JSON with `behavior`.
    fn tool_permission(&self, agent: &str, thread: &str, tool: &str, input: Value) -> Value {
        match self.decide(agent, thread, tool, &input) {
            Ok(()) => text(json!({ "behavior": "allow", "updatedInput": input }).to_string()),
            Err(why) => text(json!({ "behavior": "deny", "message": why }).to_string()),
        }
    }

    /// Whether a tool call of an agent may run: its permission level, an "always" the user gave, or the user's answer.
    pub(super) fn approve(&self, agent: &str, thread: &str, tool: &str, input: &Value) -> bool {
        self.decide(agent, thread, tool, input).is_ok()
    }

    pub(super) fn decide(&self, agent: &str, thread: &str, tool: &str, input: &Value) -> Result<(), &'static str> {
        {
            let d = self.data.lock();
            let full = d.profiles.iter().find(|p| p.id == agent).map(|p| p.permission == "full").unwrap_or(false);
            if full || d.always_allow.get(agent).map(|s| s.contains(tool)).unwrap_or(false) {
                return Ok(());
            }
        }
        let shown = tool.strip_prefix("mcp__").map(|t| t.replace("__", " · ")).unwrap_or_else(|| tool.to_string());
        let view = Self::new_request(agent, thread, "approve", format!("Quiere usar {shown}"), vec![], Some(tool.to_string()), Some(input.clone()));
        match self.wait_for_user(view) {
            Ok(v) if v.get("allow").and_then(Value::as_bool) == Some(true) => {
                if v.get("always").and_then(Value::as_bool) == Some(true) {
                    self.data.lock().always_allow.entry(agent.to_string()).or_default().insert(tool.to_string());
                }
                Ok(())
            }
            Ok(_) => Err("El usuario no lo permitió. Busca otra forma o explica qué necesitas."),
            Err("timeout") => Err("El usuario no respondió a tiempo."),
            Err(_) => Err("Cancelado: el usuario detuvo al agente."),
        }
    }

    fn tool_remember(&self, agent: &str, body: &str) -> Value {
        match self.remember_entry(agent, body) {
            Ok((memory, true)) => text(format!("Guardado como [{}]", memory.id)),
            Ok((memory, false)) => text(format!("Ya estaba guardado como [{}]", memory.id)),
            Err(e) => error(e),
        }
    }

    /// Manual memories use the same validation and storage as the agent's memory_save tool.
    pub fn remember(&self, agent: &str, body: &str) -> Result<Memory, String> {
        self.remember_entry(agent, body).map(|(memory, _)| memory)
    }

    fn remember_entry(&self, agent: &str, body: &str) -> Result<(Memory, bool), String> {
        let body = body.trim();
        if body.is_empty() {
            return Err("Falta el texto".into());
        }
        if body.chars().count() > MAX_MEMORY_CHARS {
            return Err(format!("Un recuerdo no puede superar {MAX_MEMORY_CHARS} caracteres"));
        }
        // Serialize edits from settings and parallel bot threads, including forget().
        let data = self.data.lock();
        if !data.profiles.iter().any(|p| p.id == agent) {
            return Err("No existe ese bot".into());
        }
        let mut list = self.paths.memories(agent);
        if let Some(same) = list.iter().find(|m| m.text.eq_ignore_ascii_case(body)) {
            return Ok((same.clone(), false));
        }
        if list.len() >= MAX_MEMORIES {
            return Err("Memoria llena: olvida o fusiona recuerdos antiguos con memory_forget antes de guardar más".into());
        }
        let id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
        let memory = Memory { id, text: body.to_string(), at: now_ms() };
        list.push(memory.clone());
        self.paths.save_memories(agent, &list)?;
        Ok((memory, true))
    }

    fn tool_search(&self, agent: &str, query: &str) -> Value {
        let words: Vec<String> = query.to_lowercase().split_whitespace().map(str::to_string).collect();
        let found: Vec<Value> = self
            .paths
            .memories(agent)
            .into_iter()
            .filter(|m| {
                let t = m.text.to_lowercase();
                words.iter().all(|w| t.contains(w))
            })
            .map(|m| json!({ "id": m.id, "text": m.text }))
            .collect();
        if found.is_empty() {
            text("Nada guardado coincide")
        } else {
            text(serde_json::to_string_pretty(&found).unwrap_or_default())
        }
    }
}
