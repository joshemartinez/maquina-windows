import React, { useEffect, useMemo, useState } from "react";
import { Folder, KeyRound, MoreHorizontal, PanelLeftClose, PanelLeftOpen, PanelRight, Sparkles, Store, Table2 } from "lucide-react";
import { AlarmClock, Archive, ArchiveRestore, Bell, BellOff, Copy, Download, Upload, EyeOff, Eye, FolderPlus, Pin, PinOff, ChevronRight, FolderOpen, Hash, ListTodo, Loader2, MessageSquare, Pause, Play, Plus, Search, Settings2, Split, Trash2, X, Send } from "lucide-react";
import { BotAvatar } from "../mascot/BotAvatar";
import { Modal } from "../ui/kit";
import { AgentEditor } from "../team/AgentEditor";
import { DockPopupMenu, type DockMenuItem } from "../dock/Dock";
import { BotChat } from "./BotChat";
import { BotsWelcome } from "./BotsWelcome";
import { BotSidePanel } from "./BotSidePanel";
import { useBotSidePanelStore, EMPTY_BOT_PANEL } from "../../store/useBotSidePanelStore";
import { BotModelMenu } from "./BotModelMenu";
import { ChannelForm, ChannelIcon, ChannelView } from "./ChannelView";
import { DRAFT, ThreadTabs } from "./ThreadTabs";
import { TasksPage } from "./TasksPage";
import { ImportBot } from "./ImportBot";
import { RoutinesPage } from "./RoutinesPage";
import { ConnectionsPage } from "./ConnectionsPage";
import { WorkflowsPage } from "./WorkflowsPage";
import { TablesPage } from "./TablesPage";
import { VaultPage } from "./VaultPage";
import { UsageRings } from "./UsageRings";
import { DIRECTOR_ID, team, type TeamAgent, type TeamChannel, type TeamMessage, type TeamThread } from "../../lib/team";
import { openInExplorer } from "../../lib/tauriBridge";
import { threadUnread, useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";
import { useViewStore } from "../../store/useViewStore";
import { useMarketplaceStore } from "../../store/useMarketplaceStore";
import { botSoundHandlers } from "../../lib/appSounds";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useBotsLayout } from "../../store/useBotsLayout";
import { useBotsSeen } from "../../store/useBotsSeen";
import { HOVER_STYLES, HOVER_STYLE_LABEL, useBotAnimStore } from "../../store/useBotAnimStore";
import { useMascotStore } from "../../store/useMascotStore";

/** The menu to choose how one bot reacts when the pointer comes over it; its thinking is always the engine's own. */
function animationRows(agentId: string): DockMenuItem[] {
  const anim = useBotAnimStore.getState();
  const own = anim.byBot[agentId] ?? {};
  const mascot = useMascotStore.getState();
  const hover = own.hover ?? (mascot.followCursor ? "wave" : "none");
  return [
    {
      label: "Al pasar el cursor",
      items: HOVER_STYLES.map((style) => ({ label: HOVER_STYLE_LABEL[style], checked: hover === style, onClick: () => anim.set(agentId, { hover: style }) })),
    },
    { separator: true },
    { label: "Ver cómo piensa", onClick: () => anim.showPreview(agentId) },
  ];
}

/** the last "Crear bot…" request already answered, so coming back to this view does not reopen the form */
let seenNewBotTick = 0;

const UNASSIGNED = "Sin asignar";
const NO_THREADS: TeamThread[] = [];

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const folderName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** Time of the newest message: the hour today, the date before */
function when(at: number): string {
  const d = new Date(at);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit", hour12: false })
    : d.toLocaleDateString("es", { day: "numeric", month: "short" });
}

function preview(m: TeamMessage | undefined, agent: TeamAgent): string {
  if (agent.status === "waiting") return "Te espera";
  if (agent.status === "working") return "Trabajando…";
  if (agent.queuePaused && agent.queued > 0) return `Cola en pausa · ${agent.queued}`;
  if (!m) return agent.title || "Sin mensajes";
  const who = m.kind === "in" && m.from === "user" ? "Tú: " : "";
  return who + m.text.replace(/\s+/g, " ").trim();
}

const Row: React.FC<{
  agent: TeamAgent;
  selected: boolean;
  pending: number;
  unreadThreads: number;
  last?: TeamMessage;
  /** it answered since you last looked at its chat */
  unread?: boolean;
  onClick: () => void;
  onMenu: (anchor: DOMRect) => void;
  /** press and move to drag it onto a section */
  onDragStart?: (e: React.PointerEvent) => void;
}> = ({ agent, selected, pending, unreadThreads, last, unread = false, onClick, onMenu, onDragStart }) => (
  <button
    type="button"
    onClick={onClick}
    onContextMenu={(e) => {
      e.preventDefault();
      onMenu(e.currentTarget.getBoundingClientRect());
    }}
    // drag it onto one of your sections to put it there (pointer events: the desktop app keeps native drag for files)
    onPointerDown={onDragStart}
    draggable={false}
    className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left cursor-pointer ${selected ? "row-selected" : "hover:bg-neutral-900"}`}
  >
    <span className="relative shrink-0">
      <BotAvatar source={agent.avatar} size={40} label={agent.name} agentId={agent.id} status={agent.status} interactive />
      {agent.status !== "idle" && (
        <span className={`absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-[var(--card)] ${agent.status === "waiting" ? "bg-amber-400" : "bg-emerald-400"}`} />
      )}
    </span>
    <span className="min-w-0 flex-1">
      <span className="flex items-baseline gap-2">
        <span className={`min-w-0 flex-1 truncate text-[13px] text-white ${unread ? "font-bold" : "font-medium"}`}>{agent.name}</span>
        {last && <span className={`shrink-0 text-[11px] ${unread ? "font-semibold text-[var(--tint)]" : "text-neutral-500"}`}>{when(last.at)}</span>}
      </span>
      <span className="flex items-center gap-2">
        <span className={`min-w-0 flex-1 truncate text-[12px] ${unread ? "font-medium text-neutral-200" : "text-neutral-500"}`}>{preview(last, agent)}</span>
        {unread && <span className="unread-dot h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--tint)]" title="Respuesta nueva sin leer" aria-label="Respuesta nueva sin leer" />}
        {agent.queuePaused && <Pause className="h-3 w-3 shrink-0 text-neutral-500" aria-label="Cola en pausa" />}
        {unreadThreads > 0 && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tint)]" title={`${unreadThreads} hilos con respuestas sin leer`} />}
        {pending > 0 && <span className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-amber-400 px-1 text-[10px] font-semibold text-black">{pending}</span>}
      </span>
    </span>
  </button>
);

const ChannelRow: React.FC<{ channel: TeamChannel; selected: boolean; onClick: () => void; onMenu: (anchor: DOMRect) => void }> = ({ channel, selected, onClick, onMenu }) => {
  const unread = channel.lastMessageAt > channel.readAt && !selected;
  return (
    <button
      type="button"
      onClick={onClick}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(e.currentTarget.getBoundingClientRect());
      }}
      className={`flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left cursor-pointer ${selected ? "row-selected" : "hover:bg-neutral-900"} ${channel.archived ? "opacity-60" : ""}`}
    >
      <ChannelIcon channel={channel} size={22} />
      <span className={`min-w-0 flex-1 truncate text-[13px] ${unread ? "font-semibold text-white" : "text-neutral-200"}`}>{channel.name}</span>
      {(channel.working.length > 0 || channel.routing) && <span role="img" className="flex shrink-0 animate-spin text-emerald-400" aria-label="Trabajando"><Loader2 className="h-3 w-3" /></span>}
      {channel.stopped > 0 && <span className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-amber-400/20 px-1 text-[10px] text-amber-300" title="Tareas detenidas">{channel.stopped}</span>}
      {unread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tint)]" />}
    </button>
  );
};

const DirectorIntro: React.FC = () => (
  <div className="mx-auto max-w-md space-y-2 py-10 text-center text-[13px] leading-relaxed text-neutral-400">
    <p className="text-[15px] font-medium text-white">Hola, soy el Director</p>
    <p>Recibo tus encargos, los reparto entre los bots del equipo según su perfil y te devuelvo el resultado combinado.</p>
    <p className="text-neutral-500">Crea bots con «Nuevo bot» y describe bien su rol: es lo que leo para decidir a quién encargar cada parte.</p>
  </div>
);


/** Groups of the bots list the user folded; remembered between sessions */
const FOLDED_KEY = "maquina:bots-folded-groups";
const loadFolded = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** Whether the left panel of the bots is folded into a narrow rail; remembered between sessions */
const SIDEBAR_KEY = "maquina:bots-sidebar-collapsed";
const loadCollapsed = () => {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
};

const sectionHead = "flex h-6 items-center justify-between px-2.5";
const sectionLabel = "truncate text-[12px] font-semibold text-neutral-400";
const iconBtn = "flex h-6 w-6 items-center justify-center rounded-full text-neutral-500 hover:bg-neutral-900 hover:text-white cursor-pointer";
const railBtn = (on: boolean) => `flex h-9 w-9 shrink-0 items-center justify-center rounded-lg cursor-pointer ${on ? "menu-row-active" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"}`;

/** The bots: a chat app over the whole window. On the left the tasks, the channels and the team; on the right the open conversation. */
export const BotsView: React.FC = () => {
  const wallpaperUrl = useSettingsStore((s) => s.wallpaperUrl);
  const init = useTeamStore((s) => s.init);
  const agents = useTeamStore((s) => s.agents);
  const requests = useTeamStore((s) => s.requests);
  const selected = useTeamStore((s) => s.selected);
  const select = useTeamStore((s) => s.select);
  const [collapsed, setCollapsedState] = useState(loadCollapsed);
  const [folded, setFoldedState] = useState<string[]>(loadFolded);
  /** a bot being dragged onto a section (pointer events, not HTML drag: the desktop app reserves that for files) */
  const [drag, setDrag] = useState<{ agent: TeamAgent; x: number; y: number } | null>(null);
  /** the group under the dragged bot, to light it up */
  const [dropOn, setDropOn] = useState<string | null>(null);
  const draggingBot = !!drag;
  /** where the dragged bot would land: a blue line before this bot of this group (null = at the end of the group) */
  const [dropBefore, setDropBefore] = useState<{ key: string; beforeId: string | null } | null>(null);
  const startBotDrag = (e: React.PointerEvent, a: TeamAgent) => {
    if (e.button !== 0) return;
    const sx = e.clientX;
    const sy = e.clientY;
    let active = false;
    let target: { key: string; kind: string; beforeId: string | null; ids: string[] } | null = null;
    /** the group under the pointer, and the bot the dragged one would land right before (null = last) */
    const dropAt = (x: number, y: number) => {
      const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop-group]");
      if (!el) return null;
      const rows = [...el.querySelectorAll<HTMLElement>("[data-bot-row]")];
      const ids = rows.map((r) => r.dataset.botRow!);
      const before = rows.find((r) => r.dataset.botRow !== a.id && r.getBoundingClientRect().top + r.offsetHeight / 2 > y);
      return { key: el.dataset.dropGroup!, kind: el.dataset.dropKind ?? "", beforeId: before?.dataset.botRow ?? null, ids };
    };
    const move = (ev: PointerEvent) => {
      if (!active && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
      if (!active) document.body.style.userSelect = "none";
      active = true;
      target = dropAt(ev.clientX, ev.clientY);
      setDrag({ agent: a, x: ev.clientX, y: ev.clientY });
      setDropOn(target?.key ?? null);
      setDropBefore(target ? { key: target.key, beforeId: target.beforeId } : null);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.style.userSelect = "";
      if (active) {
        // the release must not also count as a click on the row
        const swallow = (ev: MouseEvent) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
        if (target) {
          const t = target;
          const kind = t.kind === "pinned" || t.kind === "pinned-zone" ? "pinned" : t.kind === "section" ? "section" : "project";
          layout.place(a.id, kind === "section" ? { kind, id: t.key } : { kind }, t.beforeId === a.id ? null : t.beforeId, t.ids);
          if (folded.includes(t.key)) toggleFold(t.key);
        }
      }
      setDrag(null);
      setDropOn(null);
      setDropBefore(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const toggleFold = (key: string) =>
    setFoldedState((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try {
        localStorage.setItem(FOLDED_KEY, JSON.stringify(next));
      } catch {
        // storage blocked: holds for this session
      }
      return next;
    });
  const setCollapsed = (next: boolean) => {
    setCollapsedState(next);
    try {
      localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
    } catch {
      // storage blocked: holds for this session
    }
  };
  const ready = useTeamStore((s) => s.ready);
  const error = useTeamStore((s) => s.error);
  const last = useTeamStore((s) => s.last);
  const seen = useBotsSeen((s) => s.seen);
  const markSeen = useBotsSeen((s) => s.markSeen);
  const threads = useTeamStore((s) => s.threads);
  const channels = useTeamStore((s) => s.channels);
  const pane = useTeamStore((s) => s.pane);
  const channelId = useTeamStore((s) => s.channel);
  const selectChannel = useTeamStore((s) => s.selectChannel);
  const showTasks = useTeamStore((s) => s.showTasks);
  const showRoutines = useTeamStore((s) => s.showRoutines);
  const routines = useTeamStore((s) => s.routines);
  const openThread = useTeamStore((s) => s.openThread);
  const activeThread = useTeamStore((s) => s.activeThread[selected] ?? "");
  const [mode, setMode] = useState<"chat" | "edit" | "new" | "new-channel" | "import">("chat");
  const sidePanel = useBotSidePanelStore((s) => s.byBot[selected] ?? EMPTY_BOT_PANEL);
  const [sideOverlay, setSideOverlay] = useState(false);
  const toggleSidePanel = useBotSidePanelStore((s) => s.toggle);
  const openSidePane = useBotSidePanelStore((s) => s.openPane);
  useEffect(() => { if (mode === "edit" && selected) { openSidePane(selected, "settings"); setMode("chat"); } }, [mode, selected, openSidePane]);
  /** the bot the user asked to delete (the dialog asks first) */
  const [deleting, setDeleting] = useState<TeamAgent | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const removeBot = async (a: TeamAgent) => {
    setDeleteBusy(true);
    try {
      await team.remove(a.id);
      await useTeamStore.getState().refresh();
      toast(`${a.name} eliminado`);
      setDeleting(null);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setDeleteBusy(false);
    }
  };
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [menu, setMenu] = useState<{ rows: DockMenuItem[]; anchor: DOMRect; label?: string } | null>(null);

  useEffect(() => {
    void init();
  }, [init]);

  // "Crear bot…" from the bot's menu opens this view on the form
  const newBotTick = useViewStore((s) => s.newBotTick);
  useEffect(() => {
    if (newBotTick <= seenNewBotTick) return;
    seenNewBotTick = newBotTick;
    setMode("new");
  }, [newBotTick]);

  // Escape leaves a form; it never leaves the view by itself
  useEffect(() => {
    if (mode === "chat") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target instanceof HTMLElement && e.target.closest("[role=listbox]"))) setMode("chat");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode]);

  const q = query.trim().toLowerCase();

  const layout = useBotsLayout();
  const notify = useTeamStore((s) => s.notify);
  const setNotify = useTeamStore((s) => s.setNotify);
  /** a section being named: the bot that goes in it ("" for none); null = no input */
  const [naming, setNaming] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  const groups = useMemo(() => {
    const matches = agents.filter((a) => !q || `${a.name} ${a.title} ${a.description}`.toLowerCase().includes(q));
    // a search finds hidden bots too
    const visible = matches.filter((a) => q || !layout.hidden.includes(a.id));
    const out: { key: string; kind: "pinned" | "section" | "project"; name: string; path: string | null; bots: TeamAgent[] }[] = [];
    const pinned = layout.pinned.map((id) => visible.find((a) => a.id === id)).filter((a): a is TeamAgent => !!a);
    if (pinned.length) out.push({ key: "pinned", kind: "pinned", name: "Fijados", path: null, bots: pinned });
    let rest = visible.filter((a) => !pinned.includes(a));
    for (const sec of layout.sections) {
      const bots = sec.agents.map((id) => rest.find((a) => a.id === id)).filter((a): a is TeamAgent => !!a);
      if (q && !bots.length) continue;
      out.push({ key: sec.id, kind: "section", name: sec.name, path: null, bots });
      rest = rest.filter((a) => !bots.includes(a));
    }
    const shown = rest;
    const map = new Map<string, { name: string; path: string | null; bots: TeamAgent[] }>();
    for (const a of shown) {
      const path = a.projectDirs[0] ?? null;
      const key = path ? path.toLowerCase() : UNASSIGNED;
      if (!map.has(key)) map.set(key, { name: path ? folderName(path) : UNASSIGNED, path, bots: [] });
      map.get(key)!.bots.push(a);
    }
    const list = [...map.values()];
    // bots the user dragged into an order keep it inside their group
    const rank = (id: string) => {
      const i = layout.order.indexOf(id);
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    for (const g of list) g.bots = [...g.bots].sort((x, y) => rank(x.id) - rank(y.id));
    // the Director's group first, then by name
    list.sort((x, y) => (x.bots.some((b) => b.id === DIRECTOR_ID) ? -1 : y.bots.some((b) => b.id === DIRECTOR_ID) ? 1 : x.name.localeCompare(y.name)));
    return [...out, ...list.map((g) => ({ ...g, key: g.path ?? UNASSIGNED, kind: "project" as const }))];
  }, [agents, q, layout.pinned, layout.hidden, layout.sections, layout.order]);
  const hiddenBots = q ? [] : agents.filter((a) => layout.hidden.includes(a.id));

  const shownChannels = useMemo(() => channels.filter((c) => !q || `${c.name} ${c.purpose}`.toLowerCase().includes(q)), [channels, q]);
  const openChannels = shownChannels.filter((c) => !c.archived);
  const archivedChannels = shownChannels.filter((c) => c.archived);
  const allThreads = useMemo(() => Object.values(threads).flat(), [threads]);
  const busyTasks = allThreads.filter((t) => !t.archived && (t.status === "running" || t.status === "waiting")).length;
  const waitingTasks = allThreads.filter((t) => !t.archived && t.status === "waiting").length;

  const agent = agents.find((a) => a.id === selected);
  /** the chat of `id` is the one on screen */
  const viewing = (id: string) => id === selected && pane === "agent" && mode === "chat";
  /** a bot answered in its own chat after you last looked at it */
  const isUnread = (a: TeamAgent) => {
    const m = last[a.id];
    return !!m && m.kind !== "in" && m.from !== "user" && m.at > (seen[a.id] ?? Infinity) && !viewing(a.id);
  };
  // a bot seen for the first time starts read: only answers from now on count as new
  useEffect(() => {
    const now = Date.now();
    for (const a of agents) if (useBotsSeen.getState().seen[a.id] === undefined) markSeen(a.id, now);
  }, [agents, markSeen]);
  // the chat on screen is read up to its newest message — but only while you are looking at Maquina: with the window
  // minimized, closed into the tray or behind another app, a reply stays new so the dock and the list can tell you
  const openLast = last[selected]?.at;
  useEffect(() => {
    if (!(pane === "agent" && mode === "chat" && selected)) return;
    const mark = () => {
      if (!document.hidden && document.hasFocus()) markSeen(selected, openLast ?? Date.now());
    };
    mark();
    window.addEventListener("focus", mark);
    document.addEventListener("visibilitychange", mark);
    return () => {
      window.removeEventListener("focus", mark);
      document.removeEventListener("visibilitychange", mark);
    };
  }, [selected, pane, mode, openLast, markSeen]);
  const agentThreads = threads[selected] ?? NO_THREADS;
  const channel = channels.find((c) => c.id === channelId);

  const goAgent = (id: string) => {
    select(id);
    setMode("chat");
  };

  const agentMenu = (a: TeamAgent, anchor: DOMRect) =>
    setMenu({
      anchor,
      label: a.name,
      rows: [
        { label: "Abrir el chat", icon: <MessageSquare className="h-3.5 w-3.5" />, onClick: () => goAgent(a.id) },
        { label: "Animación", icon: <Sparkles className="h-3.5 w-3.5" />, items: animationRows(a.id) },
        {
          label: "Hilo nuevo",
          icon: <Split className="h-3.5 w-3.5" />,
          onClick: () => {
            setMode("chat");
            openThread(a.id, DRAFT);
          },
        },
        {
          label: a.queuePaused ? "Reanudar la cola" : "Pausar la cola",
          icon: a.queuePaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />,
          onClick: () => void team.setPaused(a.id, !a.queuePaused).catch((e) => toast(errText(e), "error")),
        },
        { label: "Rutinas", icon: <AlarmClock className="h-3.5 w-3.5" />, onClick: () => { setMode("chat"); showRoutines(a.id); } },
        { separator: true },
        {
          label: layout.pinned.includes(a.id) ? "Quitar de fijados" : "Fijar arriba",
          icon: layout.pinned.includes(a.id) ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />,
          onClick: () => layout.togglePin(a.id),
        },
        {
          label: "Mover a una sección",
          icon: <FolderPlus className="h-3.5 w-3.5" />,
          items: [
            ...layout.sections.map((sec) => ({ label: sec.name, checked: sec.agents.includes(a.id), onClick: () => layout.moveTo(a.id, sec.id) })),
            ...(layout.sections.length ? [{ separator: true }] : []),
            { label: "Nueva sección…", onClick: () => setNaming(a.id) },
            { label: "Sin sección", disabled: !layout.sections.some((sec) => sec.agents.includes(a.id)), onClick: () => layout.moveTo(a.id, null) },
          ],
        },
        layout.hidden.includes(a.id)
          ? { label: "Mostrar en la lista", icon: <Eye className="h-3.5 w-3.5" />, onClick: () => layout.setHidden(a.id, false) }
          : { label: "Ocultar de la lista", icon: <EyeOff className="h-3.5 w-3.5" />, disabled: a.id === DIRECTOR_ID, onClick: () => layout.setHidden(a.id, true) },
        { separator: true },
        {
          label: "Duplicar",
          icon: <Copy className="h-3.5 w-3.5" />,
          onClick: () =>
            void team
              .duplicate(a.id)
              .then((c) => {
                select(c.id);
                setMode("chat");
              })
              .catch((e) => toast(errText(e), "error")),
        },
        {
          label: "Exportar como plantilla",
          icon: <Download className="h-3.5 w-3.5" />,
          onClick: () =>
            void team
              .exportBot(a.id)
              .then((path) => {
                toast(`Plantilla guardada en Descargas: ${path.split(/[\\/]/).pop()}`);
                void openInExplorer(path.replace(/[\\/][^\\/]*$/, "")).catch(() => {});
              })
              .catch((e) => toast(errText(e), "error")),
        },
        { separator: true },
        {
          label: "Ajustes del bot",
          icon: <Settings2 className="h-3.5 w-3.5" />,
          onClick: () => {
            select(a.id);
            setMode("edit");
          },
        },
        { separator: true },
        { label: "Eliminar bot…", icon: <Trash2 className="h-3.5 w-3.5" />, danger: true, onClick: () => setDeleting(a) },
      ],
    });

  const channelMenu = (c: TeamChannel, anchor: DOMRect) =>
    setMenu({
      anchor,
      label: c.name,
      rows: [
        { label: "Abrir", icon: <Hash className="h-3.5 w-3.5" />, onClick: () => selectChannel(c.id) },
        { label: "Rutinas", icon: <AlarmClock className="h-3.5 w-3.5" />, onClick: () => { setMode("chat"); showRoutines(c.id); } },
        c.archived
          ? { label: "Restaurar", icon: <ArchiveRestore className="h-3.5 w-3.5" />, onClick: () => void team.channelAction(c.id, "restore").catch((e) => toast(errText(e), "error")) }
          : { label: "Archivar", icon: <Archive className="h-3.5 w-3.5" />, onClick: () => void team.channelAction(c.id, "archive").catch((e) => toast(errText(e), "error")) },
        ...(c.archived
          ? [
              { separator: true },
              {
                label: "Borrar para siempre",
                icon: <Trash2 className="h-3.5 w-3.5" />,
                danger: true,
                onClick: () => void team.channelAction(c.id, "delete").then(() => toast(`Canal «${c.name}» borrado`)).catch((e) => toast(errText(e), "error")),
              },
            ]
          : []),
      ],
    });

  const navCls = (on: boolean) => `flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium cursor-pointer ${on ? "menu-row-active" : "text-neutral-300 hover:bg-neutral-900 hover:text-white"}`;

  return (
    <div {...botSoundHandlers} className={`bots-root absolute inset-0 z-30 flex text-white ${wallpaperUrl ? "bg-transparent" : "bg-black"}`}>
      {collapsed ? (
      <aside aria-label="Panel de bots (minimizado)" className="bots-aside bots-side-enter flex w-[60px] shrink-0 flex-col items-center border-r border-neutral-800 bg-neutral-950 py-3">
        <button type="button" onClick={() => setCollapsed(false)} title="Mostrar el panel" aria-label="Mostrar el panel" className={railBtn(false)}>
          <PanelLeftOpen className="h-4 w-4" />
        </button>
        <button type="button" onClick={() => setMode("new")} title="Nuevo bot" aria-label="Nuevo bot" className={`${railBtn(mode === "new")} mt-1 !text-[var(--tint)]`}>
          <Plus className="h-4 w-4" />
        </button>
        <button type="button" onClick={() => useMarketplaceStore.getState().show()} title="Marketplace" aria-label="Marketplace" className={`${railBtn(false)} mt-1`}>
          <Store className="h-4 w-4" />
        </button>
        <div className="my-2 h-px w-7 bg-neutral-800" />
        {([
          { id: "tasks", label: "Tareas", Icon: ListTodo, go: () => showTasks(), badge: waitingTasks },
          { id: "routines", label: "Rutinas", Icon: AlarmClock, go: () => showRoutines(null), badge: 0 },
          { id: "workflows", label: "Workflows", Icon: Split, go: () => useTeamStore.setState({ pane: "workflows" }), badge: 0 },
          { id: "tables", label: "Tablas", Icon: Table2, go: () => useTeamStore.setState({ pane: "tables" }), badge: 0 },
          { id: "vault", label: "Bóveda", Icon: KeyRound, go: () => useTeamStore.setState({ pane: "vault" }), badge: 0 },
          { id: "connections", label: "Conexiones", Icon: Send, go: () => useTeamStore.setState({ pane: "connections" }), badge: 0 },
        ] as const).map(({ id, label, Icon, go, badge }) => (
          <button key={id} type="button" title={label} aria-label={label} onClick={() => { go(); setMode("chat"); }} className={`${railBtn(pane === id && mode === "chat")} relative mb-1`}>
            <Icon className="h-4 w-4" />
            {badge > 0 && <span className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-amber-400" />}
          </button>
        ))}
        <div className="my-2 h-px w-7 bg-neutral-800" />
        <div className="no-scrollbar flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto py-1">
          {agents.filter((a) => !layout.hidden.includes(a.id)).map((a) => {
            const on = a.id === selected && pane === "agent" && mode === "chat";
            return (
              <button
                key={a.id}
                type="button"
                title={a.name}
                aria-label={a.name}
                aria-current={on ? "page" : undefined}
                onClick={() => goAgent(a.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  agentMenu(a, e.currentTarget.getBoundingClientRect());
                }}
                className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl cursor-pointer ${on ? "ring-2 ring-[var(--tint)]" : "hover:bg-neutral-900"}`}
              >
                <BotAvatar source={a.avatar} size={32} label={a.name} agentId={a.id} status={a.status} interactive />
                {a.status !== "idle" && (
                  <span className={`absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-[var(--card)] ${a.status === "waiting" ? "bg-amber-400" : "bg-emerald-400"}`} />
                )}
                {isUnread(a) && <span className="unread-dot absolute right-0 top-0 h-2.5 w-2.5 rounded-full border-2 border-[var(--card)] bg-[var(--tint)]" aria-label="Respuesta nueva sin leer" />}
              </button>
            );
          })}
        </div>
        {/* the line above the rings only shows when there are rings */}
        <UsageRings vertical className="mt-2 w-full border-t border-neutral-800 pt-2" />
      </aside>
      ) : (
      <aside className="bots-aside bots-side-enter flex w-[280px] shrink-0 flex-col border-r border-neutral-800 bg-neutral-950">
        <div className="flex items-center gap-1.5 p-3 pb-1">
          <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg bg-neutral-900 px-3">
            <Search className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar" aria-label="Buscar bots y canales" className="min-w-0 flex-1 bg-transparent text-[13px] text-white placeholder:text-neutral-500 focus:outline-none" />
            {query && (
              <button type="button" onClick={() => setQuery("")} aria-label="Limpiar" className="text-neutral-500 hover:text-white cursor-pointer">
                <X className="h-3 w-3" />
              </button>
            )}
          </label>
          <button type="button" onClick={() => setCollapsed(true)} title="Minimizar el panel" aria-label="Minimizar el panel" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer">
            <PanelLeftClose className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {/* Create a bot or discover capabilities before managing the team's work. */}
          <div className="flex items-center gap-1 pt-2">
            <button
              type="button"
              onClick={() => setMode("new")}
              className={`flex h-9 flex-1 items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium cursor-pointer ${mode === "new" ? "bg-[var(--tint-soft)] text-[var(--tint)]" : "text-[var(--tint)] hover:bg-[var(--tint-soft)]"}`}
            >
              <Plus className="h-4 w-4" /> Nuevo bot
            </button>
            <button
              type="button"
              onClick={() => setMode("import")}
              title="Importar un bot desde una plantilla"
              aria-label="Importar un bot"
              className={`flex h-9 w-9 items-center justify-center rounded-lg cursor-pointer ${mode === "import" ? "bg-neutral-900 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"}`}
            >
              <Upload className="h-4 w-4" />
            </button>
          </div>
          <button type="button" onClick={() => useMarketplaceStore.getState().show()} aria-label="Marketplace" className={`${navCls(false)} mt-1`}>
            <Store className="h-4 w-4 text-neutral-400" />
            <span className="flex-1 text-left">Marketplace</span>
          </button>
          <div className="pt-1">
            <button
              type="button"
              onClick={() => {
                showTasks();
                setMode("chat");
              }}
              className={navCls(pane === "tasks" && mode === "chat")}
            >
              <ListTodo className="h-4 w-4 text-neutral-400" />
              <span className="flex-1 text-left">Tareas</span>
              {waitingTasks > 0 ? (
                <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-400 px-1 text-[10px] font-semibold text-black">{waitingTasks}</span>
              ) : busyTasks > 0 ? (
                <span className="text-[11px] text-emerald-400">{busyTasks}</span>
              ) : null}
            </button>
            <button
              type="button"
              onClick={() => {
                showRoutines(null);
                setMode("chat");
              }}
              className={navCls(pane === "routines" && mode === "chat")}
            >
              <AlarmClock className="h-4 w-4 text-neutral-400" />
              <span className="flex-1 text-left">Rutinas</span>
              {routines.some((r) => r.runs[0]?.status === "failed") ? (
                <span className="h-1.5 w-1.5 rounded-full bg-red-400" title="Alguna rutina falló en su última ejecución" />
              ) : routines.length > 0 ? (
                <span className="text-[11px] text-neutral-500">{routines.filter((r) => !r.paused).length}</span>
              ) : null}
            </button>
          </div>

          <button type="button" onClick={() => { useTeamStore.setState({ pane: "workflows" }); setMode("chat"); }} className={`${navCls(pane === "workflows" && mode === "chat")} mb-2`}>
            <Split className="h-4 w-4 text-neutral-400" />
            <span className="flex-1 text-left">Workflows</span>
          </button>
          <button type="button" onClick={() => { useTeamStore.setState({ pane: "tables" }); setMode("chat"); }} className={`${navCls(pane === "tables" && mode === "chat")} mb-2 -mt-2`}>
            <Table2 className="h-4 w-4 text-neutral-400" />
            <span className="flex-1 text-left">Tablas</span>
          </button>
          <button type="button" onClick={() => { useTeamStore.setState({ pane: "vault" }); setMode("chat"); }} className={`${navCls(pane === "vault" && mode === "chat")} mb-2 -mt-2`}>
            <KeyRound className="h-4 w-4 text-neutral-400" />
            <span className="flex-1 text-left">Bóveda</span>
          </button>
          <button type="button" onClick={() => { useTeamStore.setState({ pane: "connections" }); setMode("chat"); }} className={`${navCls(pane === "connections" && mode === "chat")} mb-2 -mt-2`}>
            <Send className="h-4 w-4 text-neutral-400" />
            <span className="flex-1 text-left">Conexiones</span>
          </button>

          {!ready && !error && (
            <p className="flex items-center gap-2 px-2 py-3 text-[12px] text-neutral-500">
              <Loader2 className="h-3 w-3 animate-spin" /> Cargando…
            </p>
          )}

          <section className="pt-3">
            <div className={sectionHead}>
              <span className={sectionLabel}>Canales</span>
              <button type="button" onClick={() => setMode("new-channel")} title="Nuevo canal" aria-label="Nuevo canal" className={iconBtn}>
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="mt-1 space-y-0.5">
              {openChannels.map((c) => (
                <ChannelRow
                  key={c.id}
                  channel={c}
                  selected={pane === "channel" && channelId === c.id && mode === "chat"}
                  onClick={() => {
                    selectChannel(c.id);
                    setMode("chat");
                  }}
                  onMenu={(a) => channelMenu(c, a)}
                />
              ))}
              {ready && channels.length === 0 && !q && (
                <button type="button" onClick={() => setMode("new-channel")} className="w-full px-2.5 py-1 text-left text-[11.5px] leading-snug text-neutral-500 hover:text-neutral-300 cursor-pointer">
                  Un canal reúne a varios bots en un chat: el líder reparte cada mensaje entre quien deba responder.
                </button>
              )}
              {archivedChannels.length > 0 && (
                <>
                  <button type="button" onClick={() => setShowArchived((v) => !v)} className="flex h-7 w-full items-center gap-1.5 px-2.5 text-[11.5px] text-neutral-500 hover:text-white cursor-pointer">
                    <ChevronRight className={`h-3 w-3 transition-transform ${showArchived ? "rotate-90" : ""}`} />
                    {`Archivados (${archivedChannels.length})`}
                  </button>
                  {showArchived &&
                    archivedChannels.map((c) => (
                      <ChannelRow
                        key={c.id}
                        channel={c}
                        selected={pane === "channel" && channelId === c.id && mode === "chat"}
                        onClick={() => {
                          selectChannel(c.id);
                          setMode("chat");
                        }}
                        onMenu={(a) => channelMenu(c, a)}
                      />
                    ))}
                </>
              )}
            </div>
          </section>

          {naming !== null && (
            <div className="px-2.5 pt-3">
              <input
                autoFocus
                placeholder="Nombre de la sección"
                aria-label="Nombre de la sección"
                maxLength={40}
                onBlur={() => setNaming(null)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setNaming(null);
                  if (e.key === "Enter" && e.currentTarget.value.trim()) {
                    layout.createSection(e.currentTarget.value, naming || undefined);
                    setNaming(null);
                  }
                }}
                className="h-7 w-full rounded-md border border-neutral-600 bg-black px-2 text-[12px] text-white focus:outline-none"
              />
            </div>
          )}
          {/* while dragging, with nothing pinned yet: a zone at the top that pins the bot */}
          {draggingBot && !groups.some((g) => g.kind === "pinned") && (
            <div
              data-drop-group="pinned-zone"
              data-drop-kind="pinned-zone"
              className={`mt-3 flex h-11 items-center justify-center gap-2 rounded-xl border border-dashed text-[12px] transition-colors ${dropOn === "pinned-zone" ? "border-[var(--tint)] bg-[var(--tint-soft)] text-[var(--tint)]" : "border-neutral-600 text-neutral-500"}`}
            >
              <Pin className="h-3.5 w-3.5" /> Suelta aquí para fijar
            </div>
          )}
          {groups.map((g) => {
            const own = g.kind === "section";
            const isFolded = !q && folded.includes(g.key);
            const sectionMenu = (anchor: DOMRect) =>
              setMenu({
                anchor,
                label: g.name,
                rows: [
                  { label: "Renombrar", onClick: () => setRenaming(g.key) },
                  { label: "Borrar la sección (los bots no se borran)", danger: true, onClick: () => layout.deleteSection(g.key) },
                ],
              });
            return (
            <section
              key={g.key}
              className={`${own ? "bot-section mt-3 rounded-xl p-1.5" : "pt-3 rounded-xl"} transition-shadow ${dropOn === g.key && !g.bots.some((b) => b.id === drag?.agent.id) ? "bot-drop-target" : ""}`}
              // a dragged bot dropped on a section goes in; on any other group it leaves its section
              data-drop-group={g.key}
              data-drop-kind={g.kind}
            >
              <div
                className={`group/sec flex items-center gap-1.5 ${own ? "h-8 px-1.5" : "h-6 px-2.5"}`}
                onContextMenu={(e) => {
                  if (!own) return;
                  e.preventDefault();
                  sectionMenu(e.currentTarget.getBoundingClientRect());
                }}
              >
                {renaming === g.key ? (
                  <input
                    autoFocus
                    defaultValue={g.name}
                    maxLength={40}
                    aria-label="Nombre de la sección"
                    onBlur={(e) => {
                      layout.renameSection(g.key, e.currentTarget.value);
                      setRenaming(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                      if (e.key === "Escape") setRenaming(null);
                    }}
                    className="h-7 w-full rounded-lg border border-neutral-600 bg-black px-2 text-[13px] text-white focus:outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => toggleFold(g.key)}
                    aria-expanded={!isFolded}
                    title={g.path ?? (isFolded ? "Mostrar" : "Plegar")}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left cursor-pointer"
                  >
                    <ChevronRight className={`h-3 w-3 shrink-0 text-neutral-500 transition-transform duration-300 ${isFolded ? "" : "rotate-90"}`} />
                    {own ? (
                      <>
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--tint-soft)] text-[var(--tint)]">
                          <Folder className="h-3 w-3" />
                        </span>
                        <span className="min-w-0 truncate text-[13px] font-semibold text-white">{g.name}</span>
                        <span className="shrink-0 rounded-full bg-neutral-900 px-1.5 text-[10.5px] font-medium tabular-nums text-neutral-400">{g.bots.length}</span>
                      </>
                    ) : (
                      <span className={`${sectionLabel} flex items-center gap-1.5`}>
                        {g.kind === "pinned" && <Pin className="h-3 w-3 text-neutral-500" />}
                        {g.name}
                      </span>
                    )}
                  </button>
                )}
                {g.path && (
                  <button type="button" onClick={() => void openInExplorer(g.path!).catch((e) => toast(String(e), "error"))} title="Abrir la carpeta del proyecto" aria-label="Abrir la carpeta del proyecto" className="text-neutral-500 hover:text-white cursor-pointer">
                    <FolderOpen className="h-3.5 w-3.5" />
                  </button>
                )}
                {own && renaming !== g.key && (
                  <button
                    type="button"
                    onClick={(e) => sectionMenu(e.currentTarget.getBoundingClientRect())}
                    title="Opciones de la sección"
                    aria-label={`Opciones de la sección ${g.name}`}
                    aria-haspopup="menu"
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-500 opacity-60 hover:bg-neutral-800 hover:text-white group-hover/sec:opacity-100 cursor-pointer"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              {!isFolded && (
              <div className="mt-1 space-y-0.5">
                {g.bots.map((a) => (
                  <div key={a.id} data-bot-row={a.id} className={`relative ${drag?.agent.id === a.id ? "opacity-40" : ""}`}>
                    {dropBefore?.key === g.key && dropBefore.beforeId === a.id && drag?.agent.id !== a.id && <span aria-hidden className="bot-drop-line -top-[2px]" />}
                    <Row
                      agent={a}
                      selected={a.id === selected && pane === "agent" && mode !== "new" && mode !== "new-channel"}
                      pending={requests.filter((r) => r.agentId === a.id && !(r.thread ?? "").startsWith("c-")).length}
                      unreadThreads={(threads[a.id] ?? NO_THREADS).filter((t) => !t.archived && threadUnread(t)).length}
                      last={last[a.id]}
                      unread={isUnread(a)}
                      onClick={() => goAgent(a.id)}
                      onMenu={(anchor) => agentMenu(a, anchor)}
                      onDragStart={(e) => startBotDrag(e, a)}
                    />
                  </div>
                ))}
                {dropBefore?.key === g.key && dropBefore.beforeId === null && g.bots.length > 0 && (
                  <div className="relative h-1">
                    <span aria-hidden className="bot-drop-line top-0" />
                  </div>
                )}
                {/* an empty section shows only a drop zone, and only while a bot is being dragged */}
                {own && g.bots.length === 0 && draggingBot && <div className="mx-1 mb-1 h-10 rounded-lg border border-dashed border-neutral-600" />}
              </div>
              )}
            </section>
            );
          })}
          {hiddenBots.length > 0 && (
            <section className="pt-3">
              <button type="button" onClick={() => setShowHidden((v) => !v)} className="flex h-7 w-full items-center gap-1.5 px-2.5 text-[11.5px] text-neutral-500 hover:text-white cursor-pointer">
                <ChevronRight className={`h-3 w-3 transition-transform ${showHidden ? "rotate-90" : ""}`} />
                {`Ocultos (${hiddenBots.length})`}
              </button>
              {showHidden &&
                hiddenBots.map((a) => (
                  <Row
                    key={a.id}
                    agent={a}
                    selected={a.id === selected && pane === "agent" && mode === "chat"}
                    pending={0}
                    unreadThreads={0}
                    last={last[a.id]}
                    unread={isUnread(a)}
                    onClick={() => goAgent(a.id)}
                    onMenu={(anchor) => agentMenu(a, anchor)}
                  />
                ))}
            </section>
          )}
          {ready && groups.length === 0 && shownChannels.length === 0 && <p className="px-2.5 py-3 text-[12px] text-neutral-500">Sin resultados</p>}
        </div>

        <div className="space-y-1 border-t border-neutral-800 p-2">
          <div className="flex items-center gap-1">
            <UsageRings className="min-w-0 flex-1 flex-wrap" />
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => setNotify(!notify)}
              aria-pressed={notify}
              title={notify ? "Avisos de escritorio activados: respuestas, preguntas y canales cuando Maquina está en segundo plano" : "Avisos de escritorio desactivados"}
              aria-label="Avisos de escritorio"
              className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer"
            >
              {notify ? <Bell className="h-4 w-4" /> : <BellOff className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </aside>
      )}

      <section className="flex min-w-0 flex-1 flex-col">
        {error && <p className="border-b border-red-500/20 bg-red-500/5 px-4 py-2 text-[12px] text-red-300">{error}</p>}

        {mode === "new" ? (
          <>
            <header className="flex h-12 shrink-0 items-center border-b border-neutral-800 px-4 text-[13px] font-medium">Nuevo bot</header>
            <div className="flex min-h-0 flex-1 justify-center">
              <div className="flex h-full w-full max-w-md">
                <AgentEditor
                  key="new"
                  agent={null}
                  onDone={(id) => {
                    if (id) select(id);
                    setMode("chat");
                  }}
                />
              </div>
            </div>
          </>
        ) : mode === "import" ? (
          <>
            <header className="flex h-12 shrink-0 items-center border-b border-neutral-800 px-4 text-[13px] font-medium">Importar un bot</header>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <ImportBot
                onDone={(id) => {
                  if (id) select(id);
                  setMode("chat");
                }}
              />
            </div>
          </>
        ) : mode === "new-channel" ? (
          <>
            <header className="flex h-12 shrink-0 items-center border-b border-neutral-800 px-4 text-[13px] font-medium">Nuevo canal</header>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto flex max-w-xl">
                <ChannelForm
                  channel={null}
                  onDone={(id) => {
                    setMode("chat");
                    if (id) selectChannel(id);
                  }}
                />
              </div>
            </div>
          </>
        ) : pane === "tasks" ? (
          <TasksPage />
        ) : pane === "routines" ? (
          <RoutinesPage />
        ) : pane === "workflows" ? (
          <WorkflowsPage />
        ) : pane === "tables" ? (
          <TablesPage />
        ) : pane === "vault" ? (
          <VaultPage />
        ) : pane === "connections" ? (
          <>
            <header className="flex h-12 shrink-0 items-center border-b border-neutral-800 px-4 text-[13px] font-medium">Conexiones</header>
            <ConnectionsPage />
          </>
        ) : pane === "channel" && channel ? (
          <ChannelView key={channel.id} channelId={channel.id} />
        ) : agent ? (
          <>
            <header className="flex h-12 shrink-0 items-center gap-3 border-b border-neutral-800 px-4">
              <BotAvatar source={agent.avatar} size={30} label={agent.name} agentId={agent.id} interactive />
              <span className="min-w-0 truncate text-[13px] font-medium">{agent.name}</span>
              {agent.title && <span className="hidden min-w-0 truncate text-[12px] text-neutral-500 md:inline">{agent.title}</span>}
              <span className="flex-1" />
              <BotModelMenu agent={agent} />
              <button
                type="button"
                onClick={(e) => setMenu({ anchor: e.currentTarget.getBoundingClientRect(), label: "Animación", rows: animationRows(agent.id) })}
                title="Animación del bot: al pensar y al pasar el cursor"
                aria-label="Animación del bot"
                aria-haspopup="menu"
                className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("chat");
                  showRoutines(agent.id);
                }}
                title="Rutinas de este bot"
                aria-label="Rutinas de este bot"
                className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer"
              >
                <AlarmClock className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => toggleSidePanel(agent.id)}
                aria-expanded={sidePanel.open}
                aria-controls={`bot-side-panel-${agent.id}`}
                title={sidePanel.open ? "Cerrar panel lateral" : "Abrir panel lateral"}
                aria-label={sidePanel.open ? "Cerrar panel lateral" : "Abrir panel lateral"}
                className={`flex h-7 w-7 items-center justify-center rounded-md cursor-pointer ${sidePanel.open ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"}`}
              >
                <PanelRight className="h-3.5 w-3.5" />
              </button>
            </header>
            {/* the chat stays in view; the bot's settings open as a panel on its right */}
            <div className="relative flex min-h-0 flex-1">
              <div className={`min-w-0 flex-1 flex-col ${sidePanel.open && (sidePanel.maximized || sideOverlay) ? "hidden" : "flex"}`}>
                <div className="border-b border-neutral-800">
                  <ThreadTabs agentId={agent.id} />
                </div>
                <BotChat
                  key={`${agent.id}/${activeThread}`}
                  agentId={agent.id}
                  voice
                  thread={activeThread && (activeThread === DRAFT || agentThreads.some((t) => t.id === activeThread)) ? activeThread : ""}
                  intro={
                    agent.id === DIRECTOR_ID ? (
                      <DirectorIntro />
                    ) : (
                      <div className="mx-auto max-w-md space-y-3 py-10 text-center">
                        <BotAvatar source={agent.avatar} size={88} label={agent.name} agentId={agent.id} status={agent.status} interactive className="mx-auto" />
                        <p className="text-[15px] font-medium text-white">{agent.name}</p>
                        <p className="text-[13px] text-neutral-500">{agent.description || "Escríbele directamente, o deja que el Director le encargue trabajo."}</p>
                      </div>
                    )
                  }
                />
              </div>
              <BotSidePanel key={agent.id} agent={agent} thread={activeThread} onOverlayChange={setSideOverlay} onRoutines={() => { setMode("chat"); showRoutines(agent.id); }} />
            </div>
          </>
        ) : agents.length === 0 ? (
          <BotsWelcome onCreate={() => setMode("new")} />
        ) : null}
      </section>
      {menu && <DockPopupMenu rows={menu.rows} anchor={menu.anchor} label={menu.label} onClose={() => setMenu(null)} />}
      {deleting && (
        <Modal title="" onClose={() => !deleteBusy && setDeleting(null)} width="max-w-sm">
          <div className="flex flex-col items-center gap-3 text-center">
            <BotAvatar source={deleting.avatar} size={48} label={deleting.name} />
            <h3 className="text-[15px] font-semibold text-white">{`¿Eliminar a ${deleting.name}?`}</h3>
            <p className="text-[12.5px] leading-relaxed text-neutral-400">Se borran su carpeta, su historial y sus recuerdos. No se puede deshacer.</p>
            <div className="mt-1 flex w-full gap-2">
              <button type="button" autoFocus onClick={() => setDeleting(null)} disabled={deleteBusy} className="btn-soft h-9 flex-1 rounded-full text-[13px] font-medium cursor-pointer">
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void removeBot(deleting)}
                disabled={deleteBusy}
                className="flex h-9 flex-1 items-center justify-center gap-2 rounded-full bg-[var(--destructive)] text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50 cursor-pointer"
              >
                {deleteBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Eliminar
              </button>
            </div>
          </div>
        </Modal>
      )}
      {drag && (
        <div aria-hidden style={{ left: drag.x + 12, top: drag.y + 8 }} className="bot-drag-ghost pointer-events-none fixed z-[2000] flex items-center gap-2 rounded-xl border border-neutral-800 bg-[var(--popover)] py-1.5 pl-1.5 pr-3 shadow-2xl">
          <BotAvatar source={drag.agent.avatar} size={26} label={drag.agent.name} />
          <span className="text-[12.5px] font-medium text-white">{drag.agent.name}</span>
        </div>
      )}
    </div>
  );
};
