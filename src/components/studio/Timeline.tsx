import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Gauge, MessageSquarePlus, Minus, Plus, ScissorsLineDashed, Sparkles, ZoomIn } from "lucide-react";
import type { Project } from "../../lib/studio/types";
import { formatTime } from "./ui";

export type RegionKind = "zoom" | "speed" | "cut" | "note";
export interface Selection {
  kind: RegionKind;
  id: string;
}

interface Props {
  project: Project;
  time: number;
  clicks: number[];
  selection: Selection | null;
  onSelect: (s: Selection | null) => void;
  onSeek: (t: number) => void;
  onEdit: (kind: RegionKind, id: string, patch: { start?: number; end?: number }) => void;
  onAdd: (kind: RegionKind | "arrow" | "box" | "highlight") => void;
  onAuto: () => void;
}

const LABEL_W = 92;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
const MIN_LEN = 0.2;

const TRACKS: { kind: RegionKind; label: string; color: string; ring: string }[] = [
  { kind: "zoom", label: "Zoom", color: "bg-sky-500/35 border-sky-400/70", ring: "ring-sky-300" },
  { kind: "speed", label: "Velocidad", color: "bg-amber-500/35 border-amber-400/70", ring: "ring-amber-300" },
  { kind: "cut", label: "Cortes", color: "bg-red-500/35 border-red-400/70", ring: "ring-red-300" },
  { kind: "note", label: "Anotaciones", color: "bg-violet-500/35 border-violet-400/70", ring: "ring-violet-300" },
];

export const Timeline: React.FC<Props> = ({ project, time, clicks, selection, onSelect, onSeek, onEdit, onAdd, onAuto }) => {
  const boxRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [zoom, setZoom] = useState(1);
  const [noteMenu, setNoteMenu] = useState(false);
  const duration = Math.max(0.1, project.duration);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const avail = Math.max(200, width - LABEL_W - 16);
  const pps = (avail / duration) * zoom;
  const total = duration * pps;

  // keep the playhead in view while it moves
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const x = time * pps;
    if (x < sc.scrollLeft + 20 || x > sc.scrollLeft + sc.clientWidth - 40) sc.scrollLeft = Math.max(0, x - sc.clientWidth / 3);
  }, [time, pps]);

  const timeAt = useCallback(
    (clientX: number) => {
      const sc = scrollRef.current;
      if (!sc) return 0;
      const r = sc.getBoundingClientRect();
      return clamp((clientX - r.left + sc.scrollLeft) / pps, 0, duration);
    },
    [pps, duration]
  );

  const scrub = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    onSelect(null);
    onSeek(timeAt(e.clientX));
    const move = (ev: PointerEvent) => onSeek(timeAt(ev.clientX));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const regions = useMemo(
    () => ({
      zoom: project.zoom.regions.map((r) => ({ id: r.id, start: r.start, end: r.end, label: `${r.scale.toFixed(1)}×${r.focus ? "" : " · sigue"}` })),
      speed: project.speeds.map((r) => ({ id: r.id, start: r.start, end: r.end, label: `${r.speed}×` })),
      cut: project.cuts.map((r) => ({ id: r.id, start: r.start, end: r.end, label: "quitar" })),
      note: project.annotations.map((a) => ({ id: a.id, start: a.start, end: a.end, label: a.kind === "text" ? a.text || "Texto" : a.kind === "arrow" ? "Flecha" : a.kind === "box" ? "Recuadro" : "Resalte" })),
    }),
    [project.zoom.regions, project.speeds, project.cuts, project.annotations]
  );

  // blocks that overlap in time of the same track are stacked in rows, so none hides another
  const lanes = useMemo(() => {
    const out = {} as Record<RegionKind, { lane: Record<string, number>; count: number }>;
    for (const track of TRACKS) {
      const items = [...regions[track.kind]].sort((a, b) => a.start - b.start);
      const ends: number[] = [];
      const lane: Record<string, number> = {};
      for (const it of items) {
        let l = ends.findIndex((end) => end <= it.start + 1e-6);
        if (l < 0) {
          l = ends.length;
          ends.push(it.end);
        } else ends[l] = it.end;
        lane[it.id] = l;
      }
      out[track.kind] = { lane, count: Math.max(1, ends.length) };
    }
    return out;
  }, [regions]);
  const ROW = 24;
  const trackHeight = (k: RegionKind) => lanes[k].count * ROW + 4;

  const drag = (e: React.PointerEvent, kind: RegionKind, id: string, mode: "move" | "start" | "end") => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    onSelect({ kind, id });
    const item = regions[kind].find((r) => r.id === id);
    if (!item) return;
    const x0 = e.clientX;
    const orig = { start: item.start, end: item.end };
    const snaps = [0, duration, time, ...clicks];
    const snap = (t: number) => {
      for (const s of snaps) if (Math.abs(s - t) * pps < 7) return s;
      return t;
    };
    const move = (ev: PointerEvent) => {
      const dt = (ev.clientX - x0) / pps;
      if (mode === "move") {
        const len = orig.end - orig.start;
        let start = clamp(orig.start + dt, 0, duration - len);
        const snapped = snap(start);
        start = Math.abs(snapped - start) > 0 ? snapped : Math.abs(snap(start + len) - (start + len)) > 0 ? snap(start + len) - len : start;
        start = clamp(start, 0, duration - len);
        onEdit(kind, id, { start, end: start + len });
      } else if (mode === "start") onEdit(kind, id, { start: clamp(snap(orig.start + dt), 0, orig.end - MIN_LEN) });
      else onEdit(kind, id, { end: clamp(snap(orig.end + dt), orig.start + MIN_LEN, duration) });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // ruler: ticks every step that leaves enough room for the labels
  const step = STEPS.find((s) => s * pps >= 64) ?? STEPS[STEPS.length - 1];
  const ticks: number[] = [];
  for (let t = 0; t <= duration + 1e-6; t += step) ticks.push(t);

  const btn = "h-7 px-2 rounded-md text-xs flex items-center gap-1.5 text-neutral-300 hover:text-white hover:bg-neutral-900 cursor-pointer";

  return (
    <div ref={boxRef} className="flex flex-col h-full bg-neutral-950 border-t border-neutral-800 select-none">
      <div className="flex items-center gap-1 px-2 h-9 border-b border-neutral-900 shrink-0">
        <button type="button" className={btn} onClick={() => onAdd("zoom")} title="Añadir un zoom en el cabezal">
          <ZoomIn className="w-3.5 h-3.5 text-sky-400" /> Zoom
        </button>
        <button type="button" className={btn} onClick={() => onAdd("speed")} title="Cambiar la velocidad de un tramo">
          <Gauge className="w-3.5 h-3.5 text-amber-400" /> Velocidad
        </button>
        <button type="button" className={btn} onClick={() => onAdd("cut")} title="Quitar un tramo del video">
          <ScissorsLineDashed className="w-3.5 h-3.5 text-red-400" /> Cortar
        </button>
        <div className="relative">
          <button type="button" className={btn} onClick={() => setNoteMenu((v) => !v)} aria-expanded={noteMenu} title="Texto, flechas y recuadros">
            <MessageSquarePlus className="w-3.5 h-3.5 text-violet-400" /> Anotar <ChevronDown className="w-3 h-3 opacity-60" />
          </button>
          {noteMenu && (
            <div className="absolute bottom-full left-0 mb-1 z-20 w-36 rounded-lg border border-neutral-800 bg-neutral-950 p-1 shadow-2xl text-xs" onMouseLeave={() => setNoteMenu(false)}>
              {(
                [
                  ["note", "Texto"],
                  ["arrow", "Flecha"],
                  ["box", "Recuadro"],
                  ["highlight", "Resaltado"],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className="w-full h-7 px-2 rounded-md text-left text-neutral-200 hover:bg-neutral-900 cursor-pointer"
                  onClick={() => {
                    setNoteMenu(false);
                    onAdd(k);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        <span className="w-px h-4 bg-neutral-800 mx-1" />
        <button type="button" className={btn} onClick={onAuto} title="Poner zoom donde hiciste clic o escribiste">
          <Sparkles className="w-3.5 h-3.5 text-neutral-400" /> Zooms automáticos
        </button>
        <span className="flex-1" />
        <button type="button" aria-label="Alejar la línea de tiempo" title="Alejar" onClick={() => setZoom((z) => clamp(z / 1.5, 1, 24))} className="h-7 w-7 rounded-md flex items-center justify-center text-neutral-400 hover:text-white hover:bg-neutral-900 cursor-pointer">
          <Minus className="w-3.5 h-3.5" />
        </button>
        <span className="text-[11px] tabular-nums text-neutral-500 w-9 text-center">{Math.round(zoom * 100)}%</span>
        <button type="button" aria-label="Acercar la línea de tiempo" title="Acercar" onClick={() => setZoom((z) => clamp(z * 1.5, 1, 24))} className="h-7 w-7 rounded-md flex items-center justify-center text-neutral-400 hover:text-white hover:bg-neutral-900 cursor-pointer">
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex flex-1 min-h-0 overflow-y-auto">
        <div style={{ width: LABEL_W }} className="shrink-0 border-r border-neutral-900 text-[11px] text-neutral-500">
          <div className="h-6" />
          <div className="h-9 flex items-center px-3">Video</div>
          {TRACKS.map((t) => (
            <div key={t.kind} style={{ height: trackHeight(t.kind) }} className="flex items-center px-3">
              {t.label}
            </div>
          ))}
        </div>

        <div
          ref={scrollRef}
          className="relative flex-1 min-w-0 overflow-x-auto overflow-y-hidden"
          onWheel={(e) => {
            if (e.ctrlKey) {
              e.preventDefault();
              setZoom((z) => clamp(z * (e.deltaY < 0 ? 1.2 : 1 / 1.2), 1, 24));
            }
          }}
        >
          <div style={{ width: total + 16 }} className="relative h-full">
            {/* ruler */}
            <div className="h-6 relative border-b border-neutral-900 cursor-pointer" onPointerDown={scrub}>
              {ticks.map((t) => (
                <span key={t} style={{ left: t * pps }} className="absolute top-0 h-full border-l border-neutral-800 pl-1 text-[10px] text-neutral-500 leading-6 pointer-events-none">
                  {formatTime(t, step < 1 ? 1 : 0)}
                </span>
              ))}
            </div>

            {/* video */}
            <div className="h-9 relative cursor-pointer" onPointerDown={scrub}>
              <div className="absolute inset-x-0 top-1.5 bottom-1.5 rounded bg-neutral-800/70 border border-neutral-700/60" style={{ width: total }} />
              {project.cuts.map((c) => (
                <div key={c.id} style={{ left: c.start * pps, width: (c.end - c.start) * pps }} className="absolute top-1.5 bottom-1.5 bg-[repeating-linear-gradient(135deg,#7f1d1d_0_4px,#450a0a_4px_8px)] opacity-80 pointer-events-none" />
              ))}
              {clicks.map((t, i) => (
                <span key={i} style={{ left: t * pps - 2.5 }} className="absolute top-[15px] h-[5px] w-[5px] rounded-full bg-white/80 pointer-events-none" title="Clic" />
              ))}
            </div>

            {TRACKS.map((track) => (
              <div key={track.kind} style={{ height: trackHeight(track.kind) }} className="relative border-t border-neutral-900/70" onPointerDown={scrub}>
                {regions[track.kind].map((r) => {
                  const selected = selection?.kind === track.kind && selection.id === r.id;
                  return (
                    <div
                      key={r.id}
                      data-region={track.kind}
                      style={{ left: r.start * pps, width: Math.max(8, (r.end - r.start) * pps), top: 2 + (lanes[track.kind].lane[r.id] ?? 0) * ROW, height: ROW - 3 }}
                      onPointerDown={(e) => drag(e, track.kind, r.id, "move")}
                      className={`absolute rounded border text-[10px] leading-5 px-1.5 overflow-hidden whitespace-nowrap text-white/90 cursor-grab active:cursor-grabbing ${track.color} ${selected ? `ring-1 ${track.ring}` : ""}`}
                    >
                      <span className="pointer-events-none">{r.label}</span>
                      <span onPointerDown={(e) => drag(e, track.kind, r.id, "start")} className="absolute left-0 top-0 h-full w-1.5 cursor-ew-resize hover:bg-white/30" />
                      <span onPointerDown={(e) => drag(e, track.kind, r.id, "end")} className="absolute right-0 top-0 h-full w-1.5 cursor-ew-resize hover:bg-white/30" />
                    </div>
                  );
                })}
              </div>
            ))}

            {/* playhead */}
            <div style={{ left: time * pps }} className="absolute top-0 bottom-0 w-px bg-white pointer-events-none z-10">
              <span className="absolute -top-0 -left-[5px] h-3 w-[11px] bg-white" style={{ clipPath: "polygon(0 0,100% 0,100% 55%,50% 100%,0 55%)" }} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
