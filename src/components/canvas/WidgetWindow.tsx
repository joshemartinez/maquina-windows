import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  SquareTerminal,
  FolderOpen,
  Globe,
  GitBranch,
  Bot,
  Workflow,
  NotebookPen,
  Puzzle,
  Maximize2,
  Minimize2,
  X,
  Link2,
  GripHorizontal,
  Pin,
  Droplets,
  MoreHorizontal,
  Columns2 as Columns,
  Check,
  ArrowUpLeft,
  Crosshair,
} from "lucide-react";
import {
  LayoutMode,
  WidgetType,
  WorkspaceNode,
} from "../../types/workspace";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { TerminalWidget } from "../widgets/TerminalWidget";
import { FileManagerWidget } from "../widgets/FileManagerWidget";
import { BrowserWidget } from "../widgets/BrowserWidget";
import { GitWidget } from "../widgets/GitWidget";
import { AiAgentWidget } from "../widgets/AiAgentWidget";
import { FlowchartWidget } from "../widgets/FlowchartWidget";
import { NotesSnippetsWidget } from "../widgets/NotesSnippetsWidget";
import { MacroPadWidget } from "../widgets/MacroPadWidget";
import { ScreenMirrorWidget } from "../widgets/ScreenMirrorWidget";
import { AndroidAppsWidget } from "../widgets/AndroidAppsWidget";
import { AppImageWidget } from "../widgets/AppImageWidget";
import { AppImageIcon } from "../widgets/AppImageIcon";
import { PluginWidget } from "../widgets/PluginWidget";
import { snapMove, snapResize, useSnapStore, type Box } from "../../lib/snap";
import { useResizeHold } from "../../lib/resizeHold";
import { PACK } from "../widgets/pack/catalog";
import { ClockWidget } from "../widgets/pack/ClockWidget";
import { CalendarWidget } from "../widgets/pack/CalendarWidget";
import { QuotaWidget } from "../widgets/pack/QuotaWidget";
import { TasksWidget } from "../widgets/pack/TasksWidget";
import { SystemWidget } from "../widgets/pack/SystemWidget";
import { PortsWidget } from "../widgets/pack/PortsWidget";
import { ToolboxWidget } from "../widgets/pack/ToolboxWidget";
import { LauncherWidget } from "../widgets/pack/LauncherWidget";
import { AnchoredPopover } from "../ui/kit";

interface Props {
  node: WorkspaceNode;
  layoutMode: LayoutMode;
  zoom: number;
  workspaceRoot: string;
}

export function renderWidgetIcon(type: WidgetType, className: string) {
  switch (type) {
    case "terminal":
      return <SquareTerminal className={className} />;
    case "files":
      return <FolderOpen className={className} />;
    case "browser":
      return <Globe className={className} />;
    case "git":
      return <GitBranch className={className} />;
    case "ai-agent":
      return <Bot className={className} />;
    case "flowchart":
      return <Workflow className={className} />;
    case "notes":
      return <NotebookPen className={className} />;
    case "plugin":
      return <Puzzle className={className} />;
    default: {
      const entry = PACK.find((w) => w.type === type);
      return entry ? <entry.icon className={className} /> : <Puzzle className={className} />;
    }
  }
}

/** The other windows of the board that a moving or resized one can snap to */
function snapTargets(selfId: string): Box[] {
  return useWorkspaceStore
    .getState()
    .getActiveWorkspace()
    .nodes.filter((n) => n.id !== selfId && !n.minimized && !n.maximized)
    .map((n) => ({ x: n.x, y: n.y, w: n.width, h: n.height }));
}

// memo: al arrastrar/redimensionar una ventana, updateNode crea un objeto nuevo solo para esa
// ventana y conserva la identidad de las demás; con memo, el resto de ventanas (y sus widgets
// internos: terminales, browsers, notas...) dejan de re-renderizarse en cada movimiento del mouse.
function WidgetWindowBase({
  node,
  layoutMode,
  zoom,
  workspaceRoot,
}: Props) {
  const updateNode = useWorkspaceStore((s) => s.updateNode);
  const reorderNodes = useWorkspaceStore((s) => s.reorderNodes);
  const removeNode = useWorkspaceStore((s) => s.removeNode);
  const focusNode = useWorkspaceStore((s) => s.focusNode);
  const linkingFromNodeId = useWorkspaceStore((s) => s.linkingFromNodeId);
  const setLinkingFromNode = useWorkspaceStore((s) => s.setLinkingFromNode);
  const addConnection = useWorkspaceStore((s) => s.addConnection);
  const focusAndFrameNode = useWorkspaceStore((s) => s.focusAndFrameNode);
  const isActive = useWorkspaceStore((s) => {
    if (s.activeNodeId) return s.activeNodeId === node.id;
    const ws =
      s.workspaces.find((w) => w.id === s.activeWorkspaceId) || s.workspaces[0];
    const visible = ws?.nodes.filter((n) => !n.minimized) ?? [];
    if (!visible.length) return false;
    const maxZ = visible.reduce((m, n) => Math.max(m, n.zIndex), -Infinity);
    return node.zIndex === maxZ;
  });
  const firstVisibleNodeId = useWorkspaceStore((s) => {
    const ws =
      s.workspaces.find((w) => w.id === s.activeWorkspaceId) || s.workspaces[0];
    return ws?.nodes.find((n) => !n.minimized)?.id ?? null;
  });

  const widgetOpacity = useSettingsStore((s) => s.widgetOpacity);
  const updatePreferences = useSettingsStore((s) => s.updatePreferences);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [opacityMenuOpen, setOpacityMenuOpen] = useState(false);
  const optionsMenuRef = useRef<HTMLDivElement>(null);
  const optionsBtnRef = useRef<HTMLButtonElement>(null);
  // The options menu closes on any click outside it, anywhere in the app (the board included), and on Escape
  useEffect(() => {
    if (!opacityMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (optionsMenuRef.current?.contains(target) || optionsBtnRef.current?.contains(target))) return;
      setOpacityMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpacityMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [opacityMenuOpen]);
  useEffect(() => setOpacityMenuOpen(false), [node.maximized]);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [closeAnchor, setCloseAnchor] = useState<DOMRect | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const [isTilingDragging, setIsTilingDragging] = useState(false);
  /** the window is being dragged: only its position changes, so the widget inside is not drawn again */
  const [moving, setMoving] = useState(false);
  // Native surfaces inside the window (the browser's page, Android's apps) only check their place now and then:
  // while the window is dragged they are told each frame, once it is drawn at its new place, so they keep up.
  useLayoutEffect(() => {
    if (moving) window.dispatchEvent(new Event("maquina:overlay-layout"));
  }, [moving, node.x, node.y]);

  useEffect(() => {
    setTitleDraft(node.title);
  }, [node.title]);

  const effectiveAlpha = node.opacity ?? widgetOpacity;
  const alphaPercent = Math.round(effectiveAlpha * 100);

  const dragStartRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const resizeStartRef = useRef<{
    startX: number;
    startY: number;
    origW: number;
    origH: number;
  } | null>(null);

  const handleHeaderMouseDown = (e: React.MouseEvent) => {
    if (node.maximized || node.pinned) return;
    if (e.button !== 0) return;
    e.stopPropagation();
    focusNode(node.id);

    if (layoutMode === "tiling") {
      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;

      const onTilingMove = (moveEvent: MouseEvent) => {
        const dist = Math.hypot(
          moveEvent.clientX - startX,
          moveEvent.clientY - startY
        );
        if (!dragging && dist > 6) {
          dragging = true;
          setIsTilingDragging(true);
        }
        if (!dragging) return;

        const elements = document.elementsFromPoint(
          moveEvent.clientX,
          moveEvent.clientY
        );
        for (const el of elements) {
          const cardEl = (el as HTMLElement).closest?.(
            "[data-tiling-node-id]"
          ) as HTMLElement | null;
          if (cardEl) {
            const targetId = cardEl.getAttribute("data-tiling-node-id");
            if (targetId && targetId !== node.id) {
              reorderNodes(node.id, targetId);
            }
            break;
          }
        }
      };

      const onTilingUp = () => {
        setIsTilingDragging(false);
        window.removeEventListener("mousemove", onTilingMove);
        window.removeEventListener("mouseup", onTilingUp);
      };

      window.addEventListener("mousemove", onTilingMove);
      window.addEventListener("mouseup", onTilingUp);
      return;
    }

    dragStartRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: node.x,
      origY: node.y,
    };
    // the snap targets do not move while this window does: read them once
    const targets = snapTargets(node.id);

    // The window follows the pointer exactly (no 10 px steps), and moves at most once per frame: a mouse reports
    // its position hundreds of times a second, and each move updates the board.
    let latest: MouseEvent | null = null;
    let frame = 0;
    const apply = () => {
      frame = 0;
      const moveEvent = latest;
      if (!moveEvent || !dragStartRef.current) return;
      const dx = (moveEvent.clientX - dragStartRef.current.startX) / zoom;
      const dy = (moveEvent.clientY - dragStartRef.current.startY) / zoom;
      let nextX = Math.round(dragStartRef.current.origX + dx);
      let nextY = Math.round(dragStartRef.current.origY + dy);
      // magnet: edges, middles and gaps of the other windows pull this one in (hold Alt to move freely)
      if (moveEvent.altKey) {
        useSnapStore.getState().set([]);
      } else {
        const snapped = snapMove({ x: dragStartRef.current.origX + dx, y: dragStartRef.current.origY + dy, w: node.width, h: node.height }, targets, zoom);
        nextX = Math.round(snapped.x);
        nextY = Math.round(snapped.y);
        useSnapStore.getState().set(snapped.guides);
      }
      setMoving(true);
      updateNode(node.id, { x: nextX, y: nextY });
    };
    const onMove = (moveEvent: MouseEvent) => {
      latest = moveEvent;
      if (!frame) frame = requestAnimationFrame(apply);
    };

    const onUp = () => {
      // the last position counts even if its frame had not come yet
      if (frame) {
        cancelAnimationFrame(frame);
        apply();
      }
      useSnapStore.getState().set([]);
      dragStartRef.current = null;
      setMoving(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
  };

  const handleResizeMouseDown = (
    e: React.MouseEvent,
    direction: "both" | "right" | "bottom" = "both"
  ) => {
    if (node.maximized || node.pinned) return;
    e.stopPropagation();
    e.preventDefault();
    focusNode(node.id);

    const cardEl = (e.currentTarget as HTMLElement).closest(
      "[data-tiling-node-id]"
    ) as HTMLElement | null;
    const rect = cardEl?.getBoundingClientRect();

    resizeStartRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origW:
        layoutMode === "tiling" && rect
          ? rect.width
          : node.width,
      origH:
        layoutMode === "tiling"
          ? node.tilingHeight || (rect ? rect.height : 380)
          : node.height,
    };

    // at most one resize per frame (the mouse reports far more often, and each one draws the widget again)
    let latest: MouseEvent | null = null;
    let frame = 0;
    const onMove = (moveEvent: MouseEvent) => {
      latest = moveEvent;
      if (!frame) frame = requestAnimationFrame(applyLatest);
    };
    const applyLatest = () => {
      frame = 0;
      if (latest) applyResize(latest);
    };
    const flush = () => {
      if (!frame) return;
      cancelAnimationFrame(frame);
      applyLatest();
    };
    const resizeTargets = snapTargets(node.id);
    const applyResize = (moveEvent: MouseEvent) => {
      if (!resizeStartRef.current) return;
      const dw = (moveEvent.clientX - resizeStartRef.current.startX) / zoom;
      const dh = (moveEvent.clientY - resizeStartRef.current.startY) / zoom;

      if (layoutMode === "tiling") {
        const patch: Partial<WorkspaceNode> = {};
        if (direction === "both" || direction === "bottom") {
          const nextH = Math.max(
            220,
            Math.min(1400, Math.round(resizeStartRef.current.origH + dh))
          );
          patch.tilingHeight = nextH;
          patch.height = nextH;
        }
        if (direction === "both" || direction === "right") {
          const targetW = resizeStartRef.current.origW + dw;
          const availW = Math.max(900, window.innerWidth - 32);
          const ratio = targetW / availW;
          const nextSpan: 1 | 2 | 3 =
            ratio > 0.72 ? 3 : ratio > 0.42 ? 2 : 1;
          patch.tilingColSpan = nextSpan;
        }
        updateNode(node.id, patch);
        return;
      }

      const patch: Partial<WorkspaceNode> = {};
      const wantsW = direction === "both" || direction === "right";
      const wantsH = direction === "both" || direction === "bottom";
      let w = resizeStartRef.current.origW + dw;
      let h = resizeStartRef.current.origH + dh;
      // magnet: the moving edge is pulled onto the other windows' edges, or to the size of a neighbour (Alt = free)
      if (moveEvent.altKey) {
        useSnapStore.getState().set([]);
      } else {
        const snapped = snapResize({ x: node.x, y: node.y, w, h }, resizeTargets, zoom, wantsW, wantsH);
        w = snapped.w;
        h = snapped.h;
        useSnapStore.getState().set(snapped.guides);
      }
      // a phone mirror takes the phone's narrow shape
      if (wantsW) patch.width = Math.max(node.type === "airplay" || node.type === "android" ? 240 : 360, Math.round(w));
      if (wantsH) patch.height = Math.max(240, Math.round(h));
      updateNode(node.id, patch);
    };

    const onUp = () => {
      flush();
      useSnapStore.getState().set([]);
      resizeStartRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    // a page drawn by the OS (the browser) would swallow the pointer once it is over it: it steps aside meanwhile
    useResizeHold.getState().set(true);
    const release = () => {
      useResizeHold.getState().set(false);
      window.removeEventListener("mouseup", release);
      window.removeEventListener("blur", release);
      window.removeEventListener("blur", onUp);
    };
    window.addEventListener("mouseup", release);
    window.addEventListener("blur", release);
    window.addEventListener("blur", onUp);
  };

  const handleLinkClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!linkingFromNodeId) {
      setLinkingFromNode(node.id);
    } else if (linkingFromNodeId === node.id) {
      setLinkingFromNode(null);
    } else {
      addConnection(linkingFromNodeId, node.id);
    }
  };

  const isLinkingSource = linkingFromNodeId === node.id;
  const isLinkingTargetCandidate =
    Boolean(linkingFromNodeId) && linkingFromNodeId !== node.id;

  const basePositionStyle: React.CSSProperties = node.maximized
    ? {
        position: "absolute",
        inset: "8px",
        zIndex: 950,
      }
    : layoutMode === "canvas"
    ? {
        position: "absolute",
        left: node.x,
        top: node.y,
        width: node.width,
        height: node.height,
        zIndex: node.zIndex,
      }
    : {
        position: "relative",
        width: "100%",
        height: "100%",
      };

  const containerStyle: React.CSSProperties = {
    ...basePositionStyle,
    ["--node-alpha" as string]: `${alphaPercent}%`,
    backgroundColor:
      node.type === "terminal"
        ? `color-mix(in srgb, var(--terminal-background, var(--background)) ${alphaPercent}%, transparent)`
        : `color-mix(in srgb, var(--window) ${alphaPercent}%, transparent)`,
  };

  const commitTitleChange = () => {
    setEditingTitle(false);
    if (titleDraft.trim()) {
      updateNode(node.id, { title: titleDraft.trim() });
    } else {
      setTitleDraft(node.title);
    }
  };

  const closeNode = () => {
    const confirmClose = useSettingsStore.getState().confirmCloseRunningTerminal;
    if (node.type === "terminal" && confirmClose) {
      if (confirmingClose) {
        setConfirmingClose(false);
      } else {
        setCloseAnchor(closeBtnRef.current?.getBoundingClientRect() ?? null);
        setConfirmingClose(true);
      }
      return;
    }
    removeNode(node.id);
  };

  const ctl =
    "h-6 w-6 rounded-full flex items-center justify-center cursor-pointer text-neutral-500 hover:text-white hover:bg-neutral-900";

  return (
    <div
      data-widget-glass="true"
      data-tiling-node-id={node.id}
      style={containerStyle}
      onMouseDown={() => focusNode(node.id)}
      className={`widget-window pop-enter group/win flex flex-col rounded-xl border ${
        isActive ? "is-active" : ""
      } overflow-hidden ${
        isLinkingSource || isTilingDragging ? "ring-2 ring-[var(--tint)]" : ""
      } ${isLinkingTargetCandidate ? "ring-2 ring-[var(--tint)]/60 cursor-pointer" : ""}`}
    >
      {/* Title bar */}
      <div
        onMouseDown={handleHeaderMouseDown}
        onDoubleClick={() => updateNode(node.id, { maximized: !node.maximized })}
        className={`widget-titlebar flex items-center justify-between gap-2 pl-3 pr-1.5 h-9 shrink-0 bg-transparent border-b border-neutral-800 select-none ${
          !node.maximized && !node.pinned ? "cursor-grab active:cursor-grabbing" : ""
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {node.type === "appimage"
            ? <AppImageIcon path={node.config.appImagePath} className="h-3.5 w-3.5 shrink-0" />
            : renderWidgetIcon(node.type, `w-3.5 h-3.5 shrink-0 ${isActive ? "text-neutral-300" : "text-neutral-500"}`)}

          {editingTitle ? (
            <input
              type="text"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={commitTitleChange}
              onMouseDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commitTitleChange();
                } else if (e.key === "Escape") {
                  setTitleDraft(node.title);
                  setEditingTitle(false);
                }
              }}
              className="h-6 w-44 bg-neutral-900 border border-transparent rounded-md px-2 text-xs text-white focus:outline-none"
              autoFocus
            />
          ) : (
            <span
              onMouseDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setTitleDraft(node.title);
                setEditingTitle(true);
              }}
              title="Doble clic para renombrar"
              className={`text-xs font-medium truncate cursor-text ${isActive ? "text-white" : "text-neutral-400 group-focus-within/win:text-white"}`}
            >
              {node.title}
            </span>
          )}

          {node.pinned && <Pin className="w-3 h-3 text-neutral-500 shrink-0" aria-label="Fijada" />}
        </div>

        {/* Controls stay out of the way until the window is hovered or focused */}
        <div
          className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
            opacityMenuOpen || confirmingClose || isLinkingTargetCandidate
              ? "opacity-100"
              : "opacity-0 group-hover/win:opacity-100 group-focus-within/win:opacity-100"
          }`}
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {isLinkingTargetCandidate && (
            <button
              onClick={handleLinkClick}
              className="btn-tint h-6 px-3 mr-1 rounded-full text-[11px] font-medium cursor-pointer"
            >
              Conectar aquí
            </button>
          )}

          {layoutMode === "tiling" &&
            firstVisibleNodeId &&
            firstVisibleNodeId !== node.id &&
            !node.pinned && (
              <button
                onClick={() => reorderNodes(node.id, firstVisibleNodeId)}
                className={ctl}
                title="Promover a ventana principal"
                aria-label="Promover a ventana principal"
              >
                <ArrowUpLeft className="w-3.5 h-3.5" />
              </button>
            )}

          {layoutMode === "canvas" && !node.maximized && (
            <button
              onClick={() => focusAndFrameNode(node.id)}
              className={ctl}
              title="Encuadrar esta ventana en el pizarrón"
              aria-label="Encuadrar ventana"
            >
              <Crosshair className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            ref={optionsBtnRef}
            onClick={() => setOpacityMenuOpen((v) => !v)}
            className={`${ctl} ${opacityMenuOpen ? "!bg-[var(--tint-soft)] !text-[var(--tint)]" : ""}`}
            title="Opciones de la ventana"
            aria-label="Opciones de la ventana"
            aria-expanded={opacityMenuOpen}
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() => updateNode(node.id, { maximized: !node.maximized })}
            className={ctl}
            title={node.maximized ? "Restaurar" : "Maximizar"}
            aria-label={node.maximized ? "Restaurar" : "Maximizar"}
          >
            {node.maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>

          <button
            ref={closeBtnRef}
            onClick={closeNode}
            className={`${ctl} hover:!bg-[#ff5f57] hover:!text-white`}
            title="Cerrar"
            aria-label="Cerrar"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Window options */}
      {opacityMenuOpen && (
        <>
          <div
            ref={optionsMenuRef}
            onMouseDown={(e) => e.stopPropagation()}
            className="surface-enter menu-panel absolute right-1.5 top-10 z-40 w-60 rounded-xl bg-[var(--popover)] border border-neutral-800 p-1.5 shadow-2xl text-xs origin-top-right"
          >
            <button
              onClick={() => updateNode(node.id, { pinned: !node.pinned })}
              className="w-full h-7 px-2 rounded-md flex items-center gap-2 text-neutral-200 hover:bg-neutral-900 cursor-pointer text-left"
            >
              <Pin className="w-3.5 h-3.5 text-neutral-500" />
              <span className="flex-1">Fijar posición</span>
              {node.pinned && <Check className="w-3.5 h-3.5" />}
            </button>

            {layoutMode === "canvas" && (
              <button
                onClick={(e) => {
                  setOpacityMenuOpen(false);
                  handleLinkClick(e);
                }}
                className="w-full h-7 px-2 rounded-md flex items-center gap-2 text-neutral-200 hover:bg-neutral-900 cursor-pointer text-left"
              >
                <Link2 className="w-3.5 h-3.5 text-neutral-500" />
                <span className="flex-1">{isLinkingSource ? "Cancelar conexión" : "Conectar con otra ventana"}</span>
              </button>
            )}

            {layoutMode === "tiling" && !node.maximized && !node.pinned && (
              <div className="h-7 px-2 flex items-center gap-2 text-neutral-200">
                <Columns className="w-3.5 h-3.5 text-neutral-500" />
                <span className="flex-1">Ancho</span>
                <div className="flex rounded-md bg-black p-0.5 gap-0.5">
                  {([1, 2, 3] as const).map((n) => (
                    <button
                      key={n}
                      onClick={() => updateNode(node.id, { tilingColSpan: n })}
                      className={`h-5 w-6 rounded text-[11px] cursor-pointer ${
                        (node.tilingColSpan || 1) === n
                          ? "bg-neutral-800 text-white"
                          : "text-neutral-500 hover:text-white"
                      }`}
                    >
                      {n}x
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="my-1 h-px bg-neutral-800" />

            <div className="px-2 py-1.5 space-y-1.5">
              <div className="flex items-center justify-between text-neutral-400">
                <span className="flex items-center gap-2">
                  <Droplets className="w-3.5 h-3.5 text-neutral-500" />
                  Opacidad del fondo
                </span>
                <span className="tabular-nums text-neutral-300">{alphaPercent}%</span>
              </div>
              <input
                type="range"
                min={0.05}
                max={1}
                step={0.05}
                value={effectiveAlpha}
                onChange={(e) => updateNode(node.id, { opacity: Number(e.target.value) })}
                className="w-full accent-current cursor-pointer"
                aria-label="Opacidad del fondo"
              />
              <button
                onClick={() => {
                  updatePreferences({ widgetOpacity: effectiveAlpha });
                  updateNode(node.id, { opacity: undefined });
                }}
                className="text-[11px] text-neutral-400 hover:text-white cursor-pointer"
              >
                Aplicar a todas las ventanas
              </button>
            </div>
          </div>
        </>
      )}

      {/* Body */}
      <WidgetBody node={node} workspaceRoot={workspaceRoot} moving={moving} />

      {/* Resize handles: right edge, bottom edge and corner (canvas and tiling) */}
      {!node.maximized && !node.pinned && (
        <>
          <div
            onMouseDown={(e) => handleResizeMouseDown(e, "right")}
            data-resize-handle
            className="absolute top-8 bottom-3 right-0 w-1.5 cursor-ew-resize hover:bg-white/15 transition z-20"
          />
          <div
            onMouseDown={(e) => handleResizeMouseDown(e, "bottom")}
            data-resize-handle
            className="absolute bottom-0 left-3 right-5 h-1.5 cursor-ns-resize hover:bg-white/15 transition z-20"
          />
          <div
            onMouseDown={(e) => handleResizeMouseDown(e, "both")}
            data-resize-handle
            onDoubleClick={(e) => {
              e.stopPropagation();
              updateNode(node.id, { tilingColSpan: 1, tilingHeight: undefined });
            }}
            className="absolute bottom-0 right-0 w-5 h-5 cursor-nwse-resize flex items-end justify-end p-0.5 text-neutral-700 hover:text-neutral-300 z-20"
            title="Arrastra para redimensionar · doble clic para restablecer"
          >
            <GripHorizontal className="w-3.5 h-3.5 -rotate-45" />
          </div>
        </>
      )}

      {confirmingClose && (
        <AnchoredPopover
          anchor={closeAnchor}
          label="Cerrar terminal"
          width={248}
          zIndex={1150}
          ignoreEl={closeBtnRef.current}
          onClose={() => setConfirmingClose(false)}
          onSubmit={(e) => {
            e.preventDefault();
            removeNode(node.id);
          }}
        >
          <div className="space-y-1">
            <p className="text-xs font-medium text-white">¿Cerrar esta terminal?</p>
            <p className="text-[11px] leading-relaxed text-neutral-500">{`El proceso que esté corriendo en “${node.title}” terminará.`}</p>
          </div>
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setConfirmingClose(false)}
              className="h-7 px-2.5 rounded-md border border-neutral-800 text-[11px] text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              autoFocus
              className="h-7 px-2.5 rounded-md bg-red-500/90 text-[11px] font-medium text-white hover:bg-red-500 cursor-pointer"
            >
              Cerrar
            </button>
          </div>
        </AnchoredPopover>
      )}
    </div>
  );
}

interface BodyProps {
  node: WorkspaceNode;
  workspaceRoot: string;
  moving: boolean;
}

/** A dragged window changes only its place: its widget is not drawn again for that (a terminal, a browser...) */
function sameWhileMoving(prev: BodyProps, next: BodyProps) {
  if (prev.workspaceRoot !== next.workspaceRoot || prev.moving !== next.moving) return false;
  if (prev.node === next.node) return true;
  if (!next.moving) return false;
  const a = prev.node as unknown as Record<string, unknown>;
  const b = next.node as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (key !== "x" && key !== "y" && a[key] !== b[key]) return false;
  }
  return true;
}

// once the drag ends (moving turns false) the widget gets the window's final place
const WidgetBody = React.memo(function WidgetBody({ node, workspaceRoot }: BodyProps) {
  return (
    <div className="flex-1 min-h-0 w-full overflow-hidden relative bg-black">
      {node.type === "terminal" && <TerminalWidget node={node} workspaceRoot={workspaceRoot} />}
      {node.type === "files" && <FileManagerWidget node={node} workspaceRoot={workspaceRoot} />}
      {node.type === "browser" && <BrowserWidget node={node} />}
      {node.type === "git" && <GitWidget node={node} workspaceRoot={workspaceRoot} />}
      {node.type === "ai-agent" && <AiAgentWidget node={node} workspaceRoot={workspaceRoot} />}
      {node.type === "flowchart" && <FlowchartWidget node={node} />}
      {node.type === "notes" && <NotesSnippetsWidget node={node} />}
      {node.type === "macropad" && <MacroPadWidget node={node} />}
      {node.type === "airplay" && <ScreenMirrorWidget node={node} />}
      {node.type === "android" && <AndroidAppsWidget node={node} />}
      {node.type === "appimage" && <AppImageWidget node={node} />}
      {node.type === "plugin" && <PluginWidget node={node} />}
      {node.type === "clock" && <ClockWidget node={node} />}
      {node.type === "calendar" && <CalendarWidget node={node} />}
      {node.type === "quota" && <QuotaWidget node={node} />}
      {node.type === "tasks" && <TasksWidget node={node} />}
      {node.type === "system" && <SystemWidget node={node} />}
      {node.type === "ports" && <PortsWidget node={node} />}
      {node.type === "toolbox" && <ToolboxWidget node={node} />}
      {node.type === "launcher" && <LauncherWidget node={node} />}
    </div>
  );
}, sameWhileMoving);

export const WidgetWindow = React.memo(WidgetWindowBase);
