import React, { useMemo, useState } from "react";
import { compact, money } from "../../lib/pricing";
import { t, useLanguage } from "../../lib/i18n";
import { sortSources, sourceColor, sourceDisplayName, type DailySeriesPoint } from "../../lib/usageAnalytics";
import { CliMonoIcon, hasCliMonoMark } from "../ui/CliToolIcon";
import "./usageCharts.css";

export type DailyMetric = "tokens" | "cost" | "messages";

/** Level 0 is an empty day; 1–4 split the active days in quarters, like a contribution calendar */
export function levelThresholds(values: number[]): [number, number, number] {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (!sorted.length) return [Infinity, Infinity, Infinity];
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return [at(0.25), at(0.5), at(0.75)];
}

export function levelOf(v: number, [q1, q2, q3]: [number, number, number]): 0 | 1 | 2 | 3 | 4 {
  if (v <= 0) return 0;
  if (v < q1) return 1;
  if (v < q2) return 2;
  if (v < q3) return 3;
  return 4;
}

export const LEVEL_FILL = ["var(--usage-heat-0)", "var(--usage-heat-1)", "var(--usage-heat-2)", "var(--usage-heat-3)", "var(--usage-heat-4)"] as const;

/** usage source → its CLI's id in the catalogue of marks */
export const SOURCE_MARK: Record<string, string> = { "claude-code": "claude", codex: "codex", opencode: "opencode", antigravity: "antigravity", mistral: "mistral" };

/**
 * Who a row belongs to: the tool's real logo, in its series colour so it still matches the charts.
 * Sources without a logo (the in-app chat) keep the coloured dot.
 */
export const SourceMark: React.FC<{ source: string; className?: string }> = ({ source, className = "h-3.5 w-3.5" }) => {
  const id = SOURCE_MARK[source];
  return id && hasCliMonoMark(id) ? (
    <CliMonoIcon id={id} className={className} color={sourceColor(source)} />
  ) : (
    <span className="h-2 w-2 rounded-full shrink-0" style={{ background: sourceColor(source) }} />
  );
};

const LOCALES = { es: "es-ES", en: "en-US", zh: "zh-CN" } as const;
const locale = () => LOCALES[useLanguage.getState().lang as keyof typeof LOCALES] ?? "es-ES";

/** "2026-11-18" → local date (no UTC shift) */
export function dayDate(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function formatDay(day: string, style: "short" | "long" = "short"): string {
  const date = dayDate(day);
  return style === "long"
    ? date.toLocaleDateString(locale(), { weekday: "long", day: "numeric", month: "long" })
    : date.toLocaleDateString(locale(), { day: "numeric", month: "short" });
}

export function formatMetric(metric: DailyMetric, n: number): string {
  if (metric === "cost") return money(n);
  if (metric === "messages") return Math.round(n).toLocaleString(locale());
  return compact(Math.round(n));
}

/** Axis ticks and the average: shorter than the tooltip (no third decimal on money) */
function formatAxis(metric: DailyMetric, n: number): string {
  if (metric === "cost") return n === 0 ? "$0" : n >= 100 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`;
  return formatMetric(metric, n);
}

const metricOf = (d: DailySeriesPoint, metric: DailyMetric) => (metric === "cost" ? d.cost : metric === "messages" ? d.messages : d.total);
const partsOf = (d: DailySeriesPoint, metric: DailyMetric) =>
  metric === "cost" ? d.costBySource : metric === "messages" ? d.messagesBySource : d.bySource;

/** Clean axis: 0 and 3–4 round steps (1, 2, 2.5, 5 × 10ⁿ) that reach the peak */
function niceTicks(max: number, metric: DailyMetric): number[] {
  if (max <= 0) return [0];
  const raw = max / 3;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * pow).find((s) => s >= raw) ?? 10 * pow;
  const finalStep = metric === "messages" ? Math.max(1, Math.round(step)) : step;
  const ticks: number[] = [];
  for (let v = 0; v < max + finalStep * 0.999; v += finalStep) ticks.push(v);
  return ticks;
}

function labelEvery(n: number): number {
  if (n <= 8) return 1;
  if (n <= 16) return 2;
  if (n <= 35) return 5;
  if (n <= 62) return 7;
  return 14;
}

const Y_GUTTER = 44;
/** room on the right for the average's label, so it never sits on a column */
const AVG_GUTTER = 56;

/**
 * Columns per day, stacked by tool (fixed order, own colour), on a clean axis with an average line.
 * Hover or focus a day to read every tool's value; click pins it (`onSelect`).
 */
export const DailyStackedChart: React.FC<{
  series: DailySeriesPoint[];
  metric?: DailyMetric;
  height?: number;
  selectedDay?: string | null;
  onSelect?: (day: string) => void;
  /** dims the chart while new data loads, keeping the frame */
  stale?: boolean;
}> = ({ series, metric = "tokens", height = 150, selectedDay = null, onSelect, stale = false }) => {
  useLanguage((s) => s.lang);
  const [hover, setHover] = useState<number | null>(null);

  const sources = useMemo(() => {
    const seen = new Set<string>();
    for (const d of series) for (const [s, v] of Object.entries(partsOf(d, metric))) if (v > 0) seen.add(s);
    return sortSources(seen);
  }, [series, metric]);

  const values = series.map((d) => metricOf(d, metric));
  const peak = Math.max(0, ...values);
  const ticks = niceTicks(peak, metric);
  const top = ticks[ticks.length - 1] || 1;
  const active = values.filter((v) => v > 0);
  const average = active.length > 1 ? active.reduce((a, b) => a + b, 0) / active.length : null;
  const every = labelEvery(series.length);
  const lastIndex = series.length - 1;
  const shown = hover;
  const shownDay = shown !== null ? series[shown] : null;

  return (
    <div className="usage-chart space-y-2.5" data-hovering={hover !== null} style={{ opacity: stale ? 0.55 : 1, transition: "opacity 160ms ease" }}>
      {/* a legend even for one tool: the chart's title does not say which one it is */}
      {sources.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px]" style={{ color: "var(--muted-foreground)" }}>
          {sources.map((s) => (
            <span key={s} className="inline-flex items-center gap-1.5">
              <SourceMark source={s} className="h-3 w-3" />
              {sourceDisplayName(s)}
            </span>
          ))}
        </div>
      )}

      <div className="relative mt-3" style={{ height }} onPointerLeave={() => setHover(null)}>
        {/* axis: hairline gridlines and their values */}
        {ticks.map((v, i) => {
          const y = (1 - v / top) * 100;
          return (
            <div key={v} className="absolute left-0 right-0 flex items-center pointer-events-none" style={{ top: `${y}%`, height: 0 }}>
              <span
                className="text-[10px] font-mono tabular-nums text-right pr-2 -translate-y-1/2 whitespace-nowrap"
                style={{ width: Y_GUTTER, color: "var(--muted-foreground)" }}
              >
                {formatAxis(metric, v)}
              </span>
              <span className="flex-1 h-px" style={{ background: i === 0 ? "var(--usage-baseline)" : "var(--usage-grid)" }} />
            </div>
          );
        })}

        {average !== null && (
          <div className="absolute right-0 pointer-events-none flex items-center" style={{ left: Y_GUTTER, top: `${(1 - average / top) * 100}%`, height: 0 }}>
            <span className="flex-1 h-px" style={{ background: "color-mix(in srgb, var(--foreground) 38%, transparent)" }} />
            <span className="pl-1.5 text-[10px] leading-[1.15] tabular-nums whitespace-nowrap" style={{ width: AVG_GUTTER, color: "var(--muted-foreground)" }}>
              <span className="block">{t("promedio")}</span>
              <span className="block font-medium" style={{ color: "var(--foreground)" }}>{formatAxis(metric, average)}</span>
            </span>
          </div>
        )}

        {/* one slot per day: the whole slot is the hit target */}
        <div className="absolute top-0 bottom-0 right-0 flex" style={{ left: Y_GUTTER, paddingRight: average !== null ? AVG_GUTTER : 0 }}>
          {series.map((d, i) => {
            const total = values[i];
            const parts = partsOf(d, metric);
            const pct = total > 0 ? Math.max(1.5, (total / top) * 100) : 0;
            const segs = sources.filter((s) => (parts[s] ?? 0) > 0);
            return (
              <button
                key={d.day}
                type="button"
                className="usage-chart-slot relative flex-1 h-full flex flex-col justify-end items-center cursor-pointer min-w-0"
                data-active={hover === i}
                onPointerEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={() => onSelect?.(d.day)}
                aria-label={`${formatDay(d.day, "long")}: ${formatMetric(metric, total)}`}
              >
                {total > 0 && (
                  <span
                    className="usage-chart-col flex flex-col-reverse overflow-hidden"
                    style={{
                      height: `${pct}%`,
                      width: "min(24px, 72%)",
                      gap: 2,
                      borderRadius: "4px 4px 0 0",
                    }}
                  >
                    {segs.map((s) => (
                      <span key={s} className="w-full shrink" style={{ flex: `${parts[s]} 1 0px`, minHeight: 0, background: sourceColor(s) }} />
                    ))}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {shownDay && shown !== null && (
          <ChartTooltip
            index={shown}
            count={series.length}
            gutter={Y_GUTTER}
            rightPad={average !== null ? AVG_GUTTER : 0}
            title={formatDay(shownDay.day, "long")}
            total={formatMetric(metric, values[shown])}
            rows={sortSources(Object.keys(partsOf(shownDay, metric)))
              .filter((s) => (partsOf(shownDay, metric)[s] ?? 0) > 0)
              .reverse()
              .map((s) => ({ key: s, color: sourceColor(s), label: sourceDisplayName(s), value: formatMetric(metric, partsOf(shownDay, metric)[s]) }))}
            foot={
              metric === "tokens"
                ? [
                    shownDay.cost > 0 ? money(shownDay.cost) : null,
                    shownDay.messages > 0 ? t(shownDay.messages === 1 ? "{n} mensaje" : "{n} mensajes", { n: shownDay.messages }) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : metric === "cost"
                  ? `${compact(shownDay.total)} tokens`
                  : shownDay.cost > 0
                    ? money(shownDay.cost)
                    : ""
            }
          />
        )}
      </div>

      {/* dates under their columns; the last one is today */}
      <div className="relative flex text-[10px] tabular-nums" style={{ paddingLeft: Y_GUTTER, paddingRight: average !== null ? AVG_GUTTER : 0, color: "var(--muted-foreground)" }}>
        {series.map((d, i) => {
          const fromEnd = lastIndex - i;
          const show = fromEnd % every === 0;
          return (
            <span
              key={d.day}
              className="flex-1 min-w-0 text-center whitespace-nowrap overflow-visible"
              style={d.day === selectedDay ? { fontWeight: 600, color: "var(--foreground)" } : { fontWeight: i === lastIndex ? 600 : undefined }}
            >
              {/* the pinned day: its date in full ink, or a dot where there is no room for a date */}
              {show ? (i === lastIndex ? t("Hoy") : series.length <= 8 ? dayDate(d.day).toLocaleDateString(locale(), { weekday: "short" }) : formatDay(d.day)) : d.day === selectedDay ? "•" : ""}
            </span>
          );
        })}
      </div>
    </div>
  );
};

/** Floating readout next to the hovered column: value first, then each tool with a short line key */
const ChartTooltip: React.FC<{
  index: number;
  count: number;
  gutter: number;
  rightPad: number;
  title: string;
  total: string;
  rows: { key: string; color: string; label: string; value: string }[];
  foot?: string;
}> = ({ index, count, gutter, rightPad, title, total, rows, foot }) => {
  const centre = (index + 0.5) / count;
  const onLeft = centre > 0.55;
  const x = `calc(${gutter}px + (100% - ${gutter + rightPad}px) * ${onLeft ? centre - 0.5 / count : centre + 0.5 / count})`;
  return (
    <div
      className="usage-chart-tip pointer-events-none absolute top-0 z-10 min-w-[150px] max-w-[220px] rounded-lg px-2.5 py-2 text-[11px]"
      style={{ left: x, transform: onLeft ? "translateX(calc(-100% - 6px))" : "translateX(6px)" }}
      role="status"
    >
      <p className="text-[10.5px] first-letter:uppercase" style={{ color: "var(--muted-foreground)" }}>{title}</p>
      <p className="font-semibold text-[13px] tabular-nums">{total}</p>
      {rows.length > 1 && (
        <div className="mt-1.5 space-y-1">
          {rows.map((r) => (
            <div key={r.key} className="flex items-center gap-2">
              <span className="h-[2px] w-2.5 rounded-full shrink-0" style={{ background: r.color }} />
              <span className="flex-1 truncate" style={{ color: "var(--muted-foreground)" }}>{r.label}</span>
              <span className="font-mono tabular-nums font-medium">{r.value}</span>
            </div>
          ))}
        </div>
      )}
      {rows.length === 1 && (
        <p className="mt-0.5 flex items-center gap-1.5" style={{ color: "var(--muted-foreground)" }}>
          <span className="h-[2px] w-2.5 rounded-full" style={{ background: rows[0].color }} />
          {rows[0].label}
        </p>
      )}
      {foot ? <p className="mt-1.5 pt-1.5 border-t text-[10.5px] tabular-nums" style={{ borderColor: "var(--border)", color: "var(--muted-foreground)" }}>{foot}</p> : null}
    </div>
  );
};

/**
 * One whole split into parts (tall segmented bar): each block prints its share when it fits, hover/focus names it.
 */
export const SegmentedBar: React.FC<{
  parts: { key: string; label: string; value: number; color: string; ink?: string }[];
  format: (n: number) => string;
  ariaLabel: string;
}> = ({ parts, format, ariaLabel }) => {
  const [hover, setHover] = useState<string | null>(null);
  const total = parts.reduce((a, p) => a + p.value, 0);
  const visible = parts.filter((p) => p.value > 0);
  const hovered = visible.find((p) => p.key === hover) ?? null;
  if (total <= 0) return null;
  let offset = 0;
  const positions = visible.map((p) => {
    const share = p.value / total;
    const start = offset;
    offset += share;
    return { ...p, share, start };
  });
  const hoveredPos = positions.find((p) => p.key === hover);
  return (
    <div className="relative" onPointerLeave={() => setHover(null)}>
      <div className="flex h-7 w-full" style={{ gap: 2 }} role="img" aria-label={ariaLabel}>
        {positions.map((p) => (
          <button
            key={p.key}
            type="button"
            className="usage-seg-block h-full min-w-[3px] rounded-[4px] flex items-center overflow-hidden px-2 cursor-default"
            style={{ flex: `${p.share} 1 0px`, background: p.color, color: p.ink ?? "#ffffff" }}
            onPointerEnter={() => setHover(p.key)}
            onFocus={() => setHover(p.key)}
            onBlur={() => setHover(null)}
            aria-label={`${p.label}: ${format(p.value)} (${Math.round(p.share * 100)} %)`}
          >
            {p.share >= 0.09 && <span className="text-[10.5px] font-semibold tabular-nums whitespace-nowrap">{`${Math.round(p.share * 100)} %`}</span>}
          </button>
        ))}
      </div>
      {hovered && hoveredPos && (
        <div
          className="usage-chart-tip pointer-events-none absolute bottom-full mb-2 z-10 rounded-lg px-2.5 py-1.5 text-[11px] whitespace-nowrap"
          style={{ left: `${(hoveredPos.start + hoveredPos.share / 2) * 100}%`, transform: `translateX(-${Math.min(100, Math.max(0, (hoveredPos.start + hoveredPos.share / 2) * 100))}%)` }}
        >
          <span className="font-semibold tabular-nums">{format(hovered.value)}</span>
          <span className="ml-1.5" style={{ color: "var(--muted-foreground)" }}>
            {`${hovered.label} · ${Math.round(hoveredPos.share * 100)} %`}
          </span>
        </div>
      )}
    </div>
  );
};

/** Horizontal bar for a ranked list: grows from the left, 4px rounded tip, value printed after it */
export const RankBar: React.FC<{ fraction: number; color: string; height?: number }> = ({ fraction, color, height = 6 }) => (
  <div className="w-full" style={{ height }}>
    <div
      className="h-full"
      style={{ width: `${Math.max(fraction > 0 ? 1.5 : 0, Math.min(100, fraction * 100))}%`, background: color, borderRadius: "0 4px 4px 0" }}
    />
  </div>
);
