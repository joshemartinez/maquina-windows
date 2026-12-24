import { useTerminalViewStore } from "../store/useTerminalViewStore";
import { useSettingsStore } from "../store/useSettingsStore";
import { gitWorktreeAdd } from "./tauriBridge";
import { sanitizeWorkspaceIconId } from "./customWorkspaceIcons";
import { normalizeIdeAgentId } from "./agentChatCatalog";
import type { WorkspaceIconId } from "../types/workspace";

/** A branch name for an agent's own worktree: agente/codex-1116-0942 (month, day, hour, minute). */
export function agentWorktreeBranch(agentId: string, at: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const slug = agentId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "agente";
  return `agente/${slug}-${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
}

export interface LaunchAgentOptions {
  workspaceId: string;
  /** Catalog id of the agent (claude, codex…), used for the worktree branch */
  agentId: string;
  /** The line typed into the new shell (the agent's command, maybe with flags and a first task) */
  command: string;
  cwd: string;
  name: string;
  /** Open as a classic interactive PTY ("terminal") or structured chat ("ide"). */
  mode?: "terminal" | "ide";
  /** Work in a new git worktree on its own branch, so its edits never collide with other agents' */
  worktree?: boolean;
  /** Use this id for the new pane (agents that start agents need to know it in advance) */
  paneId?: string;
  /** Do not switch the user's view to the new tab */
  background?: boolean;
  icon?: WorkspaceIconId;
}

/** Opens a terminal or IDE chat tab running an agent; with `worktree`, first creates its worktree. Returns the folder it runs in. */
export async function launchTerminalAgent(options: LaunchAgentOptions): Promise<string> {
  let cwd = options.cwd;
  let extra: { worktreeBranch?: string; worktreeRepo?: string } = {};
  if (options.worktree) {
    const branch = agentWorktreeBranch(options.agentId);
    cwd = await gitWorktreeAdd(options.cwd, branch);
    extra = { worktreeBranch: branch, worktreeRepo: options.cwd };
  }
  if (options.mode === "ide") {
    const norm = normalizeIdeAgentId(options.agentId);
    const defaultIcon = sanitizeWorkspaceIconId(norm === "claude" ? "cli-clawd" : `cli-${norm}`);
    useTerminalViewStore.getState().add(options.workspaceId, {
      cwd,
      ideAgentId: norm,
      lastAgent: norm,
      ...extra,
    }, {
      name: options.name,
      icon: options.icon ?? (options.worktree ? "git" : defaultIcon),
      kind: "agent-chat",
      paneId: options.paneId,
      background: options.background,
    });
    return cwd;
  }
  useTerminalViewStore.getState().add(options.workspaceId, {
    shell: useSettingsStore.getState().terminalDefaultShell,
    cwd,
    initCommand: options.command,
    lastAgent: options.agentId,
    ...extra,
  }, {
    name: options.name,
    icon: options.icon ?? (options.worktree ? "git" : undefined),
    paneId: options.paneId,
    background: options.background,
  });
  return cwd;
}
