import React, { useEffect, useState } from "react";
import { ExternalLink, RefreshCw, Sparkles } from "lucide-react";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { QuotaRing, resetText, windowLabel } from "../bots/UsageRings";
import { Group, Block, Row, smallButtonClass } from "../settings/settingsUi";
import { compact } from "../../lib/pricing";
import { quotaClaude, type OpenRouterQuota, type Quota } from "../../lib/tauriBridge";
import { useSettingsStore } from "../../store/useSettingsStore";
import { t } from "../../lib/i18n";
import {
  formatRelativeAge,
  quotaTone,
  type QuotaOverviewSummary,
  type QuotaServiceSummary,
  type UsageWindowLimit,
} from "../../lib/usageAnalytics";
import type { UsageWidgetSource } from "../../lib/usageWidget";
import { scrollBehavior } from "../../lib/instantMotion";

interface Props {
  quotas: QuotaOverviewSummary;
  loadingWindows: boolean;
  lastUpdatedAt: number | null;
  openrouter: {
    data: OpenRouterQuota | null;
    loading: boolean;
    error: string | null;
    at: number | null;
  };
  openrouterKey: string;
  focusSource: UsageWidgetSource | null;
  now: number;
  onRefreshAll: () => void;
  onRefreshOpenRouter: () => void;
  onClearFocus: () => void;
}

const fmtMoney = (n: number) => `$${n.toFixed(n < 10 ? 2 : 0)}`;

/** Share of the window already gone (0..1), or null when the reset time is unknown */
function windowElapsed(limit: UsageWindowLimit, now: number): number | null {
  if (!limit.resets_at || limit.window_minutes <= 0) return null;
  const span = limit.window_minutes * 60_000;
  const left = limit.resets_at - now;
  if (left <= 0) return null;
  return Math.min(1, Math.max(0, 1 - left / span));
}

const DetailedWindowBar: React.FC<{ label: string; limit: UsageWindowLimit; now: number }> = ({ label, limit, now }) => {
  const renewed = limit.resets_at != null && limit.resets_at <= now;
  const usedPct = renewed ? 0 : Math.min(100, Math.max(0, limit.used_percent));
  const leftPct = Math.max(0, 100 - usedPct);
  const isLong = limit.window_minutes >= 10_080;
  const elapsed = renewed ? null : windowElapsed(limit, now);

  // pace: at the rate used so far, does the quota run out before the window resets?
  let pace: string | null = null;
  let runsOut = false;
  if (elapsed !== null && elapsed > 0.03 && usedPct > 0 && usedPct < 100 && limit.resets_at) {
    const spentMs = elapsed * limit.window_minutes * 60_000;
    const msTo100 = ((100 - usedPct) / usedPct) * spentMs;
    const runsOutAt = now + msTo100;
    if (runsOutAt < limit.resets_at) {
      runsOut = true;
      const at = new Date(runsOutAt);
      const when = isLong
        ? at.toLocaleDateString([], { weekday: "long", hour: "2-digit", minute: "2-digit" })
        : at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      pace = t("a este ritmo se agota hacia {when}", { when });
    } else {
      pace = t("al ritmo actual terminarás en ~{n} %", { n: Math.round(usedPct / elapsed) });
    }
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="font-medium truncate">
          {label}
          {limit.label ? <span className="font-normal" style={{ color: "var(--muted-foreground)" }}>{` · ${limit.label}`}</span> : null}
        </span>
        <div className="flex items-baseline gap-2 shrink-0 font-mono tabular-nums">
          <span className="font-semibold">{`${Math.round(usedPct)} %`}</span>
          <span className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
            {t("{n} % libre", { n: Math.round(leftPct) })}
          </span>
        </div>
      </div>
      <div className="relative py-[3px]">
        <div className="h-2 w-full rounded-full overflow-hidden" style={{ background: "var(--secondary)" }}>
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{ width: `${usedPct}%`, background: quotaTone(usedPct) }}
          />
        </div>
        {elapsed !== null && (
          <span
            className="absolute top-0 bottom-0 w-[2px] rounded-full pointer-events-none"
            style={{
              left: `calc(${elapsed * 100}% - 1px)`,
              background: "var(--foreground)",
              opacity: 0.7,
              boxShadow: "0 0 0 2px var(--card)",
            }}
            title={t("Tiempo transcurrido de la ventana: {n} %", { n: Math.round(elapsed * 100) })}
          />
        )}
      </div>
      {(limit.resets_at || pace) && (
        <p className="text-[11px] flex flex-wrap gap-x-2" style={{ color: "var(--muted-foreground)" }}>
          {limit.resets_at ? <span>{resetText(limit.resets_at, isLong)}</span> : null}
          {pace ? <span style={runsOut ? { color: "var(--foreground)", fontWeight: 500 } : undefined}>{`· ${pace}`}</span> : null}
        </p>
      )}
    </div>
  );
};

function missingQuotaMessage(source: UsageWidgetSource): string {
  switch (source) {
    case "codex":
      return t("Codex no ha anotado su cuota en las últimas horas.");
    case "claude-code":
      return t("Claude Code no devolvió datos de cuota.");
    case "opencode":
      return t("Sin cuota que mostrar: las cuotas de 5 h y semanales son de OpenCode Go; con tu propia clave de API (Mistral, etc.) solo se registra el consumo.");
    case "mistral":
      return t("La cuota mensual de Vibe Code no llegó: ejecuta vibe --setup una vez con tu cuenta de Mistral.");
    case "antigravity":
      return t("Antigravity no devolvió datos de cuota.");
  }
}

function sourceSubtitle(source: UsageWidgetSource): string {
  switch (source) {
    case "claude-code":
      return t("Suscripción · logs ~/.claude + /usage");
    case "codex":
      return t("Suscripción ChatGPT · app-server y ~/.codex");
    case "opencode":
      return t("OpenCode Go / API · estadísticas locales");
    case "antigravity":
      return t("Suscripción · historial local de turnos y /usage");
    case "mistral":
      return t("Vibe Code · presupuesto mensual de facturación");
  }
}

export const UsageQuotasSection: React.FC<Props> = ({
  quotas,
  loadingWindows,
  lastUpdatedAt,
  openrouter,
  openrouterKey,
  focusSource,
  now,
  onRefreshAll,
  onRefreshOpenRouter,
  onClearFocus,
}) => {
  const openSettings = useSettingsStore((s) => s.openSettings);
  const [claudeProbe, setClaudeProbe] = useState<{ loading: boolean; data: Quota | null; error: string | null }>({
    loading: false,
    data: null,
    error: null,
  });

  useEffect(() => {
    if (!focusSource) return;
    const timer = window.setTimeout(() => {
      const el = document.getElementById(`usage-quota-${focusSource}`);
      if (el) {
        el.scrollIntoView({ block: "center", behavior: scrollBehavior() });
        el.classList.add("settings-row-flash");
        window.setTimeout(() => el.classList.remove("settings-row-flash"), 1400);
      }
      onClearFocus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [focusSource, onClearFocus]);

  const runClaudeProbe = () => {
    setClaudeProbe({ loading: true, data: null, error: null });
    void quotaClaude()
      .then((data) => setClaudeProbe({ loading: false, data, error: null }))
      .catch((err) => setClaudeProbe({ loading: false, data: null, error: String(err).replace(/^Error:\s*/, "") }));
  };

  const formatAmt = (svc: QuotaServiceSummary, val: number) =>
    svc.unit === "turns" ? t(val === 1 ? "{n} turno" : "{n} turnos", { n: val }) : `${compact(val)} tokens`;

  return (
    <div className="space-y-6">
      <Group
        title={t("Suscripciones y herramientas CLI")}
        description={
          lastUpdatedAt
            ? `${t("Consultadas en paralelo desde cada CLI · actualizado {age}", { age: formatRelativeAge(lastUpdatedAt, now) })} · ${t("La marca vertical es el tiempo que ya ha pasado de cada ventana.")}`
            : t("Consultadas en paralelo desde las herramientas instaladas.")
        }
        actions={
          <button type="button" onClick={onRefreshAll} disabled={loadingWindows} className={smallButtonClass}>
            <RefreshCw className={`w-3 h-3 ${loadingWindows ? "animate-spin" : ""}`} />
            {loadingWindows ? t("Consultando…") : t("Actualizar cuotas")}
          </button>
        }
      >
        {quotas.services.map((svc) => {
          const agent = AGENTS.find((a) => a.id === svc.id);
          const hasQuota = svc.session !== null || svc.weekly !== null;
          return (
            <div
              key={svc.source}
              id={`usage-quota-${svc.source}`}
              className="px-4 py-3.5 space-y-3"
              style={{ borderColor: "var(--border)" }}
            >
              <div className="flex items-center gap-3">
                <QuotaRing session={svc.session} weekly={svc.weekly} size={46}>
                  {agent && <Logo agent={agent} className="h-4 w-4" mono />}
                </QuotaRing>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-[13px] font-semibold truncate">{svc.name}</h4>
                    {svc.limitsAt && (
                      <span className="text-[10.5px] shrink-0" style={{ color: "var(--muted-foreground)" }}>
                        {t("Informe {age}", { age: formatRelativeAge(svc.limitsAt, now) })}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                    {sourceSubtitle(svc.source)}
                  </p>
                </div>
              </div>

              {hasQuota ? (
                <div className="space-y-3 pl-0 sm:pl-[58px]">
                  {svc.session !== null && svc.primary && (
                    <DetailedWindowBar label={t("Cuota de 5 h")} limit={svc.primary} now={now} />
                  )}
                  {svc.weekly !== null && svc.secondary && (
                    <DetailedWindowBar label={windowLabel(svc.secondary)} limit={svc.secondary} now={now} />
                  )}
                </div>
              ) : (
                <div className="pl-0 sm:pl-[58px] space-y-2">
                  <p className="text-[11.5px] leading-relaxed" style={{ color: "var(--muted-foreground)" }}>
                    {missingQuotaMessage(svc.source)}
                  </p>
                  {svc.source === "claude-code" && (
                    <div className="space-y-2">
                      <button
                        type="button"
                        onClick={runClaudeProbe}
                        disabled={claudeProbe.loading}
                        className={smallButtonClass}
                      >
                        <RefreshCw className={`w-3 h-3 ${claudeProbe.loading ? "animate-spin" : ""}`} />
                        {claudeProbe.loading ? t("Consultando…") : t("Consultar con mensaje mínimo")}
                      </button>
                      {claudeProbe.error && (
                        <p className="text-[11px]" style={{ color: "var(--destructive)" }}>
                          {claudeProbe.error}
                        </p>
                      )}
                      {claudeProbe.data && claudeProbe.data.windows.length > 0 && (
                        <div className="space-y-2 pt-1">
                          {claudeProbe.data.windows.map((w) => (
                            <DetailedWindowBar
                              key={w.name}
                              label={w.name}
                              limit={{
                                used_percent: w.used_percent,
                                window_minutes: w.name.includes("5") ? 300 : 10_080,
                                resets_at: w.resets_at ? (w.resets_at < 10_000_000_000 ? w.resets_at * 1000 : w.resets_at) : null,
                                label: w.status && w.status !== "allowed" ? w.status : null,
                              }}
                              now={now}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {svc.source !== "mistral" && (
                <div className="pl-0 sm:pl-[58px] grid grid-cols-2 gap-2">
                  <div className="rounded-lg border px-3 py-2" style={{ borderColor: "var(--border)" }}>
                    <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
                      {svc.source === "opencode" ? t("Consumo hoy") : t("Últimas 5 h")}
                    </p>
                    <p className="font-mono text-xs font-medium tabular-nums mt-0.5">{formatAmt(svc, svc.last5h)}</p>
                  </div>
                  <div className="rounded-lg border px-3 py-2" style={{ borderColor: "var(--border)" }}>
                    <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Últimos 7 días")}</p>
                    <p className="font-mono text-xs font-medium tabular-nums mt-0.5">{formatAmt(svc, svc.last7d)}</p>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </Group>

      {/* OpenRouter API Balance */}
      <Group
        title="OpenRouter"
        description={t("Saldo de cuenta y gasto en tiempo real mediante tu clave de API.")}
        actions={
          openrouterKey ? (
            <button type="button" onClick={onRefreshOpenRouter} disabled={openrouter.loading} className={smallButtonClass}>
              <RefreshCw className={`w-3 h-3 ${openrouter.loading ? "animate-spin" : ""}`} />
              {openrouter.loading ? t("Consultando…") : t("Actualizar")}
            </button>
          ) : null
        }
      >
        {!openrouterKey ? (
          <Row
            icon={<Sparkles className="w-3.5 h-3.5 opacity-70" />}
            label={t("Clave de OpenRouter no configurada")}
            hint={t("Añade tu clave en Ajustes → IA para ver el saldo y el gasto.")}
          >
            <button type="button" onClick={() => openSettings("agents")} className={smallButtonClass}>
              {t("Ir a Ajustes → IA")}
              <ExternalLink className="w-3 h-3" />
            </button>
          </Row>
        ) : openrouter.data ? (
          <Block className="space-y-3">
            {openrouter.data.limit !== null && openrouter.data.limit_remaining !== null && (
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="font-medium">{t("Límite de esta clave")}</span>
                  <span className="font-mono tabular-nums">
                    {`${fmtMoney(openrouter.data.limit_remaining)} libres de ${fmtMoney(openrouter.data.limit)}`}
                  </span>
                </div>
                <div className="h-2 w-full rounded-full overflow-hidden" style={{ background: "var(--secondary)" }}>
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.min(100, openrouter.data.limit > 0 ? (openrouter.data.usage / openrouter.data.limit) * 100 : 0)}%`,
                      background: quotaTone(openrouter.data.limit > 0 ? (openrouter.data.usage / openrouter.data.limit) * 100 : 0),
                    }}
                  />
                </div>
              </div>
            )}
            {openrouter.data.credits_total !== null && openrouter.data.credits_used !== null && (
              <div className="flex items-center justify-between text-xs">
                <span style={{ color: "var(--muted-foreground)" }}>{t("Saldo de la cuenta")}</span>
                <span className="font-mono tabular-nums font-medium">
                  {`${fmtMoney(openrouter.data.credits_total - openrouter.data.credits_used)} de ${fmtMoney(openrouter.data.credits_total)}`}
                </span>
              </div>
            )}
            <div className="grid grid-cols-3 gap-2 text-center">
              {(
                [
                  [t("Hoy"), openrouter.data.usage_daily],
                  [t("Semana"), openrouter.data.usage_weekly],
                  [t("Mes"), openrouter.data.usage_monthly],
                ] as const
              ).map(([name, v]) => (
                <div key={name} className="rounded-lg border px-2 py-2" style={{ borderColor: "var(--border)" }}>
                  <p className="font-mono text-sm font-semibold tabular-nums">{fmtMoney(v)}</p>
                  <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{name}</p>
                </div>
              ))}
            </div>
            {openrouter.at && (
              <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
                {t("Actualizado {age}", { age: formatRelativeAge(openrouter.at, now) })}
                {openrouter.data.label ? ` · ${openrouter.data.label}` : ""}
              </p>
            )}
          </Block>
        ) : openrouter.error ? (
          <Block>
            <p className="text-xs" style={{ color: "var(--destructive)" }}>{openrouter.error}</p>
          </Block>
        ) : (
          <Block>
            <p className="text-xs" style={{ color: "var(--muted-foreground)" }}>{t("Consultando…")}</p>
          </Block>
        )}
      </Group>

      <p className="text-[11px] leading-relaxed px-1" style={{ color: "var(--muted-foreground)" }}>
        {t("OpenAI, Anthropic y OpenCode no publican la cuota con una clave normal (solo con claves de administrador), así que de ellos solo se ve lo que gastas desde Maquina.")}
      </p>
    </div>
  );
};
