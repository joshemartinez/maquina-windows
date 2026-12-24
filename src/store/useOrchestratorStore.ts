import { create } from "zustand";
import { aiChatCompletion, aiCliCancel, aiCliChat } from "../lib/tauriBridge";
import { cliEffortLevels, effortFor } from "../lib/cliEfforts";
import { KEY_PROVIDERS, PROVIDER_LABEL, providerCredentials, type ProviderId } from "../lib/aiProviders";
import { parseReply, systemPrompt, toolFor } from "../lib/orchestrator";
import { compactContext, contextUsage, isMemoryLevel, MEMORY, type ContextUsage, type MemoryLevel, type Msg } from "../lib/orchestratorContext";
import { useSettingsStore } from "./useSettingsStore";
import { useTeamStore } from "./useTeamStore";
import { leadBotId, useActiveBotStore } from "./useActiveBotStore";
import { toast } from "../lib/toast";
import { DIRECTOR_CONTEXT_SYSTEM, directorContextPrompt, type DirectorWorkspaceContext } from "../lib/workspaceDirector";

export type ActionStatus = "pending" | "running" | "done" | "denied" | "error";

export type ChatItem =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "error"; text: string }
  | { id: string; kind: "assistant"; text: string; workspaceId?: string }
  | { id: string; kind: "action"; tool: string; desc: string; status: ActionStatus; result?: string };


/** A saved conversation: what is on screen plus what the model was told, so it can be picked up again later */
export interface Conversation {
  id: string;
  title: string;
  /** The user named it: the first message no longer decides the title */
  custom: boolean;
  createdAt: number;
  updatedAt: number;
  items: ChatItem[];
  history: Msg[];
}

/**
 * Where the director's thinking comes from: a provider API (key), an agent CLI (the subscription it is signed in with),
 * or the persistent agent team, where the Director is an agent that delegates to its teammates (see useTeamStore).
 */
export type Backend = "api" | "cli" | "team";

interface Prefs {
  backend: Backend;
  provider: ProviderId;
  /** claude, codex, opencode or antigravity */
  cliAgent: string;
  /** Model chosen for each agent CLI ("default" = whatever the CLI picks) */
  cliModels: Record<string, string>;
  /** Reasoning effort chosen for each agent CLI that has the option ("default" = the CLI's own) */
  cliEffort: Record<string, string>;
  /** Ask before anything that runs code, types into a terminal or closes a window */
  ask: boolean;
  /** How much of the conversation is sent to the model at each step (see MEMORY) */
  memory: MemoryLevel;
}

const KEY = "maquina_director_chat_v1";
/** Rounds of "act, look at the result, act again" allowed for one message */
const MAX_STEPS = 40;
const MAX_ITEMS = 300;
const CONVS_KEY = "maquina_director_convs_v1";
const MAX_CONVERSATIONS = 60;

interface SavedConvs {
  activeId: string | null;
  conversations: Conversation[];
}

/** An action left "pending" or "running" when the app closed will never finish: show it as interrupted */
function settled(c: Conversation): Conversation {
  return { ...c, items: c.items.map((i) => (i.kind === "action" && (i.status === "pending" || i.status === "running") ? { ...i, status: "denied" as const } : i)) };
}

function loadConvs(): SavedConvs {
  try {
    const raw = JSON.parse(localStorage.getItem(CONVS_KEY) || "{}") as Partial<SavedConvs>;
    const conversations = (Array.isArray(raw.conversations) ? raw.conversations : [])
      .filter((c): c is Conversation => !!c && typeof c.id === "string" && typeof c.title === "string" && Array.isArray(c.items) && Array.isArray(c.history))
      .map(settled);
    const activeId = conversations.some((c) => c.id === raw.activeId) ? (raw.activeId as string) : null;
    return { activeId, conversations };
  } catch {
    return { activeId: null, conversations: [] };
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function saveConvs(data: SavedConvs) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // if the browser's storage is full, the oldest conversations go first
    let keep = data.conversations.length;
    for (;;) {
      try {
        localStorage.setItem(CONVS_KEY, JSON.stringify({ activeId: data.activeId, conversations: data.conversations.slice(0, keep) }));
        return;
      } catch {
        if (keep <= 1) return;
        keep = Math.floor(keep / 2);
      }
    }
  }, 400);
}

const titleOf = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 48 ? `${flat.slice(0, 47)}…` : flat || "Conversación";
};

function loadPrefs(): Prefs {
  const fallback: Prefs = {
    backend: "api",
    provider: useSettingsStore.getState().providers.defaultProvider,
    cliAgent: "claude",
    cliModels: {},
    cliEffort: {},
    ask: true,
    memory: "normal",
  };
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}") as Partial<Prefs>;
    return {
      backend: raw.backend === "cli" || raw.backend === "team" ? raw.backend : "api",
      provider: raw.provider && raw.provider in PROVIDER_LABEL ? raw.provider : fallback.provider,
      cliAgent: typeof raw.cliAgent === "string" && raw.cliAgent ? raw.cliAgent : fallback.cliAgent,
      // the "opus"/"sonnet"… aliases are no longer offered: a choice saved before falls back to the default
      cliModels: Object.fromEntries(
        Object.entries(raw.cliModels && typeof raw.cliModels === "object" ? raw.cliModels : {}).filter(([agent, model]) => !(agent === "claude" && ["fable", "opus", "sonnet", "haiku"].includes(String(model))))
      ) as Record<string, string>,
      cliEffort: raw.cliEffort && typeof raw.cliEffort === "object" ? raw.cliEffort : {},
      ask: raw.ask !== false,
      memory: isMemoryLevel(raw.memory) ? raw.memory : "normal",
    };
  } catch {
    return fallback;
  }
}

function savePrefs(p: Prefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // only a convenience
  }
}

interface OrchestratorState extends Prefs {
  open: boolean;
  items: ChatItem[];
  busy: boolean;
  conversations: Conversation[];
  /** The conversation on screen; none until the first message of a new one is sent */
  activeId: string | null;
  newConversation: () => void;
  openConversation: (id: string) => void;
  renameConversation: (id: string, title: string) => void;
  deleteConversation: (id: string) => void;
  setOpen: (open: boolean) => void;
  setBackend: (b: Backend) => void;
  setProvider: (p: ProviderId) => void;
  setCliAgent: (agent: string) => void;
  setCliModel: (agent: string, model: string) => void;
  setCliEffort: (agent: string, effort: string) => void;
  setAsk: (ask: boolean) => void;
  setMemory: (memory: MemoryLevel) => void;
  send: (text: string, workspaceContext?: DirectorWorkspaceContext) => Promise<void>;
  /** Answers a card that is waiting for permission */
  answer: (id: string, ok: boolean, all?: boolean) => void;
  stop: () => void;
  clear: () => void;
  /** How full the model's context is (the instructions plus what is kept of this conversation) */
  usage: ContextUsage;
  /** Measures it again (the first measure needs the instructions, which are built on demand) */
  refreshUsage: () => void;
}

const initialConvs = loadConvs();
// What the model sees. Kept out of the store: it changes on every step and nothing renders from it.
let history: Msg[] = initialConvs.conversations.find((c) => c.id === initialConvs.activeId)?.history.slice() ?? [];
let runToken = 0;
/** The user chose "allow everything this run needs": the rest of this run asks for nothing */
let approveAll = false;
/** Id of the CLI call in flight, so Stop can end it */
let cliRequest: string | null = null;
/** What the closing instruction of a CLI prompt needs, on top of the conversation */
const CLI_PROMPT_EXTRA = 4_000;
let counter = 0;
const waiting = new Map<string, (ok: boolean) => void>();
const nextId = () => `c${Date.now().toString(36)}${(counter++).toString(36)}`;

/** What the user is asking for right now: repeated in the director's instructions at every step */
let goal = "";

/** What goes to the model at this step (see compactContext); `memory` says how much of the conversation */
const context = (backend: Backend, memory: MemoryLevel): Msg[] => {
  const m = MEMORY[memory];
  return compactContext(history, backend === "cli" ? m.cli : m.api, m.whole, m.spread);
};

const NL = String.fromCharCode(10);

/** The conversation as plain text, for CLIs that take one prompt instead of a message list */
function transcript(messages: Msg[], limit: number): string {
  const text = messages
    .map((m) => {
      if (m.role === "assistant") return `[Tú, el Director]${NL}${m.content}`;
      return m.content.startsWith("Resultado de las acciones:") ? `[Resultados de tus acciones]${NL}${m.content}` : `[Usuario]${NL}${m.content}`;
    })
    .join(NL + NL);
  const kept = text.length > limit ? text.slice(-limit) : text;
  return `${kept}${NL}${NL}---${NL}Escribe ahora tu siguiente intervención como Director.`;
}

const CLI_RULES =
  NL +
  NL +
  "IMPORTANTE: tú solo decides y respondes con texto o con bloques ```json de acciones; la aplicación las ejecuta. No uses tus propias herramientas (archivos, shell, edición ni búsquedas): no hagas nada fuera de esa respuesta.";

const loadedPrefs = loadPrefs();

export const useOrchestratorStore = create<OrchestratorState>((set, get) => {
  const persist = () => {
    const { backend, provider, cliAgent, cliModels, cliEffort, ask, memory } = get();
    savePrefs({ backend, provider, cliAgent, cliModels, cliEffort, ask, memory });
  };
  /** Recomputes how full the context is; call after anything that changes what is sent to the model */
  const measure = () => {
    const { backend, memory } = get();
    const m = MEMORY[memory];
    set({ usage: contextUsage(history, backend === "cli" ? m.cli : m.api, systemPrompt("").length, m.spread, m.whole) });
  };
  const push = (item: ChatItem) => set((s) => ({ items: [...s.items, item].slice(-MAX_ITEMS) }));
  const patch = (id: string, change: Partial<Extract<ChatItem, { kind: "action" }>>) =>
    set((s) => ({ items: s.items.map((i) => (i.id === id && i.kind === "action" ? { ...i, ...change } : i)) }));

  return {
    ...loadedPrefs,
    open: false,
    items: initialConvs.conversations.find((c) => c.id === initialConvs.activeId)?.items ?? [],
    busy: false,
    usage: contextUsage(history, MEMORY[loadedPrefs.memory].api, 0, MEMORY[loadedPrefs.memory].spread, MEMORY[loadedPrefs.memory].whole),
    conversations: initialConvs.conversations,
    activeId: initialConvs.activeId,

    newConversation: () => {
      get().stop();
      history = [];
      set({ activeId: null, items: [] });
      measure();
      saveConvs({ activeId: null, conversations: get().conversations });
    },

    openConversation: (id) => {
      const conv = get().conversations.find((c) => c.id === id);
      if (!conv) return;
      get().stop();
      history = conv.history.slice();
      set({ activeId: id, items: conv.items });
      measure();
      saveConvs({ activeId: id, conversations: get().conversations });
    },

    renameConversation: (id, title) => {
      const clean = title.replace(/\s+/g, " ").trim().slice(0, 80);
      if (!clean) return;
      const conversations = get().conversations.map((c) => (c.id === id ? { ...c, title: clean, custom: true } : c));
      set({ conversations });
      saveConvs({ activeId: get().activeId, conversations });
    },

    deleteConversation: (id) => {
      if (get().activeId === id) get().newConversation();
      const conversations = get().conversations.filter((c) => c.id !== id);
      set({ conversations });
      saveConvs({ activeId: get().activeId, conversations });
    },

    setOpen: (open) => set({ open }),
    setMemory: (memory) => {
      set({ memory });
      persist();
      measure();
    },
    setBackend: (backend) => {
      set({ backend });
      persist();
      measure();
    },
    setProvider: (provider) => {
      set({ provider });
      persist();
    },
    setCliAgent: (cliAgent) => {
      set({ cliAgent });
      persist();
    },
    setCliModel: (agent, model) => {
      set({ cliModels: { ...get().cliModels, [agent]: model } });
      persist();
    },
    setCliEffort: (agent, effort) => {
      set({ cliEffort: { ...get().cliEffort, [agent]: effort } });
      persist();
    },
    setAsk: (ask) => {
      set({ ask });
      persist();
    },

    answer: (id, ok, all) => {
      if (ok && all) approveAll = true;
      waiting.get(id)?.(ok);
      waiting.delete(id);
    },

    stop: () => {
      runToken++;
      approveAll = false;
      if (cliRequest) void aiCliCancel(cliRequest).catch(() => {});
      cliRequest = null;
      waiting.forEach((resolve) => resolve(false));
      waiting.clear();
      set((s) => ({
        busy: false,
        items: s.items.map((i) => (i.kind === "action" && (i.status === "pending" || i.status === "running") ? { ...i, status: "denied" as const } : i)),
      }));
    },

    refreshUsage: () => measure(),

    clear: () => get().newConversation(),

    send: async (raw, workspaceContext) => {
      const text = raw.trim();
      if (!text) return;
      // the desktop bot keeps its own log and queue; voice and other callers land there too
      if (get().backend === "team") {
        const lead = leadBotId(useActiveBotStore.getState().id, useTeamStore.getState().agents);
        if (!lead) {
          toast("Aún no tienes bots: crea uno en la sección Bots", "error");
          return;
        }
        try {
          await useTeamStore.getState().send(lead, text);
        } catch (e) {
          toast(String(e).replace(/^Error:\s*/, ""), "error");
        }
        return;
      }
      if (get().busy) return;
      const token = ++runToken;
      const alive = () => token === runToken;
      approveAll = false;
      goal = text.length > 3000 ? `${text.slice(0, 3000)}…` : text;
      if (!get().activeId) {
        // the first message of a new conversation creates it, named after what was asked
        const now = Date.now();
        const id = nextId();
        const conv: Conversation = { id, title: titleOf(text), custom: false, createdAt: now, updatedAt: now, items: [], history: [] };
        set({ activeId: id, conversations: [conv, ...get().conversations].slice(0, MAX_CONVERSATIONS) });
      }
      push({ id: nextId(), kind: "user", text });
      history.push({ role: "user", content: text });
      measure();
      set({ busy: true });

      try {
        const attachmentPrompt = workspaceContext ? directorContextPrompt(text, workspaceContext) : undefined;
        for (let step = 0; step < MAX_STEPS; step++) {
          const { provider, ask, backend, cliAgent, cliModels, cliEffort, memory } = get();
          let reply: string;
          if (backend === "cli") {
            const id = nextId();
            cliRequest = id;
            try {
              reply = await aiCliChat({
                agent: cliAgent,
                model: cliModels[cliAgent] || "default",
                effort: effortFor(await cliEffortLevels(cliAgent, cliModels[cliAgent] || "default"), cliEffort[cliAgent] || "default"),
                system: attachmentPrompt ? DIRECTOR_CONTEXT_SYSTEM : systemPrompt(goal) + CLI_RULES,
                prompt: attachmentPrompt ?? transcript(context("cli", memory), MEMORY[memory].cli + CLI_PROMPT_EXTRA),
                requestId: id,
              });
            } finally {
              if (cliRequest === id) cliRequest = null;
            }
          } else {
            const providers = useSettingsStore.getState().providers;
            const creds = providerCredentials(provider, providers);
            if (KEY_PROVIDERS.includes(provider) && !creds.apiKey) {
              throw new Error(`Falta la clave de ${PROVIDER_LABEL[provider]}. Añádela en Ajustes, elige otro proveedor o cambia a «CLI».`);
            }
            reply = await aiChatCompletion({
              provider,
              protocol: creds.protocol,
              endpoint: creds.endpoint,
              apiKey: creds.apiKey,
              model: creds.model,
              messages: attachmentPrompt
                ? [{ role: "system", content: DIRECTOR_CONTEXT_SYSTEM }, { role: "user", content: attachmentPrompt }]
                : [{ role: "system", content: systemPrompt(goal) }, ...context("api", memory)],
            });
          }
          if (!alive()) return;
          history.push({ role: "assistant", content: reply });
          measure();

          if (workspaceContext) {
            push({ id: nextId(), kind: "assistant", text: reply.trim() || "(sin respuesta)", workspaceId: reply.trim() ? workspaceContext.workspaceId : undefined });
            return;
          }

          const { calls, text: prose } = parseReply(reply);
          if (prose) push({ id: nextId(), kind: "assistant", text: prose });
          if (!calls.length) {
            if (!prose) push({ id: nextId(), kind: "assistant", text: "(sin respuesta)" });
            return;
          }

          const results: string[] = [];
          for (const call of calls) {
            const id = nextId();
            const tool = toolFor(call);
            if (!tool) {
              push({ id, kind: "action", tool: call.tool, desc: `Acción desconocida: ${call.tool}`, status: "error", result: "No existe esa herramienta" });
              results.push(`${call.tool} → error: herramienta desconocida`);
              continue;
            }
            const desc = tool.describe(call.args);
            if (tool.sensitive && ask && !approveAll) {
              push({ id, kind: "action", tool: tool.name, desc, status: "pending" });
              const ok = await new Promise<boolean>((resolve) => waiting.set(id, resolve));
              if (!alive()) return;
              if (!ok) {
                patch(id, { status: "denied" });
                results.push(`${call.tool} → el usuario no lo permitió`);
                continue;
              }
              patch(id, { status: "running" });
            } else {
              push({ id, kind: "action", tool: tool.name, desc, status: "running" });
            }
            try {
              const out = String(await tool.run(call.args, { alive }));
              if (!alive()) return;
              patch(id, { status: "done", result: out });
              results.push(`${call.tool} → ${out.slice(0, 3500)}`);
            } catch (e) {
              const msg = String(e).replace(/^Error:\s*/, "");
              patch(id, { status: "error", result: msg });
              results.push(`${call.tool} → error: ${msg}`);
            }
          }
          history.push({ role: "user", content: `Resultado de las acciones:\n${results.join("\n")}` });
          measure();
        }
        push({ id: nextId(), kind: "assistant", text: "Me detengo aquí para no encadenar demasiados pasos. Dime si quieres que siga." });
      } catch (e) {
        if (alive()) push({ id: nextId(), kind: "error", text: String(e).replace(/^Error:\s*/, "") });
      } finally {
        if (alive()) {
          approveAll = false;
          set({ busy: false });
        }
      }
    },
  };
});

// Whatever changes on screen is copied into its saved conversation (and the model's side of it with it)
useOrchestratorStore.subscribe((state, prev) => {
  if (state.items === prev.items && state.busy === prev.busy) return;
  const id = state.activeId;
  if (!id || !state.conversations.some((c) => c.id === id)) return;
  const conversations = state.conversations.map((c) => (c.id === id ? { ...c, items: state.items, history: history.slice(-80), updatedAt: Date.now() } : c));
  // the one being used goes to the top of the list
  const at = conversations.findIndex((c) => c.id === id);
  if (at > 0) conversations.unshift(...conversations.splice(at, 1));
  useOrchestratorStore.setState({ conversations });
  saveConvs({ activeId: id, conversations });
});
