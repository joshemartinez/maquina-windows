import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Camera,
  Circle,
  Globe,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  SquareTerminal,
  StickyNote,
  Square,
  Trash2,
  Undo2,
} from "lucide-react";
import { Modal } from "../ui/kit";
import { useUiStore } from "../../store/useUiStore";
import { useRecorderStore } from "../../store/useRecorderStore";
import { deleteRecording, listRecordings, type RecEvent, type Recording } from "../../lib/recordingDb";
import { gitSnapshotDiff, gitSnapshotRestore } from "../../lib/tauriBridge";
import { toast } from "../../lib/toast";

const fmtClock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)
    .toString()
    .padStart(2, "0")}:${(s % 60).toString().padStart(2, "0")}`;
};

const EVENT_ICON: Record<RecEvent["kind"], React.ElementType> = {
  command: SquareTerminal,
  output: SquareTerminal,
  url: Globe,
  snapshot: Camera,
  note: StickyNote,
};

const SPEEDS = [1, 2, 4, 8] as const;

/** Colours a unified diff line by line. */
const DiffView: React.FC<{ text: string }> = ({ text }) => (
  <pre className="max-h-72 overflow-auto rounded-md border border-neutral-800 bg-black px-3 py-2 font-mono text-[11px] leading-snug">
    {text.split("\n").map((line, i) => (
      <div
        key={i}
        className={
          line.startsWith("+") && !line.startsWith("+++")
            ? "text-[var(--terminal-ansi-green,#2f9e5f)]"
            : line.startsWith("-") && !line.startsWith("---")
            ? "text-[var(--terminal-ansi-red,#d04a3a)]"
            : line.startsWith("@@")
            ? "text-[var(--terminal-ansi-blue,#3f82d4)]"
            : line.startsWith("diff ")
            ? "text-neutral-200"
            : "text-neutral-500"
        }
      >
        {line || " "}
      </div>
    ))}
  </pre>
);

const Player: React.FC<{ recording: Recording; onBack: () => void }> = ({ recording, onBack }) => {
  const events = recording.events;
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(2);
  const [diff, setDiff] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const current = events[index];

  // Automatic playback: wait the real gap between events (sped up, but never longer than 1.5 s)
  useEffect(() => {
    if (!playing) return;
    if (index >= events.length - 1) {
      setPlaying(false);
      return;
    }
    const gap = Math.min(1500, Math.max(250, (events[index + 1].t - events[index].t) / speed));
    const timer = setTimeout(() => setIndex((i) => Math.min(events.length - 1, i + 1)), gap);
    return () => clearTimeout(timer);
  }, [playing, index, speed, events]);

  useEffect(() => {
    listRef.current?.querySelector('[data-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [index]);

  // What the project looked like change-wise at this step
  useEffect(() => {
    setDiff(null);
    setConfirmRestore(false);
    if (current?.kind !== "snapshot" || !current.hash) return;
    if (!current.prevHash) {
      setDiff("Punto de partida: aquí empieza la grabación.");
      return;
    }
    let alive = true;
    gitSnapshotDiff(recording.repo, current.prevHash, current.hash)
      .then((d) => alive && setDiff(d || "Sin cambios en los archivos."))
      .catch((e) => alive && setDiff(`No se pudo leer el diff: ${String(e)}`));
    return () => {
      alive = false;
    };
  }, [current, recording.repo]);

  const restore = async () => {
    if (!current?.hash) return;
    if (!confirmRestore) {
      setConfirmRestore(true);
      setTimeout(() => setConfirmRestore(false), 4000);
      return;
    }
    setConfirmRestore(false);
    try {
      await gitSnapshotRestore(recording.repo, current.hash);
      toast("Proyecto restaurado a este punto. Se guardó una copia del estado anterior.");
    } catch (e) {
      toast(`No se pudo restaurar: ${String(e)}`, "error", 6000);
    }
  };

  if (!events.length) {
    return (
      <div className="space-y-3">
        <button type="button" onClick={onBack} className="flex items-center gap-1.5 text-xs text-neutral-400 hover:text-white cursor-pointer">
          <ArrowLeft className="h-3.5 w-3.5" /> Grabaciones
        </button>
        <p className="text-xs text-neutral-500">Esta grabación no tiene eventos.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <button type="button" onClick={onBack} className="flex items-center gap-1.5 text-xs text-neutral-400 hover:text-white cursor-pointer">
          <ArrowLeft className="h-3.5 w-3.5" /> Grabaciones
        </button>
        <p className="truncate text-xs text-neutral-300">{recording.name}</p>
      </div>

      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setIndex((i) => Math.max(0, i - 1))} aria-label="Paso anterior" className="grid h-7 w-7 place-items-center rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 cursor-pointer">
          <SkipBack className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => {
            if (index >= events.length - 1) setIndex(0);
            setPlaying((p) => !p);
          }}
          aria-label={playing ? "Pausar" : "Reproducir"}
          className="grid h-7 w-9 place-items-center rounded-md bg-white text-black cursor-pointer hover:bg-neutral-200"
        >
          {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
        </button>
        <button type="button" onClick={() => setIndex((i) => Math.min(events.length - 1, i + 1))} aria-label="Paso siguiente" className="grid h-7 w-7 place-items-center rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 cursor-pointer">
          <SkipForward className="h-3.5 w-3.5" />
        </button>
        <input
          type="range"
          min={0}
          max={events.length - 1}
          value={index}
          onChange={(e) => {
            setPlaying(false);
            setIndex(Number(e.target.value));
          }}
          aria-label="Posición"
          className="mx-1 h-1 flex-1 cursor-pointer accent-white"
        />
        <span className="w-24 text-right font-mono text-[11px] text-neutral-500 tabular-nums">
          {fmtClock(current.t)} · {index + 1}/{events.length}
        </span>
        <div className="inline-flex rounded-md border border-neutral-800 p-0.5">
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSpeed(s)}
              className={`h-6 px-1.5 rounded text-[11px] cursor-pointer ${speed === s ? "bg-neutral-700 text-white" : "text-neutral-500 hover:text-white"}`}
            >
              ×{s}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
        <div ref={listRef} className="max-h-[52vh] overflow-y-auto rounded-md border border-neutral-800 bg-black p-1">
          {events.map((ev, i) => {
            const Icon = EVENT_ICON[ev.kind];
            const active = i === index;
            return (
              <button
                key={i}
                type="button"
                data-current={active}
                onClick={() => {
                  setPlaying(false);
                  setIndex(i);
                }}
                className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-[11px] cursor-pointer ${
                  active ? "bg-neutral-800 text-white" : i < index ? "text-neutral-300 hover:bg-neutral-900" : "text-neutral-600 hover:bg-neutral-900"
                }`}
              >
                <Icon className="mt-0.5 h-3 w-3 shrink-0" />
                <span className="w-9 shrink-0 font-mono tabular-nums text-neutral-500">{fmtClock(ev.t)}</span>
                <span className="min-w-0 flex-1 truncate font-mono">
                  {ev.kind === "command" && `$ ${ev.text}`}
                  {ev.kind === "output" && `↳ ${(ev.text ?? "").split("\n").filter(Boolean).slice(-1)[0] ?? ""}`}
                  {ev.kind === "url" && ev.text}
                  {ev.kind === "snapshot" && `Instantánea · ${ev.text}${ev.stat ? ` (${ev.stat.files} archivos)` : ""}`}
                  {ev.kind === "note" && ev.text}
                </span>
              </button>
            );
          })}
        </div>

        <div className="max-h-[52vh] space-y-2 overflow-y-auto">
          <p className="text-[11px] text-neutral-500">
            {current.terminal ? `${current.terminal} · ` : ""}
            {{ command: "Comando", output: "Salida", url: "Página", snapshot: "Estado del proyecto", note: "Nota" }[current.kind]}
          </p>
          {current.kind === "command" && <pre className="rounded-md border border-neutral-800 bg-black px-3 py-2 font-mono text-xs text-neutral-100 whitespace-pre-wrap break-words">$ {current.text}</pre>}
          {current.kind === "output" && <pre className="max-h-72 overflow-auto rounded-md border border-neutral-800 bg-black px-3 py-2 font-mono text-[11px] text-neutral-300 whitespace-pre-wrap break-words">{current.text}</pre>}
          {current.kind === "url" && <p className="break-all rounded-md border border-neutral-800 bg-black px-3 py-2 font-mono text-xs text-[var(--tint)]">{current.text}</p>}
          {current.kind === "note" && <p className="rounded-md border border-neutral-800 bg-black px-3 py-2 text-xs text-neutral-200">{current.text}</p>}
          {current.kind === "snapshot" && (
            <>
              {current.stat && (
                <p className="text-xs text-neutral-300">
                  {current.stat.files} {current.stat.files === 1 ? "archivo" : "archivos"} ·{" "}
                  <span className="text-emerald-400">+{current.stat.added}</span> <span className="text-red-400">−{current.stat.removed}</span> desde el paso anterior
                </p>
              )}
              {diff === null ? <p className="text-xs text-neutral-500">Cargando…</p> : <DiffView text={diff} />}
              <button
                type="button"
                onClick={restore}
                className={`flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs cursor-pointer ${
                  confirmRestore ? "border-red-500/60 text-red-400" : "border-neutral-700 text-neutral-200 hover:bg-neutral-900"
                }`}
              >
                <Undo2 className="h-3.5 w-3.5" />
                {confirmRestore ? "¿Seguro? Pulsa otra vez para restaurar" : "Volver el proyecto a este punto"}
              </button>
              <p className="text-[11px] text-neutral-600">Antes de restaurar se guarda el estado actual, así que también se puede deshacer.</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export const RecorderPanel: React.FC = () => {
  const open = useUiStore((s) => s.recorderOpen);
  const setPanel = useUiStore((s) => s.setPanel);
  const recording = useRecorderStore((s) => s.recording);
  const start = useRecorderStore((s) => s.start);
  const stop = useRecorderStore((s) => s.stop);
  const snapshotNow = useRecorderStore((s) => s.snapshotNow);
  const note = useRecorderStore((s) => s.note);
  const [saved, setSaved] = useState<Recording[]>([]);
  const [watching, setWatching] = useState<Recording | null>(null);
  const [now, setNow] = useState(Date.now());
  const [noteDraft, setNoteDraft] = useState("");
  const [name, setName] = useState("");

  const refresh = useCallback(() => {
    void listRecordings().then(setSaved).catch(() => setSaved([]));
  }, []);
  useEffect(() => {
    if (open) refresh();
  }, [open, refresh]);
  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [recording]);

  const counts = useMemo(() => {
    const c = { commands: 0, snapshots: 0, pages: 0 };
    for (const ev of recording?.events ?? []) {
      if (ev.kind === "command") c.commands++;
      else if (ev.kind === "snapshot") c.snapshots++;
      else if (ev.kind === "url") c.pages++;
    }
    return c;
  }, [recording]);

  if (!open) return null;

  return (
    <Modal title="Grabadora de sesión" width="max-w-4xl" onClose={() => setPanel("recorder", false)}>
      {watching ? (
        <Player recording={watching} onBack={() => setWatching(null)} />
      ) : (
        <>
          {recording ? (
            <div className="space-y-3 rounded-lg border border-red-500/30 bg-red-500/5 p-3">
              <div className="flex items-center justify-between gap-3">
                <p className="flex items-center gap-2 text-xs text-white">
                  <Circle className="h-2.5 w-2.5 animate-pulse fill-red-500 text-red-500" />
                  Grabando · <span className="font-mono tabular-nums">{fmtClock(now - recording.startedAt)}</span>
                </p>
                <p className="text-[11px] text-neutral-400">{`${counts.commands} comandos · ${counts.pages} páginas · ${counts.snapshots} instantáneas`}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => void snapshotNow("manual", true)} className="flex h-8 items-center gap-1.5 rounded-md border border-neutral-700 px-3 text-xs text-neutral-200 hover:bg-neutral-900 cursor-pointer">
                  <Camera className="h-3.5 w-3.5" /> Instantánea ahora
                </button>
                <form
                  className="flex flex-1 items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (noteDraft.trim()) note(noteDraft.trim());
                    setNoteDraft("");
                  }}
                >
                  <input
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    placeholder="Añadir una nota a la línea de tiempo"
                    className="h-8 min-w-0 flex-1 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
                  />
                </form>
                <button
                  type="button"
                  onClick={async () => {
                    const finished = await stop();
                    refresh();
                    if (finished) setWatching(finished);
                  }}
                  className="flex h-8 items-center gap-1.5 rounded-md bg-red-500/90 px-3 text-xs font-medium text-white hover:bg-red-500 cursor-pointer"
                >
                  <Square className="h-3 w-3 fill-current" /> Detener
                </button>
              </div>
              <p className="text-[11px] text-neutral-500">
                Se anotan los comandos que se escriben en las terminales (incluidos los agentes), su salida, las páginas del navegador y el estado de los archivos cada 30 s si cambió algo.
              </p>
            </div>
          ) : (
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void start(name);
                setName("");
              }}
            >
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Nombre de la grabación (opcional)"
                className="h-9 min-w-0 flex-1 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
              />
              <button type="submit" className="flex h-9 items-center gap-1.5 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 cursor-pointer">
                <Circle className="h-3 w-3 fill-red-500 text-red-500" /> Empezar a grabar
              </button>
            </form>
          )}

          <div className="space-y-1.5">
            <p className="text-[11px] text-neutral-500">Grabaciones guardadas</p>
            {saved.length === 0 && <p className="rounded-md border border-neutral-800 px-3 py-6 text-center text-xs text-neutral-600">Aún no hay grabaciones.</p>}
            {saved.map((r) => (
              <div key={r.id} className="flex items-center gap-3 rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs text-neutral-100">{r.name}</p>
                  <p className="truncate font-mono text-[11px] text-neutral-500">{`${new Date(r.startedAt).toLocaleString()} · ${fmtClock((r.endedAt ?? r.startedAt) - r.startedAt)} · ${r.events.length} eventos · ${r.repo}`}</p>
                </div>
                <button type="button" onClick={() => setWatching(r)} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-200 hover:bg-neutral-900 cursor-pointer">
                  <Play className="h-3 w-3" /> Reproducir de nuevo
                </button>
                <button
                  type="button"
                  aria-label="Eliminar grabación"
                  title="Eliminar"
                  onClick={async () => {
                    await deleteRecording(r.id);
                    refresh();
                  }}
                  className="grid h-7 w-7 place-items-center rounded-md text-neutral-500 hover:bg-neutral-900 hover:text-red-400 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
};
