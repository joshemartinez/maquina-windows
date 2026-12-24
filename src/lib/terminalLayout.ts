import type { WorkspaceNode } from "../types/workspace";

export type TerminalPane = { kind: "pane"; node: WorkspaceNode };
export type TerminalSplit = { kind: "split"; id: string; direction: "horizontal" | "vertical"; ratio: number; first: TerminalLayout; second: TerminalLayout };
export type TerminalLayout = TerminalPane | TerminalSplit;
export type PaneBounds = { pane: TerminalPane; x: number; y: number; width: number; height: number };
export type SplitBounds = { split: TerminalSplit; x: number; y: number; width: number; height: number };

export const terminalId = () => `terminal-view-${crypto.randomUUID()}`;
const pendingAdminPrompts = new Set<string>();
export function markPendingAdminPrompt(paneId: string) {
  pendingAdminPrompts.add(paneId);
}
export function consumePendingAdminPrompt(paneId: string): boolean {
  return pendingAdminPrompts.delete(paneId);
}
export const clampRatio = (value: number) => Number.isFinite(value) ? Math.min(.88, Math.max(.12, value)) : .5;
/** What a pane of the terminal view holds: a shell, an IDE agent chat, a web browser, or a notepad */
export type PaneKind = "terminal" | "browser" | "notes" | "agent-chat";
export function createPane(config: WorkspaceNode["config"] = {}, kind: PaneKind = "terminal", id: string = terminalId()): TerminalPane {
  const title = kind === "browser" ? "Navegador" : kind === "notes" ? "Bloc de notas" : kind === "agent-chat" ? "Chat IDE" : "Terminal";
  const accent = kind === "browser" ? "sky" : kind === "notes" ? "amber" : kind === "agent-chat" ? "violet" : "cyan";
  return { kind: "pane", node: { id, type: kind, title, x: 0, y: 0, width: 640, height: 400, zIndex: 0, accent, config } };
}
export function paneIds(tree: TerminalLayout): string[] {
  return tree.kind === "pane" ? [tree.node.id] : [...paneIds(tree.first), ...paneIds(tree.second)];
}
export function mapPane(tree: TerminalLayout, target: string, fn: (pane: TerminalPane) => TerminalLayout): TerminalLayout {
  if (tree.kind === "pane") return tree.node.id === target ? fn(tree) : tree;
  const first = mapPane(tree.first, target, fn), second = mapPane(tree.second, target, fn);
  return first === tree.first && second === tree.second ? tree : { ...tree, first, second };
}
export function removePane(tree: TerminalLayout, target: string): TerminalLayout | null {
  if (tree.kind === "pane") return tree.node.id === target ? null : tree;
  const first = removePane(tree.first, target), second = removePane(tree.second, target);
  return first && second ? { ...tree, first, second } : first ?? second;
}
export function resizeSplit(tree: TerminalLayout, id: string, ratio: number): TerminalLayout {
  if (tree.kind === "pane") return tree;
  if (tree.id === id) return { ...tree, ratio: clampRatio(ratio) };
  return { ...tree, first: resizeSplit(tree.first, id, ratio), second: resizeSplit(tree.second, id, ratio) };
}
export function layoutBounds(tree: TerminalLayout): { panes: PaneBounds[]; splits: SplitBounds[] } {
  const panes: PaneBounds[] = [], splits: SplitBounds[] = [];
  function visit(tree: TerminalLayout, x: number, y: number, width: number, height: number) {
    if (tree.kind === "pane") { panes.push({ pane: tree, x, y, width, height }); return; }
    splits.push({ split: tree, x, y, width, height });
    const ratio = clampRatio(tree.ratio);
    if (tree.direction === "horizontal") {
      visit(tree.first, x, y, width * ratio, height);
      visit(tree.second, x + width * ratio, y, width * (1 - ratio), height);
    } else {
      visit(tree.first, x, y, width, height * ratio);
      visit(tree.second, x, y + height * ratio, width, height * (1 - ratio));
    }
  }
  visit(tree, 0, 0, 1, 1);
  return { panes, splits };
}
export function normalizeLayout(value: unknown, depth = 0): TerminalLayout | null {
  if (!value || typeof value !== "object" || depth > 32) return null;
  const tree = value as Record<string, unknown>;
  if (tree.kind === "pane") {
    const node = tree.node as WorkspaceNode | undefined;
    if (!node || typeof node.id !== "string" || !node.config || typeof node.config !== "object") return null;
    const type: PaneKind =
      node.type === "browser"
        ? "browser"
        : node.type === "notes"
          ? "notes"
          : node.type === "agent-chat"
            ? "agent-chat"
            : "terminal";
    return { kind: "pane", node: { ...node, type } };
  }
  if (tree.kind !== "split") return null;
  const first = normalizeLayout(tree.first, depth + 1), second = normalizeLayout(tree.second, depth + 1);
  if (!first || !second) return first ?? second;
  return { kind: "split", id: typeof tree.id === "string" ? tree.id : terminalId(), direction: tree.direction === "vertical" ? "vertical" : "horizontal", ratio: clampRatio(typeof tree.ratio === "number" ? tree.ratio : .5), first, second };
}
export function directionalPane(tree: TerminalLayout, active: string, direction: "left" | "right" | "up" | "down"): string | null {
  const panes = layoutBounds(tree).panes, from = panes.find((p) => p.pane.node.id === active);
  if (!from) return null;
  const horizontal = direction === "left" || direction === "right", forward = direction === "right" || direction === "down";
  const axis = (p: PaneBounds) => horizontal ? p.x + p.width / 2 : p.y + p.height / 2;
  const cross = (p: PaneBounds) => horizontal ? p.y + p.height / 2 : p.x + p.width / 2;
  return panes.filter((p) => p !== from && (forward ? axis(p) > axis(from) : axis(p) < axis(from)))
    .sort((a, b) => (Math.abs(axis(a) - axis(from)) + Math.abs(cross(a) - cross(from)) * 2) - (Math.abs(axis(b) - axis(from)) + Math.abs(cross(b) - cross(from)) * 2))[0]?.pane.node.id ?? null;
}

export function swapPanes(tree: TerminalLayout, idA: string, idB: string): TerminalLayout {
  if (idA === idB) return tree;
  let paneA: TerminalPane | null = null;
  let paneB: TerminalPane | null = null;
  function find(t: TerminalLayout) {
    if (t.kind === "pane") {
      if (t.node.id === idA) paneA = t;
      if (t.node.id === idB) paneB = t;
      return;
    }
    find(t.first);
    find(t.second);
  }
  find(tree);
  if (!paneA || !paneB) return tree;

  function replace(t: TerminalLayout): TerminalLayout {
    if (t.kind === "pane") {
      if (t.node.id === idA) return paneB!;
      if (t.node.id === idB) return paneA!;
      return t;
    }
    return { ...t, first: replace(t.first), second: replace(t.second) };
  }
  return replace(tree);
}

export type PaneDropPosition = "center" | "top" | "bottom" | "left" | "right";

/** Classifies normalized (0..1) cursor coordinates inside a target pane into a drop zone. */
export function detectPaneDropZone(rx: number, ry: number): PaneDropPosition {
  const x = Math.min(1, Math.max(0, rx));
  const y = Math.min(1, Math.max(0, ry));
  if (x >= 0.3 && x <= 0.7 && y >= 0.3 && y <= 0.7) return "center";
  const distances: [PaneDropPosition, number][] = [
    ["top", y],
    ["bottom", 1 - y],
    ["left", x],
    ["right", 1 - x],
  ];
  distances.sort((a, b) => a[1] - b[1]);
  return distances[0][0];
}

/** Moves `sourceId` to swap with (`center`) or split alongside (`top`/`bottom`/`left`/`right`) `targetId`. */
export function movePane(
  tree: TerminalLayout,
  sourceId: string,
  targetId: string,
  position: PaneDropPosition,
): TerminalLayout {
  if (sourceId === targetId) return tree;
  if (position === "center") return swapPanes(tree, sourceId, targetId);

  let sourcePane: TerminalPane | null = null;
  let hasTarget = false;
  function scan(t: TerminalLayout) {
    if (t.kind === "pane") {
      if (t.node.id === sourceId) sourcePane = t;
      if (t.node.id === targetId) hasTarget = true;
      return;
    }
    scan(t.first);
    scan(t.second);
  }
  scan(tree);
  if (!sourcePane || !hasTarget) return tree;

  const trimmed = removePane(tree, sourceId);
  if (!trimmed) return tree;

  const direction = position === "left" || position === "right" ? "horizontal" : "vertical";
  const sourceFirst = position === "left" || position === "top";
  return mapPane(trimmed, targetId, (targetPane) => ({
    kind: "split",
    id: terminalId(),
    direction,
    ratio: 0.5,
    first: sourceFirst ? sourcePane! : targetPane,
    second: sourceFirst ? targetPane : sourcePane!,
  }));
}
