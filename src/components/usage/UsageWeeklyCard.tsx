import React, { useEffect, useMemo, useState } from "react";
import { Clock, Flame, FolderGit2, ImageIcon, Trophy } from "lucide-react";
import { Choice } from "../settings/settingsUi";
import { t, useLanguage } from "../../lib/i18n";
import { compact } from "../../lib/pricing";
import { localDayKey, sourceDisplayName } from "../../lib/usageAnalytics";
import { loadUsageActivity } from "../../lib/usageHistory";
import { summarizePeriod, weekRange } from "../../lib/usageWeekly";
import type { UsageActivity } from "../../lib/tauriBridge";
import { formatDay, SourceMark } from "./UsageCharts";
import { UsageYearShare } from "./UsageYearShare";

/** windows read for the streak: a streak that reaches the edge of one asks for the next */
const STREAK_WINDOWS = [14, 120, 365];

/**
 * «Tu semana»: made by itself from the agents' logs — hours with AI, the most used tool, the streak and the star
 * project — with the shareable image of the year one click away.
 */
export const UsageWeeklyCard: React.FC = () => {
  const lang = useLanguage((s) => s.lang);
  const [back, setBack] = useState<0 | 1>(0);
  const [windowIdx, setWindowIdx] = useState(0);
  const [activity, setActivity] = useState<UsageActivity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    let alive = true;
    loadUsageActivity(STREAK_WINDOWS[windowIdx])
      .then((rows) => alive && setActivity(rows))
      .catch((err) => alive && setError(String(err).replace(/^Error:\s*/, "")));
    return () => {
      alive = false;
    };
  }, [windowIdx]);

  const today = localDayKey(new Date());
  const weekStartsOn = lang === "en" ? 0 : 1;
  const range = weekRange(today, back, weekStartsOn);

  const summary = useMemo(() => {
    if (!activity) return null;
    const active = new Set(activity.filter((b) => b.tokens > 0 || b.messages > 0).map((b) => b.day));
    return summarizePeriod(activity, range.from, range.to, active);
  }, [activity, range.from, range.to]);

  // the streak touches the oldest day read: read further back (once per window)
  useEffect(() => {
    if (!summary || windowIdx >= STREAK_WINDOWS.length - 1) return;
    if (summary.streak >= STREAK_WINDOWS[windowIdx] - 1) setWindowIdx((i) => i + 1);
  }, [summary, windowIdx]);

  const streakCapped = summary && windowIdx === STREAK_WINDOWS.length - 1 && summary.streak >= STREAK_WINDOWS[windowIdx] - 1;
  const dash = <span style={{ color: "var(--muted-foreground)" }}>—</span>;
  const loading = !activity && !error;

  const tiles: { icon: React.ReactNode; label: string; value: React.ReactNode; sub: string; title?: string }[] = summary
    ? [
        {
          icon: <Clock className="h-3.5 w-3.5" />,
          label: t("Horas con IA"),
          value: `${summary.hours} h`,
          sub: t(summary.activeDays === 1 ? "en {n} día" : "en {n} días", { n: summary.activeDays }),
        },
        {
          icon: <Trophy className="h-3.5 w-3.5" />,
          label: t("Herramienta más usada"),
          value: summary.topTool ? (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <SourceMark source={summary.topTool.source} className="h-4 w-4 shrink-0" />
              <span className="truncate">{sourceDisplayName(summary.topTool.source)}</span>
            </span>
          ) : (
            dash
          ),
          sub: summary.topTool ? t("{pct} % de los tokens", { pct: Math.round(summary.topTool.share * 100) }) : "",
        },
        {
          icon: <Flame className="h-3.5 w-3.5" />,
          label: t("Racha"),
          value: `${summary.streak}${streakCapped ? "+" : ""} ${t(summary.streak === 1 ? "día" : "días")}`,
          sub: summary.streak > 0 ? t("seguidos usando IA") : t("sin racha ahora mismo"),
        },
        {
          icon: <FolderGit2 className="h-3.5 w-3.5" />,
          label: t("Proyecto estrella"),
          value: summary.topProject ? <span className="truncate">{summary.topProject.name}</span> : dash,
          sub: summary.topProject
            ? t("{pct} % · {tokens} tokens", { pct: Math.round(summary.topProject.share * 100), tokens: compact(summary.topProject.tokens) })
            : "",
          title: summary.topProject?.path,
        },
      ]
    : [];

  return (
    <div
      className="@container settings-card rounded-xl border px-4 py-3.5 space-y-3"
      style={{ borderColor: "var(--border)", background: "color-mix(in srgb, var(--usage-heat-4) 5%, var(--card))" }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[13px] font-semibold">{back === 0 ? t("Tu semana") : t("Tu semana pasada")}</p>
          <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
            {range.from === range.to ? formatDay(range.from) : `${formatDay(range.from)} – ${formatDay(range.to)}`}
            {summary && summary.tokens > 0 && ` · ${compact(summary.tokens)} tokens · ${t("{n} respuestas", { n: summary.messages.toLocaleString() })}`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Choice<"0" | "1">
            value={String(back) as "0" | "1"}
            onChange={(v) => setBack(v === "1" ? 1 : 0)}
            options={[
              { value: "0", label: t("Esta semana") },
              { value: "1", label: t("Semana pasada") },
            ]}
          />
          <button
            type="button"
            onClick={() => setSharing(true)}
            className="h-7 inline-flex items-center gap-1.5 rounded-full px-3 text-[11px] font-medium btn-soft cursor-pointer"
            title={t("Crear una imagen de tu año con la IA para compartir")}
          >
            <ImageIcon className="h-3.5 w-3.5" />
            {t("Imagen de tu año")}
          </button>
        </div>
      </div>

      {error ? (
        <p className="text-xs" style={{ color: "var(--destructive)" }}>
          {error}
        </p>
      ) : loading ? (
        <div className="grid grid-cols-2 @2xl:grid-cols-4 gap-2">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-[62px] rounded-lg border animate-pulse" style={{ borderColor: "var(--border)", background: "var(--secondary)" }} />
          ))}
        </div>
      ) : summary && summary.tokens === 0 && summary.messages === 0 ? (
        <p className="py-3 text-center text-xs" style={{ color: "var(--muted-foreground)" }}>
          {back === 0 ? t("Aún no hay actividad esta semana.") : t("No hubo actividad la semana pasada.")}
        </p>
      ) : (
        <div className="grid grid-cols-2 @2xl:grid-cols-4 gap-2 text-xs">
          {tiles.map((tile) => (
            <div key={tile.label} className="min-w-0 rounded-lg border px-2.5 py-2" style={{ borderColor: "var(--border)", background: "var(--card)" }} title={tile.title}>
              <p className="flex items-center gap-1.5 text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
                {tile.icon}
                <span className="truncate">{tile.label}</span>
              </p>
              <p className="mt-1 flex min-w-0 text-[15px] font-semibold tabular-nums">{tile.value}</p>
              {tile.sub && (
                <p className="truncate text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
                  {tile.sub}
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      {sharing && <UsageYearShare onClose={() => setSharing(false)} />}
    </div>
  );
};
