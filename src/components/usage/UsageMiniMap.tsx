import React, { useEffect, useMemo, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { t, useLanguage } from "../../lib/i18n";
import { loadUsageRows } from "../../lib/usageHistory";
import { localDayKey } from "../../lib/usageAnalytics";
import type { UsageRow } from "../../lib/tauriBridge";
import { formatDay, formatMetric, LEVEL_FILL, levelOf, levelThresholds } from "./UsageCharts";

const DAYS = 30;
const LOCALES = { es: "es-ES", en: "en-US", zh: "zh-CN" } as const;

/** The tools whose logs say on which day each answer happened (OpenCode only reports totals, Vibe only a budget) */
export const MINI_MAP_SOURCES = new Set(["claude-code", "codex", "antigravity"]);

/**
 * The last 30 days of one tool in squares, like the yearly map of «Uso diario», for the popover of a usage ring.
 * A click on it opens «Uso diario» on that tool.
 */
export const UsageMiniMap: React.FC<{ source: string; onOpen: () => void }> = ({ source, onOpen }) => {
  const lang = useLanguage((s) => s.lang);
  const locale = LOCALES[lang as keyof typeof LOCALES] ?? "es-ES";
  const [rows, setRows] = useState<UsageRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    loadUsageRows(DAYS)
      .then((all) => alive && setRows(all))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, []);

  const view = useMemo(() => {
    const byDay = new Map<string, number>();
    for (const r of rows ?? []) {
      if (r.source !== source) continue;
      byDay.set(r.day, (byDay.get(r.day) ?? 0) + r.input + r.output + r.cache_write);
    }
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const todayKey = localDayKey(today);
    const first = new Date(today);
    first.setDate(first.getDate() - (DAYS - 1));
    const firstKey = localDayKey(first);
    const weekStartsOn = lang === "en" ? 0 : 1;
    const cursor = new Date(first);
    cursor.setDate(cursor.getDate() - ((cursor.getDay() - weekStartsOn + 7) % 7));
    const weeks: { day: string; inRange: boolean }[][] = [];
    while (localDayKey(cursor) <= todayKey) {
      const week: { day: string; inRange: boolean }[] = [];
      for (let i = 0; i < 7; i += 1) {
        const key = localDayKey(cursor);
        week.push({ day: key, inRange: key >= firstKey && key <= todayKey });
        cursor.setDate(cursor.getDate() + 1);
      }
      weeks.push(week);
    }
    const values = [...byDay.values()];
    const total = values.reduce((a, b) => a + b, 0);
    const best = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
    const weekdays = Array.from({ length: 7 }, (_, i) =>
      new Date(2024, 0, 1 + ((weekStartsOn - 1 + 7) % 7) + i, 12).toLocaleDateString(locale, { weekday: "narrow" })
    );
    return { byDay, weeks, thresholds: levelThresholds(values), total, active: values.filter((v) => v > 0).length, best, weekdays };
  }, [rows, source, lang, locale]);

  const cell = 13;
  const gap = 2;

  return (
    <button
      type="button"
      onClick={onOpen}
      title={t("Abrir Uso diario")}
      className="group w-full rounded-lg border border-[var(--border)] px-2.5 py-2 text-left hover:bg-[var(--secondary)] cursor-pointer"
    >
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--muted-foreground)]">
        <span>{t("Últimos 30 días")}</span>
        <ArrowUpRight className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-70" />
      </div>
      {failed ? (
        <p className="text-[11px] text-[var(--muted-foreground)]">{t("No se pudo leer el historial.")}</p>
      ) : (
        <div className="flex items-start gap-3">
          <div className="flex shrink-0" style={{ gap: 4 }}>
            <div className="grid text-[9px] leading-none text-[var(--muted-foreground)]" style={{ gridTemplateRows: `repeat(7, ${cell}px)`, rowGap: gap }}>
              {view.weekdays.map((d, i) => (
                <span key={i} className="flex items-center uppercase">
                  {i % 2 === 0 ? d : ""}
                </span>
              ))}
            </div>
            <div
              className="grid"
              aria-label={t("Últimos 30 días")}
              style={{ gridTemplateColumns: `repeat(${view.weeks.length}, ${cell}px)`, gridTemplateRows: `repeat(7, ${cell}px)`, gridAutoFlow: "column", gap }}
            >
              {view.weeks.flatMap((week) =>
                week.map(({ day, inRange }) => {
                  if (!inRange) return <span key={day} aria-hidden="true" />;
                  const v = view.byDay.get(day) ?? 0;
                  const level = rows ? levelOf(v, view.thresholds) : 0;
                  const label = `${v > 0 ? `${formatMetric("tokens", v)} tokens` : t("Sin uso")} · ${formatDay(day, "long")}`;
                  return (
                    <span
                      key={day}
                      title={label}
                      aria-label={label}
                      className={rows ? "" : "animate-pulse"}
                      style={{ background: LEVEL_FILL[level], borderRadius: 2.5 }}
                    />
                  );
                })
              )}
            </div>
          </div>
          <div className="min-w-0 flex-1 space-y-1 text-[10.5px] leading-tight">
            <div>
              <p className="text-[var(--muted-foreground)]">{t("Total")}</p>
              <p className="font-mono tabular-nums text-[var(--foreground)]">{rows ? `${formatMetric("tokens", view.total)} tokens` : "…"}</p>
            </div>
            <div>
              <p className="text-[var(--muted-foreground)]">{t("Días con actividad")}</p>
              <p className="font-mono tabular-nums text-[var(--foreground)]">{rows ? `${view.active} / ${DAYS}` : "…"}</p>
            </div>
            {view.best && view.best[1] > 0 && (
              <div>
                <p className="text-[var(--muted-foreground)]">{t("Día récord")}</p>
                <p className="truncate font-mono tabular-nums text-[var(--foreground)]">{`${formatMetric("tokens", view.best[1])} · ${formatDay(view.best[0])}`}</p>
              </div>
            )}
          </div>
        </div>
      )}
    </button>
  );
};

