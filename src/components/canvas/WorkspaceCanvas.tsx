import React, { useEffect, useRef, useState } from "react";
import {
  ZoomIn,
  ZoomOut,
  Maximize,
  LayoutGrid,
  Move,
  Unlink,
  Crosshair,
} from "lucide-react";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { WidgetWindow } from "./WidgetWindow";
import { SnapGuides } from "./SnapGuides";
import { Minimap } from "./Minimap";
import { workspaceViewNodes } from "../../lib/workspaceViews";
import { t } from "../../lib/i18n";

/** Whether an element between `target` and `root` can still scroll in the wheel's direction. */
function scrollsInside(target: HTMLElement | null, root: HTMLElement, dx: number, dy: number, horizontal: boolean): boolean {
  for (let node = target; node && node !== root; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (horizontal || Math.abs(dx) > Math.abs(dy)) {
      const delta = horizontal ? dy : dx;
      if (/(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1) {
        if (delta < 0 ? node.scrollLeft > 0 : node.scrollLeft + node.clientWidth < node.scrollWidth - 1) return true;
      }
    } else if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) {
      if (dy < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1) return true;
    }
  }
  return false;
}

export const WorkspaceCanvas: React.FC = () => {
  const workspace = useWorkspaceStore((s) =>
    s.workspaces.find((w) => w.id === s.activeWorkspaceId) || s.workspaces[0]
  );
  const showCanvasGrid = useSettingsStore((s) => s.showCanvasGrid);
  const setViewport = useWorkspaceStore((s) => s.setViewport);
  const setTilingPreset = useWorkspaceStore((s) => s.setTilingPreset);
  const updateNode = useWorkspaceStore((s) => s.updateNode);
  const fitViewportToNodes = useWorkspaceStore((s) => s.fitViewportToNodes);
  const focusAndFrameNode = useWorkspaceStore((s) => s.focusAndFrameNode);
  const activeNodeId = useWorkspaceStore((s) => s.activeNodeId);
  const autoArrangeCanvasNodes = useWorkspaceStore(
    (s) => s.autoArrangeCanvasNodes
  );
  const removeConnection = useWorkspaceStore((s) => s.removeConnection);
  const linkingFromNodeId = useWorkspaceStore((s) => s.linkingFromNodeId);
  const setLinkingFromNode = useWorkspaceStore((s) => s.setLinkingFromNode);

  const canvasRef = useRef<HTMLDivElement>(null);
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const { layoutMode, tilingPreset, viewport, connections, rootPath } =
    workspace;
  const nodes = workspaceViewNodes(workspace);
  const emptyView = workspace.activeViewId && !nodes.length && (
    <div className="absolute inset-0 grid place-items-center pointer-events-none text-sm text-[var(--muted-foreground)]">
      {t("Añade ventanas desde el dock o edita esta vista para mostrar las que ya tienes.")}
    </div>
  );

  const handleCanvasMouseDown = (e: React.MouseEvent) => {
    if (layoutMode !== "canvas") return;
    if (linkingFromNodeId) {
      setLinkingFromNode(null);
      return;
    }
    if (e.button === 0 || e.button === 1) {
      // middle button would otherwise start the webview's autoscroll mode
      if (e.button === 1) e.preventDefault();
      setIsPanning(true);
      panStartRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origX: viewport.x,
        origY: viewport.y,
      };

      const onMove = (moveEvent: MouseEvent) => {
        if (!panStartRef.current) return;
        const dx = moveEvent.clientX - panStartRef.current.startX;
        const dy = moveEvent.clientY - panStartRef.current.startY;
        setViewport({
          x: Math.round(panStartRef.current.origX + dx),
          y: Math.round(panStartRef.current.origY + dy),
        });
      };

      const onUp = () => {
        setIsPanning(false);
        panStartRef.current = null;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    }
  };

  // Capture wheel gestures before widgets consume them: scrolling pans the board and
  // Ctrl+wheel / trackpad pinch zooms toward the cursor.
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || layoutMode !== "canvas") return;

    // Un trackpad dispara decenas de eventos wheel por gesto y cada setViewport re-renderiza
    // el tablero entero: se acumula el cálculo (la matemática es la misma, evento sobre evento,
    // leyendo el valor pendiente) y se escribe una sola vez por frame.
    let pending: { x: number; y: number; zoom: number } | null = null;
    let flush = 0;
    const commit = () => {
      if (flush) return;
      flush = requestAnimationFrame(() => {
        flush = 0;
        const next = pending;
        pending = null;
        if (next) setViewport(next);
      });
    };

    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      // Terminals own the wheel: plain scroll moves their scrollback (or reaches the TUI running in them)
      // and Ctrl+wheel changes their font size.
      if (target?.closest?.("[data-terminal-node-id]")) return;
      // Lists and panels inside widgets scroll themselves while they still can; the board pans after that.
      if (!e.ctrlKey && !e.metaKey && scrollsInside(target, el, e.shiftKey ? 0 : e.deltaX, e.shiftKey ? e.deltaY || e.deltaX : e.deltaY, e.shiftKey)) return;
      e.preventDefault();
      e.stopPropagation();
      const vp = pending ?? useWorkspaceStore.getState().getActiveWorkspace().viewport;
      if (e.ctrlKey || e.metaKey) {
        const nextZoom = Math.min(
          2,
          Math.max(0.25, vp.zoom * Math.exp(-e.deltaY * 0.001))
        );
        if (nextZoom === vp.zoom) return;
        const rect = el.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        const ratio = nextZoom / vp.zoom;
        pending = {
          x: Math.round(cx - (cx - vp.x) * ratio),
          y: Math.round(cy - (cy - vp.y) * ratio),
          zoom: nextZoom,
        };
        commit();
      } else if (e.shiftKey) {
        pending = { x: vp.x - e.deltaY, y: vp.y, zoom: vp.zoom };
        commit();
      } else {
        // Two-finger trackpad scrolling arrives as a wheel event with both axes.
        const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
        pending = { x: vp.x - e.deltaX * scale, y: vp.y - e.deltaY * scale, zoom: vp.zoom };
        commit();
      }
    };

    el.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => {
      el.removeEventListener("wheel", onWheel, { capture: true });
      if (flush) cancelAnimationFrame(flush);
    };
  }, [layoutMode, setViewport]);

  // The minimap needs to know how much of the board the screen shows
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || layoutMode !== "canvas") return;
    const measure = () => setCanvasSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [layoutMode]);

  // TILING MODE RENDERER
  if (layoutMode === "tiling") {
    const visibleNodes = nodes.filter((n) => !n.minimized);
    const hasCustomSizes = visibleNodes.some(
      (n) => (n.tilingColSpan && n.tilingColSpan > 1) || Boolean(n.tilingHeight)
    );
    const rowSizing = hasCustomSizes ? "items-start" : "auto-rows-fr";
    const autoColsClass =
      visibleNodes.length <= 1
        ? "grid-cols-1"
        : visibleNodes.length <= 4
        ? "grid-cols-1 md:grid-cols-2"
        : "grid-cols-1 md:grid-cols-2 xl:grid-cols-3";
    const gridClass =
      tilingPreset === "split-h"
        ? `grid-cols-1 md:grid-cols-2 ${rowSizing}`
        : tilingPreset === "split-v"
        ? `grid-cols-1 ${rowSizing}`
        : tilingPreset === "ide-3pane"
        ? `grid-cols-1 lg:grid-cols-3 ${rowSizing}`
        : `${autoColsClass} ${rowSizing}`;

    const isFocusSplit =
      tilingPreset === "focus-left" &&
      visibleNodes.length > 1 &&
      !hasCustomSizes &&
      !visibleNodes.some((n) => n.maximized);

    return (
      <div className="flex-1 min-h-0 h-full w-full bg-transparent p-2.5 overflow-y-auto relative">
        {emptyView}
        {isFocusSplit ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-2.5 w-full h-full min-h-0">
            <div className="lg:col-span-7 h-full min-h-[240px] min-w-0 overflow-hidden">
              <WidgetWindow
                node={visibleNodes[0]}
                layoutMode="tiling"
                zoom={1}
                workspaceRoot={rootPath}
              />
            </div>
            <div className="lg:col-span-5 h-full min-h-0 min-w-0 flex flex-col gap-2.5 overflow-y-auto">
              {visibleNodes.slice(1).map((node) => (
                <div
                  key={node.id}
                  className="flex-1 min-h-[180px] min-w-0 overflow-hidden"
                >
                  <WidgetWindow
                    node={node}
                    layoutMode="tiling"
                    zoom={1}
                    workspaceRoot={rootPath}
                  />
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div
            className={`grid gap-2.5 w-full ${
              hasCustomSizes ? "min-h-full pb-14" : "h-full min-h-0"
            } ${gridClass}`}
          >
            {visibleNodes.map((node, index) => {
              const colSpanClass =
                node.tilingColSpan === 3
                  ? "md:col-span-2 lg:col-span-3 xl:col-span-3"
                  : node.tilingColSpan === 2
                  ? "md:col-span-2"
                  : tilingPreset === "focus-left" && index === 0
                  ? "lg:col-span-2 lg:row-span-2"
                  : "";

              const cardHeightStyle: React.CSSProperties | undefined =
                !node.maximized && (node.tilingHeight || hasCustomSizes)
                  ? { height: `${node.tilingHeight || 420}px` }
                  : undefined;

              return (
                <div
                  key={node.id}
                  style={cardHeightStyle}
                  className={
                    node.maximized
                      ? "absolute inset-0 z-[950]"
                      : `min-h-[200px] min-w-0 overflow-hidden ${
                          cardHeightStyle ? "" : "h-full"
                        } ${colSpanClass}`
                  }
                >
                  <WidgetWindow
                    node={node}
                    layoutMode="tiling"
                    zoom={1}
                    workspaceRoot={rootPath}
                  />
                </div>
              );
            })}
          </div>
        )}

        {/* Floating Tiling Mode Controls HUD (Bottom Right) */}
        <div
          onMouseDown={(e) => e.stopPropagation()}
          data-native-overlay="clip"
          className="hud-glass fixed bottom-4 right-4 z-40 flex items-center gap-0.5 p-1 rounded-xl border border-neutral-800 text-xs text-white"
        >
          {(
            [
              { id: "grid-2x2", label: "Automático" },
              { id: "split-h", label: "2 columnas" },
              { id: "ide-3pane", label: "3 columnas" },
              { id: "split-v", label: "Filas" },
              { id: "focus-left", label: "Principal + lateral" },
            ] as const
          ).map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => setTilingPreset(preset.id)}
              className={`h-7 px-2.5 rounded-lg text-[11px] font-medium cursor-pointer ${
                tilingPreset === preset.id
                  ? "bg-[var(--tint-soft)] text-[var(--tint)]"
                  : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
              }`}
            >
              {preset.label}
            </button>
          ))}

          {hasCustomSizes && (
            <>
              <div className="h-4 w-px bg-neutral-800 mx-1" />
              <button
                type="button"
                onClick={() => {
                  nodes.forEach((n) => {
                    if (!n.pinned) {
                      updateNode(n.id, {
                        tilingColSpan: 1,
                        tilingHeight: undefined,
                      });
                    }
                  });
                }}
                className="h-6 px-2 rounded text-[11px] text-neutral-400 hover:bg-neutral-800 hover:text-white cursor-pointer"
                title="Devolver todas las ventanas al tamaño uniforme"
              >
                Igualar tamaños
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  // The +/- buttons zoom around the middle of the board, like the wheel does around the pointer
  const zoomAroundCenter = (delta: number) => {
    const el = canvasRef.current;
    const cx = (el?.clientWidth ?? 0) / 2;
    const cy = (el?.clientHeight ?? 0) / 2;
    const next = Math.min(2.0, Math.max(0.25, Number((viewport.zoom + delta).toFixed(2))));
    const wx = (cx - viewport.x) / viewport.zoom;
    const wy = (cy - viewport.y) / viewport.zoom;
    setViewport({ zoom: next, x: Math.round(cx - wx * next), y: Math.round(cy - wy * next) });
  };

  // INFINITE CANVAS MODE RENDERER
  return (
    <div
      ref={canvasRef}
      data-board="canvas"
      onMouseDown={handleCanvasMouseDown}
      // The board pans through `viewport`, never by scrolling. The browser still scrolls this overflow-hidden box to
      // reveal a focused field outside the view, which shifted every window and pushed the HUD and minimap away.
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollLeft || el.scrollTop) {
          el.scrollLeft = 0;
          el.scrollTop = 0;
        }
      }}
      style={{
        backgroundPosition: `${viewport.x}px ${viewport.y}px`,
        backgroundSize: `${Math.round(28 * viewport.zoom)}px ${Math.round(
          28 * viewport.zoom
        )}px`,
      }}
      className={`maquina-canvas-viewport flex-1 h-full w-full relative overflow-hidden ${
        showCanvasGrid ? "canvas-grid" : "bg-transparent"
      } ${isPanning ? "cursor-grabbing" : "cursor-default"}`}
    >
      {emptyView}
      {/* Active Linking Mode Banner */}
      {linkingFromNodeId && (
        <div className="surface-enter absolute top-3 left-1/2 -translate-x-1/2 z-50 pl-3.5 pr-1.5 h-8 rounded-lg bg-neutral-950 border border-neutral-700 text-neutral-200 text-xs shadow-2xl flex items-center gap-3">
          <span>Elige la ventana de destino y pulsa «Conectar aquí»</span>
          <button
            onClick={() => setLinkingFromNode(null)}
            className="h-6 px-2 rounded text-neutral-400 hover:text-white hover:bg-neutral-800 cursor-pointer"
          >
            Cancelar
          </button>
        </div>
      )}

      {/* Transformed 2D Spatial Plane */}
      <div
        style={{
          transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
          transformOrigin: "0 0",
        }}
        className="absolute top-0 left-0 w-[4000px] h-[3000px] pointer-events-none"
      >
        {/* SVG Connections Layer between Spatial Nodes */}
        <svg data-canvas-backdrop className="absolute inset-0 w-full h-full overflow-visible pointer-events-auto">
          {connections.map((conn) => {
            const from = nodes.find((n) => n.id === conn.fromNodeId);
            const to = nodes.find((n) => n.id === conn.toNodeId);
            if (!from || !to) return null;

            const x1 = from.x + from.width / 2;
            const y1 = from.y + from.height / 2;
            const x2 = to.x + to.width / 2;
            const y2 = to.y + to.height / 2;

            const dx = Math.abs(x2 - x1) * 0.45;
            const pathData = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${
              x2 - dx
            } ${y2}, ${x2} ${y2}`;
            const midX = (x1 + x2) / 2;
            const midY = (y1 + y2) / 2;

            return (
              <g key={conn.id} className="group">
                <path
                  d={pathData}
                  fill="none"
                  stroke="#9a9a9a"
                  strokeOpacity="0.55"
                  strokeWidth="1.5"
                  strokeDasharray="5 5"
                />
                <foreignObject
                  x={midX - 65}
                  y={midY - 14}
                  width="130"
                  height="28"
                >
                  <div className="flex items-center justify-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        removeConnection(conn.id);
                      }}
                      title="Clic para quitar la conexión"
                      className="h-5 px-2 rounded-full bg-neutral-950 border border-neutral-800 hover:border-neutral-600 text-[11px] text-neutral-400 hover:text-white flex items-center gap-1.5 cursor-pointer"
                    >
                      <span>{conn.label || "Conexión"}</span>
                      <Unlink className="w-2.5 h-2.5 opacity-70" />
                    </button>
                  </div>
                </foreignObject>
              </g>
            );
          })}
        </svg>
      </div>

      {/* Render Spatial Nodes in a Single Persistent Tree (prevents unmounting on maximize/restore).
          Every window sits in its own transformed wrapper, and a transform starts a stacking context: the
          wrapper must carry the window's zIndex or the creation order decides which one is on top. The layer
          keeps those growing zIndexes below the HUD (z-40), except while a window is maximized. */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{ zIndex: nodes.some((n) => n.maximized) ? 945 : 1, isolation: "isolate" }}
      >
      {nodes.map((node) => (
        <div
          key={node.id}
          style={
            node.maximized
              ? {
                  position: "absolute",
                  inset: 0,
                  bottom: 68,
                  zIndex: 100000,
                }
              : {
                  position: "absolute",
                  top: 0,
                  left: 0,
                  zIndex: node.zIndex,
                  transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
                  transformOrigin: "0 0",
                }
          }
          className="pointer-events-auto"
        >
          <WidgetWindow
            node={node}
            layoutMode="canvas"
            zoom={node.maximized ? 1 : viewport.zoom}
            workspaceRoot={rootPath}
          />
        </div>
      ))}
      </div>

      <SnapGuides viewport={viewport} />

      <Minimap nodes={nodes} viewport={viewport} size={canvasSize} setViewport={setViewport} />

      {/* Floating Spatial Canvas HUD (Bottom Right) */}
      <div
        onMouseDown={(e) => e.stopPropagation()}
        data-native-overlay="clip"
          className="hud-glass absolute bottom-4 right-4 z-40 flex items-center gap-0.5 p-1 rounded-xl border border-neutral-800 text-xs text-white"
      >

        <button
          onClick={() => zoomAroundCenter(-0.1)}
          className="h-7 w-7 grid place-items-center rounded-lg hover:bg-neutral-900 text-neutral-300 hover:text-white cursor-pointer"
          title="Alejar (Ctrl + Rueda abajo)"
        >
          <ZoomOut className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => setViewport({ zoom: 1, x: 30, y: 20 })}
          className="h-7 min-w-[46px] px-2 rounded-lg btn-soft tabular-nums font-semibold text-[11px] cursor-pointer"
          title="Restablecer zoom a 100%"
        >
          {Math.round(viewport.zoom * 100)}%
        </button>

        <button
          onClick={() => zoomAroundCenter(0.1)}
          className="h-7 w-7 grid place-items-center rounded-lg hover:bg-neutral-900 text-neutral-300 hover:text-white cursor-pointer"
          title="Acercar (Ctrl + Rueda arriba)"
        >
          <ZoomIn className="w-3.5 h-3.5" />
        </button>

        <div className="h-3.5 w-[1px] bg-neutral-800 mx-0.5" />

        <button
          onClick={() =>
            fitViewportToNodes(
              canvasRef.current?.clientWidth,
              canvasRef.current?.clientHeight
            )
          }
          className="h-7 px-2.5 rounded-lg hover:bg-neutral-900 text-neutral-300 hover:text-white flex items-center gap-1.5 text-[11px] font-medium cursor-pointer"
          title="Centrar y ajustar el zoom para ver todas las ventanas"
        >
          <Maximize className="w-3 h-3" />
          Encuadrar
        </button>

        {activeNodeId && (
          <button
            onClick={() => focusAndFrameNode(activeNodeId)}
            className="h-7 w-7 grid place-items-center rounded-lg hover:bg-neutral-900 text-neutral-300 hover:text-white cursor-pointer"
            title="Centrar y encuadrar la ventana activa"
          >
            <Crosshair className="w-3 h-3" />
          </button>
        )}

        <button
          onClick={autoArrangeCanvasNodes}
          className="h-7 px-2.5 rounded-lg hover:bg-neutral-900 text-neutral-300 hover:text-white flex items-center gap-1.5 text-[11px] font-medium cursor-pointer"
          title="Ordenar las ventanas sin que se solapen"
        >
          <LayoutGrid className="w-3 h-3" />
          Ordenar
        </button>
      </div>
    </div>
  );
};
