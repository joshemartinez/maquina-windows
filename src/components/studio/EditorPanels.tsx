import React, { useEffect, useRef, useState } from "react";
import { Check, FolderOpen, ImagePlus, Loader2, Trash2 } from "lucide-react";
import { ANNOTATION_COLORS, BACKGROUNDS, SPEEDS } from "../../lib/studio/backgrounds";
import { studio } from "../../lib/studio/bridge";
import { AUTO_HEIGHT, outputSize, resolveHeight, sourceScale } from "../../lib/studio/compose";
import { exportProject, type ExportResult } from "../../lib/studio/exporter";
import { ASPECTS, DEFAULT_EXPORT, type Annotation, type AspectId, type ClickEffect, type CursorStyle, type ExportSettings, type Project, type Telemetry, type ZoomRegion } from "../../lib/studio/types";
import { Button, MiniSelect, Segmented } from "../ui/kit";
import { ColorField } from "../ui/ColorPicker";
import { Section, SliderRow, Swatch, Switch, formatBytes, formatTime } from "./ui";
import type { Selection } from "./Timeline";

export type Update = (mutate: (p: Project) => Project, key?: string) => void;

const pct = (v: number) => `${Math.round(v * 100)}%`;

/* ---------- scene ---------- */

export const SceneTab: React.FC<{ project: Project; update: Update }> = ({ project, update }) => {
  const fr = project.frame;
  const bg = fr.background;
  const fileRef = useRef<HTMLInputElement>(null);
  const setFrame = (patch: Partial<Project["frame"]>, key?: string) => update((p) => ({ ...p, frame: { ...p.frame, ...patch } }), key);
  const setBg = (patch: Partial<typeof bg>, key?: string) => setFrame({ background: { ...bg, ...patch } }, key);
  const crop = fr.crop;
  const setCrop = (side: "l" | "r" | "t" | "b", v: number) => {
    const l = side === "l" ? v : crop.x;
    const r = side === "r" ? v : 1 - crop.x - crop.w;
    const t = side === "t" ? v : crop.y;
    const b = side === "b" ? v : 1 - crop.y - crop.h;
    setFrame({ crop: { x: l, y: t, w: Math.max(0.1, 1 - l - r), h: Math.max(0.1, 1 - t - b) } }, "crop");
  };

  const pickImage = async (file: File) => {
    // downscaled so the project file stays small
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1920 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    setBg({ kind: "image", image: c.toDataURL("image/jpeg", 0.86), blur: 0 });
  };

  return (
    <div className="space-y-5">
      <Section title="Formato">
        <div className="flex flex-wrap gap-1">
          {ASPECTS.map((a) => (
            <button
              key={a.id}
              type="button"
              aria-pressed={fr.aspect === a.id}
              onClick={() => setFrame({ aspect: a.id as AspectId })}
              className={`h-7 px-2.5 rounded-md text-xs cursor-pointer border ${fr.aspect === a.id ? "bg-white text-black border-white" : "border-neutral-800 text-neutral-300 hover:bg-neutral-900"}`}
            >
              {a.label}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Marco">
        <SliderRow label="Márgenes" value={fr.padding} min={0} max={0.25} onChange={(v) => setFrame({ padding: v }, "padding")} format={pct} />
        <SliderRow label="Esquinas" value={fr.radius} min={0} max={48} step={1} onChange={(v) => setFrame({ radius: v }, "radius")} format={(v) => `${v}px`} />
        <SliderRow label="Sombra" value={fr.shadow} min={0} max={1} onChange={(v) => setFrame({ shadow: v }, "shadow")} format={pct} />
      </Section>

      <Section title="Fondo">
        <div className="grid grid-cols-6 gap-1.5">
          {BACKGROUNDS.map((b) => (
            <Swatch
              key={b.id}
              title={b.label}
              colors={b.bg.kind === "blur" ? ["#52525b", "#18181b"] : b.bg.colors}
              angle={b.bg.angle}
              active={bg.kind === b.bg.kind && bg.kind !== "image" && bg.colors.join() === b.bg.colors.join()}
              onClick={() => setBg({ ...b.bg })}
            />
          ))}
          <button
            type="button"
            title="Usar una imagen"
            aria-label="Usar una imagen"
            onClick={() => fileRef.current?.click()}
            className={`h-8 rounded-md border flex items-center justify-center cursor-pointer text-neutral-400 hover:text-white ${bg.kind === "image" ? "border-white ring-1 ring-white/60" : "border-neutral-800 hover:border-neutral-500"}`}
          >
            <ImagePlus className="w-3.5 h-3.5" />
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void pickImage(f);
              e.target.value = "";
            }}
          />
        </div>
        {(bg.kind === "gradient" || bg.kind === "mesh" || bg.kind === "solid") && (
          <div className="flex items-center gap-2 px-1">
            <span className="w-24 shrink-0 text-xs text-neutral-400">Colores</span>
            <div className="flex gap-1.5">
              {bg.colors.map((c, i) => (
                <ColorField key={i} value={c.slice(0, 7)} label={`Color ${i + 1}`} onChange={(hex) => setBg({ colors: bg.colors.map((x, k) => (k === i ? hex : x)) }, "bgcolor")} className="h-7 w-9 rounded border border-neutral-700 cursor-pointer" />
              ))}
            </div>
          </div>
        )}
        {(bg.kind === "gradient" || bg.kind === "mesh") && <SliderRow label="Ángulo" value={bg.angle} min={0} max={360} step={1} onChange={(v) => setBg({ angle: v }, "bgangle")} format={(v) => `${Math.round(v)}°`} />}
        {bg.kind === "image" && <SliderRow label="Desenfoque" value={bg.blur} min={0} max={40} step={1} onChange={(v) => setBg({ blur: v }, "bgblur")} format={(v) => `${v}px`} />}
      </Section>

      <Section title="Recorte de la pantalla" aside={crop.x + crop.y > 0 || crop.w < 1 || crop.h < 1 ? <button type="button" onClick={() => setFrame({ crop: { x: 0, y: 0, w: 1, h: 1 } })} className="text-[11px] text-neutral-500 hover:text-white cursor-pointer">Quitar</button> : undefined}>
        <SliderRow label="Izquierda" value={crop.x} min={0} max={0.45} onChange={(v) => setCrop("l", v)} format={pct} />
        <SliderRow label="Derecha" value={1 - crop.x - crop.w} min={0} max={0.45} onChange={(v) => setCrop("r", v)} format={pct} />
        <SliderRow label="Arriba" value={crop.y} min={0} max={0.45} onChange={(v) => setCrop("t", v)} format={pct} />
        <SliderRow label="Abajo" value={1 - crop.y - crop.h} min={0} max={0.45} onChange={(v) => setCrop("b", v)} format={pct} />
      </Section>
    </div>
  );
};

/* ---------- cursor ---------- */

export const CursorTab: React.FC<{ project: Project; update: Update; hasTrack: boolean }> = ({ project, update, hasTrack }) => {
  const c = project.cursor;
  const set = (patch: Partial<Project["cursor"]>, key?: string) => update((p) => ({ ...p, cursor: { ...p.cursor, ...patch } }), key);
  return (
    <div className="space-y-5">
      {!hasTrack && <p className="text-xs text-amber-300/90 leading-relaxed px-1">Esta grabación no guardó el recorrido del cursor, así que no hay cursor que dibujar.</p>}
      <Section title="Cursor">
        <Segmented<CursorStyle>
          value={c.style}
          onChange={(v) => set({ style: v })}
          className="w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:h-6"
          options={[
            { value: "arrow", label: "Flecha" },
            { value: "dot", label: "Punto" },
            { value: "hidden", label: "Oculto" },
          ]}
        />
        <SliderRow label="Tamaño" value={c.size} min={0.6} max={3} onChange={(v) => set({ size: v }, "cursize")} format={(v) => `${v.toFixed(1)}×`} />
        <SliderRow label="Suavizado" value={c.smoothing} min={0} max={1} onChange={(v) => set({ smoothing: v }, "cursmooth")} format={pct} />
        <SliderRow label="Desenfoque" value={c.motionBlur} min={0} max={1} onChange={(v) => set({ motionBlur: v }, "curblur")} format={pct} />
        <div className="flex items-center gap-3 px-1 text-xs">
          <span className="w-24 shrink-0 text-neutral-400">Color</span>
          <ColorField value={c.color} label="Color del cursor" onChange={(hex) => set({ color: hex }, "curcolor")} className="h-7 w-9 rounded border border-neutral-700 cursor-pointer" />
        </div>
      </Section>
      <Section title="Al hacer clic">
        <MiniSelect
          className="!h-8 w-full"
          value={c.click}
          onChange={(e) => set({ click: e.target.value as ClickEffect })}
          aria-label="Efecto del clic"
          options={[
            { value: "both", label: "Onda y rebote" },
            { value: "ripple", label: "Solo onda" },
            { value: "bounce", label: "Solo rebote" },
            { value: "none", label: "Nada" },
          ]}
        />
      </Section>
    </div>
  );
};

/* ---------- edit (selected item, zoom behaviour, sound) ---------- */

const FocusPicker: React.FC<{ video: HTMLVideoElement | null; project: Project; time: number; focus: { x: number; y: number } | null; onPick: (f: { x: number; y: number }) => void }> = ({ video, project, time, focus, onPick }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !video || video.readyState < 2) return;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(video, 0, 0, c.width, c.height);
    if (focus) {
      const x = focus.x * c.width;
      const y = focus.y * c.height;
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 12, 0, Math.PI * 2);
      ctx.moveTo(x - 20, y);
      ctx.lineTo(x + 20, y);
      ctx.moveTo(x, y - 20);
      ctx.lineTo(x, y + 20);
      ctx.stroke();
    }
  }, [video, time, focus, project.width]);
  const pick = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    onPick({ x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) });
  };
  return (
    <canvas
      ref={ref}
      width={320}
      height={Math.round((320 * project.height) / project.width)}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        pick(e);
      }}
      onPointerMove={(e) => e.buttons === 1 && pick(e)}
      className="w-full rounded-md border border-neutral-800 cursor-crosshair bg-black"
      aria-label="Elige dónde mirar"
    />
  );
};

export const EditTab: React.FC<{
  project: Project;
  update: Update;
  selection: Selection | null;
  video: HTMLVideoElement | null;
  time: number;
  onDelete: () => void;
  autoScale: number;
  setAutoScale: (v: number) => void;
}> = ({ project, update, selection, video, time, onDelete, autoScale, setAutoScale }) => {
  const zoom = selection?.kind === "zoom" ? project.zoom.regions.find((r) => r.id === selection.id) : undefined;
  const speed = selection?.kind === "speed" ? project.speeds.find((r) => r.id === selection.id) : undefined;
  const cut = selection?.kind === "cut" ? project.cuts.find((r) => r.id === selection.id) : undefined;
  const note = selection?.kind === "note" ? project.annotations.find((r) => r.id === selection.id) : undefined;
  const setZoom = (id: string, patch: Partial<ZoomRegion>, key?: string) => update((p) => ({ ...p, zoom: { ...p.zoom, regions: p.zoom.regions.map((r) => (r.id === id ? { ...r, ...patch } : r)) } }), key);
  const setNote = (id: string, patch: Partial<Annotation>, key?: string) => update((p) => ({ ...p, annotations: p.annotations.map((r) => (r.id === id ? { ...r, ...patch } : r)) }), key);
  const delBtn = (
    <Button size="sm" variant="ghost" onClick={onDelete} className="!text-red-400 hover:!bg-red-500/10">
      <Trash2 className="w-3.5 h-3.5" /> Eliminar
    </Button>
  );

  return (
    <div className="space-y-5">
      {zoom && (
        <Section title="Zoom" aside={delBtn}>
          <SliderRow label="Acercamiento" value={zoom.scale} min={1.1} max={4} onChange={(v) => setZoom(zoom.id, { scale: v }, "zscale" + zoom.id)} format={(v) => `${v.toFixed(1)}×`} />
          <Segmented<"follow" | "fixed">
            value={zoom.focus ? "fixed" : "follow"}
            onChange={(v) => setZoom(zoom.id, { focus: v === "follow" ? null : { x: 0.5, y: 0.5 } })}
            className="w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:h-6"
            options={[
              { value: "follow", label: "Sigue al cursor", title: "La cámara acompaña al cursor mientras dura" },
              { value: "fixed", label: "Punto fijo", title: "La cámara mira siempre al mismo sitio" },
            ]}
          />
          {zoom.focus && <FocusPicker video={video} project={project} time={time} focus={zoom.focus} onPick={(f) => setZoom(zoom.id, { focus: f }, "zfocus" + zoom.id)} />}
          <p className="px-1 text-[11px] text-neutral-500">{`De ${formatTime(zoom.start, 1)} a ${formatTime(zoom.end, 1)}`}</p>
        </Section>
      )}

      {speed && (
        <Section title="Velocidad" aside={delBtn}>
          <div className="flex flex-wrap gap-1">
            {SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={speed.speed === s}
                onClick={() => update((p) => ({ ...p, speeds: p.speeds.map((r) => (r.id === speed.id ? { ...r, speed: s } : r)) }))}
                className={`h-7 px-2.5 rounded-md text-xs cursor-pointer border ${speed.speed === s ? "bg-white text-black border-white" : "border-neutral-800 text-neutral-300 hover:bg-neutral-900"}`}
              >
                {s}×
              </button>
            ))}
          </div>
          <p className="px-1 text-[11px] text-neutral-500">{`Quedan ${formatTime((speed.end - speed.start) / speed.speed, 1)} de ${formatTime(speed.end - speed.start, 1)}`}</p>
        </Section>
      )}

      {cut && (
        <Section title="Corte" aside={delBtn}>
          <p className="px-1 text-xs text-neutral-400 leading-relaxed">{`Este tramo (${formatTime(cut.end - cut.start, 1)}) no aparecerá en el video final. El audio también se corta.`}</p>
        </Section>
      )}

      {note && (
        <Section title="Anotación" aside={delBtn}>
          {note.kind === "text" && (
            <textarea
              value={note.text}
              onChange={(e) => setNote(note.id, { text: e.target.value }, "ntext" + note.id)}
              rows={2}
              aria-label="Texto"
              placeholder="Escribe aquí"
              className="w-full rounded-md bg-neutral-950 border border-neutral-800 px-2.5 py-2 text-xs text-white placeholder:text-neutral-600 focus:outline-none focus:border-neutral-500 resize-none"
            />
          )}
          <div className="flex flex-wrap gap-1.5 px-1">
            {ANNOTATION_COLORS.map((c) => (
              <button key={c} type="button" aria-label={`Color ${c}`} aria-pressed={note.color === c} onClick={() => setNote(note.id, { color: c })} style={{ background: c }} className={`h-6 w-6 rounded-full cursor-pointer border ${note.color === c ? "ring-2 ring-white/70 border-black" : "border-neutral-700"}`} />
            ))}
          </div>
          <SliderRow label="Tamaño" value={note.size} min={0.5} max={3} onChange={(v) => setNote(note.id, { size: v }, "nsize" + note.id)} format={(v) => `${v.toFixed(1)}×`} />
          <SliderRow label={note.kind === "arrow" ? "Origen X" : "Posición X"} value={note.x} min={0} max={1} onChange={(v) => setNote(note.id, { x: v }, "nx" + note.id)} format={pct} />
          <SliderRow label={note.kind === "arrow" ? "Origen Y" : "Posición Y"} value={note.y} min={0} max={1} onChange={(v) => setNote(note.id, { y: v }, "ny" + note.id)} format={pct} />
          {(note.kind === "arrow" || note.kind === "box" || note.kind === "highlight") && (
            <>
              <SliderRow label={note.kind === "arrow" ? "Largo X" : "Ancho"} value={note.w} min={note.kind === "arrow" ? -0.6 : 0.03} max={note.kind === "arrow" ? 0.6 : 0.9} onChange={(v) => setNote(note.id, { w: v }, "nw" + note.id)} format={pct} />
              <SliderRow label={note.kind === "arrow" ? "Largo Y" : "Altura"} value={note.h} min={note.kind === "arrow" ? -0.6 : 0.03} max={note.kind === "arrow" ? 0.6 : 0.9} onChange={(v) => setNote(note.id, { h: v }, "nh" + note.id)} format={pct} />
            </>
          )}
          <p className="px-1 text-[11px] text-neutral-500">Arrastra sus extremos en la línea de tiempo para elegir cuándo aparece.</p>
        </Section>
      )}

      {!selection && (
        <>
          <Section title="Cámara">
            <SliderRow label="Respuesta" value={project.zoom.response} min={0} max={1} onChange={(v) => update((p) => ({ ...p, zoom: { ...p.zoom, response: v } }), "zresp")} format={(v) => (v < 0.35 ? "suave" : v < 0.7 ? "media" : "rápida")} />
            <SliderRow label="Zoom automático" value={autoScale} min={1.3} max={3.5} onChange={setAutoScale} format={(v) => `${v.toFixed(1)}×`} />
            <p className="px-1 text-[11px] text-neutral-500 leading-snug">Elige un bloque de la línea de tiempo para editarlo aquí. «Zooms automáticos» usa el acercamiento de arriba.</p>
          </Section>
        </>
      )}

      {project.webcam && (
        <Section title="Cámara web">
          <Switch checked={project.webcamLook.enabled} onChange={(v) => update((p) => ({ ...p, webcamLook: { ...p.webcamLook, enabled: v } }))} label="Mostrar la cámara" />
          {project.webcamLook.enabled && (
            <>
              <Segmented<"circle" | "rounded">
                value={project.webcamLook.shape}
                onChange={(v) => update((p) => ({ ...p, webcamLook: { ...p.webcamLook, shape: v } }))}
                className="w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:h-6"
                options={[
                  { value: "circle", label: "Círculo" },
                  { value: "rounded", label: "Rectángulo" },
                ]}
              />
              <SliderRow label="Tamaño" value={project.webcamLook.size} min={0.08} max={0.4} onChange={(v) => update((p) => ({ ...p, webcamLook: { ...p.webcamLook, size: v } }), "camsize")} format={pct} />
              <div className="flex items-center gap-1.5 px-1">
                <span className="w-24 shrink-0 text-xs text-neutral-400">Esquina</span>
                {(
                  [
                    ["↖", 0.14, 0.24],
                    ["↗", 0.86, 0.24],
                    ["↙", 0.14, 0.76],
                    ["↘", 0.86, 0.76],
                  ] as const
                ).map(([label, x, y]) => (
                  <button key={label} type="button" aria-label={`Esquina ${label}`} onClick={() => update((p) => ({ ...p, webcamLook: { ...p.webcamLook, x, y } }))} className="h-7 w-8 rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 cursor-pointer">
                    {label}
                  </button>
                ))}
              </div>
              <Switch checked={project.webcamLook.mirror} onChange={(v) => update((p) => ({ ...p, webcamLook: { ...p.webcamLook, mirror: v } }))} label="Efecto espejo" />
              <Switch checked={project.webcamLook.reactToZoom} onChange={(v) => update((p) => ({ ...p, webcamLook: { ...p.webcamLook, reactToZoom: v } }))} label="Crece un poco con el zoom" />
              <p className="px-1 text-[11px] text-neutral-500">También puedes arrastrarla sobre la vista previa.</p>
            </>
          )}
        </Section>
      )}

      {project.hasAudio && (
        <Section title="Sonido">
          <Switch checked={!project.audio.muted} onChange={(v) => update((p) => ({ ...p, audio: { ...p.audio, muted: !v } }))} label="Incluir el audio" />
          <SliderRow label="Volumen" value={project.audio.volume} min={0} max={2} onChange={(v) => update((p) => ({ ...p, audio: { ...p.audio, volume: v } }), "vol")} format={pct} />
        </Section>
      )}
    </div>
  );
};

/* ---------- export ---------- */

// v2: the first version defaulted to 1080p at a low bitrate
const SETTINGS_KEY = "maquina.studio.export.v2";

function loadExport(sourceFps: number): ExportSettings {
  // same smoothness as the recording: 60 fps from a 30 fps source would only repeat pictures
  const base: ExportSettings = { ...DEFAULT_EXPORT, fps: sourceFps >= 50 ? 60 : 30 };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...base, ...JSON.parse(raw) };
  } catch {
    // defaults
  }
  return base;
}

/** Says what the chosen size does to the recording, so a 4K file from a small window is not a surprise */
const SizeHint: React.FC<{ project: Project; height: number }> = ({ project, height }) => {
  const shorter = resolveHeight(project, height);
  const { w, h } = outputSize(project, shorter);
  const k = sourceScale(project, shorter);
  const note = k > 1.15 ? `La grabación se amplía ×${k.toFixed(1)}: más grande, pero sin más detalle.` : k < 0.9 ? `Se reduce a ×${k.toFixed(2)}: se pierde algo de detalle.` : "Cada píxel grabado se ve tal cual: máxima nitidez.";
  return (
    <p className="px-1 text-[11px] leading-snug text-neutral-500">{`Saldrá a ${w}×${h}. ${note}`}</p>
  );
};

export const ExportTab: React.FC<{ project: Project; telemetry: Telemetry; bgImage: CanvasImageSource | null }> = ({ project, telemetry, bgImage }) => {
  const [settings, setSettings] = useState<ExportSettings>(() => loadExport(project.fps));
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [label, setLabel] = useState("");
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  const set = (patch: Partial<ExportSettings>) => {
    const next = { ...settings, ...patch };
    // the size menus differ between formats
    if (patch.format === "gif" && (next.height > 720 || next.height <= 0)) next.height = 480;
    if (patch.format === "mp4" && next.height > 0 && next.height < 720) next.height = AUTO_HEIGHT;
    setSettings(next);
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch {
      // not remembered
    }
  };

  const run = async () => {
    setBusy(true);
    setResult(null);
    setError(null);
    setProgress(0);
    setLabel("Preparando…");
    abort.current = new AbortController();
    try {
      const r = await exportProject({
        project,
        telemetry,
        settings,
        bgImage,
        signal: abort.current.signal,
        onProgress: (f, text) => {
          setProgress(f);
          setLabel(text);
        },
      });
      setResult(r);
    } catch (e) {
      if ((e as DOMException)?.name !== "AbortError") setError(e instanceof Error ? e.message : String(e));
      else setLabel("Cancelado");
    } finally {
      setBusy(false);
    }
  };

  const gif = settings.format === "gif";
  return (
    <div className="space-y-5">
      <Section title="Formato">
        <Segmented<"mp4" | "gif">
          value={settings.format}
          onChange={(v) => set({ format: v })}
          className="w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:h-6"
          options={[
            { value: "mp4", label: "Video MP4" },
            { value: "gif", label: "GIF animado" },
          ]}
        />
      </Section>
      <Section title="Tamaño y fluidez">
        <div className="flex gap-2">
          <MiniSelect
            className="!h-8 flex-1"
            value={String(settings.height)}
            onChange={(e) => set({ height: Number(e.target.value) })}
            aria-label="Resolución"
            options={
              gif
                ? [
                    { value: "360", label: "Pequeño · 360p" },
                    { value: "480", label: "Medio · 480p" },
                    { value: "720", label: "Grande · 720p" },
                  ]
                : [
                    { value: String(AUTO_HEIGHT), label: "Automática · la más nítida" },
                    { value: "720", label: "720p" },
                    { value: "1080", label: "Full HD · 1080p" },
                    { value: "1440", label: "1440p" },
                    { value: "2160", label: "4K · 2160p" },
                    { value: "0", label: "Como la grabación" },
                  ]
            }
          />
          <MiniSelect
            className="!h-8 w-28"
            value={String(settings.fps)}
            onChange={(e) => set({ fps: Number(e.target.value) as ExportSettings["fps"] })}
            aria-label="Fotogramas por segundo"
            options={(gif ? [15, 24] : [24, 30, 60]).map((f) => ({ value: String(f), label: `${f} fps` }))}
          />
        </div>
        {!gif && <SizeHint project={project} height={settings.height} />}
        {!gif && (
          <Segmented<"0" | "1" | "2">
            value={String(settings.quality) as "0" | "1" | "2"}
            onChange={(v) => set({ quality: Number(v) as 0 | 1 | 2 })}
            className="w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:h-6"
            options={[
              { value: "0", label: "Ligera" },
              { value: "1", label: "Alta" },
              { value: "2", label: "Máxima" },
            ]}
          />
        )}
      </Section>

      {busy ? (
        <div className="space-y-2">
          <div className="h-1.5 rounded-full bg-neutral-800 overflow-hidden" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full bg-white transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
          <div className="flex items-center justify-between text-xs text-neutral-400">
            <span className="flex items-center gap-1.5">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> {label}
            </span>
            <Button size="sm" variant="ghost" onClick={() => abort.current?.abort()}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="primary" className="w-full !h-9" onClick={() => void run()}>{`Exportar ${gif ? "GIF" : "video"}`}</Button>
      )}

      {error && <p className="text-xs text-red-400 leading-relaxed px-1">{error}</p>}
      {result && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3 space-y-2">
          <p className="text-xs text-emerald-300 flex items-center gap-1.5">
            <Check className="w-3.5 h-3.5" /> {`Listo: ${result.width}×${result.height} · ${formatBytes(result.bytes)} · ${result.seconds.toFixed(1)} s`}
          </p>
          <p className="text-[11px] text-neutral-500 break-all font-mono">{result.path}</p>
          <Button size="sm" onClick={() => void studio.reveal(result.path)}>
            <FolderOpen className="w-3.5 h-3.5" /> Mostrar en la carpeta
          </Button>
        </div>
      )}
    </div>
  );
};
