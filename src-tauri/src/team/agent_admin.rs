//! Bots that manage their own work and the team's channels from the chat:
//! - `interrupt_agent`: stop the work a bot itself asked a teammate for (never the user's work, a routine's, a
//!   channel's or another bot's), and take its queued requests to that teammate back.
//! - `create_channel` / `update_channel`: make and change channels (members, lead, purpose, archive), only in a turn
//!   that a message of the user started, so text from outside (a teammate, a routine, a channel) cannot do it.

use super::channels::Channel;
use super::store::{Message, MsgKind};
use super::{lane, parse_caller, Team};
use serde_json::{json, Value};
use std::sync::Arc;

impl Team {
    /// Stops the running turn of one lane without touching what waits in its queue.
    pub(super) fn interrupt_lane(&self, agent: &str, thread: &str) -> bool {
        let pid = {
            let mut d = self.data.lock();
            let key = lane(agent, thread);
            if !d.working.contains_key(&key) {
                return false;
            }
            d.stopping.insert(key.clone());
            d.requests.retain(|r| !(r.view.agent_id == agent && r.view.thread == thread));
            d.pids.get(&key).copied()
        };
        if let Some(pid) = pid {
            crate::cli_chat::kill_tree(pid);
        }
        self.changed();
        true
    }

    /// `interrupt_agent`
    pub(super) fn tool_interrupt_agent(self: &Arc<Self>, caller: &str, target: &str, reason: &str) -> Result<String, String> {
        let (me, _) = parse_caller(caller);
        let (target, name) = {
            let d = self.data.lock();
            let t = d.profiles.iter().find(|p| p.id == target || p.name.eq_ignore_ascii_case(target)).ok_or_else(|| format!("No hay ningún compañero «{target}»"))?;
            (t.id.clone(), t.name.clone())
        };
        if target == me {
            return Err("No puedes detenerte a ti mismo: termina tu turno".into());
        }
        // only the turns and the queued requests that came from this bot
        let (lanes, queued): (Vec<String>, Vec<String>) = {
            let d = self.data.lock();
            let lanes = d
                .working
                .iter()
                .filter(|(k, m)| parse_caller(k).0 == target && m.from == me && m.channel_task.is_none() && m.workflow.is_none())
                .map(|(k, _)| parse_caller(k).1.to_string())
                .collect();
            let queued = d.queues.get(&target).map(|q| q.iter().filter(|m| m.from == me && m.channel_task.is_none()).map(|m| m.id.clone()).collect()).unwrap_or_default();
            (lanes, queued)
        };
        if lanes.is_empty() && queued.is_empty() {
            return Err(format!("{name} no está trabajando en nada que le hayas pedido tú: no puedes detener el trabajo del usuario, de una rutina ni de otro bot"));
        }
        for id in &queued {
            let _ = self.queue_cancel(&target, id);
        }
        for t in &lanes {
            self.interrupt_lane(&target, t);
        }
        // the teammate learns why, in a short turn of its own
        let me_name = self.names().get(me).cloned().unwrap_or_else(|| me.to_string());
        let why = if reason.trim().is_empty() { String::new() } else { format!(" Motivo: {}", reason.trim()) };
        let _ = self.deliver(Message::new(&target, me, &target, MsgKind::In, format!("{me_name} detuvo el encargo que te había hecho.{why} No lo continúes.")));
        Ok(format!("Detenido: {} turno(s) en marcha y {} encargo(s) en cola de {name}.", lanes.len(), queued.len()))
    }

    /// A channel change needs a turn that a message of the user started, outside channels.
    pub(super) fn person_asked(&self, caller: &str) -> Result<(), String> {
        let (agent, thread) = parse_caller(caller);
        if thread.starts_with("c-") {
            return Err("La creación y administración del equipo requiere una conversación directa con el usuario".into());
        }
        let from = self.data.lock().working.get(&lane(agent, thread)).map(|m| m.from.clone());
        match from.as_deref() {
            Some("user") => Ok(()),
            _ => Err("Solo puedes crear o administrar el equipo cuando el usuario te lo pide directamente".into()),
        }
    }

    fn resolve_members(&self, ids: &[String]) -> Result<Vec<String>, String> {
        let d = self.data.lock();
        ids.iter()
            .map(|x| d.profiles.iter().find(|p| &p.id == x || p.name.eq_ignore_ascii_case(x)).map(|p| p.id.clone()).ok_or_else(|| format!("No hay ningún bot «{x}»")))
            .collect()
    }

    /// `create_channel`
    pub(super) fn tool_create_channel(self: &Arc<Self>, caller: &str, args: &Value) -> Result<String, String> {
        self.person_asked(caller)?;
        let list = |k: &str| -> Vec<String> { args.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default() };
        let members = self.resolve_members(&list("members"))?;
        let lead = match args.get("lead").and_then(Value::as_str) {
            Some(l) => Some(self.resolve_members(&[l.to_string()])?.remove(0)),
            None => None,
        };
        let saved = self.channel_save(Channel {
            name: args.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            purpose: args.get("purpose").and_then(Value::as_str).unwrap_or("").to_string(),
            members,
            lead,
            hue: 210,
            ..Channel::default()
        })?;
        Ok(format!("Canal «{}» creado (`{}`) con {} miembros.", saved.channel.name, saved.channel.id, saved.channel.members.len()))
    }

    /// `update_channel`: name, purpose, add or remove members, lead (null clears it), archived
    pub(super) fn tool_update_channel(self: &Arc<Self>, caller: &str, args: &Value) -> Result<String, String> {
        self.person_asked(caller)?;
        let key = args.get("channel").and_then(Value::as_str).unwrap_or("");
        let mut c = {
            let d = self.data.lock();
            d.channels.iter().find(|c| c.id == key || c.name.eq_ignore_ascii_case(key)).cloned().ok_or_else(|| format!("No hay ningún canal «{key}». Usa list_channels."))?
        };
        let list = |k: &str| -> Vec<String> { args.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default() };
        if let Some(n) = args.get("name").and_then(Value::as_str) {
            c.name = n.to_string();
        }
        if let Some(p) = args.get("purpose").and_then(Value::as_str) {
            c.purpose = p.to_string();
        }
        for m in self.resolve_members(&list("add"))? {
            if !c.members.contains(&m) {
                c.members.push(m);
            }
        }
        let gone = self.resolve_members(&list("remove"))?;
        c.members.retain(|m| !gone.contains(m));
        if c.lead.as_ref().map(|l| gone.contains(l)).unwrap_or(false) {
            c.lead = None;
        }
        match args.get("lead") {
            Some(Value::Null) => c.lead = None,
            Some(Value::String(l)) => c.lead = Some(self.resolve_members(&[l.clone()])?.remove(0)),
            _ => {}
        }
        let id = c.id.clone();
        let archive = args.get("archived").and_then(Value::as_bool);
        let saved = self.channel_save(c)?;
        if let Some(a) = archive {
            self.channel_archive(&id, a)?;
        }
        Ok(format!("Canal «{}» actualizado: {} miembros{}.", saved.channel.name, saved.channel.members.len(), saved.channel.lead.as_ref().map(|l| format!(", líder `{l}`")).unwrap_or_default()))
    }

    pub(super) fn admin_tool_defs() -> Vec<Value> {
        let obj = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false });
        let ids = json!({ "type": "array", "items": { "type": "string" } });
        vec![
            json!({ "name": "interrupt_agent", "description": "Stops the work YOU asked a teammate for (its running turn and your queued requests to it), e.g. when the request is no longer needed. You cannot stop the user's work, a routine's, a channel's or another bot's.", "inputSchema": obj(json!({ "agent": { "type": "string" }, "reason": { "type": "string" } }), &["agent"]) }),
            json!({ "name": "create_channel", "description": "Creates a shared channel of several bots. Only when the user asks you for it. members: bot ids or names; lead: the member that routes messages that name nobody.", "inputSchema": obj(json!({ "name": { "type": "string" }, "purpose": { "type": "string" }, "members": ids, "lead": { "type": "string" } }), &["name", "members"]) }),
            json!({ "name": "update_channel", "description": "Changes a channel when the user asks: name, purpose, add or remove members, lead (null to clear), archived.", "inputSchema": obj(json!({ "channel": { "type": "string" }, "name": { "type": "string" }, "purpose": { "type": "string" }, "add": ids, "remove": ids, "lead": { "type": ["string", "null"] }, "archived": { "type": "boolean" } }), &["channel"]) }),
        ]
    }
}
