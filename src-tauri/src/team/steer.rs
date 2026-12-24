//! Steering: a message the user sends to a bot while it works, to correct its course without stopping it.
//!
//! Agent CLIs run one process per turn and take no input once started, so the message reaches the bot at the first
//! point where Maquina speaks to it: appended to the result of its next `maquina` tool call (CLI and ACP bots), or as
//! the next message of its conversation (API bots, which Maquina drives step by step). What the turn never read is
//! answered right after it, ahead of the rest of the queue. "Interrupt" stops the turn at once instead; the same
//! conversation goes on with the message, so the work done so far is not lost.

use super::store::{Message, MsgKind};
use super::{lane, parse_caller, Team};
use serde_json::{json, Value};
use std::sync::Arc;

/// `Message::steer`: sent while the bot worked; "now" when its turn was interrupted to read it
pub const SOFT: &str = "soft";
pub const NOW: &str = "now";
const MAX_PENDING: usize = 10;

/// What goes before the prompt of a turn that answers a steering message the bot did not read in time.
pub(super) fn preface(msg: &Message) -> &'static str {
    match msg.steer.as_str() {
        NOW => "[Maquina · the user interrupted your previous turn to send you this. It is the same conversation: take it \
                into account and go on with the task]\n\n",
        SOFT => "[Maquina · the user sent this while you were working on your previous turn, which ended before you read \
                 it. Take it into account; go on with the task if it is not done]\n\n",
        _ => "",
    }
}

impl Team {
    /// Sends a message into the running turn of a thread. Errors when nothing runs there (send it normally then).
    pub fn steer(self: &Arc<Self>, agent: &str, thread: &str, text: &str, now: bool) -> Result<Message, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("El mensaje está vacío".into());
        }
        let thread = if thread == "main" { "" } else { thread };
        let key = lane(agent, thread);
        let (msg, interrupt) = {
            let mut d = self.data.lock();
            let api = d.profiles.iter().find(|p| p.id == agent).map(|p| p.connection == "api").ok_or("No existe ese bot")?;
            let working = d.working.get(&key).cloned().ok_or("Ya no está trabajando en este hilo: envía el mensaje normal")?;
            if working.channel_task.is_some() || working.workflow.is_some() {
                return Err("Este turno es de un canal o de un workflow: no se puede guiar desde aquí".into());
            }
            if d.stopping.contains(&key) {
                return Err("El turno se está deteniendo".into());
            }
            if d.steers.get(&key).map(|l| l.len() >= MAX_PENDING).unwrap_or(false) {
                return Err("Ya tiene muchos mensajes sin leer; espera a que los lea".into());
            }
            // an interruption restarts the conversation with the message: only for the user's own requests
            let interrupt = now && !api && working.from == "user" && working.routine_run.is_none() && working.external.is_none();
            if now && !interrupt && !api {
                return Err("Solo se puede interrumpir un turno que empezó un mensaje tuyo; guíalo sin interrumpir".into());
            }
            let mut msg = Message::new(agent, "user", agent, MsgKind::In, text).in_thread(thread);
            msg.steer = if interrupt { NOW } else { SOFT }.into();
            d.steers.entry(key.clone()).or_default().push(msg.clone());
            if interrupt {
                d.restarting.insert(key.clone());
            }
            (msg, interrupt)
        };
        // it joins the conversation now, where the user wrote it
        self.log(&msg);
        if interrupt {
            self.interrupt_lane(agent, thread);
        }
        self.changed();
        Ok(msg)
    }

    /// The steering messages of a lane that the bot has not read yet; taken once.
    pub(super) fn take_steers(&self, key: &str) -> Vec<Message> {
        self.data.lock().steers.remove(key).unwrap_or_default()
    }

    /// The note that hands steering messages to a bot inside a tool result or a step.
    pub(super) fn steer_note(list: &[Message]) -> String {
        let body: Vec<String> = list.iter().map(|m| format!("«{}»", m.text)).collect();
        format!(
            "[Maquina · the user sent this while you were working. Take it into account from now on; it may change \
             what you are doing]\n{}",
            body.join("\n")
        )
    }

    /// Adds the unread steering messages of the caller's lane to a tool result.
    pub(super) fn attach_steers(&self, caller: &str, result: &mut Value) {
        let (agent, thread) = parse_caller(caller);
        let list = self.take_steers(&lane(agent, thread));
        if list.is_empty() {
            return;
        }
        if let Some(content) = result.get_mut("content").and_then(Value::as_array_mut) {
            content.push(json!({ "type": "text", "text": Self::steer_note(&list) }));
        }
    }

    /// After a turn: what it never read is the next thing the bot does, before the rest of its queue.
    pub(super) fn requeue_steers(&self, agent: &str, thread: &str) {
        let list = self.take_steers(&lane(agent, thread));
        if list.is_empty() {
            return;
        }
        let mut d = self.data.lock();
        let q = d.queues.entry(agent.to_string()).or_default();
        for m in list.into_iter().rev() {
            q.push_front(m);
        }
        self.persist_queue(&d, agent);
    }
}
