import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { MascotSource } from "../store/useMascotStore";

/** Mirrors `team::store::Profile` (Rust) */
export interface TeamProfile {
  id: string;
  name: string;
  title: string;
  description: string;
  instructions: string;
  /** "cli" = an agent CLI does the thinking; "api" = a provider API (key from Ajustes) */
  connection: "cli" | "api";
  /** one of TEAM_CLIS */
  cli: string;
  /** one of TEAM_PROVIDERS, used when connection is "api" */
  provider: TeamProvider;
  /** how the bot looks: a mascot avatar source; null = the default look */
  avatar: MascotSource | null;
  model: string;
  effort: string;
  /** ask = every risky tool needs your OK; edits = file edits go through; full = no checks */
  permission: "ask" | "edits" | "full";
  projectDirs: string[];
  createdAt: number;
  sessionId: string | null;
  /** the program line of a custom ACP agent (cli "acp") */
  customCommand: string;
  /** while true, queued messages wait */
  queuePaused: boolean;
  /** side threads that may run at once (1-8) */
  taskLimit: number;
  /** where a turn goes on when its CLI's account hits its usage limit, in order */
  backups: { cli: string; model: string }[];
  /** Computer Use: may see the screen and use the mouse and keyboard */
  computerUse: boolean;
  /** API bots: the address of a custom endpoint, or another address for Ollama / LM Studio */
  endpoint: string;
}

export type AgentStatus = "idle" | "working" | "waiting";

export interface TeamAgent extends TeamProfile {
  status: AgentStatus;
  queued: number;
  workspace: string;
  /** threads with a running turn ("" = its own chat) */
  running: string[];
}

export type MsgKind = "in" | "out" | "sent" | "error" | "note";

export interface TeamMessage {
  id: string;
  agentId: string;
  /** "user", "maquina" or an agent id */
  from: string;
  to: string;
  kind: MsgKind;
  text: string;
  expectsReply: boolean;
  replyTo: string | null;
  depth: number;
  at: number;
  /** the agent's thread; missing or "" = its own chat; "c-…" = its work in a channel */
  thread?: string;
  channelTask?: string;
  replyThread?: string;
  /** the routine run this message started */
  routineRun?: string;
  /** Automatic workflow step; name is the execution's snapshot name (optional in older logs). */
  workflow?: { run: string; step: string; name?: string };
  /** a routine answer with nothing to report: shown folded, never unread */
  quiet?: boolean;
  /** a note of the agent's change to its own instructions */
  change?: { before: string; after: string };
  /** files that came with this message */
  attachments?: Attachment[];
  /** sent by the user while the bot worked: "soft", or "now" when it interrupted the turn */
  steer?: "soft" | "now";
}

/** A file in a conversation (a stored copy) */
export interface Attachment {
  name: string;
  path: string;
  size: number;
  mime: string;
  /** a page the bot shows inside the chat, sandboxed and offline */
  view?: boolean;
  /** Observed financial data, obtained by Maquina's read-only market tool. */
  marketQuote?: import("./marketQuote").MarketQuote;
}

/** One of a bot's own MCP servers: a program it starts (command) or a running server (url) */
export interface McpServer {
  name: string;
  command: string;
  args: string[];
  url: string;
  /** names of its secrets (environment variables; TOKEN for HTTP); the values stay in the credential store */
  secrets: string[];
  enabled: boolean;
  /** "user" or the bot that proposed it */
  addedBy?: string;
  addedAt?: number;
}

export interface BotSkill {
  name: string;
  description: string;
  instructions: string;
  path: string;
}

/** Shared data tables (team/tables.rs) */
export type TableColumnKind = "text" | "number" | "bool" | "date";
export interface TableColumn { name: string; kind: TableColumnKind }
export type TableValue = string | number | boolean;
export interface TableRow { id: string; values: Record<string, TableValue>; createdAt: number; updatedAt: number; updatedBy: string }
export interface DataTableSummary { id: string; name: string; description: string; columns: TableColumn[]; rows: number; botsWrite: boolean; createdBy: string; updatedAt: number }
export interface DataTable extends Omit<DataTableSummary, "rows"> { rows: TableRow[]; createdAt: number }

/** The reactions the user can give */
export const REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "👀"] as const;

export interface Reaction {
  message: string;
  thread: string;
  emoji: string;
  at: number;
  /** the agent was told */
  reported: boolean;
}

/** A side thread of an agent (a tab next to its own chat) */
export interface TeamThread {
  id: string;
  agentId: string;
  title: string;
  titleSource: "auto" | "agent" | "user";
  kind: "task" | "channel";
  channelId: string | null;
  sessionId: string | null;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastReplyAt: number;
  readAt: number;
  /** "user" or the agent that started it */
  startedBy: string;
  /** where it was branched from, and how many messages it starts with */
  branch: { sourceThread: string; sourceMessage: string; copied: number } | null;
  error: string | null;
  /** the routine whose runs go to this thread */
  routineId: string | null;
  status: "running" | "waiting" | "queued" | "idle";
  queued: number;
}

export interface TeamChannel {
  id: string;
  name: string;
  purpose: string;
  members: string[];
  lead: string | null;
  archived: boolean;
  hue: number;
  createdAt: number;
  updatedAt: number;
  readAt: number;
  lastMessageAt: number;
  waitingLead: string[];
  /** members with open work here */
  working: string[];
  /** the lead is deciding who answers */
  routing: boolean;
  /** tasks stopped or failed, waiting for Continue, Reassign or Cancel */
  stopped: number;
}

export interface ChannelMessage {
  id: string;
  channelId: string;
  /** "user", "maquina" or an agent id */
  author: string;
  /** "note" is an activity line (routing, a reassignment) */
  kind: "message" | "note" | "error";
  text: string;
  replyTo: string | null;
  task: string | null;
  at: number;
  attachments?: Attachment[];
}

export type ChannelTaskStatus = "queued" | "running" | "done" | "failed" | "stopped" | "cancelled";

export interface ChannelTask {
  id: string;
  channelId: string;
  /** the channel message it answers */
  request: string;
  owner: string;
  /** "user" or the agent that assigned it */
  requester: string;
  instruction: string;
  followUps: string[];
  status: ChannelTaskStatus;
  reason: string | null;
  parent: string | null;
  createdAt: number;
  updatedAt: number;
}

export type RoutineSchedule =
  | { kind: "once"; at: number }
  | { kind: "interval"; minutes: number }
  | { kind: "daily"; time: string; days: number[] }
  | { kind: "cron"; expr: string }
  | { kind: "manual" };

export interface Routine {
  id: string;
  ownerKind: "agent" | "channel";
  /** agent or channel id */
  owner: string;
  name: string;
  instruction: string;
  schedule: RoutineSchedule;
  /** for an agent: its own chat, or a thread of the routine */
  runIn: "chat" | "thread";
  paused: boolean;
  createdAt: number;
  updatedAt: number;
  nextRun: number | null;
  /** agents that get the answer of each run that succeeds (a routine flow) */
  then: string[];
  /** its webhook's secret; send "new" to make one, null to turn it off */
  webhook: string | null;
}

export type RoutineRunStatus = "queued" | "running" | "succeeded" | "quiet" | "failed" | "skipped" | "interrupted" | "sent";

export interface RoutineRun {
  id: string;
  routineId: string;
  source: "schedule" | "test" | "webhook";
  status: RoutineRunStatus;
  error: string | null;
  summary: string;
  thread: string;
  startedAt: number;
  finishedAt: number | null;
}

/** A routine with its newest runs (newest first) */
export interface RoutineView extends Routine {
  runs: RoutineRun[];
  /** the address of its webhook on this computer */
  webhookUrl: string | null;
}

/** The id a routine's messages carry as their sender */
export const routineSender = (id: string) => `routine:${id}`;
export const routineOf = (sender: string) => (sender.startsWith("routine:") ? sender.slice(8) : null);

export interface TeamRequest {
  id: string;
  agentId: string;
  /** the thread whose turn asks ("" = its own chat) */
  thread: string;
  kind: "ask" | "approve";
  question: string;
  options: string[];
  tool: string | null;
  input: unknown;
  at: number;
}

export interface TeamMemory {
  id: string;
  text: string;
  at: number;
}

export const DIRECTOR_ID = "director";
export const TEAM_CLIS = ["claude", "codex", "opencode", "antigravity", "gemini", "qwen", "kimi", "cline", "copilot", "cursor", "goose", "devin", "hermes", "acp"] as const;
/** The CLIs Maquina talks to through the Agent Client Protocol */
export const ACP_CLIS = new Set<string>(["gemini", "qwen", "kimi", "cline", "copilot", "cursor", "goose", "devin", "hermes", "acp"]);
/** "custom" is any OpenAI-compatible endpoint; ollama and lmstudio run on this computer */
export const TEAM_PROVIDERS = ["anthropic", "openai", "gemini", "opencode", "deepseek", "openrouter", "ollama", "lmstudio", "custom"] as const;
export type TeamProvider = string;

export const CLI_LABEL: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  qwen: "Qwen Code",
  kimi: "Kimi Code",
  cline: "Cline",
  copilot: "GitHub Copilot",
  cursor: "Cursor",
  goose: "Goose",
  devin: "Devin",
  hermes: "Hermes",
  acp: "Agente ACP propio",
};

/** Where one thread's messages, progress and timers live in the store: the bare agent id for its own chat */
export const laneKey = (agentId: string, thread?: string | null) => (thread ? `${agentId}/${thread}` : agentId);

/** A channel thread holds an agent's work in a channel: never shown as one of its chats */
export const isChannelThread = (thread?: string | null) => !!thread && thread.startsWith("c-");

export const emptyProfile = (): TeamProfile => ({
  id: "",
  name: "",
  title: "",
  description: "",
  instructions: "",
  connection: "cli",
  cli: "claude",
  provider: "anthropic",
  avatar: null,
  model: "default",
  effort: "default",
  permission: "ask",
  projectDirs: [],
  createdAt: 0,
  sessionId: null,
  customCommand: "",
  queuePaused: false,
  taskLimit: 4,
  backups: [],
  computerUse: false,
  endpoint: "",
});

export interface ChannelDraft {
  id?: string;
  name: string;
  purpose: string;
  members: string[];
  lead: string | null;
  hue: number;
}

/** A saved login, card or wallet account reference. Wallet references do not imply authentication or payment consent. */
export interface VaultItem {
  id: string;
  name: string;
  /** the site of a login or wallet; empty for cards */
  host: string;
  /** the user of a login, card holder, or wallet email */
  username: string;
  kind: "login" | "card" | "link" | "shop_pay";
  /** whether the login has a 2FA secret saved */
  hasTotp: boolean;
  /** a card's last four digits */
  last4: string;
  /** a card's expiry, "MM/YY" */
  expiry: string;
}

export type WalletProvider = "link" | "shop_pay";
export interface WalletConnection {
  provider: WalletProvider;
  status: "disconnected" | "pending" | "connected";
  email: string | null;
  verificationUrl: string | null;
  code: string | null;
  expiresAt: number | null;
  interval: number;
}

export const team = {
  walletConnect: (provider: WalletProvider) => invoke<WalletConnection>("team_wallet_connect", { provider }),
  walletStatus: (provider: WalletProvider, poll = false) => invoke<WalletConnection>("team_wallet_status", { provider, poll }),
  walletDisconnect: (provider: WalletProvider) => invoke<void>("team_wallet_disconnect", { provider }),
  vaultList: () => invoke<VaultItem[]>("team_vault_list"),
  /** password / totpSecret: omit or "" to keep the one already saved (when editing) */
  vaultSave: (name: string, host: string, username: string, password?: string, totpSecret?: string) =>
    invoke<VaultItem>("team_vault_save", { name, host, username, password: password ?? null, totpSecret: totpSecret ?? null }),
  vaultSaveCard: (name: string, holder: string, number: string, expiry: string, cvc: string) =>
    invoke<VaultItem>("team_vault_save_card", { name, holder, number, expiry, cvc }),
  vaultSaveWallet: (name: string, provider: "link" | "shop_pay", email: string) =>
    invoke<VaultItem>("team_vault_save_wallet", { name, provider, email }),
  vaultDelete: (id: string) => invoke<void>("team_vault_delete", { id }),
  list: () => invoke<TeamAgent[]>("team_list"),
  save: (profile: TeamProfile) => invoke<TeamAgent>("team_save", { profile }),
  remove: (id: string) => invoke<void>("team_delete", { id }),
  /** thread: "" or missing = its own chat */
  messages: (id: string, limit?: number, thread?: string) => invoke<TeamMessage[]>("team_messages", { id, thread: thread || null, limit: limit ?? null }),
  /** thread: "" = its own chat, "new" = start a side thread with this message, or a side thread id */
  /** a message into the running turn of a thread; `now` interrupts it so the bot reads it at once */
  steer: (id: string, thread: string, text: string, now: boolean) => invoke<TeamMessage>("team_steer", { id, thread: thread || null, text, now }),
  send: (id: string, text: string, thread?: string, replyTo?: string, attachments?: Attachment[]) =>
    invoke<TeamMessage>("team_send", { id, text, thread: thread || null, replyTo: replyTo ?? null, attachments: attachments ?? null }),
  /** stores a file the user attached (base64 data) for a bot or a channel */
  upload: (ownerKind: "agent" | "channel", owner: string, name: string, data: string) =>
    invoke<Attachment>("team_upload", { ownerKind, owner, name, data }),
  /** an image of the bots' folders as a data URL */
  filePreview: (path: string) => invoke<string>("team_file_preview", { path }),
  reactions: (id: string) => invoke<Reaction[]>("team_reactions", { id }),
  react: (id: string, thread: string, messageId: string, emoji: string, on: boolean) =>
    invoke<void>("team_react", { id, thread: thread || null, messageId, emoji, on }),
  deleteMessage: (id: string, thread: string, messageId: string) => invoke<void>("team_delete_message", { id, thread: thread || null, messageId }),
  undoInstructions: (id: string, thread: string, messageId: string) =>
    invoke<void>("team_instructions_undo", { id, thread: thread || null, messageId }),
  /** with a thread, stops only that thread ("" = its own chat); without, all of the agent's work */
  stop: (id: string, thread?: string) => invoke<void>("team_stop", { id, thread: thread ?? null }),
  newSession: (id: string, thread?: string) => invoke<void>("team_new_session", { id, thread: thread || null }),
  requests: () => invoke<TeamRequest[]>("team_requests"),
  answer: (requestId: string, answer: { text?: string; allow?: boolean; always?: boolean }) =>
    invoke<void>("team_answer", { requestId, answer }),
  memories: (id: string) => invoke<TeamMemory[]>("team_memories", { id }),
  remember: (id: string, text: string) => invoke<TeamMemory>("team_remember", { id, text }),
  forget: (id: string, memoryId: string) => invoke<void>("team_forget", { id, memoryId }),
  /** API keys for the bots connected by API; kept only in memory by the backend */
  setCredentials: (creds: Record<string, string>, connections?: Record<string, { endpoint: string; protocol?: string }>) => invoke<void>("team_set_credentials", { creds, connections }),

  queue: (id: string) => invoke<TeamMessage[]>("team_queue", { id }),
  /** "cancel" takes a waiting message out; "thread" moves it to a new side thread */
  queueAction: (id: string, messageId: string, action: "cancel" | "thread") =>
    invoke<TeamThread | null>("team_queue_action", { id, messageId, action }),
  setPaused: (id: string, paused: boolean) => invoke<void>("team_set_paused", { id, paused }),

  /** without an id: the side threads of every agent */
  threads: (id?: string) => invoke<TeamThread[]>("team_threads", { id: id ?? null }),
  threadAction: (id: string, thread: string, action: "rename" | "archive" | "restore" | "delete" | "read", title?: string) =>
    invoke<void>("team_thread_action", { id, thread, action, title: title ?? null }),
  /** a new side thread with a copy of `thread` ("" = its own chat) up to one of the agent's answers */
  branch: (id: string, thread: string, messageId: string) => invoke<TeamThread>("team_thread_branch", { id, thread: thread || null, messageId }),
  /** which agent CLIs are installed */
  /** the next session of the thread starts from its recent conversation */
  compact: (id: string, thread?: string) => invoke<void>("team_compact", { id, thread: thread || null }),
  /** saves the bot's template in Downloads; returns the file's path */
  exportBot: (id: string) => invoke<string>("team_export", { id }),
  templateFiles: () => invoke<{ path: string; name: string; modified: number }[]>("team_template_files"),
  importBot: (src: { json?: string; path?: string }) =>
    invoke<{ agent: TeamAgent; routines: number }>("team_import", { json: src.json ?? null, path: src.path ?? null }),
  duplicate: (id: string) => invoke<TeamAgent>("team_duplicate", { id }),
  /** the key of a bot's custom endpoint, kept in the credential store; empty removes it */
  /** how full each conversation's context is: "agent/thread" (main for the chat) -> tokens and the model's window (0 = unknown) */
  tables: () => invoke<DataTableSummary[]>("team_tables"),
  table: (id: string) => invoke<DataTable>("team_table", { id }),
  tableCreate: (name: string, description: string, columns: TableColumn[]) => invoke<DataTable>("team_table_create", { name, description, columns }),
  tableSaveMeta: (id: string, name: string, description: string, botsWrite: boolean) => invoke<DataTableSummary>("team_table_save_meta", { id, name, description, botsWrite }),
  tableAddColumn: (id: string, column: TableColumn) => invoke<TableColumn>("team_table_add_column", { id, column }),
  tableRemoveColumn: (id: string, name: string) => invoke<void>("team_table_remove_column", { id, name }),
  tableDelete: (id: string) => invoke<void>("team_table_delete", { id }),
  tableInsert: (id: string, rows: Record<string, TableValue | null>[]) => invoke<TableRow[]>("team_table_insert", { id, rows }),
  /** null or "" empties a cell */
  tableUpdateRow: (id: string, row: string, values: Record<string, TableValue | null>) => invoke<TableRow>("team_table_update_row", { id, row, values }),
  tableDeleteRows: (id: string, rows: string[]) => invoke<number>("team_table_delete_rows", { id, rows }),
  /** saves it as CSV in Downloads; returns the path */
  tableExport: (id: string) => invoke<string>("team_table_export", { id }),
  extensions: (id: string) => invoke<{ servers: McpServer[]; skills: BotSkill[] }>("team_extensions", { id }),
  /** `secrets`: name -> value; an empty value keeps the stored one */
  mcpSave: (id: string, server: McpServer, secrets: Record<string, string>) => invoke<McpServer>("team_mcp_save", { id, server, secrets }),
  mcpRemove: (id: string, name: string) => invoke<void>("team_mcp_remove", { id, name }),
  mcpToggle: (id: string, name: string, enabled: boolean) => invoke<void>("team_mcp_toggle", { id, name, enabled }),
  skillSave: (id: string, name: string, description: string, instructions: string) => invoke<BotSkill>("team_skill_save", { id, name, description, instructions }),
  skillRemove: (id: string, name: string) => invoke<void>("team_skill_remove", { id, name }),
  contextUse: () => invoke<Record<string, { tokens: number; window: number }>>("team_context_use"),
  /** the address a calendar app on this computer can follow, and an .ics export to Downloads */
  calendarUrl: () => invoke<string>("team_calendar_url"),
  calendarExport: () => invoke<string>("team_calendar_export"),
  setEndpointKey: (id: string, key: string) => invoke<void>("team_set_endpoint_key", { id, key }),
  detectClis: () => invoke<Record<string, boolean>>("team_detect_clis"),

  /** the browser tabs of a bot: which exist and which one is on top (the bot's tools and the panel follow it) */
  botTabs: (id: string) => invoke<[BotTab[], number]>("team_bot_tabs", { agent: id }).then(([tabs, active]) => ({ tabs, active })),
  botTabOpen: (id: string, url: string) => invoke<BotTab>("team_bot_tab_open", { agent: id, url }),
  botTabSwitch: (id: string, tab: number) => invoke<void>("team_bot_tab_switch", { agent: id, tab }),
  botTabClose: (id: string, tab: number) => invoke<void>("team_bot_tab_close", { agent: id, tab }),

  channels: () => invoke<TeamChannel[]>("team_channels"),
  saveChannel: (c: ChannelDraft) => invoke<TeamChannel>("team_channel_save", { channel: { id: "", ...c } }),
  channelAction: (id: string, action: "archive" | "restore" | "delete" | "read") => invoke<void>("team_channel_action", { id, action }),
  channelMessages: (id: string, limit?: number) => invoke<ChannelMessage[]>("team_channel_messages", { id, limit: limit ?? null }),
  channelTasks: (id: string) => invoke<ChannelTask[]>("team_channel_tasks", { id }),
  channelSend: (id: string, text: string, recipients?: string[], replyTo?: string, attachments?: Attachment[]) =>
    invoke<ChannelMessage>("team_channel_send", { id, text, recipients: recipients ?? null, replyTo: replyTo ?? null, attachments: attachments ?? null }),
  /** without an owner: every routine */
  routines: (owner?: string) => invoke<RoutineView[]>("team_routines", { owner: owner ?? null }),
  saveRoutine: (routine: Omit<Routine, "createdAt" | "updatedAt" | "nextRun"> & Partial<Routine>) =>
    invoke<RoutineView>("team_routine_save", { routine: { createdAt: 0, updatedAt: 0, nextRun: null, ...routine } }),
  /** "run" runs it now as a test */
  routineAction: (id: string, action: "pause" | "resume" | "delete" | "run") => invoke<void>("team_routine_action", { id, action }),
  routineRuns: (id: string) => invoke<RoutineRun[]>("team_routine_runs", { id }),
  /** the channel's own memory and its current summary */
  channelMemories: (id: string) =>
    invoke<{ memories: TeamMemory[]; summary: { text: string; through: string; at: number } | null }>("team_channel_memories", { id }),
  channelForget: (id: string, memoryId: string) => invoke<void>("team_channel_forget", { id, memoryId }),
  channelTask: (id: string, task: string, action: "stop" | "continue" | "cancel" | "reassign", agent?: string) =>
    invoke<void>("team_channel_task", { id, task, action, agent: agent ?? null }),
};

/** One of a bot's browser tabs, as the panel's strip shows it. */
export interface BotTab {
  tab: number;
  url: string;
  title: string;
}

export interface TeamEvents {
  browserShow?: (p: { agentId: string }) => void;
  browserTabs?: (p: { agentId: string; tabs: BotTab[]; active: number }) => void;
  changed: () => void;
  message: (m: TeamMessage) => void;
  progress: (p: { agentId: string; thread?: string; text: string }) => void;
  request: (r: TeamRequest) => void;
  requestDone: (p: { id: string }) => void;
  channelsChanged?: () => void;
  channelMessage?: (m: ChannelMessage) => void;
  routinesChanged?: () => void;
  workflowApproval?: (p: { id: string; step: string; name: string; question: string }) => void;
  reactionsChanged?: (p: { agentId: string }) => void;
  messageDeleted?: (p: { agentId: string; thread: string; id: string }) => void;
}

export async function listenTeam(on: TeamEvents): Promise<UnlistenFn> {
  const offs = await Promise.all([
    listen<{ agentId: string }>("bot-browser-show", (e) => on.browserShow?.(e.payload)),
    listen<{ agentId: string; tabs: BotTab[]; active: number }>("bot-browser-tabs", (e) => on.browserTabs?.(e.payload)),
    listen("team-changed", () => on.changed()),
    listen<TeamMessage>("team-message", (e) => on.message(e.payload)),
    listen<{ agentId: string; thread?: string; text: string }>("team-progress", (e) => on.progress(e.payload)),
    listen<TeamRequest>("team-request", (e) => on.request(e.payload)),
    listen<{ id: string }>("team-request-done", (e) => on.requestDone(e.payload)),
    listen("team-channels-changed", () => on.channelsChanged?.()),
    listen<ChannelMessage>("team-channel-message", (e) => on.channelMessage?.(e.payload)),
    listen("team-routines-changed", () => on.routinesChanged?.()),
    listen<{ id: string; step: string; name: string; question: string }>("team-workflow-approval", (e) => on.workflowApproval?.(e.payload)),
    listen<{ agentId: string }>("team-reactions", (e) => on.reactionsChanged?.(e.payload)),
    listen<{ agentId: string; thread: string; id: string }>("team-message-deleted", (e) => on.messageDeleted?.(e.payload)),
  ]);
  return () => offs.forEach((off) => off());
}
