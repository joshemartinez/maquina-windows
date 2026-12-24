import { create } from "zustand";
import { isTauriEnvironment } from "../lib/tauriBridge";
import {
  DIRECTOR_ID,
  isChannelThread,
  laneKey,
  listenTeam,
  team,
  type BotTab,
  type ChannelMessage,
  type ChannelTask,
  type TeamAgent,
  type TeamChannel,
  type TeamMessage,
  type Attachment,
  type Reaction,
  type RoutineView,
  type TeamRequest,
  type TeamThread,
} from "../lib/team";
import { toast } from "../lib/toast";
import { notifyDesktop } from "../lib/notify";
import { useSettingsStore } from "./useSettingsStore";
import { allProviders, providerCredentials } from "../lib/aiProviders";
import { useViewStore } from "./useViewStore";
import { playActionSound, playCompletionSound } from "../lib/appSounds";
import { createTeamSoundFeedback } from "../lib/teamSoundEvents";
import { useBotSidePanelStore } from "./useBotSidePanelStore";

/** The API bots think with the keys saved in Ajustes: the backend gets a copy in memory, renewed when they change */
function pushCredentials() {
  const p = useSettingsStore.getState().providers;
  const connections = allProviders(p).map(provider => [provider.id, providerCredentials(provider.id, p)] as const);
  void team
    .setCredentials(Object.fromEntries(connections.map(([id, value]) => [id, value.apiKey])), Object.fromEntries(connections.map(([id, value]) => [id, { endpoint: value.endpoint, protocol: value.protocol }])))
    .catch(() => {});
}

/** Progress notes kept per thread while it works (newest last) */
const MAX_PROGRESS = 6;
/** Which side threads are open as tabs, per agent: a view of this device only (closing a tab keeps the thread) */
const TABS_KEY = "maquina:thread-tabs:v1";

function loadTabs(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(TABS_KEY);
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function saveTabs(tabs: Record<string, string[]>) {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(tabs));
  } catch {
    /* private window: tabs stay for this session */
  }
}

const NOTIFY_KEY = "maquina:bots-notify:v1";

function loadNotify(): boolean {
  try {
    return localStorage.getItem(NOTIFY_KEY) !== "0";
  } catch {
    return true;
  }
}

const inBackground = () => typeof document !== "undefined" && (document.hidden || !document.hasFocus());

/** An in-app notification for an answer that arrives while looking elsewhere or in the background */
function backgroundNotice(
  s: { notify: boolean; agents: TeamAgent[]; pane: BotsPane; selected: string; activeThread: Record<string, string> },
  m: TeamMessage
) {
  if (!s.notify || m.kind !== "out" || m.quiet || m.to !== "user" || isChannelThread(m.thread)) return;
  const seen =
    !inBackground() &&
    useViewStore.getState().view === "bots" &&
    s.pane === "agent" &&
    s.selected === m.agentId &&
    (s.activeThread[m.agentId] ?? "") === (m.thread ?? "");
  if (seen) return;
  const agent = s.agents.find((a) => a.id === m.agentId);
  const name = agent?.name ?? m.agentId;
  void notifyDesktop(name, m.text.replace(/\s+/g, " ").slice(0, 160), {
    tone: "done",
    botId: m.agentId,
    avatar: agent?.avatar ?? null,
    dedupeKey: `bot-msg:${m.agentId}:${m.thread ?? ""}`,
    onClick: () => {
      useViewStore.getState().setView("bots");
      useTeamStore.getState().select(m.agentId);
      if (m.thread) useTeamStore.getState().openThread(m.agentId, m.thread);
    },
  });
}

export type BotsPane = "agent" | "channel" | "tasks" | "routines" | "workflows" | "tables" | "connections" | "vault";

interface TeamState {
  ready: boolean;
  agents: TeamAgent[];
  /** Conversation log per thread (see `laneKey`), loaded on first view and kept live by events */
  messages: Record<string, TeamMessage[]>;
  /** Progress notes per thread */
  progress: Record<string, string[]>;
  /** Newest message of each agent's own chat, for the list of bots */
  last: Record<string, TeamMessage>;
  /** When each thread started its current turn (ms) */
  since: Record<string, number>;
  requests: TeamRequest[];
  /** agent id -> its side threads */
  threads: Record<string, TeamThread[]>;
  /** agent id -> the messages that wait for a turn */
  queues: Record<string, TeamMessage[]>;
  /** agent id -> the side threads open as tabs */
  tabs: Record<string, string[]>;
  /** agent id -> the open tab ("" = its own chat) */
  activeThread: Record<string, string>;
  channels: TeamChannel[];
  channelMessages: Record<string, ChannelMessage[]>;
  channelTasks: Record<string, ChannelTask[]>;
  routines: RoutineView[];
  /** agent id -> the user's reactions to its messages */
  reactions: Record<string, Reaction[]>;
  /** desktop notifications for answers, questions and channel replies while the window is in the background */
  notify: boolean;
  /** The Routines page shows only this agent or channel (null = all) */
  routineOwner: string | null;
  /** Text waiting to go into a channel's message box ("Enviar a un canal" from an agent's chat) */
  channelDraft: Record<string, string>;
  /** What the bots view shows on the right */
  pane: BotsPane;
  /** Each bot's browser tabs: which exist and which one the panel (and the bot's tools) act on */
  botTabs: Record<string, { tabs: BotTab[]; active: number }>;
  channel: string | null;
  open: boolean;
  selected: string;
  error: string | null;

  init: () => Promise<void>;
  refresh: () => Promise<void>;
  refreshChannels: () => Promise<void>;
  refreshRoutines: () => Promise<void>;
  loadReactions: (agentId: string) => Promise<void>;
  setNotify: (on: boolean) => void;
  showRoutines: (owner?: string | null) => void;
  load: (id: string, thread?: string) => Promise<void>;
  loadChannel: (id: string) => Promise<void>;
  setOpen: (open: boolean, select?: string) => void;
  select: (id: string) => void;
  selectChannel: (id: string) => void;
  showTasks: () => void;
  openThread: (agentId: string, thread: string) => void;
  closeTab: (agentId: string, thread: string) => void;
  setChannelDraft: (channelId: string, text: string | null) => void;
  send: (id: string, text: string, thread?: string, replyTo?: string, attachments?: Attachment[]) => Promise<TeamMessage>;
}

let started = false;
const sounds = createTeamSoundFeedback(playCompletionSound);

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");

export const useTeamStore = create<TeamState>((set, get) => ({
  ready: false,
  agents: [],
  messages: {},
  progress: {},
  last: {},
  since: {},
  requests: [],
  threads: {},
  queues: {},
  tabs: loadTabs(),
  activeThread: {},
  channels: [],
  channelMessages: {},
  channelTasks: {},
  routines: [],
  reactions: {},
  notify: loadNotify(),
  routineOwner: null,
  channelDraft: {},
  pane: "agent",
  botTabs: {},
  channel: null,
  open: false,
  selected: "",
  error: null,

  // one listener for the whole app; safe to call from every component that needs the team
  init: async () => {
    if (started) return;
    if (!isTauriEnvironment()) {
      set({ ready: true });
      return;
    }
    started = true;
    await listenTeam({
      browserShow: ({ agentId }) => {
        useViewStore.getState().setView("bots");
        get().select(agentId);
        useBotSidePanelStore.getState().openPane(agentId, "browser");
      },
      browserTabs: ({ agentId, tabs, active }) =>
        set((s) => ({ botTabs: { ...s.botTabs, [agentId]: { tabs, active } } })),
      changed: () => void get().refresh(),
      message: (m) => {
        sounds.message(m);
        backgroundNotice(get(), m);
        set((s) => {
          const key = laneKey(m.agentId, m.thread);
          const list = s.messages[key];
          // only logs that were loaded are kept live; the rest load in full when opened
          const messages = list && !list.some((x) => x.id === m.id) ? { ...s.messages, [key]: [...list, m] } : s.messages;
          // a finished turn clears its progress notes
          const done = m.kind === "out" || m.kind === "error";
          const progress = done ? { ...s.progress, [key]: [] } : s.progress;
          const since = done ? { ...s.since, [key]: 0 } : s.since;
          // a quiet routine answer is not news for the list of bots
          const last = m.thread || m.quiet || m.kind === "note" ? s.last : { ...s.last, [m.agentId]: m };
          return { messages, progress, since, last };
        });
      },
      progress: ({ agentId, thread, text }) =>
        set((s) => {
          const key = laneKey(agentId, thread);
          return {
            progress: { ...s.progress, [key]: [...(s.progress[key] ?? []), text].slice(-MAX_PROGRESS) },
            since: s.since[key] ? s.since : { ...s.since, [key]: Date.now() },
          };
        }),
      request: (r) => {
        set((s) => ({ requests: s.requests.some((x) => x.id === r.id) ? s.requests : [...s.requests, r] }));
        const s = get();
        if (!s.notify) return;
        const seen =
          !inBackground() &&
          useViewStore.getState().view === "bots" &&
          s.pane === "agent" &&
          s.selected === r.agentId &&
          (s.activeThread[r.agentId] ?? "") === (r.thread ?? "");
        const agent = s.agents.find((a) => a.id === r.agentId);
        const name = agent?.name ?? r.agentId;
        if (!seen && !isChannelThread(r.thread)) {
          void notifyDesktop(
            r.kind === "approve" ? `${name} necesita tu permiso` : `${name} te pregunta algo`,
            r.question,
            {
              tone: "blocked",
              botId: r.agentId,
              avatar: agent?.avatar ?? null,
              dedupeKey: `bot-req:${r.id}`,
              onClick: () => {
                useViewStore.getState().setView("bots");
                get().select(r.agentId);
                if (r.thread) get().openThread(r.agentId, r.thread);
              },
            }
          );
        } else if (isChannelThread(r.thread)) {
          const channelId = r.thread?.replace(/^channel:/, "") ?? "";
          void notifyDesktop(
            r.kind === "approve" ? `${name} necesita tu permiso en un canal` : `${name} te pregunta algo en un canal`,
            r.question,
            {
              tone: "blocked",
              botId: r.agentId,
              avatar: agent?.avatar ?? null,
              dedupeKey: `bot-req:${r.id}`,
              onClick: () => {
                useViewStore.getState().setView("bots");
                if (channelId) get().selectChannel(channelId);
              },
            }
          );
        }
      },
      requestDone: ({ id }) => set((s) => ({ requests: s.requests.filter((r) => r.id !== id) })),
      channelsChanged: () => void get().refreshChannels(),
      routinesChanged: () => void get().refreshRoutines(),
      workflowApproval: (p) => {
        if (!get().notify) return;
        void notifyDesktop(
          `El workflow «${p.name}» necesita tu aprobación`,
          p.question || "Esperando tu confirmación",
          {
            tone: "blocked",
            dedupeKey: `wf:${p.name}`,
            onClick: () => {
              useViewStore.getState().setView("bots");
              set({ pane: "workflows" });
            },
          }
        );
      },
      channelMessage: (m) => {
        sounds.channelMessage(m);
        const st = get();
        const seenChannel =
          !inBackground() &&
          useViewStore.getState().view === "bots" &&
          st.pane === "channel" &&
          st.channel === m.channelId;
        if (st.notify && !seenChannel && m.kind === "message" && m.author !== "user" && !m.author.startsWith("routine:")) {
          const c = st.channels.find((x) => x.id === m.channelId);
          const agent = st.agents.find((a) => a.id === m.author);
          const who = agent?.name ?? m.author;
          void notifyDesktop(`#${c?.name ?? "canal"} · ${who}`, m.text.replace(/\s+/g, " ").slice(0, 160), {
            tone: "info",
            botId: m.author,
            avatar: agent?.avatar ?? null,
            dedupeKey: `ch:${m.channelId}`,
            onClick: () => {
              useViewStore.getState().setView("bots");
              get().selectChannel(m.channelId);
            },
          });
        }
        set((s) => {
          const list = s.channelMessages[m.channelId];
          if (!list || list.some((x) => x.id === m.id)) return {};
          return { channelMessages: { ...s.channelMessages, [m.channelId]: [...list, m] } };
        });
      },
      reactionsChanged: ({ agentId }) => void get().loadReactions(agentId),
      messageDeleted: ({ agentId, thread, id }) =>
        set((s) => {
          const key = laneKey(agentId, thread);
          const list = s.messages[key];
          const last = s.last[agentId]?.id === id ? (() => { const l = { ...s.last }; delete l[agentId]; return l; })() : s.last;
          return { messages: list ? { ...s.messages, [key]: list.filter((m) => m.id !== id) } : s.messages, last };
        }),
    });
    pushCredentials();
    useSettingsStore.subscribe((s, prev) => {
      if (s.providers !== prev.providers) pushCredentials();
    });
    await Promise.all([get().refresh(), get().refreshChannels(), get().refreshRoutines()]);
    set({ ready: true });
  },

  refresh: async () => {
    try {
      const [agents, requests, allThreads] = await Promise.all([team.list(), team.requests(), team.threads()]);
      const threads: Record<string, TeamThread[]> = {};
      for (const t of allThreads) (threads[t.agentId] ??= []).push(t);
      // the messages that wait, for the agents that have any
      const waiting = agents.filter((a) => a.queued > 0);
      const lists = await Promise.all(waiting.map((a) => team.queue(a.id).catch(() => [] as TeamMessage[])));
      const queues: Record<string, TeamMessage[]> = {};
      waiting.forEach((a, i) => (queues[a.id] = lists[i]));
      set((s) => {
        // a thread that appeared since the last look opens as a tab (without taking focus)
        const tabs = { ...s.tabs };
        let tabsChanged = false;
        for (const [agentId, list] of Object.entries(threads)) {
          const before = new Set((s.threads[agentId] ?? []).map((t) => t.id));
          const open = tabs[agentId];
          if (!open) continue;
          const fresh = list.filter((t) => !t.archived && !before.has(t.id) && !open.includes(t.id) && s.ready);
          if (fresh.length) {
            tabs[agentId] = [...open, ...fresh.map((t) => t.id)];
            tabsChanged = true;
          }
        }
        if (tabsChanged) saveTabs(tabs);
        // a turn that is running gets a start time the first time it is seen
        const since: Record<string, number> = {};
        for (const a of agents) for (const t of a.running) since[laneKey(a.id, t)] = s.since[laneKey(a.id, t)] || Date.now();
        // an active thread that was deleted falls back to the agent's own chat
        const activeThread = { ...s.activeThread };
        for (const [agentId, t] of Object.entries(activeThread)) if (t && !(threads[agentId] ?? []).some((x) => x.id === t)) activeThread[agentId] = "";
        return {
          agents,
          requests,
          threads,
          queues,
          tabs,
          since,
          activeThread,
          error: null,
          selected: agents.some((a) => a.id === s.selected) ? s.selected : agents[0]?.id ?? "",
        };
      });
      // the newest message of the bots not seen yet
      const missing = agents.filter((a) => !get().last[a.id]);
      const rows = await Promise.all(missing.map((a) => team.messages(a.id, 1).catch(() => [] as TeamMessage[])));
      const found = Object.fromEntries(rows.flatMap((r) => (r.length ? [[r[r.length - 1].agentId, r[r.length - 1]]] : [])));
      if (Object.keys(found).length) set((s) => ({ last: { ...found, ...s.last } }));
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  refreshChannels: async () => {
    try {
      const channels = await team.channels();
      set((s) => ({ channels, channel: s.channel && channels.some((c) => c.id === s.channel) ? s.channel : null, pane: s.pane === "channel" && !channels.some((c) => c.id === s.channel) ? "agent" : s.pane }));
      // the open channels keep their tasks current
      const loaded = Object.keys(get().channelTasks);
      const lists = await Promise.all(loaded.map((id) => team.channelTasks(id).catch(() => [] as ChannelTask[])));
      set((s) => ({ channelTasks: { ...s.channelTasks, ...Object.fromEntries(loaded.map((id, i) => [id, lists[i]])) } }));
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  refreshRoutines: async () => {
    try {
      set({ routines: await team.routines() });
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  loadReactions: async (agentId) => {
    try {
      const list = await team.reactions(agentId);
      set((s) => ({ reactions: { ...s.reactions, [agentId]: list } }));
    } catch {
      /* reactions are a nicety */
    }
  },

  setNotify: (on) => {
    try {
      localStorage.setItem(NOTIFY_KEY, on ? "1" : "0");
    } catch {
      /* the choice holds for this session */
    }
    set({ notify: on });
  },

  showRoutines: (owner = null) => set({ pane: "routines", routineOwner: owner }),

  load: async (id, thread) => {
    try {
      const list = await team.messages(id, undefined, thread);
      set((s) => ({ messages: { ...s.messages, [laneKey(id, thread)]: list } }));
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  loadChannel: async (id) => {
    try {
      const [msgs, tasks] = await Promise.all([team.channelMessages(id), team.channelTasks(id)]);
      set((s) => ({ channelMessages: { ...s.channelMessages, [id]: msgs }, channelTasks: { ...s.channelTasks, [id]: tasks } }));
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  // "the team" is now the bots view: opening it switches the window to it
  setOpen: (open, select) => {
    // `open` used to control a modal. Keep the method for old callers, but the
    // chat now lives in the full-window bots view.
    set((s) => ({ open: false, selected: select ?? s.selected, pane: select ? "agent" : s.pane }));
    if (open) {
      useViewStore.getState().setView("bots");
      void get().init();
    }
  },

  select: (id) => set({ selected: id, pane: "agent" }),

  selectChannel: (id) => {
    set({ channel: id, pane: "channel" });
    void team.channelAction(id, "read").then(() => get().refreshChannels()).catch(() => {});
  },

  showTasks: () => set({ pane: "tasks" }),

  openThread: (agentId, thread) => {
    set((s) => {
      const open = s.tabs[agentId] ?? (s.threads[agentId] ?? []).filter((t) => !t.archived).map((t) => t.id);
      const tabs = thread && !open.includes(thread) ? { ...s.tabs, [agentId]: [...open, thread] } : s.tabs[agentId] ? s.tabs : { ...s.tabs, [agentId]: open };
      saveTabs(tabs);
      return { tabs, activeThread: { ...s.activeThread, [agentId]: thread }, selected: agentId, pane: "agent" };
    });
    if (thread) void team.threadAction(agentId, thread, "read").catch(() => {});
  },

  closeTab: (agentId, thread) =>
    set((s) => {
      const open = (s.tabs[agentId] ?? (s.threads[agentId] ?? []).filter((t) => !t.archived).map((t) => t.id)).filter((t) => t !== thread);
      const tabs = { ...s.tabs, [agentId]: open };
      saveTabs(tabs);
      const active = s.activeThread[agentId] === thread ? { ...s.activeThread, [agentId]: "" } : s.activeThread;
      return { tabs, activeThread: active };
    }),

  setChannelDraft: (channelId, text) =>
    set((s) => {
      const channelDraft = { ...s.channelDraft };
      if (text === null) delete channelDraft[channelId];
      else channelDraft[channelId] = text;
      return { channelDraft };
    }),

  send: async (id, text, thread, replyTo, attachments) => {
    if (!thread || thread !== "new") {
      if (!get().messages[laneKey(id, thread)]) await get().load(id, thread);
    }
    try {
      const message = await team.send(id, text, thread, replyTo, attachments);
      playActionSound("tap");
      return message;
    } catch (e) {
      playActionSound("error");
      throw e;
    }
  },
}));

/** The side threads of an agent open as tabs, in order */
export function openTabs(s: Pick<TeamState, "tabs" | "threads">, agentId: string): TeamThread[] {
  const all = s.threads[agentId] ?? [];
  const ids = s.tabs[agentId] ?? all.filter((t) => !t.archived).map((t) => t.id);
  return ids.map((id) => all.find((t) => t.id === id)).filter((t): t is TeamThread => !!t && !t.archived);
}

/** A thread has an answer of the agent that nobody looked at yet */
export const threadUnread = (t: TeamThread) => t.lastReplyAt > t.readAt;
