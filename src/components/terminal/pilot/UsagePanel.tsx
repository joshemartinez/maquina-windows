import { useMemo, useState } from "react";
import { Coins, Wallet } from "lucide-react";
import { t } from "../../../lib/i18n";
import { compact, money } from "../../../lib/pricing";
import { budgetLevel, dayKey, groupSpend, spendOn, type Budget } from "../../../lib/agentPilot/usage";
import { useAgentPilotStore } from "../../../store/useAgentPilotStore";
import { useWorkspaceStore } from "../../../store/useWorkspaceStore";
import { useTerminalViewStore } from "../../../store/useTerminalViewStore";
import { layoutBounds } from "../../../lib/terminalLayout";
import "./pilot.css";

/** Tokens and cost of the terminal agents, today and over the last week, and each space's daily budget. */
export function UsagePanel() {
  const ledger = useAgentPilotStore((s) => s.ledger);
  const budgets = useAgentPilotStore((s) => s.budgets);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const stations = useTerminalViewStore((s) => s.stations);
  const [spaceId, setSpaceId] = useState(activeId);
  const today = dayKey(Date.now());
  const spend = spendOn(ledger, today, spaceId);
  const all = spendOn(ledger, today);
  const budget = budgets[spaceId];
  const { level, ratio } = budgetLevel(spend, budget);
  const todays = useMemo(() => ledger.filter((e) => dayKey(e.endedAt) === today && (!spaceId || e.workspaceId === spaceId)), [ledger, today, spaceId]);
  const byAgent = groupSpend(todays, (e) => e.agentName);
  const tabName = (paneId: string) => stations.find((s) => layoutBounds(s.layout).panes.some(({ pane }) => pane.node.id === paneId))?.name ?? t("Terminal cerrada");
  const byTab = groupSpend(todays, (e) => tabName(e.paneId)).slice(0, 8);
  const week = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const day = dayKey(Date.now() - (6 - i) * 86_400_000);
    return { day, ...spendOn(ledger, day, spaceId) };
  }), [ledger, spaceId]);
  const peak = Math.max(1, ...week.map((d) => d.tokens));

  return <div className="pilot">
    <div className="pilot-row">
      <span className="pilot-muted">{t("Espacio")}</span>
      <select className="pilot-select" value={spaceId} onChange={(e) => setSpaceId(e.target.value)} aria-label={t("Espacio")}>
        <option value="">{t("Todos los espacios")}</option>
        {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
      <span className="pilot-grow" style={{ flex: 1 }} />
      <span className="pilot-muted">{t("Leído de los registros de Claude Code y Codex. Otros agentes no dicen cuánto gastan.")}</span>
    </div>
    <div className="pilot-usage">
      <section className="pilot-box">
        <h4><Coins size={13} />{t("Hoy")}</h4>
        <div className="pilot-row" style={{ gap: 24 }}>
          <div className="pilot-stat"><strong>{compact(spend.tokens)}</strong><span>{t("tokens en {n} turnos", { n: spend.turns })}</span></div>
          <div className="pilot-stat"><strong>{spend.priced ? money(spend.cost) : "—"}</strong><span>{spend.priced ? t("precio de API equivalente") : t("sin precio conocido para estos modelos")}</span></div>
          {spaceId && <div className="pilot-stat"><strong>{compact(all.tokens)}</strong><span>{t("en todos los espacios")}</span></div>}
        </div>
        {(budget?.dailyUsd || budget?.dailyTokens) ? <>
          <div className={`pilot-bar is-${level}`} style={{ marginTop: 10 }}><i style={{ width: `${Math.min(100, Math.round(ratio * 100))}%` }} /></div>
          <p className="pilot-muted" style={{ marginTop: 4 }}>{t("{n} % del presupuesto de hoy", { n: Math.round(ratio * 100) })}</p>
        </> : null}
      </section>
      <section className="pilot-box">
        <h4>{t("Últimos 7 días")}</h4>
        <div className="pilot-days">{week.map((d) => <div key={d.day} title={`${d.day}: ${d.tokens.toLocaleString()} tokens${d.priced ? ` · ${money(d.cost)}` : ""}`}>
          <i style={{ height: `${Math.round((d.tokens / peak) * 100)}%` }} /><span>{d.day.slice(8)}</span>
        </div>)}</div>
      </section>
      {spaceId ? <BudgetEditor key={spaceId} workspaceId={spaceId} budget={budget} /> : <section className="pilot-box"><h4><Wallet size={13} />{t("Presupuesto diario")}</h4><p className="pilot-muted">{t("Elige un espacio para ponerle un presupuesto.")}</p></section>}
    </div>
    <div className="pilot-usage">
      <section className="pilot-box">
        <h4>{t("Por agente, hoy")}</h4>
        {byAgent.length ? <table className="pilot-table"><thead><tr><th>{t("Agente")}</th><th className="num">{t("Turnos")}</th><th className="num">{t("Tokens")}</th><th className="num">{t("Coste")}</th></tr></thead>
          <tbody>{byAgent.map((r) => <tr key={r.key}><td>{r.key}</td><td className="num">{r.turns}</td><td className="num">{compact(r.tokens)}</td><td className="num">{r.cost ? money(r.cost) : "—"}</td></tr>)}</tbody></table>
          : <p className="pilot-muted">{t("Todavía no hay turnos hoy.")}</p>}
      </section>
      <section className="pilot-box">
        <h4>{t("Por pestaña, hoy")}</h4>
        {byTab.length ? <table className="pilot-table"><thead><tr><th>{t("Pestaña")}</th><th className="num">{t("Turnos")}</th><th className="num">{t("Tokens")}</th><th className="num">{t("Coste")}</th></tr></thead>
          <tbody>{byTab.map((r) => <tr key={r.key}><td>{r.key}</td><td className="num">{r.turns}</td><td className="num">{compact(r.tokens)}</td><td className="num">{r.cost ? money(r.cost) : "—"}</td></tr>)}</tbody></table>
          : <p className="pilot-muted">{t("Todavía no hay turnos hoy.")}</p>}
      </section>
    </div>
  </div>;
}

function BudgetEditor({ workspaceId, budget }: { workspaceId: string; budget: Budget | undefined }) {
  const [usd, setUsd] = useState(budget?.dailyUsd ? String(budget.dailyUsd) : "");
  const [tokens, setTokens] = useState(budget?.dailyTokens ? String(budget.dailyTokens) : "");
  const [pause, setPause] = useState(budget?.pauseAutomation ?? true);
  const save = (patch: { usd?: string; tokens?: string; pause?: boolean }) => {
    const nextUsd = Number((patch.usd ?? usd).replace(",", ".")) || 0;
    const nextTokens = Math.round(Number((patch.tokens ?? tokens).replace(/[^\d]/g, "")) || 0);
    const nextPause = patch.pause ?? pause;
    useAgentPilotStore.getState().setBudget(workspaceId, nextUsd > 0 || nextTokens > 0 ? { dailyUsd: nextUsd || undefined, dailyTokens: nextTokens || undefined, pauseAutomation: nextPause } : null);
  };
  return <section className="pilot-box">
    <h4><Wallet size={13} />{t("Presupuesto diario de este espacio")}</h4>
    <div className="pilot-row">
      <label className="pilot-row" style={{ gap: 6 }}>$<input className="pilot-input" style={{ width: 80 }} inputMode="decimal" value={usd} placeholder="0" aria-label={t("Dólares al día")}
        onChange={(e) => setUsd(e.target.value)} onBlur={() => save({})} /></label>
      <span className="pilot-muted">{t("o")}</span>
      <label className="pilot-row" style={{ gap: 6 }}><input className="pilot-input" style={{ width: 110 }} inputMode="numeric" value={tokens} placeholder="0" aria-label={t("Tokens al día")}
        onChange={(e) => setTokens(e.target.value)} onBlur={() => save({})} />{t("tokens")}</label>
    </div>
    <label className="pilot-switch" style={{ marginTop: 6 }}>
      <input type="checkbox" checked={pause} onChange={(e) => { setPause(e.target.checked); save({ pause: e.target.checked }); }} />
      <span>{t("Al pasarse, dejar de enviar arreglos, revisiones y tareas en cola")}<small>{t("Avisa al 80 % y al 100 %. Vacío = sin límite.")}</small></span>
    </label>
  </section>;
}
