import { useRef } from "react";
import type { Workspace, WorkspaceNode } from "../types/workspace";
import { useWorkspaceStore } from "./useWorkspaceStore";

/**
 * Dragging a window on the board changes its place many times a second. Parts of the app that list spaces or
 * widgets (the top bar's tabs, the terminal's navigator, the command palette...) do not show places, yet reading the
 * whole store made them draw again on every one of those moves. These hooks give the same lists, unchanged while
 * only places (x, y, stacking order) change.
 */
const PLACE_KEYS = new Set(["x", "y", "zIndex"]);

function sameNodeApartFromPlace(a: WorkspaceNode, b: WorkspaceNode) {
  if (a === b) return true;
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => PLACE_KEYS.has(key) || left[key] === right[key]);
}

export function sameNodesApartFromPlaces(a: readonly WorkspaceNode[] | undefined, b: readonly WorkspaceNode[] | undefined) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((node, index) => sameNodeApartFromPlace(node, b[index]));
}

function sameWorkspaceApartFromPlaces(a: Workspace, b: Workspace) {
  if (a === b) return true;
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => key === "nodes" ? sameNodesApartFromPlaces(a.nodes, b.nodes) : left[key] === right[key]);
}

export function sameWorkspacesApartFromPlaces(a: readonly Workspace[], b: readonly Workspace[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((workspace, index) => sameWorkspaceApartFromPlaces(workspace, b[index]));
}

/** All workspaces; only a move of some window does not count as a change (its x and y here may be a moment old) */
export function useWorkspacesApartFromPlaces(): Workspace[] {
  const last = useRef<Workspace[] | null>(null);
  return useWorkspaceStore((state) => {
    if (last.current && sameWorkspacesApartFromPlaces(last.current, state.workspaces)) return last.current;
    last.current = state.workspaces;
    return state.workspaces;
  });
}

/** The active workspace's widgets; only a move of some window does not count as a change */
export function useActiveNodesApartFromPlaces(): WorkspaceNode[] | undefined {
  const last = useRef<WorkspaceNode[] | undefined>(undefined);
  return useWorkspaceStore((state) => {
    const nodes = state.workspaces.find((w) => w.id === state.activeWorkspaceId)?.nodes;
    if (sameNodesApartFromPlaces(last.current, nodes)) return last.current;
    last.current = nodes;
    return nodes;
  });
}
