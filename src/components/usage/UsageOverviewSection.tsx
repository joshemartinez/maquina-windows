import React from "react";
import { AlertTriangle, ArrowRight, Coins, Flame, Gauge, Layers, Sparkles } from "lucide-react";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { QuotaRing } from "../bots/UsageRings";
import { DailyStackedChart, RankBar, SourceMark, formatDay } from "./UsageCharts";
import { Group, Block } from "../settings/settingsUi";
import { UsageWeeklyCard } from "./UsageWeeklyCard";
import { compact, money } from "../../lib/pricing";
import { t } from "../../lib/i18n";
import {
  formatDurationSpan,
  quotaTone,
  sourceColor,
  sourceDisplayName,
  windowKindLabel,
  type QuotaHealthStatus,
  type QuotaOverviewSummary,
  type UsageAnalyticsResult,
  type UsageSectionId,
} from "../../lib/usageAnalytics";
import type { OpenRouterQuota } from "../../lib/tauriBridge";
import type { UsageWidgetSource } from "../../lib/usageWidget";

interface Props {
  quotas: QuotaOverviewSummary;
  analytics: UsageAnalyticsResult;
  openrouterData: OpenRouterQuota | null;
  hasOpenRouterKey: boolean;
  focusSource: UsageWidgetSource | null;
  now: number;
  budgetAlerts: { workspaceName: string; level: "warn" | "over"; percent: number }[];
  onNavigate: (section: UsageSectionId, focusSource?: UsageWidgetSource | null) => void;
}

const STATUS_BADGE: Record<QuotaHealthStatus, { label: string; bg: string; color: string }> = {
  healthy: {
    label: "Disponible",
    bg: "color-mix(in srgb, var(--terminal-ansi-green, #22c55e) 14%, transparent)",
    color: "var(--terminal-ansi-green, #22c55e)",
  },
  moderate: {
    label: "Moderado",
    bg: "color-mix(in srgb, var(--terminal-ansi-yellow, orange) 16%, transparent)",
    color: "color-mix(in srgb, var(--terminal-ansi-yellow, orange) 78%, var(--destructive))",
  },
  high: {
    label: "Alto",
    bg: "color-mix(in srgb, var(--destructive) 16%, transparent)",
    color: "var(--destructive)",
  },
  exhausted: {
    label: "Agotado",
    bg: "color-mix(in srgb, var(--destructive) 22%, transparent)",
    color: "var(--destructive)",
  },
  none: {
    label: "Sin cuota",
    bg: "color-mix(in srgb, var(--foreground) 7%, transparent)",
    color: "var(--muted-foreground)",
  },
};

function shortReset(resetsAt: number | null, now: number): string {
  if (!resetsAt) return "";
  if (resetsAt <= now) return t("Renovada");
  return t("en {span}", { span: formatDurationSpan(resetsAt - now) });
}

function formatVolume(n: number, unit: "tokens" | "turns"): string {
  return unit === "turns" ? t(n === 1 ? "{n} turno" : "{n} turnos", { n }) : `${compact(n)} tok`;
}

export const UsageOverviewSection: React.FC<Props> = ({
  quotas,
  analytics,
  openrouterData,
  hasOpenRouterKey,
  focusSource,
  now,
  budgetAlerts,
  onNavigate,
}) => {
  const { totals, dailySeries, bySource, byModel } = analytics;
  const topSource = Math.max(1, ...bySource.map((s) => s.total));
  const topModel = Math.max(1, ...byModel.slice(0, 5).map((m) => m.total));

  const tightest = quotas.tightest;
  const hasAlert = (tightest && (tightest.highestPct ?? 0) > 75) || budgetAlerts.length > 0;

  return (
    <div className="space-y-6">
      <UsageWeeklyCard />

      {hasAlert && (
        <div
          className="settings-card rounded-xl px-4 py-3 flex items-start gap-3 border"
          style={{
            borderColor: "color-mix(in srgb, var(--destructive) 38%, var(--border))",
            background: "color-mix(in srgb, var(--destructive) 8%, var(--card))",
          }}
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--destructive)" }} />
          <div className="min-w-0 flex-1 space-y-1 text-xs">
            {tightest && (tightest.highestPct ?? 0) > 75 && (
              <p className="font-medium" style={{ color: "var(--foreground)" }}>
                {t("{name} está al {percent} % de su cuota", {
                  name: tightest.name,
                  percent: Math.round(tightest.highestPct ?? 0),
                })}
                {tightest.tightestResetsAt
                  ? ` · ${t("se restablece {when}", { when: shortReset(tightest.tightestResetsAt, now) })}`
                  : ""}
              </p>
            )}
            {budgetAlerts.map((b) => (
              <p key={b.workspaceName} style={{ color: "var(--muted-foreground)" }}>
                {b.level === "over"
                  ? t("Presupuesto diario superado en {name} ({percent} %).", { name: b.workspaceName, percent: b.percent })
                  : t("Presupuesto diario cerca del límite en {name} ({percent} %).", { name: b.workspaceName, percent: b.percent })}
              </p>
            ))}
          </div>
          <button
            type="button"
            onClick={() => onNavigate(tightest && (tightest.highestPct ?? 0) > 75 ? "quotas" : "budgets", tightest?.source ?? null)}
            className="btn-soft h-7 px-2.5 rounded-full text-[11px] font-medium shrink-0 cursor-pointer"
          >
            {t("Revisar")}
          </button>
        </div>
      )}

      {/* Executive KPI row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className="settings-card rounded-xl px-3.5 py-3 space-y-1">
          <div className="flex items-center justify-between text-[11px]" style={{ color: "var(--muted-foreground)" }}>
            <span>{t("Cuota más alta")}</span>
            <Gauge className="w-3.5 h-3.5 opacity-70" />
          </div>
          <p
            className="font-mono text-lg font-semibold tabular-nums"
            style={{ color: tightest?.highestPct != null ? quotaTone(tightest.highestPct) : "var(--foreground)" }}
          >
            {tightest?.highestPct != null ? `${Math.round(tightest.highestPct)} %` : "—"}
          </p>
          <p className="text-[11px] truncate" style={{ color: "var(--muted-foreground)" }}>
            {tightest
              ? `${tightest.name}${tightest.tightestResetsAt ? ` · ${shortReset(tightest.tightestResetsAt, now)}` : ""}`
              : t("Sin cuotas activas")}
          </p>
        </div>

        <div className="settings-card rounded-xl px-3.5 py-3 space-y-1">
          <div className="flex items-center justify-between text-[11px]" style={{ color: "var(--muted-foreground)" }}>
            <span>{t("Tokens del periodo")}</span>
            <Flame className="w-3.5 h-3.5 opacity-70" />
          </div>
          <p className="font-mono text-lg font-semibold tabular-nums">{compact(totals.total)}</p>
          <p className="text-[11px] truncate" style={{ color: "var(--muted-foreground)" }}>
            {totals.cacheRead > 0
              ? t("{out} salida · {pct} % caché", { out: compact(totals.output), pct: Math.round(totals.cacheHitRatio * 100) })
              : t("{in} entrada · {out} salida", { in: compact(totals.input), out: compact(totals.output) })}
          </p>
        </div>

        <div className="settings-card rounded-xl px-3.5 py-3 space-y-1">
          <div className="flex items-center justify-between text-[11px]" style={{ color: "var(--muted-foreground)" }}>
            <span>{t("Coste estimado")}</span>
            <Coins className="w-3.5 h-3.5 opacity-70" />
          </div>
          <p className="font-mono text-lg font-semibold tabular-nums">{totals.cost > 0 ? money(totals.cost) : "—"}</p>
          <p className="text-[11px] truncate" style={{ color: "var(--muted-foreground)" }}>
            {totals.unpricedModels.length > 0
              ? t("{n} modelo(s) sin precio", { n: totals.unpricedModels.length })
              : totals.avgDailyCost > 0
                ? t("{avg}/día de media", { avg: money(totals.avgDailyCost) })
                : t("según tus precios")}
          </p>
        </div>

        <div className="settings-card rounded-xl px-3.5 py-3 space-y-1">
          <div className="flex items-center justify-between text-[11px]" style={{ color: "var(--muted-foreground)" }}>
            <span>{t("Actividad")}</span>
            <Layers className="w-3.5 h-3.5 opacity-70" />
          </div>
          <p className="font-mono text-lg font-semibold tabular-nums">{totals.messages.toLocaleString()}</p>
          <p className="text-[11px] truncate" style={{ color: "var(--muted-foreground)" }}>
            {totals.activeDays > 0
              ? t("{n} días activos · {m} modelos", { n: totals.activeDays, m: byModel.length })
              : t("Sin actividad registrada")}
          </p>
        </div>
      </div>

      {/* Live Subscription Quotas Grid */}
      <Group
        title={t("Cuotas en tiempo real")}
        description={t("Pulsa cualquier servicio para abrir su desglose completo de ventanas y reinicios.")}
        actions={
          <button
            type="button"
            onClick={() => onNavigate("quotas", null)}
            className="btn-soft h-6 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
          >
            {t("Ver todas")}
            <ArrowRight className="w-3 h-3" />
          </button>
        }
      >
        <Block>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {quotas.services.map((svc) => {
              const agent = AGENTS.find((a) => a.id === svc.id);
              const badge = STATUS_BADGE[svc.status];
              const isHighlighted = focusSource === svc.source;
              const secondaryLabel =
                svc.secondary && windowKindLabel(svc.secondary.window_minutes) === "monthly" ? t("Mensual") : t("Semanal");

              return (
                <button
                  key={svc.source}
                  type="button"
                  onClick={() => onNavigate("quotas", svc.source)}
                  className="text-left rounded-xl border p-3 transition-colors hover:bg-[var(--secondary)]/60 cursor-pointer flex flex-col gap-2.5"
                  style={{
                    borderColor: isHighlighted ? "var(--tint)" : "var(--border)",
                    boxShadow: isHighlighted ? "0 0 0 2px var(--tint-soft)" : undefined,
                  }}
                >
                  <div className="flex items-center gap-2.5">
                    <QuotaRing session={svc.session} weekly={svc.weekly} size={40}>
                      {agent && <Logo agent={agent} className="h-4 w-4" mono />}
                    </QuotaRing>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12.5px] font-semibold truncate">{svc.name}</span>
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
                          style={{ background: badge.bg, color: badge.color }}
                        >
                          {t(badge.label)}
                        </span>
                      </div>
                      <p className="text-[11px] font-mono tabular-nums truncate mt-0.5" style={{ color: "var(--muted-foreground)" }}>
                        {svc.source === "mistral"
                          ? svc.secondary?.label ?? "Vibe Code"
                          : `${svc.source === "opencode" ? t("Hoy") : "5 h"}: ${formatVolume(svc.last5h, svc.unit)} · 7 d: ${formatVolume(svc.last7d, svc.unit)}`}
                      </p>
                    </div>
                  </div>

                  {svc.session !== null || svc.weekly !== null ? (
                    <div className="space-y-1.5">
                      {svc.session !== null && (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span style={{ color: "var(--muted-foreground)" }}>
                              {t("Cuota de 5 h")}
                              {svc.primary?.resets_at ? ` · ${shortReset(svc.primary.resets_at, now)}` : ""}
                            </span>
                            <span className="font-mono tabular-nums font-medium">{`${Math.round(svc.session * 100)} %`}</span>
                          </div>
                          <div className="h-1.5 w-full rounded-full overflow-hidden" style={{ background: "var(--secondary)" }}>
                            <div
                              className="h-full rounded-full transition-all duration-300"
                              style={{ width: `${Math.min(100, svc.session * 100)}%`, background: quotaTone(svc.session * 100) }}
                            />
                          </div>
                        </div>
                      )}
                      {svc.weekly !== null && (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span style={{ color: "var(--muted-foreground)" }}>
                              {secondaryLabel}
                              {svc.secondary?.resets_at ? ` · ${shortReset(svc.secondary.resets_at, now)}` : ""}
                            </span>
                            <span className="font-mono tabular-nums font-medium">{`${Math.round(svc.weekly * 100)} %`}</span>
                          </div>
                          <div className="h-1.5 w-full rounded-full overflow-hidden" style={{ background: "var(--secondary)" }}>
                            <div
                              className="h-full rounded-full transition-all duration-300"
                              style={{ width: `${Math.min(100, svc.weekly * 100)}%`, background: quotaTone(svc.weekly * 100) }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-[11px] leading-snug" style={{ color: "var(--muted-foreground)" }}>
                      {t("Sin ventana de suscripción activa en este momento.")}
                    </p>
                  )}
                </button>
              );
            })}

            {hasOpenRouterKey && (
              <button
                type="button"
                onClick={() => onNavigate("quotas", null)}
                className="text-left rounded-xl border p-3 transition-colors hover:bg-[var(--secondary)]/60 cursor-pointer flex flex-col justify-between gap-2.5"
                style={{ borderColor: "var(--border)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="h-8 w-8 rounded-full inline-flex items-center justify-center shrink-0"
                      style={{ background: "var(--tint-soft)", color: "var(--tint)" }}
                    >
                      <Sparkles className="w-4 h-4" />
                    </span>
                    <div>
                      <p className="text-[12.5px] font-semibold">OpenRouter</p>
                      <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                        {t("clave de API")}
                      </p>
                    </div>
                  </div>
                  <span className="font-mono text-xs tabular-nums font-medium">
                    {openrouterData ? money(openrouterData.usage_monthly) : "—"}
                  </span>
                </div>
                {openrouterData ? (
                  <div className="grid grid-cols-3 gap-1.5 text-center font-mono text-[11px] tabular-nums">
                    <div className="rounded-lg py-1" style={{ background: "var(--secondary)" }}>
                      <p className="font-medium">{money(openrouterData.usage_daily)}</p>
                      <p className="text-[10px] font-sans" style={{ color: "var(--muted-foreground)" }}>{t("Hoy")}</p>
                    </div>
                    <div className="rounded-lg py-1" style={{ background: "var(--secondary)" }}>
                      <p className="font-medium">{money(openrouterData.usage_weekly)}</p>
                      <p className="text-[10px] font-sans" style={{ color: "var(--muted-foreground)" }}>{t("Semana")}</p>
                    </div>
                    <div className="rounded-lg py-1" style={{ background: "var(--secondary)" }}>
                      <p className="font-medium">{money(openrouterData.usage_monthly)}</p>
                      <p className="text-[10px] font-sans" style={{ color: "var(--muted-foreground)" }}>{t("Mes")}</p>
                    </div>
                  </div>
                ) : (
                  <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                    {t("Consultando saldo de OpenRouter…")}
                  </p>
                )}
              </button>
            )}
          </div>
        </Block>
      </Group>

      {/* Daily Trend Chart */}
      <Group
        title={t("Tendencia diaria")}
        description={
          totals.peakDay
            ? t("Pico el {day} con {tokens} tokens · pasa el cursor por un día para ver el detalle", {
                day: formatDay(totals.peakDay.day),
                tokens: compact(totals.peakDay.total),
              })
            : t("Tokens por día y herramienta (entrada nueva, salida y caché escrita).")
        }
        actions={
          <button
            type="button"
            onClick={() => onNavigate("activity", null)}
            className="btn-soft h-6 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
          >
            {t("Explorar actividad")}
            <ArrowRight className="w-3 h-3" />
          </button>
        }
      >
        <Block>
          {totals.total === 0 ? (
            <p className="py-6 text-center text-[11.5px]" style={{ color: "var(--muted-foreground)" }}>
              {t("Sin consumo registrado en este periodo.")}
            </p>
          ) : (
            <DailyStackedChart series={dailySeries} metric="tokens" height={150} />
          )}
        </Block>
      </Group>

      {/* Distribution by Source & Top Models */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Group title={t("Por herramienta")}>
          <Block className="space-y-3">
            {bySource.length === 0 ? (
              <p className="py-3 text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                {t("Todavía no hay consumo registrado.")}
              </p>
            ) : (
              <>
                <div className="space-y-2.5">
                  {bySource.map((s) => (
                    <div key={s.source} className="space-y-1">
                      <div className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="flex items-center gap-2 min-w-0">
                          <SourceMark source={s.source} />
                          <span className="truncate font-medium">{sourceDisplayName(s.source)}</span>
                        </span>
                        <span className="shrink-0 font-mono tabular-nums text-[11px]">
                          {compact(s.total)}
                          <span style={{ color: "var(--muted-foreground)" }}>
                            {` · ${Math.round(s.share * 100)} %`}
                            {s.cost > 0 ? ` · ${money(s.cost)}` : ""}
                          </span>
                        </span>
                      </div>
                      <RankBar fraction={s.total / topSource} color={sourceColor(s.source)} />
                    </div>
                  ))}
                </div>
              </>
            )}
          </Block>
        </Group>

        <Group
          title={t("Modelos principales")}
          actions={
            <button
              type="button"
              onClick={() => onNavigate("models", null)}
              className="btn-soft h-6 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              {t("Tarifas")}
              <ArrowRight className="w-3 h-3" />
            </button>
          }
        >
          <Block className="space-y-2">
            {byModel.length === 0 ? (
              <p className="py-3 text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                {t("Sin modelos registrados en este periodo.")}
              </p>
            ) : (
              byModel.slice(0, 5).map((m) => (
                <div key={m.key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-mono text-[11.5px]">{m.model}</p>
                      <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
                        {sourceDisplayName(m.source)} · {m.messages.toLocaleString()} {t("mensajes")}
                      </p>
                    </div>
                    <div className="text-right shrink-0 font-mono tabular-nums">
                      <p className="text-[11.5px] font-medium">{compact(m.total)}</p>
                      <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
                        {m.effectiveCost !== null ? money(m.effectiveCost) : t("sin precio")}
                      </p>
                    </div>
                  </div>
                  <RankBar fraction={m.total / topModel} color={sourceColor(m.source)} height={4} />
                </div>
              ))
            )}
          </Block>
        </Group>
      </div>
    </div>
  );
};
