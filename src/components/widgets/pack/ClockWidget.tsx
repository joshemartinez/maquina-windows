import React, { useState } from "react";
import { BellRing, Pause, Play, Plus, RotateCcw, SkipForward, Trash2, Volume2, X } from "lucide-react";
import type { WidgetConfig, WorkspaceNode } from "../../../types/workspace";
import { clockText, dayKey, phaseMs, stopwatchText, uid, useProductivityStore, type PomodoroPhase } from "../../../store/useProductivityStore";
import { useWorkspaceStore } from "../../../store/useWorkspaceStore";
import { playChime } from "../../../lib/useProductivityEngine";
import { MiniSelect, Segmented, ToolButton } from "../../ui/kit";
import { Btn, Empty, Field, Ring, Shell, Tabs, TimePicker, sentenceCase, useNow } from "./ui";
import { currentLocale, useLanguage } from "../../../lib/i18n";

type ClockStyle = "digital" | "analog" | "flip" | "minimal";

interface ClockNodeConfig {
  clockStyle?: ClockStyle;
  clock12h?: boolean;
  clockSeconds?: boolean;
}

const STYLES: { id: ClockStyle; label: string }[] = [
  { id: "digital", label: "Digital" },
  { id: "analog", label: "Analógico" },
  { id: "flip", label: "Tarjetas" },
  { id: "minimal", label: "Minimal" },
];

const DAYS = [
  { n: 1, l: "L" },
  { n: 2, l: "M" },
  { n: 3, l: "X" },
  { n: 4, l: "J" },
  { n: 5, l: "V" },
  { n: 6, l: "S" },
  { n: 0, l: "D" },
];

const ZONES = [
  "America/Mexico_City",
  "America/New_York",
  "America/Los_Angeles",
  "America/Bogota",
  "America/Argentina/Buenos_Aires",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Madrid",
  "Europe/Berlin",
  "Europe/Moscow",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Auckland",
];

const city = (zone: string) => zone.split("/").pop()?.replace(/_/g, " ") ?? zone;

function timeIn(zone: string, now: number, use12h: boolean): string {
  try {
    return new Intl.DateTimeFormat(currentLocale(), {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: use12h,
    }).format(now);
  } catch {
    return "--:--";
  }
}

const PHASE: Record<PomodoroPhase, { name: string; tone: string }> = {
  focus: { name: "Enfoque", tone: "#f87171" },
  short: { name: "Pausa corta", tone: "#34d399" },
  long: { name: "Pausa larga", tone: "#38bdf8" },
};

/** Clock with customizable face appearances, world time, alarms, timers, stopwatch and pomodoro. */
export const ClockWidget: React.FC<{ node: WorkspaceNode }> = ({ node }) => {
  // dates and names are drawn in the language of the interface: draw again when it changes
  useLanguage((st) => st.lang);
  const updateNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);
  const cfg = node.config as WidgetConfig & ClockNodeConfig;

  const [tab, setTab] = useState("alarms");
  const [style, setStyle] = useState<ClockStyle>(cfg.clockStyle || "digital");
  const [use12h, setUse12h] = useState<boolean>(cfg.clock12h ?? false);
  const [showSeconds, setShowSeconds] = useState<boolean>(cfg.clockSeconds ?? true);

  const now = useNow(250);
  const date = new Date(now);
  const zones = useProductivityStore((s) => s.zones);
  const patch = useProductivityStore((s) => s.patch);
  const [addingZone, setAddingZone] = useState(false);

  const saveClockCfg = (next: Partial<ClockNodeConfig>) => {
    updateNodeConfig(node.id, next as Partial<WidgetConfig>);
  };

  const rawHours = date.getHours();
  const displayHoursNum = use12h ? rawHours % 12 || 12 : rawHours;
  const hhStr = String(displayHoursNum).padStart(2, "0");
  const mmStr = String(date.getMinutes()).padStart(2, "0");
  const ssStr = String(date.getSeconds()).padStart(2, "0");
  const ampm = rawHours >= 12 ? "PM" : "AM";
  const dateLine = sentenceCase(date.toLocaleDateString(currentLocale(), {
    weekday: "long",
    day: "numeric",
    month: "long",
  }));

  // Analog angles
  const secFloat = date.getSeconds() + date.getMilliseconds() / 1000;
  const minFloat = date.getMinutes() + secFloat / 60;
  const hourFloat = (rawHours % 12) + minFloat / 60;
  const hourDeg = hourFloat * 30;
  const minDeg = minFloat * 6;
  const secDeg = secFloat * 6;

  return (
    <Shell>
      <div className="shrink-0 px-4 pb-2.5 pt-2">
        {/* Appearance */}
        <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
          <Segmented<ClockStyle>
            value={style}
            onChange={(v) => {
              setStyle(v);
              saveClockCfg({ clockStyle: v });
            }}
            options={STYLES.map((s) => ({ value: s.id, label: s.label }))}
          />
          <div className="flex items-center gap-1">
            <Segmented
              value={use12h ? "12" : "24"}
              onChange={(v) => {
                setUse12h(v === "12");
                saveClockCfg({ clock12h: v === "12" });
              }}
              options={[
                { value: "24", label: "24 h" },
                { value: "12", label: "12 h" },
              ]}
            />
            <ToolButton
              active={showSeconds}
              aria-pressed={showSeconds}
              onClick={() => {
                const next = !showSeconds;
                setShowSeconds(next);
                saveClockCfg({ clockSeconds: next });
              }}
              title="Mostrar segundos"
              className="!h-6"
            >
              Seg
            </ToolButton>
          </div>
        </div>

        {/* Clock Faces */}
        {style === "digital" && (
          <div className="flex items-end justify-between gap-3">
            <div>
              <div className="flex items-baseline font-mono text-4xl font-light tabular-nums tracking-tight">
                <span>{`${hhStr}:${mmStr}`}</span>
                {showSeconds && <span className="ml-1 text-xl text-neutral-500">{ssStr}</span>}
                {use12h && <span className="ml-1.5 text-xs text-neutral-500">{ampm}</span>}
              </div>
              <div className="mt-0.5 text-neutral-500">{dateLine}</div>
            </div>
          </div>
        )}

        {style === "analog" && (
          <div className="flex items-center gap-4 py-1">
            <svg width={112} height={112} viewBox="0 0 120 120" className="shrink-0">
              <circle cx="60" cy="60" r="56" fill="var(--card)" stroke="var(--border)" strokeWidth="2" />
              {Array.from({ length: 60 }, (_, i) => {
                const isHour = i % 5 === 0;
                const angle = (i * 6 * Math.PI) / 180;
                const rOuter = 52;
                const rInner = isHour ? 45 : 49;
                const x1 = 60 + rInner * Math.sin(angle);
                const y1 = 60 - rInner * Math.cos(angle);
                const x2 = 60 + rOuter * Math.sin(angle);
                const y2 = 60 - rOuter * Math.cos(angle);
                return (
                  <line
                    key={i}
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={isHour ? "var(--muted-foreground)" : "var(--input)"}
                    strokeWidth={isHour ? 1.8 : 0.9}
                    strokeLinecap="round"
                  />
                );
              })}
              {/* Hour hand */}
              <line
                x1="60"
                y1="60"
                x2="60"
                y2="30"
                stroke="var(--foreground)"
                strokeWidth="3.2"
                strokeLinecap="round"
                transform={`rotate(${hourDeg} 60 60)`}
              />
              {/* Minute hand */}
              <line
                x1="60"
                y1="60"
                x2="60"
                y2="18"
                stroke="var(--foreground)"
                strokeWidth="2.2"
                strokeLinecap="round"
                transform={`rotate(${minDeg} 60 60)`}
              />
              {/* Second hand */}
              {showSeconds && (
                <g transform={`rotate(${secDeg} 60 60)`}>
                  <line x1="60" y1="68" x2="60" y2="14" stroke="var(--primary)" strokeWidth="1.2" strokeLinecap="round" />
                  <circle cx="60" cy="60" r="2.8" fill="var(--primary)" />
                </g>
              )}
              {!showSeconds && <circle cx="60" cy="60" r="2.8" fill="var(--foreground)" />}
            </svg>
            <div className="min-w-0">
              <div className="font-mono text-2xl font-light tabular-nums text-white">
                {`${hhStr}:${mmStr}`}
                {showSeconds && <span className="ml-1 text-sm text-neutral-500">{ssStr}</span>}
                {use12h && <span className="ml-1.5 text-[11px] text-neutral-400">{ampm}</span>}
              </div>
              <div className="mt-1 text-neutral-500 leading-snug">{dateLine}</div>
            </div>
          </div>
        )}

        {style === "flip" && (
          <div>
            <div className="flex items-center gap-1.5">
              <div className="relative flex h-12 w-14 items-center justify-center rounded-lg border border-neutral-800 bg-neutral-950 font-mono text-2xl font-semibold tabular-nums">
                <span>{hhStr}</span>
                <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-black" />
              </div>
              <span className="font-mono text-xl text-neutral-600">:</span>
              <div className="relative flex h-12 w-14 items-center justify-center rounded-lg border border-neutral-800 bg-neutral-950 font-mono text-2xl font-semibold tabular-nums">
                <span>{mmStr}</span>
                <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-black" />
              </div>
              {showSeconds && (
                <>
                  <span className="font-mono text-xl text-neutral-600">:</span>
                  <div className="relative flex h-12 w-12 items-center justify-center rounded-lg border border-neutral-800 bg-neutral-950 font-mono text-lg font-medium tabular-nums text-neutral-400">
                    <span>{ssStr}</span>
                    <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-black" />
                  </div>
                </>
              )}
              {use12h && (
                <span className="ml-1 rounded border border-neutral-800 bg-neutral-950 px-1.5 py-0.5 font-mono text-[10px] font-medium text-neutral-400">
                  {ampm}
                </span>
              )}
            </div>
            <div className="mt-1.5 text-neutral-500">{dateLine}</div>
          </div>
        )}

        {style === "minimal" && (
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between">
              <div className="font-sans text-5xl font-extralight tracking-tighter tabular-nums text-white">
                {`${hhStr}:${mmStr}`}
                {showSeconds && <span className="ml-1.5 font-mono text-lg font-light text-neutral-500">{ssStr}</span>}
                {use12h && <span className="ml-1.5 text-xs font-normal tracking-normal text-neutral-500">{ampm}</span>}
              </div>
              <span className="text-[11px] text-neutral-500">{dateLine}</span>
            </div>
            <div className="h-0.5 w-full overflow-hidden rounded-full bg-neutral-900">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${(secFloat / 60) * 100}%`, background: "var(--primary)" }}
              />
            </div>
          </div>
        )}

        {/* World time zones */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {zones.map((z) => (
            <span key={z} className="group inline-flex items-center gap-1.5 rounded-md border border-neutral-800 px-2 py-1 text-[11px]">
              <span className="text-neutral-500">{city(z)}</span>
              <span className="font-mono tabular-nums">{timeIn(z, now, use12h)}</span>
              <button
                type="button"
                aria-label={`Quitar ${city(z)}`}
                onClick={() => patch((d) => ({ zones: d.zones.filter((x) => x !== z) }))}
                className="hidden text-neutral-600 hover:text-white group-hover:block cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {addingZone ? (
            <div className="inline-flex items-center gap-1">
              <MiniSelect
                autoFocus
                value=""
                placeholder="Ciudad…"
                aria-label="Seleccionar ciudad"
                onChange={(e) => {
                  const z = e.target.value;
                  if (z) patch((d) => ({ zones: d.zones.includes(z) ? d.zones : [...d.zones, z] }));
                  setAddingZone(false);
                }}
                className="min-w-[130px] bg-neutral-950"
              >
                {ZONES.filter((z) => !zones.includes(z)).map((z) => (
                  <option key={z} value={z}>
                    {city(z)}
                  </option>
                ))}
              </MiniSelect>
              <button
                type="button"
                aria-label="Cancelar"
                onClick={() => setAddingZone(false)}
                className="flex h-6 w-6 items-center justify-center rounded-md border border-neutral-800 text-neutral-500 hover:text-white cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              title="Añadir ciudad"
              aria-label="Añadir ciudad"
              onClick={() => setAddingZone(true)}
              className="flex h-6 w-6 items-center justify-center rounded-md border border-dashed border-neutral-800 text-neutral-600 hover:text-white cursor-pointer"
            >
              <Plus className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      <Tabs
        tabs={[
          { id: "alarms", label: "Alarmas" },
          { id: "timers", label: "Temporizadores" },
          { id: "watch", label: "Cronómetro" },
          { id: "pomodoro", label: "Pomodoro" },
        ]}
        value={tab}
        onChange={setTab}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === "alarms" && <Alarms />}
        {tab === "timers" && <Timers now={now} />}
        {tab === "watch" && <Watch now={now} />}
        {tab === "pomodoro" && <Pomodoro now={now} />}
      </div>
    </Shell>
  );
};

const Alarms: React.FC = () => {
  const alarms = useProductivityStore((s) => s.alarms);
  const patch = useProductivityStore((s) => s.patch);
  const [time, setTime] = useState("07:30");
  const [label, setLabel] = useState("");
  const [days, setDays] = useState<number[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const sorted = [...alarms].sort((a, b) => a.time.localeCompare(b.time));

  const addQuickAlarm = (offsetMinutes: number | null, fixedTime?: string, presetLabel?: string) => {
    let targetTime = fixedTime || "08:00";
    if (offsetMinutes !== null) {
      const d = new Date(Date.now() + offsetMinutes * 60_000);
      targetTime = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }
    patch((d) => ({
      alarms: [
        ...d.alarms,
        {
          id: uid(),
          time: targetTime,
          label: presetLabel || "Alarma rápida",
          days: [],
          enabled: true,
        },
      ],
    }));
  };

  return (
    <div className="space-y-2 p-3">
      <div className="space-y-2 rounded-lg border border-neutral-900 p-2.5">
        <div className="flex items-center gap-2">
          <TimePicker value={time} onChange={setTime} aria-label="Hora de la alarma" />
          <Field
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && time) {
                patch((d) => ({ alarms: [...d.alarms, { id: uid(), time, label: label.trim(), days, enabled: true }] }));
                setLabel("");
              }
            }}
            placeholder="Nombre (opcional)"
            className="flex-1"
          />
        </div>
        <div className="flex items-center gap-1">
          {DAYS.map((d) => (
            <button
              key={d.n}
              type="button"
              aria-pressed={days.includes(d.n)}
              onClick={() => setDays((cur) => (cur.includes(d.n) ? cur.filter((x) => x !== d.n) : [...cur, d.n]))}
              className={`h-6 w-6 rounded-full text-[10px] cursor-pointer ${
                days.includes(d.n) ? "bg-white text-black font-medium" : "border border-neutral-800 text-neutral-500 hover:text-white"
              }`}
            >
              {d.l}
            </button>
          ))}
          <span className="ml-1 text-[10px] text-neutral-600">{days.length ? "" : "una vez"}</span>
          <Btn
            tone="solid"
            className="ml-auto"
            disabled={!time}
            onClick={() => {
              patch((d) => ({ alarms: [...d.alarms, { id: uid(), time, label: label.trim(), days, enabled: true }] }));
              setLabel("");
            }}
          >
            Añadir
          </Btn>
        </div>
        <div className="flex flex-wrap items-center gap-1 border-t border-neutral-900 pt-2">
          <Btn className="h-6 px-2 text-[11px]" onClick={() => addQuickAlarm(10, undefined, "En 10 min")}>
            +10 min
          </Btn>
          <Btn className="h-6 px-2 text-[11px]" onClick={() => addQuickAlarm(30, undefined, "En 30 min")}>
            +30 min
          </Btn>
          <Btn className="h-6 px-2 text-[11px]" onClick={() => addQuickAlarm(null, "08:00", "Mañana 08:00")}>
            Mañana 08:00
          </Btn>
          <button
            type="button"
            onClick={() => playChime("alarm")}
            className="ml-auto inline-flex h-6 items-center gap-1 rounded-md border border-neutral-800 px-2 text-[11px] text-neutral-400 hover:border-neutral-600 hover:text-white cursor-pointer"
            title="Escuchar el sonido de la alarma"
          >
            <Volume2 className="h-3 w-3" /> Probar tono
          </button>
        </div>
      </div>

      {!sorted.length && <Empty>Sin alarmas. Suenan aunque este widget esté cerrado, mientras Maquina esté abierta.</Empty>}
      {sorted.map((a) => {
        const isEditing = editingId === a.id;
        return (
          <div key={a.id} className="rounded-lg border border-neutral-900 px-3 py-2 space-y-2">
            <div className="flex items-center gap-3">
              <TimePicker
                value={a.time}
                onChange={(nextTime) =>
                  patch((d) => ({
                    alarms: d.alarms.map((x) => (x.id === a.id ? { ...x, time: nextTime } : x)),
                  }))
                }
                aria-label={`Cambiar hora de ${a.label || "alarma"}`}
                className={!a.enabled ? "opacity-50" : ""}
              />
              <button
                type="button"
                onClick={() => setEditingId(isEditing ? null : a.id)}
                className="min-w-0 flex-1 text-left cursor-pointer group"
                title="Clic para editar nombre y días"
              >
                <p className={`truncate group-hover:text-white ${a.enabled ? "text-neutral-100" : "text-neutral-600"}`}>
                  {a.label || "Alarma"}
                </p>
                <p className="text-[10px] text-neutral-600">
                  {a.days.length ? DAYS.filter((d) => a.days.includes(d.n)).map((d) => d.l).join(" ") : "Una vez"}
                </p>
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={a.enabled}
                aria-label="Activar"
                onClick={() => patch((d) => ({ alarms: d.alarms.map((x) => (x.id === a.id ? { ...x, enabled: !x.enabled } : x)) }))}
                data-no-press=""
                className="ios-switch ios-switch--sm"
              >
                <span className="ios-switch-knob" />
              </button>
              <button
                type="button"
                aria-label="Borrar alarma"
                onClick={() => patch((d) => ({ alarms: d.alarms.filter((x) => x.id !== a.id) }))}
                className="text-neutral-600 hover:text-red-400 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>

            {isEditing && (
              <div className="space-y-2 border-t border-neutral-900 pt-2">
                <Field
                  value={a.label}
                  onChange={(e) =>
                    patch((d) => ({
                      alarms: d.alarms.map((x) => (x.id === a.id ? { ...x, label: e.target.value } : x)),
                    }))
                  }
                  placeholder="Nombre de la alarma"
                  className="w-full"
                />
                <div className="flex items-center gap-1">
                  {DAYS.map((d) => {
                    const active = a.days.includes(d.n);
                    return (
                      <button
                        key={d.n}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          patch((st) => ({
                            alarms: st.alarms.map((x) =>
                              x.id === a.id
                                ? { ...x, days: active ? x.days.filter((day) => day !== d.n) : [...x.days, d.n] }
                                : x
                            ),
                          }))
                        }
                        className={`h-6 w-6 rounded-full text-[10px] cursor-pointer ${
                          active ? "bg-white text-black font-medium" : "border border-neutral-800 text-neutral-500 hover:text-white"
                        }`}
                      >
                        {d.l}
                      </button>
                    );
                  })}
                  <Btn className="ml-auto h-6 px-2 text-[11px]" onClick={() => setEditingId(null)}>
                    Listo
                  </Btn>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

const PRESETS = [1, 5, 10, 15, 25, 45, 60];

const Timers: React.FC<{ now: number }> = ({ now }) => {
  const timers = useProductivityStore((s) => s.timers);
  const patch = useProductivityStore((s) => s.patch);
  const [min, setMin] = useState("");
  const [label, setLabel] = useState("");

  const create = (minutes: number) => {
    const ms = Math.round(minutes * 60_000);
    if (!(ms > 0)) return;
    patch((d) => ({ timers: [...d.timers, { id: uid(), label: label.trim(), totalMs: ms, remainingMs: ms, running: true, endsAt: Date.now() + ms }] }));
    setMin("");
  };

  return (
    <div className="space-y-2 p-3">
      <div className="space-y-2 rounded-lg border border-neutral-900 p-2.5">
        <div className="flex flex-wrap gap-1">
          {PRESETS.map((m) => (
            <Btn key={m} onClick={() => create(m)} className="h-6 px-2 text-[11px]">
              {m >= 60 ? `${m / 60} h` : `${m} min`}
            </Btn>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <Field value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Nombre (opcional)" className="flex-1" />
          <Field value={min} onChange={(e) => setMin(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="min" inputMode="decimal" className="w-16 text-center" onKeyDown={(e) => e.key === "Enter" && create(Number(min))} />
          <Btn tone="solid" disabled={!(Number(min) > 0)} onClick={() => create(Number(min))}>
            Iniciar
          </Btn>
        </div>
      </div>
      {!timers.length && <Empty>Sin temporizadores. Elige un tiempo rápido o escribe los minutos.</Empty>}
      {timers.map((t) => {
        const left = t.running && t.endsAt ? Math.max(0, t.endsAt - now) : t.remainingMs;
        const done = left <= 0;
        return (
          <div key={t.id} className="flex items-center gap-3 rounded-lg border border-neutral-900 px-3 py-2">
            <Ring value={t.totalMs ? left / t.totalMs : 0} size={44} stroke={4} tone={done ? "#34d399" : "#e5e5e5"}>
              {done ? <BellRing className="h-4 w-4 text-emerald-400" /> : null}
            </Ring>
            <div className="min-w-0 flex-1">
              <p className="font-mono text-lg tabular-nums">{done ? "00:00" : clockText(left)}</p>
              <p className="truncate text-[10px] text-neutral-500">{t.label || `${Math.round(t.totalMs / 60000)} min`}</p>
            </div>
            {!done && (
              <Btn
                aria-label={t.running ? "Pausar" : "Seguir"}
                onClick={() =>
                  patch((d) => ({
                    timers: d.timers.map((x) => (x.id === t.id ? (x.running ? { ...x, running: false, remainingMs: Math.max(0, (x.endsAt ?? Date.now()) - Date.now()), endsAt: undefined } : { ...x, running: true, endsAt: Date.now() + x.remainingMs }) : x)),
                  }))
                }
              >
                {t.running ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              </Btn>
            )}
            <Btn aria-label="Reiniciar" onClick={() => patch((d) => ({ timers: d.timers.map((x) => (x.id === t.id ? { ...x, running: true, remainingMs: x.totalMs, endsAt: Date.now() + x.totalMs } : x)) }))}>
              <RotateCcw className="h-3.5 w-3.5" />
            </Btn>
            <button type="button" aria-label="Borrar temporizador" onClick={() => patch((d) => ({ timers: d.timers.filter((x) => x.id !== t.id) }))} className="text-neutral-600 hover:text-red-400 cursor-pointer">
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};

const Watch: React.FC<{ now: number }> = ({ now }) => {
  const sw = useProductivityStore((s) => s.stopwatch);
  const patch = useProductivityStore((s) => s.patch);
  const elapsed = sw.running && sw.startedAt ? sw.elapsedMs + (now - sw.startedAt) : sw.elapsedMs;
  const start = () => patch(() => ({ stopwatch: { ...sw, running: true, startedAt: Date.now() } }));
  const pause = () => patch(() => ({ stopwatch: { ...sw, running: false, elapsedMs: elapsed, startedAt: undefined } }));
  return (
    <div className="space-y-3 p-4">
      <p className="text-center font-mono text-4xl font-light tabular-nums">{stopwatchText(elapsed)}</p>
      <div className="flex justify-center gap-2">
        {sw.running ? (
          <>
            <Btn onClick={() => patch(() => ({ stopwatch: { ...sw, laps: [elapsed, ...sw.laps] } }))}>Vuelta</Btn>
            <Btn tone="solid" onClick={pause}>
              Pausar
            </Btn>
          </>
        ) : (
          <>
            <Btn disabled={!elapsed} onClick={() => patch(() => ({ stopwatch: { running: false, elapsedMs: 0, laps: [] } }))}>
              Reiniciar
            </Btn>
            <Btn tone="solid" onClick={start}>
              {elapsed ? "Seguir" : "Iniciar"}
            </Btn>
          </>
        )}
      </div>
      {sw.laps.length > 0 && (
        <ol className="space-y-1 font-mono text-[11px] tabular-nums">
          {sw.laps.map((lap, i) => (
            <li key={`${lap}-${i}`} className="flex justify-between rounded-md border border-neutral-900 px-3 py-1">
              <span className="text-neutral-500">{`Vuelta ${sw.laps.length - i}`}</span>
              <span>{stopwatchText(lap)}</span>
              <span className="text-neutral-600">+{stopwatchText(lap - (sw.laps[i + 1] ?? 0))}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
};

const Pomodoro: React.FC<{ now: number }> = ({ now }) => {
  const p = useProductivityStore((s) => s.pomodoro);
  const patch = useProductivityStore((s) => s.patch);
  const left = p.running && p.endsAt ? Math.max(0, p.endsAt - now) : p.remainingMs;
  const total = phaseMs(p, p.phase);
  const info = PHASE[p.phase];
  const today = p.doneDay === dayKey() ? p.doneToday : 0;

  const go = (phase: PomodoroPhase, run: boolean) => {
    const ms = phaseMs(p, phase);
    patch(() => ({ pomodoro: { ...p, phase, running: run, remainingMs: ms, endsAt: run ? Date.now() + ms : undefined } }));
  };
  const setMinutes = (key: "focusMin" | "shortMin" | "longMin", v: string) => {
    const n = Math.min(180, Math.max(1, Math.round(Number(v) || 1)));
    const next = { ...p, [key]: n };
    patch(() => ({ pomodoro: { ...next, remainingMs: p.running ? p.remainingMs : phaseMs(next, next.phase) } }));
  };

  return (
    <div className="flex flex-col items-center gap-3 p-4">
      <div className="flex gap-1">
        {(Object.keys(PHASE) as PomodoroPhase[]).map((ph) => (
          <button key={ph} type="button" onClick={() => go(ph, false)} className={`h-6 rounded-md px-2.5 text-[11px] cursor-pointer ${p.phase === ph ? "bg-neutral-800 text-white" : "text-neutral-500 hover:text-white"}`}>
            {PHASE[ph].name}
          </button>
        ))}
      </div>
      <Ring value={total ? left / total : 0} size={150} stroke={9} tone={info.tone}>
        <div className="text-center">
          <p className="font-mono text-3xl tabular-nums">{clockText(left)}</p>
          <p className="text-[11px]" style={{ color: info.tone }}>
            {info.name}
          </p>
        </div>
      </Ring>
      <div className="flex gap-2">
        <Btn aria-label="Reiniciar fase" onClick={() => go(p.phase, false)}>
          <RotateCcw className="h-3.5 w-3.5" />
        </Btn>
        <Btn
          tone="solid"
          className="w-24"
          onClick={() =>
            p.running
              ? patch(() => ({ pomodoro: { ...p, running: false, remainingMs: left, endsAt: undefined } }))
              : patch(() => ({ pomodoro: { ...p, running: true, endsAt: Date.now() + left, doneDay: dayKey(), doneToday: today } }))
          }
        >
          {p.running ? "Pausar" : "Empezar"}
        </Btn>
        <Btn aria-label="Saltar a la siguiente fase" onClick={() => go(p.phase === "focus" ? "short" : "focus", p.running)}>
          <SkipForward className="h-3.5 w-3.5" />
        </Btn>
      </div>
      <div className="flex items-center gap-2 text-[11px] text-neutral-500">
        <span>
          {today} {today === 1 ? "sesión de enfoque hoy" : "sesiones de enfoque hoy"}
        </span>
        {today > 0 && (
          <span className="inline-flex items-center gap-1" aria-hidden="true">
            {Array.from({ length: Math.min(today, 8) }).map((_, i) => (
              <span key={i} className="h-2 w-2 rounded-full" style={{ background: "var(--primary)" }} />
            ))}
          </span>
        )}
      </div>
      <div className="flex items-center gap-3 text-[11px] text-neutral-500">
        {(
          [
            ["focusMin", "Enfoque"],
            ["shortMin", "Pausa"],
            ["longMin", "Larga"],
          ] as const
        ).map(([key, name]) => (
          <label key={key} className="flex items-center gap-1">
            {name}
            <Field value={p[key]} onChange={(e) => setMinutes(key, e.target.value)} inputMode="numeric" className="w-10 text-center" aria-label={`${name} en minutos`} />
          </label>
        ))}
        <span>min</span>
      </div>
    </div>
  );
};
