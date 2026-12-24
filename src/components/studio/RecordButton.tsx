import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, Check, FolderOpen, Mic, Trash2, Video, Volume2 } from "lucide-react";
import { studio, type AudioInput, type CaptureSource } from "../../lib/studio/bridge";
import { parseMeta } from "../../lib/studio/projectIo";
import { listCameras, webcamSupported, type CameraDevice } from "../../lib/studio/webcam";
import { useStudioStore, type Quality, type SourceMode } from "../../store/useStudioStore";
import { Button, MiniSelect, Segmented } from "../ui/kit";
import { renderWidgetIcon } from "../canvas/WidgetWindow";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useShortcutLabel } from "../../lib/useShortcutLabel";
import { Section, Switch, formatBytes, formatTime } from "./ui";

const QUALITY_LABEL: Record<Quality, string> = {
  standard: "Estándar · 30 fps",
  high: "Alta · 60 fps",
  ultra: "Máxima · 60 fps · nitidez total",
};

const SIZE_OPTIONS = [
  { value: "0", label: "Tamaño original" },
  { value: "2560", label: "Hasta 1440p" },
  { value: "1920", label: "Hasta 1080p" },
];

function RecordPopover({ anchor, onClose }: { anchor: DOMRect; onClose: () => void }) {
  const setup = useStudioStore((s) => s.setup);
  const setSetup = useStudioStore((s) => s.setSetup);
  const library = useStudioStore((s) => s.library);
  const start = useStudioStore((s) => s.start);
  const open = useStudioStore((s) => s.open);
  const remove = useStudioStore((s) => s.remove);
  const refreshLibrary = useStudioStore((s) => s.refreshLibrary);
  const [sources, setSources] = useState<CaptureSource[]>([]);
  const [inputs, setInputs] = useState<AudioInput[]>([]);
  const [cameras, setCameras] = useState<CameraDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setSources(await studio.sources());
      setInputs(await studio.audioInputs());
      setCameras(await listCameras());
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    void load();
    void refreshLibrary();
  }, [load, refreshLibrary]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      if (popRef.current?.contains(el) || el.closest('[class*="z-[1400]"]') || el.closest('[data-studio-record-button]')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  const nodes = useWorkspaceStore((s) => s.getActiveWorkspace().nodes);
  const widgets = useMemo(() => nodes.filter((n) => !n.minimized), [nodes]);
  const pickedIds = useMemo(() => setup.widgetIds.filter((id) => widgets.some((w) => w.id === id)), [setup.widgetIds, widgets]);
  // first time here with nothing chosen: start with all of them, the usual case is to record the whole board
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || widgets.length === 0) return;
    seeded.current = true;
    if (pickedIds.length === 0) setSetup({ widgetIds: widgets.map((w) => w.id) });
  }, [widgets, pickedIds.length, setSetup]);

  // the widget under the pointer in the list lights up on the board
  const lit = useRef<HTMLElement | null>(null);
  const highlight = useCallback((id: string | null) => {
    if (lit.current) lit.current.style.outline = "";
    lit.current = id ? document.querySelector<HTMLElement>(`[data-tiling-node-id="${CSS.escape(id)}"]`) : null;
    if (lit.current) {
      lit.current.style.outline = "2px solid rgba(239, 68, 68, 0.9)";
      lit.current.style.outlineOffset = "2px";
    }
  }, []);
  useEffect(() => () => highlight(null), [highlight]);

  const monitors = useMemo(() => sources.filter((s) => s.kind === "monitor"), [sources]);
  const width = Math.min(436, Math.max(280, window.innerWidth - 16));
  const left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - width / 2, window.innerWidth - width - 8));
  const mode = setup.source;
  const monitorValue = setup.monitorId ?? monitors.find((m) => m.primary)?.id ?? monitors[0]?.id ?? "";
  const canStart = !error && sources.length > 0 && (mode !== "widgets" || pickedIds.length > 0);

  return createPortal(
    <div
      ref={popRef}
      role="dialog"
      aria-label="Grabar pantalla"
      style={{ left, width, top: anchor.bottom + 10, maxHeight: Math.max(100, window.innerHeight - anchor.bottom - 20) }}
      className="surface-enter fixed z-[1200] flex flex-col rounded-xl bg-neutral-950 border border-neutral-800 shadow-2xl select-none"
    >
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-3 space-y-3.5">
        <div className="flex items-center justify-between">
          <h3 className="text-[13px] font-medium text-white flex items-center gap-2">
            <Video className="w-3.5 h-3.5 text-neutral-400" /> Grabar pantalla
          </h3>
          
        </div>

        {error ? (
          <p className="text-xs text-red-400 leading-relaxed">{error}</p>
        ) : (
          <>
            <Section title="Qué grabar">
              <Segmented<SourceMode>
                value={mode}
                onChange={(v) => setSetup({ source: v })}
                className="w-full overflow-hidden [&>button]:flex-1 [&>button]:justify-center [&>button]:h-6"
                options={[
                  { value: "monitor", label: "Pantalla", title: "Un monitor completo" },
                  { value: "widgets", label: "Widgets", title: "Solo los widgets que elijas" },
                ]}
              />
              {mode === "monitor" && (
                <MiniSelect
                  className="!h-8 w-full min-w-0"
                  value={monitorValue}
                  onChange={(e) => setSetup({ monitorId: e.target.value })}
                  aria-label="Pantalla"
                  options={monitors.map((m) => ({ value: m.id, label: `${m.title} · ${m.w}×${m.h}${m.primary ? " · principal" : ""}`, text: m.title }))}
                />
              )}
              {mode === "widgets" && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between px-1 text-[11px] text-neutral-500">
                    <span>{`${pickedIds.length} de ${widgets.length} elegidos`}</span>
                    <span className="flex gap-3">
                      <button type="button" onClick={() => setSetup({ widgetIds: widgets.map((w) => w.id) })} className="hover:text-white cursor-pointer">Todos</button>
                      <button type="button" onClick={() => setSetup({ widgetIds: [] })} className="hover:text-white cursor-pointer">Ninguno</button>
                    </span>
                  </div>
                  {widgets.length === 0 && <p className="px-1 text-[11px] text-neutral-600">No hay widgets abiertos en este espacio</p>}
                  <ul className="max-h-44 overflow-y-auto space-y-0.5">
                    {widgets.map((w) => {
                      const on = pickedIds.includes(w.id);
                      return (
                        <li key={w.id}>
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={on}
                            onClick={() => setSetup({ widgetIds: on ? pickedIds.filter((id) => id !== w.id) : [...pickedIds, w.id] })}
                            onMouseEnter={() => highlight(w.id)}
                            onMouseLeave={() => highlight(null)}
                            onFocus={() => highlight(w.id)}
                            onBlur={() => highlight(null)}
                            className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-neutral-900 cursor-pointer"
                          >
                            <span aria-hidden className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${on ? "border-white bg-white text-black" : "border-neutral-600"}`}>
                              {on && <Check className="h-3 w-3" strokeWidth={3} />}
                            </span>
                            {renderWidgetIcon(w.type, "h-3.5 w-3.5 shrink-0 text-neutral-500")}
                            <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">{w.title}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  <p className="px-1 text-[11px] text-neutral-500 leading-snug">Se graba solo lo que ocupan los widgets elegidos, aunque los muevas mientras grabas.</p>
                </div>
              )}
            </Section>

            <Section title="Calidad">
              <div className="flex items-center gap-2 min-w-0">
                <MiniSelect
                  className="!h-8 min-w-0 flex-1"
                  listWidth="auto"
                  value={setup.quality}
                  onChange={(e) => setSetup({ quality: e.target.value as Quality })}
                  aria-label="Calidad"
                  options={(Object.keys(QUALITY_LABEL) as Quality[]).map((q) => ({ value: q, label: QUALITY_LABEL[q] }))}
                />
                <MiniSelect
                  className="!h-8 min-w-0 shrink-0 max-w-[44%]"
                  listWidth="auto"
                  value={String(setup.maxSide)}
                  onChange={(e) => setSetup({ maxSide: Number(e.target.value) as 0 | 2560 | 1920 })}
                  aria-label="Tamaño"
                  options={SIZE_OPTIONS}
                />
              </div>
              <p className="px-1 text-[11px] text-neutral-500 leading-snug">Se graba a los píxeles reales de la pantalla, sin reducir. Para más nitidez, maximiza la ventana o usa un monitor grande.</p>
            </Section>

            <Section title="Audio">
              <Switch checked={setup.mic} onChange={(v) => setSetup({ mic: v })} icon={<Mic className="w-3.5 h-3.5" />} label="Micrófono" />
              {setup.mic && inputs.length > 0 && (
                <div className="pl-8 pr-1">
                  <MiniSelect
                    className="!h-7 w-full min-w-0"
                    value={setup.micDevice ?? inputs.find((i) => i.default)?.name ?? inputs[0].name}
                    onChange={(e) => setSetup({ micDevice: e.target.value })}
                    aria-label="Dispositivo de micrófono"
                    options={inputs.map((i) => ({ value: i.name, label: i.name }))}
                  />
                </div>
              )}
              <Switch checked={setup.system} onChange={(v) => setSetup({ system: v })} icon={<Volume2 className="w-3.5 h-3.5" />} label="Sonido del sistema" hint="Lo que suena en el equipo" />
            </Section>

            <Section title="Cámara">
              <Switch checked={setup.webcam} onChange={(v) => setSetup({ webcam: v })} icon={<Camera className="w-3.5 h-3.5" />} label="Cámara web" hint="Se graba aparte para colocarla donde quieras" disabled={cameras.length === 0 || !webcamSupported} />
              {setup.webcam && cameras.length > 1 && (
                <div className="pl-8 pr-1">
                  <MiniSelect
                    className="!h-7 w-full min-w-0"
                    value={setup.webcamDevice ?? cameras[0].id}
                    onChange={(e) => setSetup({ webcamDevice: e.target.value })}
                    aria-label="Cámara"
                    options={cameras.map((c) => ({ value: c.id, label: c.label }))}
                  />
                </div>
              )}
              {cameras.length === 0 && <p className="px-2 text-[11px] text-neutral-600">No hay ninguna cámara conectada</p>}
            </Section>

            <Section title="Al empezar">
              <Switch checked={setup.countdown} onChange={(v) => setSetup({ countdown: v })} label="Cuenta atrás de 3 segundos" />
              {mode === "monitor" && <Switch checked={setup.hideApp} onChange={(v) => setSetup({ hideApp: v })} label="Minimizar Maquina mientras grabo" hint="Para y detén desde la barra flotante" />}
            </Section>

            <Button variant="danger" className="w-full !h-9" disabled={!canStart} onClick={() => void start(sources)}>
              <span className="h-2 w-2 rounded-full bg-white" /> Empezar a grabar
            </Button>
          </>
        )}

        {library.length > 0 && (
          <Section title="Grabaciones" aside={<button type="button" onClick={() => void studio.root().then((r) => studio.reveal(r))} className="text-[11px] text-neutral-500 hover:text-white cursor-pointer">Abrir carpeta</button>}>
            <ul className="space-y-1">
              {library.slice(0, 8).map((entry) => {
                const meta = parseMeta(entry);
                return (
                  <li key={entry.id} className="group flex items-center gap-2 rounded-lg p-1 hover:bg-neutral-900">
                    <button type="button" onClick={() => void open(entry)} className="flex flex-1 min-w-0 items-center gap-2.5 text-left cursor-pointer" title="Abrir en el editor">
                      <span className="h-9 w-16 shrink-0 overflow-hidden rounded bg-neutral-900 border border-neutral-800">
                        {meta?.thumb && <img src={meta.thumb} alt="" className="h-full w-full object-cover" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-neutral-200">{meta?.name ?? entry.id}</span>
                        <span className="block text-[11px] text-neutral-500">
                          {meta ? formatTime(meta.duration) + " · " : ""}
                          {formatBytes(entry.sizeBytes)}
                        </span>
                      </span>
                    </button>
                    {confirmDelete === entry.id ? (
                      <Button size="sm" variant="danger" className="shrink-0" onClick={() => { setConfirmDelete(null); void remove(entry.id); }}>Borrar</Button>
                    ) : (
                      <span className="flex shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                        <button type="button" onClick={() => void studio.reveal(entry.dir)} title="Mostrar en la carpeta" aria-label="Mostrar en la carpeta" className="h-7 w-7 flex items-center justify-center rounded-md text-neutral-500 hover:text-white hover:bg-neutral-800 cursor-pointer">
                          <FolderOpen className="w-3.5 h-3.5" />
                        </button>
                        <button type="button" onClick={() => setConfirmDelete(entry.id)} title="Borrar" aria-label="Borrar" className="h-7 w-7 flex items-center justify-center rounded-md text-neutral-500 hover:text-red-400 hover:bg-neutral-800 cursor-pointer">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </Section>
        )}
      </div>
    </div>,
    document.body
  );
}

/**
 * The recording panel opens below the top-bar button however it was asked for
 * (a click, the shortcut or the command palette).
 */
export const RecordPanelHost: React.FC = () => {
  const popoverOpen = useStudioStore((s) => s.popoverOpen);
  const setPopover = useStudioStore((s) => s.setPopover);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);

  useEffect(() => {
    if (!popoverOpen) return;
    const syncAnchor = () => {
      const el = document.querySelector<HTMLElement>('[data-studio-record-button]');
      setAnchor(el?.getBoundingClientRect() ?? new DOMRect(window.innerWidth / 2 - 15, 10, 30, 30));
    };
    syncAnchor();
    window.addEventListener("resize", syncAnchor);
    return () => window.removeEventListener("resize", syncAnchor);
  }, [popoverOpen]);

  if (!studio.available() || !popoverOpen || !anchor) return null;
  return <RecordPopover anchor={anchor} onClose={() => setPopover(false)} />;
};

/** Big 3-2-1 before the recording starts. It is shown while nothing is being captured yet, so it is not in the video. */
export const CountdownOverlay: React.FC = () => {
  const phase = useStudioStore((s) => s.phase);
  const count = useStudioStore((s) => s.count);
  const stop = useStudioStore((s) => s.stop);
  if (phase !== "countdown" || count === 0) return null;
  return createPortal(
    <div className="fixed inset-0 z-[1500] flex flex-col items-center justify-center bg-black/55 backdrop-blur-[2px]" role="status" aria-live="assertive">
      <div key={count} className="text-[140px] leading-none font-semibold text-white tabular-nums" style={{ animation: "studio-count 1s ease-out both" }}>
        {count}
      </div>
      <p className="mt-6 text-sm text-neutral-300">La grabación empieza en un momento</p>
      <Button className="mt-4" variant="secondary" onClick={() => void stop()}>
        Cancelar
      </Button>
    </div>,
    document.body
  );
};
