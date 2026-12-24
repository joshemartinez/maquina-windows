import React, { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Group, Block, Choice } from "../settings/settingsUi";
import { compact, money, priceFor } from "../../lib/pricing";
import { t, useLanguage } from "../../lib/i18n";
import type { UsageRow } from "../../lib/tauriBridge";
import { loadUsageRows } from "../../lib/usageHistory";
import { useUiStore } from "../../store/useUiStore";
import {
  analyzeUsageRows,
  localDayKey,
  sortSources,
  sourceColor,
  sourceDisplayName,
  type DailySeriesPoint,
  type RawChatUsageRow,
} from "../../lib/usageAnalytics";
import { dayDate, formatDay, formatMetric, LEVEL_FILL, levelOf, levelThresholds, SourceMark, type DailyMetric } from "./UsageCharts";
import "./usageCharts.css";

/** A whole year of logs: the widest window the scanner reads */
const YEAR_DAYS = 365;
const LOCALES = { es: "es-ES", en: "en-US", zh: "zh-CN" } as const;

interface Props {
  chatRows: RawChatUsageRow[];
  priceVersion: number;
}

const valueOf = (d: DailySeriesPoint, metric: DailyMetric) => (metric === "cost" ? d.cost : metric === "messages" ? d.messages : d.total);
const isActive = (d: DailySeriesPoint) => d.total > 0 || d.messages > 0 || d.cost > 0;

/** Longest run of consecutive active days, and the run that reaches the last day (or the one before, if the last is still empty) */
function streaks(series: DailySeriesPoint[]): { longest: number; current: number } {
  let longest = 0;
  let run = 0;
  for (const d of series) {
    run = isActive(d) ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  let current = 0;
  let i = series.length - 1;
  if (i >= 0 && !isActive(series[i])) i -= 1;
  for (; i >= 0 && isActive(series[i]); i -= 1) current += 1;
  return { longest, current };
}

const noon = (d: Date) => {
  const out = new Date(d);
  out.setHours(12, 0, 0, 0);
  return out;
};
const addDays = (d: Date, n: number) => {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
};

export const UsageDailySection: React.FC<Props> = ({ chatRows, priceVersion }) => {
  const lang = useLanguage((s) => s.lang);
  const locale = LOCALES[lang as keyof typeof LOCALES] ?? "es-ES";
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metric, setMetric] = useState<DailyMetric>("tokens");
  // coming from a ring's mini map: start on that tool
  const [sourceFilter, setSourceFilter] = useState<string>(() => useUiStore.getState().usageFocusSource ?? "all");
  const [hovered, setHovered] = useState<{ day: string; x: number; y: number; side: "left" | "center" | "right" } | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const load = useCallback(async (force: boolean) => {
    setLoading(true);
    setError(null);
    try {
      setRows(await loadUsageRows(YEAR_DAYS, force));
    } catch (err) {
      setError(String(err).replace(/^Error:\s*/, ""));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const availableSources = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) set.add(r.source);
    if (chatRows.length > 0) set.add("chat-api");
    return sortSources([...set]);
  }, [rows, chatRows]);

  const series = useMemo(() => {
    void priceVersion;
    const aRows = sourceFilter === "all" ? rows : rows.filter((r) => r.source === sourceFilter);
    const cRows = sourceFilter === "all" || sourceFilter === "chat-api" ? chatRows : [];
    return analyzeUsageRows(aRows, cRows, YEAR_DAYS, priceFor).dailySeries;
  }, [rows, chatRows, sourceFilter, priceVersion]);

  const byDay = useMemo(() => new Map(series.map((d) => [d.day, d])), [series]);
  const thresholds = useMemo(() => levelThresholds(series.map((d) => valueOf(d, metric))), [series, metric]);

  const today = noon(new Date());
  const todayKey = localDayKey(today);
  const firstKey = series[0]?.day ?? localDayKey(addDays(today, -(YEAR_DAYS - 1)));
  /** weeks run Monday → Sunday (Sunday first in English) */
  const weekStartsOn = lang === "en" ? 0 : 1;
  const weekStart = (d: Date) => addDays(d, -((d.getDay() - weekStartsOn + 7) % 7));

  /** One column per week (oldest on the left), one row per weekday, with the month names on top */
  const grid = useMemo(() => {
    const weeks: { day: string; inRange: boolean }[][] = [];
    const cursor = weekStart(addDays(today, -(YEAR_DAYS - 1)));
    while (localDayKey(cursor) <= todayKey) {
      const week: { day: string; inRange: boolean }[] = [];
      for (let i = 0; i < 7; i += 1) {
        const key = localDayKey(cursor);
        week.push({ day: key, inRange: key >= firstKey && key <= todayKey });
        cursor.setDate(cursor.getDate() + 1);
      }
      weeks.push(week);
    }
    // a month's name goes over the first week that starts in it
    const labels: { col: number; label: string }[] = [];
    let lastMonth = -1;
    weeks.forEach((week, col) => {
      const date = dayDate(week[0].day);
      if (date.getMonth() !== lastMonth) {
        if (col > 0 || week[0].day.endsWith("-01")) labels.push({ col, label: date.toLocaleDateString(locale, { month: "short" }) });
        lastMonth = date.getMonth();
      }
    });
    // keep a label only if there is room before the next one
    return { weeks, labels: labels.filter((m, i) => i === labels.length - 1 || labels[i + 1].col - m.col >= 3) };
    // `todayKey` stands for today: it only changes at midnight
  }, [locale, weekStartsOn, firstKey, todayKey]);

  const weekdayNames = useMemo(() => {
    const base = new Date(2024, 0, 1 + ((weekStartsOn - 1 + 7) % 7), 12); // 2024-01-01 was a Monday
    return Array.from({ length: 7 }, (_, i) => addDays(base, i).toLocaleDateString(locale, { weekday: "short" }).replace(/\.$/, ""));
  }, [weekStartsOn, locale]);

  const stats = useMemo(() => {
    const total = series.reduce((a, d) => a + valueOf(d, metric), 0);
    const active = series.filter(isActive).length;
    const peak = series.reduce<DailySeriesPoint | null>((best, d) => (valueOf(d, metric) > (best ? valueOf(best, metric) : 0) ? d : best), null);
    const { longest, current } = streaks(series);
    // average per weekday, only to name the busiest one
    const sums = Array(7).fill(0) as number[];
    const counts = Array(7).fill(0) as number[];
    for (const d of series) {
      const wd = dayDate(d.day).getDay();
      sums[wd] += valueOf(d, metric);
      counts[wd] += 1;
    }
    const avgs = sums.map((v, i) => (counts[i] ? v / counts[i] : 0));
    const best = avgs.reduce((b, v, i) => (v > avgs[b] ? i : b), 0);
    const bestWeekday = avgs[best] > 0 ? new Date(2024, 0, 7 + best).toLocaleDateString(locale, { weekday: "long" }) : null;
    return { total, active, days: series.length, peak, longest, current, bestWeekday };
  }, [series, metric, locale]);

  const unitOf = (n: number) => `${formatMetric(metric, n)}${metric === "tokens" ? " tokens" : metric === "messages" ? ` ${t("mensajes")}` : ""}`;

  const describe = (day: string) => {
    const d = byDay.get(day);
    const v = d ? valueOf(d, metric) : 0;
    const date = formatDay(day, "long");
    if (v <= 0) return t("Sin uso el {date}", { date });
    return `${unitOf(v)} · ${date}`;
  };

  const inspected = selectedDay ? (byDay.get(selectedDay) ?? null) : null;
  const inspectedParts = inspected
    ? sortSources(Object.keys(inspected.bySource))
        .map((src) => ({
          src,
          value:
            metric === "cost"
              ? (inspected.costBySource[src] ?? 0)
              : metric === "messages"
                ? (inspected.messagesBySource[src] ?? 0)
                : (inspected.bySource[src] ?? 0),
        }))
        .filter((p) => p.value > 0)
    : [];

  const cellGap = 2;
  /** the tooltip lives outside the scroller so it is never clipped; near an edge it opens inwards */
  const showTip = (day: string, cell: HTMLElement) => {
    const host = cell.closest(".usage-heat-host")!.getBoundingClientRect();
    const r = cell.getBoundingClientRect();
    const x = r.left - host.left + r.width / 2;
    const side = x < host.width * 0.25 ? "left" : x > host.width * 0.75 ? "right" : "center";
    setHovered({ day, x, y: r.top - host.top, side });
  };
  const hoveredPoint = hovered ? byDay.get(hovered.day) : undefined;

  /** One square of the map */
  const dayCell = (day: string) => {
    const d = byDay.get(day);
    const level = levelOf(d ? valueOf(d, metric) : 0, thresholds);
    const selected = selectedDay === day;
    return (
      <button
        key={day}
        type="button"
        role="gridcell"
        aria-label={describe(day)}
        aria-pressed={selected}
        data-level={level}
        onMouseEnter={(e) => showTip(day, e.currentTarget)}
        onFocus={(e) => showTip(day, e.currentTarget)}
        onBlur={() => setHovered(null)}
        onClick={() => setSelectedDay(selected ? null : day)}
        className="usage-heat-cell aspect-square cursor-pointer"
        style={{
          background: LEVEL_FILL[level],
          borderRadius: 3,
          boxShadow: selected ? "0 0 0 1.5px var(--foreground)" : undefined,
        }}
      />
    );
  };

  return (
    <div className="space-y-6">
      {/* Filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSourceFilter("all")}
            className={`h-7 px-3 rounded-full text-[11px] font-medium cursor-pointer transition-colors ${sourceFilter === "all" ? "menu-row-active" : "btn-soft"}`}
          >
            {t("Todas")}
          </button>
          {availableSources.map((src) => (
            <button
              key={src}
              type="button"
              onClick={() => setSourceFilter(src)}
              className={`h-7 px-3 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                sourceFilter === src ? "menu-row-active" : "btn-soft"
              }`}
            >
              <SourceMark source={src} />
              {sourceDisplayName(src)}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <Choice<DailyMetric>
            value={metric}
            onChange={setMetric}
            options={[
              { value: "tokens", label: t("Tokens") },
              { value: "cost", label: t("Coste") },
              { value: "messages", label: t("Mensajes") },
            ]}
          />
          <button
            type="button"
            onClick={() => void load(true)}
            disabled={loading}
            title={t("Volver a leer los registros")}
            aria-label={t("Volver a leer los registros")}
            className="h-7 w-7 rounded-full flex items-center justify-center text-[var(--muted-foreground)] bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {error && (
        <p className="text-xs rounded-lg border px-3 py-2" style={{ color: "var(--destructive)", borderColor: "var(--destructive)" }}>
          {error}
        </p>
      )}

      <Group
        title={t("Uso diario")}
        description={
          loading && !rows.length
            ? t("Leyendo registros…")
            : t("{total} · {n} días con actividad", { total: unitOf(stats.total), n: stats.active })
        }
      >
        <Block className="space-y-3">
          <div className="usage-heat-host relative" onMouseLeave={() => setHovered(null)}>
            <div className="overflow-x-auto pb-1">
              <div className="usage-heat inline-grid min-w-full" style={{ gridTemplateColumns: "auto 1fr", columnGap: 6 }}>
                <span />
                {/* month names */}
                <div className="relative h-4 text-[10px]" style={{ color: "var(--muted-foreground)" }}>
                  {grid.labels.map((m) => (
                    <span
                      key={`${m.col}-${m.label}`}
                      className="absolute top-0 whitespace-nowrap first-letter:uppercase"
                      style={{ left: `calc(${m.col} * (100% + ${cellGap}px) / ${grid.weeks.length})` }}
                    >
                      {m.label}
                    </span>
                  ))}
                </div>
                {/* weekday names, every other row */}
                <div className="grid text-[10px] leading-none" style={{ gridTemplateRows: "repeat(7, 1fr)", rowGap: cellGap, color: "var(--muted-foreground)" }}>
                  {weekdayNames.map((label, i) => (
                    <span key={i} className="flex items-center pr-0.5 first-letter:uppercase">
                      {i % 2 === 0 && i < 6 ? label : ""}
                    </span>
                  ))}
                </div>
                <div
                  role="grid"
                  aria-label={t("Uso diario")}
                  className="grid"
                  style={{
                    gridTemplateColumns: `repeat(${grid.weeks.length}, minmax(6px, 1fr))`,
                    gridTemplateRows: "repeat(7, auto)",
                    gridAutoFlow: "column",
                    gap: cellGap,
                  }}
                >
                  {grid.weeks.flatMap((week) =>
                    week.map(({ day, inRange }) => (inRange ? dayCell(day) : <span key={day} aria-hidden="true" className="aspect-square" />))
                  )}
                </div>
              </div>
            </div>
            {hovered && (
              <div
                className="usage-chart-tip pointer-events-none absolute z-10 rounded-lg px-2.5 py-1.5 text-[11px] whitespace-nowrap"
                style={{
                  left: hovered.x,
                  top: hovered.y,
                  transform: `translate(${hovered.side === "left" ? "-8px" : hovered.side === "right" ? "calc(-100% + 8px)" : "-50%"}, calc(-100% - 6px))`,
                }}
                role="status"
              >
                <span className="font-semibold tabular-nums">
                  {hoveredPoint && valueOf(hoveredPoint, metric) > 0 ? formatMetric(metric, valueOf(hoveredPoint, metric)) : t("Sin uso")}
                </span>
                <span className="ml-1.5 first-letter:uppercase" style={{ color: "var(--muted-foreground)" }}>
                  {formatDay(hovered.day, "long")}
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
            <span>{t("Haz clic en un día para ver su desglose.")}</span>
            <span className="inline-flex items-center gap-1">
              <span className="mr-0.5">{t("Menos")}</span>
              {LEVEL_FILL.map((fill, i) => (
                <span key={i} className="h-2.5 w-2.5 rounded-[3px]" style={{ background: fill }} />
              ))}
              <span className="ml-0.5">{t("Más")}</span>
            </span>
          </div>

          {inspected && (
            <div
              className="rounded-xl border px-3.5 py-2.5 space-y-2 text-xs"
              style={{ borderColor: "var(--border)", background: "color-mix(in srgb, var(--foreground) 3%, transparent)" }}
            >
              <div className="flex items-baseline justify-between gap-3">
                <p className="font-semibold first-letter:uppercase">{formatDay(inspected.day, "long")}</p>
                <p className="font-mono tabular-nums">{valueOf(inspected, metric) > 0 ? formatMetric(metric, valueOf(inspected, metric)) : t("Sin uso")}</p>
              </div>
              {inspectedParts.length > 0 && (
                <div className="space-y-1">
                  {inspectedParts.map((p) => (
                    <div key={p.src} className="flex items-center gap-2">
                      <SourceMark source={p.src} />
                      <span className="flex-1 truncate">{sourceDisplayName(p.src)}</span>
                      <span className="font-mono tabular-nums">{formatMetric(metric, p.value)}</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 border-t" style={{ borderColor: "var(--border)" }}>
                <div>
                  <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Entrada nueva")}</p>
                  <p className="font-mono tabular-nums">{compact(inspected.input)}</p>
                </div>
                <div>
                  <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Salida")}</p>
                  <p className="font-mono tabular-nums">{compact(inspected.output)}</p>
                </div>
                <div>
                  <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Caché leída")}</p>
                  <p className="font-mono tabular-nums">{compact(inspected.cacheRead)}</p>
                </div>
                <div>
                  <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Coste / Mensajes")}</p>
                  <p className="font-mono tabular-nums">
                    {inspected.cost > 0 ? money(inspected.cost) : "—"} · {inspected.messages}
                  </p>
                </div>
              </div>
            </div>
          )}
        </Block>
      </Group>

      <Group title={t("Rachas y récords")}>
        <Block>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            {[
              { label: t("Días con actividad"), value: `${stats.active} / ${stats.days}` },
              { label: t("Racha actual"), value: t(stats.current === 1 ? "{n} día" : "{n} días", { n: stats.current }) },
              { label: t("Racha más larga"), value: t(stats.longest === 1 ? "{n} día" : "{n} días", { n: stats.longest }) },
              {
                label: t("Día récord"),
                value: stats.peak ? `${formatMetric(metric, valueOf(stats.peak, metric))} · ${formatDay(stats.peak.day)}` : "—",
                onClick: stats.peak ? () => setSelectedDay(stats.peak!.day) : undefined,
              },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                disabled={!item.onClick}
                onClick={item.onClick}
                className={`rounded-lg border px-2.5 py-2 text-left ${item.onClick ? "cursor-pointer hover:bg-[var(--secondary)]" : "cursor-default"}`}
                style={{ borderColor: "var(--border)" }}
              >
                <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{item.label}</p>
                <p className="font-mono font-semibold tabular-nums mt-0.5 truncate">{item.value}</p>
              </button>
            ))}
          </div>
          {stats.bestWeekday && (
            <p className="mt-3 text-[11px]" style={{ color: "var(--muted-foreground)" }}>
              {t("El día de la semana con más uso suele ser el {day}.", { day: stats.bestWeekday })}
            </p>
          )}
        </Block>
      </Group>
    </div>
  );
};
