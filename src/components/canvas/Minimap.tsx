import React, { useMemo, useRef, useState } from "react";
import { ChevronDown, Map as MapIcon } from "lucide-react";
import type { CanvasViewport, WorkspaceNode } from "../../types/workspace";
import { BOT_BASE_SIZE, colorsOf, useMascotStore } from "../../store/useMascotStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";

const W = 188;
const H = 120;
/** Empty margin (in canvas units) kept around everything so nothing touches the edge */
const MARGIN = 80;
const OPEN_KEY = "maquina_minimap_open";

interface Props {
  nodes: WorkspaceNode[];
  viewport: CanvasViewport;
  /** Size of the visible canvas area, in screen pixels */
  size: { w: number; h: number };
  setViewport: (patch: Partial<CanvasViewport>) => void;
}

/** How canvas coordinates map onto the little box */
interface Mapping {
  minX: number;
  minY: number;
  k: number;
  ox: number;
  oy: number;
}

function loadOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

/** A small overview of the whole board: click or drag on it to move the view there. */
export const Minimap: React.FC<Props> = ({ nodes, viewport, size, setViewport }) => {
  const [open, setOpen] = useState(loadOpen);
  // While dragging the mapping is frozen, otherwise the box would rescale under the pointer
  const frozen = useRef<Mapping | null>(null);
  const [, redraw] = useState(0);

  // the bot lives on the board (it can be left far away), so it is on the map too
  const botOn = useMascotStore((s) => s.enabled);
  const botScale = useMascotStore((s) => s.scale);
  const followView = useMascotStore((s) => s.followView);
  const botPlaces = useMascotStore((s) => s.places);
  const tilingPos = useMascotStore((s) => s.tilingPos);
  const source = useMascotStore((s) => s.source);
  const workspaceId = useWorkspaceStore((s) => s.getActiveWorkspace().id);
  const activeNodeId = useWorkspaceStore((s) => s.activeNodeId);
  const focusAndFrameNode = useWorkspaceStore((s) => s.focusAndFrameNode);
  const botColors = useMemo(() => colorsOf(source), [source]);
  const release = () => {
    frozen.current = null;
    redraw((n) => n + 1);
  };

  const toggle = (next: boolean) => {
    setOpen(next);
    try {
      localStorage.setItem(OPEN_KEY, next ? "1" : "0");
    } catch {
      // only a convenience
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={() => toggle(true)}
        title="Mostrar el minimapa"
        aria-label="Mostrar el minimapa"
        className="hud-glass absolute bottom-[62px] right-4 z-40 flex h-8 w-8 items-center justify-center rounded-xl border border-neutral-800 text-neutral-400 hover:text-white cursor-pointer"
      >
        <MapIcon className="h-3.5 w-3.5" />
      </button>
    );
  }

  const zoom = viewport.zoom;
  const view = { x: -viewport.x / zoom, y: -viewport.y / zoom, w: size.w / zoom, h: size.h / zoom };
  const shown = nodes.filter((n) => !n.minimized);

  // where it stands, in board units: its feet. Following you around it stays at a place on the screen instead.
  const botSize = BOT_BASE_SIZE * botScale;
  const botFeet = (() => {
    if (!botOn) return null;
    if (!followView) return botPlaces[workspaceId] ?? null;
    const sx = tilingPos ? tilingPos.x + (botSize * zoom) / 2 : 150;
    const sy = tilingPos ? tilingPos.y + botSize * zoom : size.h - 14;
    return { x: view.x + sx / zoom, y: view.y + sy / zoom };
  })();
  const bot = botFeet ? { x: botFeet.x - botSize / 2, y: botFeet.y - botSize, w: botSize, h: botSize } : null;

  const minX = Math.min(view.x, ...shown.map((n) => n.x), ...(bot ? [bot.x] : [])) - MARGIN;
  const minY = Math.min(view.y, ...shown.map((n) => n.y), ...(bot ? [bot.y] : [])) - MARGIN;
  const maxX = Math.max(view.x + view.w, ...shown.map((n) => n.x + n.width), ...(bot ? [bot.x + bot.w] : [])) + MARGIN;
  const maxY = Math.max(view.y + view.h, ...shown.map((n) => n.y + n.height), ...(bot ? [bot.y + bot.h] : [])) + MARGIN;
  const k = Math.min(W / (maxX - minX), H / (maxY - minY));
  const live: Mapping = { minX, minY, k, ox: (W - (maxX - minX) * k) / 2, oy: (H - (maxY - minY) * k) / 2 };
  const m = frozen.current ?? live;

  const place = (x: number, y: number, w: number, h: number): React.CSSProperties => ({
    left: (x - m.minX) * m.k + m.ox,
    top: (y - m.minY) * m.k + m.oy,
    width: Math.max(2, w * m.k),
    height: Math.max(2, h * m.k),
  });

  const moveTo = (e: React.PointerEvent<HTMLDivElement>) => {
    const map = frozen.current;
    if (!map || size.w === 0) return;
    const box = e.currentTarget.getBoundingClientRect();
    const px = Math.min(W, Math.max(0, e.clientX - box.left));
    const py = Math.min(H, Math.max(0, e.clientY - box.top));
    const wx = (px - map.ox) / map.k + map.minX;
    const wy = (py - map.oy) / map.k + map.minY;
    setViewport({ x: Math.round(size.w / 2 - wx * zoom), y: Math.round(size.h / 2 - wy * zoom) });
  };

  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      data-native-overlay="clip"
      className="hud-glass surface-enter origin-bottom-right absolute bottom-[62px] right-4 z-40 rounded-xl border border-neutral-800 p-1.5"
    >
      <div
        role="application"
        aria-label="Minimapa del pizarrón: haz clic o arrastra para moverte"
        title="Clic o arrastra para moverte por el pizarrón"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // the pointer is already gone: the move and release events still reach the map
          }
          frozen.current = live;
          moveTo(e);
        }}
        onPointerMove={(e) => {
          if (frozen.current) moveTo(e);
        }}
        onPointerUp={release}
        onPointerCancel={release}
        style={{ width: W, height: H }}
        className="relative cursor-pointer touch-none select-none overflow-hidden rounded-lg bg-black/50"
      >
        {shown.map((n) => (
          <span
            key={n.id}
            style={place(n.x, n.y, n.width, n.height)}
            title={`${n.title} · Doble clic para encuadrar`}
            onDoubleClick={(e) => {
              e.stopPropagation();
              focusAndFrameNode(n.id);
            }}
            className={`absolute rounded-[2px] border ${
              activeNodeId === n.id
                ? "border-white/80 bg-white/30 z-10"
                : n.type === "terminal"
                ? "border-neutral-400/70 bg-neutral-400/35"
                : "border-neutral-600/80 bg-neutral-600/35"
            }`}
          />
        ))}
        {bot && (
          <span
            data-testid="minimap-bot"
            aria-label="El bot"
            style={{ ...place(bot.x, bot.y, bot.w, bot.h), minWidth: 9, minHeight: 9, background: botColors.body }}
            className="pointer-events-none absolute flex items-center justify-center gap-[2px] rounded-full border border-white/80 shadow-[0_0_0_1px_rgba(0,0,0,0.6)]"
          >
            <span aria-hidden className="h-[2px] w-[2px] rounded-full" style={{ background: botColors.eyes }} />
            <span aria-hidden className="h-[2px] w-[2px] rounded-full" style={{ background: botColors.eyes }} />
          </span>
        )}
        <span
          style={place(view.x, view.y, view.w, view.h)}
          className="pointer-events-none absolute rounded-[2px] border border-white/90 bg-white/10"
        />
      </div>
      <button
        type="button"
        onClick={() => toggle(false)}
        title="Ocultar el minimapa"
        aria-label="Ocultar el minimapa"
        className="absolute -top-2.5 right-2 flex h-5 w-5 items-center justify-center rounded-full border border-neutral-800 bg-[var(--popover)] shadow-md text-neutral-500 hover:text-white cursor-pointer"
      >
        <ChevronDown className="h-3 w-3" />
      </button>
    </div>
  );
};
