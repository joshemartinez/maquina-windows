import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { create } from "zustand";
import { Archive, ArchiveRestore, ArrowRightLeft, BellRing, ChevronDown, ChevronRight, ChevronUp, Clock3, FileDiff, FolderOpen, Palette, PanelLeft, Pencil, Pin, PinOff, Plus, Search, ShieldCheck, Terminal, Trash2, X } from "lucide-react";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useWorkspacesApartFromPlaces } from "../../store/workspacePlaces";
import { useTerminalViewStore } from "../../store/useTerminalViewStore";
import { useTerminalAgentStore, AGENT_STATUS_RANK, rollupAgentStatus, type TerminalAgentStatus } from "../../store/useTerminalAgentStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useTerminalCommandsStore } from "../../store/useTerminalCommandsStore";
import { workspaceKind } from "../../lib/workspaceKinds";
import { layoutBounds } from "../../lib/terminalLayout";
import { agentSessionName, terminalAgentDuration } from "../../lib/terminalAgent";
import { t } from "../../lib/i18n";
import { workspaceIconColor, workspaceIconForeground } from "../../lib/workspaceIconColor";
import { isCustomWorkspaceIcon } from "../../lib/customWorkspaceIcons";
import { WorkspaceIconColorPopover } from "./WorkspaceIconColorPopover";
import { Button, Modal, TextInput } from "../ui/kit";
import { DirectoryPickerModal } from "../layout/DirectoryPickerModal";
import { SpinRing } from "../ui/SpinRing";
import { EditNameIconPopover, TabContextMenu, TabMenuItem, renderWorkspaceIcon } from "../layout/workspaceIcons";
import { CLI_CATALOG } from "../../lib/cliTools";
import { AGENT_MOODS, CliAgentIcon, hasCliAgentMark, isClaudeCode } from "../ui/CliToolIcon";
import { revealNextAgentNeedingAttention, revealTerminalPane } from "../../lib/terminalFocus";
import { openTurnReview } from "./TerminalTurns";
import { openPanePilot } from "./pilot/TerminalPilotLayer";
import { requestHandoff } from "../../lib/agentPilot/engine";
import { instantMotion } from "../../lib/instantMotion";
import { Halo } from "../ui/Halo";
import "./terminalNavigator.css";

/** Before the panel could be hidden, "collapsed" meant the 48px icon rail; it now only seeds the width. */
const LEGACY_COLLAPSED_KEY = "maquina_terminal_navigation_collapsed_v1";
const HIDDEN_KEY = "maquina_terminal_navigation_hidden_v1";
/** projects whose agents are folded away under their row */
const FOLDED_KEY = "maquina_terminal_nav_folded_agents_v1";
const WIDTH_KEY = "maquina_terminal_navigation_width_v1";
/** whether the archive at the foot of the Proyectos panel is open */
const ARCHIVE_OPEN_KEY = "maquina_terminal_nav_archive_open_v1";
/** How long the panel takes to slide in or out (matches the width transition in terminalNavigator.css). */
const NAV_SLIDE_MS = 240;
/** Narrowest the panel goes: the icon-only rail. */
export const NAV_RAIL_WIDTH = 48;
/** Narrowest width that still shows names; dragging below halfway to the rail snaps to it. */
const NAV_MIN_WIDTH = 180;
const NAV_MAX_WIDTH = 480;
const AGENT_ICONS: Record<string, string> = {
  ...Object.fromEntries(CLI_CATALOG.filter(tool => tool.icon).map(tool => [tool.command, tool.icon])),
};
const STATUS_SECTION_LABELS: Record<TerminalAgentStatus, string> = {
  blocked: "Te necesita",
  done: "Listo",
  working: "Trabajando",
  idle: "En terminal",
};
const readStored = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const writeStored = (key: string, value: string | null) => {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* Keep the choice for this session if storage is unavailable. */ }
};
/** The width the user dragged the panel to, or null for the default width. */
const loadWidth = (): number | null => {
  const stored = Number(readStored(WIDTH_KEY));
  if (stored === NAV_RAIL_WIDTH || (stored >= NAV_MIN_WIDTH && stored <= NAV_MAX_WIDTH)) return stored;
  return readStored(LEGACY_COLLAPSED_KEY) === "true" ? NAV_RAIL_WIDTH : null;
};

/** Shared by the panel and the button that brings it back from the tab bar while it is hidden. */
export const useTerminalNavigation = create<{
  hidden: boolean;
  width: number | null;
  setHidden: (hidden: boolean) => void;
  setWidth: (width: number | null, persist?: boolean) => void;
}>((set) => ({
  hidden: readStored(HIDDEN_KEY) === "true",
  width: loadWidth(),
  setHidden: (hidden) => { writeStored(HIDDEN_KEY, String(hidden)); set({ hidden }); },
  setWidth: (width, persist = true) => {
    if (persist) { writeStored(WIDTH_KEY, width === null ? null : String(width)); writeStored(LEGACY_COLLAPSED_KEY, null); }
    set({ width });
  },
}));

/** Snaps a dragged width: below halfway between the rail and the narrowest named layout it becomes the rail. */
const snapWidth = (raw: number, limit: number) => raw < (NAV_RAIL_WIDTH + NAV_MIN_WIDTH) / 2
  ? NAV_RAIL_WIDTH
  : Math.round(Math.min(Math.max(raw, NAV_MIN_WIDTH), Math.max(NAV_MIN_WIDTH, Math.min(NAV_MAX_WIDTH, limit))));

/** Brings the hidden panel back; sits at the start of the terminal tab bar only while the panel is hidden. */
export function TerminalNavigationReveal() {
  const hidden = useTerminalNavigation(s => s.hidden);
  if (!hidden) return null;
  return <button type="button" className="terminal-nav-icon terminal-nav-reveal" title={t("Mostrar navegación")} aria-label={t("Mostrar navegación")}
    aria-controls="terminal-navigation" aria-expanded={false} onClick={() => useTerminalNavigation.getState().setHidden(false)}><PanelLeft size={17} /></button>;
}

/** A filing cabinet: opening the archive pulls its top drawer out, with a sheet showing. */
function ArchiveCabinetIcon({ open }: { open: boolean }) {
  return <svg className={`terminal-nav-cabinet${open ? " is-open" : ""}`} viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="4" y="3" width="16" height="18" rx="2" />
    <path d="M4 12h16" />
    <path d="M10 16.5h4" />
    <g className="terminal-nav-cabinet-drawer">
      <path className="terminal-nav-cabinet-sheet" d="M8 4.5V2h8v2.5" />
      <rect x="4" y="3" width="16" height="9" rx="2" fill="var(--card)" />
      <path d="M10 7.5h4" />
    </g>
  </svg>;
}

function AgentStatusBadge({ status, compact = false }: { status: TerminalAgentStatus; compact?: boolean }) {
  if (status === "working") {
    return (
      <SpinRing size={12} className="terminal-nav-agent-spinner" label={t("Trabajando")} />
    );
  }
  if (status === "blocked") {
    return compact ? (
      <span className="terminal-nav-agent-blocked is-compact" title={t("Te necesita")} aria-label={t("Te necesita")}>!</span>
    ) : (
      <span className="terminal-nav-agent-blocked" title={t("Te necesita")} aria-label={t("Te necesita")}>{t("Te necesita")}</span>
    );
  }
  if (status === "done") {
    return <span className="terminal-nav-agent-state is-done" title={t("Terminó")} aria-label={t("Terminó")} />;
  }
  return <span className="terminal-nav-agent-state is-idle" aria-label={t("En terminal")} />;
}

export function TerminalNavigator() {
  const workspaces = useWorkspacesApartFromPlaces();
  const activeId = useWorkspaceStore(s => s.activeWorkspaceId);
  const detachedIds = useWorkspaceStore(s => s.detachedWorkspaceIds);
  const stations = useTerminalViewStore(s => s.stations);
  const activeStations = useTerminalViewStore(s => s.activeByWorkspace);
  const sessions = useTerminalAgentStore(s => s.sessions);
  const runningCommands = useTerminalCommandsStore(s => s.running);
  const defaultShell = useSettingsStore(s => s.terminalDefaultShell);
  const wallpaperUrl = useSettingsStore(s => s.wallpaperUrl);
  const terminalOpacity = useSettingsStore(s => s.terminalOpacity);
  const hidden = useTerminalNavigation(s => s.hidden);
  const width = useTerminalNavigation(s => s.width);
  // the narrowest width is the icon-only rail
  const collapsed = width === NAV_RAIL_WIDTH;
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [recentFirst, setRecentFirst] = useState(true);
  const [now, setNow] = useState(Date.now);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [picking, setPicking] = useState(false);
  const [context, setContext] = useState<{ id: string; x: number; y: number; rect: DOMRect } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; rect: DOMRect } | null>(null);
  const [coloring, setColoring] = useState<{ id: string; rect: DOMRect } | null>(null);
  const [draggedSpaceId, setDraggedSpaceId] = useState<string | null>(null);
  const [folded, setFolded] = useState<string[]>(() => { try { const ids = JSON.parse(readStored(FOLDED_KEY) ?? "[]"); return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []; } catch { return []; } });
  const toggleFolded = (spaceId: string) => setFolded((ids) => {
    const next = ids.includes(spaceId) ? ids.filter((id) => id !== spaceId) : [...ids, spaceId];
    writeStored(FOLDED_KEY, next.length ? JSON.stringify(next) : null);
    return next;
  });
  const isDraggingSpaceRef = useRef(false);
  const spacesListRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const detachedId = new URLSearchParams(window.location.search).get("workspace");
  const spaces = workspaces.filter(space => workspaceKind(space) === "terminal" && (detachedId ? space.id === detachedId : !detachedIds.includes(space.id)));
  const needle = query.trim().toLocaleLowerCase();
  const matches = (text: string) => !needle || text.toLocaleLowerCase().includes(needle);
  const agents = stations.filter(station => spaces.some(space => space.id === station.workspaceId)).flatMap(station =>
    layoutBounds(station.layout).panes.flatMap(({ pane }) => {
      const session = sessions[pane.node.id];
      const space = spaces.find(space => space.id === station.workspaceId)!;
      return session && matches(`${session.name} ${pane.node.title} ${space.name}`) ? [{ ...session, pane: pane.node, station, space }] : [];
    })
  ).sort((a, b) => (Number(!!b.pane.config.agentPinned) - Number(!!a.pane.config.agentPinned)) || (recentFirst
    ? (AGENT_STATUS_RANK[b.status] - AGENT_STATUS_RANK[a.status]) || (b.since - a.since)
    : a.space.name.localeCompare(b.space.name) || a.name.localeCompare(b.name)));
  // each project lists its own agents right under it; a search also keeps the project of a matching agent
  const visibleSpaces = spaces.filter(space => matches(`${space.name} ${space.rootPath}`) || agents.some(agent => agent.space.id === space.id));
  // archived projects leave the list for the archive at the foot of the panel (a search looks in there too)
  const listedSpaces = visibleSpaces.filter(space => !space.archived);
  const archivedSpaces = visibleSpaces.filter(space => space.archived);
  const [archiveOpen, setArchiveOpen] = useState(() => readStored(ARCHIVE_OPEN_KEY) === "true");
  const toggleArchive = () => setArchiveOpen(open => { writeStored(ARCHIVE_OPEN_KEY, open ? null : "true"); return !open; });
  const archiveShown = archiveOpen || (!!needle && archivedSpaces.length > 0);
  const waiting = agents.filter((agent) => agent.status === "blocked" || agent.status === "done").length;
  const [agentMenu, setAgentMenu] = useState<{ paneId: string; stationId: string; x: number; y: number; rect: DOMRect } | null>(null);
  const [renamingAgent, setRenamingAgent] = useState<{ paneId: string; stationId: string; name: string; rect: DOMRect } | null>(null);
  /** A session shows its own name (a name you gave it, the title the agent put on its terminal, or the tab's name
   * for a one-pane tab); only an unnamed session shows the agent's name. */
  const agentRowName = (agent: (typeof agents)[number]) => {
    if (agent.pane.config.terminalCustomTitle && agent.pane.title !== "Terminal") return agent.pane.title;
    const fromTitle = agent.pane.type === "agent-chat" ? undefined : agentSessionName(agent.pane.title, agent.name);
    if (fromTitle) return fromTitle;
    const onlyPane = layoutBounds(agent.station.layout).panes.length === 1;
    const tab = agent.station.name.trim();
    const defaultTab = !tab || /^(?:Terminal|Claude|Codex)(?:\s+\d+)?$/i.test(tab) || !agentSessionName(tab.replace(/\s+\d+$/, ""), agent.name);
    return onlyPane && !defaultTab ? tab : agent.name;
  };
  const renderAgent = (agent: (typeof agents)[number]) => {
    const selected = activeId === agent.space.id && activeStations[agent.space.id] === agent.station.id && agent.station.activePaneId === agent.pane.id;
    const title = agentRowName(agent);
    const pinned = !!agent.pane.config.agentPinned;
    return (
      <button type="button" key={agent.pane.id} className={`terminal-nav-row terminal-nav-agent-row is-nested is-${agent.status}`} aria-current={selected ? "true" : undefined} title={`${title} · ${agent.name}${agent.station.parked ? ` · ${t("Aparcada")}` : ""}`} onClick={() => revealTerminalPane(agent.pane.id)}
      onContextMenu={(event) => { event.preventDefault(); setAgentMenu({ paneId: agent.pane.id, stationId: agent.station.id, x: event.clientX, y: event.clientY, rect: event.currentTarget.getBoundingClientRect() }); }}>
      <span className="terminal-nav-agent-icon-wrap">
        {hasCliAgentMark(agent.id) || AGENT_ICONS[agent.id] ? (
          <CliAgentIcon
            id={agent.id}
            icon={AGENT_ICONS[agent.id]}
            mood={AGENT_MOODS[agent.status]}
            className={isClaudeCode(agent.id) ? "terminal-nav-agent-icon" : "h-[22px] w-[22px] terminal-nav-agent-icon"}
          />
        ) : (
          <Terminal size={22} className="terminal-nav-agent-icon" />
        )}
        {collapsed && agent.status !== "idle" && <span className={`terminal-nav-collapsed-dot is-${agent.status}`} />}
      </span>
      {!collapsed && <>
        <span className="terminal-nav-row-name">{title}</span>
        {pinned && <Pin size={11} className="terminal-nav-pin" aria-label={t("Fijado")} />}
        {agent.station.parked && <Archive size={11} className="terminal-nav-pin" aria-label={t("Aparcada")} />}
        <span className="terminal-nav-age">{terminalAgentDuration(agent.since, now)}</span>
        <AgentStatusBadge status={agent.status} compact={recentFirst} />
      </>}
    </button>
    );
  };

  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(timer); }, []);
  useEffect(() => { if (searchOpen && !collapsed) searchRef.current?.focus(); }, [searchOpen, collapsed]);
  // hiding slides the whole panel out; coming back it slides in to the width it had. While it slides its
  // contents keep that final width (.is-sliding), so they glide behind the edge instead of reflowing.
  const [sliding, setSliding] = useState(false);
  const slideTimer = useRef<number | undefined>(undefined);
  const wasHidden = useRef(hidden);
  useLayoutEffect(() => {
    if (wasHidden.current === hidden) return;
    wasHidden.current = hidden;
    window.clearTimeout(slideTimer.current);
    if (hidden) { setSliding(false); setSearchOpen(false); setQuery(""); return; }
    if (instantMotion()) return;
    setSliding(true);
    slideTimer.current = window.setTimeout(() => setSliding(false), NAV_SLIDE_MS);
  }, [hidden]);
  useEffect(() => () => window.clearTimeout(slideTimer.current), []);
  const hide = () => useTerminalNavigation.getState().setHidden(true);

  // the right edge drags the panel wider or narrower, down to the icon-only rail
  const endResize = useRef<(() => void) | null>(null);
  useEffect(() => () => endResize.current?.(), []);
  const resizeLimit = (aside: HTMLElement) => (aside.parentElement?.getBoundingClientRect().width ?? window.innerWidth) * 0.5;
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || endResize.current) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const aside = handle.parentElement!;
    const left = aside.getBoundingClientRect().left;
    const limit = resizeLimit(aside);
    handle.setPointerCapture(event.pointerId);
    const previousCursor = document.body.style.cursor;
    document.body.style.cursor = "col-resize";
    aside.setAttribute("data-resizing", "");
    let last = useTerminalNavigation.getState().width;
    const move = (e: PointerEvent) => {
      const next = snapWidth(e.clientX - left, limit);
      if (next !== last) { last = next; useTerminalNavigation.getState().setWidth(next, false); }
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("lostpointercapture", end);
      document.body.style.cursor = previousCursor;
      aside.removeAttribute("data-resizing");
      endResize.current = null;
      useTerminalNavigation.getState().setWidth(useTerminalNavigation.getState().width);
    };
    endResize.current = end;
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", end);
  };
  const nudgeWidth = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const aside = event.currentTarget.parentElement!;
    const current = aside.getBoundingClientRect().width;
    // from the rail one step right goes straight to the narrowest width with names
    const next = event.key === "ArrowRight"
      ? Math.max(NAV_MIN_WIDTH, current + 24)
      : current - 24 < NAV_MIN_WIDTH ? NAV_RAIL_WIDTH : current - 24;
    useTerminalNavigation.getState().setWidth(snapWidth(next, resizeLimit(aside)));
  };
  const openCreate = () => {
    setName(""); setPath(spaces.find(space => space.id === activeId)?.rootPath || ""); setCreating(true);
  };
  const selectSpace = (id: string) => useWorkspaceStore.getState().setActiveWorkspace(id);

  /** Moves a space to another one's place by id, so a drag never works on a stale order. */
  const moveSpace = (sourceId: string, targetId: string) => {
    const state = useWorkspaceStore.getState();
    if (sourceId === targetId) return;
    const from = state.workspaces.findIndex(space => space.id === sourceId);
    const to = state.workspaces.findIndex(space => space.id === targetId);
    if (from >= 0 && to >= 0) state.reorderWorkspaces(from, to);
  };
  const reorderVisibleSpaces = (fromIdx: number, toIdx: number) => {
    const source = listedSpaces[fromIdx];
    const target = listedSpaces[toIdx];
    if (source && target && fromIdx !== toIdx) moveSpace(source.id, target.id);
  };

  // Dragging a space: the row lifts and follows the pointer, a dashed slot marks where it will land
  // and the other rows slide out of the way instead of jumping.
  const dragRef = useRef<{ id: string; grabY: number; pointerY: number } | null>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const rowTops = useRef(new Map<string, number>());
  const spaceRow = (id: string) => spacesListRef.current?.querySelector<HTMLElement>(`[data-space-id="${CSS.escape(id)}"]`) ?? null;
  const placeDraggedRow = () => {
    const drag = dragRef.current;
    const list = spacesListRef.current;
    const row = drag && spaceRow(drag.id);
    if (!drag || !list || !row) return;
    const listTop = list.getBoundingClientRect().top - list.scrollTop;
    // bounded by the rows' own space (offsetTop ignores transforms): a moved row never makes the list
    // taller or wider, so no scrollbars appear and the auto-scroll cannot run away
    let first = Infinity, last = 0;
    for (const item of list.querySelectorAll<HTMLElement>("[data-space-id]")) { first = Math.min(first, item.offsetTop); last = Math.max(last, item.offsetTop + item.offsetHeight); }
    const y = Math.max(first, Math.min(last - row.offsetHeight, drag.pointerY - listTop - drag.grabY));
    row.style.transform = `translateY(${y - row.offsetTop}px)`;
    const slot = slotRef.current;
    if (slot) { slot.style.top = `${row.offsetTop}px`; slot.style.height = `${row.offsetHeight}px`; }
  };
  const spaceOrder = listedSpaces.map(space => space.id).join("|");
  useLayoutEffect(() => {
    const list = spacesListRef.current;
    if (!list) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>("[data-space-id]"));
    const previous = rowTops.current;
    const sameSet = rows.length === previous.size && rows.every(row => previous.has(row.dataset.spaceId!));
    const animate = sameSet && !instantMotion();
    const next = new Map<string, number>();
    for (const row of rows) {
      const id = row.dataset.spaceId!;
      const top = row.offsetTop;
      next.set(id, top);
      const before = previous.get(id);
      if (animate && before !== undefined && before !== top && id !== dragRef.current?.id) {
        row.animate?.([{ transform: `translateY(${before - top}px)` }, { transform: "none" }], { duration: 200, easing: "cubic-bezier(.2,.8,.2,1)" });
      }
    }
    rowTops.current = next;
    placeDraggedRow();
  }, [spaceOrder, collapsed, draggedSpaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSpaceMouseDown = (
    e: React.MouseEvent<HTMLElement>,
    spaceId: string,
  ) => {
    if (e.button !== 0 || renaming || coloring) return;
    const target = e.target as HTMLElement;
    if (target.closest(".terminal-nav-icon")) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const grabY = startY - e.currentTarget.getBoundingClientRect().top;
    let moved = false;
    let scrollFrame = 0;

    const step = (pointerY: number) => {
      const list = spacesListRef.current;
      const drag = dragRef.current;
      if (!list || !drag) return;
      drag.pointerY = pointerY;
      const rows = Array.from(list.querySelectorAll<HTMLElement>("[data-space-id]"));
      const currentIdx = rows.findIndex(row => row.dataset.spaceId === spaceId);
      if (currentIdx < 0) return;
      // where it lands = how many other rows have their middle above the pointer (natural positions:
      // offsetTop ignores the slide animations, so the order never flickers)
      const listTop = list.getBoundingClientRect().top - list.scrollTop;
      const landing = rows.filter((row, i) => i !== currentIdx && listTop + row.offsetTop + row.offsetHeight / 2 < pointerY).length;
      if (landing !== currentIdx) moveSpace(spaceId, rows[landing].dataset.spaceId!);
      placeDraggedRow();
    };

    // near the top or bottom edge the list scrolls by itself while the row is held
    const autoScroll = () => {
      const list = spacesListRef.current;
      const drag = dragRef.current;
      if (!list || !drag) return;
      const rect = list.getBoundingClientRect();
      const edge = 28;
      const speed = drag.pointerY < rect.top + edge ? -(rect.top + edge - drag.pointerY) / 3 : drag.pointerY > rect.bottom - edge ? (drag.pointerY - rect.bottom + edge) / 3 : 0;
      const before = list.scrollTop;
      if (speed) list.scrollTop += speed;
      if (list.scrollTop !== before) step(drag.pointerY);
      scrollFrame = window.requestAnimationFrame(autoScroll);
    };

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!moved && (Math.abs(moveEvent.clientY - startY) > 4 || Math.abs(moveEvent.clientX - startX) > 4)) {
        moved = true;
        isDraggingSpaceRef.current = true;
        dragRef.current = { id: spaceId, grabY, pointerY: moveEvent.clientY };
        setDraggedSpaceId(spaceId);
        scrollFrame = window.requestAnimationFrame(autoScroll);
      }
      if (!moved) return;
      step(moveEvent.clientY);
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      window.cancelAnimationFrame(scrollFrame);
      if (!moved) { isDraggingSpaceRef.current = false; return; }
      // the row settles into its slot, then lands
      const row = spaceRow(spaceId);
      dragRef.current = null;
      row?.classList.add("is-dropping");
      if (row) row.style.transform = "";
      const reduce = instantMotion();
      window.setTimeout(() => {
        row?.classList.remove("is-dropping");
        isDraggingSpaceRef.current = false;
        setDraggedSpaceId(null);
      }, reduce ? 50 : 190);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const renderSpace = (space: (typeof spaces)[number], idx: number) => {
    const archived = !!space.archived;
          const isDragging = space.id === draggedSpaceId;
          const spacePaneIds = stations
            .filter(station => station.workspaceId === space.id)
            .flatMap(station => layoutBounds(station.layout).panes.map(({ pane }) => pane.node.id));
          const spaceStatus = rollupAgentStatus(spacePaneIds, sessions);
          // shell commands still running (a dev server, a build…) in panes that are not an agent
          const processes = spacePaneIds.filter(id => runningCommands[id] && !sessions[id]).length;
          const activity = [
            spaceStatus && spaceStatus !== "idle" ? t(STATUS_SECTION_LABELS[spaceStatus]) : "",
            processes ? t(processes === 1 ? "1 proceso en marcha" : "{count} procesos en marcha", { count: processes }) : "",
          ].filter(Boolean).join(" · ");
          const agentCount = agents.filter(agent => agent.space.id === space.id).length;
          // a search that matched an agent keeps it in view even inside a folded project
          const isFolded = folded.includes(space.id) && !needle;
          const projectRow = <button
            type="button"
            data-space-index={idx}
            data-space-id={space.id}
            className={`terminal-nav-row ${isDragging ? "is-dragging" : ""}`}
            aria-current={activeId === space.id ? "page" : undefined}
            title={collapsed ? `${space.name}${activity ? `\n${activity}` : ""}` : `${space.name}\n${space.rootPath}${archived ? ` · ${t("Archivado")}` : ` · ${t("Arrastra para reorganizar")}`}${activity ? `\n${activity}` : ""}`}
            onMouseDown={archived ? undefined : (e) => handleSpaceMouseDown(e, space.id)}
            onClick={() => {
              if (isDraggingSpaceRef.current) return;
              selectSpace(space.id);
            }}
            onContextMenu={event => {
              event.preventDefault();
              setContext({ id: space.id, x: event.clientX, y: event.clientY, rect: event.currentTarget.getBoundingClientRect() });
            }}
          >
            <span className="terminal-nav-space-avatar-wrap">
              <span className="terminal-nav-space-avatar" style={{ backgroundColor: workspaceIconColor(space.id, space.iconColor) ?? "transparent", color: workspaceIconForeground(workspaceIconColor(space.id, space.iconColor)) }}>{space.icon && space.icon !== "terminal" ? renderWorkspaceIcon(space.icon, isCustomWorkspaceIcon(space.icon) ? "w-full h-full" : "w-[22px] h-[22px]", "cover") : space.name.trim().charAt(0).toLocaleUpperCase() || "T"}</span>
              {collapsed && spaceStatus && spaceStatus !== "idle" && <span className={`terminal-nav-collapsed-dot is-${spaceStatus}`} aria-label={t(STATUS_SECTION_LABELS[spaceStatus])} />}
              {collapsed && processes > 0 && <span className="terminal-nav-process-dot is-corner" aria-label={t("Proceso en marcha")}><Halo kind="ping" size={10} grow={5} under={1} color="#38bdf8" /></span>}
            </span>
            {!collapsed && <span className="terminal-nav-row-name">{space.name}</span>}
            {!collapsed && processes > 0 && <span className="terminal-nav-process-dot" title={activity} aria-label={t("Proceso en marcha")}><Halo kind="ping" size={7} grow={5} under={1} color="#38bdf8" /></span>}
            {!collapsed && spaceStatus && spaceStatus !== "idle" && <AgentStatusBadge status={spaceStatus} compact />}
            {!collapsed && agentCount > 0 && <span role="button" tabIndex={0} className={`terminal-nav-fold${isFolded ? " is-folded" : ""}`}
              aria-expanded={!isFolded} aria-label={t(isFolded ? "Mostrar los agentes de {project}" : "Ocultar los agentes de {project}", { project: space.name })}
              title={t(isFolded ? "Mostrar los agentes de {project}" : "Ocultar los agentes de {project}", { project: space.name })}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => { event.stopPropagation(); toggleFolded(space.id); }}
              onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); toggleFolded(space.id); } }}>
              {isFolded && <span className="terminal-nav-fold-count">{agentCount}</span>}<ChevronRight size={14} aria-hidden="true" />
            </span>}
          </button>;
          // while a project is dragged the list holds only projects, so rows keep one height and the drop slot fits
          const spaceAgents = draggedSpaceId ? [] : agents.filter(agent => agent.space.id === space.id);
          return <Fragment key={space.id}>
            {projectRow}
            {spaceAgents.length > 0 && <div className={`terminal-nav-project-fold${isFolded ? " is-folded" : ""}`} inert={isFolded}>
              <div className="terminal-nav-project-agents" role="group" aria-label={t("Agentes de {project}", { project: space.name })}>
                {spaceAgents.map(renderAgent)}
              </div>
            </div>}
          </Fragment>;
  };

  return <>
    <aside id="terminal-navigation" className={`terminal-navigator${collapsed ? " is-collapsed" : ""}${hidden ? " is-hidden" : ""}${sliding ? " is-sliding" : ""}`} aria-label={t("Navegación de terminal")}
      data-widget-glass={wallpaperUrl ? "true" : undefined}
      inert={hidden}
      style={{
        ...(width !== null ? { "--nav-w": `${width}px` } : {}),
        ...(wallpaperUrl ? {
          "--nav-bg": `color-mix(in srgb, var(--card) ${Math.round(terminalOpacity * 100)}%, transparent)`,
          "--node-alpha": `${Math.round(terminalOpacity * 100)}%`,
        } : {}),
      } as CSSProperties}>
      {!hidden && <div className="terminal-nav-resize" role="separator" aria-orientation="vertical" aria-label={t("Cambiar el ancho del panel")} tabIndex={0}
        title={t("Arrastra para cambiar el ancho · doble clic para el ancho original")}
        onPointerDown={startResize}
        onDoubleClick={() => useTerminalNavigation.getState().setWidth(null)}
        onKeyDown={nudgeWidth} />}
      <header className="terminal-nav-header">
        {!collapsed && <button type="button" className="terminal-nav-icon" title={t("Buscar proyectos y agentes")} aria-label={t("Buscar proyectos y agentes")} aria-expanded={searchOpen} onClick={() => { setSearchOpen(!searchOpen); setQuery(""); }}><Search size={16} /></button>}
        <button type="button" className="terminal-nav-icon terminal-nav-toggle" title={t("Ocultar navegación")} aria-label={t("Ocultar navegación")} aria-controls="terminal-navigation" aria-expanded={!hidden} onClick={hide}><PanelLeft size={17} /></button>
      </header>
      {searchOpen && !collapsed && <div className="terminal-nav-search"><Search size={14} /><input ref={searchRef} aria-label={t("Buscar proyectos y agentes")} placeholder={t("Buscar proyectos y agentes")} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Escape") { setQuery(""); setSearchOpen(false); event.stopPropagation(); } }} /><button type="button" className="terminal-nav-icon" aria-label={t("Cerrar búsqueda")} onClick={() => { setSearchOpen(false); setQuery(""); }}><X size={13} /></button></div>}
      <section className="terminal-nav-spaces" aria-label={t("Proyectos de terminal")}>
        <div className="terminal-nav-section-heading">{!collapsed && <span>{t("Proyectos")}</span>}{waiting > 0 && <button type="button" className="terminal-nav-attention" title={t("Ir al siguiente agente que te necesita")} aria-label={t("Ir al siguiente agente que te necesita")} onClick={() => revealNextAgentNeedingAttention(stations.find(station => station.id === activeStations[activeId])?.activePaneId)}><BellRing size={13} />{!collapsed && <span>{waiting}</span>}</button>}{!collapsed && agents.length > 1 && <button type="button" className="terminal-nav-icon" title={t(recentFirst ? "Ordenar agentes por nombre" : "Ordenar agentes por actividad reciente")} aria-label={t(recentFirst ? "Ordenar agentes por nombre" : "Ordenar agentes por actividad reciente")} aria-pressed={!recentFirst} onClick={() => setRecentFirst(!recentFirst)}><Clock3 size={17} /></button>}<button type="button" className="terminal-nav-icon" aria-label={t("Nuevo proyecto")} title={t("Nuevo proyecto")} onClick={openCreate}><Plus size={17} /></button></div>
        <nav ref={spacesListRef} className={`terminal-nav-list terminal-nav-space-list${draggedSpaceId ? " is-reordering" : ""}`} aria-label={t("Proyectos de terminal")}>
          {draggedSpaceId && <div ref={slotRef} className="terminal-nav-drop-slot" aria-hidden="true" />}
          {listedSpaces.map(renderSpace)}
          {!collapsed && !listedSpaces.length && (!needle || !archivedSpaces.length) && <p className="terminal-nav-empty">{t(needle ? "Sin coincidencias" : archivedSpaces.length ? "Todos los proyectos están archivados" : "Crea un proyecto para empezar")}</p>}
        </nav>
        {archivedSpaces.length > 0 && <div className={`terminal-nav-archive${archiveShown ? " is-open" : ""}`}>
          <button type="button" className="terminal-nav-row terminal-nav-archive-toggle" aria-expanded={archiveShown} aria-controls="terminal-nav-archive-list"
            aria-label={t(archiveShown ? "Ocultar proyectos archivados" : "Mostrar proyectos archivados")}
            title={`${t("Proyectos archivados")}: ${archivedSpaces.length}`} onClick={toggleArchive}>
            <span className="terminal-nav-space-avatar-wrap terminal-nav-archive-icon">
              <ArchiveCabinetIcon open={archiveShown} />
              {collapsed && <span className="terminal-nav-archive-badge">{archivedSpaces.length}</span>}
            </span>
            {!collapsed && <>
              <span className="terminal-nav-row-name">{t("Archivados")}</span>
              <span className="terminal-nav-fold-count">{archivedSpaces.length}</span>
              <ChevronRight size={14} className="terminal-nav-archive-chevron" aria-hidden="true" />
            </>}
          </button>
          <div className="terminal-nav-archive-fold" inert={!archiveShown}>
            <nav id="terminal-nav-archive-list" className="terminal-nav-list terminal-nav-archive-list" aria-label={t("Proyectos archivados")}>
              {archivedSpaces.map(renderSpace)}
            </nav>
          </div>
        </div>}
      </section>
    </aside>
    {creating && <Modal title={t("Nuevo proyecto")} onClose={() => { setCreating(false); setPicking(false); }} onSubmit={event => {
      event.preventDefault();
      if (!name.trim() || !path.trim()) return;
      useWorkspaceStore.getState().createWorkspace(name.trim(), path.trim(), "terminal", { empty: true, kind: "terminal" });
      const id = useWorkspaceStore.getState().activeWorkspaceId;
      useTerminalViewStore.getState().add(id, { cwd: path.trim(), shell: defaultShell });
      setCreating(false);
    }} footer={<><Button onClick={() => setCreating(false)}>{t("Cancelar")}</Button><Button variant="primary" type="submit" disabled={!name.trim() || !path.trim()}>{t("Crear proyecto")}</Button></>}>
      <label className="terminal-nav-field"><span>{t("Nombre del proyecto")}</span><TextInput autoFocus value={name} onChange={event => setName(event.target.value)} placeholder={t("Nombre del proyecto")} /></label>
      <label className="terminal-nav-field"><span>{t("Carpeta del proyecto")}</span><div className="flex gap-2"><TextInput value={path} onChange={event => setPath(event.target.value)} placeholder="D:\\proyecto" /><Button type="button" aria-label={t("Elegir carpeta")} onClick={() => setPicking(true)}><FolderOpen size={15} /></Button></div></label>
    </Modal>}
    <DirectoryPickerModal open={picking && creating} initialPath={path} onSelect={value => { setPath(value); setPicking(false); }} onClose={() => setPicking(false)} />
    {agentMenu && (() => {
      const station = stations.find(item => item.id === agentMenu.stationId);
      const pane = station && layoutBounds(station.layout).panes.find(({ pane }) => pane.node.id === agentMenu.paneId)?.pane.node;
      if (!station || !pane) return null;
      const pinned = !!pane.config.agentPinned;
      const shown = agents.find((agent) => agent.pane.id === pane.id);
      return <TabContextMenu x={agentMenu.x} y={agentMenu.y} onClose={() => setAgentMenu(null)}>
        <TabMenuItem icon={<Pencil size={14} />} label={t("Renombrar")} onClick={() => { setRenamingAgent({ paneId: pane.id, stationId: station.id, name: shown ? agentRowName(shown) : pane.title, rect: agentMenu.rect }); setAgentMenu(null); }} />
        <TabMenuItem icon={pinned ? <PinOff size={14} /> : <Pin size={14} />} label={t(pinned ? "Quitar de fijados" : "Fijar arriba")} onClick={() => { useTerminalViewStore.getState().updateConfig(pane.id, { agentPinned: pinned ? undefined : true }); setAgentMenu(null); }} />
        <TabMenuItem icon={<FileDiff size={14} />} label={t("Ver cambios del agente")} onClick={() => { openTurnReview(pane.id); setAgentMenu(null); }} />
        <TabMenuItem icon={<ShieldCheck size={14} />} label={t("Comprobar y revisar al terminar…")} onClick={() => { openPanePilot(pane.id); setAgentMenu(null); }} />
        <TabMenuItem icon={<ArrowRightLeft size={14} />} label={t("Pasar la tarea a otro agente…")} onClick={() => { requestHandoff(pane.id); setAgentMenu(null); }} />
        {!station.parked && <TabMenuItem icon={<Archive size={14} />} label={t("Aparcar pestaña")} onClick={() => { layoutBounds(station.layout).panes.forEach(({ pane }) => useTerminalAgentStore.getState().markSeen(pane.node.id)); useTerminalViewStore.getState().park(station.id); setAgentMenu(null); }} />}
      </TabContextMenu>;
    })()}
    {context && (() => {
      const targetSpace = spaces.find(space => space.id === context.id);
      const targetIdx = targetSpace && !targetSpace.archived ? listedSpaces.indexOf(targetSpace) : -1;
      return <TabContextMenu x={context.x} y={context.y} onClose={() => setContext(null)}>
        <TabMenuItem icon={<Terminal size={14} />} label={t("Renombrar y cambiar icono")} onClick={() => { setRenaming({ id: context.id, rect: context.rect }); setContext(null); }} />
        <TabMenuItem icon={<Palette size={14} />} label={t("Color del icono")} onClick={() => { setColoring({ id: context.id, rect: context.rect }); setContext(null); }} />
        {agents.some(agent => agent.space.id === context.id) && <TabMenuItem icon={<ChevronRight size={14} className={folded.includes(context.id) ? undefined : "rotate-90"} />} label={t(folded.includes(context.id) ? "Mostrar agentes" : "Ocultar agentes")} onClick={() => { toggleFolded(context.id); setContext(null); }} />}
        {listedSpaces.length > 1 && targetIdx >= 0 && (
          <>
            <TabMenuItem
              icon={<ChevronUp className="w-3.5 h-3.5 text-neutral-400" />}
              label={t("Mover hacia arriba")}
              disabled={targetIdx <= 0}
              onClick={() => {
                if (targetIdx > 0) reorderVisibleSpaces(targetIdx, targetIdx - 1);
                setContext(null);
              }}
            />
            <TabMenuItem
              icon={<ChevronDown className="w-3.5 h-3.5 text-neutral-400" />}
              label={t("Mover hacia abajo")}
              disabled={targetIdx >= listedSpaces.length - 1}
              onClick={() => {
                if (targetIdx < listedSpaces.length - 1) reorderVisibleSpaces(targetIdx, targetIdx + 1);
                setContext(null);
              }}
            />
          </>
        )}
        {targetSpace && <TabMenuItem icon={targetSpace.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />} label={t(targetSpace.archived ? "Sacar del archivo" : "Archivar proyecto")} onClick={() => { useWorkspaceStore.getState().setWorkspaceArchived(targetSpace.id, !targetSpace.archived); setContext(null); }} />}
        <TabMenuItem danger icon={<Trash2 size={14} />} label={t("Eliminar proyecto")} onClick={() => { const id = context.id; setContext(null); void useWorkspaceStore.getState().deleteWorkspace(id); }} />
      </TabContextMenu>;
    })()}
    {coloring && (() => {
      const space = spaces.find(space => space.id === coloring.id);
      return space ? <WorkspaceIconColorPopover key={space.id} workspace={space} anchor={coloring.rect} onSave={color => useWorkspaceStore.getState().updateWorkspaceIconColor(space.id, color)} onClose={() => setColoring(null)} /> : null;
    })()}
    {renamingAgent && <EditNameIconPopover anchor={renamingAgent.rect} label={t("Nombre del agente")} placeholder={t("Nombre del agente")} name={renamingAgent.name}
      onSave={(value) => {
        // a one-pane tab is the agent itself: the tab on top takes the name too; in a split only that pane is renamed
        const store = useTerminalViewStore.getState();
        const station = store.stations.find((item) => item.id === renamingAgent.stationId);
        if (value.trim() && station && layoutBounds(station.layout).panes.length === 1) store.renameTab(station.id, value);
        else store.renamePane(renamingAgent.paneId, value);
      }}
      onClose={() => setRenamingAgent(null)} />}
    {renaming && (() => {
      const space = spaces.find(space => space.id === renaming.id);
      return space ? <EditNameIconPopover anchor={renaming.rect} label={t("Nombre del proyecto")} placeholder={t("Nombre del proyecto")} name={space.name} icon={space.icon ?? "terminal"} onSave={(value, icon) => { useWorkspaceStore.getState().renameWorkspace(space.id, value); if (icon) useWorkspaceStore.getState().updateWorkspaceIcon(space.id, icon); }} onClose={() => setRenaming(null)} /> : null;
    })()}
  </>;
}
