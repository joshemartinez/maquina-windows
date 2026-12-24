//! The small things of an agent's chat: the user's reactions (the agent hears of them at its next turn), replies that
//! quote one message, deleting messages, and the agent's own changes to its standing instructions, which the user can
//! see and undo.

use super::store::{InstructionsChange, Message, MsgKind, Reaction, REACTIONS};
use super::{lane, parse_caller, Team};
use serde_json::{json, Value};

const MAX_INSTRUCTIONS: usize = 20_000;

fn clip(text: &str, max: usize) -> String {
    let t = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.chars().count() <= max {
        t
    } else {
        t.chars().take(max).collect::<String>() + "…"
    }
}

impl Team {
    pub fn reactions(&self, agent: &str) -> Vec<Reaction> {
        self.paths.reactions(agent)
    }

    /// Adds (`on`) or takes away the user's reaction to a message of a thread.
    pub fn react(&self, agent: &str, thread: &str, message: &str, emoji: &str, on: bool) -> Result<(), String> {
        if !REACTIONS.contains(&emoji) {
            return Err("Reacción no válida".into());
        }
        if !self.paths.thread_messages(agent, thread, 5_000).iter().any(|m| m.id == message) {
            return Err("Ese mensaje ya no está".into());
        }
        let mut list = self.paths.reactions(agent);
        list.retain(|r| !(r.message == message && r.emoji == emoji));
        if on {
            list.push(Reaction { message: message.into(), thread: thread.into(), emoji: emoji.into(), at: super::store::now_ms(), reported: false });
        }
        self.paths.save_reactions(agent, &list)?;
        (self.emit)("team-reactions", json!({ "agentId": agent, "thread": thread }));
        Ok(())
    }

    /// Deletes one message from a thread's log. The CLI session keeps what it saw; the chat and later handoffs do not.
    pub fn delete_message(&self, agent: &str, thread: &str, message: &str) -> Result<(), String> {
        if self.data.lock().working.contains_key(&lane(agent, thread)) {
            return Err("Espera a que termine el turno para borrar mensajes".into());
        }
        if self.paths.remove_messages(agent, thread, |m| m.id == message)? == 0 {
            return Err("Ese mensaje ya no está".into());
        }
        let mut list = self.paths.reactions(agent);
        let before = list.len();
        list.retain(|r| r.message != message);
        if list.len() != before {
            self.paths.save_reactions(agent, &list)?;
        }
        (self.emit)("team-message-deleted", json!({ "agentId": agent, "thread": thread, "id": message }));
        Ok(())
    }

    /// What goes before a turn's prompt: the reactions the agent has not heard of, and the message the user quotes.
    pub(super) fn turn_preface(&self, agent: &str, msg: &Message) -> String {
        if msg.channel_task.is_some() {
            return String::new();
        }
        let mut lines = vec![];
        let mut list = self.paths.reactions(agent);
        let fresh: Vec<usize> = list.iter().enumerate().filter(|(_, r)| !r.reported && r.thread == msg.thread).map(|(i, _)| i).collect();
        let quoted = msg.reply_to.as_ref().filter(|_| msg.from == "user");
        if fresh.is_empty() && quoted.is_none() {
            return String::new();
        }
        let log = self.paths.thread_messages(agent, &msg.thread, 2_000);
        for i in &fresh {
            let r = &list[*i];
            if let Some(m) = log.iter().find(|m| m.id == r.message) {
                let whose = if m.from == agent { "your answer" } else { "the message" };
                lines.push(format!("[Maquina · the user reacted {} to {whose}: «{}»]", r.emoji, clip(&m.text, 160)));
            }
        }
        if !fresh.is_empty() {
            for i in fresh {
                list[i].reported = true;
            }
            let _ = self.paths.save_reactions(agent, &list);
        }
        if let Some(q) = quoted.and_then(|id| log.iter().find(|m| &m.id == id)) {
            let who = if q.from == agent { "you".to_string() } else if q.from == "user" { "the user".into() } else { q.from.clone() };
            lines.push(format!("[Maquina · the user replies to this earlier message from {who}: «{}»]", clip(&q.text, 600)));
        }
        if lines.is_empty() {
            String::new()
        } else {
            lines.join("\n") + "\n\n"
        }
    }

    /// `update_instructions`: the agent replaces its own standing instructions; a note in the chat lets the user undo it.
    pub(super) fn tool_update_instructions(&self, caller: &str, text: &str) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        let text = text.trim();
        if text.chars().count() > MAX_INSTRUCTIONS {
            return Err(format!("Las instrucciones superan {MAX_INSTRUCTIONS} caracteres"));
        }
        let before = {
            let mut d = self.data.lock();
            let p = d.profiles.iter_mut().find(|p| p.id == agent).ok_or("No existe ese agente")?;
            if p.instructions.trim() == text {
                return Ok("Tus instrucciones ya decían eso".into());
            }
            let before = std::mem::replace(&mut p.instructions, text.to_string());
            self.paths.save_profiles(&d.profiles)?;
            before
        };
        let mut note = Message::new(agent, "maquina", agent, MsgKind::Note, "Actualizó sus instrucciones").in_thread(thread);
        note.change = Some(InstructionsChange { before, after: text.to_string() });
        self.log(&note);
        self.changed();
        Ok("Instrucciones guardadas. Las leerás en cada turno desde el próximo. El usuario ve el cambio y puede deshacerlo.".into())
    }

    /// Puts back the instructions from before an agent's change, unless they changed again since.
    pub fn undo_instructions(&self, agent: &str, thread: &str, note: &str) -> Result<(), String> {
        let change = self
            .paths
            .thread_messages(agent, thread, 5_000)
            .into_iter()
            .find(|m| m.id == note)
            .and_then(|m| m.change)
            .ok_or("Ese cambio ya no está")?;
        {
            let mut d = self.data.lock();
            let p = d.profiles.iter_mut().find(|p| p.id == agent).ok_or("No existe ese agente")?;
            if p.instructions.trim() != change.after.trim() {
                return Err("Las instrucciones cambiaron después; edítalas en su perfil".into());
            }
            p.instructions = change.before.clone();
            self.paths.save_profiles(&d.profiles)?;
        }
        self.log(&Message::new(agent, "maquina", agent, MsgKind::Note, "Deshiciste el cambio de instrucciones").in_thread(thread));
        self.changed();
        Ok(())
    }

    pub(super) fn update_instructions_def() -> Value {
        json!({
            "name": "update_instructions",
            "description": "Replaces your own standing instructions (the \"user's instructions\" section of your instruction file) with the full new text. Use it when the user asks you to remember a rule for good, or to change how you work. The user sees the change and can undo it.",
            "inputSchema": {
                "type": "object",
                "properties": { "instructions": { "type": "string", "description": "The complete new instructions (not a diff)" } },
                "required": ["instructions"],
                "additionalProperties": false
            }
        })
    }
}
