import React, { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, Feather, Gamepad2, Gauge, History, Loader2, Settings2, ShieldCheck, ShieldOff, TrendingUp, Waves, X, Zap } from "lucide-react";
import { Bar } from "../widgets/pack/ui";
import { formatBytes, usageToneColor } from "../../lib/systemStatsFormat";
import {
  LEVEL_HINT,
  LEVEL_LABEL,
  MEMORY_LEVELS,
  SOURCE_LABEL,
  STEP_LABEL,
  TUNED_TEXT,
  etaText,
  VERDICT_HINT,
  VERDICT_LABEL,
  memorySegments,
  missedAdmin,
  pressureOf,
  stepDetail,
  usedOf,
  type MemCleanRecord,
  type MemoryLevel,
} from "../../lib/memoryCleaner";
import { useMemoryCleanerStore } from "../../store/useMemoryCleanerStore";
import { MemoryDiagnosisBlock, MemoryTimeline } from "./MemoryCleanerInsights";
import { useSettingsStore } from "../../store/useSettingsStore";
import { t } from "../../lib/i18n";

const POLL_MS = 2000;

/** Colours of the memory bar; one place, so the legend and the bar agree. */
const SEGMENT_COLOURS = {
  "--mem-in-use": "#3b82f6",
  "--mem-compressed": "#a855f7",
  "--mem-modified": "#f59e0b",
  "--mem-standby": "#14b8a6",
  "--mem-free": "color-mix(in srgb, var(--foreground) 16%, transparent)",
} as React.CSSProperties;

const LEVEL_ICON: Record<MemoryLevel, React.ReactNode> = {
  light: <Feather size={13} aria-hidden="true" />,
  normal: <Waves size={13} aria-hidden="true" />,
  deep: <Zap size={13} aria-hidden="true" />,
};

const PRESSURE_LABEL = { low: "Presión baja", medium: "Presión media", high: "Presión alta" } as const;
const PRESSURE_TONE = { low: "#22c55e", medium: "#f59e0b", high: "#ef4444" } as const;

const VERDICT_TONE: Record<MemCleanRecord["verdict"], string> = {
  pending: "var(--muted-foreground)",
  useful: "#22c55e",
  little: "var(--muted-foreground)",
  temporary: "#f59e0b",
  counterproductive: "#ef4444",
};

function signedBytes(bytes: number): string {
  if (bytes < 0) return `−${formatBytes(-bytes)}`;
  return formatBytes(bytes);
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** What a record gained, in one figure: the available memory for a cleaning, the free memory for «Vaciar caché». */
const gainOf = (record: MemCleanRecord) => (record.level === "cache" ? record.toFree ?? 0 : record.freed);

function autoText(state: string, remaining: number | null, threshold: number): string {
  if (state === "cooldown" && remaining !== null) return t("Esperando {min} min antes de volver a limpiar", { min: Math.max(1, Math.ceil(remaining / 60)) });
  if (state === "fullscreen") return t("En pausa: hay una app a pantalla completa");
  if (state === "calm") return t("RAM alta, pero Windows no lee del disco: no hace falta limpiar");
  return t("Limpiará cuando la RAM pase del {pct} %", { pct: threshold });
}

const VerdictChip: React.FC<{ record: MemCleanRecord }> = ({ record }) => (
  <span
    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1.5 py-px text-[10.5px] font-medium"
    style={{ color: VERDICT_TONE[record.verdict], background: "color-mix(in srgb, currentColor 12%, transparent)" }}
    title={t(VERDICT_HINT[record.verdict])}
  >
    {record.verdict === "pending" && <Loader2 size={9} className="animate-spin" aria-hidden="true" />}
    {t(VERDICT_LABEL[record.verdict])}
  </span>
);

const ResultCard: React.FC<{ record: MemCleanRecord; onElevate: () => void; canElevate: boolean }> = ({ record, onElevate, canElevate }) => {
  const [open, setOpen] = useState(false);
  const f = record.followup;
  return (
    <div className="memclean-result rounded-xl border border-[var(--border)] bg-[var(--secondary)]/45 px-2.5 py-2 space-y-1.5" data-testid="memclean-result">
      <div className="flex items-center gap-2">
        <span className="text-[11.5px] font-medium text-[var(--foreground)]">
          {record.level === "cache"
            ? gainOf(record) > 0
              ? t("{size} de caché pasaron a libre", { size: formatBytes(gainOf(record)) })
              : t("No había caché que vaciar")
            : record.freed > 0
              ? t("Liberados {size}", { size: formatBytes(record.freed) })
              : t("Sin cambios en la RAM en uso")}
        </span>
        <VerdictChip record={record} />
        <button
          type="button"
          className="ml-auto inline-flex items-center gap-0.5 text-[10.5px] text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {t("Detalles")}
          <ChevronDown size={11} style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform .15s" }} aria-hidden="true" />
        </button>
      </div>
      <p className="text-[10.5px] text-[var(--muted-foreground)]">
        {[
          t(LEVEL_LABEL[record.level]),
          t(SOURCE_LABEL[record.source]),
          clock(record.at),
          f && record.level !== "cache" ? t("a los 90 s seguían libres {size}", { size: signedBytes(f.kept) }) : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {open && (
        <ul className="space-y-0.5 pt-0.5">
          {record.steps.map((step) => {
            const detail = stepDetail(step);
            const extra = step.ok
              ? [step.count !== null && step.step === "trim_processes" ? t("{n} programas", { n: step.count }) : null, step.bytes ? formatBytes(step.bytes) : null]
                  .filter(Boolean)
                  .join(" · ")
              : "";
            return (
              <li key={step.step} className="flex items-baseline gap-1.5 text-[10.5px]">
                <span aria-hidden="true" style={{ color: step.ok ? "#22c55e" : step.skipped ? "var(--muted-foreground)" : "#f59e0b" }}>
                  {step.ok ? "✓" : step.skipped ? "–" : "!"}
                </span>
                <span className="text-[var(--foreground)]">{t(STEP_LABEL[step.step] ?? step.step)}</span>
                <span className="ml-auto truncate text-right font-mono tabular-nums text-[var(--muted-foreground)]">
                  {[extra, detail ? t(detail) : null].filter(Boolean).join(" · ")}
                </span>
              </li>
            );
          })}
          {f && f.faultsBefore !== null && f.faultsAfter !== null && (
            <li className="flex items-baseline gap-1.5 text-[10.5px] text-[var(--muted-foreground)]">
              <span aria-hidden="true">·</span>
              <span>{t("Lecturas de disco por segundo")}</span>
              <span className="ml-auto font-mono tabular-nums">{`${Math.round(f.faultsBefore)} → ${Math.round(f.faultsAfter)}`}</span>
            </li>
          )}
        </ul>
      )}
      {missedAdmin(record) && canElevate && (
        <button type="button" className="text-[10.5px] text-[var(--tint)] hover:underline cursor-pointer" onClick={onElevate}>
          {t("Con permisos de administrador se libera más")}
        </button>
      )}
    </div>
  );
};

/**
 * «Liberar memoria»: the memory tab of Terminal's machine-status popover. Shows how the memory is split, cleans at
 * three levels, and holds the automatic mode, the leak watch and the history.
 */
export const MemoryCleanerPanel: React.FC<{ onOpenSettings: () => void }> = ({ onOpenSettings }) => {
  const status = useMemoryCleanerStore((s) => s.status);
  const error = useMemoryCleanerStore((s) => s.error);
  const running = useMemoryCleanerStore((s) => s.running);
  const elevating = useMemoryCleanerStore((s) => s.elevating);
  const refresh = useMemoryCleanerStore((s) => s.refresh);
  const clean = useMemoryCleanerStore((s) => s.clean);
  const elevate = useMemoryCleanerStore((s) => s.elevate);
  const dropAdmin = useMemoryCleanerStore((s) => s.dropAdmin);
  const trimAll = useMemoryCleanerStore((s) => s.trimAll);
  const killAll = useMemoryCleanerStore((s) => s.killAll);
  const ignore = useMemoryCleanerStore((s) => s.ignore);
  const clearHistory = useMemoryCleanerStore((s) => s.clearHistory);
  const closeOthers = useMemoryCleanerStore((s) => s.closeOthers);
  const settings = useSettingsStore((s) => s.memoryCleaner);
  const updateMemoryCleaner = useSettingsStore((s) => s.updateMemoryCleaner);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [confirmKill, setConfirmKill] = useState<string | null>(null);
  const [confirmOthers, setConfirmOthers] = useState(false);
  const [closingOthers, setClosingOthers] = useState(false);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const snap = status?.snapshot ?? null;
  if (!status || !snap) {
    return (
      <p className="py-4 text-center text-[11.5px] text-[var(--muted-foreground)]">{error ?? t("Leyendo la memoria…")}</p>
    );
  }

  const used = usedOf(snap);
  const usedPct = snap.total ? (used * 100) / snap.total : 0;
  const commitPct = snap.commitLimit ? (snap.commitUsed * 100) / snap.commitLimit : 0;
  const segments = memorySegments(snap).filter((s) => s.bytes > 0);
  const pressure = pressureOf(snap, status.faultsPerSec);
  const admin = status.admin.elevated || status.admin.agent;
  const last = status.history[0] ?? null;
  const older = status.history.slice(1);

  return (
    <div className="memclean space-y-3 text-xs" style={SEGMENT_COLOURS} data-testid="memclean-panel">
      {/* how the memory is split */}
      <div className="space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="font-mono text-[20px] font-semibold tabular-nums text-[var(--foreground)]" style={{ color: usageToneColor(usedPct) }}>
              {`${Math.round(usedPct)}%`}
            </span>
            <span className="truncate whitespace-nowrap text-[11px] text-[var(--muted-foreground)]">
              {`${formatBytes(used)} / ${formatBytes(snap.total)}`}
            </span>
          </div>
          <span
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-medium"
            style={{ color: PRESSURE_TONE[pressure], background: "color-mix(in srgb, currentColor 12%, transparent)" }}
            title={t("Presión de memoria: RAM en uso, memoria comprometida y lecturas del disco")}
          >
            <Gauge size={11} aria-hidden="true" />
            {t(PRESSURE_LABEL[pressure])}
          </span>
        </div>
        <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-[var(--secondary)]" role="img" aria-label={t("Reparto de la memoria")}>
          {segments.map((s) => (
            <div
              key={s.key}
              style={{ width: `${(s.bytes * 100) / snap.total}%`, background: s.color, transition: "width .4s ease" }}
              title={`${t(s.label)}: ${formatBytes(s.bytes)}`}
            />
          ))}
        </div>
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5">
          {segments.map((s) => (
            <div key={s.key} className="flex items-center gap-1.5 text-[10.5px]">
              <span className="h-2 w-2 shrink-0 rounded-sm" style={{ background: s.color }} aria-hidden="true" />
              <span className="text-[var(--muted-foreground)]">{t(s.label)}</span>
              <span className="ml-auto font-mono tabular-nums text-[var(--foreground)]">{formatBytes(s.bytes)}</span>
            </div>
          ))}
        </div>
        <div className="space-y-1 pt-0.5">
          <div className="flex items-baseline justify-between gap-2 text-[10.5px] text-[var(--muted-foreground)]">
            <span title={t("Memoria que los programas tienen reservada, contando el archivo de paginación. Cerca del límite, los programas fallan al pedir más.")}>
              {t("Comprometida")}
            </span>
            <span className="font-mono tabular-nums">
              {`${formatBytes(snap.commitUsed)} / ${formatBytes(snap.commitLimit)}`}
              {status.faultsPerSec !== null && ` · ${t("{n} lecturas/s", { n: Math.round(status.faultsPerSec) })}`}
            </span>
          </div>
          <Bar value={commitPct / 100} tone={usageToneColor(commitPct)} height={4} />
        </div>
        {status.timeline && status.timeline.length >= 2 && <MemoryTimeline points={status.timeline} history={status.history} />}
        {status.forecast && (status.forecast.commit !== null || status.forecast.ram !== null) && (
          <p
            className="flex items-center gap-1.5 text-[10.5px] leading-snug"
            style={{ color: status.forecast.commit !== null ? "#ef4444" : "#f59e0b" }}
            data-testid="memclean-forecast"
            title={t("Según cómo ha crecido en los últimos 10 minutos")}
          >
            <TrendingUp size={11} className="shrink-0" aria-hidden="true" />
            {status.forecast.commit !== null
              ? t("La memoria comprometida llegará al 95 % en {eta}: cierra lo que más crece", { eta: t(etaText(status.forecast.commit)) })
              : t("A este ritmo, la RAM se llenará en {eta}", { eta: t(etaText(status.forecast.ram ?? 0)) })}
          </p>
        )}
      </div>

      {status.otherCleaners.length > 0 && (
        <div
          className="flex gap-2 rounded-xl px-2.5 py-2 text-[10.5px] leading-snug"
          style={{ color: "var(--foreground)", background: "color-mix(in srgb, #f59e0b 12%, transparent)" }}
          data-testid="memclean-others"
        >
          <AlertTriangle size={13} className="mt-px shrink-0 text-[#f59e0b]" aria-hidden="true" />
          <div className="min-w-0 space-y-1">
            <p>
              <span className="font-medium">{t("También está activo: {names}.", { names: status.otherCleaners.join(", ") })}</span>{" "}
              <span className="text-[var(--muted-foreground)]">
                {t("Vacía la caché una y otra vez y Windows vuelve a leer del disco lo que ya tenía en memoria. Deja solo un limpiador.")}
              </span>
            </p>
            {status.supported && (
              <div className="flex items-center gap-3">
                {confirmOthers ? (
                  <>
                    <span className="text-[var(--muted-foreground)]">{t("¿Cerrar {name}?", { name: status.otherCleaners.join(", ") })}</span>
                    <button
                      type="button"
                      className="font-medium text-[#ef4444] hover:underline cursor-pointer"
                      onClick={() => {
                        setConfirmOthers(false);
                        setClosingOthers(true);
                        void closeOthers().finally(() => setClosingOthers(false));
                      }}
                    >
                      {t("Cerrar")}
                    </button>
                    <button type="button" className="text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer" onClick={() => setConfirmOthers(false)}>
                      {t("Cancelar")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 font-medium text-[var(--tint)] hover:underline disabled:opacity-50 cursor-pointer"
                    disabled={closingOthers}
                    onClick={() => setConfirmOthers(true)}
                  >
                    {closingOthers && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}
                    {t("Cerrar {names}", { names: status.otherCleaners.join(", ") })}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* cleaning */}
      {status.supported ? (
        <div className="space-y-2 border-t border-[var(--border)] pt-2.5">
          <div className="grid grid-cols-3 gap-1.5">
            {MEMORY_LEVELS.map((level) => (
              <button
                key={level}
                type="button"
                className="memclean-level flex flex-col items-center gap-0.5 rounded-xl border border-[var(--border)] px-1.5 py-2 text-[11.5px] font-medium text-[var(--foreground)] hover:bg-[var(--secondary)] disabled:opacity-50 cursor-pointer disabled:cursor-default"
                disabled={!!running || status.cleaning}
                title={t(LEVEL_HINT[level])}
                aria-label={t("Liberar memoria: {level}", { level: t(LEVEL_LABEL[level]) })}
                onClick={() => void clean(level)}
              >
                {running === level ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : LEVEL_ICON[level]}
                {t(LEVEL_LABEL[level])}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 text-[10.5px] text-[var(--muted-foreground)] hover:text-[var(--foreground)] disabled:opacity-50 cursor-pointer disabled:cursor-default"
            disabled={!!running || status.cleaning}
            title={t(LEVEL_HINT.cache)}
            aria-label={t("Liberar memoria: {level}", { level: t(LEVEL_LABEL.cache) })}
            onClick={() => void clean("cache")}
          >
            {running === "cache" ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Gamepad2 size={12} aria-hidden="true" />}
            {t("Vaciar caché (solo si un juego da tirones)")}
          </button>
          <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--muted-foreground)]">
            {admin ? <ShieldCheck size={12} className="shrink-0 text-[#22c55e]" aria-hidden="true" /> : <ShieldOff size={12} className="shrink-0" aria-hidden="true" />}
            <span className="min-w-0 flex-1">
              {status.admin.elevated
                ? t("Maquina tiene permisos de administrador")
                : status.admin.agent
                  ? t("Con permisos de administrador")
                  : t("Sin permisos: solo se recortan tus programas")}
            </span>
            {!status.admin.elevated &&
              (status.admin.agent ? (
                <button type="button" className="shrink-0 hover:text-[var(--foreground)] cursor-pointer" onClick={() => void dropAdmin()}>
                  {t("Quitar")}
                </button>
              ) : (
                <button
                  type="button"
                  className="shrink-0 font-medium text-[var(--tint)] hover:underline disabled:opacity-50 cursor-pointer"
                  disabled={elevating}
                  onClick={() => void elevate()}
                  title={t("Windows pedirá permiso una vez; dura hasta que cierres Maquina")}
                >
                  {elevating ? t("Esperando a Windows…") : t("Activar")}
                </button>
              ))}
          </div>
          {last && <ResultCard record={last} canElevate={!admin && !elevating} onElevate={() => void elevate()} />}
          {error && <p className="text-[10.5px] text-[#f59e0b]">{error}</p>}
        </div>
      ) : (
        <p className="border-t border-[var(--border)] pt-2.5 text-[10.5px] text-[var(--muted-foreground)]">
          {t("En este sistema solo se muestra el reparto: liberar memoria es para Windows.")}
        </p>
      )}

      {/* automatic mode */}
      {status.supported && (
        <div className="flex items-center gap-2 border-t border-[var(--border)] pt-2.5">
          <div className="min-w-0 flex-1">
            <p className="text-[11.5px] font-medium text-[var(--foreground)]">{t("Limpieza automática")}</p>
            <p className="truncate text-[10.5px] text-[var(--muted-foreground)]">
              {settings.auto ? autoText(status.auto.state, status.auto.remainingSecs, Math.round(status.auto.threshold ?? settings.threshold)) : t("Desactivada")}
            </p>
            {settings.auto && status.auto.tuned && (
              <p className="truncate text-[10.5px] text-[var(--muted-foreground)]" data-testid="memclean-tuned" title={t(TUNED_TEXT[status.auto.tuned])}>
                {t("Ajustada sola según sus resultados")}
              </p>
            )}
            {status.lowerPriority && (status.lowered ?? 0) > 0 && (
              <p
                className="truncate text-[10.5px] text-[var(--muted-foreground)]"
                data-testid="memclean-lowered"
                title={t("Ceden su memoria primero cuando falta; recuperan su prioridad en cuanto los abres")}
              >
                {t("{n} programas con prioridad baja", { n: status.lowered ?? 0 })}
              </p>
            )}
          </div>
          <button
            type="button"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
            aria-label={t("Ajustes de memoria")}
            title={t("Ajustes de memoria")}
            onClick={onOpenSettings}
          >
            <Settings2 size={13} />
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={settings.auto}
            aria-label={t("Limpieza automática")}
            data-no-press=""
            className="ios-switch shrink-0"
            onClick={() => updateMemoryCleaner({ auto: !settings.auto })}
          >
            <span className="ios-switch-knob" />
          </button>
        </div>
      )}

      {status.supported && status.game?.active && (
        <p className="-mt-1.5 flex items-center gap-1 text-[10.5px] text-[var(--foreground)]" data-testid="memclean-game" title={t("Todo lo demás tiene prioridad de memoria baja hasta que salgas de la pantalla completa")}>
          <Gamepad2 size={11} className="shrink-0 text-[#22c55e]" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {[
              status.game.app ? t("Modo juego: {app}", { app: status.game.app.replace(/\.exe$/i, "") }) : t("Modo juego activo"),
              status.game.purges > 0 ? t("caché vaciada {n} veces", { n: status.game.purges }) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </p>
      )}

      {/* processes that keep growing */}
      {status.leakWatch && status.leaks.length > 0 && (
        <div className="space-y-1.5 border-t border-[var(--border)] pt-2.5" data-testid="memclean-leaks">
          <p className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--foreground)]">
            <TrendingUp size={12} className="text-[#f59e0b]" aria-hidden="true" />
            {t("No paran de crecer")}
          </p>
          {status.leaks.map((leak) => {
            const pids = leak.pids && leak.pids.length > 0 ? leak.pids : [leak.pid];
            return (
            <div key={leak.name} className="rounded-lg bg-[var(--secondary)]/45 px-2 py-1.5" data-testid="memclean-leak">
              <div className="flex items-baseline gap-2 text-[11px]">
                <span className="min-w-0 flex-1 truncate font-medium text-[var(--foreground)]" title={`${leak.name} · PID ${pids.join(", ")}`}>
                  {leak.name}
                  {pids.length > 1 && <span className="font-normal text-[var(--muted-foreground)]">{` ×${pids.length}`}</span>}
                </span>
                <span className="shrink-0 font-mono tabular-nums text-[var(--foreground)]">{formatBytes(leak.current)}</span>
              </div>
              <p className="text-[10.5px] text-[var(--muted-foreground)]">
                {t("+{size} en {min} min ({rate}/min)", {
                  size: formatBytes(leak.grown),
                  min: Math.round(leak.minutes),
                  rate: formatBytes(leak.perMinute),
                })}
              </p>
              <div className="mt-1 flex items-center gap-3 text-[10.5px]">
                {confirmKill === leak.name ? (
                  <>
                    <span className="text-[var(--muted-foreground)]">{t("¿Cerrar {name}?", { name: leak.name })}</span>
                    <button type="button" className="font-medium text-[#ef4444] hover:underline cursor-pointer" onClick={() => { setConfirmKill(null); void killAll(pids, leak.name); }}>
                      {t("Cerrar")}
                    </button>
                    <button type="button" className="text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer" onClick={() => setConfirmKill(null)}>
                      {t("Cancelar")}
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="text-[var(--tint)] hover:underline cursor-pointer" title={t("Recorta su memoria y la guarda; no cierra el programa")} onClick={() => void trimAll(pids, leak.name)}>
                      {t("Recortar")}
                    </button>
                    <button type="button" className="text-[var(--muted-foreground)] hover:text-[#ef4444] cursor-pointer" onClick={() => setConfirmKill(leak.name)}>
                      {t("Cerrar")}
                    </button>
                    <button type="button" className="ml-auto text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer" aria-label={t("Ignorar")} title={t("No volver a avisar de este programa")} onClick={() => void ignore(leak.name)}>
                      <X size={11} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            </div>
            );
          })}
        </div>
      )}

      <MemoryDiagnosisBlock onOpenSettings={onOpenSettings} />

      {/* history */}
      {older.length > 0 && (
        <div className="border-t border-[var(--border)] pt-2" data-testid="memclean-history">
          <button
            type="button"
            className="flex w-full items-center gap-1.5 text-[11px] text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(!historyOpen)}
          >
            <History size={12} aria-hidden="true" />
            {t("Historial ({n})", { n: older.length })}
            <ChevronDown size={11} className="ml-auto" style={{ transform: historyOpen ? "rotate(180deg)" : undefined, transition: "transform .15s" }} aria-hidden="true" />
          </button>
          {historyOpen && (
            <div className="mt-1.5 space-y-1">
              {older.map((r) => (
                <div key={r.id} className="flex items-center gap-2 text-[10.5px]">
                  <span className="w-10 shrink-0 font-mono tabular-nums text-[var(--muted-foreground)]">{clock(r.at)}</span>
                  <span className="min-w-0 flex-1 truncate text-[var(--foreground)]">{`${t(LEVEL_LABEL[r.level])} · ${t(SOURCE_LABEL[r.source])}`}</span>
                  <span className="shrink-0 font-mono tabular-nums text-[var(--foreground)]">{signedBytes(gainOf(r))}</span>
                  <VerdictChip record={r} />
                </div>
              ))}
              <button type="button" className="pt-0.5 text-[10.5px] text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer" onClick={() => void clearHistory()}>
                {t("Borrar historial")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
