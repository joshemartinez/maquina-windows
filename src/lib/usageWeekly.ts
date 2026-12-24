import { localDayKey, sortSources } from "./usageAnalytics.ts";

/** One hour of one tool in one folder, as `usage_activity` reports it */
export interface ActivityBucket {
  day: string;
  hour: number;
  source: string;
  project: string;
  tokens: number;
  messages: number;
}

export interface PeriodSummary {
  /** first and last day, "YYYY-MM-DD" */
  from: string;
  to: string;
  /** clock hours with at least one answer of any tool */
  hours: number;
  activeDays: number;
  tokens: number;
  messages: number;
  /** the tool that used the most tokens, and its share of the period */
  topTool: { source: string; tokens: number; share: number } | null;
  /** every tool, most used first */
  tools: { source: string; tokens: number; share: number }[];
  /** the folder that used the most tokens (full path) and its share */
  topProject: { path: string; name: string; tokens: number; share: number } | null;
  /** consecutive active days up to the period's last day (or the day before, if that one is still empty) */
  streak: number;
  /** the busiest day of the period */
  bestDay: { day: string; tokens: number } | null;
  /** the busiest hour of the day (0–23) across the period */
  bestHour: number | null;
}

/** Last part of a folder path: "D:\\WEB2\\maquina" → "maquina" */
export function projectName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

const addDays = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return localDayKey(new Date(y, m - 1, d + n, 12));
};

/** Monday (or Sunday when `weekStartsOn` is 0) of the week that holds `day` */
export function weekStartOf(day: string, weekStartsOn: 0 | 1 = 1): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, m - 1, d, 12);
  return addDays(day, -((date.getDay() - weekStartsOn + 7) % 7));
}

/**
 * What a stretch of days looked like. `activeDays` (any day with usage, from every tool) feeds the streak, which may
 * reach back before `from`; the rest only counts the buckets inside the stretch.
 */
export function summarizePeriod(buckets: ActivityBucket[], from: string, to: string, activeDays: Set<string> = new Set()): PeriodSummary {
  const inside = buckets.filter((b) => b.day >= from && b.day <= to && (b.tokens > 0 || b.messages > 0));
  const hours = new Set<string>();
  const days = new Set<string>();
  const bySource = new Map<string, number>();
  const byProject = new Map<string, { path: string; tokens: number }>();
  const byDay = new Map<string, number>();
  const byHour = new Map<number, number>();
  let tokens = 0;
  let messages = 0;
  for (const b of inside) {
    hours.add(`${b.day}#${b.hour}`);
    days.add(b.day);
    tokens += b.tokens;
    messages += b.messages;
    bySource.set(b.source, (bySource.get(b.source) ?? 0) + b.tokens);
    byDay.set(b.day, (byDay.get(b.day) ?? 0) + b.tokens);
    byHour.set(b.hour, (byHour.get(b.hour) ?? 0) + b.tokens);
    if (b.project) {
      const key = b.project.toLowerCase();
      const cur = byProject.get(key) ?? { path: b.project, tokens: 0 };
      cur.tokens += b.tokens;
      byProject.set(key, cur);
    }
  }
  const share = (n: number) => (tokens > 0 ? n / tokens : 0);
  const order = sortSources(bySource.keys());
  const tools = [...bySource.entries()]
    .map(([source, n]) => ({ source, tokens: n, share: share(n) }))
    .sort((a, b) => b.tokens - a.tokens || order.indexOf(a.source) - order.indexOf(b.source));
  const top = [...byProject.values()].sort((a, b) => b.tokens - a.tokens)[0];
  const bestDay = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0];
  const bestHour = [...byHour.entries()].sort((a, b) => b[1] - a[1])[0];

  const all = new Set([...activeDays, ...days]);
  let streak = 0;
  let cursor = all.has(to) ? to : addDays(to, -1);
  while (all.has(cursor)) {
    streak += 1;
    cursor = addDays(cursor, -1);
  }

  return {
    from,
    to,
    hours: hours.size,
    activeDays: days.size,
    tokens,
    messages,
    topTool: tools[0] && tools[0].tokens > 0 ? tools[0] : null,
    tools,
    topProject: top && top.tokens > 0 ? { path: top.path, name: projectName(top.path), tokens: top.tokens, share: share(top.tokens) } : null,
    streak,
    bestDay: bestDay ? { day: bestDay[0], tokens: bestDay[1] } : null,
    bestHour: bestHour ? bestHour[0] : null,
  };
}

/** The week that holds `today` (up to today), or the one before (`back` = 1) */
export function weekRange(today: string, back = 0, weekStartsOn: 0 | 1 = 1): { from: string; to: string } {
  const start = addDays(weekStartOf(today, weekStartsOn), -7 * back);
  const end = addDays(start, 6);
  return { from: start, to: end < today ? end : today };
}
