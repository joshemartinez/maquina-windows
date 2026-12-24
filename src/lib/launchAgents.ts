import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { gitWorktreeAdd, writePtyData } from "./tauriBridge";
import { keySequence, trustAnswer } from "./agentLaunch";
import type { WidgetConfig } from "../types/workspace";

export interface LaunchOptions {
  /** Name shown on each window: "Claude" becomes "Claude #1", "Claude #2"… */
  title: string;
  /** Used for branch names: agente/<slug>-<n> */
  slug: string;
  /** What starts the agent; empty = a plain shell */
  command: string;
  count: number;
  /** Give each terminal its own git worktree and branch */
  isolate: boolean;
  /** One task per terminal; how it reaches the agent is up to `deliver` */
  tasks?: string[];
  /** Force a shell: quoting a task into a command line depends on it */
  shell?: string;
  /** Builds the full command for a terminal when the task can travel as an argument; null = type it later */
  withTask?: (command: string, task: string) => string | null;
}

/** One terminal running a given shell: `wsl`, `wsl:<distro>` or `ssh:<args>` (see resolve_remote_shell in pty.rs) */
export function openShellTerminal(title: string, shell: string): string {
  return useWorkspaceStore.getState().addNode("terminal", { title, config: { shell } });
}

/** PowerShell single-quoted literal: no variable expansion, only ' needs doubling. Newlines and " are flattened. */
export function psQuote(text: string): string {
  const flat = text.replace(/\r?\n+/g, " ").replace(/"/g, "'").trim();
  return `'${flat.replace(/'/g, "''")}'`;
}

/**
 * Opens `count` terminals starting `command`, optionally each in its own worktree. Returns the node ids that were
 * created and, for tasks that could not travel in the command line, the ones still waiting to be typed in.
 */
export async function launchTerminals(o: LaunchOptions): Promise<{ ids: string[]; typeLater: { id: string; task: string }[] }> {
  const store = useWorkspaceStore.getState();
  const workspace = store.getActiveWorkspace();
  const existing = workspace.nodes.filter((n) => n.type === "terminal" && n.title.startsWith(o.title)).length;
  const ids: string[] = [];
  const typeLater: { id: string; task: string }[] = [];

  for (let i = 0; i < o.count; i++) {
    const number = existing + i + 1;
    const task = o.tasks?.[i]?.trim();
    let command = o.command.trim();
    let later = false;
    if (task && command) {
      const full = o.withTask?.(command, task) ?? null;
      if (full) command = full;
      else later = true;
    }

    const config: WidgetConfig = {};
    if (command) config.initCommand = command;
    if (o.shell) config.shell = o.shell;
    if (o.isolate) {
      // A name taken by an earlier run just moves on to the next number
      let made: { path: string; branch: string } | null = null;
      let lastError = "";
      for (let n = number; n < number + 25 && !made; n++) {
        const branch = `agente/${o.slug}-${n}`;
        try {
          made = { path: await gitWorktreeAdd(workspace.rootPath, branch), branch };
        } catch (e) {
          lastError = String(e);
          if (!/Ya existe|already exists|ya existe/i.test(lastError)) break;
        }
      }
      if (!made) throw new Error(lastError.replace(/^Error:\s*/, "") || "No se pudo crear el worktree");
      config.cwd = made.path;
      config.worktreeBranch = made.branch;
    }

    const id = store.addNode("terminal", { title: `${o.title} #${number}`, config });
    ids.push(id);
    if (later && task) typeLater.push({ id, task });
  }
  return { ids, typeLater };
}

/**
 * A new agent in a new folder starts by asking whether to trust it. For a folder the user just asked to open it in,
 * this watches the terminal for up to 45 s and answers that one question (and nothing else).
 */
export function answerTrustPrompt(nodeId: string): void {
  const started = Date.now();
  const timer = setInterval(() => {
    const state = useWorkspaceStore.getState();
    const gone = !state.getActiveWorkspace().nodes.some((n) => n.id === nodeId);
    const age = Date.now() - started;
    if (gone || age > 45_000) {
      clearInterval(timer);
      return;
    }
    const keys = trustAnswer(state.terminalBuffers[nodeId] ?? "");
    if (!keys) return;
    clearInterval(timer);
    // one key at a time: the agent redraws between them
    keys.forEach((k, i) => setTimeout(() => void writePtyData(nodeId, keySequence([k])).catch(() => {}), i * 400));
  }, 700);
}

/**
 * Types a task into an agent that is still starting up. There is no reliable "ready" signal across agents, so this
 * waits until the terminal has printed something and then stayed quiet for a while.
 */
export function typeTaskWhenReady(nodeId: string, task: string): void {
  const flat = task.replace(/\r?\n+/g, " ").trim();
  const started = Date.now();
  let lastLength = -1;
  let lastChange = Date.now();
  const timer = setInterval(() => {
    const length = (useWorkspaceStore.getState().terminalBuffers[nodeId] ?? "").length;
    if (length !== lastLength) {
      lastLength = length;
      lastChange = Date.now();
    }
    const age = Date.now() - started;
    const quiet = Date.now() - lastChange;
    if ((length > 0 && quiet >= 3500 && age >= 6000) || age > 40_000) {
      clearInterval(timer);
      void writePtyData(nodeId, `${flat}\r`).catch(() => {});
    }
  }, 500);
}
