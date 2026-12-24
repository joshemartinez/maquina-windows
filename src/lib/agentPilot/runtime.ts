import { writePtyData } from "../tauriBridge";
import { extrasFor } from "../terminalExtras/controller";
import { layoutBounds } from "../terminalLayout";
import { useTerminalViewStore } from "../../store/useTerminalViewStore";
import { useTerminalAgentStore } from "../../store/useTerminalAgentStore";
export { notifyOs } from "./osNotifyRuntime";
export { automationPaused } from "./budgetGate";

/** Glue between the agent tools and the running app: terminals, windows, notifications. */

/** The last lines a terminal pane has on screen (the visible part, without the empty rows below the cursor). */
export function paneScreen(paneId: string, lines = 7): string[] {
  const extras = extrasFor(paneId);
  if (!extras) return [];
  const buffer = extras.term.buffer.active;
  const out: string[] = [];
  for (let y = buffer.baseY + extras.term.rows - 1; y >= 0 && out.length < lines; y--) {
    const text = buffer.getLine(y)?.translateToString(true) ?? "";
    if (text.trim() || out.length) out.unshift(text);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.slice(-lines);
}

/** The space a terminal pane belongs to ("" when it is not in a terminal tab). */
export function workspaceOfPane(paneId: string): string {
  for (const station of useTerminalViewStore.getState().stations) {
    if (layoutBounds(station.layout).panes.some(({ pane }) => pane.node.id === paneId)) return station.workspaceId;
  }
  return "";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Types a message into an agent's prompt and sends it. Several lines travel as one paste (agents' prompts take
 * bracketed paste), so a newline does not send half of it; a plain shell gets it on one line.
 */
export async function sendToAgentPane(paneId: string, text: string, submit = true): Promise<void> {
  const term = extrasFor(paneId)?.term;
  const isAgent = !!useTerminalAgentStore.getState().sessions[paneId];
  const bracketed = term ? !!term.modes?.bracketedPasteMode : isAgent;
  const body = bracketed ? `\x1b[200~${text.replace(/\r?\n/g, "\r")}\x1b[201~` : text.replace(/\s*\r?\n\s*/g, " ");
  await writePtyData(paneId, body);
  if (!submit) return;
  // a long paste is still being taken in when Enter arrives too early
  await sleep(Math.min(1500, 180 + text.length / 30));
  await writePtyData(paneId, "\r");
}
