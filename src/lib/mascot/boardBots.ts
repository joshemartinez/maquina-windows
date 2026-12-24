import { useMascotStore, MAX_EXTRAS } from "../../store/useMascotStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useActiveBotStore } from "../../store/useActiveBotStore";
import type { TeamAgent } from "../team";
import { toast } from "../toast";

/** More bots of your team on the board, next to the Director's one */

/** The part of the screen where the board is drawn */
export function boardRect(): { left: number; top: number; right: number; bottom: number } {
  const el = document.querySelector<HTMLElement>('[data-board="canvas"]');
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : { left: 0, top: 44, right: window.innerWidth, bottom: window.innerHeight };
}

/** Screen point -> board coordinates of the active board */
export function screenToBoard(sx: number, sy: number): { x: number; y: number } {
  const vp = useWorkspaceStore.getState().getActiveWorkspace().viewport;
  const r = boardRect();
  return { x: (sx - r.left - vp.x) / vp.zoom, y: (sy - r.top - vp.y) / vp.zoom };
}

/** Bots of the team you can still add to the active board (not the Director's one, not already there) */
export function addableAgents(agents: TeamAgent[]): TeamAgent[] {
  const ws = useWorkspaceStore.getState().getActiveWorkspace().id;
  const on = new Set((useMascotStore.getState().extras[ws] ?? []).map((b) => b.agentId));
  const active = useActiveBotStore.getState().id;
  return agents.filter((a) => a.id !== active && !on.has(a.id));
}

/** Puts `agent` on the active board, standing at the screen point `at` (feet), or beside the Director's bot */
export function addBotToBoard(agent: TeamAgent, at?: { sx: number; sy: number }): void {
  const wsState = useWorkspaceStore.getState().getActiveWorkspace();
  if (wsState.layoutMode !== "canvas") {
    toast("Los bots extra viven en el pizarrón: pasa a modo pizarrón para verlos", "info", 5000);
  }
  const mascot = useMascotStore.getState();
  const list = mascot.extras[wsState.id] ?? [];
  if (list.length >= MAX_EXTRAS) {
    toast(`Ya hay ${MAX_EXTRAS} bots extra en este pizarrón`, "info");
    return;
  }
  let p: { x: number; y: number };
  if (at) p = screenToBoard(at.sx, at.sy);
  else {
    const main = mascot.places[wsState.id];
    const r = boardRect();
    const base = main ?? screenToBoard(r.left + 150, r.bottom - 14);
    p = { x: base.x + 170 * (list.length + 1), y: base.y };
  }
  if (!mascot.enabled) mascot.patchPrefs({ enabled: true });
  mascot.addExtra(wsState.id, agent.id, p);
}
