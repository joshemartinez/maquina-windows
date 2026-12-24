import { create } from "zustand";
import type { Watcher } from "../lib/terminalExtras/output";
import type { Recipe } from "../lib/terminalExtras/project";

/** What a terminal pane shows over its output: a command's toolbar, the history search, a suggestion… */
export type ExtrasOverlay =
  | { kind: "history"; query: string }
  | { kind: "complete"; word: string; items: string[]; index: number; loading?: boolean }
  | { kind: "nl"; request: string; status: "loading" | "ready" | "error"; command?: string; note?: string; source?: string; error?: string }
  | { kind: "guard"; command: string; reason: string }
  | { kind: "explain"; blockId: number; status: "loading" | "ready" | "error"; explanation?: string; command?: string; source?: string; error?: string }
  | { kind: "output"; blockId: number };

export interface PaneExtras {
  /** bumps whenever the pane's command blocks change */
  version: number;
  selected: number | null;
  overlay: ExtrasOverlay | null;
  recording: { startedAt: number } | null;
}

const EMPTY: PaneExtras = { version: 0, selected: null, overlay: null, recording: null };

interface ExtrasState {
  panes: Record<string, PaneExtras>;
  /** tabs (stations) whose panes all get what is typed in any of them */
  broadcast: Record<string, boolean>;
  pane: (paneId: string) => PaneExtras;
  bump: (paneId: string) => void;
  setOverlay: (paneId: string, overlay: ExtrasOverlay | null) => void;
  patchOverlay: (paneId: string, patch: Partial<ExtrasOverlay>) => void;
  select: (paneId: string, blockId: number | null) => void;
  setRecording: (paneId: string, recording: PaneExtras["recording"]) => void;
  toggleBroadcast: (stationId: string) => void;
  drop: (paneId: string) => void;
}

export const useTerminalExtrasStore = create<ExtrasState>((set, get) => {
  const patch = (paneId: string, fn: (p: PaneExtras) => PaneExtras) => set((s) => ({ panes: { ...s.panes, [paneId]: fn(s.panes[paneId] ?? EMPTY) } }));
  return {
    panes: {},
    broadcast: {},
    pane: (paneId) => get().panes[paneId] ?? EMPTY,
    bump: (paneId) => patch(paneId, (p) => ({ ...p, version: p.version + 1 })),
    setOverlay: (paneId, overlay) => patch(paneId, (p) => ({ ...p, overlay })),
    patchOverlay: (paneId, partial) => patch(paneId, (p) => (p.overlay ? { ...p, overlay: { ...p.overlay, ...partial } as ExtrasOverlay } : p)),
    select: (paneId, blockId) => patch(paneId, (p) => ({ ...p, selected: blockId })),
    setRecording: (paneId, recording) => patch(paneId, (p) => ({ ...p, recording })),
    toggleBroadcast: (stationId) => set((s) => ({ broadcast: { ...s.broadcast, [stationId]: !s.broadcast[stationId] } })),
    drop: (paneId) => set((s) => { const panes = { ...s.panes }; delete panes[paneId]; return { panes }; }),
  };
});

// ---------- what is kept across restarts ----------

export interface QueuedTask { id: string; text: string; addedAt: number }

export interface SavedLayoutPane { cwd?: string; shell?: string; initCommand?: string; name?: string }
export interface SavedLayout {
  id: string;
  name: string;
  workspaceId: string;
  /** "row" puts the panes side by side, "column" one above the other, "grid" two by two */
  arrangement: "row" | "column" | "grid";
  panes: SavedLayoutPane[];
  createdAt: number;
}

interface PrefsState {
  watchers: Watcher[];
  /** spaces marked as sensitive (production): a red frame and a badge */
  sensitive: Record<string, boolean>;
  recipes: Recipe[];
  layouts: SavedLayout[];
  /** tasks waiting for an agent, by its pane */
  queues: Record<string, QueuedTask[]>;
  paused: Record<string, boolean>;
  addWatcher: (watcher: Watcher) => void;
  removeWatcher: (id: string) => void;
  setSensitive: (workspaceId: string, on: boolean) => void;
  saveRecipe: (recipe: Recipe) => void;
  removeRecipe: (id: string) => void;
  saveLayout: (layout: SavedLayout) => void;
  removeLayout: (id: string) => void;
  enqueue: (paneId: string, text: string) => void;
  dequeue: (paneId: string) => QueuedTask | undefined;
  removeQueued: (paneId: string, id: string) => void;
  moveQueued: (paneId: string, id: string, delta: -1 | 1) => void;
  setPaused: (paneId: string, paused: boolean) => void;
}

const PREFS_KEY = "maquina.terminal.extras.v1";
type Saved = Pick<PrefsState, "watchers" | "sensitive" | "recipes" | "layouts" | "queues" | "paused">;
function loadPrefs(): Saved {
  const empty: Saved = { watchers: [], sensitive: {}, recipes: [], layouts: [], queues: {}, paused: {} };
  try { return { ...empty, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") }; } catch { return empty; }
}

export const useTerminalPrefsStore = create<PrefsState>((set, get) => {
  const save = () => {
    const { watchers, sensitive, recipes, layouts, queues, paused } = get();
    try { localStorage.setItem(PREFS_KEY, JSON.stringify({ watchers, sensitive, recipes, layouts, queues, paused })); } catch { /* storage full */ }
  };
  const update = (fn: (s: PrefsState) => Partial<PrefsState>) => { set(fn); save(); };
  return {
    ...loadPrefs(),
    addWatcher: (watcher) => update((s) => ({ watchers: [...s.watchers, watcher] })),
    removeWatcher: (id) => update((s) => ({ watchers: s.watchers.filter((w) => w.id !== id) })),
    setSensitive: (workspaceId, on) => update((s) => ({ sensitive: { ...s.sensitive, [workspaceId]: on } })),
    saveRecipe: (recipe) => update((s) => ({ recipes: [...s.recipes.filter((r) => r.id !== recipe.id), recipe] })),
    removeRecipe: (id) => update((s) => ({ recipes: s.recipes.filter((r) => r.id !== id) })),
    saveLayout: (layout) => update((s) => ({ layouts: [...s.layouts.filter((l) => l.id !== layout.id), layout] })),
    removeLayout: (id) => update((s) => ({ layouts: s.layouts.filter((l) => l.id !== id) })),
    enqueue: (paneId, text) => update((s) => ({ queues: { ...s.queues, [paneId]: [...(s.queues[paneId] ?? []), { id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text, addedAt: Date.now() }] } })),
    dequeue: (paneId) => {
      const [first, ...rest] = get().queues[paneId] ?? [];
      if (first) update((s) => ({ queues: { ...s.queues, [paneId]: rest } }));
      return first;
    },
    removeQueued: (paneId, id) => update((s) => ({ queues: { ...s.queues, [paneId]: (s.queues[paneId] ?? []).filter((q) => q.id !== id) } })),
    moveQueued: (paneId, id, delta) => update((s) => {
      const list = [...(s.queues[paneId] ?? [])];
      const i = list.findIndex((q) => q.id === id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= list.length) return {};
      [list[i], list[j]] = [list[j], list[i]];
      return { queues: { ...s.queues, [paneId]: list } };
    }),
    setPaused: (paneId, paused) => update((s) => ({ paused: { ...s.paused, [paneId]: paused } })),
  };
});
