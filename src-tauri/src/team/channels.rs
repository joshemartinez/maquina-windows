//! Channels: shared chats where the user and several agents work on requests together.
//!
//! A channel has a purpose, member agents and an optional lead. Each request of the channel goes to the members that
//! should answer it: the ones it names with a leading `@Name` (or `@todos`), the author of the message it replies to,
//! the only member, or the ones the lead picks in a short routing turn. Each picked member gets a task: one turn in its
//! channel thread (its own CLI session for this channel, which runs in its main lane), with a packet that carries the
//! channel's context. The answer of the turn is posted in the channel. A member can hand part of its task to another
//! member with `channel_assign`; the answer comes back to it as a follow-up of its task.
//!
//! Layout under `<app data>/team/`:
//! - `channels.json` — `{ version, channels: [Channel] }`
//! - `channels/<id>/messages.jsonl` — the channel's chat, append-only
//! - `channels/<id>/tasks.json` — its tasks

use super::store::{self, now_ms, write_atomic, Message, MsgKind, Paths, Profile};
use super::files::Attachment;
use super::{lane, parse_caller, Data, Team};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;

const SCHEMA_VERSION: u32 = 1;
const MAX_MEMBERS: usize = 24;
const MAX_PURPOSE: usize = 4_000;
const MAX_TEXT: usize = 60_000;
/// Characters of the channel's recent messages in a task packet
const PACKET_TRANSCRIPT: usize = 30_000;
/// An assignment this short is repeated at the end of the packet, because a long packet can bury it
const REPEAT_ASSIGNMENT: usize = 2_000;
/// Tasks a request may grow into through `channel_assign`
const MAX_ASSIGNMENTS: usize = 8;
const DEFAULT_HISTORY: usize = 300;

const CONTINUE_WORDS: [&str; 12] =
    ["continue", "continua", "continúa", "sigue", "seguir", "continuar", "resume", "go on", "keep going", "dale", "adelante", "sigue adelante"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Channel {
    pub id: String,
    pub name: String,
    /// What the channel is for and how its members work together; every task packet carries it
    pub purpose: String,
    pub members: Vec<String>,
    /// The member that routes the requests that name nobody
    pub lead: Option<String>,
    /// Archived channels keep their records and take no new messages
    pub archived: bool,
    /// Colour of the channel's icon (0-359)
    pub hue: u16,
    pub created_at: u64,
    pub updated_at: u64,
    pub read_at: u64,
    pub last_message_at: u64,
    /// Requests that named nobody while the channel had no lead; a new lead routes them
    pub waiting_lead: Vec<String>,
}

impl Default for Channel {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            purpose: String::new(),
            members: vec![],
            lead: None,
            archived: false,
            hue: 210,
            created_at: 0,
            updated_at: 0,
            read_at: 0,
            last_message_at: 0,
            waiting_lead: vec![],
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMessage {
    pub id: String,
    pub channel_id: String,
    /// "user", "maquina" or an agent id
    pub author: String,
    /// "message", "note" (an activity line: routing, a reassignment) or "error"
    pub kind: String,
    pub text: String,
    #[serde(default)]
    pub reply_to: Option<String>,
    /// The task this message answers
    #[serde(default)]
    pub task: Option<String>,
    pub at: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
}

impl ChannelMessage {
    pub(super) fn new(channel: &str, author: &str, kind: &str, text: impl Into<String>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().simple().to_string(),
            channel_id: channel.into(),
            author: author.into(),
            kind: kind.into(),
            text: text.into(),
            reply_to: None,
            task: None,
            at: now_ms(),
            attachments: vec![],
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelTask {
    pub id: String,
    pub channel_id: String,
    /// The channel message this task answers
    pub request: String,
    pub owner: String,
    /// "user" or the agent that asked for it
    pub requester: String,
    pub instruction: String,
    /// Later messages for this task (the user's "continue", a teammate's answer to an assignment)
    pub follow_ups: Vec<String>,
    /// queued, running, done, failed, stopped or cancelled
    pub status: String,
    pub reason: Option<String>,
    /// The task that assigned this one with `channel_assign`
    pub parent: Option<String>,
    /// A member's reply to another member's message (`channel_reply`)
    pub reply: bool,
    /// For a reply: the root task of the request it grew from
    pub request_root: String,
    /// The files of the request, copied to the owner when the task is sent
    pub attachments: Vec<Attachment>,
    pub created_at: u64,
    pub updated_at: u64,
}

impl Default for ChannelTask {
    fn default() -> Self {
        Self {
            id: String::new(),
            channel_id: String::new(),
            request: String::new(),
            owner: String::new(),
            requester: "user".into(),
            instruction: String::new(),
            follow_ups: vec![],
            status: "queued".into(),
            reason: None,
            parent: None,
            reply: false,
            request_root: String::new(),
            attachments: vec![],
            created_at: 0,
            updated_at: 0,
        }
    }
}

impl ChannelTask {
    pub fn open(&self) -> bool {
        self.status == "queued" || self.status == "running"
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ChannelView {
    #[serde(flatten)]
    pub channel: Channel,
    /// Members with a running or queued task here
    pub working: Vec<String>,
    /// The lead is deciding who answers a request
    pub routing: bool,
    /// Tasks stopped or failed that wait for Continue, Reassign or Cancel
    pub stopped: usize,
}

#[derive(Serialize, Deserialize)]
struct ChannelsFile {
    version: u32,
    channels: Vec<Channel>,
}

/* ---------- files ---------- */

fn channels_file(paths: &Paths) -> PathBuf {
    paths.root.join("channels.json")
}

pub(super) fn dir(paths: &Paths, id: &str) -> PathBuf {
    paths.root.join("channels").join(id)
}

fn valid_channel_id(id: &str) -> bool {
    id.starts_with("ch-") && id.len() <= 40 && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Reads the channels and their tasks. Work that was open when the app closed did not finish: it waits for the user.
pub(super) fn load(paths: &Paths, agents: &HashSet<String>) -> (Vec<Channel>, HashMap<String, Vec<ChannelTask>>) {
    let path = channels_file(paths);
    let mut channels: Vec<Channel> = match std::fs::read_to_string(&path) {
        Err(_) => vec![],
        Ok(raw) => match serde_json::from_str::<ChannelsFile>(&raw) {
            Ok(f) if f.version <= SCHEMA_VERSION => f.channels.into_iter().filter(|c| valid_channel_id(&c.id)).collect(),
            _ => {
                let _ = std::fs::rename(&path, path.with_extension(format!("json.unreadable-{}", now_ms())));
                vec![]
            }
        },
    };
    for c in &mut channels {
        c.members.retain(|m| agents.contains(m));
        if c.lead.as_ref().map(|l| !c.members.contains(l)).unwrap_or(false) {
            c.lead = None;
        }
    }
    let mut tasks = HashMap::new();
    for c in &channels {
        let mut list: Vec<ChannelTask> = std::fs::read_to_string(dir(paths, &c.id).join("tasks.json"))
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        let mut changed = false;
        for t in list.iter_mut().filter(|t| t.open()) {
            t.status = "stopped".into();
            t.reason = Some("La app se cerró mientras trabajaba en esto".into());
            changed = true;
        }
        if changed {
            let _ = save_tasks(paths, &c.id, &list);
        }
        tasks.insert(c.id.clone(), list);
    }
    (channels, tasks)
}

fn save_channels(paths: &Paths, list: &[Channel]) -> Result<(), String> {
    let body = serde_json::to_string_pretty(&ChannelsFile { version: SCHEMA_VERSION, channels: list.to_vec() }).map_err(|e| e.to_string())?;
    write_atomic(&channels_file(paths), body.as_bytes())
}

fn save_tasks(paths: &Paths, id: &str, list: &[ChannelTask]) -> Result<(), String> {
    let body = serde_json::to_string(list).map_err(|e| e.to_string())?;
    write_atomic(&dir(paths, id).join("tasks.json"), body.as_bytes())
}

fn append(paths: &Paths, m: &ChannelMessage) -> Result<(), String> {
    let d = dir(paths, &m.channel_id);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let mut line = serde_json::to_string(m).map_err(|e| e.to_string())?;
    line.push('\n');
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(d.join("messages.jsonl")).map_err(|e| e.to_string())?;
    f.write_all(line.as_bytes()).map_err(|e| e.to_string())
}

pub(super) fn read_messages(paths: &Paths, id: &str, limit: usize) -> Vec<ChannelMessage> {
    let Ok(raw) = std::fs::read_to_string(dir(paths, id).join("messages.jsonl")) else { return vec![] };
    let all: Vec<ChannelMessage> = raw.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let skip = all.len().saturating_sub(limit);
    all.into_iter().skip(skip).collect()
}

/// An agent was deleted: it leaves every channel.
pub(super) fn forget_agent(paths: &Paths, d: &mut Data, id: &str) {
    let mut changed = false;
    for c in d.channels.iter_mut().filter(|c| c.members.iter().any(|m| m == id)) {
        c.members.retain(|m| m != id);
        if c.lead.as_deref() == Some(id) {
            c.lead = None;
        }
        changed = true;
    }
    if changed {
        let _ = save_channels(paths, &d.channels);
    }
}

/* ---------- addressing ---------- */

/// Byte length of `prefix` at the start of `s`, compared without case.
fn starts_with_ci(s: &str, prefix: &str) -> Option<usize> {
    let mut it = s.char_indices();
    for p in prefix.chars() {
        let (_, c) = it.next()?;
        if !c.to_lowercase().eq(p.to_lowercase()) {
            return None;
        }
    }
    Some(it.next().map(|(i, _)| i).unwrap_or(s.len()))
}

/// The members a message names at its start: "@Ana @Luis ¿qué opináis?", "@todos …". The longest name wins, and a
/// name must end at a word boundary.
pub fn leading_address(text: &str, members: &[(String, String)]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut rest = text.trim_start();
    while let Some(after) = rest.strip_prefix('@') {
        let boundary = |n: usize| after[n..].chars().next().map(|c| !c.is_alphanumeric() && c != '_' && c != '-').unwrap_or(true);
        let everyone = ["everyone", "todos", "todas"].iter().find_map(|w| starts_with_ci(after, w).filter(|n| boundary(*n)));
        let consumed = if let Some(n) = everyone {
            out.extend(members.iter().map(|(id, _)| id.clone()));
            n
        } else {
            let best = members
                .iter()
                .flat_map(|(id, name)| [(id, name.as_str()), (id, id.as_str())])
                .filter_map(|(id, label)| starts_with_ci(after, label).filter(|n| boundary(*n)).map(|n| (id, n)))
                .max_by_key(|(_, n)| *n);
            match best {
                Some((id, n)) => {
                    out.push(id.clone());
                    n
                }
                None => break,
            }
        };
        rest = after[consumed..].trim_start_matches([',', ':', ';']).trim_start();
    }
    let mut seen = HashSet::new();
    out.retain(|id| seen.insert(id.clone()));
    out
}

fn is_continue(text: &str) -> bool {
    let t: String = text.trim().trim_end_matches(['.', '!', '?', '¡', '¿']).trim().to_lowercase();
    CONTINUE_WORDS.contains(&t.as_str())
}

pub(super) fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        text.chars().take(max).collect::<String>() + " …(recortado)"
    }
}

/// The JSON object of a routing answer: the agent ids it picked.
pub fn parse_routing(answer: &str, members: &[String]) -> Option<Vec<String>> {
    let start = answer.find('{')?;
    let end = answer.rfind('}')?;
    if end <= start {
        return None;
    }
    let v: Value = serde_json::from_str(&answer[start..=end]).ok()?;
    let ids: Vec<String> = v.get("agentIds")?.as_array()?.iter().filter_map(Value::as_str).filter(|id| members.iter().any(|m| m == id)).map(str::to_string).collect();
    let mut seen = HashSet::new();
    let ids: Vec<String> = ids.into_iter().filter(|id| seen.insert(id.clone())).collect();
    (!ids.is_empty()).then_some(ids)
}

/* ---------- the channel's work ---------- */

impl Team {
    fn channels_changed(&self) {
        (self.emit)("team-channels-changed", Value::Null);
    }

    pub(super) fn post(&self, m: &ChannelMessage) {
        let _ = append(&self.paths, m);
        {
            let mut d = self.data.lock();
            if let Some(c) = d.channels.iter_mut().find(|c| c.id == m.channel_id) {
                c.last_message_at = m.at;
                if m.author == "user" {
                    c.read_at = m.at;
                }
            }
            let _ = save_channels(&self.paths, &d.channels);
        }
        (self.emit)("team-channel-message", serde_json::to_value(m).unwrap_or(Value::Null));
    }

    fn save_channel_tasks(&self, d: &Data, channel: &str) {
        if let Some(list) = d.channel_tasks.get(channel) {
            let _ = save_tasks(&self.paths, channel, list);
        }
    }

    pub fn channels(&self) -> Vec<ChannelView> {
        let d = self.data.lock();
        d.channels
            .iter()
            .map(|c| {
                let tasks = d.channel_tasks.get(&c.id).map(|v| v.as_slice()).unwrap_or(&[]);
                let mut working: Vec<String> = tasks.iter().filter(|t| t.open()).map(|t| t.owner.clone()).collect();
                working.sort();
                working.dedup();
                ChannelView {
                    channel: c.clone(),
                    working,
                    routing: d.routing.contains(&c.id),
                    stopped: tasks.iter().filter(|t| t.status == "stopped" || t.status == "failed").count(),
                }
            })
            .collect()
    }

    pub fn channel_messages(&self, id: &str, limit: Option<usize>) -> Vec<ChannelMessage> {
        if !valid_channel_id(id) {
            return vec![];
        }
        read_messages(&self.paths, id, limit.unwrap_or(DEFAULT_HISTORY).clamp(1, 5_000))
    }

    pub fn channel_tasks(&self, id: &str) -> Vec<ChannelTask> {
        self.data.lock().channel_tasks.get(id).cloned().unwrap_or_default()
    }

    pub fn channel_read(&self, id: &str) {
        let mut d = self.data.lock();
        if let Some(c) = d.channels.iter_mut().find(|c| c.id == id) {
            c.read_at = now_ms();
            let _ = save_channels(&self.paths, &d.channels);
        }
    }

    /// Creates a channel (empty id) or saves its settings.
    pub fn channel_save(self: &Arc<Self>, draft: Channel) -> Result<ChannelView, String> {
        let name = draft.name.trim().to_string();
        if name.is_empty() || name.chars().count() > 60 {
            return Err("El nombre debe tener entre 1 y 60 caracteres".into());
        }
        let purpose = draft.purpose.trim().to_string();
        if purpose.chars().count() > MAX_PURPOSE {
            return Err(format!("El propósito supera {MAX_PURPOSE} caracteres"));
        }
        let (id, new_lead) = {
            let mut d = self.data.lock();
            let mut members: Vec<String> = vec![];
            for m in &draft.members {
                if !d.profiles.iter().any(|p| &p.id == m) {
                    return Err(format!("No existe el bot `{m}`"));
                }
                if !members.contains(m) {
                    members.push(m.clone());
                }
            }
            if members.is_empty() {
                return Err("Un canal necesita al menos un bot".into());
            }
            if members.len() > MAX_MEMBERS {
                return Err(format!("Un canal admite como mucho {MAX_MEMBERS} bots"));
            }
            let lead = draft.lead.filter(|l| !l.is_empty());
            if let Some(l) = &lead {
                if !members.contains(l) {
                    return Err("El líder debe ser miembro del canal".into());
                }
            }
            let now = now_ms();
            let existing = d.channels.iter().position(|c| !draft.id.is_empty() && c.id == draft.id);
            let (id, new_lead) = match existing {
                Some(i) => {
                    let c = &mut d.channels[i];
                    let new_lead = lead.is_some() && c.lead != lead;
                    c.name = name;
                    c.purpose = purpose;
                    c.members = members;
                    c.lead = lead;
                    c.hue = draft.hue % 360;
                    c.updated_at = now;
                    (c.id.clone(), new_lead)
                }
                None => {
                    let id = format!("ch-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
                    d.channels.push(Channel {
                        id: id.clone(),
                        name,
                        purpose,
                        members,
                        lead,
                        hue: draft.hue % 360,
                        created_at: now,
                        updated_at: now,
                        read_at: now,
                        ..Channel::default()
                    });
                    d.channel_tasks.insert(id.clone(), vec![]);
                    (id, false)
                }
            };
            save_channels(&self.paths, &d.channels)?;
            (id, new_lead)
        };
        std::fs::create_dir_all(dir(&self.paths, &id)).map_err(|e| e.to_string())?;
        self.channels_changed();
        // the requests that waited for a lead go to it now
        if new_lead {
            let waiting = {
                let mut d = self.data.lock();
                let c = d.channels.iter_mut().find(|c| c.id == id).expect("just saved");
                let w = std::mem::take(&mut c.waiting_lead);
                let _ = save_channels(&self.paths, &d.channels);
                w
            };
            let log = read_messages(&self.paths, &id, 5_000);
            for mid in waiting {
                if let Some(m) = log.iter().find(|m| m.id == mid) {
                    self.route_with_lead(&id, m.clone(), "user");
                }
            }
        }
        self.channels().into_iter().find(|c| c.channel.id == id).ok_or_else(|| "El canal ya no existe".into())
    }

    /// Archiving stops the channel's work and keeps everything; restoring opens it for new messages again.
    pub fn channel_archive(self: &Arc<Self>, id: &str, archived: bool) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            let c = d.channels.iter_mut().find(|c| c.id == id).ok_or("Ese canal ya no existe")?;
            c.archived = archived;
            c.updated_at = now_ms();
            save_channels(&self.paths, &d.channels)?;
        }
        if archived {
            let open: Vec<String> = self.channel_tasks(id).into_iter().filter(|t| t.open()).map(|t| t.id).collect();
            for t in open {
                let _ = self.channel_task_action(id, &t, "stop", None);
            }
        }
        self.channels_changed();
        Ok(())
    }

    /// Deletes an archived channel for good, with its chat and tasks.
    pub fn channel_delete(&self, id: &str) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            let c = d.channels.iter().find(|c| c.id == id).ok_or("Ese canal ya no existe")?;
            if !c.archived {
                return Err("Archiva el canal antes de borrarlo".into());
            }
            d.channels.retain(|c| c.id != id);
            d.channel_tasks.remove(id);
            save_channels(&self.paths, &d.channels)?;
        }
        if valid_channel_id(id) {
            let _ = std::fs::remove_dir_all(dir(&self.paths, id));
        }
        self.forget_routines_of(id);
        self.channels_changed();
        (self.emit)("team-routines-changed", Value::Null);
        Ok(())
    }

    /// The members of a channel that can take work, with their names.
    pub(super) fn roster(&self, id: &str) -> Result<(Channel, Vec<(String, String)>), String> {
        let d = self.data.lock();
        let c = d.channels.iter().find(|c| c.id == id).ok_or("Ese canal ya no existe")?.clone();
        let members = c.members.iter().filter_map(|m| d.profiles.iter().find(|p| &p.id == m).map(|p| (p.id.clone(), p.name.clone()))).collect();
        Ok((c, members))
    }

    /// A message of the user in a channel. `recipients` names members explicitly; otherwise the text and the channel
    /// decide who answers.
    pub fn channel_send(self: &Arc<Self>, id: &str, text: &str, recipients: Vec<String>, reply_to: Option<String>, attachments: Vec<Attachment>) -> Result<ChannelMessage, String> {
        let attachments = self.check_attachments("channel", id, attachments)?;
        let text = if text.trim().is_empty() && !attachments.is_empty() { "(archivos adjuntos)" } else { text };
        self.channel_post_request(id, "user", text, recipients, reply_to, attachments)
    }

    /// A routine of the channel posts its instruction, routed like a person's message.
    pub(super) fn channel_post_as(self: &Arc<Self>, id: &str, author: &str, text: &str) -> Result<(), String> {
        self.channel_post_request(id, author, text, vec![], None, vec![]).map(|_| ())
    }

    fn channel_post_request(
        self: &Arc<Self>,
        id: &str,
        author: &str,
        text: &str,
        recipients: Vec<String>,
        reply_to: Option<String>,
        attachments: Vec<Attachment>,
    ) -> Result<ChannelMessage, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("El mensaje está vacío".into());
        }
        if text.chars().count() > MAX_TEXT {
            return Err(format!("El mensaje supera {MAX_TEXT} caracteres"));
        }
        let (channel, members) = self.roster(id)?;
        if channel.archived {
            return Err("Este canal está archivado: restáuralo para escribir en él".into());
        }
        let mut m = ChannelMessage::new(id, author, "message", text);
        m.reply_to = reply_to.clone();
        m.attachments = attachments;
        self.post(&m);

        let ids: Vec<String> = members.iter().map(|(i, _)| i.clone()).collect();
        let explicit: Vec<String> = recipients.into_iter().filter(|r| ids.contains(r)).collect();
        let named = leading_address(text, &members);
        let owners = if !explicit.is_empty() {
            explicit
        } else if !named.is_empty() {
            named
        } else if author == "user" && is_continue(text) && self.resume_stopped(id) {
            return Ok(m);
        } else if let Some(author_of_reply) = reply_to
            .as_ref()
            .and_then(|r| read_messages(&self.paths, id, 5_000).into_iter().find(|x| &x.id == r))
            .map(|x| x.author)
            .filter(|a| ids.contains(a) && a != author)
        {
            vec![author_of_reply]
        } else if ids.len() == 1 {
            ids.clone()
        } else if channel.lead.is_some() {
            self.route_with_lead(id, m.clone(), author);
            return Ok(m);
        } else {
            {
                let mut d = self.data.lock();
                if let Some(c) = d.channels.iter_mut().find(|c| c.id == id) {
                    c.waiting_lead.push(m.id.clone());
                    let _ = save_channels(&self.paths, &d.channels);
                }
            }
            self.post(&ChannelMessage::new(
                id,
                "maquina",
                "note",
                "Nadie recibió el mensaje: este canal no tiene líder. Empieza con @Nombre (o @todos), o elige un líder en los ajustes del canal y se lo pasaré.",
            ));
            return Ok(m);
        };
        let owners: Vec<String> = owners.into_iter().filter(|o| o != author).collect();
        self.start_tasks(id, &m, &owners, author, None);
        Ok(m)
    }

    /// One task for each owner of a request, each dispatched to its owner.
    pub(super) fn start_tasks(self: &Arc<Self>, channel: &str, request: &ChannelMessage, owners: &[String], requester: &str, parent: Option<&str>) {
        let created: Vec<ChannelTask> = {
            let mut d = self.data.lock();
            let now = now_ms();
            let list = d.channel_tasks.entry(channel.to_string()).or_default();
            let created: Vec<ChannelTask> = owners
                .iter()
                .map(|o| ChannelTask {
                    id: format!("tk-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
                    channel_id: channel.to_string(),
                    request: request.id.clone(),
                    owner: o.clone(),
                    requester: requester.to_string(),
                    instruction: request.text.clone(),
                    parent: parent.map(str::to_string),
                    attachments: request.attachments.clone(),
                    created_at: now,
                    updated_at: now,
                    ..ChannelTask::default()
                })
                .collect();
            list.extend(created.iter().cloned());
            self.save_channel_tasks(&d, channel);
            created
        };
        self.channels_changed();
        for t in created {
            self.dispatch(&t);
        }
    }

    /// Sends a task to its owner as a message of the owner's channel thread.
    fn dispatch(self: &Arc<Self>, task: &ChannelTask) {
        let sent = (|| {
            let thread = self.channel_thread(&task.owner, &task.channel_id)?;
            let packet = self.packet(task)?;
            let mut msg = Message::new(&task.owner, &task.requester, &task.owner, MsgKind::In, packet).in_thread(&thread);
            msg.channel_task = Some(task.id.clone());
            msg.attachments = self.give_files(&task.owner, &task.attachments);
            self.deliver(msg)
        })();
        if let Err(e) = sent {
            self.channel_task_halted(&task.id, "failed", &e);
        }
    }

    /// The text a member's turn starts with: the channel, its members, the assignment and the recent messages.
    fn packet(&self, task: &ChannelTask) -> Result<String, String> {
        let (channel, profiles, others, stopped) = {
            let d = self.data.lock();
            let c = d.channels.iter().find(|c| c.id == task.channel_id).ok_or("Ese canal ya no existe")?.clone();
            let profiles: Vec<Profile> = c.members.iter().filter_map(|m| d.profiles.iter().find(|p| &p.id == m).cloned()).collect();
            let tasks = d.channel_tasks.get(&c.id).cloned().unwrap_or_default();
            let others: Vec<String> =
                tasks.iter().filter(|t| t.request == task.request && t.id != task.id && t.parent.is_none() && task.parent.is_none()).map(|t| t.owner.clone()).collect();
            let stopped: Vec<ChannelTask> = tasks.iter().filter(|t| t.owner == task.owner && (t.status == "stopped" || t.status == "cancelled") && t.id != task.id).rev().take(5).cloned().collect();
            (c, profiles, others, stopped)
        };
        let name = |id: &str| -> String {
            match id {
                "user" => "the user".into(),
                "maquina" => "Maquina".into(),
                _ => profiles.iter().find(|p| p.id == id).map(|p| p.name.clone()).unwrap_or_else(|| id.to_string()),
            }
        };
        let mut s = format!(
            "[Maquina · channel \"{}\" · task {}]\n\nYou are working in the Maquina channel \"{}\" (id `{}`), a shared chat between the user and several agents.\n\n",
            channel.name, task.id, channel.name, channel.id
        );
        if !channel.purpose.is_empty() {
            s.push_str(&format!("## Purpose of the channel\n\n{}\n\n", channel.purpose));
        }
        s.push_str("## Members\n\n");
        for p in &profiles {
            let role = [p.title.as_str(), p.description.as_str()].iter().filter(|t| !t.is_empty()).cloned().collect::<Vec<_>>().join(" — ");
            let mut tags = vec![];
            if channel.lead.as_deref() == Some(p.id.as_str()) {
                tags.push("lead");
            }
            if p.id == task.owner {
                tags.push("you");
            }
            let tags = if tags.is_empty() { String::new() } else { format!(" ({})", tags.join(", ")) };
            s.push_str(&format!("- `{}` **{}**{}{}\n", p.id, p.name, tags, if role.is_empty() { String::new() } else { format!(": {}", clip(&role, 300)) }));
        }
        s.push('\n');
        if !others.is_empty() {
            let names: Vec<String> = others.iter().map(|o| name(o)).collect();
            s.push_str(&format!(
                "Other members answer this same request on their own: {}. Give your own view; do not wait for theirs.\n\n",
                names.join(", ")
            ));
        }
        let assignment = {
            let mut a = String::new();
            if task.requester == "user" {
                a.push_str("From the user:\n\n");
            } else if let Some(r) = task.requester.strip_prefix("routine:") {
                let rname = self.routine_name(r).unwrap_or_else(|| r.to_string());
                a.push_str(&format!("From the channel's routine «{rname}» (a scheduled run: no person is waiting right now):\n\n"));
            } else {
                a.push_str(&format!("Request from teammate {} (`{}`), not from the user:\n\n", name(&task.requester), task.requester));
            }
            a.push_str(&task.instruction);
            for f in &task.follow_ups {
                a.push_str(&format!("\n\nFollow-up: {f}"));
            }
            a
        };
        s.push_str("## Current assignment\n\n");
        s.push_str(&assignment);
        s.push_str("\n\n");
        if !stopped.is_empty() {
            s.push_str("## Your work the user stopped or cancelled\n\n");
            for t in &stopped {
                s.push_str(&format!("- {} ({}): {}\n", t.status, t.id, clip(&t.instruction.replace('\n', " "), 200)));
            }
            s.push_str("Do not say you are still working on these.\n\n");
        }
        let mems = super::channel_extras::memories(&self.paths, &channel.id);
        if !mems.is_empty() {
            s.push_str("## Channel memory (save more with channel_remember)\n\n");
            for m in &mems {
                s.push_str(&format!("- [{}] {}\n", m.id, m.text.replace('\n', " ")));
            }
            s.push('\n');
        }
        let summary = super::channel_extras::summary(&self.paths, &channel.id);
        if let Some(sm) = &summary {
            s.push_str(&format!("## Summary of the earlier conversation\n\n{}\n\n", sm.text));
        }
        // newest messages first until the budget runs out, then back in order
        let all = read_messages(&self.paths, &channel.id, 400);
        let log = &all[super::channel_extras::after_summary(&all, summary.as_ref())..];
        let mut lines: Vec<String> = vec![];
        let mut used = 0;
        let mut left_out = 0;
        for m in log.iter().rev().filter(|m| m.id != task.request && m.kind != "note") {
            let line = format!("[{}] {}: {}", m.id.get(..8).unwrap_or(&m.id), name(&m.author), clip(m.text.trim(), 4_000));
            let n = line.chars().count() + 2;
            if used + n > PACKET_TRANSCRIPT {
                left_out += 1;
                continue;
            }
            used += n;
            lines.push(line);
        }
        lines.reverse();
        s.push_str("## Recent channel messages (oldest first)\n\n");
        if left_out > 0 {
            s.push_str(&format!("({left_out} older messages left out: read them with `channel_history`)\n\n"));
        }
        if lines.is_empty() {
            s.push_str("None yet.\n\n");
        } else {
            for l in lines {
                s.push_str(&l);
                s.push_str("\n\n");
            }
        }
        s.push_str(
            "## How to answer\n\n\
             Your final answer of this turn is posted in the channel as your reply to this assignment: write it for everyone there, \
             complete and self-contained, and lead with the result. Use `channel_history` for older messages. To give part of the work to \
             another member, use `channel_assign`: their answer is posted in the channel and comes back to you as a follow-up of this task. \
             Save facts of this channel with `channel_remember`; to ask another member about one of their messages, use \
             `channel_reply`. Here, do not use `team_send`, `start_task` or `send_to_channel`.\n",
        );
        if assignment.chars().count() <= REPEAT_ASSIGNMENT {
            s.push_str(&format!("\n## The assignment again\n\n{assignment}\n"));
        }
        Ok(s)
    }

    pub(super) fn find_task(&self, task: &str) -> Option<ChannelTask> {
        let d = self.data.lock();
        d.channel_tasks.values().flat_map(|l| l.iter()).find(|t| t.id == task).cloned()
    }

    pub(super) fn update_task(&self, task: &str, f: impl FnOnce(&mut ChannelTask)) -> Option<ChannelTask> {
        let out = {
            let mut d = self.data.lock();
            let (channel, t) = d.channel_tasks.iter_mut().find_map(|(c, l)| l.iter_mut().find(|t| t.id == task).map(|t| (c.clone(), t)))?;
            f(t);
            t.updated_at = now_ms();
            let t = t.clone();
            self.save_channel_tasks(&d, &channel);
            t
        };
        self.channels_changed();
        Some(out)
    }

    pub(super) fn channel_task_started(&self, task: &str) {
        self.update_task(task, |t| {
            t.status = "running".into();
            t.reason = None;
        });
    }

    /// A task that will not run on: stopped by the user, cancelled in the queue, or failed to start.
    pub(super) fn channel_task_halted(&self, task: &str, status: &str, reason: &str) {
        self.update_task(task, |t| {
            if t.open() {
                t.status = status.to_string();
                t.reason = Some(reason.chars().take(1_000).collect());
            }
        });
    }

    /// The turn of a channel task ended: its answer goes to the channel, and to the member that assigned it.
    pub(super) fn channel_turn_done(
        self: &Arc<Self>,
        agent: &str,
        _msg: &Message,
        task: &str,
        result: &Result<super::runner::TurnOutput, String>,
        stopped: bool,
        files: &[Attachment],
    ) {
        let Some(t) = self.find_task(task) else { return };
        let agent_name = self.names().get(agent).cloned().unwrap_or_else(|| agent.to_string());
        match result {
            Ok(out) => {
                let mut m = ChannelMessage::new(&t.channel_id, agent, "message", out.text.clone());
                m.reply_to = Some(t.request.clone());
                m.task = Some(t.id.clone());
                m.attachments = files.to_vec();
                self.post(&m);
                self.update_task(task, |x| {
                    x.status = "done".into();
                    x.reason = None;
                });
                self.channel_maybe_summarize(&t.channel_id);
                if let Some(parent) = &t.parent {
                    self.follow_up(parent, format!("Answer from {agent_name} (`{agent}`) to your assignment:\n\n{}", clip(&out.text, 20_000)));
                }
            }
            Err(e) => {
                let (status, reason) = if stopped { ("stopped", "Detenido por el usuario".to_string()) } else { ("failed", e.clone()) };
                self.update_task(task, |x| {
                    x.status = status.into();
                    x.reason = Some(reason.chars().take(1_000).collect());
                });
                if !stopped {
                    let mut m = ChannelMessage::new(&t.channel_id, agent, "error", format!("No pude terminar: {}", clip(e, 2_000)));
                    m.task = Some(t.id.clone());
                    m.reply_to = Some(t.request.clone());
                    self.post(&m);
                    if let Some(parent) = &t.parent {
                        self.follow_up(parent, format!("{agent_name} (`{agent}`) could not finish your assignment: {}", clip(e, 2_000)));
                    }
                }
            }
        }
    }

    /// Gives a task one more turn with a new message.
    fn follow_up(self: &Arc<Self>, task: &str, text: String) {
        if let Some(t) = self.update_task(task, |t| {
            t.follow_ups.push(text);
            t.status = "queued".into();
            t.reason = None;
        }) {
            self.dispatch(&t);
        }
    }

    /// "continue": the stopped root tasks of the newest request that has any (else its failed ones) run again.
    fn resume_stopped(self: &Arc<Self>, channel: &str) -> bool {
        let picked: Vec<String> = {
            let d = self.data.lock();
            let tasks = d.channel_tasks.get(channel).cloned().unwrap_or_default();
            let roots: Vec<&ChannelTask> = tasks.iter().filter(|t| t.parent.is_none()).collect();
            let newest = |status: &str| {
                roots.iter().filter(|t| t.status == status).max_by_key(|t| t.created_at).map(|t| t.request.clone()).map(|r| {
                    roots.iter().filter(|t| t.request == r && t.status == status).map(|t| t.id.clone()).collect::<Vec<_>>()
                })
            };
            newest("stopped").or_else(|| newest("failed")).unwrap_or_default()
        };
        for id in &picked {
            self.follow_up(id, "The user asks you to continue where you left off.".into());
        }
        !picked.is_empty()
    }

    /// The controls of a task: "stop", "continue", "cancel", or "reassign" to `agent`.
    pub fn channel_task_action(self: &Arc<Self>, channel: &str, task: &str, action: &str, agent: Option<&str>) -> Result<(), String> {
        let t = self.find_task(task).filter(|t| t.channel_id == channel).ok_or("Esa tarea ya no existe")?;
        let ended = t.status == "stopped" || t.status == "failed";
        match action {
            "stop" => {
                if !t.open() {
                    return Err("Esa tarea no está en marcha".into());
                }
                let thread = store::channel_thread_id(channel);
                let (queued, running) = {
                    let d = self.data.lock();
                    let queued = d.queues.get(&t.owner).and_then(|q| q.iter().find(|m| m.channel_task.as_deref() == Some(task))).map(|m| m.id.clone());
                    let running = d.working.get(&lane(&t.owner, &thread)).map(|m| m.channel_task.as_deref() == Some(task)).unwrap_or(false);
                    (queued, running)
                };
                if let Some(mid) = queued {
                    self.queue_cancel(&t.owner, &mid)?;
                } else if running {
                    self.stop(&t.owner, Some(&thread));
                }
                self.channel_task_halted(task, "stopped", "Detenido por el usuario");
                // the tasks it assigned stop with it
                let children: Vec<String> = self.channel_tasks(channel).into_iter().filter(|c| c.parent.as_deref() == Some(task) && c.open()).map(|c| c.id).collect();
                for c in children {
                    let _ = self.channel_task_action(channel, &c, "stop", None);
                }
            }
            "continue" => {
                if !ended {
                    return Err("Solo una tarea detenida o fallida puede continuar".into());
                }
                self.follow_up(task, "The user asks you to continue where you left off.".into());
            }
            "cancel" => {
                if !ended {
                    return Err("Detén la tarea antes de cancelarla".into());
                }
                let all = self.channel_tasks(channel);
                let mut ids = vec![task.to_string()];
                let mut i = 0;
                while i < ids.len() {
                    let id = ids[i].clone();
                    ids.extend(all.iter().filter(|c| c.parent.as_deref() == Some(id.as_str())).map(|c| c.id.clone()));
                    i += 1;
                }
                for id in ids {
                    self.update_task(&id, |x| {
                        if x.status != "done" {
                            x.status = "cancelled".into();
                        }
                    });
                }
            }
            "reassign" => {
                if !ended {
                    return Err("Detén la tarea antes de reasignarla".into());
                }
                let to = agent.ok_or("Falta a quién reasignarla")?;
                let (_, members) = self.roster(channel)?;
                let to_name = members.iter().find(|(id, _)| id == to).map(|(_, n)| n.clone()).ok_or("Ese bot no es miembro del canal")?;
                let from_name = self.names().get(&t.owner).cloned().unwrap_or_else(|| t.owner.clone());
                let moved = self.update_task(task, |x| {
                    x.owner = to.to_string();
                    x.status = "queued".into();
                    x.reason = None;
                });
                self.post(&ChannelMessage::new(channel, "maquina", "note", format!("Tarea reasignada de {from_name} a {to_name}")));
                if let Some(m) = moved {
                    self.dispatch(&m);
                }
            }
            other => return Err(format!("Acción desconocida: {other}")),
        }
        self.channels_changed();
        Ok(())
    }

    /// The lead decides who answers a request, in a short turn of its own with no tools and no session.
    fn route_with_lead(self: &Arc<Self>, channel: &str, request: ChannelMessage, requester: &str) {
        let team = self.clone();
        let channel = channel.to_string();
        let requester = requester.to_string();
        self.data.lock().routing.insert(channel.clone());
        self.channels_changed();
        std::thread::spawn(move || {
            let picked = team.routing_turn(&channel, &request);
            team.data.lock().routing.remove(&channel);
            let Ok((lead, members)) = team.roster(&channel).map(|(c, m)| (c.lead.unwrap_or_default(), m)) else { return };
            let (owners, note) = match picked {
                Ok(ids) => (ids, None),
                Err(e) => (vec![lead.clone()], Some(format!("No pude repartir el mensaje ({}); respondo yo.", clip(&e, 300)))),
            };
            let owners: Vec<String> = owners.into_iter().filter(|o| o != &requester && members.iter().any(|(id, _)| id == o)).collect();
            if let Some(n) = note {
                team.post(&ChannelMessage::new(&channel, &lead, "note", n));
            } else if owners.iter().any(|o| o != &lead) {
                // the routing shows, so the user can correct it
                let names: Vec<String> = owners.iter().filter_map(|o| members.iter().find(|(id, _)| id == o).map(|(_, n)| n.clone())).collect();
                team.post(&ChannelMessage::new(&channel, &lead, "note", format!("Se lo paso a {}", names.join(", "))));
            }
            team.channels_changed();
            if !owners.is_empty() {
                team.start_tasks(&channel, &request, &owners, &requester, None);
            }
        });
    }

    fn routing_turn(self: &Arc<Self>, channel: &str, request: &ChannelMessage) -> Result<Vec<String>, String> {
        let (c, profiles) = {
            let d = self.data.lock();
            let c = d.channels.iter().find(|c| c.id == channel).ok_or("Ese canal ya no existe")?.clone();
            let profiles: Vec<Profile> = c.members.iter().filter_map(|m| d.profiles.iter().find(|p| &p.id == m).cloned()).collect();
            (c, profiles)
        };
        let lead = profiles.iter().find(|p| Some(&p.id) == c.lead.as_ref()).cloned().ok_or("El canal no tiene líder")?;
        let ids: Vec<String> = profiles.iter().map(|p| p.id.clone()).collect();
        let roster: Vec<Value> = profiles.iter().map(|p| json!({ "id": p.id, "name": p.name, "title": p.title, "description": clip(&p.description, 300) })).collect();
        let recent: Vec<String> = read_messages(&self.paths, channel, 12)
            .into_iter()
            .filter(|m| m.id != request.id && m.kind == "message")
            .map(|m| format!("{}: {}", profiles.iter().find(|p| p.id == m.author).map(|p| p.name.as_str()).unwrap_or(m.author.as_str()), clip(&m.text, 600)))
            .collect();
        let prompt = format!(
            "You route one message of the Maquina channel \"{}\". Do not answer it and do not use any tool.\n\n\
             Purpose of the channel: {}\n\nMembers:\n{}\n\nRecent messages:\n{}\n\nThe new message:\n{}\n\n\
             Pick who should answer: each member whose role or area the message touches, and only those. A message in the area of one \
             member, or of no member, goes to the one member best able to answer it. A request for opinions on shared work goes to each \
             member whose area gives a different view; a message to the whole group goes to all of them.\n\n\
             Reply with only this JSON and nothing else: {{\"agentIds\": [\"id\", ...]}}",
            c.name,
            if c.purpose.is_empty() { "(none)" } else { c.purpose.as_str() },
            serde_json::to_string_pretty(&roster).unwrap_or_default(),
            if recent.is_empty() { "(none)".to_string() } else { recent.join("\n") },
            clip(&request.text, 8_000)
        );
        let answer = self.oneshot(&lead, prompt)?;
        parse_routing(&answer, &ids).ok_or_else(|| "la respuesta del líder no era válida".into())
    }

    /// One answer of a bot to one prompt, in a fresh session with no team tools (routing, summaries).
    pub(super) fn oneshot(&self, lead: &Profile, prompt: String) -> Result<String, String> {
        Ok(if lead.connection == "api" {
            let (provider, endpoint, key) = self.api_target(lead)?;
            let msgs = vec![crate::ai_ops::ChatMessage { role: "user".into(), content: prompt }];
            tauri::async_runtime::block_on(crate::ai_ops::complete(&provider, &endpoint, &key, &lead.model, msgs))?.text
        } else {
            let spec = super::runner::TurnSpec {
                profile: Profile { session_id: None, permission: "ask".into(), ..lead.clone() },
                prompt,
                handoff: String::new(),
                workspace: self.paths.workspace(&lead.id),
                state_dir: self.paths.state(&lead.id),
                // no valid token: the routing turn gets no team tools
                token: String::new(),
                mcp_port: (self.mcp_port)().unwrap_or(0),
                approver: Some(Arc::new(|_, _| false)),
            };
            self.paths.ensure_dirs(&lead.id)?;
            self.runner.run(&spec, &mut |_| {})?.text
        })
    }

    /* ---------- the agents' channel tools ---------- */

    /// The channel and task of a caller's running channel turn, if that is what it is running.
    pub(super) fn caller_channel_task(&self, caller: &str) -> Option<ChannelTask> {
        let (agent, thread) = parse_caller(caller);
        if !thread.starts_with("c-") {
            return None;
        }
        let task = self.data.lock().working.get(&lane(agent, thread))?.channel_task.clone()?;
        self.find_task(&task)
    }

    pub(super) fn tool_list_channels(&self) -> Value {
        let d = self.data.lock();
        let name = |id: &str| d.profiles.iter().find(|p| p.id == id).map(|p| p.name.clone()).unwrap_or_else(|| id.to_string());
        let list: Vec<Value> = d
            .channels
            .iter()
            .filter(|c| !c.archived)
            .map(|c| {
                json!({
                    "id": c.id,
                    "name": c.name,
                    "purpose": clip(&c.purpose, 300),
                    "lead": c.lead.as_deref().map(|l| json!({ "id": l, "name": name(l) })),
                    "members": c.members.iter().map(|m| json!({ "id": m, "name": name(m) })).collect::<Vec<_>>(),
                })
            })
            .collect();
        json!(list)
    }

    /// `send_to_channel`: an agent posts a complete request in a channel from its own chat.
    pub(super) fn tool_send_to_channel(self: &Arc<Self>, caller: &str, channel: &str, text: &str, to: Vec<String>) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        if thread.starts_with("c-") {
            return Err("Dentro de un canal usa channel_assign".into());
        }
        let id = {
            let d = self.data.lock();
            d.channels.iter().find(|c| c.id == channel || c.name.eq_ignore_ascii_case(channel)).map(|c| c.id.clone())
        }
        .ok_or_else(|| format!("No hay ningún canal «{channel}». Usa list_channels."))?;
        let me = self.names().get(agent).cloned().unwrap_or_else(|| agent.to_string());
        let body = format!("(Petición de {me}, compañero de equipo)\n\n{}", text.trim());
        self.channel_post_request(&id, agent, &body, to, None, vec![])?;
        Ok(format!("Publicado en el canal `{id}`. Sus miembros responden allí; el usuario lo ve en el canal."))
    }

    pub(super) fn tool_channel_history(&self, caller: &str, limit: usize) -> Result<String, String> {
        let task = self.caller_channel_task(caller).ok_or("Solo funciona dentro de una tarea de canal")?;
        let names = self.names();
        let log = read_messages(&self.paths, &task.channel_id, limit.clamp(1, 200));
        let mut s = String::new();
        let mut used = 0;
        for m in log.iter().rev() {
            let who = match m.author.as_str() {
                "user" => "the user".to_string(),
                a => names.get(a).cloned().unwrap_or_else(|| a.to_string()),
            };
            let line = format!("[{}] {} ({}): {}\n\n", m.id.get(..8).unwrap_or(&m.id), who, m.kind, clip(&m.text, 16_000));
            if used + line.len() > 24_000 && used > 0 {
                break;
            }
            used += line.len();
            s.insert_str(0, &line);
        }
        Ok(if s.is_empty() { "El canal no tiene mensajes".into() } else { s })
    }

    /// `channel_assign`: a member gives part of its task to another member; the answer comes back as a follow-up.
    pub(super) fn tool_channel_assign(self: &Arc<Self>, caller: &str, to: &str, text: &str) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        let task = self.caller_channel_task(caller).ok_or("Solo funciona dentro de una tarea de canal")?;
        let (_, members) = self.roster(&task.channel_id)?;
        let (to_id, to_name) = members
            .iter()
            .find(|(id, name)| id == to || name.eq_ignore_ascii_case(to))
            .cloned()
            .ok_or_else(|| format!("«{to}» no es miembro de este canal"))?;
        if to_id == agent {
            return Err("No puedes asignarte una tarea a ti mismo".into());
        }
        if text.trim().is_empty() {
            return Err("Falta qué tiene que hacer".into());
        }
        // all the tasks that grew from one request of the user
        let mut root = task.clone();
        while let Some(p) = root.parent.clone().and_then(|p| self.find_task(&p)) {
            root = p;
        }
        let grown = self.channel_tasks(&task.channel_id).iter().filter(|t| t.parent.is_some() && t.created_at >= root.created_at).count();
        if grown >= MAX_ASSIGNMENTS {
            return Err("Esta petición ya tiene demasiadas asignaciones; termina con lo que tienes".into());
        }
        let mut m = ChannelMessage::new(&task.channel_id, agent, "message", format!("@{to_name} {}", text.trim()));
        m.reply_to = Some(task.request.clone());
        self.post(&m);
        let mut assigned = m.clone();
        assigned.text = text.trim().to_string();
        self.start_tasks(&task.channel_id, &assigned, &[to_id], agent, Some(&task.id));
        Ok(format!(
            "Asignado a {to_name}. Su respuesta se publica en el canal y te llega como continuación de esta tarea: termina tu turno ahora con lo que ya tengas, sin esperar."
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn members() -> Vec<(String, String)> {
        vec![("ana-1".into(), "Ana".into()), ("ana-maria-2".into(), "Ana María".into()), ("luis-3".into(), "Luis".into())]
    }

    #[test]
    fn leading_mentions_pick_members_longest_name_first() {
        assert_eq!(leading_address("@Ana María revisa esto", &members()), vec!["ana-maria-2"]);
        assert_eq!(leading_address("@ana, @luis: ¿qué opináis?", &members()), vec!["ana-1", "luis-3"]);
        assert_eq!(leading_address("@todos mirad", &members()).len(), 3);
        assert!(leading_address("hola @Luis", &members()).is_empty(), "only a mention at the start addresses");
        assert!(leading_address("@Luisa hola", &members()).is_empty(), "a name ends at a word boundary");
        assert_eq!(leading_address("@luis-3 hola", &members()), vec!["luis-3"]);
    }

    #[test]
    fn continue_words_and_routing_answers() {
        assert!(is_continue("Sigue."));
        assert!(is_continue("continúa"));
        assert!(!is_continue("sigue con el diseño del logo"));
        let ids = vec!["a".to_string(), "b".to_string()];
        assert_eq!(parse_routing("Claro: {\"agentIds\": [\"b\", \"x\", \"b\"]}", &ids), Some(vec!["b".to_string()]));
        assert_eq!(parse_routing("{\"agentIds\": []}", &ids), None);
        assert_eq!(parse_routing("no json", &ids), None);
    }
}
