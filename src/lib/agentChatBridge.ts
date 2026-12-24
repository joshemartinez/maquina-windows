/**
 * Typed bridge between the React IDE Chat UI and Rust's `agent_chat` Tauri commands/events.
 * Includes graceful fallbacks when running outside Tauri (e.g. Vite browser tests).
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "./tauriBridge";
import { getSeedCatalog, ideAgentDisplayName, normalizeIdeAgentId } from "./agentChatCatalog";

export interface AgentOptionChoice {
  value: string;
  label: string;
  description?: string;
}

export interface AgentModelOption {
  id: string;
  label: string;
  description?: string;
  resolvedModel?: string;
  isDefault: boolean;
  overflow: boolean;
  effortLevels: string[];
  defaultEffort?: string;
  supportsFastMode: boolean;
  serviceTiers: AgentOptionChoice[];
}

export interface AgentConfigOption {
  id: string;
  label: string;
  category: "thought_level" | "mode" | "speed" | "toggle" | "model" | "other" | string;
  kind: "select" | "boolean" | string;
  choices: AgentOptionChoice[];
  currentValue: string;
}

export interface AgentPermissionModeOption {
  id: string;
  label: string;
  description: string;
}

export interface AgentSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  group: string;
  trigger: string;
}

export interface AgentPermissionOption {
  id: string;
  label: string;
  kind: string;
}

export interface AgentQuestionOption {
  label: string;
  description: string;
}

export interface AgentQuestionItem {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AgentQuestionOption[];
}

export interface AgentFileChange {
  path: string;
  added: number;
  removed: number;
  status: string;
  diff?: string;
}

export interface AgentPlanEntry {
  title: string;
  status: "pending" | "in_progress" | "completed" | string;
}

export interface AgentPermissionRequest {
  requestId: string;
  kind: "permission" | "question";
  title: string;
  description?: string;
  toolName?: string;
  command?: string;
  cwd?: string;
  input?: unknown;
  options: AgentPermissionOption[];
  questions: AgentQuestionItem[];
}

export type AgentChatEvent =
  | {
      type: "sessionReady";
      sessionId: string;
      agentId: string;
      transport: string;
      models: AgentModelOption[];
      currentModel: string;
      options: AgentConfigOption[];
      permissionModes: AgentPermissionModeOption[];
      currentPermissionMode: string;
      slashCommands: AgentSlashCommand[];
      accountLabel?: string;
    }
  | {
      type: "optionsUpdated";
      models?: AgentModelOption[];
      currentModel?: string;
      options?: AgentConfigOption[];
      permissionModes?: AgentPermissionModeOption[];
      currentPermissionMode?: string;
    }
  | {
      type: "sessionStatus";
      status: "starting" | "ready" | "working" | "waiting" | "error" | "closed";
      message?: string;
    }
  | { type: "skillsList"; skills: IdeSkill[] }
  | { type: "mcpStatus"; servers: IdeMcpStatus[]; httpSupported: boolean | null }
  | { type: "turnStarted"; turnId: string }
  /** a turn the agent began by itself (a background task finished…); notice says why */
  | { type: "autoTurnStarted"; turnId: string; task?: string; taskStatus?: "completed" | "failed" | "stopped" }
  | { type: "textDelta"; turnId: string; itemId: string; text: string }
  | { type: "thinkingDelta"; turnId: string; itemId: string; text: string }
  | {
      type: "toolStarted";
      turnId: string;
      itemId: string;
      callId: string;
      name: string;
      title: string;
      kind: string;
      input?: unknown;
    }
  | {
      type: "toolDelta";
      turnId: string;
      itemId: string;
      callId: string;
      outputDelta?: string;
      title?: string;
    }
  | {
      type: "toolCompleted";
      turnId: string;
      itemId: string;
      callId: string;
      status: "completed" | "failed";
      output?: string;
      diff?: string;
      fileChanges: AgentFileChange[];
    }
  | { type: "planUpdated"; turnId: string; entries: AgentPlanEntry[] }
  | { type: "diffUpdated"; turnId: string; files: AgentFileChange[] }
  | {
      type: "tokenUsage";
      usedTokens: number;
      contextWindow: number;
      inputTokens: number;
      outputTokens: number;
      /** Where the CLI compacts on its own (Claude Code can do it well before the window ends) */
      compactAt?: number;
    }
  | ({ type: "permissionRequest" } & AgentPermissionRequest)
  | { type: "permissionResolved"; requestId: string; decision: string }
  | { type: "historyLoaded"; turns: StoredHistoryTurn[] }
  | {
      type: "turnCompleted";
      turnId: string;
      status: "completed" | "failed" | "cancelled";
      error?: string;
      durationMs?: number;
    };

/** A saved conversation of an agent, as listed by `/resume`. */
export interface StoredAgentSession {
  id: string;
  title: string;
  /** Last activity, Unix ms (0 when the agent does not say). */
  updatedAt: number;
  /** Where it was started: "terminal", "ide" or unknown. */
  origin?: "terminal" | "ide";
}

/** One exchange of a saved conversation: what was asked and what the agent answered. */
export interface StoredHistoryTurn {
  prompt: string;
  reply: string;
  tools: number;
  createdAt: number;
}

export interface IdeSkill {
  native?: boolean;
  name: string;
  description: string;
  path: string;
}

export interface IdeMcpStatus {
  name: string;
  status: string;
  tools: string[];
}

export interface IdeRemoteMcp {
  name: string;
  url: string;
}

export async function agentChatIntegrations(agentId: string, cwd: string) {
  if (!isTauriEnvironment()) return { skills: [], servers: [] };
  return invoke<{ skills: IdeSkill[]; servers: IdeMcpStatus[] }>("agent_chat_integrations", { agentId, cwd });
}

export interface AgentChatEnvelope {
  runId?: string;
  paneId: string;
  event: AgentChatEvent;
}

export interface StartAgentChatParams {
  runId: string;
  mcpServers?: IdeRemoteMcp[];
  paneId: string;
  agentId: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  fastMode?: boolean;
  serviceTier?: string;
  resumeSessionId?: string;
  customCommand?: string;
}

export interface SendAgentTurnParams {
  paneId: string;
  turnId: string;
  prompt: string;
  attachments?: string[];
  model?: string;
  effort?: string;
  serviceTier?: string;
  permissionMode?: string;
  fastMode?: boolean;
}

export interface WorkspaceFileMatch {
  path: string;
  relPath: string;
  isDir: boolean;
}

export interface GitWorkspaceSummary {
  branch: string;
  files: AgentFileChange[];
}

type MockListener = (envelope: AgentChatEnvelope) => void;
const mockListeners = new Set<MockListener>();
function emitMock(paneId: string, event: AgentChatEvent) {
  for (const fn of mockListeners) fn({ paneId, event });
}

export async function listenAgentChatEvents(
  handler: (envelope: AgentChatEnvelope) => void,
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) {
    mockListeners.add(handler);
    return () => {
      mockListeners.delete(handler);
    };
  }
  return listen<AgentChatEnvelope>("agent-chat-event", (event) => {
    if (event.payload) handler(event.payload);
  });
}

export async function agentChatStart(params: StartAgentChatParams): Promise<void> {
  if (!isTauriEnvironment()) {
    const norm = normalizeIdeAgentId(params.agentId);
    const seed = getSeedCatalog(norm);
    setTimeout(() => {
      emitMock(params.paneId, {
        type: "sessionReady",
        sessionId: `preview-${norm}-${params.paneId.slice(-6)}`,
        agentId: norm,
        transport: "preview",
        models: seed.models,
        currentModel: params.model || seed.currentModel,
        options: seed.options,
        permissionModes: seed.permissionModes,
        currentPermissionMode: params.permissionMode || seed.currentPermissionMode,
        slashCommands: seed.slashCommands,
      });
      emitMock(params.paneId, { type: "sessionStatus", status: "ready" });
    }, 30);
    return;
  }
  await invoke("agent_chat_start", { params });
}

export async function agentChatSend(params: SendAgentTurnParams): Promise<void> {
  if (!isTauriEnvironment()) {
    const tid = params.turnId;
    emitMock(params.paneId, { type: "turnStarted", turnId: tid });
    emitMock(params.paneId, { type: "sessionStatus", status: "working" });
    setTimeout(() => {
      emitMock(params.paneId, {
        type: "textDelta",
        turnId: tid,
        itemId: `preview-text-${tid}`,
        text: `Vista previa de **${ideAgentDisplayName("claude")}** en navegador.\n\nRecibido: \`${params.prompt}\``,
      });
      emitMock(params.paneId, { type: "turnCompleted", turnId: tid, status: "completed", durationMs: 120 });
      emitMock(params.paneId, { type: "sessionStatus", status: "ready" });
    }, 80);
    return;
  }
  await invoke("agent_chat_send", { params });
}

export async function agentChatStopTurn(paneId: string): Promise<void> {
  if (!isTauriEnvironment()) {
    emitMock(paneId, { type: "sessionStatus", status: "ready" });
    return;
  }
  await invoke("agent_chat_stop_turn", { paneId });
}

export async function agentChatCompact(paneId: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("agent_chat_compact", { paneId });
}

export async function agentChatClose(paneId: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("agent_chat_close", { paneId }).catch(() => {});
}

export async function agentChatSetOption(paneId: string, key: string, value: string): Promise<void> {
  if (!isTauriEnvironment()) {
    if (key === "model") {
      emitMock(paneId, { type: "optionsUpdated", currentModel: value });
    } else if (key === "permission_mode") {
      emitMock(paneId, { type: "optionsUpdated", currentPermissionMode: value });
    }
    return;
  }
  await invoke("agent_chat_set_option", { paneId, key, value });
}

export async function agentChatRespondPermission(
  paneId: string,
  requestId: string,
  optionId: string,
  answers?: Record<string, string>,
): Promise<void> {
  if (!isTauriEnvironment()) {
    emitMock(paneId, { type: "permissionResolved", requestId, decision: optionId });
    return;
  }
  await invoke("agent_chat_respond_permission", { paneId, requestId, optionId, answers: answers ?? null });
}

export async function agentChatListFiles(cwd: string, query: string): Promise<WorkspaceFileMatch[]> {
  if (!isTauriEnvironment()) {
    return [
      { path: `${cwd}/src/App.tsx`, relPath: "src/App.tsx", isDir: false },
      { path: `${cwd}/package.json`, relPath: "package.json", isDir: false },
    ].filter((f) => !query || f.relPath.toLowerCase().includes(query.toLowerCase()));
  }
  return invoke<WorkspaceFileMatch[]>("agent_chat_list_files", { cwd, query });
}

export async function agentChatGitSummary(cwd: string, includeFiles = false): Promise<GitWorkspaceSummary> {
  if (!isTauriEnvironment()) {
    return { branch: "main", files: [] };
  }
  return invoke<GitWorkspaceSummary>("agent_chat_git_summary", { cwd, includeFiles });
}

/** Saved sessions of an agent in a folder, newest first. */
export async function agentChatListSessions(agentId: string, cwd: string, customCommand?: string): Promise<StoredAgentSession[]> {
  if (!isTauriEnvironment()) return [];
  return invoke<StoredAgentSession[]>("agent_chat_list_sessions", { agentId, cwd, customCommand: customCommand ?? null });
}

/** What was said in a saved session. ACP agents return nothing here: they replay it when resumed. */
export async function agentChatLoadHistory(agentId: string, cwd: string, sessionId: string): Promise<StoredHistoryTurn[]> {
  if (!isTauriEnvironment()) return [];
  return invoke<StoredHistoryTurn[]>("agent_chat_load_history", { agentId, cwd, sessionId });
}
