import React, { useMemo, useState } from "react";
import { Activity, Clock, Terminal, Wallet } from "lucide-react";
import { Group, Block, Toggle, inputClass, inputStyle } from "../settings/settingsUi";
import { compact, money } from "../../lib/pricing";
import { budgetLevel, dayKey, spendOn, type Budget } from "../../lib/agentPilot/usage";
import { useAgentPilotStore } from "../../store/useAgentPilotStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useTerminalViewStore } from "../../store/useTerminalViewStore";
import { useTerminalAgentStore } from "../../store/useTerminalAgentStore";
import { layoutBounds } from "../../lib/terminalLayout";
import { quotaTone } from "../../lib/usageAnalytics";
import { t } from "../../lib/i18n";

const WorkspaceBudgetRow: React.FC<{
  workspaceId: string;
  workspaceName: string;
  budget: Budget | undefined;
}> = ({ workspaceId, workspaceName, budget }) => {
  const ledger = useAgentPilotStore((s) => s.ledger);
  const today = dayKey(Date.now());
  const spend = useMemo(() => spendOn(ledger, today, workspaceId), [ledger, today, workspaceId]);
  const { level, ratio } = budgetLevel(spend, budget);

  const [usd, setUsd] = useState(budget?.dailyUsd ? String(budget.dailyUsd) : "");
  const [tokens, setTokens] = useState(budget?.dailyTokens ? String(budget.dailyTokens) : "");
  const [pause, setPause] = useState(budget?.pauseAutomation ?? true);
  const [expanded, setExpanded] = useState(false);

  const save = (patch: { usd?: string; tokens?: string; pause?: boolean }) => {
    const nextUsd = Number((patch.usd ?? usd).replace(",", ".")) || 0;
    const nextTokens = Math.round(Number((patch.tokens ?? tokens).replace(/[^\d]/g, "")) || 0);
    const nextPause = patch.pause ?? pause;
    useAgentPilotStore.getState().setBudget(
      workspaceId,
      nextUsd > 0 || nextTokens > 0
        ? { dailyUsd: nextUsd || undefined, dailyTokens: nextTokens || undefined, pauseAutomation: nextPause }
        : null
    );
  };

  const pct = Math.round(ratio * 100);
  const hasLimit = Boolean(budget?.dailyUsd || budget?.dailyTokens);

  return (
    <div className="px-4 py-3 space-y-2.5" style={{ borderColor: "var(--border)" }}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold truncate">{workspaceName}</span>
            {hasLimit && (
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-mono tabular-nums font-medium"
                style={{
                  background:
                    level === "over"
                      ? "color-mix(in srgb, var(--destructive) 18%, transparent)"
                      : level === "warn"
                        ? "color-mix(in srgb, var(--terminal-ansi-yellow, orange) 18%, transparent)"
                        : "var(--secondary)",
                  color:
                    level === "over"
                      ? "var(--destructive)"
                      : level === "warn"
                        ? "color-mix(in srgb, var(--terminal-ansi-yellow, orange) 78%, var(--destructive))"
                        : "var(--muted-foreground)",
                }}
              >
                {`${pct} %`}
              </span>
            )}
          </div>
          <p className="text-[11px] font-mono tabular-nums mt-0.5" style={{ color: "var(--muted-foreground)" }}>
            {t("Hoy")}: {compact(spend.tokens)} tokens · {spend.turns} {spend.turns === 1 ? t("turno") : t("turnos")}
            {spend.priced ? ` · ${money(spend.cost)}` : ""}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="btn-soft h-7 px-3 rounded-full text-[11px] font-medium shrink-0 cursor-pointer"
        >
          {expanded ? t("Listo") : hasLimit ? t("Editar límite") : t("Definir límite")}
        </button>
      </div>

      {hasLimit && (
        <div className="space-y-1">
          <div className="h-1.5 w-full rounded-full overflow-hidden" style={{ background: "var(--secondary)" }}>
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${Math.min(100, pct)}%`, background: quotaTone(pct) }}
            />
          </div>
          <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
            {[
              budget?.dailyUsd ? `${money(budget.dailyUsd)}/${t("día")}` : null,
              budget?.dailyTokens ? `${compact(budget.dailyTokens)} tokens/${t("día")}` : null,
              budget?.pauseAutomation ? t("pausa automatizaciones al 100 %") : t("solo avisa"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      )}

      {expanded && (
        <div
          className="rounded-xl border p-3 space-y-3"
          style={{ borderColor: "var(--border)", background: "color-mix(in srgb, var(--foreground) 3%, transparent)" }}
        >
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className="flex items-center gap-1.5">
              <span style={{ color: "var(--muted-foreground)" }}>$</span>
              <input
                style={inputStyle}
                className={`${inputClass} w-24 font-mono tabular-nums`}
                inputMode="decimal"
                value={usd}
                placeholder="0"
                aria-label={t("Dólares al día")}
                onChange={(e) => setUsd(e.target.value)}
                onBlur={() => save({})}
              />
              <span className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>/{t("día")}</span>
            </label>
            <span className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>{t("o")}</span>
            <label className="flex items-center gap-1.5">
              <input
                style={inputStyle}
                className={`${inputClass} w-28 font-mono tabular-nums`}
                inputMode="numeric"
                value={tokens}
                placeholder="0"
                aria-label={t("Tokens al día")}
                onChange={(e) => setTokens(e.target.value)}
                onBlur={() => save({})}
              />
              <span className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>tokens/{t("día")}</span>
            </label>
          </div>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs">{t("Al pasarse, dejar de enviar arreglos, revisiones y tareas en cola")}</p>
              <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
                {t("Avisa al 80 % y al 100 %. Vacío = sin límite.")}
              </p>
            </div>
            <Toggle
              checked={pause}
              label={t("Pausar automatizaciones")}
              onChange={(checked) => {
                setPause(checked);
                save({ pause: checked });
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
};

export const UsageBudgetsSection: React.FC = () => {
  const ledger = useAgentPilotStore((s) => s.ledger);
  const budgets = useAgentPilotStore((s) => s.budgets);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const stations = useTerminalViewStore((s) => s.stations);
  const sessions = useTerminalAgentStore((s) => s.sessions);
  const [spaceFilter, setSpaceFilter] = useState<string>("");

  const activeSessions = useMemo(() => Object.entries(sessions), [sessions]);
  const workspaceName = (id: string) => workspaces.find((w) => w.id === id)?.name ?? t("Espacio");
  const tabName = (paneId: string) =>
    stations.find((s) => layoutBounds(s.layout).panes.some(({ pane }) => pane.node.id === paneId))?.name ?? t("Terminal cerrada");

  const recentTurns = useMemo(
    () =>
      [...ledger]
        .filter((e) => !spaceFilter || e.workspaceId === spaceFilter)
        .sort((a, b) => b.endedAt - a.endedAt)
        .slice(0, 40),
    [ledger, spaceFilter]
  );

  const todayAll = useMemo(() => spendOn(ledger, dayKey(Date.now())), [ledger]);

  const statusLabel = (st: string) =>
    st === "working" ? t("Trabajando") : st === "blocked" ? t("Esperándote") : st === "done" ? t("Listo") : t("Inactivo");

  return (
    <div className="space-y-6">
      {/* Live active terminal agents */}
      {activeSessions.length > 0 && (
        <Group
          title={t("Agentes activos en terminales")}
          description={t("Sesiones de agentes detectadas ahora mismo.")}
        >
          <Block>
            <div className="flex flex-wrap gap-2">
              {activeSessions.map(([paneId, sess]) => (
                <div
                  key={paneId}
                  className="inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
                  style={{ borderColor: "var(--border)" }}
                >
                  <Activity
                    className="w-3.5 h-3.5 shrink-0"
                    style={{
                      color:
                        sess.status === "working"
                          ? "var(--tint)"
                          : sess.status === "blocked"
                            ? "var(--destructive)"
                            : "var(--terminal-ansi-green, #22c55e)",
                    }}
                  />
                  <span className="font-medium">{sess.name}</span>
                  <span className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                    · {tabName(paneId)} · {statusLabel(sess.status)}
                  </span>
                </div>
              ))}
            </div>
          </Block>
        </Group>
      )}

      {/* Daily budgets per workspace */}
      <Group
        title={t("Presupuestos diarios por espacio")}
        description={t("Total de hoy en todos los espacios: {tokens} tokens ({turns} turnos){cost}.", {
          tokens: compact(todayAll.tokens),
          turns: todayAll.turns,
          cost: todayAll.priced ? ` · ${money(todayAll.cost)}` : "",
        })}
      >
        {workspaces.length === 0 ? (
          <Block>
            <p className="py-4 text-center text-xs" style={{ color: "var(--muted-foreground)" }}>
              {t("No hay espacios configurados todavía.")}
            </p>
          </Block>
        ) : (
          workspaces.map((w) => (
            <WorkspaceBudgetRow
              key={w.id}
              workspaceId={w.id}
              workspaceName={w.name}
              budget={budgets[w.id]}
            />
          ))
        )}
      </Group>

      {/* Recent terminal turns ledger */}
      <Group
        title={t("Turnos recientes de agentes")}
        description={t("Leído de los registros de Claude Code y Codex. Otros agentes no dicen cuánto gastan.")}
        actions={
          workspaces.length > 1 ? (
            <select
              value={spaceFilter}
              onChange={(e) => setSpaceFilter(e.target.value)}
              aria-label={t("Espacio")}
              style={inputStyle}
              className={inputClass}
            >
              <option value="">{t("Todos los espacios")}</option>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>{w.name}</option>
              ))}
            </select>
          ) : null
        }
      >
        {recentTurns.length === 0 ? (
          <Block>
            <div className="py-6 text-center space-y-1.5">
              <Wallet className="w-5 h-5 mx-auto opacity-40" />
              <p className="text-xs" style={{ color: "var(--muted-foreground)" }}>
                {t("Todavía no hay turnos registrados en el historial.")}
              </p>
            </div>
          </Block>
        ) : (
          recentTurns.map((entry) => {
            const durSec = Math.max(1, Math.round((entry.endedAt - entry.startedAt) / 1000));
            const durLabel = durSec < 60 ? `${durSec}s` : `${Math.floor(durSec / 60)}m ${durSec % 60}s`;
            const timeLabel = new Date(entry.endedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            return (
              <div
                key={entry.id}
                className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
                style={{ borderColor: "var(--border)" }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <Terminal className="w-3.5 h-3.5 shrink-0 opacity-60" />
                    <span className="font-medium truncate">{entry.agentName}</span>
                    <span className="text-[11px] truncate" style={{ color: "var(--muted-foreground)" }}>
                      · {workspaceName(entry.workspaceId)} · {tabName(entry.paneId)}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[10.5px] font-mono truncate" style={{ color: "var(--muted-foreground)" }}>
                    {entry.models.length ? entry.models.join(", ") : "—"}
                  </p>
                </div>
                <div className="text-right shrink-0 font-mono tabular-nums">
                  <p className="text-xs font-medium">
                    {compact(entry.tokens)} tok{entry.cost !== null ? ` · ${money(entry.cost)}` : ""}
                  </p>
                  <p className="text-[10.5px] inline-flex items-center gap-1" style={{ color: "var(--muted-foreground)" }}>
                    <Clock className="w-2.5 h-2.5" />
                    {timeLabel} · {durLabel}
                  </p>
                </div>
              </div>
            );
          })
        )}
      </Group>
    </div>
  );
};
