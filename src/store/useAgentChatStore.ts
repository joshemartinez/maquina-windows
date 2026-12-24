/**
 * Structured IDE Agent Chat store: holds per-pane sessions, streaming turns, tool calls,
 * diffs, plans, pending permission/question cards, queued follow-ups, token usage, and live
 * model/effort/permission options. Syncs agent status into `useTerminalAgentStore` so tabs,
 * TerminalNavigator, and attention notifications treat IDE chats as first-class agents.
 */
import { t } from "../lib/i18n";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { throttledJsonStorage } from "../lib/persistThrottle";
import {
  agentChatClose,
  agentChatCompact,
  agentChatGitSummary,
  agentChatLoadHistory,
  agentChatRespondPermission,
  agentChatSend,
  agentChatSetOption,
  agentChatStart,
  type IdeMcpStatus,
  type IdeSkill,
  type IdeRemoteMcp,
  agentChatStopTurn,
  listenAgentChatEvents,
  type AgentChatEnvelope,
  type AgentChatEvent,
  type AgentConfigOption,
  type AgentFileChange,
  type AgentModelOption,
  type AgentPermissionModeOption,
  type AgentPermissionRequest,
  type AgentPlanEntry,
  type AgentSlashCommand,
  type StoredHistoryTurn,
} from "../lib/agentChatBridge";
import {
  formatEffortLabel,
  getSeedCatalog,
  ideAgentCommand,
  ideAgentDisplayName,
  MAQUINA_CHAT_COMMANDS,
  routeChatCommand,
  terminalOnlyCommands,
  ideAgentShortName,
  loadAgentLaunchPrefs,
  mergeTurnFileChanges,
  normalizeIdeAgentId,
  saveAgentLaunchPrefs,
  snapshotStatusToFileStatus,
  splitTurnDiffByFile,
  turnMayHaveModifiedFiles,
} from "../lib/agentChatCatalog";
import {
  gitSnapshotCreate,
  gitSnapshotFileDiff,
  gitSnapshotPruneTurns,
  gitSnapshotStat,
  isTauriEnvironment,
} from "../lib/tauriBridge";
import { useTerminalAgentStore } from "./useTerminalAgentStore";
import { useTerminalViewStore } from "./useTerminalViewStore";
import { normalizeAttachment, type AgentAttachmentItem } from "../lib/agentChatImages";
import { pushAppToast } from "../lib/toast";
import { announceIdeChat } from "../lib/agentChatNotify";
import { perFrame } from "../lib/agentChatFrames";

export type { AgentAttachmentItem };

export type TurnItem =
  | { kind: "text"; id: string; text: string }
  | { kind: "thinking"; id: string; text: string }
  | {
      kind: "tool";
      id: string;
      callId: string;
      name: string;
      title: string;
      toolKind: string;
      status: "running" | "completed" | "failed";
      input?: unknown;
      output?: string;
      diff?: string;
      fileChanges?: AgentFileChange[];
    };

export interface PermissionReceipt {
  requestId: string;
  title: string;
  decision: string;
  at: number;
}

export interface AgentChatTurn {
  id: string;
  prompt: string;
  attachments: AgentAttachmentItem[];
  replyQuote?: string;
  createdAt: number;
  status: "running" | "completed" | "failed" | "cancelled";
  items: TurnItem[];
  changedFiles: AgentFileChange[];
  reviewedPaths?: string[];
  plan: AgentPlanEntry[];
  receipts: PermissionReceipt[];
  error?: string;
  durationMs?: number;
  /** Read back from a saved session (`/resume`): only the prompt and the final text are known. */
  restored?: boolean;
  /** Answered by Maquina itself (a `/` command): never sent to the agent. */
  local?: boolean;
  /** set on turns the agent began by itself: why it woke up (e.g. a background task finished) */
  notice?: string;
}

/** Something the chat pane has to do for a command: open a picker or continue in Modo Terminal. */
export interface AgentChatUiRequest {
  paneId: string;
  kind: "skills" | "mcp" | "picker-model" | "picker-effort" | "picker-permissions" | "terminal";
  /** For "terminal": a command to type once the agent is up there. */
  typeAfter?: string;
  nonce: number;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function contextLine(session: AgentChatSessionState): string {
  const u = session.tokenUsage;
  if (!u || !u.window) return "Todavía no hay datos de contexto: aparecen tras la primera respuesta.";
  const pct = Math.min(100, Math.round((u.used / u.window) * 100));
  return `${formatTokens(u.used)} de ${formatTokens(u.window)} (${pct} %)${u.compactAt ? ` · se compacta a los ${formatTokens(u.compactAt)}` : ""}`;
}

export interface QueuedFollowUp {
  replyTo?: AgentChatSessionState["replyTo"];
  id: string;
  prompt: string;
  attachments: AgentAttachmentItem[];
}

export interface AgentChatSessionState {
  paneId: string;
  agentId: string;
  cwd: string;
  sessionId: string;
  transport: string;
  mcpServers?: IdeRemoteMcp[];
  mcpStatus?: IdeMcpStatus[];
  nativeSkills?: IdeSkill[];
  mcpHttpSupported?: boolean | null;
  status: "idle" | "starting" | "ready" | "working" | "waiting" | "error" | "closed";
  statusMessage?: string;
  accountLabel?: string;
  gitBranch: string;
  models: AgentModelOption[];
  currentModel: string;
  options: AgentConfigOption[];
  permissionModes: AgentPermissionModeOption[];
  currentPermissionMode: string;
  slashCommands: AgentSlashCommand[];
  turns: AgentChatTurn[];
  pendingPermissions: AgentPermissionRequest[];
  queuedMessages: QueuedFollowUp[];
  queuePaused: boolean;
  tokenUsage: { used: number; window: number; input: number; output: number; compactAt?: number } | null;
  draft: string;
  attachments: AgentAttachmentItem[];
  replyTo: { turnId: string; excerpt: string } | null;
  customCommand?: string;
  /** Set while a resumed ACP session replays its old turns (they arrive as `historyLoaded`). */
  awaitingHistory?: boolean;
}

/** Turns of a saved conversation, shown read-only above the ones of this chat. */
/** Why a turn nobody typed began: the background task that finished, or just that the agent went on by itself. */
export function autoTurnNotice(task?: string, status?: "completed" | "failed" | "stopped"): string {
  if (!status) return t("El agente siguió por su cuenta");
  const what = task?.trim() || t("Tarea en segundo plano");
  return t(status === "completed" ? "{task} · terminó" : status === "failed" ? "{task} · falló" : "{task} · se detuvo", { task: what });
}

export function restoredTurns(sessionId: string, history: StoredHistoryTurn[]): AgentChatTurn[] {
  return history.map((h, i) => ({
    id: `restored-${sessionId}-${i}`,
    prompt: h.prompt,
    attachments: [],
    createdAt: h.createdAt || 0,
    status: "completed",
    items: h.reply ? [{ kind: "text", id: `restored-${sessionId}-${i}-text`, text: h.reply }] : [],
    changedFiles: [],
    plan: [],
    receipts: [],
    restored: true,
  }));
}

/** What survives a restart: lightweight session state and the last 40 turns per pane. Runs only when a write is due. */
function savedChats(state: Store) {
  const stripHeavyPreview = (a: string | AgentAttachmentItem): AgentAttachmentItem => {
    const norm = normalizeAttachment(a);
    return norm.previewUrl && norm.previewUrl.length > 160_000
      ? { ...norm, previewUrl: undefined }
      : norm;
  };
  const sessions: Record<string, AgentChatSessionState> = {};
  for (const [id, sess] of Object.entries(state.sessions)) {
    sessions[id] = {
      ...sess,
      status: "idle",
      mcpStatus: undefined,
      mcpHttpSupported: undefined,
      nativeSkills: undefined,
      queuePaused: sess.queuedMessages.length > 0,
      queuedMessages: sess.queuedMessages.map(q => ({ ...q, attachments: q.attachments.map(stripHeavyPreview) })),
      pendingPermissions: [],
      attachments: sess.attachments.map(stripHeavyPreview),
      turns: sess.turns.slice(-40).map((t) => ({
        ...t,
        status: t.status === "running" ? "cancelled" : t.status,
        attachments: t.attachments.map(stripHeavyPreview),
        changedFiles: t.changedFiles.map((f) => ({ ...f, diff: f.diff?.slice(0, 12000) })),
        items: t.items.map((it) =>
          it.kind === "tool"
            ? { ...it, status: it.status === "running" ? "completed" : it.status, output: it.output?.slice(0, 6000) }
            : it,
        ),
      })),
    };
  }
  return { sessions };
}

function createInitialSession(
  paneId: string,
  agentId: string,
  cwd: string,
  overrides?: {
    model?: string;
    effort?: string;
    permissionMode?: string;
    resumeSessionId?: string;
    customCommand?: string;
  },
): AgentChatSessionState {
  const norm = normalizeIdeAgentId(agentId);
  const seed = getSeedCatalog(norm);
  const prefs = loadAgentLaunchPrefs(norm);
  const currentModel = overrides?.model || prefs.model || seed.currentModel;
  const currentPerm = overrides?.permissionMode || prefs.permissionMode || seed.currentPermissionMode;
  const options = seed.options.map((opt) => {
    if (opt.category === "thought_level" && (overrides?.effort || prefs.effort)) {
      return { ...opt, currentValue: overrides?.effort || prefs.effort || opt.currentValue };
    }
    if (opt.id === "fastMode" && prefs.fastMode !== undefined) {
      return { ...opt, currentValue: prefs.fastMode ? "true" : "false" };
    }
    return opt;
  });
  return {
    paneId,
    agentId: norm,
    cwd,
    sessionId: overrides?.resumeSessionId || "",
    transport: "",
    status: "starting",
    gitBranch: "",
    models: seed.models,
    currentModel,
    options,
    permissionModes: seed.permissionModes,
    currentPermissionMode: currentPerm,
    slashCommands: seed.slashCommands,
    turns: [],
    pendingPermissions: [],
    queuedMessages: [],
    queuePaused: false,
    tokenUsage: null,
    draft: "",
    attachments: [],
    replyTo: null,
    customCommand: overrides?.customCommand,
  };
}

interface Store {
  sessions: Record<string, AgentChatSessionState>;
  /** Pane whose `/resume` picker is open (not persisted). */
  resumePickerFor: string | null;
  setResumePicker: (paneId: string | null) => void;
  uiRequest: AgentChatUiRequest | null;
  requestUi: (paneId: string, kind: AgentChatUiRequest["kind"], typeAfter?: string) => void;
  /** Adds an answer from Maquina (not the agent) to the chat. */
  addLocalTurn: (paneId: string, prompt: string, text: string) => void;
  /** Continues a saved session of the same agent in this pane, with its earlier turns shown. */
  resumeStoredSession: (paneId: string, sessionId: string) => Promise<void>;
  ensureSession: (
    paneId: string,
    agentId: string,
    cwd: string,
    overrides?: { model?: string; effort?: string; permissionMode?: string; resumeSessionId?: string; customCommand?: string },
  ) => Promise<void>;
  restartSession: (paneId: string, clearHistory?: boolean) => Promise<void>;
  sendPrompt: (paneId: string, prompt: string, attachments?: (string | AgentAttachmentItem)[], options?: { queued?: QueuedFollowUp }) => Promise<void>;
  setMcpServers: (paneId: string, servers: IdeRemoteMcp[]) => Promise<void>;
  stopTurn: (paneId: string) => Promise<void>;
  compactSession: (paneId: string) => Promise<void>;
  setOption: (paneId: string, key: string, value: string) => Promise<void>;
  respondPermission: (paneId: string, requestId: string, optionId: string, answers?: Record<string, string>) => Promise<void>;
  setDraft: (paneId: string, draft: string) => void;
  addAttachments: (paneId: string, items: (string | AgentAttachmentItem)[]) => void;
  removeAttachment: (paneId: string, idOrPath: string) => void;
  setReplyTo: (paneId: string, reply: { turnId: string; excerpt: string } | null) => void;
  removeQueued: (paneId: string, queuedId: string) => void;
  editQueued: (paneId: string, queuedId: string) => void;
  resumeQueue: (paneId: string) => void;
  toggleReviewed: (paneId: string, turnId: string, path: string) => void;
  refreshGitSummary: (paneId: string) => Promise<void>;
  closeSession: (paneId: string) => Promise<void>;
  applyEvent: (envelope: AgentChatEnvelope) => void;
}

const activeRuns = new Map<string, string>();
let listenerReady: Promise<unknown> | undefined;

/** An answer arrives in many small pieces, several within one frame of the screen. They are put together until that
 *  frame is drawn; anything else applies the ones held first, so the order never changes. */
const chatEventsPerFrame = perFrame((env) => useAgentChatStore.getState().applyEvent(env));

function ensureAgentChatListener() {
  return listenerReady ??= listenAgentChatEvents((env) => {
    chatEventsPerFrame(env);
  }).catch((err) => {
    listenerReady = undefined;
    throw err;
  });
}

function reportChatError(err: unknown) {
  pushAppToast({ tone: "error", title: t("Modo IDE"), body: String(err).replace(/^Error:\s*/, "") });
}

function syncTerminalAgentStatus(
  paneId: string,
  agentId: string,
  status: AgentChatSessionState["status"],
) {
  const agentStore = useTerminalAgentStore.getState();
  agentStore.observe(paneId, ideAgentCommand(agentId));
  if (status === "error" || status === "closed") {
    agentStore.end(paneId);
  } else if (status === "working") {
    agentStore.setStatus(paneId, "working");
  } else if (status === "waiting") {
    agentStore.setStatus(paneId, "blocked");
  } else if (status === "ready" || status === "idle") {
    const prev = agentStore.sessions[paneId]?.status;
    if (prev === "working" || prev === "blocked") {
      agentStore.setStatus(paneId, "done");
    } else {
      agentStore.setStatus(paneId, "idle");
    }
  }
}

function maybeAutoTitleTab(paneId: string, agentId: string, prompt: string) {
  const clean = prompt.replace(/\s+/g, " ").trim();
  if (!clean || clean.startsWith("/")) return;
  const tv = useTerminalViewStore.getState();
  const station = tv.stations.find((s) => s.activePaneId === paneId || JSON.stringify(s.layout).includes(paneId));
  if (!station) return;
  const short = ideAgentShortName(agentId);
  // Only auto-name if the tab still has its default name ("Claude", "Codex 2", "Terminal 1"...)
  const isDefaultName =
    station.name === short ||
    new RegExp(`^${short.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s+\\d+)?$`, "i").test(station.name) ||
    /^Terminal(?:\s+\d+)?$/i.test(station.name);
  if (!isDefaultName) return;
  const title = clean.length > 42 ? `${clean.slice(0, 41).trimEnd()}…` : clean;
  tv.rename(station.id, title);
}

function readCurrentOptionValue(session: AgentChatSessionState, categoryOrId: string): string | undefined {
  const found = session.options.find((o) => o.id === categoryOrId || o.category === categoryOrId);
  return found?.currentValue;
}

const turnStartSnapshots = new Map<string, { cwd: string; promise: Promise<string | null> }>();
const snapshotSkipUntil = new Map<string, number>();
const snapshotTurnsPerRepo = new Map<string, number>();

async function takeTurnSnapshot(cwd: string, label: string): Promise<string | null> {
  if (!cwd || !isTauriEnvironment()) return null;
  const now = Date.now();
  if ((snapshotSkipUntil.get(cwd) ?? 0) > now) return null;
  const started = now;
  try {
    const info = await gitSnapshotCreate(cwd, label);
    if (Date.now() - started > 8000) {
      snapshotSkipUntil.set(cwd, Date.now() + 60_000);
    }
    return info?.hash || null;
  } catch {
    snapshotSkipUntil.set(cwd, Date.now() + 10 * 60_000);
    return null;
  }
}

function beginTurnSnapshot(turnId: string, cwd: string, agentId: string): void {
  if (!cwd || !isTauriEnvironment()) return;
  const label = `turno · ${ideAgentShortName(agentId)} · inicio`;
  turnStartSnapshots.set(turnId, {
    cwd,
    promise: takeTurnSnapshot(cwd, label),
  });
}

function discardPaneSnapshots(turns: AgentChatTurn[]): void {
  for (const turn of turns) {
    turnStartSnapshots.delete(turn.id);
  }
}

async function computeTurnChangedFiles(
  cwd: string,
  agentId: string,
  turn: AgentChatTurn,
): Promise<AgentFileChange[]> {
  const pending = turnStartSnapshots.get(turn.id);
  turnStartSnapshots.delete(turn.id);

  if (pending) {
    const count = (snapshotTurnsPerRepo.get(cwd) ?? 0) + 1;
    snapshotTurnsPerRepo.set(cwd, count);
    if (count % 10 === 0) {
      void gitSnapshotPruneTurns(cwd, 200).catch(() => {});
    }
  }

  // Pure Q&A or read-only inspection turns never mutated disk files: do not show a changed-files block.
  if (!turnMayHaveModifiedFiles(turn.items)) {
    return [];
  }
  if (!pending || !isTauriEnvironment()) {
    return [];
  }

  const fromHash = await pending.promise;
  if (!fromHash) return [];

  const toHash = await takeTurnSnapshot(cwd, `turno · ${ideAgentShortName(agentId)} · fin`);
  if (!toHash || toHash === fromHash) return [];

  const stats = await gitSnapshotStat(cwd, fromHash, toHash).catch(() => []);
  if (!stats.length) return [];

  const rawDiff = await gitSnapshotFileDiff(cwd, fromHash, toHash).catch(() => "");
  const byFile = splitTurnDiffByFile(rawDiff);

  return stats.map((st) => {
    const norm = st.path.replace(/\\/g, "/");
    return {
      path: norm,
      added: st.added ?? 0,
      removed: st.removed ?? 0,
      status: snapshotStatusToFileStatus(st.status),
      diff: byFile[norm],
    };
  });
}

export const useAgentChatStore = create<Store>()(
  persist(
    (set, get) => ({
      sessions: {},
      resumePickerFor: null,
      uiRequest: null,

      requestUi: (paneId, kind, typeAfter) => set({ uiRequest: { paneId, kind, typeAfter, nonce: Date.now() + Math.random() } }),

      addLocalTurn: (paneId, prompt, text) =>
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          const id = `local-${crypto.randomUUID()}`;
          const turn: AgentChatTurn = {
            id,
            prompt,
            attachments: [],
            createdAt: Date.now(),
            status: "completed",
            items: [{ kind: "text", id: `${id}-text`, text }],
            changedFiles: [],
            plan: [],
            receipts: [],
            local: true,
          };
          return { sessions: { ...s.sessions, [paneId]: { ...cur, draft: "", attachments: [], replyTo: null, turns: [...cur.turns, turn] } } };
        }),

      setResumePicker: (paneId) => set({ resumePickerFor: paneId }),

      resumeStoredSession: async (paneId, rawId) => {
        const cur = get().sessions[paneId];
        const sessionId = rawId.trim();
        if (!cur || !sessionId) return;
        set({ resumePickerFor: null });
        const loading = crypto.randomUUID();
        activeRuns.set(paneId, loading);
        discardPaneSnapshots(cur.turns);
        set((s) => ({
          sessions: {
            ...s.sessions,
            [paneId]: {
              ...cur,
              sessionId,
              turns: [],
              pendingPermissions: [],
              queuedMessages: [],
              queuePaused: false,
              tokenUsage: null,
              draft: "",
              attachments: [],
              replyTo: null,
              status: "starting",
              statusMessage: "Abriendo la conversación…",
            },
          },
        }));
        // Agents that keep files are read here; ACP agents replay the conversation themselves on load.
        const [history] = await Promise.all([
          agentChatLoadHistory(cur.agentId, cur.cwd, sessionId).catch(() => [] as StoredHistoryTurn[]),
          agentChatClose(paneId),
        ]);
        if (activeRuns.get(paneId) !== loading) return;
        set((s) => {
          const prev = s.sessions[paneId];
          if (!prev) return s;
          return {
            sessions: {
              ...s.sessions,
              [paneId]: {
                ...prev,
                sessionId,
                turns: restoredTurns(sessionId, history),
                awaitingHistory: history.length === 0,
                statusMessage: undefined,
              },
            },
          };
        });
        useTerminalViewStore.getState().updateConfig(paneId, { ideSessionId: sessionId });
        activeRuns.delete(paneId);
        await get().ensureSession(paneId, cur.agentId, cur.cwd);
      },

      ensureSession: async (paneId, agentId, cwd, overrides) => {
        const existing = get().sessions[paneId];
        if (activeRuns.has(paneId) && existing && existing.status !== "closed" && existing.status !== "error") {
          return;
        }
        const runId = crypto.randomUUID();
        activeRuns.set(paneId, runId);

        const norm = normalizeIdeAgentId(agentId);
        const base: AgentChatSessionState = existing
          ? {
              ...existing,
              agentId: norm,
              cwd: cwd || existing.cwd,
              status: "starting",
              statusMessage: undefined,
              mcpStatus: undefined,
              nativeSkills: undefined,
              mcpHttpSupported: undefined,
              pendingPermissions: [],
            }
          : createInitialSession(paneId, norm, cwd, overrides);

        set((s) => ({ sessions: { ...s.sessions, [paneId]: base } }));
        useTerminalAgentStore.getState().observe(paneId, ideAgentCommand(norm));

        const effort = overrides?.effort || readCurrentOptionValue(base, "thought_level");
        const fastVal = readCurrentOptionValue(base, "fastMode");
        const serviceTier = readCurrentOptionValue(base, "serviceTier");

        try {
          await ensureAgentChatListener();
          if (activeRuns.get(paneId) !== runId) return;
          await agentChatStart({
            runId,
            mcpServers: base.mcpServers,
            paneId,
            agentId: norm,
            cwd: base.cwd,
            model: base.currentModel && base.currentModel !== "default" ? base.currentModel : undefined,
            effort: effort && effort !== "default" ? effort : undefined,
            permissionMode: base.currentPermissionMode,
            fastMode: fastVal === "true",
            serviceTier: serviceTier && serviceTier !== "default" ? serviceTier : undefined,
            resumeSessionId: base.sessionId || overrides?.resumeSessionId || undefined,
            customCommand: base.customCommand || overrides?.customCommand,
          });
          void get().refreshGitSummary(paneId);
        } catch (err) {
          if (activeRuns.get(paneId) !== runId) return;
          activeRuns.delete(paneId);
          set((s) => {
            const cur = s.sessions[paneId];
            if (!cur) return s;
            return {
              sessions: {
                ...s.sessions,
                [paneId]: {
                  ...cur,
                  status: "error",
                  queuePaused: cur.queuedMessages.length > 0,
                  statusMessage: String(err).replace(/^Error:\s*/, ""),
                },
              },
            };
          });
        }
      },

      restartSession: async (paneId, clearHistory = false) => {
        const cur = get().sessions[paneId];
        if (!cur) return;
        const restarting = crypto.randomUUID();
        activeRuns.set(paneId, restarting);
        discardPaneSnapshots(cur.turns);
        set((s) => {
          const prev = s.sessions[paneId];
          if (!prev) return s;
          return {
            sessions: {
              ...s.sessions,
              [paneId]: {
                ...prev,
                sessionId: clearHistory ? "" : prev.sessionId,
                turns: clearHistory ? [] : interruptTurns(prev.turns),
                queuePaused: !clearHistory && prev.queuedMessages.length > 0,
                awaitingHistory: !clearHistory && prev.awaitingHistory,
                pendingPermissions: [],
                queuedMessages: clearHistory ? [] : prev.queuedMessages,
                tokenUsage: clearHistory ? null : prev.tokenUsage,
                status: "starting",
                statusMessage: undefined,
              },
            },
          };
        });
        if (clearHistory) useTerminalViewStore.getState().updateConfig(paneId, { ideSessionId: undefined });
        await agentChatClose(paneId);
        if (activeRuns.get(paneId) !== restarting) return;
        activeRuns.delete(paneId);
        await get().ensureSession(paneId, cur.agentId, cur.cwd, {
          model: cur.currentModel,
          permissionMode: cur.currentPermissionMode,
          resumeSessionId: clearHistory ? undefined : cur.sessionId,
          customCommand: cur.customCommand,
        });
      },

      sendPrompt: async (paneId, rawPrompt, rawAttachments, options) => {
        const session = get().sessions[paneId];
        if (!session) return;
        const trimmed = rawPrompt.trim();
        const attachments: AgentAttachmentItem[] = (rawAttachments ?? session.attachments).map(normalizeAttachment);
        if (!trimmed && attachments.length === 0) return;

        // `/` commands: Maquina answers its own, the terminal-only ones open Modo Terminal, the rest go to the agent
        const route = !options?.queued && attachments.length === 0 ? routeChatCommand(session.agentId, trimmed, session.slashCommands) : { kind: "agent" as const };
        if (route.kind !== "agent") {
          set((s) => ({ sessions: { ...s.sessions, [paneId]: { ...s.sessions[paneId], draft: "", replyTo: null } } }));
          const say = (text: string) => get().addLocalTurn(paneId, trimmed, text);
          const agentName = ideAgentDisplayName(session.agentId);
          if (route.kind === "terminal") {
            get().requestUi(paneId, "terminal", route.text);
            say(`\`/${route.name}\` solo existe en la pantalla de terminal de ${agentName}. Abrí esta conversación en Modo Terminal y escribo el comando cuando esté lista.`);
            return;
          }
          const { name, arg } = route;
          const effortOpt = session.options.find((o) => o.category === "thought_level");
          switch (name) {
            case "skills":
            case "mcp":
              get().requestUi(paneId, name);
              return;
            case "resume":
              if (arg) await get().resumeStoredSession(paneId, arg);
              else set({ resumePickerFor: paneId });
              return;
            case "new":
              await get().restartSession(paneId, true);
              return;
            case "compact":
              await get().compactSession(paneId);
              return;
            case "plan":
              await get().setOption(paneId, "permission_mode", "plan");
              return;
            case "model":
              if (arg) await get().setOption(paneId, "model", arg);
              else get().requestUi(paneId, "picker-model");
              return;
            case "effort":
              if (!effortOpt) say(`El modelo actual de ${agentName} no tiene niveles de razonamiento.`);
              else if (arg) await get().setOption(paneId, "effort", arg);
              else get().requestUi(paneId, "picker-effort");
              return;
            case "permissions": {
              const wanted = arg.toLowerCase();
              const mode = wanted ? session.permissionModes.find((p) => p.id.toLowerCase() === wanted || p.label.toLowerCase() === wanted) : undefined;
              if (mode) await get().setOption(paneId, "permission_mode", mode.id);
              else if (wanted) say(`No conozco el modo «${arg}». Modos: ${session.permissionModes.map((p) => `\`${p.id}\` (${p.label})`).join(", ")}.`);
              else get().requestUi(paneId, "picker-permissions");
              return;
            }
            case "fast": {
              if (!session.options.some((o) => o.id === "fastMode")) {
                say(`El modo rápido no está disponible para ${agentName} con este modelo.`);
                return;
              }
              const curFast = readCurrentOptionValue(session, "fastMode") === "true";
              await get().setOption(paneId, "fastMode", curFast ? "false" : "true");
              return;
            }
            case "status": {
              const model = session.models.find((m) => m.id === session.currentModel)?.label || session.currentModel || "predeterminado";
              const perm = session.permissionModes.find((p) => p.id === session.currentPermissionMode)?.label || session.currentPermissionMode;
              say([
                `**Agente:** ${agentName}${session.accountLabel ? ` · ${session.accountLabel}` : ""}`,
                `**Modelo:** ${model}${effortOpt?.currentValue ? ` · **Razonamiento:** ${formatEffortLabel(effortOpt.currentValue)}` : ""}`,
                `**Permisos:** ${perm}`,
                `**Contexto:** ${contextLine(session)}`,
                `**Carpeta:** \`${session.cwd}\`${session.gitBranch ? ` · **Rama:** \`${session.gitBranch}\`` : ""}`,
                `**Sesión:** ${session.sessionId ? `\`${session.sessionId}\`` : "todavía sin id"}`,
              ].join("\n\n"));
              return;
            }
            case "context": {
              const u = session.tokenUsage;
              say([
                `**Contexto ocupado:** ${contextLine(session)}`,
                u ? `Entrada de la última llamada: ${formatTokens(u.input)} · salida: ${formatTokens(u.output)}` : "",
                "Si se acerca al límite, `/compact` resume el historial y libera espacio.",
              ].filter(Boolean).join("\n\n"));
              return;
            }
            case "copy": {
              const last = [...session.turns].reverse().find((t) => !t.local && t.items.some((it) => it.kind === "text"));
              const text = last?.items.filter((it): it is { kind: "text"; id: string; text: string } => it.kind === "text").map((it) => it.text).join("\n\n").trim();
              if (!text) {
                say("Todavía no hay ninguna respuesta que copiar.");
                return;
              }
              await navigator.clipboard.writeText(text).then(
                () => pushAppToast({ title: "Respuesta copiada", tone: "done" }),
                () => say("No pude copiar al portapapeles."),
              );
              return;
            }
            case "rename": {
              const tv = useTerminalViewStore.getState();
              const station = tv.stations.find((st) => st.activePaneId === paneId || JSON.stringify(st.layout).includes(paneId));
              if (!arg) say("Escribe el nombre después del comando: `/rename Arreglo del panel`.");
              else if (station) tv.rename(station.id, arg.slice(0, 60));
              return;
            }
            case "terminal":
              get().requestUi(paneId, "terminal");
              return;
            case "help": {
              const list = (cmds: AgentSlashCommand[]) => cmds.map((c) => `- \`/${c.name}\` — ${c.description || "comando del agente"}`).join("\n");
              const ownNames = new Set(MAQUINA_CHAT_COMMANDS.map((c) => c.name));
              const agentCmds = session.slashCommands.filter((c) => !ownNames.has(c.name) && c.name !== "clear");
              const terminalCmds = terminalOnlyCommands(session.agentId, session.slashCommands);
              say([
                "**De este chat (los resuelve Maquina):**",
                list(MAQUINA_CHAT_COMMANDS),
                agentCmds.length ? `**De ${agentName} (comandos y skills que acepta aquí):**` : "",
                agentCmds.length ? list(agentCmds) : "",
                terminalCmds.length ? "**Solo en su terminal (abren Modo Terminal con el comando):**" : "",
                terminalCmds.length ? list(terminalCmds) : "",
              ].filter(Boolean).join("\n\n"));
              return;
            }
          }
        }

        // Each driver tracks a single active turn, including while waiting for permission.
        if (!options?.queued && (session.status !== "ready" || (session.queuedMessages.length > 0 && !session.queuePaused))) {
          const item: QueuedFollowUp = {
            replyTo: session.replyTo,
            id: `q-${crypto.randomUUID()}`,
            prompt: trimmed,
            attachments: [...attachments],
          };
          set((s) => {
            const cur = s.sessions[paneId];
            if (!cur) return s;
            return {
              sessions: {
                ...s.sessions,
                [paneId]: {
                  ...cur,
                  draft: "",
                  attachments: [],
                  replyTo: null,
                  queuedMessages: [...cur.queuedMessages, item],
                },
              },
            };
          });
          if (session.status === "closed" || session.status === "error" || session.status === "idle") {
            await get().ensureSession(paneId, session.agentId, session.cwd);
          }
          return;
        }

        const latest = get().sessions[paneId];
        if (!latest || latest.status !== "ready") return;

        const replyQuote = (options?.queued ? options.queued.replyTo : latest.replyTo)?.excerpt;
        const promptForAgent = replyQuote
          ? `> ${replyQuote.replace(/\n/g, "\n> ")}\n\n${trimmed}`
          : trimmed;

        const turnId = `turn-${crypto.randomUUID()}`;
        const newTurn: AgentChatTurn = {
          id: turnId,
          prompt: trimmed,
          attachments: [...attachments],
          replyQuote,
          createdAt: Date.now(),
          status: "running",
          items: [],
          changedFiles: [],
          plan: [],
          receipts: [],
        };

        const isFirstUserTurn = latest.turns.length === 0;
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          return {
            sessions: {
              ...s.sessions,
              [paneId]: {
                ...cur,
                status: "working",
                statusMessage: undefined,
                ...(options?.queued ? {} : { draft: "", attachments: [], replyTo: null }),
                queuePaused: cur.queuePaused && cur.queuedMessages.length > 0,
                turns: [...cur.turns, newTurn],
              },
            },
          };
        });

        syncTerminalAgentStatus(paneId, latest.agentId, "working");
        if (isFirstUserTurn) {
          maybeAutoTitleTab(paneId, latest.agentId, trimmed);
        }

        const effort = readCurrentOptionValue(latest, "thought_level");
        const fastVal = readCurrentOptionValue(latest, "fastMode");
        const serviceTier = readCurrentOptionValue(latest, "serviceTier");

        beginTurnSnapshot(turnId, latest.cwd, latest.agentId);

        try {
          await agentChatSend({
            paneId,
            turnId,
            prompt: promptForAgent,
            attachments: attachments.map((a) => a.path),
            model: latest.currentModel,
            effort,
            serviceTier,
            permissionMode: latest.currentPermissionMode,
            fastMode: fastVal === "true",
          });
        } catch (err) {
          turnStartSnapshots.delete(turnId);
          if (!get().sessions[paneId]?.turns.some(t => t.id === turnId && t.status === "running")) return;
          const msg = String(err).replace(/^Error:\s*/, "");
          set((s) => {
            const cur = s.sessions[paneId];
            if (!cur) return s;
            return {
              sessions: {
                ...s.sessions,
                [paneId]: {
                  ...cur,
                  status: "ready",
                  queuePaused: cur.queuedMessages.length > 0,
                  turns: cur.turns.map((t) =>
                    t.id === turnId ? { ...t, status: "failed", error: msg } : t,
                  ),
                },
              },
            };
          });
          syncTerminalAgentStatus(paneId, latest.agentId, "ready");
        }
      },

      setMcpServers: async (paneId, servers) => {
        const session = get().sessions[paneId];
        if (!session || !["ready", "error", "closed"].includes(session.status)) return;
        set((s) => ({
          sessions: { ...s.sessions, [paneId]: { ...session, mcpServers: servers } },
        }));
        await get().restartSession(paneId);
      },

      stopTurn: async (paneId) => {
        await agentChatStopTurn(paneId).catch(reportChatError);
      },

      compactSession: async (paneId) => {
        if (get().sessions[paneId]?.status !== "ready") {
          reportChatError("Espera a que el agente esté listo para compactar el contexto.");
          return;
        }
        await agentChatCompact(paneId).catch(reportChatError);
      },

      setOption: async (paneId, key, value) => {
        const cur = get().sessions[paneId];
        if (!cur) return;

        // Only remember preferences that the current driver accepted for delivery.
        const run = activeRuns.get(paneId);
        try {
          await agentChatSetOption(paneId, key, value);
        } catch (err) {
          reportChatError(err);
          return;
        }
        if (activeRuns.get(paneId) !== run) return;
        set((s) => {
          const prev = s.sessions[paneId];
          if (!prev) return s;
          if (key === "model") {
            saveAgentLaunchPrefs(prev.agentId, { model: value });
            return { sessions: { ...s.sessions, [paneId]: { ...prev, currentModel: value } } };
          }
          if (key === "permission_mode") {
            saveAgentLaunchPrefs(prev.agentId, { permissionMode: value });
            return { sessions: { ...s.sessions, [paneId]: { ...prev, currentPermissionMode: value } } };
          }
          if (key === "effort" || key === "thought_level") {
            saveAgentLaunchPrefs(prev.agentId, { effort: value });
          } else if (key === "fastMode") {
            saveAgentLaunchPrefs(prev.agentId, { fastMode: value === "true" });
          } else if (key === "serviceTier") {
            saveAgentLaunchPrefs(prev.agentId, { serviceTier: value });
          }
          const nextOpts = prev.options.map((o) =>
            o.id === key || (key === "effort" && o.category === "thought_level")
              ? { ...o, currentValue: value }
              : o,
          );
          return { sessions: { ...s.sessions, [paneId]: { ...prev, options: nextOpts } } };
        });
      },

      respondPermission: async (paneId, requestId, optionId, answers) => {
        await agentChatRespondPermission(paneId, requestId, optionId, answers).catch(reportChatError);
      },

      setDraft: (paneId, draft) =>
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur || cur.draft === draft) return s;
          return { sessions: { ...s.sessions, [paneId]: { ...cur, draft } } };
        }),

      addAttachments: (paneId, items) =>
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          const existing = cur.attachments.map(normalizeAttachment);
          const next = [...existing];
          for (const raw of items) {
            const norm = normalizeAttachment(raw);
            if (!norm.path) continue;
            if (!next.some((a) => a.id === norm.id || (a.path === norm.path && !norm.isImage))) {
              next.push(norm);
            }
          }
          return { sessions: { ...s.sessions, [paneId]: { ...cur, attachments: next } } };
        }),

      removeAttachment: (paneId, idOrPath) =>
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          return {
            sessions: {
              ...s.sessions,
              [paneId]: {
                ...cur,
                attachments: cur.attachments
                  .map(normalizeAttachment)
                  .filter((a) => a.id !== idOrPath && a.path !== idOrPath),
              },
            },
          };
        }),

      setReplyTo: (paneId, reply) =>
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          return { sessions: { ...s.sessions, [paneId]: { ...cur, replyTo: reply } } };
        }),

      removeQueued: (paneId, queuedId) =>
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          return {
            sessions: {
              ...s.sessions,
              [paneId]: {
                ...cur,
                queuePaused: cur.queuePaused && cur.queuedMessages.length > 1,
                queuedMessages: cur.queuedMessages.filter((q) => q.id !== queuedId),
              },
            },
          };
        }),

      editQueued: (paneId, queuedId) =>
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          const target = cur.queuedMessages.find((q) => q.id === queuedId);
          if (!target) return s;
          return {
            sessions: {
              ...s.sessions,
              [paneId]: {
                ...cur,
                draft: target.prompt,
                attachments: target.attachments,
                replyTo: target.replyTo ?? null,
                queuePaused: cur.queuePaused && cur.queuedMessages.length > 1,
                queuedMessages: cur.queuedMessages.filter((q) => q.id !== queuedId),
              },
            },
          };
        }),

      resumeQueue: (paneId) => {
        const cur = get().sessions[paneId];
        if (!cur || cur.status !== "ready" || cur.queuedMessages.length === 0) return;
        const [next, ...rest] = cur.queuedMessages;
        set((s) => ({
          sessions: {
            ...s.sessions,
            [paneId]: { ...s.sessions[paneId], queuedMessages: rest, queuePaused: false },
          },
        }));
        void get().sendPrompt(paneId, next.prompt, next.attachments, { queued: next });
      },

      toggleReviewed: (paneId, turnId, path) =>
        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          const turns = updateTurn(cur.turns, turnId, (turn) => {
            const reviewed = new Set(turn.reviewedPaths);
            if (reviewed.has(path)) reviewed.delete(path);
            else reviewed.add(path);
            return { ...turn, reviewedPaths: [...reviewed] };
          });
          return { sessions: { ...s.sessions, [paneId]: { ...cur, turns } } };
        }),

      refreshGitSummary: async (paneId) => {
        const cur = get().sessions[paneId];
        if (!cur?.cwd) return;
        try {
          const summary = await agentChatGitSummary(cur.cwd, false);
          set((s) => {
            const latest = s.sessions[paneId];
            if (!latest) return s;
            const nextBranch = summary.branch || latest.gitBranch;
            if (nextBranch === latest.gitBranch) return s;
            return {
              sessions: {
                ...s.sessions,
                [paneId]: {
                  ...latest,
                  gitBranch: nextBranch,
                },
              },
            };
          });
        } catch {
          // non-git workspace: ignore
        }
      },

      closeSession: async (paneId) => {
        const cur = get().sessions[paneId];
        if (cur) discardPaneSnapshots(cur.turns);
        activeRuns.delete(paneId);
        const closing = agentChatClose(paneId);
        useTerminalAgentStore.getState().end(paneId);
        set((s) => {
          if (!s.sessions[paneId]) return s;
          const next = { ...s.sessions };
          delete next[paneId];
          return { sessions: next };
        });
        await closing;
      },

      applyEvent: ({ paneId, event, runId }) => {
        if (runId && activeRuns.get(paneId) !== runId) return;
        let shouldDrainQueue = false;
        let shouldRefreshGit = false;
        let statusSync: { agentId: string; status: AgentChatSessionState["status"] } | null = null;
        let completedTurn: { turn: AgentChatTurn; cwd: string; agentId: string } | null = null;
        let announce: { kind: "done" | "blocked"; workedMs?: number; text?: string } | null = null;

        set((s) => {
          const cur = s.sessions[paneId];
          if (!cur) return s;
          if (event.type === "sessionStatus" && (event.status === "closed" || event.status === "error")) discardPaneSnapshots(cur.turns);
          const next = reduceEvent(cur, event);
          if (next === cur) return s;

          if (event.type === "autoTurnStarted" || event.type === "permissionResolved") {
            statusSync = { agentId: next.agentId, status: next.status };
          } else if (event.type === "sessionStatus") {
            shouldDrainQueue = cur.status === "starting" && next.status === "ready" && !next.queuePaused && next.queuedMessages.length > 0;
            statusSync = { agentId: next.agentId, status: next.status };
          } else if (event.type === "turnCompleted") {
            statusSync = { agentId: next.agentId, status: next.status };
            shouldRefreshGit = true;
            const finished = next.turns.find((t) => t.id === event.turnId);
            if (finished) {
              completedTurn = { turn: finished, cwd: next.cwd, agentId: next.agentId };
            }
            // a turn the user stopped needs no notice; the others do, also those the agent started by itself
            if (event.status !== "cancelled" && finished) {
              const reply = finished.items.filter((it): it is { kind: "text"; id: string; text: string } => it.kind === "text").map((it) => it.text).join(" ");
              announce = { kind: "done", workedMs: event.durationMs ?? Date.now() - finished.createdAt, text: event.status === "failed" ? event.error || reply : reply };
            }
            if (event.status === "completed" && next.queuedMessages.length > 0 && !next.queuePaused) {
              shouldDrainQueue = true;
            }
          } else if (event.type === "permissionRequest") {
            statusSync = { agentId: next.agentId, status: "waiting" };
            announce = { kind: "blocked", text: event.title };
          }
          return { sessions: { ...s.sessions, [paneId]: next } };
        });

        if (statusSync && event.type === "sessionStatus" && event.status === "working" && event.message) {
          reportChatError(event.message);
        }
        const prevAgentStatus = useTerminalAgentStore.getState().sessions[paneId]?.status;
        if (statusSync) {
          syncTerminalAgentStatus(paneId, (statusSync as { agentId: string; status: AgentChatSessionState["status"] }).agentId, (statusSync as { agentId: string; status: AgentChatSessionState["status"] }).status);
        }
        if (shouldRefreshGit) {
          void get().refreshGitSummary(paneId);
        }
        const notice = announce as { kind: "done" | "blocked"; workedMs?: number; text?: string } | null;
        if (notice) announceIdeChat(paneId, notice.kind, { ...notice, prevStatus: prevAgentStatus });

        const sourceRun = activeRuns.get(paneId);
        const drainIfNeeded = () => {
          if (shouldDrainQueue) {
            setTimeout(() => {
              const session = get().sessions[paneId];
              if (session && !session.queuePaused && sourceRun === activeRuns.get(paneId)) {
                get().resumeQueue(paneId);
              }
            }, 50);
          }
        };

        const finishedTurn = completedTurn as { turn: AgentChatTurn; cwd: string; agentId: string } | null;
        if (finishedTurn) {
          const { turn, cwd, agentId } = finishedTurn;
          void computeTurnChangedFiles(cwd, agentId, turn)
            .then((deltaFiles) => {
              if (deltaFiles.length > 0) {
                set((s) => {
                  const latest = s.sessions[paneId];
                  if (!latest) return s;
                  return {
                    sessions: {
                      ...s.sessions,
                      [paneId]: {
                        ...latest,
                        turns: updateTurn(latest.turns, turn.id, (existingTurn) => ({
                          ...existingTurn,
                          changedFiles: mergeTurnFileChanges(existingTurn.changedFiles, deltaFiles, latest.cwd),
                        })),
                      },
                    },
                  };
                });
              }
            })
            .catch(() => {}).finally(drainIfNeeded);
        } else {
          drainIfNeeded();
        }
      },
    }),
    {
      name: "maquina_ide_agent_chats_v1",
      version: 1,
      storage: throttledJsonStorage<Store>(savedChats, 1000),
    },
  ),
);

function interruptTurns(turns: AgentChatTurn[]): AgentChatTurn[] {
  return turns.map((turn) => turn.status !== "running" ? turn : {
    ...turn,
    status: "cancelled",
    items: turn.items.map((it) => it.kind === "tool" && it.status === "running" ? { ...it, status: "failed" } : it),
  });
}

function updateTurn(
  turns: AgentChatTurn[],
  turnId: string,
  fn: (turn: AgentChatTurn) => AgentChatTurn,
): AgentChatTurn[] {
  const idx = turns.findIndex((t) => t.id === turnId);
  if (idx < 0) return turns;
  const copy = [...turns];
  copy[idx] = fn(copy[idx]);
  return copy;
}

function reduceEvent(cur: AgentChatSessionState, ev: AgentChatEvent): AgentChatSessionState {
  switch (ev.type) {
    case "sessionReady":
      return {
        ...cur,
        sessionId: ev.sessionId || cur.sessionId,
        transport: ev.transport,
        models: ev.models.length > 0 ? ev.models : cur.models,
        currentModel: ev.currentModel || cur.currentModel,
        options: ev.options.length > 0 ? ev.options : cur.options,
        permissionModes: ev.permissionModes.length > 0 ? ev.permissionModes : cur.permissionModes,
        currentPermissionMode: ev.currentPermissionMode || cur.currentPermissionMode,
        slashCommands: ev.slashCommands.length > 0 ? ev.slashCommands : cur.slashCommands,
        accountLabel: ev.accountLabel ?? cur.accountLabel,
        awaitingHistory: false,
      };
    case "historyLoaded":
      // Only a /resume asked for it; a pane that reconnects keeps the richer turns it already has.
      return cur.awaitingHistory
        ? { ...cur, awaitingHistory: false, turns: restoredTurns(cur.sessionId || "acp", ev.turns) }
        : cur;
    case "skillsList":
      return { ...cur, nativeSkills: ev.skills };
    case "mcpStatus":
      return { ...cur, mcpStatus: ev.servers, mcpHttpSupported: ev.httpSupported };
    case "optionsUpdated":
      return {
        ...cur,
        models: ev.models ?? cur.models,
        currentModel: ev.currentModel ?? cur.currentModel,
        options: ev.options ?? cur.options,
        permissionModes: ev.permissionModes ?? cur.permissionModes,
        currentPermissionMode: ev.currentPermissionMode ?? cur.currentPermissionMode,
      };
    case "sessionStatus":
      if (ev.status === "closed" || ev.status === "error") {
        return {
          ...cur,
          status: ev.status,
          statusMessage: ev.message ?? cur.statusMessage,
          turns: interruptTurns(cur.turns),
          pendingPermissions: [],
          queuePaused: cur.queuedMessages.length > 0,
        };
      }
      if (cur.pendingPermissions.length && (ev.status === "ready" || ev.status === "working")) return cur;
      if (ev.status === "ready" && cur.turns.some(t => t.status === "running")) return cur;
      return {
        ...cur,
        status: ev.status,
        statusMessage: ev.message ?? (ev.status === "ready" || ev.status === "working" ? undefined : cur.statusMessage),
      };
    case "autoTurnStarted":
    case "turnStarted": {
      if (cur.turns.some((t) => t.id === ev.turnId)) {
        return cur;
      }
      const notice = ev.type === "autoTurnStarted" ? autoTurnNotice(ev.task, ev.taskStatus) : undefined;
      return {
        ...cur,
        status: "working",
        turns: [
          ...cur.turns,
          {
            id: ev.turnId,
            prompt: "",
            attachments: [],
            createdAt: Date.now(),
            status: "running",
            items: [],
            changedFiles: [],
            plan: [],
            receipts: [],
            ...(notice ? { notice } : {}),
          },
        ],
      };
    }
    case "textDelta":
      return {
        ...cur,
        turns: updateTurn(cur.turns, ev.turnId, (turn) => {
          const items = [...turn.items];
          const last = items[items.length - 1];
          if (last && last.kind === "text" && last.id === ev.itemId) {
            items[items.length - 1] = { ...last, text: last.text + ev.text };
          } else {
            const idx = items.findIndex((it) => it.kind === "text" && it.id === ev.itemId);
            if (idx >= 0 && items[idx].kind === "text") {
              items[idx] = { ...items[idx], text: (items[idx] as { kind: "text"; id: string; text: string }).text + ev.text };
            } else {
              items.push({ kind: "text", id: ev.itemId, text: ev.text });
            }
          }
          return { ...turn, items };
        }),
      };
    case "thinkingDelta":
      return {
        ...cur,
        turns: updateTurn(cur.turns, ev.turnId, (turn) => {
          const items = [...turn.items];
          const last = items[items.length - 1];
          if (last && last.kind === "thinking" && last.id === ev.itemId) {
            items[items.length - 1] = { ...last, text: last.text + ev.text };
          } else {
            const idx = items.findIndex((it) => it.kind === "thinking" && it.id === ev.itemId);
            if (idx >= 0 && items[idx].kind === "thinking") {
              items[idx] = { ...items[idx], text: (items[idx] as { kind: "thinking"; id: string; text: string }).text + ev.text };
            } else {
              items.push({ kind: "thinking", id: ev.itemId, text: ev.text });
            }
          }
          return { ...turn, items };
        }),
      };
    case "toolStarted":
      return {
        ...cur,
        turns: updateTurn(cur.turns, ev.turnId, (turn) => {
          const exists = turn.items.some((it) => it.kind === "tool" && it.callId === ev.callId);
          if (exists) return turn;
          return {
            ...turn,
            items: [
              ...turn.items,
              {
                kind: "tool",
                id: ev.itemId,
                callId: ev.callId,
                name: ev.name,
                title: ev.title,
                toolKind: ev.kind,
                status: "running",
                input: ev.input,
              },
            ],
          };
        }),
      };
    case "toolDelta":
      return {
        ...cur,
        turns: updateTurn(cur.turns, ev.turnId, (turn) => ({
          ...turn,
          items: turn.items.map((it) => {
            if (it.kind !== "tool" || it.callId !== ev.callId) return it;
            return {
              ...it,
              title: ev.title ?? it.title,
              output: ev.outputDelta ? (it.output ?? "") + ev.outputDelta : it.output,
            };
          }),
        })),
      };
    case "toolCompleted":
      return {
        ...cur,
        turns: updateTurn(cur.turns, ev.turnId, (turn) => ({
          ...turn,
          changedFiles: mergeTurnFileChanges(turn.changedFiles, ev.fileChanges ?? [], cur.cwd),
          items: turn.items.map((it) => {
            if (it.kind !== "tool" || it.callId !== ev.callId) return it;
            return {
              ...it,
              status: ev.status,
              output: ev.output ?? it.output,
              diff: ev.diff ?? it.diff,
              fileChanges: ev.fileChanges?.length ? ev.fileChanges : it.fileChanges,
            };
          }),
        })),
      };
    case "planUpdated":
      return {
        ...cur,
        turns: updateTurn(cur.turns, ev.turnId, (turn) => ({
          ...turn,
          plan: ev.entries,
        })),
      };
    case "diffUpdated":
      return {
        ...cur,
        turns: updateTurn(cur.turns, ev.turnId, (turn) => ({
          ...turn,
          changedFiles: mergeTurnFileChanges(turn.changedFiles, ev.files, cur.cwd),
        })),
      };
    case "tokenUsage":
      return {
        ...cur,
        tokenUsage: {
          used: ev.usedTokens,
          window: ev.contextWindow,
          input: ev.inputTokens,
          output: ev.outputTokens,
          ...(ev.compactAt ? { compactAt: ev.compactAt } : {}),
        },
      };
    case "permissionRequest":
      return {
        ...cur,
        status: "waiting",
        pendingPermissions: [
          ...cur.pendingPermissions.filter((p) => p.requestId !== ev.requestId),
          {
            requestId: ev.requestId,
            kind: ev.kind,
            title: ev.title,
            description: ev.description,
            toolName: ev.toolName,
            command: ev.command,
            cwd: ev.cwd,
            input: ev.input,
            options: ev.options,
            questions: ev.questions,
          },
        ],
      };
    case "permissionResolved": {
      const target = cur.pendingPermissions.find((p) => p.requestId === ev.requestId);
      if (!target) return cur;
      const active = cur.turns.find(t => t.status === "running");
      const receipt: PermissionReceipt = { requestId: ev.requestId, title: target.title, decision: ev.decision, at: Date.now() };
      return {
        ...cur,
        status: cur.pendingPermissions.length > 1 ? "waiting" : active ? "working" : "ready",
        pendingPermissions: cur.pendingPermissions.filter((p) => p.requestId !== ev.requestId),
        turns: active
          ? updateTurn(cur.turns, active.id, (turn) => ({
              ...turn,
              receipts: [...turn.receipts, receipt],
            }))
          : cur.turns,
      };
    }
    case "turnCompleted":
      if (!cur.turns.some(t => t.id === ev.turnId && t.status === "running")) return cur;
      return {
        ...cur,
        pendingPermissions: [],
        status: cur.turns.some(t => t.id !== ev.turnId && t.status === "running") ? "working" : "ready",
        queuePaused: ev.status !== "completed" && cur.queuedMessages.length > 0 ? true : cur.queuePaused,
        turns: updateTurn(cur.turns, ev.turnId, (turn) => ({
          ...turn,
          status: ev.status,
          error: ev.error ?? turn.error,
          durationMs: ev.durationMs ?? turn.durationMs,
          items: turn.items.map((it) =>
            it.kind === "tool" && it.status === "running"
              ? { ...it, status: ev.status === "failed" ? "failed" : "completed" }
              : it,
          ),
        })),
      };
  }
}
