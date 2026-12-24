import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import type { WidgetConfig, WorkspaceIconId } from "../types/workspace";
import { createPane, mapPane, markPendingAdminPrompt, movePane, type PaneDropPosition, type PaneKind, paneIds, removePane, resizeSplit, swapPanes, terminalId, type TerminalLayout } from "../lib/terminalLayout.ts";
import { activeTerminal, claimLegacyTerminals, migrateTerminalWorkspaces, type TerminalWorkspaceData, type Workstation } from "../lib/terminalWorkspaces.ts";
import { throttledJsonStorage } from "../lib/persistThrottle.ts";
import { sanitizeWorkspaceIconId } from "../lib/customWorkspaceIcons.ts";
export { activeTerminal, type Workstation } from "../lib/terminalWorkspaces.ts";
export { paneIds, type PaneKind, type TerminalLayout } from "../lib/terminalLayout.ts";

function station(workspaceId: string, name: string, config: Partial<WidgetConfig> = {}, icon?: WorkspaceIconId, kind: PaneKind = "terminal", paneId?: string): Workstation {
  const layout = createPane(config, kind, paneId);
  return { id: terminalId(), workspaceId, name, ...(icon ? { icon } : {}), layout, activePaneId: layout.node.id, root: config.cwd };
}
interface State {
  stations: Workstation[]; activeByWorkspace: Record<string, string>;
  claimLegacy: (workspaceId: string) => void;
  dropWorkspace: (workspaceId: string) => void;
  select: (id: string) => void;
  /** A new tab; `kind: "browser"` opens a web browser and `kind: "notes"` opens a notepad instead of a shell */
  add: (workspaceId: string, config?: Partial<WidgetConfig>, options?: { name?: string; icon?: WorkspaceIconId; kind?: PaneKind; paneId?: string; background?: boolean }) => void;
  /** A new tab made of several panes (a saved layout): side by side, one above the other, or two by two */
  addPreset: (workspaceId: string, name: string, panes: { config: Partial<WidgetConfig>; title?: string }[], arrangement: "row" | "column" | "grid") => void;
  /** Takes a tab off the tab bar without stopping it */
  park: (id: string) => void;
  unpark: (id: string) => void;
  rename: (id: string, name: string, icon?: WorkspaceIconId | null) => void;
  /** A name the user gives a tab. A one-pane tab and its pane are the same session, so the pane takes the name
   * too: the agent's own terminal title can no longer hide it (the Proyectos panel shows the pane's name). */
  renameTab: (id: string, name: string, icon?: WorkspaceIconId | null) => void;
  remove: (id: string) => void;
  reorder: (id: string, targetId: string) => void;
  swapPanes: (stationId: string, paneIdA: string, paneIdB: string) => void;
  movePane: (stationId: string, sourceId: string, targetId: string, position: PaneDropPosition) => void;
  focus: (stationId: string, paneId: string) => void;
  maximize: (stationId: string, paneId: string) => void;
  resize: (stationId: string, splitId: string, ratio: number) => void;
  /** Splits a pane; the new half is a shell, a web browser (`kind: "browser"`), a notepad (`kind: "notes"`) or an IDE
   * agent chat (`kind: "agent-chat"`). `config` goes on the new half (an agent's command or its IDE agent id). */
  split: (id: string, direction: "horizontal" | "vertical", kind?: PaneKind, url?: string, config?: Partial<WidgetConfig>) => void;
  closePane: (id: string) => void;
  updateConfig: (id: string, patch: Partial<WidgetConfig>) => void;
  resetTerminalFontSizes: () => void;
  updateTitle: (id: string, title: string) => void;
  /** User-given pane name; an empty name hands the title back to the shell */
  renamePane: (id: string, name: string) => void;
}
export const createTerminalViewStore = (storage?: StateStorage) => create<State>()(persist((set, get) => ({
  stations: [], activeByWorkspace: {},
  claimLegacy: (workspaceId) => set((s) => claimLegacyTerminals(s, workspaceId)),
  dropWorkspace: (workspaceId) => set((s) => { const activeByWorkspace = { ...s.activeByWorkspace }; delete activeByWorkspace[workspaceId]; return { stations: s.stations.filter((station) => station.workspaceId !== workspaceId), activeByWorkspace }; }),
  select: (id) => set((s) => {
    const found = s.stations.find((station) => station.id === id);
    if (!found) return {};
    return {
      activeByWorkspace: { ...s.activeByWorkspace, [found.workspaceId]: id },
      ...(found.parked ? { stations: s.stations.map((station) => station.id === id ? { ...station, parked: undefined } : station) } : {}),
    };
  }),
  add: (workspaceId, config, options) => set((s) => {
    if (!workspaceId) return {};
    const base = options?.name?.trim() || (options?.kind === "browser" ? "Navegador" : options?.kind === "notes" ? "Bloc de notas" : options?.kind === "agent-chat" ? "Chat IDE" : "Terminal");
    const names = new Set(s.stations.filter((station) => station.workspaceId === workspaceId).map((station) => station.name));
    let label = base;
    const numbered = base === "Terminal" || base === "Navegador" || base === "Bloc de notas";
    if (numbered || names.has(base)) {
      let number = numbered ? 1 : 2;
      while (names.has(`${base} ${number}`)) number++;
      label = `${base} ${number}`;
    }
    const defaultIcon: WorkspaceIconId | undefined = options?.kind === "browser" ? "globe" : options?.kind === "notes" ? "file-text" : undefined;
    // a pane is narrower than a board window: its browser starts with the side panel closed (Ctrl+S opens it)
    const next = station(workspaceId, label, options?.kind === "browser" ? { browserSidebar: false, ...config } : config, options?.icon ?? defaultIcon, options?.kind, options?.paneId);
    if (config?.admin) markPendingAdminPrompt(next.activePaneId);
    // a tab opened for someone else (an agent starting another) does not take the user's focus away
    if (options?.background && s.activeByWorkspace[workspaceId]) return { stations: [...s.stations, next] };
    return { stations: [...s.stations, next], activeByWorkspace: { ...s.activeByWorkspace, [workspaceId]: next.id } };
  }),
  addPreset: (workspaceId, name, configs, arrangement) => set((s) => {
    if (!workspaceId || !configs.length) return {};
    const panes = configs.slice(0, 16).map(({ config, title }) => {
      const pane = createPane(title ? { ...config, terminalCustomTitle: true } : config);
      return title ? { ...pane, node: { ...pane.node, title } } : pane;
    });
    const join = (items: TerminalLayout[], direction: "horizontal" | "vertical"): TerminalLayout =>
      items.length === 1 ? items[0] : { kind: "split", id: terminalId(), direction, ratio: 1 / items.length, first: items[0], second: join(items.slice(1), direction) };
    let layout: TerminalLayout;
    if (arrangement === "grid" && panes.length > 2) {
      const half = Math.ceil(panes.length / 2);
      layout = { kind: "split", id: terminalId(), direction: "vertical", ratio: .5, first: join(panes.slice(0, half), "horizontal"), second: join(panes.slice(half), "horizontal") };
    } else layout = join(panes, arrangement === "column" ? "vertical" : "horizontal");
    const next: Workstation = { id: terminalId(), workspaceId, name: name.trim() || "Terminal", layout, activePaneId: panes[0].node.id, root: configs[0].config.cwd };
    return { stations: [...s.stations, next], activeByWorkspace: { ...s.activeByWorkspace, [workspaceId]: next.id } };
  }),
  park: (id) => set((s) => {
    const target = s.stations.find((station) => station.id === id);
    if (!target || target.parked) return {};
    const stations = s.stations.map((station) => station.id === id ? { ...station, parked: true } : station);
    const activeByWorkspace = { ...s.activeByWorkspace };
    if (activeByWorkspace[target.workspaceId] === id) {
      const siblings = s.stations.filter((station) => station.workspaceId === target.workspaceId && !station.parked && station.id !== id);
      activeByWorkspace[target.workspaceId] = siblings[siblings.length - 1]?.id ?? id;
    }
    return { stations, activeByWorkspace };
  }),
  unpark: (id) => set((s) => s.stations.some((station) => station.id === id && station.parked)
    ? { stations: s.stations.map((station) => station.id === id ? { ...station, parked: undefined } : station) }
    : {}),
  rename: (id, name, icon) => set((s) => {
    const sanitizedIcon = icon ? sanitizeWorkspaceIconId(icon) : undefined;
    return {
      stations: s.stations.map((w) => {
        if (w.id !== id || !name.trim()) return w;
        const next: Workstation = { ...w, name: name.trim().slice(0, 100) };
        if (sanitizedIcon) next.icon = sanitizedIcon;
        else if (icon === null) delete next.icon;
        return next;
      }),
    };
  }),
  renameTab: (id, name, icon) => {
    const clean = name.trim();
    if (!clean) return;
    const state = useTerminalViewStore.getState();
    const station = state.stations.find((item) => item.id === id);
    state.rename(id, clean, icon);
    const ids = station ? paneIds(station.layout) : [];
    if (ids.length === 1) state.renamePane(ids[0], clean);
  },
  remove: (id) => set((s) => {
    const doomed = s.stations.find((station) => station.id === id);
    if (!doomed) return {};
    const siblings = s.stations.filter((station) => station.workspaceId === doomed.workspaceId);
    const index = siblings.indexOf(doomed), stations = s.stations.filter((station) => station.id !== id);
    const remaining = siblings.filter((station) => station.id !== id);
    const activeByWorkspace = { ...s.activeByWorkspace };
    if (activeByWorkspace[doomed.workspaceId] === id) activeByWorkspace[doomed.workspaceId] = remaining[Math.max(0, index - 1)]?.id ?? "";
    return { stations, activeByWorkspace };
  }),
  reorder: (id, targetId) => set((s) => {
    const from = s.stations.findIndex((w) => w.id === id);
    const to = s.stations.findIndex((w) => w.id === targetId);
    if (from < 0 || to < 0 || from === to || s.stations[from].workspaceId !== s.stations[to].workspaceId) return {};
    const stations = [...s.stations];
    const [source] = stations.splice(from, 1);
    stations.splice(to, 0, source);
    return { stations };
  }),
  swapPanes: (stationId, paneIdA, paneIdB) => set((s) => ({
    stations: s.stations.map((w) => w.id === stationId ? { ...w, layout: swapPanes(w.layout, paneIdA, paneIdB) } : w)
  })),
  movePane: (stationId, sourceId, targetId, position) => set((s) => ({
    stations: s.stations.map((w) => {
      if (w.id !== stationId) return w;
      const layout = movePane(w.layout, sourceId, targetId, position);
      return layout === w.layout ? w : { ...w, layout, activePaneId: sourceId };
    }),
  })),
  focus: (stationId, activePaneId) => set((s) => ({ stations: s.stations.map((w) => w.id === stationId && paneIds(w.layout).includes(activePaneId) && w.activePaneId !== activePaneId ? { ...w, activePaneId } : w) })),
  maximize: (stationId, paneId) => set((s) => ({ stations: s.stations.map((w) => w.id === stationId ? { ...w, activePaneId: paneId, maximizedPaneId: w.maximizedPaneId === paneId ? undefined : paneId } : w) })),
  resize: (stationId, splitId, ratio) => set((s) => ({ stations: s.stations.map((w) => w.id === stationId ? { ...w, layout: resizeSplit(w.layout, splitId, ratio) } : w) })),
  split: (id, direction, kind = "terminal", url, config) => set((s) => ({ stations: s.stations.map((w) => {
    if (activeTerminal(s, w.workspaceId)?.id !== w.id || !paneIds(w.layout).includes(id) || paneIds(w.layout).length >= 16) return w;
    let nextId = id;
    const layout = mapPane(w.layout, id, (first) => {
      // a shell next to a browser starts like the tab's own shell would
      const made = kind === "browser"
        ? createPane({ cwd: first.node.config.cwd ?? w.root, browserSidebar: false, ...(url ? { url } : {}) }, "browser")
        : kind === "notes"
          ? createPane({ cwd: first.node.config.cwd ?? w.root }, "notes")
          : kind === "agent-chat"
            ? createPane({ cwd: first.node.config.cwd ?? w.root }, "agent-chat")
            : createPane({ ...(first.node.type === "terminal" ? { shell: first.node.config.shell, ...(first.node.config.admin ? { admin: true } : {}) } : {}), cwd: first.node.config.cwd ?? w.root });
      const second = config ? { ...made, node: { ...made.node, config: { ...made.node.config, ...config } } } : made;
      if (second.node.config.admin) markPendingAdminPrompt(second.node.id);
      nextId = second.node.id;
      return { kind: "split", id: terminalId(), direction, ratio: .5, first, second };
    });
    return { ...w, layout, activePaneId: nextId, maximizedPaneId: undefined };
  }) })),
  closePane: (id) => set((s) => {
    const stations = s.stations.flatMap((w) => {
      if (!paneIds(w.layout).includes(id)) return [w];
      const layout = removePane(w.layout, id);
      return layout ? [{ ...w, layout, activePaneId: w.activePaneId === id ? paneIds(layout)[0] : w.activePaneId, maximizedPaneId: w.maximizedPaneId === id ? undefined : w.maximizedPaneId }] : [];
    });
    const activeByWorkspace = { ...s.activeByWorkspace };
    for (const workspaceId of Object.keys(activeByWorkspace)) {
      if (!stations.some((station) => station.workspaceId === workspaceId && station.id === activeByWorkspace[workspaceId])) activeByWorkspace[workspaceId] = stations.find((station) => station.workspaceId === workspaceId)?.id ?? "";
    }
    return { stations, activeByWorkspace };
  }),
  updateConfig: (id, patch) => set((s) => ({ stations: s.stations.map((w) => ({ ...w, layout: mapPane(w.layout, id, (p) => ({ ...p, node: { ...p.node, config: { ...p.node.config, ...patch } } })) })) })),
  resetTerminalFontSizes: () => set((s) => ({ stations: s.stations.map((station) => {
    let layout = station.layout;
    for (const id of paneIds(layout)) layout = mapPane(layout, id, (pane) =>
      pane.node.config.terminalFontSize === undefined ? pane : {
        ...pane, node: { ...pane.node, config: { ...pane.node.config, terminalFontSize: undefined } },
      });
    return { ...station, layout };
  }) })),
  updateTitle: (id, title) => set((s) => {
    const next = title.slice(0, 100);
    let changed = false;
    // a program may set its title many times per second: tabs it does not belong to keep their identity, and a title
    // that is already there changes nothing
    const stations = s.stations.map((w) => {
      const layout = mapPane(w.layout, id, (p) => p.node.config.terminalCustomTitle || p.node.title === next ? p : ({ ...p, node: { ...p.node, title: next } }));
      if (layout === w.layout) return w;
      changed = true;
      return { ...w, layout };
    });
    return changed ? { stations } : s;
  }),
  renamePane: (id, name) => set((s) => ({ stations: s.stations.map((w) => ({ ...w, layout: mapPane(w.layout, id, (p) => {
    const clean = name.trim().slice(0, 100);
    return { ...p, node: { ...p.node, title: clean || "Terminal", config: { ...p.node.config, terminalCustomTitle: clean ? true : undefined } } };
  }) })) })),
}), {
  name: "maquina_terminal_workstations_v1", version: 3,
  // dragging a divider or focusing panes changes the store many times per second: the tree is written once per burst
  storage: storage ? createJSONStorage<TerminalWorkspaceData>(() => storage) : throttledJsonStorage<TerminalWorkspaceData>(),
  migrate: migrateTerminalWorkspaces,
}));
export const useTerminalViewStore = createTerminalViewStore();
