//! What makes channels hold up over time:
//! - Channel memory: facts of the channel that its members save (`channel_remember`) and every task packet lists. They
//!   are the channel's, not any bot's; the user can delete them.
//! - Automatic summary: when the messages after the last summary grow past `SUMMARY_TRIGGER` characters, the lead (or
//!   the first member) summarizes the older part in the background; packets carry the summary and the recent part.
//! - Member replies (`channel_reply`): a member answers one message of another member, which gets one turn to reply;
//!   the caller gets the answer as a follow-up, like an assignment. At most `REPLY_LIMIT` replies per request.

use super::channels::{clip, dir, read_messages, ChannelMessage};
use super::store::{now_ms, write_atomic, Memory, Paths, Profile};
use super::{parse_caller, Team};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

/// Characters of messages after the summary that start a new one
pub const SUMMARY_TRIGGER: usize = 60_000;
/// Characters of the newest messages that stay out of the summary, so the transcript keeps them whole
const KEEP_RECENT: usize = 15_000;
const REPLY_LIMIT: usize = 2;
const MAX_MEMORIES: usize = 200;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSummary {
    pub text: String,
    /// The last message it covers
    pub through: String,
    pub at: u64,
}

pub(super) fn memories(paths: &Paths, id: &str) -> Vec<Memory> {
    std::fs::read_to_string(dir(paths, id).join("memories.json")).ok().and_then(|r| serde_json::from_str(&r).ok()).unwrap_or_default()
}

fn save_memories(paths: &Paths, id: &str, list: &[Memory]) -> Result<(), String> {
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    write_atomic(&dir(paths, id).join("memories.json"), body.as_bytes())
}

pub(super) fn summary(paths: &Paths, id: &str) -> Option<ChannelSummary> {
    std::fs::read_to_string(dir(paths, id).join("summary.json")).ok().and_then(|r| serde_json::from_str(&r).ok())
}

/// The messages after the summary (all of them when there is none)
pub(super) fn after_summary(log: &[ChannelMessage], s: Option<&ChannelSummary>) -> usize {
    s.and_then(|s| log.iter().position(|m| m.id == s.through)).map(|i| i + 1).unwrap_or(0)
}

impl Team {
    pub fn channel_memories(&self, id: &str) -> Vec<Memory> {
        memories(&self.paths, id)
    }

    pub fn channel_forget(&self, id: &str, memory: &str) -> Result<(), String> {
        let mut list = memories(&self.paths, id);
        let before = list.len();
        list.retain(|m| m.id != memory);
        if list.len() == before {
            return Err("Ese recuerdo ya no está".into());
        }
        save_memories(&self.paths, id, &list)?;
        (self.emit)("team-channels-changed", Value::Null);
        Ok(())
    }

    /// `channel_remember`
    pub(super) fn tool_channel_remember(&self, caller: &str, text: &str) -> Result<String, String> {
        let task = self.caller_channel_task(caller).ok_or("Solo funciona dentro de una tarea de canal")?;
        let text = text.trim();
        if text.is_empty() || text.chars().count() > 2_000 {
            return Err("El recuerdo debe tener entre 1 y 2000 caracteres".into());
        }
        let mut list = memories(&self.paths, &task.channel_id);
        if list.iter().any(|m| m.text.eq_ignore_ascii_case(text)) {
            return Ok("Ya estaba guardado".into());
        }
        if list.len() >= MAX_MEMORIES {
            return Err("La memoria del canal está llena: pide al usuario que borre recuerdos antiguos".into());
        }
        let id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
        list.push(Memory { id: id.clone(), text: text.to_string(), at: now_ms() });
        save_memories(&self.paths, &task.channel_id, &list)?;
        (self.emit)("team-channels-changed", Value::Null);
        Ok(format!("Guardado en la memoria del canal como [{id}]"))
    }

    /// `channel_reply`
    pub(super) fn tool_channel_reply(self: &Arc<Self>, caller: &str, message: &str, text: &str) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        let task = self.caller_channel_task(caller).ok_or("Solo funciona dentro de una tarea de canal")?;
        if task.reply {
            return Err("Una respuesta no abre otra: contesta en tu mensaje".into());
        }
        let text = text.trim();
        if text.is_empty() || text.chars().count() > 4_000 {
            return Err("La respuesta debe tener entre 1 y 4000 caracteres".into());
        }
        let log = read_messages(&self.paths, &task.channel_id, 2_000);
        let target = log.iter().rev().find(|m| m.id == message || (message.len() >= 6 && m.id.starts_with(message))).cloned().ok_or("No encuentro ese mensaje: usa el id de channel_history")?;
        let (_, members) = self.roster(&task.channel_id)?;
        if target.kind != "message" || target.author == agent || !members.iter().any(|(id, _)| *id == target.author) {
            return Err("Solo puedes responder a un mensaje de otro miembro del canal".into());
        }
        // all the replies that grew from the same request of the user
        let mut root = task.clone();
        while let Some(p) = root.parent.clone().and_then(|p| self.find_task(&p)) {
            root = p;
        }
        let used = self.channel_tasks(&task.channel_id).iter().filter(|t| t.reply && t.created_at >= root.created_at && t.request_root == root.id).count();
        if used >= REPLY_LIMIT {
            return Err("Ya hubo suficientes réplicas en esta petición: termina con lo que tienes".into());
        }
        let mut m = ChannelMessage::new(&task.channel_id, agent, "message", text);
        m.reply_to = Some(target.id.clone());
        self.post(&m);
        self.start_tasks(&task.channel_id, &m, &[target.author.clone()], agent, Some(&task.id));
        let created = self.channel_tasks(&task.channel_id).into_iter().find(|t| t.request == m.id).map(|t| t.id);
        if let Some(id) = created {
            let root_id = root.id.clone();
            self.update_task(&id, |t| {
                t.reply = true;
                t.request_root = root_id;
            });
        }
        let name = members.iter().find(|(id, _)| *id == target.author).map(|(_, n)| n.clone()).unwrap_or_default();
        Ok(format!("Respondido. {name} contestará y su respuesta te llegará como continuación: termina tu turno ahora."))
    }

    /// Starts a background summary of a long channel, unless one is running.
    pub(super) fn channel_maybe_summarize(self: &Arc<Self>, id: &str) {
        let log = read_messages(&self.paths, id, 5_000);
        let prev = summary(&self.paths, id);
        let rest: Vec<&ChannelMessage> = log[after_summary(&log, prev.as_ref())..].iter().filter(|m| m.kind != "note").collect();
        let total: usize = rest.iter().map(|m| m.text.chars().count()).sum();
        if total < SUMMARY_TRIGGER {
            return;
        }
        if !self.data.lock().summarizing.insert(id.to_string()) {
            return;
        }
        // the newest part stays whole in the transcript
        let mut kept = 0;
        let mut cut = rest.len();
        while cut > 0 && kept < KEEP_RECENT {
            cut -= 1;
            kept += rest[cut].text.chars().count();
        }
        let older: Vec<ChannelMessage> = rest[..cut].iter().map(|m| (*m).clone()).collect();
        let team = self.clone();
        let id = id.to_string();
        std::thread::spawn(move || {
            let r = team.summarize(&id, prev, &older);
            team.data.lock().summarizing.remove(&id);
            if r.is_ok() {
                (team.emit)("team-channels-changed", Value::Null);
            }
        });
    }

    fn summarize(&self, id: &str, prev: Option<ChannelSummary>, older: &[ChannelMessage]) -> Result<(), String> {
        let Some(last) = older.last() else { return Ok(()) };
        let (c, profiles) = {
            let d = self.data.lock();
            let c = d.channels.iter().find(|c| c.id == id).cloned().ok_or("Ese canal ya no existe")?;
            let p: Vec<Profile> = c.members.iter().filter_map(|m| d.profiles.iter().find(|p| &p.id == m).cloned()).collect();
            (c, p)
        };
        let who = profiles.iter().find(|p| Some(&p.id) == c.lead.as_ref()).or_else(|| profiles.first()).cloned().ok_or("El canal no tiene miembros")?;
        let name = |a: &str| if a == "user" { "the user".to_string() } else { profiles.iter().find(|p| p.id == a).map(|p| p.name.clone()).unwrap_or_else(|| a.to_string()) };
        let mut msgs = String::new();
        for m in older {
            msgs.push_str(&format!("{}: {}\n\n", name(&m.author), clip(m.text.trim(), 3_000)));
        }
        let prompt = format!(
            "Summarize the earlier part of the Maquina channel \"{}\" for its members. Do not answer anything and do not use tools. \
             Keep the decisions, agreed facts, open questions, who is doing what, and important names, numbers and files. Add nothing \
             new. At most 600 words, in the language of the conversation.\n\nPrevious summary:\n{}\n\nMessages after it:\n{}",
            c.name,
            prev.as_ref().map(|s| s.text.as_str()).unwrap_or("(none)"),
            clip(&msgs, 120_000)
        );
        let text = self.oneshot(&who, prompt)?;
        let s = ChannelSummary { text: clip(text.trim(), 8_000), through: last.id.clone(), at: now_ms() };
        let body = serde_json::to_string_pretty(&s).map_err(|e| e.to_string())?;
        write_atomic(&dir(&self.paths, id).join("summary.json"), body.as_bytes())
    }

    pub(super) fn channel_extra_tool_defs() -> Vec<Value> {
        vec![
            json!({ "name": "channel_remember", "description": "Inside a channel task: saves a fact, decision or preference of THIS channel to the channel's memory, which every member sees in each task. Use memory_save for what is only yours.", "inputSchema": { "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"], "additionalProperties": false } }),
            json!({ "name": "channel_reply", "description": "Inside a channel task: replies to one message of another member (its id from the transcript or channel_history). They get one turn to answer and their answer comes back to you as a follow-up; end your turn after replying. At most two replies per request.", "inputSchema": { "type": "object", "properties": { "message_id": { "type": "string" }, "text": { "type": "string" } }, "required": ["message_id", "text"], "additionalProperties": false } }),
        ]
    }
}
