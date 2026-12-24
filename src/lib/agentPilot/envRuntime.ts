import { useAgentPilotStore } from "../../store/useAgentPilotStore";
import { useTerminalViewStore } from "../../store/useTerminalViewStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { layoutBounds } from "../terminalLayout";
import { envSecretGetMany } from "./api";
import { buildEnv, envGuardReason, leakedSecrets } from "./env";

/** The space's environment variables at work: given to new terminals, and watched in commands and output. */

/** The space a terminal belongs to: its terminal tab's, or the board's that holds it as a window. */
export function spaceOfTerminal(paneId: string): string {
  for (const station of useTerminalViewStore.getState().stations) {
    if (layoutBounds(station.layout).panes.some(({ pane }) => pane.node.id === paneId)) return station.workspaceId;
  }
  return useWorkspaceStore.getState().workspaces.find((w) => w.nodes.some((n) => n.id === paneId))?.id ?? "";
}

/** Secret values read this session, by space: only used to notice them in output, never written anywhere. */
const known = new Map<string, Record<string, string>>();

export function rememberSecrets(workspaceId: string, values: Record<string, string>): void {
  known.set(workspaceId, { ...(known.get(workspaceId) ?? {}), ...values });
}

export function forgetSecret(workspaceId: string, name: string): void {
  const values = known.get(workspaceId);
  if (values) delete values[name];
}

/** What a new shell of this terminal gets on top of the usual environment, or undefined when the space has none. */
export async function terminalEnvFor(paneId: string): Promise<Record<string, string> | undefined> {
  const workspaceId = spaceOfTerminal(paneId);
  const vars = workspaceId ? useAgentPilotStore.getState().env[workspaceId] ?? [] : [];
  if (!vars.length) return undefined;
  const secretNames = vars.filter((v) => v.secret).map((v) => v.name);
  const secrets = await envSecretGetMany(workspaceId, secretNames).catch(() => ({} as Record<string, string>));
  rememberSecrets(workspaceId, secrets);
  return buildEnv(vars, secrets);
}

/** A reason to stop before running `command` in this terminal (prints secrets, commits a .env), or null. */
export function envDanger(paneId: string, command: string): { reason: string } | null {
  const workspaceId = spaceOfTerminal(paneId);
  const names = (useAgentPilotStore.getState().env[workspaceId] ?? []).filter((v) => v.secret).map((v) => v.name);
  const reason = envGuardReason(command, names);
  return reason ? { reason } : null;
}

/** Names of the space's secrets whose value appears in `output`. */
export function secretsIn(paneId: string, output: string): string[] {
  const values = known.get(spaceOfTerminal(paneId));
  return values ? leakedSecrets(output, values) : [];
}
