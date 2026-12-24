import { aiCliAgents, gitSnapshotFileDiff } from "../tauriBridge";
import { askTerminalAi } from "../workbench/aiText";
import { pushAppToast } from "../toast";
import { t, useLanguage } from "../i18n";
import { priceFor } from "../pricing";
import { terminalPaneCwd } from "../useTerminalTurnTracker";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useTerminalAgentStore, type TerminalAgentSession } from "../../store/useTerminalAgentStore";
import { useTerminalTurnStore, type AgentTurn } from "../../store/useTerminalTurnStore";
import { useAgentPilotStore } from "../../store/useAgentPilotStore";
import { checkFixMessage, checkPassed, decideLoop, failureExcerpt, type CheckOutcome } from "./checks";
import { clipDiffs, parseReview, pickReviewer, reviewMessage, reviewPrompts, REVIEWER_LABEL } from "./review";
import { looksOutOfQuota } from "./handoff";
import { budgetLevel, dayKey, spendOn, totalTokens, turnCost, type LedgerEntry } from "./usage";
import { runCheck, usageBetween } from "./api";
import { automationPaused, notifyOs, paneScreen, sendToAgentPane, workspaceOfPane } from "./runtime";

/**
 * What happens by itself when an agent in a terminal finishes a turn:
 * 1. the project's check runs; a failure goes back to the agent (a few times in a row at most);
 * 2. another agent reviews what changed, and its comments can go back too;
 * 3. the turn's tokens and cost go to the ledger, and the space's daily budget is watched;
 * 4. an agent that ran out of quota is noticed, with an offer to pass its task to another agent.
 * Started once by the app (`useAgentPilot`).
 */

// Notices carry a dedupeKey, not the paneId: notices of the pane being looked at are dismissed at once, and these must
// stay visible (a failed check, a review, an agent out of quota) even when the user watches that agent.

/** Opens the hand-over dialog for a pane (TerminalPilotLayer listens). */
export function requestHandoff(paneId: string): void {
  window.dispatchEvent(new CustomEvent("maquina-agent-handoff", { detail: { paneId } }));
}

/** Opens the Changes panel on a turn (same event the turn chips use). */
const openTurn = (paneId: string, turnId: string) =>
  window.dispatchEvent(new CustomEvent("maquina-terminal-review", { detail: { paneId, turnId } }));

const statusOf = (paneId: string) => useTerminalAgentStore.getState().sessions[paneId]?.status;

// ---------- 1. check ----------

async function verifyTurn(turn: AgentTurn): Promise<"passed" | "failed" | "skipped"> {
  const store = useAgentPilotStore.getState();
  const cwd = terminalPaneCwd(turn.paneId) || turn.repo;
  const settings = store.check(cwd);
  const base = { command: settings.command, code: null, timedOut: false, durationMs: 0, excerpt: "", at: Date.now() };
  if (!settings.command.trim()) {
    store.setResult(turn.id, { check: { ...base, status: "skipped", note: t("Elige el comando de comprobación de este proyecto") } });
    return "skipped";
  }
  store.setResult(turn.id, { check: { ...base, status: "running" } });
  let outcome: CheckOutcome;
  try {
    const run = await runCheck(cwd, settings.command, settings.timeoutSecs);
    outcome = { code: run.code, timedOut: run.timed_out, output: run.output, durationMs: run.duration_ms };
  } catch (error) {
    store.patchCheck(turn.id, { status: "error", note: String(error).replace(/^Error:\s*/, ""), at: Date.now() });
    return "skipped";
  }
  const passed = checkPassed(outcome);
  const before = useAgentPilotStore.getState().loop[turn.paneId] ?? { attempts: 0, pendingAuto: false };
  const { decision, next } = decideLoop(before, passed, settings.maxAttempts);
  const excerpt = failureExcerpt(outcome.output, 60, 4000);
  const result = { code: outcome.code, timedOut: outcome.timedOut, durationMs: outcome.durationMs, excerpt, at: Date.now() };

  if (decision.action === "passed") {
    useAgentPilotStore.getState().setLoop(turn.paneId, next);
    useAgentPilotStore.getState().patchCheck(turn.id, { ...result, status: "passed" });
    if (decision.fixedAfter > 0) {
      pushAppToast({ title: t("{agent} arregló la comprobación", { agent: turn.agentName }), body: t("«{command}» vuelve a pasar tras {n} intentos.", { command: settings.command, n: decision.fixedAfter }), tone: "done", dedupeKey: `pilot:${turn.id}`, onClick: () => openTurn(turn.paneId, turn.id) });
    }
    return "passed";
  }

  if (decision.action === "giveup") {
    useAgentPilotStore.getState().setLoop(turn.paneId, next);
    useAgentPilotStore.getState().patchCheck(turn.id, { ...result, status: "failed", gaveUp: true });
    const title = t("La comprobación sigue fallando");
    const body = t("{agent} lo intentó {n} veces y «{command}» no pasa. Míralo tú.", { agent: turn.agentName, n: decision.attempts, command: settings.command });
    pushAppToast({ title, body, tone: "error", dedupeKey: `pilot:${turn.id}`, onClick: () => openTurn(turn.paneId, turn.id) });
    void notifyOs(title, body);
    return "failed";
  }

  // a fix is due: only when the agent is free to read it (a busy agent's next turn gets checked anyway)
  const status = statusOf(turn.paneId);
  if (!status || status === "working") {
    useAgentPilotStore.getState().patchCheck(turn.id, { ...result, status: "failed", note: t(status ? "El agente siguió trabajando: se comprobará su próximo turno" : "El agente ya no está en la terminal") });
    return "failed";
  }
  if (automationPaused(workspaceOfPane(turn.paneId))) {
    useAgentPilotStore.getState().patchCheck(turn.id, { ...result, status: "failed", note: t("Presupuesto del día agotado: no se envió el arreglo") });
    return "failed";
  }
  useAgentPilotStore.getState().setLoop(turn.paneId, next);
  useAgentPilotStore.getState().patchCheck(turn.id, { ...result, status: "failed", attempt: decision.attempt, sentFix: true });
  await sendToAgentPane(turn.paneId, checkFixMessage(settings.command, outcome, decision.attempt, settings.maxAttempts));
  pushAppToast({ title: t("La comprobación falló"), body: t("Le devolví el error a {agent} (intento {n} de {max}).", { agent: turn.agentName, n: decision.attempt, max: settings.maxAttempts }), tone: "info", dedupeKey: `pilot:${turn.id}`, onClick: () => openTurn(turn.paneId, turn.id) });
  return "failed";
}

// ---------- 2. review ----------

let installedCache: { at: number; ids: string[] } | null = null;
async function installedReviewers(): Promise<string[]> {
  if (installedCache && Date.now() - installedCache.at < 5 * 60_000) return installedCache.ids;
  const ids = (await aiCliAgents().catch(() => [])).filter((a) => a.installed).map((a) => a.id);
  installedCache = { at: Date.now(), ids };
  return ids;
}

/** Asks another agent to review a turn. Exported for the «Revisar ahora» button. */
export async function reviewTurn(turn: AgentTurn, opts: { manual?: boolean } = {}): Promise<void> {
  const store = useAgentPilotStore.getState();
  const pilot = store.pane(turn.paneId);
  const at = Date.now();
  const reviewer = pickReviewer(turn.agentId, await installedReviewers(), pilot.reviewer);
  if (!reviewer) {
    store.setResult(turn.id, { review: { status: "error", reviewer: "", error: t("No hay ningún agente instalado que pueda revisar"), at } });
    return;
  }
  const label = REVIEWER_LABEL[reviewer] ?? reviewer;
  store.setResult(turn.id, { review: { status: "running", reviewer: label, at } });
  try {
    const files = turn.files.filter((f) => f.added !== null).slice(0, 25);
    const diffs = await Promise.all(files.map((f) => gitSnapshotFileDiff(turn.repo, turn.from, turn.to, f.path).then((text) => ({ path: f.path, text })).catch(() => ({ path: f.path, text: "" }))));
    const { text, cut } = clipDiffs(diffs);
    if (!text.trim()) {
      useAgentPilotStore.getState().patchReview(turn.id, { status: "skipped", error: t("El turno no cambió texto que revisar"), at: Date.now() });
      return;
    }
    const lang = useLanguage.getState().lang;
    const { system, prompt } = reviewPrompts({ author: turn.agentName, diff: text, files: turn.files.map((f) => f.path), cut, language: lang });
    const base = useSettingsStore.getState().terminalAi;
    const policy = reviewer === "terminal" ? base : { ...base, mode: "cli" as const, cliAgent: reviewer as typeof base.cliAgent, cliModel: "default", cliEffort: "medium" };
    const answer = await askTerminalAi(system, prompt, policy);
    const review = parseReview(answer.text);
    useAgentPilotStore.getState().patchReview(turn.id, { status: "done", verdict: review.verdict, summary: review.summary, comments: review.comments, source: answer.source, at: Date.now() });
    const serious = review.comments.filter((c) => c.severity !== "baja").length;
    const rounds = useAgentPilotStore.getState().reviewRounds[turn.paneId] ?? 0;
    if (review.verdict === "ok") {
      useAgentPilotStore.getState().setReviewRounds(turn.paneId, 0);
      if (opts.manual) pushAppToast({ title: t("Revisión de {reviewer}: sin problemas", { reviewer: label }), body: review.summary, tone: "done", dedupeKey: `pilot:${turn.id}` });
      return;
    }
    const status = statusOf(turn.paneId);
    const canSend = pilot.autoSendReview && !opts.manual && rounds < 2 && !!status && status !== "working" && !automationPaused(workspaceOfPane(turn.paneId));
    if (canSend) {
      useAgentPilotStore.getState().setReviewRounds(turn.paneId, rounds + 1);
      await sendToAgentPane(turn.paneId, reviewMessage(label, review));
      useAgentPilotStore.getState().patchReview(turn.id, { sent: true });
    }
    pushAppToast({
      title: t(serious === 1 ? "Revisión de {reviewer}: 1 comentario" : "Revisión de {reviewer}: {n} comentarios", { reviewer: label, n: serious }),
      body: canSend ? t("Se los pasé a {agent}.", { agent: turn.agentName }) : review.summary || t("Ábrelos en «Agentes» para enviárselos al agente."),
      tone: "info", dedupeKey: `pilot:${turn.id}`, onClick: () => openTurn(turn.paneId, turn.id),
    });
  } catch (error) {
    useAgentPilotStore.getState().patchReview(turn.id, { status: "error", error: String(error).replace(/^Error:\s*/, ""), at: Date.now() });
  }
}

/** Sends a finished review's comments to the turn's agent (the button in the turn card). */
export async function sendReviewToAgent(turn: AgentTurn, includeMinor = false): Promise<void> {
  const result = useAgentPilotStore.getState().results[turn.id]?.review;
  if (!result?.comments) return;
  await sendToAgentPane(turn.paneId, reviewMessage(result.reviewer, { verdict: result.verdict ?? "cambios", summary: result.summary ?? "", comments: result.comments }, includeMinor));
  useAgentPilotStore.getState().patchReview(turn.id, { sent: true });
}

/** Runs the check again for a turn by hand (the button in the turn card); a failure is not sent by itself. */
export async function recheckTurn(turn: AgentTurn): Promise<void> {
  const store = useAgentPilotStore.getState();
  const cwd = terminalPaneCwd(turn.paneId) || turn.repo;
  const settings = store.check(cwd);
  if (!settings.command.trim()) return;
  store.setResult(turn.id, { check: { status: "running", command: settings.command, code: null, timedOut: false, durationMs: 0, excerpt: "", at: Date.now() } });
  try {
    const run = await runCheck(cwd, settings.command, settings.timeoutSecs);
    const passed = checkPassed({ code: run.code, timedOut: run.timed_out });
    useAgentPilotStore.getState().patchCheck(turn.id, { status: passed ? "passed" : "failed", code: run.code, timedOut: run.timed_out, durationMs: run.duration_ms, excerpt: failureExcerpt(run.output, 60, 4000), at: Date.now() });
  } catch (error) {
    useAgentPilotStore.getState().patchCheck(turn.id, { status: "error", note: String(error).replace(/^Error:\s*/, ""), at: Date.now() });
  }
}

/** Sends a failed check's output to the agent by hand. */
export async function sendCheckToAgent(turn: AgentTurn): Promise<void> {
  const check = useAgentPilotStore.getState().results[turn.id]?.check;
  if (!check || check.status !== "failed") return;
  await sendToAgentPane(turn.paneId, checkFixMessage(check.command, { code: check.code, timedOut: check.timedOut, output: check.excerpt, durationMs: check.durationMs }, 1, 1));
  useAgentPilotStore.getState().patchCheck(turn.id, { sentFix: true });
}

async function afterTurn(turn: AgentTurn): Promise<void> {
  const pilot = useAgentPilotStore.getState().pane(turn.paneId);
  if (!pilot.verify && !pilot.review) return;
  if (automationPaused(workspaceOfPane(turn.paneId))) {
    const note = t("Presupuesto del día agotado");
    if (pilot.verify) useAgentPilotStore.getState().setResult(turn.id, { check: { status: "skipped", command: "", code: null, timedOut: false, durationMs: 0, excerpt: "", note, at: Date.now() } });
    if (pilot.review) useAgentPilotStore.getState().setResult(turn.id, { review: { status: "skipped", reviewer: "", error: note, at: Date.now() } });
    return;
  }
  const checked = pilot.verify ? await verifyTurn(turn) : "skipped";
  // a failed check means the code is about to change again: review the fixed version instead
  if (pilot.review && checked !== "failed") await reviewTurn(turn);
}

// ---------- 3. usage and budget ----------

const USAGE_AGENTS = new Set(["claude", "codex"]);

async function recordUsage(paneId: string, session: Pick<TerminalAgentSession, "id" | "name">, startedAt: number, endedAt: number): Promise<void> {
  if (!USAGE_AGENTS.has(session.id)) return;
  const cwd = terminalPaneCwd(paneId);
  if (!cwd) return;
  const rows = await usageBetween(session.id, cwd, startedAt, endedAt).catch(() => []);
  const tokens = totalTokens(rows);
  if (!tokens) return;
  const workspaceId = workspaceOfPane(paneId);
  const entry: LedgerEntry = {
    id: `${paneId}-${startedAt}`,
    paneId, workspaceId, agentId: session.id, agentName: session.name, startedAt, endedAt, tokens,
    cost: turnCost(rows, priceFor),
    models: rows.map((r) => r.model),
  };
  useAgentPilotStore.getState().addLedger(entry);
  if (workspaceId) watchBudget(workspaceId);
}

function watchBudget(workspaceId: string): void {
  const state = useAgentPilotStore.getState();
  const budget = state.budgets[workspaceId];
  if (!budget) return;
  const day = dayKey(Date.now());
  const { level, ratio } = budgetLevel(spendOn(state.ledger, day, workspaceId), budget);
  if (level !== "warn" && level !== "over") return;
  const key = `${workspaceId}:${day}:${level}`;
  if (state.budgetNoticed[key]) return;
  state.markBudgetNoticed(key);
  const title = level === "over" ? t("Presupuesto del día agotado") : t("Llevas el {n} % del presupuesto de hoy", { n: Math.round(ratio * 100) });
  const body = level === "over" && budget.pauseAutomation
    ? t("Maquina deja de enviar arreglos, revisiones y tareas en cola por su cuenta hasta mañana.")
    : t("Mira el consumo en el Centro de agentes.");
  pushAppToast({ title, body, tone: level === "over" ? "error" : "info" });
  void notifyOs(title, body);
}

// ---------- 4. out of quota ----------

const quotaNoticed = new Map<string, number>();
function watchQuota(paneId: string, session: Pick<TerminalAgentSession, "name">): void {
  if (!looksOutOfQuota(paneScreen(paneId, 14))) return;
  const last = quotaNoticed.get(paneId) ?? 0;
  if (Date.now() - last < 20 * 60_000) return;
  quotaNoticed.set(paneId, Date.now());
  const title = t("{agent} se quedó sin cuota", { agent: session.name });
  const body = t("Pulsa para pasar la tarea a otro agente con todo el contexto.");
  pushAppToast({ title, body, tone: "blocked", dedupeKey: `quota:${paneId}`, onClick: () => requestHandoff(paneId) });
  void notifyOs(title, body);
}

// ---------- wiring ----------

export function startAgentPilot(): () => void {
  const seenTurns = new Set(useTerminalTurnStore.getState().turns.map((turn) => turn.id));
  const chains = new Map<string, Promise<void>>();
  const unTurns = useTerminalTurnStore.subscribe((state, prev) => {
    if (state.turns === prev.turns) return;
    for (const turn of state.turns) {
      if (seenTurns.has(turn.id)) continue;
      seenTurns.add(turn.id);
      // one pane's turns are handled in order; different panes run side by side
      const before = chains.get(turn.paneId) ?? Promise.resolve();
      const next = before.then(() => afterTurn(turn)).catch(() => {});
      chains.set(turn.paneId, next);
    }
  });

  const working = new Map<string, { at: number; id: string; name: string }>();
  const lastStatus = new Map<string, string>();
  const onSessions = (sessions: Record<string, TerminalAgentSession>) => {
    for (const [paneId, session] of Object.entries(sessions)) {
      const before = lastStatus.get(paneId);
      if (before === session.status) continue;
      lastStatus.set(paneId, session.status);
      if (session.status === "working") {
        if (!working.has(paneId)) working.set(paneId, { at: Date.now(), id: session.id, name: session.name });
        continue;
      }
      if (session.status === "blocked") { watchQuota(paneId, session); continue; }
      const started = working.get(paneId);
      if (started) {
        working.delete(paneId);
        const endedAt = Date.now();
        // the agent writes its log a moment after the screen settles
        setTimeout(() => void recordUsage(paneId, started, started.at, endedAt), 4000);
      }
      if (before === "working") watchQuota(paneId, session);
    }
    for (const paneId of [...lastStatus.keys()]) {
      if (sessions[paneId]) continue;
      lastStatus.delete(paneId);
      const started = working.get(paneId);
      if (started) { working.delete(paneId); const endedAt = Date.now(); setTimeout(() => void recordUsage(paneId, started, started.at, endedAt), 4000); }
    }
  };
  onSessions(useTerminalAgentStore.getState().sessions);
  const unSessions = useTerminalAgentStore.subscribe((state, prev) => { if (state.sessions !== prev.sessions) onSessions(state.sessions); });
  return () => { unTurns(); unSessions(); };
}
