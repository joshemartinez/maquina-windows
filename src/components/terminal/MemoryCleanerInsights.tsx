import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, Cpu, Info, Loader2, PieChart, RefreshCw } from "lucide-react";
import { formatBytes } from "../../lib/systemStatsFormat";
import {
  CHECK_TEXT,
  LEVEL_LABEL,
  SOURCE_LABEL,
  hardwareSummary,
  sparkPath,
  sparkX,
  type MemCheck,
  type MemCleanRecord,
  type MemTimePoint,
} from "../../lib/memoryCleaner";
import { useMemoryCleanerStore } from "../../store/useMemoryCleanerStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { t } from "../../lib/i18n";

const GRAPH_W = 100;
const GRAPH_H = 36;

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/**
 * The last hour: RAM in use (solid) and the commit charge (dashed), with a tick at every cleaning. Hovering reads
 * the values at that moment.
 */
export const MemoryTimeline: React.FC<{ points: MemTimePoint[]; history: MemCleanRecord[] }> = ({ points, history }) => {
  const [hover, setHover] = useState<number | null>(null);
  const used = useMemo(() => sparkPath(points.map((p) => ({ at: p.at, value: p.used })), GRAPH_W, GRAPH_H), [points]);
  const commit = useMemo(() => sparkPath(points.map((p) => ({ at: p.at, value: p.commit })), GRAPH_W, GRAPH_H), [points]);
  const marks = useMemo(
    () =>
      history
        .map((r) => ({ record: r, x: sparkX(points, r.at) }))
        .filter((m): m is { record: MemCleanRecord; x: number } => m.x !== null),
    [history, points],
  );
  if (points.length < 2) return null;
  const shown = hover !== null ? points[hover] : null;
  const minutes = Math.max(1, Math.round((points[points.length - 1].at - points[0].at) / 60_000));
  return (
    <div className="space-y-1" data-testid="memclean-timeline">
      <div className="flex items-baseline justify-between gap-2 text-[10.5px] text-[var(--muted-foreground)]">
        <span>{minutes >= 55 ? t("Última hora") : t("Últimos {min} min", { min: minutes })}</span>
        <span className="font-mono tabular-nums" data-testid="memclean-timeline-readout">
          {shown
            ? `${clock(shown.at)} · ${t("RAM {pct} %", { pct: Math.round(shown.used) })} · ${t("comprometida {pct} %", { pct: Math.round(shown.commit) })}`
            : (
              <>
                <span style={{ color: "#3b82f6" }}>━</span> {t("RAM")} <span className="ml-1" style={{ color: "#a855f7" }}>┅</span> {t("Comprometida")}
              </>
            )}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${GRAPH_W} ${GRAPH_H}`}
        preserveAspectRatio="none"
        className="block h-9 w-full overflow-visible rounded-md bg-[var(--secondary)]/45"
        role="img"
        aria-label={t("Memoria en la última hora")}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const fraction = Math.min(1, Math.max(0, (e.clientX - box.left) / Math.max(1, box.width)));
          const at = points[0].at + fraction * (points[points.length - 1].at - points[0].at);
          let best = 0;
          for (let i = 1; i < points.length; i++) if (Math.abs(points[i].at - at) < Math.abs(points[best].at - at)) best = i;
          setHover(best);
        }}
        onMouseLeave={() => setHover(null)}
      >
        <line x1="0" x2={GRAPH_W} y1={GRAPH_H * 0.15} y2={GRAPH_H * 0.15} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" strokeDasharray="2 3" />
        {marks.map(({ record, x }) => (
          <line
            key={record.id}
            x1={x * GRAPH_W}
            x2={x * GRAPH_W}
            y1="0"
            y2={GRAPH_H}
            stroke="#22c55e"
            strokeOpacity="0.75"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
            data-testid="memclean-timeline-mark"
          >
            <title>{`${clock(record.at)} · ${t(LEVEL_LABEL[record.level])} · ${t(SOURCE_LABEL[record.source])}`}</title>
          </line>
        ))}
        <path d={commit} fill="none" stroke="#a855f7" strokeWidth="1.25" strokeDasharray="3 2" vectorEffect="non-scaling-stroke" />
        <path d={used} fill="none" stroke="#3b82f6" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        {hover !== null && (
          <line
            x1={(sparkX(points, points[hover].at) ?? 0) * GRAPH_W}
            x2={(sparkX(points, points[hover].at) ?? 0) * GRAPH_W}
            y1="0"
            y2={GRAPH_H}
            stroke="var(--foreground)"
            strokeOpacity="0.35"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </div>
  );
};

const CHECK_ICON: Record<MemCheck["severity"], React.ReactNode> = {
  warn: <AlertTriangle size={12} className="mt-px shrink-0 text-[#f59e0b]" aria-hidden="true" />,
  info: <Info size={12} className="mt-px shrink-0 text-[var(--muted-foreground)]" aria-hidden="true" />,
  ok: <CheckCircle2 size={12} className="mt-px shrink-0 text-[#22c55e]" aria-hidden="true" />,
};

/**
 * «Qué usa la memoria»: the apps that hold the most (every process of an app added up, Maquina as one) and what in
 * Windows' memory setup is worth fixing, each with its fix where Maquina can do it.
 */
export const MemoryDiagnosisBlock: React.FC<{ onOpenSettings: () => void }> = ({ onOpenSettings }) => {
  const diagnosis = useMemoryCleanerStore((s) => s.diagnosis);
  const diagnosing = useMemoryCleanerStore((s) => s.diagnosing);
  const diagnose = useMemoryCleanerStore((s) => s.diagnose);
  const enableCompression = useMemoryCleanerStore((s) => s.enableCompression);
  const elevating = useMemoryCleanerStore((s) => s.elevating);
  const limits = useSettingsStore((s) => s.memoryCleaner.limits);
  const [open, setOpen] = useState(false);
  const limitOf = (key: string) => limits.find((l) => l.name.toLowerCase().replace(/\.exe$/, "") === key)?.mb;

  useEffect(() => {
    if (open) void diagnose();
  }, [open, diagnose]);

  // the other cleaners have their own banner above
  const checks = (diagnosis?.checks ?? []).filter((c) => c.id !== "other_cleaners");
  const warnings = checks.filter((c) => c.severity === "warn").length;
  const top = diagnosis?.apps[0]?.private ?? 1;

  return (
    <div className="border-t border-[var(--border)] pt-2" data-testid="memclean-diagnosis">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 text-[11px] text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <PieChart size={12} aria-hidden="true" />
        {t("Qué usa la memoria")}
        {warnings > 0 && (
          <span className="rounded-full px-1.5 text-[10px] font-medium text-[#f59e0b]" style={{ background: "color-mix(in srgb, #f59e0b 14%, transparent)" }}>
            {warnings}
          </span>
        )}
        <ChevronDown size={11} className="ml-auto" style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform .15s" }} aria-hidden="true" />
      </button>
      {open && (
        <div className="mt-2 space-y-2.5">
          {!diagnosis ? (
            <p className="flex items-center gap-1.5 text-[10.5px] text-[var(--muted-foreground)]">
              <Loader2 size={11} className="animate-spin" aria-hidden="true" />
              {t("Mirando los programas…")}
            </p>
          ) : (
            <>
              <div className="space-y-1" data-testid="memclean-apps">
                {diagnosis.apps.map((app) => (
                  <div key={app.key} className="space-y-0.5" title={t("{n} procesos · memoria privada {size} · en RAM {ws}", { n: app.count, size: formatBytes(app.private), ws: formatBytes(app.workingSet) })}>
                    <div className="flex items-baseline gap-1.5 text-[10.5px]">
                      <span className="min-w-0 flex-1 truncate text-[var(--foreground)]" style={app.own ? { color: "var(--tint)" } : undefined}>
                        {app.name}
                        {app.count > 1 && <span className="text-[var(--muted-foreground)]">{` ×${app.count}`}</span>}
                        {limitOf(app.key) !== undefined && (
                          <span className="ml-1 text-[var(--muted-foreground)]" data-testid="memclean-app-limit">
                            {t("límite {size}", { size: formatBytes(limitOf(app.key)! * 1024 * 1024) })}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 font-mono tabular-nums text-[var(--foreground)]">{formatBytes(app.private)}</span>
                    </div>
                    <div className="h-1 overflow-hidden rounded-full bg-[var(--secondary)]">
                      <div className="h-full rounded-full" style={{ width: `${Math.max(2, (app.private * 100) / top)}%`, background: app.own ? "var(--tint)" : "#3b82f6" }} />
                    </div>
                  </div>
                ))}
              </div>
              {(diagnosis.hardware || diagnosis.swap != null) && (
                <p className="flex items-start gap-1.5 text-[10.5px] leading-snug text-[var(--muted-foreground)]" data-testid="memclean-hardware">
                  <Cpu size={11} className="mt-px shrink-0" aria-hidden="true" />
                  <span>
                    {[
                      ...(diagnosis.hardware ? hardwareSummary(diagnosis.hardware, formatBytes, t) : []),
                      diagnosis.swap != null ? (diagnosis.zram ? t("swap {size} (zram)", { size: formatBytes(diagnosis.swap) }) : t("swap {size}", { size: formatBytes(diagnosis.swap) })) : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </p>
              )}
              <div className="space-y-1.5" data-testid="memclean-checks">
                {checks.map((check) => (
                  <div key={check.id} className="flex gap-1.5 text-[10.5px] leading-snug" data-check={check.id}>
                    {CHECK_ICON[check.severity]}
                    <div className="min-w-0 space-y-0.5">
                      <p className="font-medium text-[var(--foreground)]">{t(CHECK_TEXT[check.id].title)}</p>
                      <p className="text-[var(--muted-foreground)]">{t(CHECK_TEXT[check.id].hint)}</p>
                      {check.id === "compression_off" && (
                        <button
                          type="button"
                          className="font-medium text-[var(--tint)] hover:underline disabled:opacity-50 cursor-pointer"
                          disabled={elevating}
                          onClick={() => void enableCompression()}
                        >
                          {elevating ? t("Esperando a Windows…") : t("Activar compresión")}
                        </button>
                      )}
                      {check.id === "startup_many" && (
                        <button type="button" className="font-medium text-[var(--tint)] hover:underline cursor-pointer" onClick={onOpenSettings}>
                          {t("Revisar el inicio")}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-2 text-[10.5px] text-[var(--muted-foreground)]">
                <span className="min-w-0 flex-1 truncate">
                  {[
                    diagnosis.swap != null ? null : diagnosis.pagefile > 0 ? t("Paginación {size}", { size: formatBytes(diagnosis.pagefile) }) : t("Sin archivo de paginación"),
                    t("{n} de {total} al inicio", { n: diagnosis.startupEnabled, total: diagnosis.startupTotal }),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <button
                  type="button"
                  className="inline-flex shrink-0 items-center gap-1 hover:text-[var(--foreground)] disabled:opacity-50 cursor-pointer"
                  disabled={diagnosing}
                  aria-label={t("Volver a mirar")}
                  title={t("Volver a mirar")}
                  onClick={() => void diagnose()}
                >
                  <RefreshCw size={11} className={diagnosing ? "animate-spin" : undefined} aria-hidden="true" />
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
