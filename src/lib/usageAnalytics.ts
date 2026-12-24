import { quotaRings } from "./usageQuota.ts";
import { USAGE_WIDGET_SOURCES, type UsageWidgetSource } from "./usageWidget.ts";
import { compact, costOf, money, type Price, type Tokens } from "./pricing.ts";

export type UsageSectionId =
  | "overview"
  | "quotas"
  | "activity"
  | "daily"
  | "models"
  | "budgets"
  | "widget";

export interface UsageWindowLimit {
  used_percent: number;
  window_minutes: number;
  resets_at: number | null;
  label: string | null;
}

export interface UsageWindowsData {
  source: UsageWidgetSource;
  unit: "tokens" | "turns";
  last_5h: number;
  last_7d: number;
  primary: UsageWindowLimit | null;
  secondary: UsageWindowLimit | null;
  limits_at: number | null;
}

export interface RawUsageRow {
  day: string;
  source: string;
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  messages: number;
  cost?: number | null;
}

export interface RawChatUsageRow {
  day: string;
  provider: string;
  model: string;
  input: number;
  output: number;
  calls: number;
}

export type QuotaHealthStatus = "none" | "healthy" | "moderate" | "high" | "exhausted";

export interface QuotaServiceSummary {
  source: UsageWidgetSource;
  id: string;
  name: string;
  unit: "tokens" | "turns";
  last5h: number;
  last7d: number;
  session: number | null; // 0..1
  weekly: number | null; // 0..1
  primary: UsageWindowLimit | null;
  secondary: UsageWindowLimit | null;
  limitsAt: number | null;
  highestPct: number | null;
  tightestWindow: "primary" | "secondary" | null;
  tightestResetsAt: number | null;
  status: QuotaHealthStatus;
}

export interface QuotaOverviewSummary {
  services: QuotaServiceSummary[];
  activeCount: number;
  warningCount: number;
  criticalCount: number;
  tightest: QuotaServiceSummary | null;
}

export interface DailySeriesPoint extends Tokens {
  day: string;
  total: number; // input + output + cacheWrite
  grandTotal: number; // input + output + cacheWrite + cacheRead
  messages: number;
  cost: number;
  /** tokens (input + output + cache written) of each tool that day */
  bySource: Record<string, number>;
  costBySource: Record<string, number>;
  messagesBySource: Record<string, number>;
}

export interface SourceSummary extends Tokens {
  source: string;
  total: number;
  messages: number;
  cost: number;
  knownCost: number | null;
  share: number; // 0..1
  models: number;
}

export interface ModelSummary extends Tokens {
  key: string;
  source: string;
  model: string;
  total: number;
  messages: number;
  knownCost: number | null;
  estimatedCost: number | null;
  effectiveCost: number | null;
  cacheRatio: number; // 0..1
}

export interface UsageAnalyticsTotals extends Tokens {
  total: number; // input + output + cacheWrite
  grandTotal: number; // input + output + cacheWrite + cacheRead
  messages: number;
  cost: number;
  knownCost: number;
  activeDays: number;
  avgDailyTokens: number;
  avgDailyCost: number;
  cacheHitRatio: number; // cacheRead / (input + cacheRead)
  unpricedModels: string[];
  peakDay: DailySeriesPoint | null;
}

export interface UsageAnalyticsResult {
  days: number;
  totals: UsageAnalyticsTotals;
  dailySeries: DailySeriesPoint[];
  bySource: SourceSummary[];
  byModel: ModelSummary[];
}

export const USAGE_SOURCE_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  mistral: "Mistral Vibe",
  "chat-api": "Chat IA (API)",
};

/**
 * Each tool keeps its colour everywhere (chips, bars, stacks). The values live in usageCharts.css, one step for light
 * themes and one for dark, checked for colour-blind separation in the stack order below.
 */
export const USAGE_SOURCE_COLORS: Record<string, string> = {
  "claude-code": "var(--usage-src-claude)",
  codex: "var(--usage-src-codex)",
  opencode: "var(--usage-src-opencode)",
  antigravity: "var(--usage-src-antigravity)",
  mistral: "var(--usage-src-mistral)",
  "chat-api": "var(--usage-src-chat)",
};

/** Fixed order of the tools in stacked charts (bottom → top) and legends: neighbours stay tellable apart */
export const USAGE_SOURCE_ORDER = ["antigravity", "claude-code", "codex", "mistral", "chat-api", "opencode"];

export function sortSources(sources: Iterable<string>): string[] {
  const rank = (s: string) => {
    const i = USAGE_SOURCE_ORDER.indexOf(s);
    return i < 0 ? USAGE_SOURCE_ORDER.length : i;
  };
  return [...new Set(sources)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function sourceDisplayName(source: string): string {
  return USAGE_SOURCE_LABELS[source] ?? source;
}

export function sourceColor(source: string): string {
  return USAGE_SOURCE_COLORS[source] ?? "var(--tint, #38bdf8)";
}

export function quotaTone(pct: number): string {
  if (pct > 75) return "var(--destructive)";
  if (pct > 50) return "color-mix(in srgb, var(--terminal-ansi-yellow, orange) 65%, var(--destructive))";
  return "var(--terminal-ansi-green, #22c55e)";
}

export function quotaStatusFromPct(pct: number | null): QuotaHealthStatus {
  if (pct === null) return "none";
  if (pct >= 98) return "exhausted";
  if (pct > 75) return "high";
  if (pct > 50) return "moderate";
  return "healthy";
}

export function windowKindLabel(windowMinutes: number): "5h" | "weekly" | "monthly" {
  if (windowMinutes <= 300) return "5h";
  if (windowMinutes >= 43_200) return "monthly";
  return "weekly";
}

export function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function formatDurationSpan(ms: number): string {
  const mins = Math.max(0, Math.round(Math.abs(ms) / 60_000));
  if (mins < 1) return "< 1 min";
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} h ${remMins} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} d ${remHours} h` : `${days} d`;
}

export function formatRelativeAge(at: number | null, now = Date.now()): string {
  if (!at) return "";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "ahora";
  if (s < 3600) return `hace ${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86_400) return `hace ${Math.round(s / 3600)} h`;
  return `hace ${Math.round(s / 86_400)} d`;
}

export function summarizeQuotas(
  rows: UsageWindowsData[],
  now = Date.now()
): QuotaOverviewSummary {
  const bySource = new Map(rows.map((r) => [r.source, r]));
  const services: QuotaServiceSummary[] = USAGE_WIDGET_SOURCES.map((meta) => {
    const raw = bySource.get(meta.source);
    if (!raw) {
      return {
        source: meta.source,
        id: meta.id,
        name: meta.name,
        unit: meta.source === "antigravity" ? "turns" : "tokens",
        last5h: 0,
        last7d: 0,
        session: null,
        weekly: null,
        primary: null,
        secondary: null,
        limitsAt: null,
        highestPct: null,
        tightestWindow: null,
        tightestResetsAt: null,
        status: "none",
      };
    }
    const rings = quotaRings(raw, now);
    const sessionPct = rings.session !== null ? rings.session * 100 : null;
    const weeklyPct = rings.weekly !== null ? rings.weekly * 100 : null;
    let highestPct: number | null = null;
    let tightestWindow: "primary" | "secondary" | null = null;
    let tightestResetsAt: number | null = null;

    if (sessionPct !== null && (weeklyPct === null || sessionPct >= weeklyPct)) {
      highestPct = sessionPct;
      tightestWindow = "primary";
      tightestResetsAt = raw.primary?.resets_at ?? null;
    } else if (weeklyPct !== null) {
      highestPct = weeklyPct;
      tightestWindow = "secondary";
      tightestResetsAt = raw.secondary?.resets_at ?? null;
    }

    return {
      source: meta.source,
      id: meta.id,
      name: meta.name,
      unit: raw.unit,
      last5h: raw.last_5h,
      last7d: raw.last_7d,
      session: rings.session,
      weekly: rings.weekly,
      primary: raw.primary,
      secondary: raw.secondary,
      limitsAt: raw.limits_at,
      highestPct,
      tightestWindow,
      tightestResetsAt,
      status: quotaStatusFromPct(highestPct),
    };
  });

  let activeCount = 0;
  let warningCount = 0;
  let criticalCount = 0;
  let tightest: QuotaServiceSummary | null = null;

  for (const svc of services) {
    if (svc.highestPct === null) continue;
    activeCount += 1;
    if (svc.highestPct > 75) criticalCount += 1;
    else if (svc.highestPct > 50) warningCount += 1;
    if (!tightest || svc.highestPct > (tightest.highestPct ?? -1)) {
      tightest = svc;
    }
  }

  return { services, activeCount, warningCount, criticalCount, tightest };
}

const emptyTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

export function analyzeUsageRows(
  agentRows: RawUsageRow[],
  chatRows: RawChatUsageRow[],
  days: number,
  priceForFn: (model: string) => Price | null,
  now = Date.now()
): UsageAnalyticsResult {
  const safeDays = Math.max(1, Math.min(365, Math.round(days)));
  const dayKeys: string[] = [];
  for (let i = safeDays - 1; i >= 0; i -= 1) {
    dayKeys.push(localDayKey(new Date(now - i * 86_400_000)));
  }
  const since = dayKeys[0];

  const normalizedChat: RawUsageRow[] = chatRows
    .filter((r) => r.day >= since)
    .map((r) => ({
      day: r.day,
      source: "chat-api",
      model: r.provider ? `${r.provider}/${r.model}` : r.model,
      input: r.input,
      output: r.output,
      cache_read: 0,
      cache_write: 0,
      messages: r.calls,
      cost: null,
    }));

  const allRows = [...agentRows.filter((r) => r.day >= since), ...normalizedChat];

  const dayMap = new Map<string, DailySeriesPoint>();
  for (const day of dayKeys) {
    dayMap.set(day, {
      day,
      ...emptyTokens(),
      total: 0,
      grandTotal: 0,
      messages: 0,
      cost: 0,
      bySource: {},
      costBySource: {},
      messagesBySource: {},
    });
  }

  const sourceMap = new Map<string, Omit<SourceSummary, "share" | "models"> & { modelSet: Set<string> }>();
  const modelMap = new Map<string, ModelSummary>();
  const unpricedSet = new Set<string>();

  const totals: UsageAnalyticsTotals = {
    ...emptyTokens(),
    total: 0,
    grandTotal: 0,
    messages: 0,
    cost: 0,
    knownCost: 0,
    activeDays: 0,
    avgDailyTokens: 0,
    avgDailyCost: 0,
    cacheHitRatio: 0,
    unpricedModels: [],
    peakDay: null,
  };

  for (const r of allRows) {
    const rowTokens = r.input + r.output + r.cache_write;
    const rowGrand = rowTokens + r.cache_read;
    const price = priceForFn(r.model);
    const known = typeof r.cost === "number" && Number.isFinite(r.cost) ? r.cost : null;
    const estimated = price
      ? costOf(
          { input: r.input, output: r.output, cacheRead: r.cache_read, cacheWrite: r.cache_write },
          price
        )
      : null;
    const rowCost = known ?? estimated ?? 0;

    // Daily bucket
    let dayPoint = dayMap.get(r.day);
    if (!dayPoint) {
      dayPoint = {
        day: r.day,
        ...emptyTokens(),
        total: 0,
        grandTotal: 0,
        messages: 0,
        cost: 0,
        bySource: {},
        costBySource: {},
        messagesBySource: {},
      };
      dayMap.set(r.day, dayPoint);
    }
    dayPoint.input += r.input;
    dayPoint.output += r.output;
    dayPoint.cacheRead += r.cache_read;
    dayPoint.cacheWrite += r.cache_write;
    dayPoint.total += rowTokens;
    dayPoint.grandTotal += rowGrand;
    dayPoint.messages += r.messages;
    dayPoint.cost += rowCost;
    dayPoint.bySource[r.source] = (dayPoint.bySource[r.source] ?? 0) + rowTokens;
    dayPoint.costBySource[r.source] = (dayPoint.costBySource[r.source] ?? 0) + rowCost;
    dayPoint.messagesBySource[r.source] = (dayPoint.messagesBySource[r.source] ?? 0) + r.messages;

    // Source bucket
    let src = sourceMap.get(r.source);
    if (!src) {
      src = {
        source: r.source,
        ...emptyTokens(),
        total: 0,
        messages: 0,
        cost: 0,
        knownCost: 0,
        modelSet: new Set(),
      };
      sourceMap.set(r.source, src);
    }
    src.input += r.input;
    src.output += r.output;
    src.cacheRead += r.cache_read;
    src.cacheWrite += r.cache_write;
    src.total += rowTokens;
    src.messages += r.messages;
    src.cost += rowCost;
    src.modelSet.add(r.model);
    if (known === null) src.knownCost = null;
    else if (src.knownCost !== null) src.knownCost += known;

    // Model bucket
    const mKey = `${r.source}|${r.model}`;
    let mod = modelMap.get(mKey);
    if (!mod) {
      mod = {
        key: mKey,
        source: r.source,
        model: r.model,
        ...emptyTokens(),
        total: 0,
        messages: 0,
        knownCost: 0,
        estimatedCost: null,
        effectiveCost: null,
        cacheRatio: 0,
      };
      modelMap.set(mKey, mod);
    }
    mod.input += r.input;
    mod.output += r.output;
    mod.cacheRead += r.cache_read;
    mod.cacheWrite += r.cache_write;
    mod.total += rowTokens;
    mod.messages += r.messages;
    if (known === null) mod.knownCost = null;
    else if (mod.knownCost !== null) mod.knownCost += known;

    // Totals
    totals.input += r.input;
    totals.output += r.output;
    totals.cacheRead += r.cache_read;
    totals.cacheWrite += r.cache_write;
    totals.total += rowTokens;
    totals.grandTotal += rowGrand;
    totals.messages += r.messages;
    totals.cost += rowCost;
    if (known !== null) totals.knownCost += known;
    if (known === null && !price && r.input + r.output > 0) {
      unpricedSet.add(r.model);
    }
  }

  const dailySeries = [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day));
  let peakDay: DailySeriesPoint | null = null;
  for (const d of dailySeries) {
    if (d.total > 0 || d.messages > 0) totals.activeDays += 1;
    if (d.total > 0 && (!peakDay || d.total > peakDay.total)) peakDay = d;
  }

  totals.peakDay = peakDay;
  totals.avgDailyTokens = totals.activeDays > 0 ? Math.round(totals.total / totals.activeDays) : 0;
  totals.avgDailyCost = totals.activeDays > 0 ? totals.cost / totals.activeDays : 0;
  const cacheDenom = totals.input + totals.cacheRead;
  totals.cacheHitRatio = cacheDenom > 0 ? totals.cacheRead / cacheDenom : 0;
  totals.unpricedModels = [...unpricedSet].sort();

  const totalForShare = Math.max(1, totals.total);
  const bySource: SourceSummary[] = [...sourceMap.values()]
    .map(({ modelSet, ...rest }) => ({
      ...rest,
      share: rest.total / totalForShare,
      models: modelSet.size,
    }))
    .sort((a, b) => b.total - a.total);

  const byModel: ModelSummary[] = [...modelMap.values()]
    .map((m) => {
      const price = priceForFn(m.model);
      const estimatedCost = price ? costOf(m, price) : null;
      const effectiveCost = m.knownCost !== null ? m.knownCost : estimatedCost;
      const denom = m.input + m.cacheRead;
      return {
        ...m,
        estimatedCost,
        effectiveCost,
        cacheRatio: denom > 0 ? m.cacheRead / denom : 0,
      };
    })
    .sort((a, b) => b.total - a.total);

  return { days: safeDays, totals, dailySeries, bySource, byModel };
}

export function buildUsageCsv(analytics: UsageAnalyticsResult): string {
  const header = "source,model,input,output,cache_read,cache_write,total_tokens,messages,cost_usd";
  const escape = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = analytics.byModel.map((m) =>
    [
      escape(m.source),
      escape(m.model),
      m.input,
      m.output,
      m.cacheRead,
      m.cacheWrite,
      m.total,
      m.messages,
      m.effectiveCost !== null ? m.effectiveCost.toFixed(4) : "",
    ].join(",")
  );
  return [header, ...lines].join("\n");
}

export function buildUsageMarkdownSummary(
  quotas: QuotaOverviewSummary,
  analytics: UsageAnalyticsResult
): string {
  const lines: string[] = [
    `# Uso de IA (${analytics.days === 1 ? "Hoy" : `Últimos ${analytics.days} días`})`,
    "",
    "## Cuotas activas",
  ];
  const withQuota = quotas.services.filter((s) => s.highestPct !== null);
  if (withQuota.length === 0) {
    lines.push("- Sin cuotas de suscripción reportadas actualmente.");
  } else {
    for (const s of withQuota) {
      const parts: string[] = [];
      if (s.session !== null) parts.push(`5 h: ${Math.round(s.session * 100)}%`);
      if (s.weekly !== null) {
        const label = s.secondary && windowKindLabel(s.secondary.window_minutes) === "monthly" ? "Mensual" : "Semanal";
        parts.push(`${label}: ${Math.round(s.weekly * 100)}%`);
      }
      lines.push(`- **${s.name}**: ${parts.join(" · ")}`);
    }
  }
  lines.push(
    "",
    "## Consumo del periodo",
    `- Tokens totales (entrada + salida + caché escr.): ${compact(analytics.totals.total)}`,
    `- Entrada nueva: ${compact(analytics.totals.input)} · Salida: ${compact(analytics.totals.output)} · Caché leída: ${compact(analytics.totals.cacheRead)} (${Math.round(analytics.totals.cacheHitRatio * 100)}%)`,
    `- Mensajes / pasos: ${analytics.totals.messages.toLocaleString()}`,
    `- Coste estimado: ${analytics.totals.cost > 0 ? money(analytics.totals.cost) : "—"}`
  );
  if (analytics.byModel.length > 0) {
    lines.push("", "## Top modelos");
    for (const m of analytics.byModel.slice(0, 8)) {
      lines.push(
        `- ${sourceDisplayName(m.source)} · \`${m.model}\`: ${compact(m.total)} tokens${m.effectiveCost !== null ? ` (${money(m.effectiveCost)})` : ""}`
      );
    }
  }
  return lines.join("\n");
}
