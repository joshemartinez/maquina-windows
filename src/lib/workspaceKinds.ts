import type { AppView } from "../store/useViewStore.ts";
import type { Workspace, WorkspaceKind } from "../types/workspace.ts";

export const workspaceKind = (ws: Pick<Workspace, "kind"> | undefined): WorkspaceKind => ws?.kind === "terminal" ? "terminal" : "spaces";
export const kindForView = (view: AppView): WorkspaceKind => view === "terminal" ? "terminal" : "spaces";

type StationRef = { id: string; workspaceId: string };
const TERMINAL_DEFAULT_ID = "ws-terminal-default";

function terminalSpace(from: Partial<Workspace>, id: string, name: string): Workspace {
  return {
    id, name, kind: "terminal", icon: from.icon ?? "terminal", badge: from.badge ?? "TERM", rootPath: from.rootPath ?? "",
    layoutMode: "canvas", tilingPreset: "grid-2x2", viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], connections: [], createdAt: from.createdAt ?? 0,
  };
}

/**
 * Older builds shared one workspace list between Terminal and Espacios.
 * Workspaces without a kind are split: their canvas stays in Espacios and their terminal tabs move to a
 * terminal twin with a deterministic id, so every window migrates the same way. PTY ids never change.
 */
export function separateWorkspaceKinds(workspaces: Workspace[], stations: StationRef[], fallback: Workspace) {
  const moves: Record<string, string> = {};
  let changed = false;
  const next = workspaces.flatMap((ws): Workspace[] => {
    if (ws.kind === "terminal" || ws.kind === "spaces") return [ws];
    changed = true;
    const own = stations.filter((station) => station.workspaceId === ws.id);
    if (!own.length) return [{ ...ws, kind: "spaces" }];
    if (!ws.nodes.length) return [{ ...ws, kind: "terminal" }];
    const twin = terminalSpace(ws, `${ws.id}-terminal`, ws.name);
    for (const station of own) moves[station.id] = twin.id;
    return [{ ...ws, kind: "spaces" }, twin];
  });
  if (!next.some((ws) => ws.kind === "terminal")) { next.push(terminalSpace({ rootPath: next[0]?.rootPath }, TERMINAL_DEFAULT_ID, "Terminal")); changed = true; }
  if (!next.some((ws) => ws.kind !== "terminal")) { next.unshift({ ...fallback, kind: "spaces" }); changed = true; }
  return { workspaces: next, moves, changed };
}
