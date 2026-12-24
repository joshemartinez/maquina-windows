import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Terminal,
  Plus,
  LayoutDashboard,
  MessagesSquare,
  Grid,
  Command,
  FolderOpen,
  ChevronDown,
  RotateCcw,
  Trash2,
  Pencil,
  AlertTriangle,
  Settings,
  Minus,
  Square,
  Copy,
  Search,
  X,
  ExternalLink,
  Minimize2,
  Video,
  Loader2,
} from "lucide-react";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useWorkspacesApartFromPlaces } from "../../store/workspacePlaces";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useRecorderStore } from "../../store/useRecorderStore";
import { useStudioStore } from "../../store/useStudioStore";
import { studio } from "../../lib/studio/bridge";
import { useUiStore } from "../../store/useUiStore";
import { useViewStore } from "../../store/useViewStore";
import { activeTerminal, useTerminalViewStore } from "../../store/useTerminalViewStore";
import { paneIds } from "../../lib/terminalLayout";
import { kindForView, workspaceKind } from "../../lib/workspaceKinds";
import { t } from "../../lib/i18n";
import { useTeamStore } from "../../store/useTeamStore";
import { TilingPreset, WorkspaceIconId } from "../../types/workspace";
import {
  closeAppWindow,
  isAppWindowMaximized,
  minimizeAppWindow,
  startDraggingAppWindow,
  toggleMaximizeAppWindow,
} from "../../lib/tauriBridge";
import { DirectoryPickerModal } from "./DirectoryPickerModal";
import { AnchoredPopover, Button, TextInput, Select, useSlidingThumb } from "../ui/kit";
import { useShortcutLabel } from "../../lib/useShortcutLabel";
import { IconPicker, renderWorkspaceIcon } from "./workspaceIcons";
import { BotQuickAccess } from "../bots/BotQuickAccess";
import { NotificationInbox } from "./NotificationInbox";
import { TopBarPixelClock } from "./TopBarPixelClock";
import { WorkspaceActions } from "./WorkspaceActions";
import { BUILTIN_WORKSPACE_TEMPLATES } from "../../lib/workspaceTemplates";

/** "D:\web2\maquina" -> { parent: "D:\web2\", name: "maquina" }; roots such as "D:\" or "/" have no parent. */
function splitFolderPath(path: string): { parent: string; name: string } {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (!trimmed || cut < 0) return { parent: "", name: path || "Sin carpeta" };
  return { parent: trimmed.slice(0, cut + 1), name: trimmed.slice(cut + 1) || path };
}

/**
 * A segmented switch folded to its active option that unfolds when that option is clicked. While open, picking an
 * option (or clicking the active one again) folds it back; so do a click outside and Escape. While it resizes,
 * `data-moving` keeps the sliding pill on the active option. Spread `props` on the `.seg` and call `pick` from each
 * option's click with whether that option is the active one.
 */
function useUnfold(ref: React.RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(false);
  const [moving, setMoving] = useState(false);
  const moveTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(moveTimer.current), []);
  const set = (next: boolean) => {
    setOpen(next);
    setMoving(true);
    window.clearTimeout(moveTimer.current);
    moveTimer.current = window.setTimeout(() => setMoving(false), 320);
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) set(false); };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      set(false);
      ref.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [open, ref]);
  return {
    open,
    /** Returns true when the click should apply the option (the switch was open). */
    pick: (active: boolean) => {
      if (!open) { if (active) set(true); return false; }
      set(false);
      return !active;
    },
    props: {
      "data-open": open || undefined,
      "data-moving": moving || undefined,
    },
  };
}

export const TopBar: React.FC = () => {
  const paletteKeys = useShortcutLabel("commandPalette");
  const terminalSearchKeys = useShortcutLabel("terminalSearch");
  const terminalSearchRef = useRef<HTMLInputElement>(null);
  const [terminalQuery, setTerminalQuery] = useState("");
  const [terminalMatch, setTerminalMatch] = useState<{ index: number; count: number } | null>(null);
  const terminalWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const searchPaneId = useTerminalViewStore((s) => activeTerminal(s, terminalWorkspaceId)?.activePaneId);
  const findInTerminal = (query: string, previous = false, incremental = false) => {
    if (!query) setTerminalMatch(null);
    if (searchPaneId) window.dispatchEvent(new CustomEvent("maquina-terminal-action", { detail: { id: searchPaneId, action: "search-query", query, previous, incremental } }));
  };
  const clearTerminalSearch = () => {
    setTerminalQuery(""); setTerminalMatch(null);
    if (searchPaneId) window.dispatchEvent(new CustomEvent("maquina-terminal-action", { detail: { id: searchPaneId, action: "search-close" } }));
  };
  useEffect(() => {
    setTerminalQuery(""); setTerminalMatch(null);
    const focus = () => { terminalSearchRef.current?.focus(); terminalSearchRef.current?.select(); };
    const result = (event: Event) => { const detail = (event as CustomEvent<{ id: string; index: number; count: number }>).detail; if (detail.id === searchPaneId) setTerminalMatch({ index: detail.index, count: detail.count }); };
    window.addEventListener("maquina-terminal-search-focus", focus);
    window.addEventListener("maquina-terminal-search-result", result);
    return () => {
      if (searchPaneId) window.dispatchEvent(new CustomEvent("maquina-terminal-action", { detail: { id: searchPaneId, action: "search-query", query: "" } }));
      window.removeEventListener("maquina-terminal-search-focus", focus);
      window.removeEventListener("maquina-terminal-search-result", result);
    };
  }, [searchPaneId]);
  const settingsKeys = useShortcutLabel("openSettings");
  const workspaces = useWorkspacesApartFromPlaces();
  const detachedWorkspaceIds = useWorkspaceStore((s) => s.detachedWorkspaceIds);
  const detachWorkspace = useWorkspaceStore((s) => s.detachWorkspace);
  const reattachWorkspace = useWorkspaceStore((s) => s.reattachWorkspace);
  const syncDetachedWorkspaces = useWorkspaceStore((s) => s.syncDetachedWorkspaces);

  const isDetachedWindow =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).has("workspace");
  const detachedParam =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("workspace")
      : null;
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const setActiveWorkspace = useWorkspaceStore((s) => s.setActiveWorkspace);
  const createWorkspace = useWorkspaceStore((s) => s.createWorkspace);
  const workspaceTemplates = useWorkspaceStore((s) => s.templates);
  const renameWorkspace = useWorkspaceStore((s) => s.renameWorkspace);
  const updateWorkspaceIcon = useWorkspaceStore((s) => s.updateWorkspaceIcon);
  const reorderWorkspaces = useWorkspaceStore((s) => s.reorderWorkspaces);
  const deleteWorkspace = useWorkspaceStore((s) => s.deleteWorkspace);
  const updateWorkspaceRootPath = useWorkspaceStore(
    (s) => s.updateWorkspaceRootPath
  );
  const setLayoutMode = useWorkspaceStore((s) => s.setLayoutMode);
  const setTilingPreset = useWorkspaceStore((s) => s.setTilingPreset);
  const resetCurrentWorkspace = useWorkspaceStore(
    (s) => s.resetCurrentWorkspace
  );
  const setCommandPaletteOpen = useWorkspaceStore(
    (s) => s.setCommandPaletteOpen
  );

  const openSettings = useSettingsStore((s) => s.openSettings);
  const settingsOpen = useSettingsStore((s) => s.settingsModalOpen);
  const view = useViewStore((s) => s.view);
  const setView = useViewStore((s) => s.setView);
  const availableViews = useViewStore((s) => s.availableViews);
  const botsInstalled = availableViews.includes("bots");
  const botsWaiting = useTeamStore((s) => s.requests.length);
  const bots = view === "bots";
  const recordingActive = useRecorderStore((s) => s.recording !== null);
  const studioPhase = useStudioStore((s) => s.phase);

  // Terminal and Espacios each show only their own workspaces
  const viewKind = kindForView(view);
  const kindWorkspaces = workspaces.filter((w) => workspaceKind(w) === viewKind);
  const visibleWorkspaces = isDetachedWindow
    ? workspaces.filter((w) => w.id === (detachedParam || activeWorkspaceId))
    : kindWorkspaces.filter((w) => !detachedWorkspaceIds.includes(w.id));
  const renderedWorkspaces = visibleWorkspaces.length > 0 || !isDetachedWindow ? visibleWorkspaces : workspaces;
  /** Tab indices are local to the visible list; the store reorders the full list. */
  const reorderVisible = (fromIdx: number, toIdx: number) => {
    const state = useWorkspaceStore.getState();
    const tabs = state.workspaces.filter((w) => workspaceKind(w) === viewKind && !state.detachedWorkspaceIds.includes(w.id));
    const from = state.workspaces.indexOf(tabs[fromIdx]), to = state.workspaces.indexOf(tabs[toIdx]);
    if (from >= 0 && to >= 0) reorderWorkspaces(from, to);
  };

  const activeWs =
    workspaces.find((w) => w.id === activeWorkspaceId) || workspaces[0];
  const folderParts = splitFolderPath(activeWs.rootPath);

  // Create Workspace Modal state
  const [newWsModalOpen, setNewWsModalOpen] = useState(false);
  const [newWsAnchor, setNewWsAnchor] = useState<DOMRect | null>(null);
  const newWsBtnRef = useRef<HTMLButtonElement>(null);
  const centerBtnRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const chipWrapRef = useRef<HTMLDivElement>(null);
  // The folder chip is centred on the window, but only where that leaves it clear of the tabs and of the buttons
  // on the right: in a narrow window (a detached one, or Mosaico with its extra menu) it slides and shrinks instead
  // of drawing over "Pizarrón" or "Espacios".
  const [chipBox, setChipBox] = useState<{ left: number; maxWidth: number } | null>(null);
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const place = () => {
      const h = header.getBoundingClientRect();
      const spacer = spacerRef.current?.getBoundingClientRect();
      const tabs = tabsRef.current;
      const chip = chipWrapRef.current;
      if (!spacer || !chip) return;
      const leftLimit = (tabs && tabs.offsetParent ? tabs.getBoundingClientRect().right - h.left : 0) + 8;
      const rightLimit = spacer.right - h.left - 8;
      const maxWidth = Math.max(0, Math.min(420, rightLimit - leftLimit));
      const width = Math.min(chip.scrollWidth || chip.offsetWidth, maxWidth);
      const centred = h.width / 2 - width / 2;
      const left = Math.round(Math.min(Math.max(centred, leftLimit), rightLimit - width));
      setChipBox((prev) => (prev && prev.left === left && prev.maxWidth === maxWidth ? prev : { left, maxWidth }));
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(header);
    if (tabsRef.current) ro.observe(tabsRef.current);
    if (spacerRef.current) ro.observe(spacerRef.current);
    // el propio chip: al cambiar la carpeta (o su visibilidad con la vista) cambia su ancho
    if (chipWrapRef.current) ro.observe(chipWrapRef.current);
    return () => ro.disconnect();
    // [view]: al cambiar de vista cambia la visibilidad del chip; el resto de cambios de tamaño
    // los detecta el ResizeObserver, sin recrear el observer en cada render (TopBar re-renderiza
    // con cada movimiento de arrastre de una ventana).
  }, [view]);
  const [dirAnchor, setDirAnchor] = useState<DOMRect | null>(null);
  const newWsPopRef = useRef<HTMLDivElement>(null);
  const [newWsName, setNewWsName] = useState("");
  const [newWsTemplate, setNewWsTemplate] = useState("terminal");
  const [newWsIcon, setNewWsIcon] = useState<WorkspaceIconId>("terminal");
  const [newWsPath, setNewWsPath] = useState(activeWs.rootPath);

  // Edit Workspace (Name y Icon) Modal state
  const [editingWsId, setEditingWsId] = useState<string | null>(null);
  const [editWsName, setEditWsName] = useState("");
  const [editWsIcon, setEditWsIcon] = useState<WorkspaceIconId>("layers");
  const [editAnchor, setEditAnchor] = useState<DOMRect | null>(null);

  // Delete Workspace Confirmation Modal state
  const [deletingWsId, setDeletingWsId] = useState<string | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deletingError, setDeletingError] = useState("");
  const deletingTerminalCount = useTerminalViewStore((s) => s.stations.filter((station) => station.workspaceId === deletingWsId).reduce((count, station) => count + paneIds(station.layout).length, 0));
  useEffect(() => { setDeletingError(""); }, [deletingWsId]);
  const [deleteAnchor, setDeleteAnchor] = useState<DOMRect | null>(null);

  // Right-click Context Menu state for Workspace Tabs
  const [wsContextMenu, setWsContextMenu] = useState<{
    wsId: string;
    x: number;
    y: number;
    rect: DOMRect;
  } | null>(null);

  useEffect(() => {
    if (!wsContextMenu) return;
    const closeMenu = () => setWsContextMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setWsContextMenu(null);
    };
    window.addEventListener("mousedown", closeMenu);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", closeMenu);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [wsContextMenu]);

  // Mouse Drag-and-Drop Reorder state for Workspace Tabs
  const [draggingWsId, setDraggingWsId] = useState<string | null>(null);

  const handleTabMouseDown = (
    e: React.MouseEvent<HTMLDivElement>,
    wsId: string,
    initialIdx: number
  ) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest("button")) return;

    e.stopPropagation();
    e.preventDefault();

    const startX = e.clientX;
    const startY = e.clientY;
    let currentIdx = initialIdx;
    let moved = false;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!moved && (Math.abs(moveEvent.clientX - startX) > 4 || Math.abs(moveEvent.clientY - startY) > 4)) {
        moved = true;
        setDraggingWsId(wsId);
      }
      if (!moved) return;

      const isOutside =
        moveEvent.clientY < -15 ||
        moveEvent.clientY > 55 ||
        moveEvent.clientX < -15 ||
        moveEvent.clientX > window.innerWidth + 15;

      if (!isOutside) {
        const tabElements = Array.from(
          document.querySelectorAll<HTMLElement>("[data-ws-tab-index]")
        );
        for (let i = 0; i < tabElements.length; i++) {
          if (i === currentIdx) continue;
          const rect = tabElements[i].getBoundingClientRect();
          const midX = rect.left + rect.width / 2;

          if (i < currentIdx && moveEvent.clientX < midX) {
            reorderVisible(currentIdx, i);
            currentIdx = i;
            break;
          }
          if (i > currentIdx && moveEvent.clientX > midX) {
            reorderVisible(currentIdx, i);
            currentIdx = i;
            break;
          }
        }
      }
    };

    const onMouseUp = async (upEvent: MouseEvent) => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      setDraggingWsId(null);

      if (!moved) {
        setActiveWorkspace(wsId);
        return;
      }

      const isOutside =
        upEvent.clientY < -15 ||
        upEvent.clientY > 55 ||
        upEvent.clientX < -15 ||
        upEvent.clientX > window.innerWidth + 15;

      if (isOutside && !isDetachedWindow && renderedWorkspaces.length > 1) {
        await detachWorkspace(wsId, upEvent.screenX, upEvent.screenY);
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  // Directory Picker Modal state (for active workspace OR new workspace modal)
  const [dirPickerTarget, setDirPickerTarget] = useState<
    "active-ws" | "new-ws" | null
  >(null);

  const [isMaximized, setIsMaximized] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetAnchor, setResetAnchor] = useState<DOMRect | null>(null);

  useEffect(() => {
    let mounted = true;
    const syncMax = async () => {
      const m = await isAppWindowMaximized();
      if (mounted) setIsMaximized(m);
    };
    syncMax();
    void syncDetachedWorkspaces();
    window.addEventListener("resize", syncMax);
    return () => {
      mounted = false;
      window.removeEventListener("resize", syncMax);
    };
  }, []);

  const handleHeaderDragMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (!e.currentTarget.contains(target)) return;
    if (
      target.closest(
        "button, input, select, a, form, [data-no-drag='true']"
      )
    ) {
      return;
    }
    e.preventDefault();
    if (e.detail === 2) {
      toggleMaximizeAppWindow().then(setIsMaximized);
    } else {
      startDraggingAppWindow();
    }
  };

  useEffect(() => {
    if (!newWsModalOpen) return;
    const onDown = (e: MouseEvent) => {
      if (dirPickerTarget !== null) return;
      const target = e.target as Node;
      if (newWsPopRef.current?.contains(target) || newWsBtnRef.current?.contains(target)) return;
      setNewWsModalOpen(false);
    };
    const onResize = () => setNewWsModalOpen(false);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [newWsModalOpen, dirPickerTarget]);

  const handleCreateWs = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWsName.trim()) return;
    createWorkspace(
      newWsName.trim(),
      newWsPath.trim(),
      newWsIcon,
      { empty: view === "terminal", kind: viewKind, templateId: newWsTemplate }
    );
    setNewWsName("");
    setNewWsModalOpen(false);
  };

  const openEditWorkspaceModal = (
    wsId: string,
    currentName: string,
    currentIcon: WorkspaceIconId | undefined,
    anchor: DOMRect
  ) => {
    setEditAnchor(anchor);
    setEditingWsId(wsId);
    setEditWsName(currentName);
    setEditWsIcon(currentIcon || "layers");
  };

  const handleSaveEditWorkspace = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingWsId) return;
    if (editWsName.trim()) {
      renameWorkspace(editingWsId, editWsName.trim());
    }
    updateWorkspaceIcon(editingWsId, editWsIcon);
    setEditingWsId(null);
  };

  const iconPicker = (value: WorkspaceIconId, onPick: (id: WorkspaceIconId) => void) => <IconPicker value={value} onPick={onPick} />;

  const tabsSegRef = useRef<HTMLDivElement>(null);
  const viewSegRef = useRef<HTMLElement>(null);
  const layoutSegRef = useRef<HTMLDivElement>(null);
  const tabsThumb = useSlidingThumb(tabsSegRef, `${activeWs.id}|${renderedWorkspaces.map((w) => `${w.id}:${w.name}:${w.icon}`).join(",")}`);
  const viewThumb = useSlidingThumb(viewSegRef, view);
  const viewUnfold = useUnfold(viewSegRef);
  const layoutUnfold = useUnfold(layoutSegRef);
  const layoutThumb = useSlidingThumb(layoutSegRef, `${view}|${activeWs.layoutMode}`);

  const iconBtn =
    "h-8 w-8 rounded-lg flex items-center justify-center text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[color-mix(in_srgb,var(--foreground)_8%,transparent)] hover:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tint)_42%,transparent)] cursor-pointer transition";

  return (
    <>
      <header
        ref={headerRef}
        onMouseDown={handleHeaderDragMouseDown}
        className="glass app-topbar relative h-12 pl-2.5 pr-0 border-b border-neutral-800 flex items-center justify-between gap-2 select-none z-50"
      >
        {!isDetachedWindow && <TopBarPixelClock />}
        {/* Workspace tabs: Chrome-style detachable tabs, drag outside to pop out window, drop back to merge */}
        <div
          onDragOver={(e) => {
            if (
              e.dataTransfer.types.includes("application/x-maquina-workspace") ||
              e.dataTransfer.types.includes("text/plain")
            ) {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
            }
          }}
          onDrop={async (e) => {
            e.preventDefault();
            const wsId =
              e.dataTransfer.getData("application/x-maquina-workspace") ||
              e.dataTransfer.getData("text/plain").replace("maquina-workspace:", "");
            if (wsId) {
              await reattachWorkspace(wsId);
            }
          }}
          ref={tabsRef}
          className={`flex items-center gap-0.5 min-w-0 overflow-hidden no-scrollbar ${bots || (view === "terminal" && !isDetachedWindow) ? "hidden" : ""}`}
        >
          {isDetachedWindow ? (
            <div className="flex items-center gap-1 shrink-0">
              <div
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData("application/x-maquina-workspace", activeWs.id);
                  e.dataTransfer.setData("text/plain", "maquina-workspace:" + activeWs.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
                className="flex items-center gap-1.5 h-7 px-3 rounded-lg text-xs font-medium bg-[var(--card)] text-[var(--foreground)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tint)_45%,var(--border))] cursor-grab active:cursor-grabbing"
                title="Arrástrala a la ventana principal para devolverla"
              >
                {renderWorkspaceIcon(activeWs.icon, "w-3.5 h-3.5 shrink-0")}
                <span className="truncate max-w-[150px]">{activeWs.name}</span>
              </div>

              <button
                type="button"
                data-no-drag="true"
                onClick={() => reattachWorkspace(activeWs.id)}
                className="flex items-center gap-1.5 h-7 px-3 rounded-full text-xs font-medium btn-tint-soft shrink-0 cursor-pointer"
                title="Devolver a la ventana principal"
                aria-label="Devolver a la ventana principal"
              >
                <Minimize2 className="w-3.5 h-3.5" />
                <span>Reacoplar</span>
              </button>
            </div>
          ) : (
            <>
              <div ref={tabsSegRef} className={renderedWorkspaces.length > 1 ? "seg min-w-0 shrink overflow-hidden" : "relative flex min-w-0 shrink overflow-hidden items-center"}>
              {renderedWorkspaces.length > 1 && <span className="seg-thumb" style={tabsThumb} aria-hidden="true" />}
              {renderedWorkspaces.map((ws, idx) => {
                const isActive = ws.id === activeWs.id;
                const isDraggingThis = draggingWsId === ws.id;

                return (
                  <div
                    key={ws.id}
                    data-no-drag="true"
                    data-ws-tab-index={idx}
                    draggable={renderedWorkspaces.length > 1}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("application/x-maquina-workspace", ws.id);
                      e.dataTransfer.setData("text/plain", "maquina-workspace:" + ws.id);
                      e.dataTransfer.effectAllowed = "move";
                    }}
                    onDragEnd={async (e) => {
                      const isOutside =
                        e.screenX < window.screenX - 10 ||
                        e.screenX > window.screenX + window.outerWidth + 10 ||
                        e.screenY < window.screenY - 10 ||
                        e.screenY > window.screenY + window.outerHeight + 10 ||
                        e.clientY > 60 ||
                        e.clientY < -10;
                      if (isOutside && renderedWorkspaces.length > 1) {
                        await detachWorkspace(ws.id, e.screenX, e.screenY);
                      }
                    }}
                    onMouseDown={(e) => handleTabMouseDown(e, ws.id, idx)}
                    onDoubleClick={(e) =>
                      openEditWorkspaceModal(ws.id, ws.name, ws.icon, e.currentTarget.getBoundingClientRect())
                    }
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      setWsContextMenu({
                        wsId: ws.id,
                        x: Math.min(rect.left, window.innerWidth - 200),
                        y: rect.bottom + 6,
                        rect,
                      });
                    }}
                    title="Arrastra fuera para desacoplar en nueva ventana · Clic derecho para opciones"
                    data-active={isActive}
                    className={`relative z-[1] flex items-center gap-1.5 h-7 px-3 rounded-[7px] text-xs font-medium min-w-0 shrink overflow-hidden transition select-none ${
                      isDraggingThis
                        ? "cursor-grabbing bg-[var(--card)] text-[var(--foreground)] shadow-lg z-20 scale-[0.98]"
                        : "cursor-pointer"
                    } ${
                      isActive
                        ? `text-[var(--foreground)] ${renderedWorkspaces.length > 1 ? "" : "shadow-[inset_0_0_0_1.5px_var(--tint)]"}`
                        : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                    }`}
                  >
                    {renderWorkspaceIcon(ws.icon, `w-3.5 h-3.5 shrink-0 ${isActive ? "" : "opacity-70"}`)}
                    <span className="truncate min-w-0 max-w-[clamp(104px,16vw,184px)]">{ws.name}</span>
                  </div>
                );
              })}
              </div>

              {/* Detached workspaces indicator tags */}
              {detachedWorkspaceIds.filter((dId) => workspaceKind(workspaces.find((w) => w.id === dId)) === viewKind).map((dId) => {
                const dWs = workspaces.find((w) => w.id === dId);
                if (!dWs) return null;
                return (
                  <button
                    key={dId}
                    type="button"
                    data-no-drag="true"
                    onClick={() => reattachWorkspace(dId)}
                    className="flex items-center gap-1.5 h-7 px-3 rounded-full text-xs border border-dashed border-[var(--border)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:border-[var(--tint)] shrink-0 cursor-pointer"
                    title={`“${dWs.name}” está en otra ventana · Clic para traerlo aquí`}
                  >
                    {renderWorkspaceIcon(dWs.icon, "w-3.5 h-3.5 shrink-0 opacity-70")}
                    <span className="truncate max-w-[110px]">{dWs.name}</span>
                    <ExternalLink className="w-3 h-3 shrink-0 opacity-60" />
                  </button>
                );
              })}

              <button
                ref={newWsBtnRef}
                data-no-drag="true"
                onClick={() => {
                  if (newWsModalOpen) {
                    setNewWsModalOpen(false);
                    return;
                  }
                  setNewWsPath(activeWs.rootPath);
                  setNewWsIcon("terminal");
                  setNewWsName("");
                  setNewWsTemplate("terminal");
                  setNewWsAnchor(newWsBtnRef.current?.getBoundingClientRect() ?? null);
                  setNewWsModalOpen(true);
                }}
                className={`${iconBtn} !rounded-full ml-1 shrink-0 ${newWsModalOpen ? "!bg-[var(--tint-soft)] !text-[var(--tint)]" : ""}`}
                title={t("Nuevo espacio")}
                aria-label={t("Nuevo espacio")}
                aria-expanded={newWsModalOpen}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </>
          )}
        </div>

        {/* Project folder: centred on the window itself, not on the space left between the two clusters */}
        <div
          ref={chipWrapRef}
          title="Arrastra para mover la ventana · Doble clic para maximizar"
          style={chipBox ? { left: chipBox.left, maxWidth: chipBox.maxWidth } : undefined}
          className={`pointer-events-none absolute inset-y-0 flex items-center justify-center ${
            chipBox ? "" : "left-1/2 -translate-x-1/2 max-w-[min(34vw,420px)]"
          } ${bots || view === "terminal" || (chipBox && chipBox.maxWidth < 90) ? "hidden" : ""}`}
        >
          <button
            ref={centerBtnRef}
            data-no-drag="true"
            aria-expanded={dirPickerTarget === "active-ws"}
            onClick={() => {
              if (dirPickerTarget === "active-ws") {
                setDirPickerTarget(null);
                return;
              }
              setDirAnchor(centerBtnRef.current?.getBoundingClientRect() ?? null);
              setDirPickerTarget("active-ws");
            }}
            className={`pointer-events-auto group h-8 pl-3 pr-2.5 rounded-full text-xs flex items-center gap-2 cursor-pointer min-w-0 ${
              dirPickerTarget === "active-ws"
                ? "bg-[var(--card)] text-[var(--foreground)] shadow-[0_0_0_3px_var(--tint-soft),0_0_0_1px_var(--tint)]"
                : "btn-soft text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tint)_42%,transparent)]"
            }`}
            title={`${activeWs.rootPath}\nCambiar la carpeta del proyecto`}
          >
            <FolderOpen className="w-3.5 h-3.5 shrink-0 text-[var(--muted-foreground)] group-hover:text-[var(--foreground)]" />
            <span className="flex items-baseline min-w-0">
              {folderParts.parent && (
                <span className="truncate text-[var(--muted-foreground)] opacity-75 font-mono text-[11px] min-w-0">{folderParts.parent}</span>
              )}
              <span className="shrink-0 max-w-[16ch] truncate font-medium text-[var(--foreground)]">{folderParts.name}</span>
            </span>
            <ChevronDown
              className={`w-3 h-3 shrink-0 text-[var(--muted-foreground)] group-hover:text-[var(--foreground)] transition-transform duration-300 ${
                dirPickerTarget === "active-ws" ? "rotate-180" : ""
              }`}
            />
          </button>
        </div>

        <div ref={spacerRef} className="flex-1" aria-hidden="true" />

        {!isDetachedWindow && botsInstalled && <BotQuickAccess />}
        {!isDetachedWindow && <NotificationInbox />}

        {/* Workspace or bots: what fills the window. Collapsed to the active view; hover or keyboard focus reveals the rest.
            With a single component installed there is nothing to switch to, so it is not shown. */}
        {!isDetachedWindow && availableViews.length > 1 && (
          <nav
            ref={viewSegRef}
            data-no-drag="true"
            aria-label={t("Navegación principal")}
            className="seg view-switch shrink-0"
            {...viewUnfold.props}
          >
            <span className="seg-thumb" style={viewThumb} aria-hidden="true" />
            {botsInstalled && !bots && botsWaiting > 0 && (
              <span aria-hidden="true" className="view-switch-dot absolute right-0.5 top-0.5 z-[2] h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
            )}
            {(() => {
              const items = ([
                { value: "terminal", text: t("Terminal"), Icon: Terminal },
                { value: "workspace", text: t("Espacios"), Icon: LayoutDashboard },
                { value: "bots", text: t("Bots"), Icon: MessagesSquare },
              ] as const).filter(({ value }) => availableViews.includes(value));
              const activeIdx = Math.max(0, items.findIndex((i) => i.value === view));
              return items.map(({ value, text, Icon }, idx) => (
              <button
                key={value}
                type="button"
                aria-pressed={view === value}
                aria-expanded={view === value ? viewUnfold.open : undefined}
                tabIndex={view === value || viewUnfold.open ? undefined : -1}
                onClick={() => { if (viewUnfold.pick(view === value)) setView(value); }}
                aria-label={text}
                // --dir: which side of the active view it unfolds to
                style={{ "--dir": Math.sign(idx - activeIdx) } as React.CSSProperties}
                className="view-switch-btn relative h-7 px-3 text-xs font-medium flex items-center cursor-pointer"
              >
                <span className="view-switch-inner flex items-center gap-1.5">
                  <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden xl:inline">{text}</span>
                </span>
                {value === "bots" && !bots && botsWaiting > 0 && (
                  <span aria-label={t("Un bot te espera")} className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
                )}
              </button>
              ));
            })()}
          </nav>
        )}

        <div className="flex items-center gap-1 shrink-0 h-full" data-no-drag="true">
          {!bots && <WorkspaceActions key={activeWs.id} workspace={activeWs} view={view} detached={isDetachedWindow} buttonClass={iconBtn} />}
          {/* board layout: folds to the active one and unfolds on hover, like the view switch */}
          {view === "workspace" && <div ref={layoutSegRef} role="group" aria-label={t("Distribución del espacio")} className="seg view-switch" {...layoutUnfold.props}>
            <span className="seg-thumb" style={layoutThumb} aria-hidden="true" />
            {(() => {
              const items = [
                { mode: "canvas", label: "Pizarrón", hint: "Pizarrón infinito con zoom y paneo libres", Icon: LayoutDashboard },
                { mode: "tiling", label: "Mosaico", hint: "Las ventanas se reparten solas en una cuadrícula", Icon: Grid },
              ] as const;
              const activeIdx = Math.max(0, items.findIndex((i) => i.mode === activeWs.layoutMode));
              return items.map(({ mode, label, hint, Icon }, idx) => (
              <button
                key={mode}
                type="button"
                onClick={() => { if (layoutUnfold.pick(activeWs.layoutMode === mode)) setLayoutMode(mode); }}
                aria-label={label}
                aria-description={hint}
                aria-pressed={activeWs.layoutMode === mode}
                aria-expanded={activeWs.layoutMode === mode ? layoutUnfold.open : undefined}
                tabIndex={activeWs.layoutMode === mode || layoutUnfold.open ? undefined : -1}
                style={{ "--dir": Math.sign(idx - activeIdx) } as React.CSSProperties}
                className="view-switch-btn h-7 px-2.5 text-xs font-medium flex items-center cursor-pointer"
              >
                <span className="view-switch-inner flex items-center gap-1.5">
                  <Icon aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden lg:inline">{label}</span>
                </span>
              </button>
              ));
            })()}
          </div>}

          {view === "workspace" && activeWs.layoutMode === "tiling" && (
            <Select
              value={activeWs.tilingPreset}
              onChange={(e) => setTilingPreset(e.target.value as TilingPreset)}
              className="h-8 btn-soft rounded-lg px-2.5 text-xs font-medium text-[var(--foreground)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tint)_32%,var(--border))] focus:outline-none cursor-pointer"
              aria-label="Distribución del mosaico"
            >
              <option value="grid-2x2">Automático</option>
              <option value="split-h">2 columnas</option>
              <option value="ide-3pane">3 columnas</option>
              <option value="split-v">Filas</option>
              <option value="focus-left">Principal + lateral</option>
            </Select>
          )}

          {recordingActive && (
            <button
              onClick={() => useUiStore.getState().setPanel("recorder", true)}
              className="h-7 px-3 rounded-full flex items-center gap-1.5 text-xs font-medium text-red-400 bg-red-500/10 hover:bg-red-500/20 cursor-pointer"
              title="Grabando la sesión: abrir la grabadora"
            >
              <span className="h-2 w-2 rounded-full bg-red-500 animate-pulse" />
              <span className="hidden md:inline">REC</span>
            </button>
          )}


          {view === "terminal" ? <div className="topbar-search flex items-center gap-1.5 h-8 px-2.5 rounded-lg">
            <Search className="w-3.5 h-3.5 shrink-0" />
            <input ref={terminalSearchRef} value={terminalQuery} disabled={!searchPaneId} aria-label="Buscar en la salida" placeholder="Buscar" title={`Buscar en la salida (${terminalSearchKeys})`} className="w-28 md:w-44 min-w-0 bg-transparent text-xs text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] focus:outline-none"
              onChange={(event) => { setTerminalQuery(event.target.value); findInTerminal(event.target.value, false, true); }}
              onKeyDown={(event) => { event.stopPropagation(); if (event.key === "Enter") { event.preventDefault(); findInTerminal(terminalQuery, event.shiftKey); } else if (event.key === "Escape") { event.preventDefault(); clearTerminalSearch(); } }} />
            {terminalQuery ? <>
              <span role="status" className="text-xs whitespace-nowrap">{terminalMatch ? `${terminalMatch.index + 1}/${terminalMatch.count}` : ""}</span>
              <button type="button" aria-label="Coincidencia anterior" title="Coincidencia anterior" className="text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer" onClick={() => findInTerminal(terminalQuery, true)}>↑</button>
              <button type="button" aria-label="Coincidencia siguiente" title="Coincidencia siguiente" className="text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer" onClick={() => findInTerminal(terminalQuery)}>↓</button>
              <button type="button" aria-label="Cerrar búsqueda" title="Cerrar búsqueda" className="text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer" onClick={clearTerminalSearch}>×</button>
            </> : <span className="kbd hidden lg:inline-flex">{terminalSearchKeys}</span>}
          </div> : <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            className="topbar-search h-8 pl-2.5 pr-1.5 rounded-lg text-xs flex items-center gap-2 cursor-pointer md:min-w-[172px]"
            title={`Buscar acciones (${paletteKeys})`}
          >
            <Search className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden md:inline flex-1 text-left">Buscar</span>
            <span className="kbd hidden md:inline-flex">{paletteKeys}</span>
          </button>}

          {studio.available() && <button
            type="button"
            data-studio-record-button="true"
            onClick={() => {
              const state = useStudioStore.getState();
              if (state.phase === "idle") state.setPopover(!state.popoverOpen);
              else if (state.phase !== "saving") void state.stop();
            }}
            className={`${iconBtn} ${studioPhase === "recording" || studioPhase === "paused" ? "!text-red-400" : ""}`}
            title={t(studioPhase === "recording" || studioPhase === "paused" ? "Detener la grabación" : studioPhase === "saving" ? "Guardando…" : "Grabar pantalla")}
            aria-label={t(studioPhase === "recording" || studioPhase === "paused" ? "Detener la grabación" : studioPhase === "saving" ? "Guardando…" : "Grabar pantalla")}
          >
            {studioPhase === "saving" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : studioPhase === "recording" || studioPhase === "paused" ? <Square className="w-3.5 h-3.5 fill-current" /> : <Video className="w-3.5 h-3.5" />}
          </button>}

          <button
            onClick={() => openSettings()}
            aria-pressed={settingsOpen}
            className={`${iconBtn} ${settingsOpen ? "!text-[var(--tint)] bg-[var(--tint-soft)]" : ""}`}
            title={`Ajustes (${settingsKeys})`}
            aria-label="Ajustes"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={(e) => {
              setResetAnchor(e.currentTarget.getBoundingClientRect());
              setConfirmReset(true);
            }}
            className={`${iconBtn} ${bots ? "hidden" : ""}`}
            title="Restablecer la disposición de este workspace"
            aria-label="Restablecer disposición"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>

          {/* Frameless window controls */}
          <div className="flex items-center h-full ml-1">
            <button
              onClick={() => minimizeAppWindow()}
              data-no-press="" className="h-full w-12 flex items-center justify-center text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[color-mix(in_srgb,var(--foreground)_8%,transparent)] cursor-pointer"
              title="Minimizar"
              aria-label="Minimizar"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={async () => {
                const next = await toggleMaximizeAppWindow();
                setIsMaximized(next);
              }}
              data-no-press="" className="h-full w-12 flex items-center justify-center text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[color-mix(in_srgb,var(--foreground)_8%,transparent)] cursor-pointer"
              title={isMaximized ? "Restaurar" : "Maximizar"}
              aria-label={isMaximized ? "Restaurar" : "Maximizar"}
            >
              {isMaximized ? <Copy className="w-3 h-3 rotate-180" /> : <Square className="w-3 h-3" />}
            </button>

            <button
              onClick={async () => {
                if (isDetachedWindow && detachedParam) {
                  await reattachWorkspace(detachedParam);
                } else {
                  await closeAppWindow();
                }
              }}
              data-no-press="" className="h-full w-12 flex items-center justify-center text-[var(--muted-foreground)] hover:bg-red-600 hover:text-white cursor-pointer"
              title="Cerrar"
              aria-label="Cerrar"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <DirectoryPickerModal
        open={dirPickerTarget !== null && (view !== "terminal" || dirPickerTarget === "new-ws")}
        initialPath={dirPickerTarget === "new-ws" ? newWsPath : activeWs.rootPath}
        anchor={dirAnchor}
        placement={dirPickerTarget === "new-ws" ? "right" : "below"}
        ignoreEl={dirPickerTarget === "active-ws" ? centerBtnRef.current : null}
        onSelect={(selectedPath) => {
          if (dirPickerTarget === "new-ws") {
            setNewWsPath(selectedPath);
          } else {
            updateWorkspaceRootPath(selectedPath);
          }
        }}
        onClose={() => setDirPickerTarget(null)}
      />

      {/* Workspace tab context menu */}
      {wsContextMenu &&
        (() => {
          const targetWs = workspaces.find((w) => w.id === wsContextMenu.wsId);
          if (!targetWs) return null;
          return (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              style={{ left: wsContextMenu.x, top: wsContextMenu.y }}
              className="surface-enter fixed z-[1200] w-48 rounded-lg bg-neutral-950 border border-neutral-800 p-1 shadow-2xl text-xs select-none"
            >
              {!isDetachedWindow && renderedWorkspaces.length > 1 && (
                <button
                  type="button"
                  onClick={async () => {
                    const wsId = targetWs.id;
                    setWsContextMenu(null);
                    await detachWorkspace(wsId);
                  }}
                  className="w-full flex items-center gap-2 h-7 px-2 rounded-md text-neutral-200 hover:bg-neutral-900 cursor-pointer text-left"
                >
                  <ExternalLink className="w-3.5 h-3.5 text-neutral-500" />
                  <span>Abrir en otra ventana</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  openEditWorkspaceModal(targetWs.id, targetWs.name, targetWs.icon, wsContextMenu.rect);
                  setWsContextMenu(null);
                }}
                className="w-full flex items-center gap-2 h-7 px-2 rounded-md text-neutral-200 hover:bg-neutral-900 cursor-pointer text-left"
              >
                <Pencil className="w-3.5 h-3.5 text-neutral-500" />
                <span>Renombrar y cambiar icono</span>
              </button>

              {workspaces.filter((w) => workspaceKind(w) === workspaceKind(targetWs)).length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    setDeleteAnchor(wsContextMenu.rect);
                    setDeletingWsId(targetWs.id);
                    setWsContextMenu(null);
                  }}
                  className="w-full flex items-center gap-2 h-7 px-2 rounded-md text-red-400 hover:bg-red-500/10 cursor-pointer text-left"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Eliminar</span>
                </button>
              )}
            </div>
          );
        })()}

      {confirmReset && (
        <AnchoredPopover
          anchor={resetAnchor}
          label="Restablecer disposición"
          width={290}
          onClose={() => setConfirmReset(false)}
        >
          <div className="space-y-1">
            <h4 className="text-[13px] font-medium text-white">Restablecer disposición</h4>
            <p className="text-xs text-neutral-400 leading-relaxed">{`Las ventanas de “${activeWs.name}” volverán a la disposición inicial y se cerrarán las sesiones de terminal abiertas.`}</p>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setConfirmReset(false)}>
              Cancelar
            </Button>
            <Button
              size="sm"
              variant="danger"
              autoFocus
              onClick={() => {
                resetCurrentWorkspace();
                setConfirmReset(false);
              }}
            >
              Restablecer
            </Button>
          </div>
        </AnchoredPopover>
      )}

      {deletingWsId && (
        <AnchoredPopover
          anchor={deleteAnchor}
          label="Eliminar workspace"
          width={290}
          onClose={() => { if (!deletingBusy) setDeletingWsId(null); }}
        >
          <div className="space-y-1">
            <h4 className="text-[13px] font-medium text-white">Eliminar workspace</h4>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Se eliminará{" "}
              <span className="text-white">“{workspaces.find((w) => w.id === deletingWsId)?.name || "Workspace"}”</span>{" "}
              junto con sus terminales y ventanas. No se puede deshacer.
            </p>
            {deletingTerminalCount > 0 && <p className="text-xs" style={{ color: "var(--muted-foreground)" }}>{t(deletingTerminalCount === 1 ? "Se terminará {count} sesión del modo terminal." : "Se terminarán {count} sesiones del modo terminal.", { count: deletingTerminalCount })}</p>}
            {deletingError && <p role="alert" className="text-xs" style={{ color: "var(--destructive)" }}>{deletingError}</p>}
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" disabled={deletingBusy} onClick={() => setDeletingWsId(null)}>
              Cancelar
            </Button>
            <Button
              size="sm"
              variant="danger"
              autoFocus
              disabled={deletingBusy}
              onClick={async () => {
                if (deletingBusy) return;
                setDeletingBusy(true); setDeletingError("");
                try { await deleteWorkspace(deletingWsId); setDeletingWsId(null); }
                catch (error) { setDeletingError(String(error)); }
                finally { setDeletingBusy(false); }
              }}
            >
              {deletingBusy ? t("Eliminando…") : "Eliminar"}
            </Button>
          </div>
        </AnchoredPopover>
      )}

      {editingWsId && (
        <AnchoredPopover
          anchor={editAnchor}
          label="Editar workspace"
          onClose={() => setEditingWsId(null)}
          onSubmit={handleSaveEditWorkspace}
        >
          <div className="flex items-center gap-2">
            <span className="w-8 h-8 rounded-md bg-neutral-900 border border-neutral-800 flex items-center justify-center text-neutral-200 shrink-0">
              {renderWorkspaceIcon(editWsIcon, "w-4 h-4")}
            </span>
            <TextInput
              value={editWsName}
              onChange={(e) => setEditWsName(e.target.value)}
              placeholder="Nombre del workspace"
              aria-label="Nombre del workspace"
              className="h-8"
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
            />
          </div>

          {iconPicker(editWsIcon, setEditWsIcon)}

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span className="text-[11px] text-neutral-600 flex items-center gap-1.5">
              <span className="kbd">↵</span> guardar
            </span>
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="ghost" onClick={() => setEditingWsId(null)}>
                Cancelar
              </Button>
              <Button size="sm" type="submit" variant="primary" disabled={!editWsName.trim()}>
                Guardar
              </Button>
            </div>
          </div>
        </AnchoredPopover>
      )}

      {newWsModalOpen &&
        newWsAnchor &&
        createPortal(
          <div
            ref={newWsPopRef}
            role="dialog"
            aria-label={t("Nuevo espacio")}
            onMouseDown={(e) => e.stopPropagation()}
            style={{
              left: Math.max(8, Math.min(newWsAnchor.left - 6, window.innerWidth - 316)),
              top: newWsAnchor.bottom + 8,
              transformOrigin: "top left",
            }}
            className="surface-enter fixed z-[1200] w-[308px] rounded-xl bg-neutral-950 border border-neutral-800 shadow-2xl select-none"
          >
            {/* caret pointing at the + button */}
            <span
              aria-hidden="true"
              style={{ left: Math.max(14, Math.min(newWsAnchor.left + newWsAnchor.width / 2 - Math.max(8, Math.min(newWsAnchor.left - 6, window.innerWidth - 316)) - 5, 290)) }}
              className="absolute -top-[5px] w-2.5 h-2.5 rotate-45 bg-neutral-950 border-l border-t border-neutral-800"
            />

            <form
              onSubmit={handleCreateWs}
              className="relative p-3 space-y-3"
              onKeyDown={(e) => {
                if (e.key === "Escape" && dirPickerTarget === null) {
                  e.stopPropagation();
                  setNewWsModalOpen(false);
                }
              }}
            >
              <div className="flex items-center gap-2">
                <span className="w-8 h-8 rounded-md bg-neutral-900 border border-neutral-800 flex items-center justify-center text-neutral-200 shrink-0">
                  {renderWorkspaceIcon(newWsIcon, "w-4 h-4")}
                </span>
                <TextInput
                  value={newWsName}
                  onChange={(e) => setNewWsName(e.target.value)}
                  placeholder={t("Nombre del espacio")}
                  aria-label={t("Nombre del espacio")}
                  className="h-8"
                  autoFocus
                />
              </div>

              {view === "terminal" && <p className="text-xs" style={{ color: "var(--muted-foreground)" }}>{t("Crea el espacio y después añade sus terminales.")}</p>}
              {view === "workspace" && (
                <label className="block space-y-1.5 text-xs text-[var(--foreground)]">
                  <span>{t("Plantilla")}</span>
                  <select
                    aria-label={t("Plantilla")} value={newWsTemplate}
                    onChange={(event) => setNewWsTemplate(event.target.value)}
                    className="block h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--popover)] px-2 focus-visible:outline-[var(--tint)]"
                  >
                    {BUILTIN_WORKSPACE_TEMPLATES.map((item) => <option value={item.id} key={item.id}>{t(item.name)}</option>)}
                    {!!workspaceTemplates.length && <optgroup label={t("Mis plantillas")}>
                      {workspaceTemplates.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
                    </optgroup>}
                  </select>
                  <span className="block text-[11px] text-[var(--muted-foreground)]">
                    {t(BUILTIN_WORKSPACE_TEMPLATES.find((item) => item.id === newWsTemplate)?.summary ?? "Reutiliza las ventanas y las vistas de otro espacio.")}
                  </span>
                </label>
              )}
              {iconPicker(newWsIcon, setNewWsIcon)}

              <button
                type="button"
                onClick={() => {
                  setDirAnchor(newWsPopRef.current?.getBoundingClientRect() ?? null);
                  setDirPickerTarget("new-ws");
                }}
                className="w-full h-9 px-2.5 rounded-md bg-black border border-neutral-800 hover:border-neutral-600 flex items-center gap-2 text-left cursor-pointer group"
                title="Elegir la carpeta del proyecto"
              >
                <FolderOpen className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
                <span className="flex-1 min-w-0 truncate font-mono text-[11px] text-neutral-300">{newWsPath}</span>
                <span className="text-[11px] text-neutral-500 group-hover:text-white shrink-0">Cambiar</span>
              </button>

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="text-[11px] text-neutral-600 flex items-center gap-1.5">
                  <span className="kbd">↵</span> crear
                </span>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => setNewWsModalOpen(false)}>
                    Cancelar
                  </Button>
                  <Button size="sm" type="submit" variant="primary" disabled={!newWsName.trim()}>
                    Crear
                  </Button>
                </div>
              </div>
            </form>
          </div>,
          document.body
        )}
    </>
  );
};
