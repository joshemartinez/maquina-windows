import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Pause, Play, Redo2, SkipBack, SkipForward, Undo2, X } from "lucide-react";
import { AUTO_ZOOM, CameraTrack, autoZoomRegions } from "../../lib/studio/camera";
import { outputSize, renderFrame, type Scene } from "../../lib/studio/compose";
import { CursorTrack } from "../../lib/studio/cursor";
import { studio, readJson, joinPath } from "../../lib/studio/bridge";
import { saveMeta, saveProject, type OpenProject, type RecordingMeta } from "../../lib/studio/projectIo";
import { buildSegments, nextKept, outputDuration, segmentAt, srcToOut } from "../../lib/studio/timeline";
import { uid, type Annotation, type AnnotationKind, type Project } from "../../lib/studio/types";
import { toast } from "../../lib/toast";
import { useStudioStore } from "../../store/useStudioStore";
import { Button, IconButton } from "../ui/kit";
import { CursorTab, EditTab, ExportTab, SceneTab } from "./EditorPanels";
import { Timeline, type RegionKind, type Selection } from "./Timeline";
import { formatTime } from "./ui";
import { useProjectHistory } from "./useProjectHistory";

type Tab = "scene" | "cursor" | "edit" | "export";
const TABS: { id: Tab; label: string }[] = [
  { id: "scene", label: "Escena" },
  { id: "cursor", label: "Cursor" },
  { id: "edit", label: "Edición" },
  { id: "export", label: "Exportar" },
];

const PREVIEW_SHORTER = 720;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

const Editor: React.FC<{ open: OpenProject; onClose: () => void }> = ({ open, onClose }) => {
  const { telemetry, dir } = open;
  const meta = useRef<RecordingMeta | null>(null);
  const { project, update, silent, undo, redo, canUndo, canRedo } = useProjectHistory(open.project, (p) => {
    void saveProject(dir, p).catch(() => toast("No se pudieron guardar los cambios", "error"));
    if (meta.current) void saveMeta(dir, { ...meta.current, name: p.name, duration: p.duration }).catch(() => {});
  });
  const [tab, setTab] = useState<Tab>("scene");
  const [selection, setSelection] = useState<Selection | null>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [autoScale, setAutoScale] = useState(AUTO_ZOOM.scale);
  const [bgImage, setBgImage] = useState<HTMLImageElement | null>(null);
  const [stage, setStage] = useState({ w: 800, h: 450 });
  const videoRef = useRef<HTMLVideoElement>(null);
  const camRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // focus moves into the editor, so the shortcuts do not end up in a terminal or field left open behind it
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    void readJson<RecordingMeta>(joinPath(dir, "meta.json")).then((m) => (meta.current = m));
  }, [dir]);

  /* ---- what is drawn ---- */
  const cursorTrack = useMemo(() => (telemetry.cursor.length ? new CursorTrack(telemetry, project.cursor.smoothing) : null), [telemetry, project.cursor.smoothing]);
  const camera = useMemo(() => new CameraTrack(project, cursorTrack, project.duration), [project.zoom, project.frame.crop, cursorTrack, project.duration]); // eslint-disable-line react-hooks/exhaustive-deps
  const bgUrl = project.frame.background.image;
  useEffect(() => {
    if (!bgUrl) {
      setBgImage(null);
      return;
    }
    const img = new Image();
    img.onload = () => setBgImage(img);
    img.src = bgUrl;
  }, [bgUrl]);
  const scene: Scene = useMemo(() => ({ project, cursor: cursorTrack, camera, bgImage }), [project, cursorTrack, camera, bgImage]);
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const segs = useMemo(() => buildSegments(project.duration, project.cuts, project.speeds), [project.duration, project.cuts, project.speeds]);
  const segsRef = useRef(segs);
  segsRef.current = segs;
  const outDur = outputDuration(segs);
  // the shape of the picture, whatever its resolution
  const shape = useMemo(() => outputSize(project, PREVIEW_SHORTER), [project]);
  const fit = (() => {
    const ar = shape.w / shape.h;
    const w = Math.max(80, stage.w - 32);
    const h = Math.max(60, stage.h - 32);
    return w / h > ar ? { w: h * ar, h } : { w, h: w / ar };
  })();
  // the canvas has as many pixels as the screen can show (steps, so it is not rebuilt on every resize)
  const wanted = Math.min(fit.w, fit.h) * (window.devicePixelRatio || 1);
  const previewShorter = wanted > 1100 ? 1440 : wanted > 760 ? 1080 : PREVIEW_SHORTER;
  const size = useMemo(() => outputSize(project, previewShorter), [project, previewShorter]);

  const draw = useCallback(() => {
    const v = videoRef.current;
    const c = canvasRef.current;
    if (!v || !c || v.readyState < 2) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const cam = camRef.current;
    const p = sceneRef.current.project;
    const webcam = cam && p.webcam && p.webcamLook.enabled && cam.readyState >= 2 ? { source: cam as CanvasImageSource, w: cam.videoWidth, h: cam.videoHeight } : null;
    renderFrame(ctx, c.width, c.height, sceneRef.current, v, v.currentTime, webcam);
  }, []);

  // every change of the project redraws the still picture
  useEffect(() => {
    draw();
  }, [scene, size.w, size.h, draw]);

  /* ---- the stage keeps the picture's shape inside the free space ---- */
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setStage({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  /* ---- playback ---- */
  const raf = useRef(0);
  const lastUi = useRef(0);

  const pause = useCallback(() => {
    cancelAnimationFrame(raf.current);
    videoRef.current?.pause();
    camRef.current?.pause();
    setPlaying(false);
    const v = videoRef.current;
    if (v) setTime(v.currentTime);
  }, []);

  const loop = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const t = v.currentTime;
    const seg = segmentAt(segsRef.current, t);
    if (!seg) {
      const next = nextKept(segsRef.current, t);
      if (next === null || v.ended) {
        pause();
        return;
      }
      v.currentTime = next;
    } else {
      const rate = clamp(seg.speed, 0.0625, 16);
      if (v.playbackRate !== rate) v.playbackRate = rate;
      const cam = camRef.current;
      if (cam) {
        if (cam.playbackRate !== rate) cam.playbackRate = rate;
        // the camera follows the screen; it is only pulled back when it drifts
        if (Math.abs(cam.currentTime - t) > 0.25) cam.currentTime = t;
        if (cam.paused) void cam.play().catch(() => {});
      }
    }
    draw();
    const now = performance.now();
    if (now - lastUi.current > 33) {
      lastUi.current = now;
      setTime(t);
    }
    raf.current = requestAnimationFrame(loop);
  }, [draw, pause]);

  const play = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const s = segsRef.current;
    if (!s.length) return;
    if (v.currentTime >= s[s.length - 1].src1 - 0.05 || segmentAt(s, v.currentTime) === null) v.currentTime = nextKept(s, v.currentTime) ?? s[0].src0;
    if (camRef.current) camRef.current.currentTime = v.currentTime;
    void v.play().then(() => {
      void camRef.current?.play().catch(() => {});
      setPlaying(true);
      cancelAnimationFrame(raf.current);
      raf.current = requestAnimationFrame(loop);
    });
  }, [loop]);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const seek = useCallback(
    (t: number) => {
      const v = videoRef.current;
      if (!v) return;
      const target = clamp(t, 0, Math.max(0, project.duration - 0.001));
      setTime(target);
      v.currentTime = target;
      if (camRef.current) camRef.current.currentTime = target;
    },
    [project.duration]
  );

  // volume follows the project
  useEffect(() => {
    const v = videoRef.current;
    if (v) {
      v.volume = clamp(project.audio.volume, 0, 1);
      v.muted = project.audio.muted || !project.hasAudio;
    }
  }, [project.audio, project.hasAudio]);

  /* ---- edits ---- */
  const onEdit = useCallback(
    (kind: RegionKind, id: string, patch: { start?: number; end?: number }) => {
      const key = `drag:${id}`;
      const apply = <T extends { id: string }>(list: T[]) => list.map((r) => (r.id === id ? { ...r, ...patch } : r));
      update((p) => {
        if (kind === "zoom") return { ...p, zoom: { ...p.zoom, regions: apply(p.zoom.regions) } };
        if (kind === "speed") return { ...p, speeds: apply(p.speeds) };
        if (kind === "cut") return { ...p, cuts: apply(p.cuts) };
        return { ...p, annotations: apply(p.annotations) };
      }, key);
    },
    [update]
  );

  const onAdd = (kind: RegionKind | "arrow" | "box" | "highlight") => {
    const dur = project.duration;
    const len = kind === "cut" ? 1 : kind === "speed" ? 3 : kind === "zoom" ? 2.5 : 3;
    const end = Math.min(dur, time + len);
    const start = Math.max(0, Math.min(time, end - Math.min(len, dur)));
    const id = uid();
    if (kind === "zoom") {
      update((p) => ({ ...p, zoom: { ...p.zoom, regions: [...p.zoom.regions, { id, start, end, scale: autoScale, focus: null }] } }));
      setSelection({ kind: "zoom", id });
    } else if (kind === "speed") {
      update((p) => ({ ...p, speeds: [...p.speeds, { id, start, end, speed: 2 }] }));
      setSelection({ kind: "speed", id });
    } else if (kind === "cut") {
      update((p) => ({ ...p, cuts: [...p.cuts, { id, start, end }] }));
      setSelection({ kind: "cut", id });
    } else {
      const ak: AnnotationKind = kind === "note" ? "text" : kind;
      const a: Annotation =
        ak === "text"
          ? { id, kind: ak, start, end, x: 0.08, y: 0.08, w: 0, h: 0, text: "Texto", color: "#ffffff", size: 1 }
          : ak === "arrow"
            ? { id, kind: ak, start, end, x: 0.3, y: 0.35, w: 0.18, h: 0.14, text: "", color: "#fde047", size: 1 }
            : { id, kind: ak, start, end, x: 0.3, y: 0.3, w: 0.3, h: 0.2, text: "", color: ak === "box" ? "#f87171" : "#fde047", size: 1 };
      update((p) => ({ ...p, annotations: [...p.annotations, a] }));
      setSelection({ kind: "note", id });
    }
    setTab("edit");
  };

  const onDelete = useCallback(() => {
    if (!selection) return;
    update((p) => {
      if (selection.kind === "zoom") return { ...p, zoom: { ...p.zoom, regions: p.zoom.regions.filter((r) => r.id !== selection.id) } };
      if (selection.kind === "speed") return { ...p, speeds: p.speeds.filter((r) => r.id !== selection.id) };
      if (selection.kind === "cut") return { ...p, cuts: p.cuts.filter((r) => r.id !== selection.id) };
      return { ...p, annotations: p.annotations.filter((r) => r.id !== selection.id) };
    });
    setSelection(null);
  }, [selection, update]);

  const onAuto = () => {
    if (!cursorTrack) {
      toast("Esta grabación no tiene recorrido del cursor para sugerir zooms", "error");
      return;
    }
    const regions = autoZoomRegions(cursorTrack, project.duration, { ...AUTO_ZOOM, scale: autoScale });
    update((p) => ({ ...p, zoom: { ...p.zoom, regions } }));
    setSelection(null);
    toast(regions.length ? `${regions.length} zoom${regions.length === 1 ? "" : "s"} añadido${regions.length === 1 ? "" : "s"} (Ctrl+Z para deshacer)` : "No encontré clics ni escritura donde hacer zoom");
  };

  /* ---- keyboard ---- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (dialogRef.current?.contains(el) && el.closest("input, textarea, select, [contenteditable=true]")) return;
      const ctrl = e.ctrlKey || e.metaKey;
      if (e.key === "Escape") {
        e.stopPropagation();
        if (selection) setSelection(null);
        else onClose();
      } else if (e.key === " ") {
        e.preventDefault();
        if (playing) pause();
        else play();
      } else if (ctrl && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (ctrl && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
      } else if ((e.key === "Delete" || e.key === "Backspace") && selection) {
        e.preventDefault();
        onDelete();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const dir = e.key === "ArrowLeft" ? -1 : 1;
        seek(time + dir * (e.shiftKey ? 1 : 1 / project.fps));
      } else return;
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [selection, playing, pause, play, undo, redo, onDelete, onClose, seek, time, project.fps]);

  /* ---- dragging an annotation on the picture ---- */
  const note = selection?.kind === "note" ? project.annotations.find((a) => a.id === selection.id) : undefined;
  const dragNote = (e: React.PointerEvent, which: "origin" | "end") => {
    if (!note) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const nx = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
      const ny = clamp((ev.clientY - rect.top) / rect.height, 0, 1);
      update((p) => ({
        ...p,
        annotations: p.annotations.map((a) => {
          if (a.id !== note.id) return a;
          if (which === "origin") return a.kind === "arrow" ? { ...a, x: nx, y: ny, w: a.w + (a.x - nx), h: a.h + (a.y - ny) } : { ...a, x: nx, y: ny };
          return { ...a, w: nx - a.x, h: ny - a.y };
        }),
      }), "notedrag" + note.id);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const showNote = note && time >= note.start - 0.001 && time <= note.end + 0.001;
  const outTime = srcToOut(segs, time);
  const clicks = useMemo(() => cursorTrack?.clicks.map((c) => c.t) ?? [], [cursorTrack]);

  return createPortal(
    <div ref={dialogRef} tabIndex={-1} className="fixed inset-0 z-[1300] bg-black flex flex-col text-neutral-200 outline-none" role="dialog" aria-modal="true" aria-label="Editor de grabaciones">
      {/* top bar */}
      <header className="h-11 shrink-0 flex items-center gap-2 px-3 border-b border-neutral-800">
        <IconButton onClick={onClose} title="Cerrar el editor (Esc)" aria-label="Cerrar el editor">
          <X className="w-4 h-4" />
        </IconButton>
        <input
          value={project.name}
          onChange={(e) => update((p) => ({ ...p, name: e.target.value }), "name")}
          aria-label="Nombre de la grabación"
          className="h-7 w-72 max-w-[40vw] rounded-md bg-transparent border border-transparent hover:border-neutral-800 focus:border-neutral-500 focus:bg-neutral-950 px-2 text-sm text-white focus:outline-none"
        />
        <span className="flex-1" />
        <IconButton onClick={undo} disabled={!canUndo} title="Deshacer (Ctrl+Z)" aria-label="Deshacer" className="disabled:opacity-30">
          <Undo2 className="w-3.5 h-3.5" />
        </IconButton>
        <IconButton onClick={redo} disabled={!canRedo} title="Rehacer (Ctrl+Y)" aria-label="Rehacer" className="disabled:opacity-30">
          <Redo2 className="w-3.5 h-3.5" />
        </IconButton>
        <Button variant="primary" size="sm" onClick={() => setTab("export")}>
          Exportar
        </Button>
      </header>

      <div className="flex flex-1 min-h-0">
        {/* picture + transport */}
        <div className="flex-1 min-w-0 flex flex-col">
          <div ref={stageRef} className="flex-1 min-h-0 flex items-center justify-center bg-[#050505]">
            <div style={{ width: fit.w, height: fit.h }} className="relative shadow-2xl">
              <canvas ref={canvasRef} width={size.w} height={size.h} onClick={() => (playing ? pause() : play())} className="w-full h-full block cursor-pointer" aria-label="Vista previa" />
            {project.webcam && project.webcamLook.enabled && (
              <div
                role="presentation"
                title="Arrastra para mover la cámara"
                onPointerDown={(e) => {
                  e.preventDefault();
                  const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
                  const move = (ev: PointerEvent) =>
                    update((p) => ({ ...p, webcamLook: { ...p.webcamLook, x: clamp((ev.clientX - rect.left) / rect.width, 0.04, 0.96), y: clamp((ev.clientY - rect.top) / rect.height, 0.04, 0.96) } }), "camdrag");
                  const up = () => {
                    window.removeEventListener("pointermove", move);
                    window.removeEventListener("pointerup", up);
                  };
                  window.addEventListener("pointermove", move);
                  window.addEventListener("pointerup", up);
                }}
                style={{
                  left: `${project.webcamLook.x * 100}%`,
                  top: `${project.webcamLook.y * 100}%`,
                  width: `${project.webcamLook.size * 100}%`,
                  aspectRatio: project.webcamLook.shape === "circle" ? "1" : "16 / 9",
                }}
                className="absolute -translate-x-1/2 -translate-y-1/2 cursor-move rounded-full hover:ring-1 hover:ring-white/40"
              />
            )}
              {showNote && note && (
                <>
                  <button
                    type="button"
                    aria-label="Mover la anotación"
                    onPointerDown={(e) => dragNote(e, "origin")}
                    style={{ left: `${note.x * 100}%`, top: `${note.y * 100}%` }}
                    className="absolute -translate-x-1/2 -translate-y-1/2 h-4 w-4 rounded-full bg-white border-2 border-violet-500 cursor-move shadow"
                  />
                  {note.kind !== "text" && (
                    <button
                      type="button"
                      aria-label="Cambiar el tamaño de la anotación"
                      onPointerDown={(e) => dragNote(e, "end")}
                      style={{ left: `${(note.x + note.w) * 100}%`, top: `${(note.y + note.h) * 100}%` }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 h-3.5 w-3.5 rounded-sm bg-violet-500 border border-white cursor-nwse-resize shadow"
                    />
                  )}
                </>
              )}
            </div>
            {project.webcam && (
              <video
                ref={camRef}
                src={studio.url(project.webcam)}
                crossOrigin="anonymous"
                muted
                preload="auto"
                playsInline
                onLoadedData={draw}
                onSeeked={draw}
                style={{ position: "absolute", width: 2, height: 2, opacity: 0, pointerEvents: "none" }}
              />
            )}
            <video
              ref={videoRef}
              src={studio.url(project.video)}
              preload="auto"
              crossOrigin="anonymous"
              playsInline
              onLoadedMetadata={(e) => {
                const d = e.currentTarget.duration;
                if (Number.isFinite(d) && Math.abs(d - project.duration) > 0.05) silent((p) => ({ ...p, duration: d }));
                e.currentTarget.currentTime = 0.001;
              }}
              onLoadedData={draw}
              onSeeked={draw}
              onEnded={pause}
              style={{ position: "absolute", width: 2, height: 2, opacity: 0, pointerEvents: "none" }}
            />
          </div>

          <div className="h-11 shrink-0 flex items-center justify-center gap-3 border-t border-neutral-900 bg-neutral-950">
            <IconButton onClick={() => seek(segs[0]?.src0 ?? 0)} title="Al principio" aria-label="Al principio">
              <SkipBack className="w-3.5 h-3.5" />
            </IconButton>
            <button type="button" onClick={() => (playing ? pause() : play())} title={playing ? "Pausa (Espacio)" : "Reproducir (Espacio)"} aria-label={playing ? "Pausa" : "Reproducir"} className="h-8 w-8 rounded-full bg-white text-black flex items-center justify-center cursor-pointer hover:bg-neutral-200">
              {playing ? <Pause className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current ml-0.5" />}
            </button>
            <IconButton onClick={() => seek(segs[segs.length - 1]?.src1 ?? project.duration)} title="Al final" aria-label="Al final">
              <SkipForward className="w-3.5 h-3.5" />
            </IconButton>
            <span className="text-xs tabular-nums text-neutral-400 w-36" aria-live="off">
              {formatTime(outTime, 1)} <span className="text-neutral-600">/ {formatTime(outDur, 1)}</span>
            </span>
          </div>
        </div>

        {/* panels */}
        <aside className="w-[360px] shrink-0 border-l border-neutral-800 flex flex-col bg-neutral-950">
          <div role="tablist" className="flex shrink-0 gap-0.5 p-1.5 border-b border-neutral-900">
            {TABS.map((t) => (
              <button key={t.id} role="tab" aria-selected={tab === t.id} type="button" onClick={() => setTab(t.id)} className={`flex-1 h-7 rounded-md text-xs cursor-pointer ${tab === t.id ? "bg-neutral-800 text-white" : "text-neutral-500 hover:text-white"}`}>
                {t.label}
              </button>
            ))}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto p-3">
            {tab === "scene" && <SceneTab project={project} update={update} />}
            {tab === "cursor" && <CursorTab project={project} update={update} hasTrack={Boolean(cursorTrack)} />}
            {tab === "edit" && <EditTab project={project} update={update} selection={selection} video={videoRef.current} time={time} onDelete={onDelete} autoScale={autoScale} setAutoScale={setAutoScale} />}
            {tab === "export" && <ExportTab project={project} telemetry={telemetry} bgImage={bgImage} />}
          </div>
        </aside>
      </div>

      <div className="h-[238px] shrink-0">
        <Timeline
          project={project}
          time={time}
          clicks={clicks}
          selection={selection}
          onSelect={(s) => {
            setSelection(s);
            if (s) setTab("edit");
          }}
          onSeek={(t) => {
            if (playing) pause();
            seek(t);
          }}
          onEdit={onEdit}
          onAdd={onAdd}
          onAuto={onAuto}
        />
      </div>
    </div>,
    document.body
  );
};

/** Mounted once in the app: shows the editor whenever a recording is open */
export const StudioEditor: React.FC = () => {
  const editing = useStudioStore((s) => s.editing);
  const close = useStudioStore((s) => s.closeEditor);
  if (!editing) return null;
  return <Editor key={editing.project.id} open={editing} onClose={close} />;
};
