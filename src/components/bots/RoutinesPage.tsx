import React, { useEffect, useMemo, useState } from "react";
import { AlarmClock, ArrowRight, CalendarDays, ExternalLink, Loader2, Pause, Play, Plus, Trash2, Webhook, X, Zap } from "lucide-react";
import { CopyButton } from "../ui/CopyButton";
import { BotAvatar } from "../mascot/BotAvatar";
import { ChannelIcon } from "./ChannelView";
import { Field, Segmented, Select, TextInput } from "../ui/kit";
import { team, type RoutineRun, type RoutineRunStatus, type RoutineSchedule, type RoutineView } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";
import { t } from "../../lib/i18n";
import { openInExplorer } from "../../lib/tauriBridge";
import { DockPopupMenu } from "../dock/Dock";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const DAYS = ["L", "M", "X", "J", "V", "S", "D"];
const DAY_NAMES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábados", "domingos"];

const area =
  "w-full resize-y rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-2 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none";
const selectCls = "h-8 w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white hover:border-neutral-600";

function fmt(at: number): string {
  const d = new Date(at);
  const today = new Date();
  const tomorrow = new Date(Date.now() + 86_400_000);
  const hm = d.toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (d.toDateString() === today.toDateString()) return `hoy ${hm}`;
  if (d.toDateString() === tomorrow.toDateString()) return `mañana ${hm}`;
  return `${d.toLocaleDateString("es", { weekday: "short", day: "numeric", month: "short" })} ${hm}`;
}

/** A schedule in a few words */
export function describeSchedule(s: RoutineSchedule): string {
  switch (s.kind) {
    case "once":
      return `Una vez, ${fmt(s.at)}`;
    case "interval":
      return s.minutes % 60 === 0 ? `Cada ${s.minutes / 60} h` : `Cada ${s.minutes} min`;
    case "daily": {
      const days = [...s.days].sort();
      if (!days.length) return `Cada día a las ${s.time}`;
      if (days.join() === "0,1,2,3,4") return `Laborables a las ${s.time}`;
      if (days.join() === "5,6") return `Fines de semana a las ${s.time}`;
      return `${days.map((d) => DAY_NAMES[d]).join(", ")} a las ${s.time}`;
    }
    case "cron":
      return `Cron ${s.expr}`;
    case "manual":
      return "A mano o por webhook";
  }
}

const STATUS: Record<RoutineRunStatus, { label: string; cls: string }> = {
  queued: { label: "En cola", cls: "bg-neutral-700 text-neutral-200" },
  running: { label: "En marcha", cls: "bg-emerald-500/20 text-emerald-300" },
  succeeded: { label: "Hecha", cls: "bg-[var(--tint-soft)] text-[var(--tint)]" },
  quiet: { label: "Sin novedades", cls: "bg-neutral-800 text-neutral-400" },
  failed: { label: "Falló", cls: "bg-red-500/15 text-red-300" },
  skipped: { label: "Saltada", cls: "bg-amber-400/15 text-amber-300" },
  interrupted: { label: "Interrumpida", cls: "bg-amber-400/15 text-amber-300" },
  sent: { label: "Publicada", cls: "bg-[var(--tint-soft)] text-[var(--tint)]" },
};

const Badge: React.FC<{ status: RoutineRunStatus }> = ({ status }) => (
  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] ${STATUS[status].cls}`}>{STATUS[status].label}</span>
);

type Draft = {
  id: string;
  ownerKind: "agent" | "channel";
  owner: string;
  name: string;
  instruction: string;
  schedule: RoutineSchedule;
  runIn: "chat" | "thread";
  paused: boolean;
  then: string[];
  webhook: string | null;
};

const toLocalInput = (ms: number) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
};

/** The schedule controls: once, every N, daily at a time on some days, or a cron line. */
const ScheduleEditor: React.FC<{ value: RoutineSchedule; onChange: (s: RoutineSchedule) => void }> = ({ value, onChange }) => {
  const [unit, setUnit] = useState<"min" | "h">(value.kind === "interval" && value.minutes % 60 === 0 ? "h" : "min");
  const switchKind = (kind: RoutineSchedule["kind"]) => {
    if (kind === value.kind) return;
    if (kind === "once") onChange({ kind, at: Date.now() + 3_600_000 });
    if (kind === "interval") onChange({ kind, minutes: 60 });
    if (kind === "daily") onChange({ kind, time: "09:00", days: [] });
    if (kind === "cron") onChange({ kind, expr: "0 9 * * 1-5" });
    if (kind === "manual") onChange({ kind });
  };
  return (
    <div className="space-y-2">
      <Segmented<RoutineSchedule["kind"]>
        value={value.kind}
        onChange={switchKind}
        options={[
          { value: "daily", label: "Diario" },
          { value: "interval", label: "Cada…" },
          { value: "once", label: "Una vez" },
          { value: "cron", label: "Cron" },
          { value: "manual", label: "Manual" },
        ]}
      />
      {value.kind === "once" && (
        <input
          type="datetime-local"
          value={toLocalInput(value.at)}
          onChange={(e) => {
            const at = new Date(e.target.value).getTime();
            if (!Number.isNaN(at)) onChange({ kind: "once", at });
          }}
          aria-label="Fecha y hora"
          className="h-8 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white [color-scheme:dark] focus:outline-none"
        />
      )}
      {value.kind === "interval" && (
        <div className="flex items-center gap-2">
          <span className="text-xs text-neutral-400">Cada</span>
          <input
            type="number"
            min={1}
            value={unit === "h" ? value.minutes / 60 : value.minutes}
            onChange={(e) => {
              const n = Math.max(1, Math.round(Number(e.target.value) || 1));
              onChange({ kind: "interval", minutes: unit === "h" ? n * 60 : n });
            }}
            aria-label="Cada cuánto"
            className="h-8 w-20 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white focus:outline-none"
          />
          <div className="w-28">
            <Select
              className={selectCls}
              value={unit}
              onChange={(e) => {
                const u = e.target.value as "min" | "h";
                setUnit(u);
                const n = unit === "h" ? value.minutes / 60 : value.minutes;
                onChange({ kind: "interval", minutes: u === "h" ? n * 60 : n });
              }}
              aria-label="Unidad"
            >
              <option value="min">minutos</option>
              <option value="h">horas</option>
            </Select>
          </div>
        </div>
      )}
      {value.kind === "daily" && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="time"
            value={value.time}
            onChange={(e) => e.target.value && onChange({ ...value, time: e.target.value })}
            aria-label="Hora"
            className="h-8 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white [color-scheme:dark] focus:outline-none"
          />
          <div className="flex gap-1" role="group" aria-label="Días">
            {DAYS.map((d, i) => {
              const on = value.days.length === 0 || value.days.includes(i);
              return (
                <button
                  key={d}
                  type="button"
                  aria-pressed={on}
                  title={DAY_NAMES[i]}
                  onClick={() => {
                    const all = value.days.length === 0 ? [0, 1, 2, 3, 4, 5, 6] : value.days;
                    const next = all.includes(i) ? all.filter((x) => x !== i) : [...all, i].sort();
                    // all seven (or none) is every day
                    onChange({ ...value, days: next.length === 7 || next.length === 0 ? [] : next });
                  }}
                  className={`h-7 w-7 rounded-md text-[11px] cursor-pointer ${on ? "bg-white text-black" : "border border-neutral-800 text-neutral-400 hover:text-white"}`}
                >
                  {d}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {value.kind === "cron" && (
        <div className="space-y-1">
          <TextInput value={value.expr} onChange={(e) => onChange({ kind: "cron", expr: e.target.value })} placeholder="0 9 * * 1-5" className="font-mono" aria-label="Línea cron" />
          <p className="text-[10.5px] text-neutral-500">minuto · hora · día del mes · mes · día de la semana (0 o 7 = domingo). Hora local.</p>
        </div>
      )}
    </div>
  );
};

const RunRow: React.FC<{ run: RoutineRun; onOpen?: () => void }> = ({ run, onOpen }) => (
  <li className="space-y-0.5 rounded-lg border border-neutral-800 px-2.5 py-1.5">
    <div className="flex items-center gap-2 text-[11.5px]">
      <Badge status={run.status} />
      <span className="text-neutral-300">{fmt(run.startedAt)}</span>
      {run.source === "test" && <span className="text-neutral-500">prueba</span>}
      {run.source === "webhook" && <span className="text-neutral-500">webhook</span>}
      <span className="flex-1" />
      {onOpen && (
        <button type="button" onClick={onOpen} className="flex items-center gap-1 text-[11px] text-neutral-400 hover:text-white cursor-pointer">
          <ExternalLink className="h-3 w-3" /> Ver
        </button>
      )}
    </div>
    {(run.error || run.summary) && <p className={`line-clamp-2 text-[11px] ${run.error ? "text-red-300" : "text-neutral-500"}`}>{run.error ?? run.summary}</p>}
  </li>
);

/** Creates or edits one routine, with its run history below. */
const RoutineDetail: React.FC<{ routine: RoutineView | null; owner: string | null; onDone: (id?: string) => void }> = ({ routine, owner, onDone }) => {
  const agents = useTeamStore((s) => s.agents);
  const channels = useTeamStore((s) => s.channels);
  const openThread = useTeamStore((s) => s.openThread);
  const selectChannel = useTeamStore((s) => s.selectChannel);
  const [form, setForm] = useState<Draft>(() =>
    routine
      ? {
          id: routine.id,
          ownerKind: routine.ownerKind,
          owner: routine.owner,
          name: routine.name,
          instruction: routine.instruction,
          schedule: routine.schedule,
          runIn: routine.runIn,
          paused: routine.paused,
          then: routine.then ?? [],
          webhook: routine.webhook ?? null,
        }
      : {
          id: "",
          ownerKind: owner && channels.some((c) => c.id === owner) ? "channel" : "agent",
          owner: owner ?? agents[0]?.id ?? "",
          name: "",
          instruction: "",
          schedule: { kind: "daily", time: "09:00", days: [] },
          runIn: "chat",
          paused: false,
          then: [],
          webhook: null,
        },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  const owners = [
    ...agents.map((a) => ({ value: `agent:${a.id}`, label: a.name, text: a.name, group: "Bots" })),
    ...channels.filter((c) => !c.archived).map((c) => ({ value: `channel:${c.id}`, label: `#${c.name}`, text: c.name, group: "Canales" })),
  ];

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await team.saveRoutine(form);
      onDone(saved.id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const act = (action: "pause" | "resume" | "delete" | "run") =>
    void team
      .routineAction(routine!.id, action)
      .then(() => {
        if (action === "delete") onDone();
        if (action === "run") toast(`Rutina «${routine!.name}» en marcha`);
      })
      .catch((e) => toast(errText(e), "error"));

  const openRun = (run: RoutineRun) => {
    if (form.ownerKind === "channel") selectChannel(form.owner);
    else openThread(form.owner, run.thread);
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <form
        className="mx-auto max-w-xl space-y-3 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {routine && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-neutral-800 px-3 py-2 text-[12px]">
            <AlarmClock className="h-3.5 w-3.5 text-neutral-500" />
            <span className="text-neutral-300">{routine.paused ? "En pausa" : routine.nextRun ? `Próxima: ${fmt(routine.nextRun)}` : "Sin próximas ejecuciones"}</span>
            <span className="flex-1" />
            <button type="button" onClick={() => act("run")} className="flex h-7 items-center gap-1.5 rounded-md bg-white px-2.5 text-[11.5px] font-medium text-black hover:bg-neutral-200 cursor-pointer">
              <Zap className="h-3.5 w-3.5" /> Ejecutar ahora
            </button>
            <button type="button" onClick={() => act(routine.paused ? "resume" : "pause")} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11.5px] text-neutral-300 hover:bg-neutral-900 cursor-pointer">
              {routine.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              {routine.paused ? "Reanudar" : "Pausar"}
            </button>
          </div>
        )}
        <Field label="Nombre">
          <TextInput value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} maxLength={80} placeholder="Ej.: Resumen de la mañana" autoFocus={!routine} />
        </Field>
        <Field label="Para">
          <Select
            className={selectCls}
            value={`${form.ownerKind}:${form.owner}`}
            onChange={(e) => {
              const [kind, ...rest] = e.target.value.split(":");
              setForm((f) => ({ ...f, ownerKind: kind as "agent" | "channel", owner: rest.join(":") }));
            }}
            aria-label="Dueño de la rutina"
            options={owners}
          />
        </Field>
        <Field label="Instrucción" hint={form.ownerKind === "channel" ? "Se publica en el canal en cada ejecución; empieza con @Nombre para elegir quién responde" : "Lo que hace en cada ejecución. Cada una empieza una sesión nueva que lee su conversación reciente"}>
          <textarea value={form.instruction} onChange={(e) => setForm((f) => ({ ...f, instruction: e.target.value }))} rows={5} className={area} placeholder="Ej.: Revisa los issues nuevos del repo y resume los urgentes" />
        </Field>
        <Field label="Cuándo">
          <ScheduleEditor value={form.schedule} onChange={(schedule) => setForm((f) => ({ ...f, schedule }))} />
        </Field>
        {form.ownerKind === "agent" && (
          <Field label="Dónde" hint={form.runIn === "thread" ? "En un hilo propio de la rutina: corre en paralelo y no llena su chat" : "En su chat principal, después de lo que esté haciendo"}>
            <Segmented<"chat" | "thread">
              value={form.runIn}
              onChange={(runIn) => setForm((f) => ({ ...f, runIn }))}
              options={[
                { value: "chat", label: "Su chat" },
                { value: "thread", label: "Hilo propio" },
              ]}
            />
          </Field>
        )}
        {form.ownerKind === "agent" && (
          <Field label="Después, pasar la respuesta a" hint="Cuando una ejecución sale bien, su respuesta llega a estos bots para que sigan con su parte">
            <div className="flex flex-wrap gap-1.5">
              {agents
                .filter((a) => a.id !== form.owner)
                .map((a) => {
                  const on = form.then.includes(a.id);
                  return (
                    <button
                      key={a.id}
                      type="button"
                      aria-pressed={on}
                      onClick={() => setForm((f) => ({ ...f, then: on ? f.then.filter((x) => x !== a.id) : [...f.then, a.id] }))}
                      className={`flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] cursor-pointer ${on ? "bg-white text-black" : "border border-neutral-800 text-neutral-300 hover:border-neutral-600"}`}
                    >
                      {on && <ArrowRight className="h-3 w-3" />}
                      {a.name}
                    </button>
                  );
                })}
            </div>
          </Field>
        )}
        <Field label="Webhook" hint="Una petición POST a esta dirección la ejecuta, con el cuerpo de la petición como datos. Solo desde este ordenador (127.0.0.1)">
          <div className="space-y-1.5">
            <label className="flex items-center gap-2 text-[12px] text-neutral-300 cursor-pointer">
              <input type="checkbox" checked={form.webhook !== null} onChange={(e) => setForm((f) => ({ ...f, webhook: e.target.checked ? routine?.webhook ?? "new" : null }))} />
              Ejecutarla también con un webhook
            </label>
            {routine?.webhookUrl && form.webhook === routine.webhook && (
              <div className="flex items-center gap-2 rounded-md border border-neutral-800 px-2 py-1">
                <Webhook className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
                <code className="min-w-0 flex-1 truncate text-[11px] text-neutral-300">{routine.webhookUrl}</code>
                <CopyButton text={routine.webhookUrl} label="Copiar la dirección" />
              </div>
            )}
            {form.webhook === "new" && <p className="text-[10.5px] text-neutral-500">La dirección aparece al guardar.</p>}
          </div>
        </Field>
        {error && <p className="text-xs leading-relaxed text-red-400 break-words">{error}</p>}
        <div className="flex flex-wrap items-center gap-2 border-t border-neutral-800 pt-3">
          {routine &&
            (confirm ? (
              <button type="button" onClick={() => act("delete")} className="flex h-8 items-center gap-1.5 rounded-md bg-red-500/90 px-2.5 text-[11px] font-medium text-white hover:bg-red-500 cursor-pointer">
                <Trash2 className="h-3.5 w-3.5" /> Borrar la rutina y su historial
              </button>
            ) : (
              <button type="button" onClick={() => setConfirm(true)} className="flex h-8 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11px] text-red-300 hover:bg-red-500/10 cursor-pointer">
                <Trash2 className="h-3.5 w-3.5" /> Borrar
              </button>
            ))}
          <span className="flex-1" />
          <button type="button" onClick={() => onDone()} className="h-8 rounded-md border border-neutral-800 px-3 text-xs text-neutral-300 hover:bg-neutral-900 cursor-pointer">
            {routine ? "Cerrar" : "Cancelar"}
          </button>
          <button type="submit" disabled={busy || !form.name.trim() || !form.instruction.trim() || !form.owner} className="flex h-8 items-center gap-2 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 disabled:opacity-50 cursor-pointer">
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {routine ? "Guardar" : "Crear rutina"}
          </button>
        </div>
        {routine && (
          <section className="space-y-1.5 pt-2">
            <p className="text-[11px] font-medium uppercase tracking-wide text-neutral-500">Ejecuciones</p>
            {routine.runs.length === 0 ? (
              <p className="text-[11.5px] text-neutral-500">Todavía no se ha ejecutado.</p>
            ) : (
              <ul className="space-y-1">
                {routine.runs.map((r) => (
                  <RunRow key={r.id} run={r} onOpen={r.status === "skipped" ? undefined : () => openRun(r)} />
                ))}
              </ul>
            )}
          </section>
        )}
      </form>
    </div>
  );
};

/** Every routine, grouped by its bot or channel; one opens beside the list. */
export const RoutinesPage: React.FC = () => {
  const routines = useTeamStore((s) => s.routines);
  const agents = useTeamStore((s) => s.agents);
  const channels = useTeamStore((s) => s.channels);
  const ownerFilter = useTeamStore((s) => s.routineOwner);
  const showRoutines = useTeamStore((s) => s.showRoutines);
  const refreshRoutines = useTeamStore((s) => s.refreshRoutines);
  const [open, setOpen] = useState<string | "new" | null>(null);

  useEffect(() => {
    void refreshRoutines();
  }, [refreshRoutines]);

  const shown = useMemo(() => routines.filter((r) => !ownerFilter || r.owner === ownerFilter), [routines, ownerFilter]);
  const groups = useMemo(() => {
    const map = new Map<string, RoutineView[]>();
    for (const r of shown) map.set(r.owner, [...(map.get(r.owner) ?? []), r]);
    return [...map.entries()];
  }, [shown]);
  const current = open && open !== "new" ? routines.find((r) => r.id === open) ?? null : null;
  const filterName = ownerFilter ? agents.find((a) => a.id === ownerFilter)?.name ?? channels.find((c) => c.id === ownerFilter)?.name : null;

  const ownerHead = (owner: string) => {
    const a = agents.find((x) => x.id === owner);
    if (a)
      return (
        <>
          <BotAvatar source={a.avatar} size={18} label={a.name} />
          <span className="truncate">{a.name}</span>
        </>
      );
    const c = channels.find((x) => x.id === owner);
    return c ? (
      <>
        <ChannelIcon channel={c} size={18} />
        <span className="truncate">{c.name}</span>
      </>
    ) : (
      <span>{owner}</span>
    );
  };

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-[340px] shrink-0 flex-col border-r border-neutral-800">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-neutral-800 px-4">
          <AlarmClock className="h-4 w-4 text-neutral-400" />
          <span className="text-[13px] font-medium">Rutinas</span>
          <span className="text-[12px] text-neutral-500">{shown.length}</span>
          <span className="flex-1" />
          <CalendarButton />
          <button type="button" onClick={() => setOpen("new")} className="flex h-7 items-center gap-1 rounded-md px-2 text-[12px] text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer">
            <Plus className="h-3.5 w-3.5" /> Nueva
          </button>
        </header>
        {filterName && (
          <div className="flex items-center gap-2 border-b border-neutral-800 px-4 py-1.5 text-[11.5px] text-neutral-400">
            <span className="flex-1 truncate">{`Solo ${filterName}`}</span>
            <button type="button" onClick={() => showRoutines(null)} aria-label="Ver todas" className="text-neutral-500 hover:text-white cursor-pointer">
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {shown.length === 0 && (
            <div className="space-y-2 px-3 py-10 text-center text-[12px] text-neutral-500">
              <p className="text-[13px] text-neutral-300">Sin rutinas todavía</p>
              <p>Una rutina es un encargo que un bot (o un canal) hace solo, a la hora que digas: un resumen cada mañana, revisar algo cada hora… También puedes pedírselo a un bot en su chat.</p>
            </div>
          )}
          {groups.map(([owner, list]) => (
            <section key={owner} className="pt-3">
              <p className="flex items-center gap-2 px-2.5 pb-1 text-[12px] font-medium text-neutral-300">{ownerHead(owner)}</p>
              <div className="space-y-0.5">
                {list.map((r) => {
                  const last = r.runs[0];
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => setOpen(r.id)}
                      className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left cursor-pointer ${open === r.id ? "bg-neutral-900" : "hover:bg-neutral-900/60"} ${r.paused ? "opacity-60" : ""}`}
                    >
                      <AlarmClock className="mt-0.5 h-4 w-4 shrink-0 text-neutral-500" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="min-w-0 flex-1 truncate text-[12.5px] text-white">{r.name}</span>
                          {last && <Badge status={last.status} />}
                        </span>
                        <span className="block truncate text-[11px] text-neutral-500">
                          {`${describeSchedule(r.schedule)} · ${r.paused ? "en pausa" : r.nextRun ? fmt(r.nextRun) : "terminada"}`}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {open ? (
          <>
            <header className="flex h-12 shrink-0 items-center gap-2 border-b border-neutral-800 px-4">
              <span className="min-w-0 truncate text-[13px] font-medium">{current ? current.name : "Nueva rutina"}</span>
              {current && <span className="truncate text-[12px] text-neutral-500">{describeSchedule(current.schedule)}</span>}
            </header>
            <RoutineDetail key={open} routine={current} owner={ownerFilter} onDone={(id) => void refreshRoutines().then(() => setOpen(id ?? null))} />
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-[12px] text-neutral-500">Elige una rutina o crea una nueva</div>
        )}
      </div>
    </div>
  );
};

const errMsg = (e: unknown) => String(e).replace(/^Error:\s*/, "");

/** The coming runs of the routines (and scheduled workflows) for a calendar app: an .ics file or a local address */
const CalendarButton: React.FC = () => {
  const [at, setAt] = useState<DOMRect | null>(null);
  return (
    <>
      <button
        type="button"
        onClick={(e) => setAt(e.currentTarget.getBoundingClientRect())}
        title="Ver las rutinas en tu calendario"
        aria-label="Ver las rutinas en tu calendario"
        className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer"
      >
        <CalendarDays className="h-3.5 w-3.5" />
      </button>
      {at && (
        <DockPopupMenu
          anchor={at}
          onClose={() => setAt(null)}
          label="Calendario de rutinas"
          rows={[
            {
              label: "Descargar calendario (.ics)",
              onClick: () =>
                void team
                  .calendarExport()
                  .then((path) => {
                    toast(t("Guardado en {path}", { path }));
                    void openInExplorer(path).catch(() => {});
                  })
                  .catch((e) => toast(errMsg(e), "error")),
            },
            {
              label: "Copiar enlace del calendario",
              onClick: () =>
                void team
                  .calendarUrl()
                  .then((url) => navigator.clipboard.writeText(url))
                  .then(() => toast("Enlace copiado. Añádelo como calendario de internet en Outlook o Thunderbird de este equipo; se actualiza solo."))
                  .catch((e) => toast(errMsg(e), "error")),
            },
          ]}
        />
      )}
    </>
  );
};
