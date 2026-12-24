import { useState } from "react";
import { CheckCircle2, CircleDashed, Coins, Loader2, MessageSquareWarning, RefreshCw, ScanEye, Send, XCircle } from "lucide-react";
import { t } from "../../../lib/i18n";
import { compact, money } from "../../../lib/pricing";
import { recheckTurn, reviewTurn, sendCheckToAgent, sendReviewToAgent } from "../../../lib/agentPilot/engine";
import { useAgentPilotStore, type CheckResult, type ReviewResult } from "../../../store/useAgentPilotStore";
import type { AgentTurn } from "../../../store/useTerminalTurnStore";
import type { LedgerEntry } from "../../../lib/agentPilot/usage";
import "./pilot.css";

const seconds = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`);

/** The ledger entry of a turn: same terminal, a stretch of work that overlaps the turn. */
function useTurnUsage(turn: AgentTurn): LedgerEntry | undefined {
  return useAgentPilotStore((s) => {
    for (let i = s.ledger.length - 1; i >= 0; i--) {
      const e = s.ledger[i];
      if (e.paneId === turn.paneId && e.startedAt <= turn.endedAt + 5_000 && e.endedAt >= turn.startedAt - 5_000) return e;
    }
    return undefined;
  });
}

/** Tiny marks next to a turn's title: check passed/failed, review comments, cost. */
export function TurnPilotBadge({ turn }: { turn: AgentTurn }) {
  const result = useAgentPilotStore((s) => s.results[turn.id]);
  const usage = useTurnUsage(turn);
  const check = result?.check;
  const review = result?.review;
  if (!check && !review && !usage) return null;
  return <span className="pilot-cost" style={{ gap: 6 }}>
    {check?.status === "passed" && <CheckCircle2 size={12} className="is-ok-icon" style={{ color: "var(--terminal-ansi-green, #2f9e5f)" }} aria-label={t("Comprobación superada")} />}
    {check?.status === "failed" && <XCircle size={12} style={{ color: "var(--terminal-ansi-red, #d04a3a)" }} aria-label={t("Comprobación fallida")} />}
    {(check?.status === "running" || review?.status === "running") && <Loader2 size={12} className="pilot-spin" aria-label={t("En marcha")} />}
    {review?.status === "done" && review.verdict === "cambios" && <span title={t("Comentarios de la revisión")} style={{ display: "inline-flex", alignItems: "center", gap: 2 }}><MessageSquareWarning size={12} />{review.comments?.length ?? 0}</span>}
    {usage && <span title={t("{tokens} tokens en este turno", { tokens: usage.tokens.toLocaleString() })}>{usage.cost !== null ? money(usage.cost) : compact(usage.tokens)}</span>}
  </span>;
}

function CheckBox({ turn, check }: { turn: AgentTurn; check: CheckResult }) {
  const [open, setOpen] = useState(check.status === "failed" && !check.sentFix);
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<void>) => { setBusy(true); void fn().finally(() => setBusy(false)); };
  const icon = check.status === "running" ? <Loader2 size={13} className="pilot-spin" />
    : check.status === "passed" ? <CheckCircle2 size={13} className="is-ok-icon" />
    : check.status === "failed" || check.status === "error" ? <XCircle size={13} className="is-bad-icon" />
    : <CircleDashed size={13} className="is-warn-icon" />;
  const label = check.status === "running" ? t("Comprobando…")
    : check.status === "passed" ? t("Comprobación superada")
    : check.status === "failed" ? (check.timedOut ? t("No terminó a tiempo") : t("Falló con el código {code}", { code: check.code ?? "?" }))
    : check.status === "error" ? t("No se pudo comprobar")
    : t("Sin comprobar");
  return <div className={`pilot-result is-${check.status}`}>
    <div className="pilot-result-head">
      {icon}<b>{label}</b>{check.command && <code title={check.command}>{check.command}</code>}
      <span className="pilot-grow" />
      {check.durationMs > 0 && <span className="pilot-muted">{seconds(check.durationMs)}</span>}
    </div>
    {check.note && <p className="pilot-muted">{check.note}</p>}
    {check.sentFix && <p className="pilot-muted">{check.attempt ? t("Se le devolvió el error al agente (intento {n}).", { n: check.attempt }) : t("Se le devolvió el error al agente.")}</p>}
    {check.gaveUp && <p className="pilot-error">{t("El agente no consiguió arreglarlo: Maquina dejó de insistir.")}</p>}
    {open && check.excerpt && <pre className="pilot-output">{check.excerpt}</pre>}
    <div className="pilot-actions">
      {check.excerpt && check.status !== "running" && <button type="button" onClick={() => setOpen(!open)}>{open ? t("Ocultar salida") : t("Ver salida")}</button>}
      {check.status === "failed" && !check.sentFix && <button type="button" className="is-primary" disabled={busy} onClick={() => run(() => sendCheckToAgent(turn))}><Send size={11} />{t("Enviar al agente")}</button>}
      {check.status !== "running" && check.command && <button type="button" disabled={busy} onClick={() => run(() => recheckTurn(turn))}><RefreshCw size={11} />{t("Volver a comprobar")}</button>}
    </div>
  </div>;
}

function ReviewBox({ turn, review }: { turn: AgentTurn; review: ReviewResult }) {
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<void>) => { setBusy(true); void fn().finally(() => setBusy(false)); };
  const comments = review.comments ?? [];
  const state = review.status === "done" ? review.verdict ?? "ok" : review.status;
  return <div className={`pilot-result is-${state}`}>
    <div className="pilot-result-head">
      {review.status === "running" ? <Loader2 size={13} className="pilot-spin" /> : review.status === "done" && review.verdict === "ok" ? <CheckCircle2 size={13} className="is-ok-icon" /> : review.status === "done" ? <MessageSquareWarning size={13} className="is-warn-icon" /> : <XCircle size={13} className="is-bad-icon" />}
      <b>{review.status === "running" ? t("{reviewer} está revisando…", { reviewer: review.reviewer })
        : review.status === "done" ? (review.verdict === "ok" ? t("Revisión de {reviewer}: sin problemas", { reviewer: review.reviewer }) : t(comments.length === 1 ? "Revisión de {reviewer}: 1 comentario" : "Revisión de {reviewer}: {n} comentarios", { reviewer: review.reviewer, n: comments.length }))
        : review.status === "skipped" ? t("Sin revisar") : t("La revisión falló")}</b>
      <span className="pilot-grow" />
      {review.source && <span className="pilot-muted">{review.source}</span>}
    </div>
    {review.summary && <p className="pilot-muted">{review.summary}</p>}
    {review.error && <p className={review.status === "error" ? "pilot-error" : "pilot-muted"}>{review.error}</p>}
    {comments.length > 0 && <ul className="pilot-comments">{comments.map((c, i) => <li key={i}>
      <span className={`pilot-sev is-${c.severity}`}>{t(c.severity)}</span>
      <span>{c.file && <code>{c.file}{c.line ? `:${c.line}` : ""}</code>} {c.text}</span>
    </li>)}</ul>}
    {review.sent && <p className="pilot-muted">{t("Los comentarios ya se le enviaron al agente.")}</p>}
    <div className="pilot-actions">
      {review.status === "done" && comments.length > 0 && !review.sent && <button type="button" className="is-primary" disabled={busy} onClick={() => run(() => sendReviewToAgent(turn, true))}><Send size={11} />{t("Enviar comentarios al agente")}</button>}
      {review.status !== "running" && <button type="button" disabled={busy} onClick={() => run(() => reviewTurn(turn, { manual: true }))}><RefreshCw size={11} />{t("Revisar otra vez")}</button>}
    </div>
  </div>;
}

/** What happened after a turn: the check, the review and what it cost, with buttons to act on them. */
export function TurnPilotResults({ turn }: { turn: AgentTurn }) {
  const result = useAgentPilotStore((s) => s.results[turn.id]);
  const usage = useTurnUsage(turn);
  const [asking, setAsking] = useState(false);
  return <div className="pilot pilot-results">
    {result?.check && <CheckBox turn={turn} check={result.check} />}
    {result?.review && <ReviewBox turn={turn} review={result.review} />}
    <div className="pilot-actions">
      {!result?.review && !turn.undoneAt && <button type="button" disabled={asking} onClick={() => { setAsking(true); void reviewTurn(turn, { manual: true }).finally(() => setAsking(false)); }}><ScanEye size={11} />{t("Pedir una revisión")}</button>}
      {usage && <span className="pilot-cost"><Coins size={11} />{t("{tokens} tokens", { tokens: compact(usage.tokens) })}{usage.cost !== null && ` · ${money(usage.cost)}`}{usage.models.length > 0 && ` · ${usage.models.join(", ")}`}</span>}
    </div>
  </div>;
}
