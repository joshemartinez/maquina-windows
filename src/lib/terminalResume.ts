/**
 * Resuming coding agents after the computer restarts: the terminal host keeps shells alive while the app is closed,
 * but a reboot ends them. A pane that had an agent open then comes back with a fresh shell; these commands reopen the
 * agent's last conversation in that folder instead of starting an empty one.
 */

/** The command that reopens an agent's most recent conversation in the current folder. */
const RESUME_COMMANDS: Record<string, string> = {
  claude: "claude --continue",
  codex: "codex resume --last",
  opencode: "opencode --continue",
};

export function resumeCommandFor(agentId: string | undefined): string | undefined {
  return agentId ? RESUME_COMMANDS[agentId] : undefined;
}

/**
 * What a pane should do when its shell had to be started again (not reattached). `hadSession` is whether the pane
 * ran before (it has a saved screen); `lastAgent` the agent last seen running in it; `initCommand` what it was opened
 * with. Returns the command to start with and, for an agent the user had typed by hand, an offer to resume it.
 */
export function planRestart(options: { hadSession: boolean; lastAgent?: string; initCommand?: string }): { initCommand?: string; offer?: { agentId: string; command: string } } {
  const { hadSession, lastAgent, initCommand } = options;
  const resume = hadSession ? resumeCommandFor(lastAgent) : undefined;
  if (!resume) return { initCommand };
  // opened as this agent: start straight into its last conversation
  if (initCommand) return { initCommand: resume };
  // the user had typed it by hand: ask, they may not want it back
  return { offer: { agentId: lastAgent!, command: resume } };
}
