//! The agent team: persistent agents, each with its own profile, folder, threads and message queue. They talk to each
//! other and to the user through Maquina's MCP server (see `tools.rs`), work together in channels (`channels.rs`), and
//! the UI drives them with the `team_*` commands below.
//!
//! One message is one turn: the agent's CLI resumes the conversation of the message's thread, works, and its final
//! answer is logged. When the message came from a teammate that asked for a reply, that answer is delivered back to it
//! as a new message.
//!
//! Each agent has lanes: its main lane (its own chat and its channel work, one turn at a time) and one lane for each
//! side thread. Side threads run beside the main lane, at most `task_limit` of them at once. Messages wait in one FIFO
//! queue per agent, which is kept on disk, can be paused, and from which the user can cancel a message or move it to a
//! new thread.

pub mod acp;
pub mod api_turn;
pub mod brief;
pub mod channels;
pub mod chat;
pub mod files;
mod market;
mod market_image;
#[cfg(test)]
mod market_live_tests;
pub mod messaging;
pub mod dm;
mod dm_http;
mod dm_ingress;
mod dm_signal;
mod dm_imessage;
mod dm_wechat;
mod dm_clickclack;
mod dm_zalo;
mod dm_webhook_providers;
mod dm_irc;
mod dm_nostr;
mod dm_enterprise;
pub mod browser_tools;
mod browser_security;
pub mod computer_tools;
pub mod agent_admin;
mod agent_creation;
pub mod channel_extras;
pub mod views;
pub mod context;
pub mod calendar;
pub mod extensions;
pub mod tables;
pub mod totp;
pub mod vault;
pub mod wallets;
pub mod steer;
pub mod routines;
pub mod runner;
pub mod store;
pub mod templates;
mod web_read;
pub mod workflows;
pub(crate) mod tools;

use parking_lot::Mutex;
use runner::{Approver, Runner, TurnEvent, TurnOutput, TurnSpec};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{mpsc, Arc};
use store::{Memory, Message, MsgKind, Paths, Profile, Thread};
#[cfg(test)]
use store::DIRECTOR_ID;
use tauri::{AppHandle, Emitter, Manager, State};

/// Agent-to-agent hops allowed from one user request; stops two agents from bouncing work forever.
const MAX_DEPTH: u32 = 8;
const MAX_QUEUE: usize = 50;
const DEFAULT_LOG_LIMIT: usize = 400;
/// How long an agent that hit its usage limit goes straight to its backups
const LIMIT_COOLDOWN_MS: u64 = 30 * 60 * 1000;

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;
pub type PortFn = Arc<dyn Fn() -> Result<u16, String> + Send + Sync>;

/// The lane of one thread of one agent, also the caller identity an agent's tools see: "agent/thread".
pub fn lane(agent: &str, thread: &str) -> String {
    format!("{agent}/{}", if thread.is_empty() { "main" } else { thread })
}

/// The agent and thread of a caller (a bare agent id is its main thread).
pub fn parse_caller(caller: &str) -> (&str, &str) {
    match caller.split_once('/') {
        Some((a, "main")) => (a, ""),
        Some((a, t)) => (a, t),
        None => (caller, ""),
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgentView {
    #[serde(flatten)]
    pub profile: Profile,
    /// idle, working or waiting (for the user)
    pub status: &'static str,
    pub queued: usize,
    pub workspace: String,
    /// The threads with a running turn ("" is the main thread)
    pub running: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RequestView {
    pub id: String,
    pub agent_id: String,
    /// The thread whose turn asks ("" for the main thread)
    pub thread: String,
    /// "ask" (a question) or "approve" (a tool that needs the user's OK)
    pub kind: &'static str,
    pub question: String,
    pub options: Vec<String>,
    pub tool: Option<String>,
    pub input: Option<Value>,
    pub at: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ThreadView {
    #[serde(flatten)]
    pub thread: Thread,
    pub agent_id: String,
    /// running, waiting (for the user), queued or idle
    pub status: &'static str,
    pub queued: usize,
}

struct Pending {
    view: RequestView,
    tx: mpsc::Sender<Value>,
}

#[derive(Default)]
struct Data {
    profiles: Vec<Profile>,
    /// agent id -> its side threads and channel threads
    threads: HashMap<String, Vec<Thread>>,
    /// agent id -> the messages that wait for a turn, oldest first, of all its lanes
    queues: HashMap<String, VecDeque<Message>>,
    /// lane -> the message its running turn works on
    working: HashMap<String, Message>,
    pids: HashMap<String, u32>,
    /// token -> caller ("agent/thread"); a token lives for one turn and only in memory
    tokens: HashMap<String, String>,
    requests: Vec<Pending>,
    /// Tools the user allowed "always" for an agent, until the app closes
    always_allow: HashMap<String, HashSet<String>>,
    /// lanes whose turn the user stopped
    stopping: HashSet<String>,
    channels: Vec<channels::Channel>,
    /// channel id -> its tasks
    channel_tasks: HashMap<String, Vec<channels::ChannelTask>>,
    /// channels whose lead is deciding who answers
    routing: HashSet<String>,
    /// channels being summarized in the background
    summarizing: HashSet<String>,
    routines: routines::RoutineData,
    workflows: workflows::WorkflowData,
    /// the Telegram connection
    messaging: messaging::MessagingState,
    /// Discord and Slack
    dm: dm::DmState,
    /// lane -> the files an agent attached to the answer of its running turn
    answer_files: HashMap<String, Vec<files::Attachment>>,
    /// agent id -> until when its own CLI is skipped for its backups (it hit its usage limit)
    limited: HashMap<String, u64>,
    /// lane -> how full its conversation's context was after the last turn
    context: HashMap<String, context::ContextUse>,
    /// the shared data tables
    tables: Vec<tables::Table>,
    /// lane -> messages the user sent into its running turn that the bot has not read yet
    steers: HashMap<String, Vec<Message>>,
    /// lanes whose turn was interrupted to read a steering message (not an error, not a stop)
    restarting: HashSet<String>,
    /// The app is closing: no new turn starts
    closing: bool,
}

#[derive(Default)]
struct ApiCredentials {
    keys: HashMap<String, String>,
    connections: HashMap<String, crate::provider_catalog::Connection>,
}

pub struct Team {
    paths: Paths,
    runner: Arc<dyn Runner>,
    emit: Emit,
    mcp_port: PortFn,
    data: Mutex<Data>,
    /// provider -> API key for the bots connected by API; only in memory, sent by the UI from its settings
    creds: Mutex<ApiCredentials>,
    /// The windows the bots browse in (set by the app; none in the tests unless they put one)
    browser: Mutex<Option<Arc<dyn browser_tools::BrowserPort>>>,
    /// The screen and input for Computer Use (set by the app)
    computer: Mutex<Option<Arc<dyn computer_tools::ComputerPort>>>,
    /// Each bot's browser tabs: which exist and which one its tools act on (tab 1 is the webview it always had)
    tabs: Mutex<HashMap<String, browser_tools::BotTabs>>,
    dm_ingress: Mutex<Option<dm_ingress::Ingress>>,
    wallets: Mutex<wallets::WalletState>,
}

fn new_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

impl Team {
    pub fn new(paths: Paths, runner: Arc<dyn Runner>, emit: Emit, mcp_port: PortFn) -> Arc<Self> {
        // the team starts empty: every bot is one the user made (no built-in Director any more)
        let profiles = paths.load_profiles();
        let mut data = Data::default();
        for p in &profiles {
            let _ = paths.ensure_dirs(&p.id);
            data.threads.insert(p.id.clone(), paths.threads(&p.id));
            let queued: VecDeque<Message> = paths.queue(&p.id).into_iter().filter(|m| m.agent_id == p.id).collect();
            if !queued.is_empty() {
                data.queues.insert(p.id.clone(), queued);
            }
        }
        let ids: HashSet<String> = profiles.iter().map(|p| p.id.clone()).collect();
        let (chans, tasks) = channels::load(&paths, &ids);
        data.channels = chans;
        data.channel_tasks = tasks;
        data.routines = routines::load(&paths);
        data.messaging.settings = messaging::load(&paths);
        data.dm.settings = dm::load(&paths);
        data.workflows = workflows::load(&paths);
        data.context = context::load(&paths);
        data.tables = tables::load(&paths);
        let _ = workflows::archive_finished_threads(&paths, &mut data, None);
        // Interrupted workflows are never replayed automatically after a restart.
        for (id, queue) in &mut data.queues {
            queue.retain(|m| m.workflow.is_none());
            let _ = paths.save_queue(id, &queue.iter().cloned().collect::<Vec<_>>());
        }
        data.profiles = profiles;
        Arc::new(Self { paths, runner, emit, mcp_port, data: Mutex::new(data), creds: Mutex::new(ApiCredentials::default()), browser: Mutex::new(None), computer: Mutex::new(None), tabs: Mutex::new(HashMap::new()), dm_ingress: Mutex::new(None), wallets: Mutex::new(wallets::WalletState::default()) })
    }

    pub fn set_browser(&self, port: Arc<dyn browser_tools::BrowserPort>) {
        *self.browser.lock() = Some(port);
    }

    pub fn set_computer(&self, port: Arc<dyn computer_tools::ComputerPort>) {
        *self.computer.lock() = Some(port);
    }

    /// Starts the messages that were waiting when the app closed.
    pub fn resume_queues(self: &Arc<Self>) {
        let ids: Vec<String> = self.data.lock().queues.keys().cloned().collect();
        for id in ids {
            self.drain(&id);
        }
    }

    fn changed(&self) {
        (self.emit)("team-changed", Value::Null);
    }

    fn status_of(d: &Data, id: &str) -> &'static str {
        if d.requests.iter().any(|r| r.view.agent_id == id) {
            "waiting"
        } else if d.working.keys().any(|k| parse_caller(k).0 == id) {
            "working"
        } else {
            "idle"
        }
    }

    fn view(&self, d: &Data, p: &Profile) -> AgentView {
        let mut running: Vec<String> = d.working.keys().filter(|k| parse_caller(k).0 == p.id).map(|k| parse_caller(k).1.to_string()).collect();
        running.sort();
        AgentView {
            profile: p.clone(),
            status: Self::status_of(d, &p.id),
            queued: d.queues.get(&p.id).map(|q| q.len()).unwrap_or(0),
            workspace: self.paths.workspace(&p.id).to_string_lossy().into_owned(),
            running,
        }
    }

    pub fn list(&self) -> Vec<AgentView> {
        let d = self.data.lock();
        d.profiles.iter().map(|p| self.view(&d, p)).collect()
    }

    pub fn save(self: &Arc<Self>, profile: Profile) -> Result<AgentView, String> {
        let view = {
            let mut d = self.data.lock();
            let existing = d.profiles.iter().position(|p| !profile.id.is_empty() && p.id == profile.id);
            let saved = store::validate(profile, existing.map(|i| &d.profiles[i]))?;
            match existing {
                Some(i) => {
                    // another CLI cannot resume the conversations of the old one: each thread hands its log over instead
                    if !store::same_runtime(&d.profiles[i], &saved) {
                        if let Some(list) = d.threads.get_mut(&saved.id) {
                            list.iter_mut().for_each(|t| t.session_id = None);
                            let _ = self.paths.save_threads(&saved.id, list);
                        }
                    }
                    d.profiles[i] = saved.clone();
                }
                None => {
                    if d.profiles.iter().any(|p| p.id == saved.id) {
                        return Err("Ya existe un agente con ese identificador".into());
                    }
                    self.paths.ensure_dirs(&saved.id)?;
                    d.threads.insert(saved.id.clone(), vec![]);
                    d.profiles.push(saved.clone());
                }
            }
            self.paths.save_profiles(&d.profiles)?;
            self.view(&d, &saved)
        };
        self.changed();
        // a higher task limit may let waiting threads start
        self.drain(&view.profile.id);
        Ok(view)
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        self.stop(id, None);
        {
            let mut d = self.data.lock();
            if d.working.keys().any(|k| parse_caller(k).0 == id) {
                return Err("El agente todavía está terminando; inténtalo en un momento".into());
            }
            let before = d.profiles.len();
            d.profiles.retain(|p| p.id != id);
            if d.profiles.len() == before {
                return Err("No existe ese agente".into());
            }
            d.tokens.retain(|_, c| parse_caller(c).0 != id);
            d.queues.remove(id);
            d.threads.remove(id);
            d.always_allow.remove(id);
            self.paths.save_profiles(&d.profiles)?;
            channels::forget_agent(&self.paths, &mut d, id);
        }
        // its secrets live in the credential store, not in its folder
        for s in extensions::load_servers(&self.paths.state(id)) {
            let _ = self.mcp_remove_secrets(id, &s.name);
        }
        self.paths.remove_agent(id)?;
        self.forget_routines_of(id);
        self.changed();
        (self.emit)("team-channels-changed", Value::Null);
        (self.emit)("team-routines-changed", Value::Null);
        Ok(())
    }

    pub fn messages(&self, id: &str, thread: &str, limit: Option<usize>) -> Vec<Message> {
        let mut messages = self.paths.thread_messages(id, thread, limit.unwrap_or(DEFAULT_LOG_LIMIT).clamp(1, 5_000));
        // Older logs only stored the run/step IDs. Resolve their display name without rewriting the log.
        if messages.iter().any(|m| m.workflow.as_ref().map(|w| w.name.is_empty()).unwrap_or(false)) {
            let d = self.data.lock();
            for job in messages.iter_mut().filter_map(|m| m.workflow.as_mut()).filter(|w| w.name.is_empty()) {
                job.name = d.workflows.runs.iter().find(|r| r.id == job.run).map(|r| r.name.clone())
                    .or_else(|| d.threads.get(id)?.iter().find(|t| t.id == thread && t.started_by == format!("workflow:{}", job.run))?.title.rsplit_once(" · ").map(|(name, _)| name.to_string()))
                    .unwrap_or_default();
            }
        }
        messages
    }

    /// A message from the user. `thread`: None or "" is the agent's own chat, "new" starts a side thread with it, any
    /// other value is an existing side thread (an archived one comes back).
    pub fn send_user(self: &Arc<Self>, id: &str, text: &str, thread: Option<&str>) -> Result<Message, String> {
        self.send_user_reply(id, text, thread, None)
    }

    /// Like `send_user`, quoting one earlier message of the thread (`reply_to`).
    pub fn send_user_reply(self: &Arc<Self>, id: &str, text: &str, thread: Option<&str>, reply_to: Option<&str>) -> Result<Message, String> {
        self.send_user_full(id, text, thread, reply_to, vec![])
    }

    /// A message of the user with files it attached (uploaded first with `upload`).
    pub fn send_user_full(self: &Arc<Self>, id: &str, text: &str, thread: Option<&str>, reply_to: Option<&str>, attachments: Vec<files::Attachment>) -> Result<Message, String> {
        let attachments = self.check_attachments("agent", id, attachments)?;
        let text = text.trim();
        let text = if text.is_empty() && !attachments.is_empty() { "(archivos adjuntos)" } else { text };
        if text.is_empty() {
            return Err("El mensaje está vacío".into());
        }
        if !self.data.lock().profiles.iter().any(|p| p.id == id) {
            return Err("No existe ese agente".into());
        }
        let thread = match thread.map(str::trim).unwrap_or("") {
            "" | "main" => String::new(),
            "new" => self.create_thread(id, &store::auto_title(text), "user", None)?.id,
            t => {
                let mut d = self.data.lock();
                let th = d
                    .threads
                    .get_mut(id)
                    .and_then(|l| l.iter_mut().find(|x| x.id == t && x.kind == "task"))
                    .ok_or("Ese hilo ya no existe")?;
                if th.archived {
                    th.archived = false;
                    let list = d.threads.get(id).cloned().unwrap_or_default();
                    self.paths.save_threads(id, &list)?;
                }
                t.to_string()
            }
        };
        let mut msg = Message::new(id, "user", id, MsgKind::In, text).in_thread(&thread);
        msg.reply_to = reply_to.filter(|r| !r.is_empty()).map(str::to_string);
        msg.attachments = attachments;
        self.deliver(msg.clone())?;
        Ok(msg)
    }

    /// Queues an incoming message; it starts as soon as its lane is free.
    fn deliver(self: &Arc<Self>, msg: Message) -> Result<(), String> {
        let id = msg.agent_id.clone();
        {
            let mut d = self.data.lock();
            if let Some(job) = &msg.workflow {
                if !Self::workflow_job_live(&d, job) { return Err("La ejecución del workflow ya terminó o caducó".into()); }
            }
            let q = d.queues.entry(id.clone()).or_default();
            if q.len() >= MAX_QUEUE {
                return Err(format!("La cola de `{id}` está llena"));
            }
            q.push_back(msg);
            self.persist_queue(&d, &id);
        }
        self.changed();
        self.drain(&id);
        Ok(())
    }

    fn persist_queue(&self, d: &Data, id: &str) {
        let list: Vec<Message> = d.queues.get(id).map(|q| q.iter().cloned().collect()).unwrap_or_default();
        let _ = self.paths.save_queue(id, &list);
    }

    /// Starts every queued message whose lane is free, in order. A message whose lane is busy holds the later
    /// messages of that same lane, so each thread keeps its order.
    fn drain(self: &Arc<Self>, id: &str) {
        let starts = {
            let mut d = self.data.lock();
            if d.closing {
                return;
            }
            let Some(profile) = d.profiles.iter().find(|p| p.id == id).cloned() else { return };
            if profile.queue_paused {
                return;
            }
            let limit = profile.task_limit.clamp(1, store::MAX_TASK_LIMIT) as usize;
            let mine: Vec<String> = d.working.keys().filter(|k| parse_caller(k).0 == id).map(|k| parse_caller(k).1.to_string()).collect();
            let mut main_taken = mine.iter().any(|t| store::is_main_lane(t));
            let mut tasks_running = mine.iter().filter(|t| !store::is_main_lane(t)).count();
            let mut taken: HashSet<String> = mine.into_iter().collect();
            let mut starts = vec![];
            if let Some(q) = d.queues.get_mut(id) {
                let mut i = 0;
                while i < q.len() {
                    let t = q[i].thread.clone();
                    let start = if store::is_main_lane(&t) {
                        let free = !main_taken;
                        main_taken = true;
                        free
                    } else {
                        let free = !taken.contains(&t) && tasks_running < limit;
                        if free {
                            tasks_running += 1;
                        }
                        taken.insert(t);
                        free
                    };
                    if start {
                        starts.push(q.remove(i).expect("index in range"));
                    } else {
                        i += 1;
                    }
                }
            }
            if starts.is_empty() {
                return;
            }
            for m in &starts {
                d.working.insert(lane(id, &m.thread), m.clone());
            }
            self.persist_queue(&d, id);
            starts
        };
        self.changed();
        for msg in starts {
            let team = self.clone();
            let id = id.to_string();
            std::thread::spawn(move || team.run_job(id, msg));
        }
    }

    fn run_job(self: Arc<Self>, id: String, msg: Message) {
        // the message joins the conversation when its turn starts; until then it shows in the queue (a steering
        // message was shown when the user sent it)
        if msg.steer.is_empty() {
            self.log(&msg);
        }
        let key = lane(&id, &msg.thread);
        if msg.workflow.as_ref().map(|job| !Self::workflow_job_live(&self.data.lock(), job)).unwrap_or(false) {
            self.finish_turn(&id, &msg, None, Err("La ejecución del workflow ya terminó o caducó".into()));
            self.drain(&id);
            return;
        }
        let token = new_token();
        let job = {
            let mut d = self.data.lock();
            let profile = d.profiles.iter().find(|p| p.id == id).cloned();
            profile.map(|mut profile| {
                d.tokens.insert(token.clone(), key.clone());
                let sender = match msg.from.strip_prefix("routine:") {
                    Some(r) => d.routines.list.iter().find(|x| x.id == r).map(|x| x.name.clone()),
                    None => d.profiles.iter().find(|p| p.id == msg.from).map(|p| p.name.clone()),
                };
                let roster: Vec<(Profile, &'static str)> = d.profiles.iter().map(|p| (p.clone(), Self::status_of(&d, &p.id))).collect();
                if !msg.thread.is_empty() {
                    let th = d.threads.get(&id).and_then(|l| l.iter().find(|t| t.id == msg.thread));
                    profile.session_id = th.and_then(|t| t.session_id.clone());
                }
                if let Some(node) = msg.workflow.as_ref().and_then(|job| Self::workflow_model(&d, job)) {
                    // Model steps share the queue but never overwrite the bot's persistent profile/session.
                    profile.model = node.model;
                    profile.session_id = None;
                    if !node.provider.is_empty() { profile.connection = "api".into(); profile.provider = node.provider; }
                }
                // each routine run is a new session that reads the recent conversation, so runs do not pile up in one
                if msg.routine_run.is_some() {
                    profile.session_id = None;
                }
                (profile, sender, roster)
            })
        };
        let Some((profile, sender, roster)) = job else {
            self.data.lock().working.remove(&key);
            self.changed();
            return;
        };
        if let Some(task) = &msg.channel_task {
            self.channel_task_started(task);
        }
        if let Some(run) = &msg.routine_run {
            self.routine_run_started(run);
        }
        let result = self.run_turn(&profile, &msg, sender.as_deref(), &token, &roster);
        self.data.lock().tokens.remove(&token);
        self.finish_turn(&id, &msg, Some(&profile), result);
        self.drain(&id);
    }

    /// Replaces the API keys the API bots use (empty values are dropped).
    pub fn set_credentials(&self, creds: HashMap<String, String>) {
        self.creds.lock().keys = creds.into_iter().filter(|(k, v)| crate::provider_catalog::supported_id(k) && !v.trim().is_empty()).collect();
    }

    fn names(&self) -> HashMap<String, String> {
        self.data.lock().profiles.iter().map(|p| (p.id.clone(), p.name.clone())).collect()
    }

    /// `profile.session_id` is the session of the message's thread.
    fn run_turn(self: &Arc<Self>, profile: &Profile, msg: &Message, sender: Option<&str>, token: &str, roster: &[(Profile, &'static str)]) -> Result<TurnOutput, String> {
        let workspace = self.paths.workspace(&profile.id);
        self.paths.ensure_dirs(&profile.id)?;
        let mates: Vec<brief::Mate> = roster.iter().map(|(p, s)| brief::Mate { profile: p, status: s }).collect();
        let mut file = brief::instruction_file(profile, &mates, &self.paths.memories(&profile.id));
        if profile.connection != "api" {
            file.push_str(&extensions::skills_note(&self.paths, &profile.id));
        }
        let body = self.workflow_prompt(msg).unwrap_or_else(|| brief::prompt_for(msg, sender));
        let prompt = format!("{}{}{}{}", steer::preface(msg), self.turn_preface(&profile.id, msg), self.files_note(&profile.id, &msg.attachments), body);
        if profile.connection == "api" {
            return self.run_api_turn(profile, &file, msg, &prompt);
        }
        // a new session gets the thread's conversation so far (a branch, another CLI, a lost session)
        let handoff = brief::handoff(&self.paths.thread_messages(&profile.id, &msg.thread, 400), &msg.id, &self.names());
        // every CLI's own name for it, so switching the agent's CLI needs nothing else
        for name in ["CLAUDE.md", "AGENTS.md", "GEMINI.md", "QWEN.md"] {
            let path = workspace.join(name);
            // a thread running beside this one may hold the file for a moment: the copy it has is current enough
            if let Err(e) = store::write_atomic(&path, file.as_bytes()) {
                if !path.exists() {
                    return Err(e);
                }
            }
        }
        let port = (self.mcp_port)()?;
        let weak = Arc::downgrade(self);
        let (agent, thread) = (profile.id.clone(), msg.thread.clone());
        let approver: Approver = Arc::new(move |tool: &str, input: &Value| {
            weak.upgrade().map(|t| t.approve(&agent, &thread, tool, input)).unwrap_or(false)
        });
        let spec = TurnSpec {
            profile: profile.clone(),
            prompt,
            handoff,
            workspace,
            state_dir: self.paths.state(&profile.id),
            token: token.to_string(),
            mcp_port: port,
            approver: Some(approver),
        };
        let key = lane(&profile.id, &msg.thread);
        let (id, thread) = (profile.id.clone(), msg.thread.clone());
        let mut on_event = |e: TurnEvent| match e {
            TurnEvent::Started(pid) => {
                let mut d = self.data.lock();
                if d.stopping.contains(&key) {
                    crate::cli_chat::kill_tree(pid);
                }
                d.pids.insert(key.clone(), pid);
            }
            TurnEvent::Progress(text) => (self.emit)("team-progress", json!({ "agentId": id, "thread": thread, "text": text })),
        };
        let note = |text: String| self.log(&Message::new(&profile.id, "maquina", &profile.id, MsgKind::Note, text).in_thread(&msg.thread));

        // the agent's own CLI first (unless it hit its limit a moment ago), then its backups in order
        let now = store::now_ms();
        let limited = self.data.lock().limited.get(&profile.id).map(|t| *t > now).unwrap_or(false);
        let mut candidates: Vec<(Profile, bool)> = vec![];
        if !limited || profile.backups.is_empty() {
            candidates.push((profile.clone(), false));
        }
        for b in &profile.backups {
            let p = Profile { cli: b.cli.clone(), model: b.model.clone(), effort: "default".into(), custom_command: String::new(), session_id: None, ..profile.clone() };
            candidates.push((p, true));
        }
        let mut last_err = String::new();
        for (i, (p, backup)) in candidates.iter().enumerate() {
            if self.data.lock().stopping.contains(&key) {
                return Err("Detenido por el usuario".into());
            }
            let attempt = TurnSpec { profile: p.clone(), ..spec.clone() };
            let mut result = self.runner.run(&attempt, &mut on_event);
            // a conversation that outgrew the context window goes on in a new session with its recent part
            if let Err(e) = &result {
                if attempt.profile.session_id.is_some() && runner::context_full(e) {
                    note("La conversación llenó el contexto del modelo: sigue en una sesión nueva con lo más reciente".into());
                    let fresh = TurnSpec { profile: Profile { session_id: None, ..attempt.profile.clone() }, ..attempt.clone() };
                    result = self.runner.run(&fresh, &mut on_event);
                }
            }
            match result {
                Ok(mut out) => {
                    // a backup's session belongs to another CLI: the thread keeps its own
                    if *backup {
                        out.session_id = None;
                    }
                    return Ok(out);
                }
                Err(e) if runner::usage_limited(&e) && i + 1 < candidates.len() => {
                    if !backup {
                        // try the backups first for a while instead of hitting the limit again each turn
                        self.data.lock().limited.insert(profile.id.clone(), now + LIMIT_COOLDOWN_MS);
                    }
                    let next = &candidates[i + 1].0;
                    let model = if next.model == "default" { String::new() } else { format!(" ({})", next.model) };
                    note(format!("{} llegó a su límite de uso: sigue con {}{model}", acp::label(&p.cli), acp::label(&next.cli)));
                    last_err = e;
                }
                Err(e) => return Err(e),
            }
        }
        Err(last_err)
    }

    /// The next turn of the thread starts a new CLI session that reads the recent conversation (no marker: unlike a
    /// new conversation, nothing is forgotten on purpose).
    pub fn compact(&self, id: &str, thread: &str) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            if d.working.contains_key(&lane(id, thread)) {
                return Err("Espera a que termine el turno".into());
            }
            if thread.is_empty() {
                let p = d.profiles.iter_mut().find(|p| p.id == id).ok_or("No existe ese agente")?;
                p.session_id = None;
                self.paths.save_profiles(&d.profiles)?;
            } else {
                let list = d.threads.get_mut(id).ok_or("No existe ese agente")?;
                list.iter_mut().find(|t| t.id == thread).ok_or("Ese hilo ya no existe")?.session_id = None;
                let list = list.clone();
                self.paths.save_threads(id, &list)?;
            }
        }
        self.log(&Message::new(id, "maquina", id, MsgKind::Note, "Conversación compactada: la próxima sesión parte de lo más reciente").in_thread(thread));
        self.changed();
        Ok(())
    }

    fn finish_turn(self: &Arc<Self>, id: &str, msg: &Message, runtime: Option<&Profile>, result: Result<TurnOutput, String>) {
        let key = lane(id, &msg.thread);
        let stopped_now = self.data.lock().stopping.contains(&key);
        // stopped to read a steering message: the conversation goes on with it, nothing failed
        let restarted = self.data.lock().restarting.remove(&key);
        // A runner may finish successfully after Stop (for example while its process exits).
        // Cancellation must win over that late answer, including routine/channel follow-ups.
        let result = if stopped_now { Err("Detenido por el usuario".into()) } else { result };
        let quiet = msg.routine_run.as_ref().map(|r| self.routine_run_done(r, &result, stopped_now)).unwrap_or(false);
        // the lane stays busy until the answer is logged, so nobody sees the agent idle without its answer
        let (stopped, sender_exists) = {
            let mut d = self.data.lock();
            let stopped = d.stopping.contains(&key);
            // a routine run's session is thrown away: the thread keeps the one of its own conversation
            let model_step = msg.workflow.as_ref().and_then(|job| Self::workflow_model(&d, job)).is_some();
            // A provider selected during this turn owns the next turn. A late result from
            // the old provider must not restore its session in either the chat or a thread.
            let runtime_matches = runtime.zip(d.profiles.iter().find(|p| p.id == id))
                .map(|(started, current)| store::same_runtime(started, current)).unwrap_or(false);
            let session = if msg.routine_run.is_some() || model_step || !runtime_matches { None } else { result.as_ref().ok().and_then(|o| o.session_id.clone()) };
            if msg.thread.is_empty() {
                if let Some(p) = d.profiles.iter_mut().find(|p| p.id == id) {
                    if session.is_some() && p.session_id != session {
                        p.session_id = session;
                        let _ = self.paths.save_profiles(&d.profiles);
                    }
                }
            } else if let Some(list) = d.threads.get_mut(id) {
                if let Some(t) = list.iter_mut().find(|t| t.id == msg.thread) {
                    let now = store::now_ms();
                    if session.is_some() {
                        t.session_id = session;
                    }
                    t.updated_at = now;
                    match &result {
                        Ok(_) => {
                            // a quiet routine answer is not news
                            if !quiet {
                                t.last_reply_at = now;
                            }
                            t.error = None;
                        }
                        Err(_) if restarted => t.error = None,
                        Err(e) => t.error = Some(if stopped { "Detenido por el usuario".into() } else { e.chars().take(2_000).collect() }),
                    }
                    let _ = self.paths.save_threads(id, list);
                }
            }
            (stopped, d.profiles.iter().any(|p| p.id == msg.from))
        };
        // the files the agent attached go with its answer (an error drops them)
        let mut answer_files = self.take_answer_files(id, &msg.thread);
        // the ```maquina-view blocks of the answer become pages shown with it
        let room = files::MAX_PER_MESSAGE.saturating_sub(answer_files.len());
        let result = result.map(|mut out| {
            let (text, views) = self.extract_views(id, &out.text, room);
            out.text = text;
            answer_files.extend(views);
            out
        });
        let workflow_result = result.clone();
        // a routine run's session is thrown away, so its size says nothing about the conversation
        if let (Ok(out), None) = (&result, &msg.routine_run) {
            if out.context > 0 {
                self.record_context(id, &msg.thread, out.session_id.clone(), out.context, out.window);
            }
        }
        if let Some(task) = &msg.channel_task {
            self.channel_turn_done(id, msg, task, &result, stopped, &answer_files);
        }
        let back_to_agent = msg.expects_reply && sender_exists && msg.from != id;
        // an answer nobody is waiting for (a user request, a teammate's reply or notice) is for the user
        let addressee = if back_to_agent { msg.from.as_str() } else { "user" };
        match result {
            Ok(out) => {
                let mut reply = Message::new(id, id, addressee, MsgKind::Out, out.text.clone()).in_thread(&msg.thread);
                reply.reply_to = Some(msg.id.clone());
                reply.quiet = quiet;
                reply.attachments = answer_files.clone();
                self.log(&reply);
                if let Some(x) = &msg.external {
                    self.messaging_reply(x, &out.text, &answer_files);
                }
                if let (Some(run), false) = (&msg.routine_run, quiet) {
                    self.routine_flow(run, &out.text);
                }
                if back_to_agent {
                    let mut m = Message::new(&msg.from, id, &msg.from, MsgKind::In, out.text).in_thread(&msg.reply_thread);
                    m.reply_to = Some(msg.id.clone());
                    m.depth = msg.depth + 1;
                    let _ = self.deliver(m);
                }
            }
            Err(_) if restarted => {
                self.log(&Message::new(id, "maquina", id, MsgKind::Note, "Interrumpido para leer tu mensaje; sigue con la misma conversación").in_thread(&msg.thread));
            }
            Err(e) => {
                let text = if stopped { "Detenido por el usuario".to_string() } else { e };
                let mut err = Message::new(id, "maquina", id, MsgKind::Error, text.clone()).in_thread(&msg.thread);
                err.reply_to = Some(msg.id.clone());
                self.log(&err);
                if let Some(x) = &msg.external {
                    self.messaging_reply(x, &format!("No pude terminar: {text}"), &[]);
                }
                if back_to_agent {
                    let mut m = Message::new(&msg.from, id, &msg.from, MsgKind::In, format!("(No pude terminar tu encargo: {text})")).in_thread(&msg.reply_thread);
                    m.reply_to = Some(msg.id.clone());
                    m.depth = msg.depth + 1;
                    let _ = self.deliver(m);
                }
            }
        }
        {
            let mut d = self.data.lock();
            d.pids.remove(&key);
            d.working.remove(&key);
            d.stopping.remove(&key);
        }
        self.requeue_steers(id, &msg.thread);
        self.changed();
        self.workflow_turn_done(msg, &workflow_result, &answer_files);
    }

    fn log(&self, msg: &Message) {
        let _ = self.paths.append_message(msg);
        (self.emit)("team-message", serde_json::to_value(msg).unwrap_or(Value::Null));
    }

    /// Stops the running turn of one thread (or of all the agent's threads) and empties its queue; cancels the open
    /// questions of those turns.
    pub fn stop(&self, id: &str, thread: Option<&str>) {
        let (pids, dropped) = {
            let mut d = self.data.lock();
            let mut dropped = vec![];
            if let Some(q) = d.queues.get_mut(id) {
                let (gone, keep): (Vec<Message>, Vec<Message>) = q.drain(..).partition(|m| thread.map(|t| m.thread == t).unwrap_or(true));
                *q = keep.into();
                dropped = gone;
            }
            let lanes: Vec<String> = d
                .working
                .keys()
                .filter(|k| {
                    let (a, t) = parse_caller(k);
                    a == id && thread.map(|x| x == t).unwrap_or(true)
                })
                .cloned()
                .collect();
            for l in &lanes {
                d.stopping.insert(l.clone());
                // a stop drops what the user sent into those turns too
                d.steers.remove(l);
                d.restarting.remove(l);
            }
            // dropping the senders wakes the waiting tool calls with a "cancelled" answer
            d.requests.retain(|r| !(r.view.agent_id == id && thread.map(|t| r.view.thread == t).unwrap_or(true)));
            self.persist_queue(&d, id);
            (lanes.iter().filter_map(|l| d.pids.get(l).copied()).collect::<Vec<_>>(), dropped)
        };
        for pid in pids {
            crate::cli_chat::kill_tree(pid);
        }
        for m in dropped {
            self.dropped_from_queue(&m, "Detenido por el usuario");
        }
        self.changed();
    }

    /// A queued message that will never run: its channel task stops, its routine run ends.
    fn dropped_from_queue(&self, m: &Message, why: &str) {
        self.workflow_dropped(m, why);
        if let Some(task) = &m.channel_task {
            self.channel_task_halted(task, "stopped", why);
        }
        if let Some(run) = &m.routine_run {
            self.routine_run_done(run, &Err(why.to_string()), true);
        }
    }

    /// Pauses or resumes the agent's queue: a paused queue starts nothing new.
    pub fn set_paused(self: &Arc<Self>, id: &str, paused: bool) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            let p = d.profiles.iter_mut().find(|p| p.id == id).ok_or("No existe ese agente")?;
            p.queue_paused = paused;
            self.paths.save_profiles(&d.profiles)?;
        }
        self.changed();
        if !paused {
            self.drain(id);
        }
        Ok(())
    }

    pub fn queue(&self, id: &str) -> Vec<Message> {
        self.data.lock().queues.get(id).map(|q| q.iter().cloned().collect()).unwrap_or_default()
    }

    /// Takes a waiting message out of the queue before it starts.
    pub fn queue_cancel(self: &Arc<Self>, id: &str, message_id: &str) -> Result<(), String> {
        let msg = {
            let mut d = self.data.lock();
            let q = d.queues.get_mut(id).ok_or("Ese mensaje ya no está en la cola")?;
            let i = q.iter().position(|m| m.id == message_id).ok_or("Ese mensaje ya no está en la cola")?;
            let m = q.remove(i).expect("index in range");
            self.persist_queue(&d, id);
            m
        };
        self.changed();
        self.dropped_from_queue(&msg, "Cancelado en la cola");
        // a teammate waiting for this answer learns that none will come
        let sender_exists = self.data.lock().profiles.iter().any(|p| p.id == msg.from);
        if msg.expects_reply && sender_exists && msg.from != id {
            let name = self.names().get(id).cloned().unwrap_or_else(|| id.to_string());
            let mut m = Message::new(&msg.from, id, &msg.from, MsgKind::In, format!("(El usuario canceló tu encargo a {name} antes de que empezara)"))
                .in_thread(&msg.reply_thread);
            m.reply_to = Some(msg.id.clone());
            m.depth = msg.depth + 1;
            let _ = self.deliver(m);
        }
        Ok(())
    }

    /// "Ejecutar en un hilo nuevo": a message of the agent's own chat that still waits moves to a new side thread, so
    /// it starts beside the running turn.
    pub fn queue_to_thread(self: &Arc<Self>, id: &str, message_id: &str) -> Result<ThreadView, String> {
        let text = {
            let d = self.data.lock();
            let m = d.queues.get(id).and_then(|q| q.iter().find(|m| m.id == message_id)).ok_or("Ese mensaje ya no está en la cola")?;
            if !m.thread.is_empty() || m.channel_task.is_some() {
                return Err("Solo un mensaje del chat principal puede pasar a un hilo nuevo".into());
            }
            m.text.clone()
        };
        let thread = self.create_thread(id, &store::auto_title(&text), "user", None)?;
        {
            let mut d = self.data.lock();
            let moved = d.queues.get_mut(id).and_then(|q| q.iter_mut().find(|m| m.id == message_id)).map(|m| m.thread = thread.id.clone()).is_some();
            if !moved {
                drop(d);
                let _ = self.delete_thread(id, &thread.id);
                return Err("Ese mensaje ya empezó".into());
            }
            self.persist_queue(&d, id);
        }
        self.changed();
        self.drain(id);
        self.thread_view(id, &thread.id).ok_or_else(|| "Ese hilo ya no existe".into())
    }

    /* ---------- threads ---------- */

    fn create_thread(&self, id: &str, title: &str, started_by: &str, branch: Option<store::Branch>) -> Result<Thread, String> {
        let mut d = self.data.lock();
        if !d.profiles.iter().any(|p| p.id == id) {
            return Err("No existe ese agente".into());
        }
        let list = d.threads.entry(id.to_string()).or_default();
        if list.iter().filter(|t| t.kind == "task" && !t.archived && !t.started_by.starts_with("workflow:")).count() >= store::MAX_OPEN_THREADS {
            return Err(format!("Este bot ya tiene {} hilos abiertos: archiva alguno antes de abrir otro", store::MAX_OPEN_THREADS));
        }
        let now = store::now_ms();
        let t = Thread {
            id: store::new_thread_id(),
            title: title.trim().chars().take(80).collect(),
            title_source: if started_by == "user" { "auto".into() } else { "agent".into() },
            created_at: now,
            updated_at: now,
            read_at: now,
            started_by: started_by.to_string(),
            branch,
            ..Thread::default()
        };
        list.push(t.clone());
        let list = list.clone();
        self.paths.save_threads(id, &list)?;
        Ok(t)
    }

    /// The thread an agent works on a channel in, made the first time it gets work there.
    fn channel_thread(&self, id: &str, channel: &str) -> Result<String, String> {
        let tid = store::channel_thread_id(channel);
        let mut d = self.data.lock();
        let list = d.threads.entry(id.to_string()).or_default();
        if !list.iter().any(|t| t.id == tid) {
            let now = store::now_ms();
            list.push(Thread {
                id: tid.clone(),
                title: format!("Canal {channel}"),
                kind: "channel".into(),
                channel_id: Some(channel.to_string()),
                created_at: now,
                updated_at: now,
                ..Thread::default()
            });
            let list = list.clone();
            self.paths.save_threads(id, &list)?;
        }
        Ok(tid)
    }

    fn thread_status(d: &Data, id: &str, thread: &str) -> (&'static str, usize) {
        let queued = d.queues.get(id).map(|q| q.iter().filter(|m| m.thread == thread).count()).unwrap_or(0);
        let status = if d.requests.iter().any(|r| r.view.agent_id == id && r.view.thread == thread) {
            "waiting"
        } else if d.working.contains_key(&lane(id, thread)) {
            "running"
        } else if queued > 0 {
            "queued"
        } else {
            "idle"
        };
        (status, queued)
    }

    fn thread_view(&self, id: &str, thread: &str) -> Option<ThreadView> {
        let d = self.data.lock();
        let t = d.threads.get(id)?.iter().find(|t| t.id == thread)?.clone();
        let (status, queued) = Self::thread_status(&d, id, thread);
        Some(ThreadView { thread: t, agent_id: id.to_string(), status, queued })
    }

    /// The side threads of one agent, or of every agent when `id` is None (the Tasks page).
    pub fn threads(&self, id: Option<&str>) -> Vec<ThreadView> {
        let d = self.data.lock();
        let mut out = vec![];
        for (agent, list) in d.threads.iter().filter(|(a, _)| id.map(|x| x == a.as_str()).unwrap_or(true)) {
            for t in list.iter().filter(|t| t.kind == "task") {
                let (status, queued) = Self::thread_status(&d, agent, &t.id);
                out.push(ThreadView { thread: t.clone(), agent_id: agent.clone(), status, queued });
            }
        }
        out.sort_by(|a, b| a.thread.created_at.cmp(&b.thread.created_at));
        out
    }

    fn edit_thread(&self, id: &str, thread: &str, f: impl FnOnce(&mut Thread) -> Result<(), String>) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            let list = d.threads.get_mut(id).ok_or("No existe ese agente")?;
            let t = list.iter_mut().find(|t| t.id == thread && t.kind == "task").ok_or("Ese hilo ya no existe")?;
            f(t)?;
            let list = list.clone();
            self.paths.save_threads(id, &list)?;
        }
        self.changed();
        Ok(())
    }

    pub fn rename_thread(&self, id: &str, thread: &str, title: &str) -> Result<(), String> {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 80 {
            return Err("El título debe tener entre 1 y 80 caracteres".into());
        }
        self.edit_thread(id, thread, |t| {
            t.title = title.to_string();
            t.title_source = "user".into();
            Ok(())
        })
    }

    /// Archive hides a thread from the tabs; a message to it brings it back.
    pub fn archive_thread(&self, id: &str, thread: &str, archived: bool) -> Result<(), String> {
        if archived {
            let d = self.data.lock();
            if Self::thread_status(&d, id, thread).0 != "idle" {
                return Err("Ese hilo está trabajando o tiene mensajes en cola: detenlo antes de archivarlo".into());
            }
        }
        self.edit_thread(id, thread, |t| {
            t.archived = archived;
            Ok(())
        })
    }

    pub fn mark_thread_read(&self, id: &str, thread: &str) -> Result<(), String> {
        let mut d = self.data.lock();
        let Some(list) = d.threads.get_mut(id) else { return Ok(()) };
        if let Some(t) = list.iter_mut().find(|t| t.id == thread) {
            t.read_at = store::now_ms();
            let list = list.clone();
            self.paths.save_threads(id, &list)?;
        }
        Ok(())
    }

    /// Deletes a side thread with its conversation. A thread with a running turn is refused.
    pub fn delete_thread(&self, id: &str, thread: &str) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            if d.working.contains_key(&lane(id, thread)) {
                return Err("Ese hilo está trabajando: detenlo antes de borrarlo".into());
            }
            let list = d.threads.get_mut(id).ok_or("No existe ese agente")?;
            let before = list.len();
            list.retain(|t| !(t.id == thread && t.kind == "task"));
            if list.len() == before {
                return Err("Ese hilo ya no existe".into());
            }
            let list = list.clone();
            self.paths.save_threads(id, &list)?;
            if let Some(q) = d.queues.get_mut(id) {
                q.retain(|m| m.thread != thread);
            }
            d.requests.retain(|r| !(r.view.agent_id == id && r.view.thread == thread));
            self.persist_queue(&d, id);
        }
        self.paths.remove_thread_log(id, thread);
        self.changed();
        Ok(())
    }

    /// "Ramificar desde aquí": a new side thread that starts with a copy of a thread up to one answer of the agent.
    /// It has no CLI session, so its first turn gets the copied conversation as a handoff.
    pub fn branch_thread(&self, id: &str, source: &str, message_id: &str) -> Result<ThreadView, String> {
        if self.data.lock().working.contains_key(&lane(id, source)) {
            return Err("Espera a que termine el turno para ramificar".into());
        }
        let log = self.paths.thread_messages(id, source, 5_000);
        let end = log.iter().position(|m| m.id == message_id).ok_or("Ese mensaje ya no está")?;
        if log[end].kind != MsgKind::Out {
            return Err("Solo se puede ramificar desde una respuesta del bot".into());
        }
        let title = if source.is_empty() {
            log[..end].iter().rev().find(|m| m.kind == MsgKind::In && m.from == "user").map(|m| store::auto_title(&m.text)).unwrap_or_else(|| "Rama".into())
        } else {
            let d = self.data.lock();
            let list = d.threads.get(id).cloned().unwrap_or_default();
            let base = list.iter().find(|t| t.id == source).map(|t| t.title.clone()).unwrap_or_else(|| "Hilo".into());
            let n = list.iter().filter(|t| t.branch.as_ref().map(|b| b.source_thread == source).unwrap_or(false)).count() + 2;
            format!("{base} #{n}")
        };
        // a reset marker in the copy would hide what came before it from the handoff: start the copy after the last one
        let from = log[..=end].iter().rposition(|m| m.is_reset_marker()).map(|i| i + 1).unwrap_or(0);
        let branch = store::Branch { source_thread: source.to_string(), source_message: message_id.to_string(), copied: end + 1 - from };
        let thread = self.create_thread(id, &title, "user", Some(branch))?;
        let copy: Vec<Message> = log[from..=end]
            .iter()
            .map(|m| {
                let mut c = m.clone();
                c.id = uuid::Uuid::new_v4().simple().to_string();
                c.thread = thread.id.clone();
                c.reply_to = None;
                c
            })
            .collect();
        if let Err(e) = self.paths.write_thread(id, &thread.id, &copy) {
            let _ = self.delete_thread(id, &thread.id);
            return Err(e);
        }
        self.changed();
        self.thread_view(id, &thread.id).ok_or_else(|| "Ese hilo ya no existe".into())
    }

    /// The next turn of the thread starts a new CLI conversation (with no handoff: the marker cuts the log).
    pub fn new_session(&self, id: &str, thread: &str) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            if d.working.contains_key(&lane(id, thread)) {
                return Err("El agente está trabajando; detenlo antes de empezar una conversación nueva".into());
            }
            if thread.is_empty() {
                let p = d.profiles.iter_mut().find(|p| p.id == id).ok_or("No existe ese agente")?;
                p.session_id = None;
                self.paths.save_profiles(&d.profiles)?;
            } else {
                let list = d.threads.get_mut(id).ok_or("No existe ese agente")?;
                list.iter_mut().find(|t| t.id == thread).ok_or("Ese hilo ya no existe")?.session_id = None;
                let list = list.clone();
                self.paths.save_threads(id, &list)?;
            }
        }
        self.log(&Message::new(id, "maquina", id, MsgKind::Error, "— Conversación nueva —").in_thread(thread));
        self.changed();
        Ok(())
    }

    /* ---------- the user's answers ---------- */

    pub fn requests(&self) -> Vec<RequestView> {
        self.data.lock().requests.iter().map(|r| r.view.clone()).collect()
    }

    pub fn answer(&self, request_id: &str, answer: Value) -> Result<(), String> {
        let pending = {
            let mut d = self.data.lock();
            let i = d.requests.iter().position(|r| r.view.id == request_id).ok_or("Esa petición ya no está abierta")?;
            d.requests.remove(i)
        };
        let _ = pending.tx.send(answer);
        (self.emit)("team-request-done", json!({ "id": request_id }));
        self.changed();
        Ok(())
    }

    pub fn memories(&self, id: &str) -> Vec<Memory> {
        self.paths.memories(id)
    }

    pub fn forget(&self, id: &str, memory_id: &str) -> Result<(), String> {
        let data = self.data.lock();
        if !data.profiles.iter().any(|p| p.id == id) {
            return Err("No existe ese bot".into());
        }
        let mut list = self.paths.memories(id);
        let before = list.len();
        list.retain(|m| m.id != memory_id);
        if list.len() == before {
            return Err("No existe ese recuerdo".into());
        }
        self.paths.save_memories(id, &list)
    }

    /// The caller ("agent/thread") a turn's token belongs to.
    pub fn agent_for_token(&self, token: &str) -> Option<String> {
        self.data.lock().tokens.get(token).cloned()
    }

    pub fn busy(&self) -> bool {
        let d = self.data.lock();
        !d.working.is_empty() || d.queues.values().any(|q| !q.is_empty())
    }

    /// The app is closing: no turn should outlive it. The queues stay on disk for the next start.
    pub fn shutdown(&self) {
        let pids: Vec<u32> = {
            let mut d = self.data.lock();
            d.closing = true;
            d.requests.clear();
            d.pids.values().copied().collect()
        };
        crate::cli_chat::kill_trees(&pids);
    }
}

/* ---------- Tauri glue ---------- */

pub struct TeamState(pub Arc<Team>);

impl TeamState {
    pub fn init(app: &AppHandle) -> Result<Self, String> {
        let root = app.path().app_data_dir().map_err(|e| e.to_string())?.join("team");
        std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        store::retire_builtin_director(&Paths::new(root.clone()));
        let emit_app = app.clone();
        let emit: Emit = Arc::new(move |event, payload| {
            let _ = emit_app.emit(event, payload);
        });
        let port_app = app.clone();
        let port: PortFn = Arc::new(move || crate::mcp::ensure_running(&port_app));
        let team = Team::new(Paths::new(root), Arc::new(runner::CliRunner), emit, port);
        // the messages that waited when the app closed start once the app is up
        let resume = team.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(3));
            resume.resume_queues();
        });
        team.set_browser(Arc::new(crate::bot_browser::BotBrowser { app: app.clone() }));
        team.set_computer(Arc::new(crate::computer::Desktop));
        routines::start_scheduler(team.clone());
        team.messaging_start();
        for p in dm::PLATFORMS {
            team.dm_start(p);
        }
        // a routine's webhook needs the local server up from the start
        if team.routines(None).iter().any(|r| r.routine.webhook.is_some()) {
            let _ = crate::mcp::ensure_running(app);
        }
        if team.workflows().iter().any(|w| w.webhook.is_some()) {
            let _ = crate::mcp::ensure_running(app);
        }
        Ok(Self(team))
    }
}

/// Team calls touch files and may kill processes: keep them off the async runtime's threads.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("Error interno: {e}"))
}

#[tauri::command]
pub async fn team_list(state: State<'_, TeamState>) -> Result<Vec<AgentView>, String> {
    Ok(state.0.list())
}

#[tauri::command]
pub async fn team_save(state: State<'_, TeamState>, profile: Profile) -> Result<AgentView, String> {
    let team = state.0.clone();
    blocking(move || team.save(profile)).await?
}

#[tauri::command]
pub async fn team_delete(state: State<'_, TeamState>, id: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.delete(&id)).await?
}

#[tauri::command]
pub async fn team_messages(state: State<'_, TeamState>, id: String, thread: Option<String>, limit: Option<usize>) -> Result<Vec<Message>, String> {
    let team = state.0.clone();
    blocking(move || team.messages(&id, thread.as_deref().unwrap_or(""), limit)).await
}

#[tauri::command]
pub async fn team_send(
    state: State<'_, TeamState>,
    id: String,
    text: String,
    thread: Option<String>,
    reply_to: Option<String>,
    attachments: Option<Vec<files::Attachment>>,
) -> Result<Message, String> {
    let team = state.0.clone();
    blocking(move || team.send_user_full(&id, &text, thread.as_deref(), reply_to.as_deref(), attachments.unwrap_or_default())).await?
}

/// Saves a file the user attached, for an agent (`ownerKind` "agent") or a channel; `data` is base64.
#[tauri::command]
pub async fn team_upload(state: State<'_, TeamState>, owner_kind: String, owner: String, name: String, data: String) -> Result<files::Attachment, String> {
    let team = state.0.clone();
    blocking(move || team.upload(&owner_kind, &owner, &name, &data)).await?
}

/// An image of the bots' folders as a data URL, for thumbnails.
#[tauri::command]
pub async fn team_file_preview(state: State<'_, TeamState>, path: String) -> Result<String, String> {
    let team = state.0.clone();
    blocking(move || team.file_preview(&path)).await?
}

#[tauri::command]
pub async fn team_compact(state: State<'_, TeamState>, id: String, thread: Option<String>) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.compact(&id, thread.as_deref().unwrap_or(""))).await?
}

#[tauri::command]
pub async fn team_reactions(state: State<'_, TeamState>, id: String) -> Result<Vec<store::Reaction>, String> {
    let team = state.0.clone();
    blocking(move || team.reactions(&id)).await
}

#[tauri::command]
pub async fn team_react(state: State<'_, TeamState>, id: String, thread: Option<String>, message_id: String, emoji: String, on: bool) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.react(&id, thread.as_deref().unwrap_or(""), &message_id, &emoji, on)).await?
}

#[tauri::command]
pub async fn team_delete_message(state: State<'_, TeamState>, id: String, thread: Option<String>, message_id: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.delete_message(&id, thread.as_deref().unwrap_or(""), &message_id)).await?
}

#[tauri::command]
pub async fn team_instructions_undo(state: State<'_, TeamState>, id: String, thread: Option<String>, message_id: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.undo_instructions(&id, thread.as_deref().unwrap_or(""), &message_id)).await?
}

#[tauri::command]
pub async fn team_stop(state: State<'_, TeamState>, id: String, thread: Option<String>) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.stop(&id, thread.as_deref())).await
}

#[tauri::command]
pub async fn team_new_session(state: State<'_, TeamState>, id: String, thread: Option<String>) -> Result<(), String> {
    state.0.new_session(&id, thread.as_deref().unwrap_or(""))
}

#[tauri::command]
pub async fn team_requests(state: State<'_, TeamState>) -> Result<Vec<RequestView>, String> {
    Ok(state.0.requests())
}

#[tauri::command]
pub async fn team_answer(state: State<'_, TeamState>, request_id: String, answer: Value) -> Result<(), String> {
    state.0.answer(&request_id, answer)
}

#[tauri::command]
pub async fn team_memories(state: State<'_, TeamState>, id: String) -> Result<Vec<Memory>, String> {
    Ok(state.0.memories(&id))
}

#[tauri::command]
pub async fn team_remember(state: State<'_, TeamState>, id: String, text: String) -> Result<Memory, String> {
    let team = state.0.clone();
    blocking(move || team.remember(&id, &text)).await?
}

#[tauri::command]
pub async fn team_set_credentials(state: State<'_, TeamState>, creds: HashMap<String, String>, connections: Option<HashMap<String, crate::provider_catalog::Connection>>) -> Result<(), String> {
    let keys = creds.into_iter().filter(|(id, key)| crate::provider_catalog::supported_id(id) && !key.trim().is_empty()).collect();
    let connections = connections.unwrap_or_default().into_iter().filter(|(id, _)| crate::provider_catalog::supported_id(id)).collect();
    // Keys and their destination/protocol must change atomically: an active bot
    // must never combine a new key with the preceding endpoint.
    *state.0.creds.lock() = ApiCredentials { keys, connections };
    Ok(())
}

#[tauri::command]
pub async fn team_forget(state: State<'_, TeamState>, id: String, memory_id: String) -> Result<(), String> {
    state.0.forget(&id, &memory_id)
}

#[tauri::command]
pub async fn team_queue(state: State<'_, TeamState>, id: String) -> Result<Vec<Message>, String> {
    Ok(state.0.queue(&id))
}

/// `action`: "cancel" takes the message out; "thread" moves it to a new side thread (answers that thread).
#[tauri::command]
pub async fn team_queue_action(state: State<'_, TeamState>, id: String, message_id: String, action: String) -> Result<Option<ThreadView>, String> {
    let team = state.0.clone();
    blocking(move || match action.as_str() {
        "cancel" => team.queue_cancel(&id, &message_id).map(|_| None),
        "thread" => team.queue_to_thread(&id, &message_id).map(Some),
        other => Err(format!("Acción desconocida: {other}")),
    })
    .await?
}

#[tauri::command]
pub async fn team_set_paused(state: State<'_, TeamState>, id: String, paused: bool) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.set_paused(&id, paused)).await?
}

#[tauri::command]
pub async fn team_threads(state: State<'_, TeamState>, id: Option<String>) -> Result<Vec<ThreadView>, String> {
    Ok(state.0.threads(id.as_deref()))
}

/// `action`: "rename" (with `title`), "archive", "restore", "delete" or "read".
#[tauri::command]
pub async fn team_thread_action(state: State<'_, TeamState>, id: String, thread: String, action: String, title: Option<String>) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || match action.as_str() {
        "rename" => team.rename_thread(&id, &thread, title.as_deref().unwrap_or("")),
        "archive" => team.archive_thread(&id, &thread, true),
        "restore" => team.archive_thread(&id, &thread, false),
        "delete" => team.delete_thread(&id, &thread),
        "read" => team.mark_thread_read(&id, &thread),
        other => Err(format!("Acción desconocida: {other}")),
    })
    .await?
}

#[tauri::command]
pub async fn team_thread_branch(state: State<'_, TeamState>, id: String, thread: Option<String>, message_id: String) -> Result<ThreadView, String> {
    let team = state.0.clone();
    blocking(move || team.branch_thread(&id, thread.as_deref().unwrap_or(""), &message_id)).await?
}

#[tauri::command]
pub async fn team_channels(state: State<'_, TeamState>) -> Result<Vec<channels::ChannelView>, String> {
    Ok(state.0.channels())
}

#[tauri::command]
pub async fn team_channel_save(state: State<'_, TeamState>, channel: channels::Channel) -> Result<channels::ChannelView, String> {
    let team = state.0.clone();
    blocking(move || team.channel_save(channel)).await?
}

/// `action`: "archive", "restore", "delete" (an archived channel, for good) or "read".
#[tauri::command]
pub async fn team_channel_action(state: State<'_, TeamState>, id: String, action: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || match action.as_str() {
        "archive" => team.channel_archive(&id, true),
        "restore" => team.channel_archive(&id, false),
        "delete" => team.channel_delete(&id),
        "read" => {
            team.channel_read(&id);
            Ok(())
        }
        other => Err(format!("Acción desconocida: {other}")),
    })
    .await?
}

#[tauri::command]
pub async fn team_channel_messages(state: State<'_, TeamState>, id: String, limit: Option<usize>) -> Result<Vec<channels::ChannelMessage>, String> {
    let team = state.0.clone();
    blocking(move || team.channel_messages(&id, limit)).await
}

#[tauri::command]
pub async fn team_channel_tasks(state: State<'_, TeamState>, id: String) -> Result<Vec<channels::ChannelTask>, String> {
    Ok(state.0.channel_tasks(&id))
}

#[tauri::command]
pub async fn team_channel_send(
    state: State<'_, TeamState>,
    id: String,
    text: String,
    recipients: Option<Vec<String>>,
    reply_to: Option<String>,
    attachments: Option<Vec<files::Attachment>>,
) -> Result<channels::ChannelMessage, String> {
    let team = state.0.clone();
    blocking(move || team.channel_send(&id, &text, recipients.unwrap_or_default(), reply_to, attachments.unwrap_or_default())).await?
}

/// `action`: "stop", "continue", "cancel" or "reassign" (to `agent`).
#[tauri::command]
pub async fn team_channel_task(state: State<'_, TeamState>, id: String, task: String, action: String, agent: Option<String>) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.channel_task_action(&id, &task, &action, agent.as_deref())).await?
}

/// The routines of one agent or channel, or all of them.
#[tauri::command]
pub async fn team_routines(state: State<'_, TeamState>, owner: Option<String>) -> Result<Vec<routines::RoutineView>, String> {
    Ok(state.0.routines(owner.as_deref()))
}

#[tauri::command]
pub async fn team_routine_save(state: State<'_, TeamState>, routine: routines::Routine) -> Result<routines::RoutineView, String> {
    let team = state.0.clone();
    blocking(move || team.routine_save(routine)).await?
}

/// `action`: "pause", "resume", "delete" or "run" (now, as a test run).
#[tauri::command]
pub async fn team_routine_action(state: State<'_, TeamState>, id: String, action: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || match action.as_str() {
        "pause" => team.routine_set_paused(&id, true),
        "resume" => team.routine_set_paused(&id, false),
        "delete" => team.routine_delete(&id),
        "run" => team.routine_fire(&id, "test").map(|_| ()),
        other => Err(format!("Acción desconocida: {other}")),
    })
    .await?
}

#[tauri::command]
pub async fn team_routine_runs(state: State<'_, TeamState>, id: String) -> Result<Vec<routines::RoutineRun>, String> {
    Ok(state.0.routine_runs(&id))
}

fn downloads(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().download_dir().map_err(|e| format!("No encuentro tu carpeta de descargas: {e}"))
}

/// The address a calendar app on this computer can follow to see the bots' coming runs.
#[tauri::command]
pub async fn team_calendar_url(state: State<'_, TeamState>) -> Result<String, String> {
    let team = state.0.clone();
    blocking(move || {
        let port = (team.mcp_port)()?;
        Ok(format!("http://127.0.0.1:{port}/calendar/{}.ics", team.calendar_token()?))
    })
    .await?
}

/// Saves the bots' coming runs as an .ics file in the user's Downloads; returns its path.
#[tauri::command]
pub async fn team_calendar_export(app: AppHandle, state: State<'_, TeamState>) -> Result<String, String> {
    let team = state.0.clone();
    let dir = downloads(&app)?;
    blocking(move || team.calendar_export_to(&dir)).await?
}

/// Saves a bot's template in the user's Downloads; returns the file's path.
#[tauri::command]
pub async fn team_export(app: AppHandle, state: State<'_, TeamState>, id: String) -> Result<String, String> {
    let team = state.0.clone();
    let dir = downloads(&app)?;
    blocking(move || team.export_template_to(&id, &dir)).await?
}

/// The bot templates found in the user's Downloads.
#[tauri::command]
pub async fn team_template_files(app: AppHandle) -> Result<Vec<templates::TemplateFile>, String> {
    let dir = downloads(&app)?;
    blocking(move || templates::list_files(&dir)).await
}

/// A new bot from a template: its JSON text, or one of the files listed by `team_template_files`.
#[tauri::command]
pub async fn team_import(app: AppHandle, state: State<'_, TeamState>, json: Option<String>, path: Option<String>) -> Result<Value, String> {
    let team = state.0.clone();
    let dir = downloads(&app)?;
    blocking(move || {
        let text = match (json, path) {
            (Some(j), _) if !j.trim().is_empty() => j,
            (_, Some(p)) => templates::read_file(&dir, &p)?,
            _ => return Err("Falta la plantilla".to_string()),
        };
        let (view, routines) = team.import_template(&text)?;
        Ok(json!({ "agent": view, "routines": routines }))
    })
    .await?
}

#[tauri::command]
pub async fn team_duplicate(state: State<'_, TeamState>, id: String) -> Result<AgentView, String> {
    let team = state.0.clone();
    blocking(move || team.duplicate(&id)).await?
}

#[tauri::command]
pub async fn team_messaging_status(state: State<'_, TeamState>) -> Result<messaging::Status, String> {
    let team = state.0.clone();
    blocking(move || team.messaging_status()).await
}

/// Saves the Telegram connection; `token` only when it changes (it goes to the credential store).
#[tauri::command]
pub async fn team_messaging_save(state: State<'_, TeamState>, token: Option<String>, agent: String, enabled: bool) -> Result<messaging::Status, String> {
    let team = state.0.clone();
    blocking(move || team.messaging_save(token, agent, enabled)).await?
}

#[tauri::command]
pub async fn team_messaging_pair(state: State<'_, TeamState>) -> Result<String, String> {
    Ok(state.0.messaging_pair())
}

#[tauri::command]
pub async fn team_messaging_forget(state: State<'_, TeamState>, person: i64) -> Result<(), String> {
    state.0.messaging_forget(person);
    Ok(())
}

#[tauri::command]
pub async fn team_messaging_disconnect(state: State<'_, TeamState>) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.messaging_disconnect()).await?
}

#[tauri::command]
pub async fn team_dm_status(state: State<'_, TeamState>, platform: String) -> Result<dm::DmStatus, String> {
    state.0.dm_status(&platform)
}

#[tauri::command]
pub async fn team_dm_login_start(platform:String)->Result<Value,String> {
    if platform!="wechat" {return Err("Esta conexión no utiliza inicio de sesión QR".into());}
    blocking(dm_wechat::begin_login).await?
}

#[tauri::command]
pub async fn team_dm_login_poll(platform:String,qrcode:String,endpoint:String,pin:Option<String>)->Result<Value,String> {
    if platform!="wechat" {return Err("Esta conexión no utiliza inicio de sesión QR".into());}
    blocking(move ||dm_wechat::poll_login(&qrcode,&endpoint,pin.as_deref())).await?
}

/// Saves Discord or Slack; `token` only when it changes (it goes to the credential store).
#[tauri::command]
pub async fn team_dm_save(state: State<'_, TeamState>, platform: String, token: Option<String>, agent: String, enabled: bool, connection: Option<dm::DmConnection>) -> Result<dm::DmStatus, String> {
    let team = state.0.clone();
    blocking(move || team.dm_save(&platform, token, agent, enabled, connection)).await?
}

/// Pairs a person by their user id: opens a DM with them.
#[tauri::command]
pub async fn team_dm_add(state: State<'_, TeamState>, platform: String, user: String) -> Result<dm::DmStatus, String> {
    let team = state.0.clone();
    blocking(move || team.dm_add(&platform, &user)).await?
}

#[tauri::command]
pub async fn team_dm_remove(state: State<'_, TeamState>, platform: String, user: String) -> Result<(), String> {
    state.0.dm_remove(&platform, &user)
}

#[tauri::command]
pub async fn team_dm_disconnect(state: State<'_, TeamState>, platform: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.dm_disconnect(&platform)).await?
}

#[tauri::command]
pub async fn team_channel_memories(state: State<'_, TeamState>, id: String) -> Result<Value, String> {
    let team = state.0.clone();
    blocking(move || json!({ "memories": team.channel_memories(&id), "summary": channel_extras::summary(&team.paths, &id) })).await
}

#[tauri::command]
pub async fn team_channel_forget(state: State<'_, TeamState>, id: String, memory_id: String) -> Result<(), String> {
    state.0.channel_forget(&id, &memory_id)
}

/// The key of a bot's custom OpenAI-compatible endpoint (credential store); empty removes it.
#[tauri::command]
pub async fn team_set_endpoint_key(state: State<'_, TeamState>, id: String, key: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.set_endpoint_key(&id, &key)).await?
}

/// How full each conversation's context is: "agent/thread" -> {tokens, window}.
#[tauri::command]
pub fn team_context_use(state: State<'_, TeamState>) -> Value {
    state.0.context_use()
}

#[tauri::command]
pub fn team_extensions(state: State<'_, TeamState>, id: String) -> Value {
    json!({ "servers": state.0.mcp_servers(&id), "skills": state.0.skills(&id) })
}

/// Adds or replaces one of a bot's MCP servers; `secrets` maps names to values (empty keeps the stored one).
#[tauri::command]
pub async fn team_mcp_save(state: State<'_, TeamState>, id: String, server: extensions::McpServer, secrets: std::collections::BTreeMap<String, String>) -> Result<extensions::McpServer, String> {
    let team = state.0.clone();
    blocking(move || team.mcp_save(&id, extensions::McpServer { added_by: "user".into(), ..server }, secrets)).await?
}

#[tauri::command]
pub async fn team_mcp_remove(state: State<'_, TeamState>, id: String, name: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.mcp_remove(&id, &name)).await?
}

#[tauri::command]
pub fn team_mcp_toggle(state: State<'_, TeamState>, id: String, name: String, enabled: bool) -> Result<(), String> {
    state.0.mcp_toggle(&id, &name, enabled)
}

#[tauri::command]
pub async fn team_skill_save(state: State<'_, TeamState>, id: String, name: String, description: String, instructions: String) -> Result<extensions::Skill, String> {
    let team = state.0.clone();
    blocking(move || team.skill_save(&id, &name, &description, &instructions)).await?
}

#[tauri::command]
pub async fn team_skill_remove(state: State<'_, TeamState>, id: String, name: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.skill_remove(&id, &name)).await?
}

#[tauri::command]
pub async fn team_marketplace_package(state: State<'_, TeamState>, id: String, package: String, files: Option<Vec<(String, String)>>) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.marketplace_package(&id, &package, files)).await?
}

#[tauri::command]
pub async fn team_marketplace_probe(state: State<'_, TeamState>, id: String, name: String) -> Result<usize, String> {
    let team = state.0.clone();
    blocking(move || team.marketplace_probe(&id, &name)).await?
}

#[tauri::command]
pub fn team_tables(state: State<'_, TeamState>) -> Vec<tables::TableSummary> {
    state.0.tables()
}

#[tauri::command]
pub fn team_table(state: State<'_, TeamState>, id: String) -> Result<tables::Table, String> {
    state.0.table(&id)
}

#[tauri::command]
pub async fn team_table_create(state: State<'_, TeamState>, name: String, description: String, columns: Vec<tables::Column>) -> Result<tables::Table, String> {
    let team = state.0.clone();
    blocking(move || team.table_create(&name, &description, columns, "user")).await?
}

#[tauri::command]
pub async fn team_table_save_meta(state: State<'_, TeamState>, id: String, name: String, description: String, bots_write: bool) -> Result<tables::TableSummary, String> {
    let team = state.0.clone();
    blocking(move || team.table_save_meta(&id, &name, &description, bots_write)).await?
}

#[tauri::command]
pub async fn team_table_add_column(state: State<'_, TeamState>, id: String, column: tables::Column) -> Result<tables::Column, String> {
    let team = state.0.clone();
    blocking(move || team.table_add_column(&id, column, "user")).await?
}

#[tauri::command]
pub async fn team_table_remove_column(state: State<'_, TeamState>, id: String, name: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.table_remove_column(&id, &name)).await?
}

#[tauri::command]
pub async fn team_table_delete(state: State<'_, TeamState>, id: String) -> Result<(), String> {
    let team = state.0.clone();
    blocking(move || team.table_delete(&id)).await?
}

#[tauri::command]
pub async fn team_table_insert(state: State<'_, TeamState>, id: String, rows: Vec<serde_json::Map<String, Value>>) -> Result<Vec<tables::Row>, String> {
    let team = state.0.clone();
    blocking(move || team.table_insert(&id, rows, "user")).await?
}

#[tauri::command]
pub async fn team_table_update_row(state: State<'_, TeamState>, id: String, row: String, values: serde_json::Map<String, Value>) -> Result<tables::Row, String> {
    let team = state.0.clone();
    blocking(move || team.table_update_row(&id, &row, values, "user")).await?
}

#[tauri::command]
pub async fn team_table_delete_rows(state: State<'_, TeamState>, id: String, rows: Vec<String>) -> Result<usize, String> {
    let team = state.0.clone();
    blocking(move || team.table_delete_rows(&id, &rows, "user")).await?
}

/// Saves a table as CSV in the user's Downloads; returns the file's path.
#[tauri::command]
pub async fn team_table_export(app: AppHandle, state: State<'_, TeamState>, id: String) -> Result<String, String> {
    let team = state.0.clone();
    let dir = downloads(&app)?;
    blocking(move || team.table_export_to(&id, &dir)).await?
}

/// A message into the running turn of a thread; `now` interrupts it so the bot reads it at once.
#[tauri::command]
pub async fn team_steer(state: State<'_, TeamState>, id: String, thread: Option<String>, text: String, now: bool) -> Result<Message, String> {
    let team = state.0.clone();
    blocking(move || team.steer(&id, thread.as_deref().unwrap_or(""), &text, now)).await?
}

/// Which agent CLIs are installed: cli id -> found on the PATH.
#[tauri::command]
pub async fn team_detect_clis() -> Result<HashMap<String, bool>, String> {
    blocking(acp::detect_all).await
}

#[cfg(test)]
mod tests;
