import { useTerminalAgentStore, type TerminalAgentStatus } from "../store/useTerminalAgentStore";
import { useTerminalViewStore, paneIds } from "../store/useTerminalViewStore";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { useViewStore } from "../store/useViewStore";
import { detachWorkspaceWindow } from "./tauriBridge";

const isDetachedWindowLocation = () =>
  typeof window !== "undefined" && new URLSearchParams(window.location.search).has("workspace");

function focusPaneSoon(paneId: string, attemptsLeft = 3) {
  if (typeof requestAnimationFrame !== "function") return;
  const escaped = CSS.escape(paneId);
  const step = (remaining: number) => {
    const paneEl = document.querySelector<HTMLElement>(`[data-terminal-pane="${escaped}"]`);
    const target = paneEl?.querySelector<HTMLElement>(".xterm-helper-textarea");
    const visible = Boolean(target && paneEl && paneEl.getClientRects().length > 0);
    if (visible && target) {
      target.focus({ preventScroll: true });
      if (document.activeElement === target || remaining <= 0) return;
    }
    if (remaining > 0) requestAnimationFrame(() => step(remaining - 1));
  };
  requestAnimationFrame(() => step(attemptsLeft));
}

/** Brings a terminal pane to the front wherever it is: its space, its tab (parked or not), un-zoomed, canvas widget or detached window. */
export function revealTerminalPane(paneId: string): boolean {
  const { availableViews } = useViewStore.getState();
  const view = useTerminalViewStore.getState();
  const station = view.stations.find((s) => paneIds(s.layout).includes(paneId));
  const wsState = useWorkspaceStore.getState();
  if (station) {
    if (!availableViews.includes("terminal")) return false;
    const ws = wsState.workspaces.find((w) => w.id === station.workspaceId);
    const detached = !isDetachedWindowLocation() && wsState.detachedWorkspaceIds.includes(station.workspaceId);
    if (station.parked) view.unpark(station.id);
    view.select(station.id);
    if (station.maximizedPaneId && station.maximizedPaneId !== paneId) view.maximize(station.id, station.maximizedPaneId);
    view.focus(station.id, paneId);
    useTerminalAgentStore.getState().markSeen(paneId);
    if (detached) {
      void detachWorkspaceWindow({ workspaceId: station.workspaceId, title: ws?.name ?? "" });
      return true;
    }
    if (useViewStore.getState().view !== "terminal") useViewStore.getState().setView("terminal");
    if (ws && useWorkspaceStore.getState().activeWorkspaceId !== station.workspaceId) useWorkspaceStore.getState().setActiveWorkspace(station.workspaceId);
    focusPaneSoon(paneId);
    return true;
  }

  const ownerWs = wsState.workspaces.find((w) => w.nodes.some((n) => n.id === paneId));
  if (!ownerWs || !availableViews.includes("workspace")) return false;
  useTerminalAgentStore.getState().markSeen(paneId);
  if (!isDetachedWindowLocation() && wsState.detachedWorkspaceIds.includes(ownerWs.id)) {
    void detachWorkspaceWindow({ workspaceId: ownerWs.id, title: ownerWs.name });
    return true;
  }
  if (ownerWs.id !== wsState.activeWorkspaceId) wsState.setActiveWorkspace(ownerWs.id);
  if (useViewStore.getState().view !== "workspace") useViewStore.getState().setView("workspace");
  useWorkspaceStore.getState().focusNode(paneId);
  focusPaneSoon(paneId);
  return true;
}

/** Which agents want the user, most urgent first: waiting for an answer, then finished, oldest first within each. */
export function agentsNeedingAttention(): { paneId: string; status: TerminalAgentStatus; since: number }[] {
  if (!useViewStore.getState().availableViews.includes("terminal")) return [];
  const { stations } = useTerminalViewStore.getState();
  const open = new Set(stations.flatMap((s) => paneIds(s.layout)));
  return Object.entries(useTerminalAgentStore.getState().sessions)
    .filter(([paneId, s]) => open.has(paneId) && (s.status === "blocked" || s.status === "done"))
    .map(([paneId, s]) => ({ paneId, status: s.status, since: s.since }))
    .sort((a, b) => (a.status === b.status ? a.since - b.since : a.status === "blocked" ? -1 : 1));
}

/** Jumps to the next agent that needs the user, after `currentPaneId` when it is one of them. False when none does. */
export function revealNextAgentNeedingAttention(currentPaneId?: string): boolean {
  const list = agentsNeedingAttention();
  if (!list.length) return false;
  const at = list.findIndex((item) => item.paneId === currentPaneId);
  return revealTerminalPane(list[(at + 1) % list.length].paneId);
}
