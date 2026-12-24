import { useContext, useEffect, useMemo, useState } from "react";
import { ChevronRight, FileDiff, RotateCcw, AlertCircle, Check, Eye } from "lucide-react";
import { Button } from "../ui/kit";
import { CliAgentIcon } from "../ui/CliToolIcon";
import { t } from "../../lib/i18n";
import { pushAppToast } from "../../lib/toast";
import { terminalAgentDuration } from "../../lib/terminalAgent";
import { revealTerminalPane } from "../../lib/terminalFocus";
import { gitSnapshotFileDiff, gitSnapshotRevertTurn } from "../../lib/tauriBridge";
import { gitApplyPatch } from "../../lib/workbench/api";
import { hunkPatch } from "../../lib/workbench/diff";
import { WorkbenchContext } from "../workbench/WorkbenchContext";
import { DiffView } from "../workbench/DiffView";
import { useDialogs } from "../workbench/ui";
import { latestPaneTurn, turnTotals, useTerminalTurnStore, type AgentTurn } from "../../store/useTerminalTurnStore";
import { CLI_CATALOG } from "../../lib/cliTools";
import { turnsForProject } from "../../lib/terminalTurns";
import { TurnPilotBadge, TurnPilotResults } from "./pilot/TurnPilotResults";

/** Asks the terminal view to open the Changes panel on a pane's turns. */
export function openTurnReview(paneId: string, turnId?: string): void {
  window.dispatchEvent(new CustomEvent("maquina-terminal-review", { detail: { paneId, turnId } }));
}

const iconOf = (agentId: string) => CLI_CATALOG.find((tool) => tool.id === agentId || tool.command === agentId)?.icon ?? "";

/** "+40 −12" next to a pane's (or a tab's) name: what the last agent turn there changed. A click opens the Changes
 * panel on it. A tab passes all its panes. */
export function TurnChip({ paneIds }: { paneIds: string[] }) {
  const key = paneIds.join("|");
  const turn = useTerminalTurnStore((s) => {
    let newest: AgentTurn | undefined;
    for (const id of key.split("|")) {
      const candidate = latestPaneTurn(s.turns, id);
      if (candidate && (!newest || candidate.endedAt > newest.endedAt)) newest = candidate;
    }
    return newest;
  });
  if (!turn || turn.undoneAt) return null;
  const totals = turnTotals(turn);
  const label = t("Último turno: {files} archivos, +{added} −{removed}", { files: totals.files, added: totals.added, removed: totals.removed });
  return <button type="button" className="terminal-turn-chip" title={`${label} · ${t("Ver cambios")}`} aria-label={label}
    onMouseDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}
    onClick={(event) => { event.stopPropagation(); openTurnReview(turn.paneId, turn.id); }}>
    <span className="is-added">+{totals.added}</span><span className="is-removed">−{totals.removed}</span>
  </button>;
}

function TurnFiles({ turn }: { turn: AgentTurn }) {
  const [open, setOpen] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ path: string; text: string } | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const wb = useContext(WorkbenchContext);
  const dialogs = useDialogs();
  // takes one hunk of the turn back out of the files, leaving the rest of the turn in place
  const rejectHunk = async (patch: string) => {
    try {
      await gitApplyPatch(turn.repo, patch, false, true);
      wb?.notify(t("Cambio rechazado: esas líneas vuelven a como estaban antes del turno"), "done");
      setReload((n) => n + 1);
    } catch (err) {
      wb?.notify(t("No se pudo rechazar: el archivo cambió después del turno. {error}", { error: String(err).replace(/^Error:\s*/, "") }), "error");
    }
  };
  // a review comment on a line goes to the agent that wrote it, like a comment on a pull request
  const comment = (path: string, line: number, text: string) => dialogs.prompt({
    title: t("Comentario para {agent}", { agent: turn.agentName }),
    label: `${path}:${line} — ${text.trim().slice(0, 80)}`,
    placeholder: t("Qué quieres que cambie aquí"),
    confirm: t("Enviar al agente"),
    multiline: true,
    run: (body) => {
      const message = t("Revisión de tu último cambio en {file}, línea {line}: {comment}", { file: path, line, comment: body.trim() });
      if (wb) wb.sendToAgent(`${message} `, turn.paneId);
      revealTerminalPane(turn.paneId);
    },
  });
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError("");
    gitSnapshotFileDiff(turn.repo, turn.from, turn.to, open)
      .then((text) => { if (alive) setDiff({ path: open, text: text || t("Sin cambios de texto (archivo binario)") }); })
      .catch((err) => { if (alive) setError(String(err).replace(/^Error:\s*/, "")); });
    return () => { alive = false; };
  }, [open, turn.repo, turn.from, turn.to, reload]);
  return <><ul className="terminal-turn-files">
    {turn.files.map((file) => {
      const expanded = open === file.path;
      return <li key={file.path}>
        <button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : file.path)} title={file.path}>
          <span className={`terminal-turn-status is-${file.status.toLowerCase()}`} aria-label={t(file.status === "A" ? "Nuevo" : file.status === "D" ? "Eliminado" : "Modificado")}>{file.status}</span>
          <span className="terminal-turn-path"><span>{file.path.split("/").pop()}</span><small>{file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : ""}</small></span>
          {file.added === null ? <span className="terminal-turn-bin">bin</span> : <><span className="is-added">+{file.added}</span><span className="is-removed">−{file.removed}</span></>}
        </button>
        {expanded && (error ? <p className="terminal-turn-error"><AlertCircle size={13} />{error}</p> : diff?.path === file.path
          ? <div className="terminal-turn-diff-view"><DiffView diff={diff.text}
            hunkActions={turn.undoneAt ? undefined : (f, hunk) => [{ label: t("Rechazar este cambio"), icon: <RotateCcw size={12} />, danger: true, run: () => rejectHunk(hunkPatch(f, hunk)) }]}
            onComment={turn.undoneAt ? undefined : (f, line) => comment(f.path, line.newNo ?? line.oldNo ?? 1, line.text)}
            onOpenLine={wb ? (path, line) => wb.open(`${(wb.git?.root || turn.repo).replace(/[\\/]+$/, "")}/${path}`, { line }) : undefined} /></div>
          : <p className="terminal-turn-muted">{t("Cargando…")}</p>)}
      </li>;
    })}
  </ul>{dialogs.element}</>;
}

function TurnCard({ turn, now, expanded, onToggle }: { turn: AgentTurn; now: number; expanded: boolean; onToggle: () => void }) {
  const markUndone = useTerminalTurnStore((s) => s.markUndone);
  const totals = turnTotals(turn);
  const [confirm, setConfirm] = useState<null | { conflicts: string[] }>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const undo = async (force: boolean) => {
    setBusy(true); setError("");
    try {
      const result = await gitSnapshotRevertTurn(turn.repo, turn.from, turn.to, force);
      if (result.conflicts.length && !force) { setConfirm({ conflicts: result.conflicts }); return; }
      markUndone(turn.id);
      setConfirm(null);
      pushAppToast({
        title: t("Turno deshecho"),
        body: t("{count} archivos vuelven a como estaban antes del turno de {agent}. Se guardó una copia por si quieres recuperarlos.", { count: result.reverted.length, agent: turn.agentName }),
        tone: "done",
        paneId: turn.paneId,
      });
    } catch (err) {
      setError(String(err).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };
  return <article className={`terminal-turn${expanded ? " is-open" : ""}${turn.undoneAt ? " is-undone" : ""}`}>
    <button type="button" className="terminal-turn-head" aria-expanded={expanded} onClick={onToggle}>
      <ChevronRight size={13} className="terminal-turn-caret" aria-hidden="true" />
      {iconOf(turn.agentId) ? <CliAgentIcon id={turn.agentId} icon={iconOf(turn.agentId)} className="h-[15px] w-[15px]" /> : <FileDiff size={15} />}
      <span className="terminal-turn-title">{turn.agentName}<small>{t("hace {time}", { time: terminalAgentDuration(turn.endedAt, now) })}</small></span>
      {turn.undoneAt
        ? <span className="terminal-turn-undone"><Check size={12} />{t("Deshecho")}</span>
        : <span className="terminal-turn-totals"><span>{totals.files} {t(totals.files === 1 ? "archivo" : "archivos")}</span><span className="is-added">+{totals.added}</span><span className="is-removed">−{totals.removed}</span></span>}
      <TurnPilotBadge turn={turn} />
    </button>
    {expanded && <div className="terminal-turn-body">
      <TurnPilotResults turn={turn} />
      <TurnFiles turn={turn} />
      {!turn.undoneAt && !confirm && <div className="terminal-turn-actions">
        <Button onClick={() => revealTerminalPane(turn.paneId)}><Eye size={13} />{t("Ir al agente")}</Button>
        <Button variant="danger" disabled={busy} onClick={() => setConfirm({ conflicts: [] })}><RotateCcw size={13} />{t("Deshacer turno")}</Button>
      </div>}
      {confirm && <div className="terminal-turn-confirm" role="alertdialog" aria-label={t("Deshacer turno")}>
        {confirm.conflicts.length === 0
          ? <p>{t("Los {count} archivos de este turno volverán a como estaban antes. La conversación del agente no se deshace: díselo si quieres que no repita el cambio.", { count: totals.files })}</p>
          : <><p>{t("Estos archivos cambiaron después del turno. Deshacerlo sobrescribirá esos cambios (se guarda una copia antes):")}</p>
            <ul>{confirm.conflicts.slice(0, 8).map((path) => <li key={path}><code>{path}</code></li>)}{confirm.conflicts.length > 8 && <li>…</li>}</ul></>}
        <div className="terminal-turn-actions">
          <Button disabled={busy} onClick={() => setConfirm(null)}>{t("Cancelar")}</Button>
          <Button variant="danger" disabled={busy} onClick={() => void undo(confirm.conflicts.length > 0)}>{t(busy ? "Deshaciendo…" : confirm.conflicts.length ? "Deshacer igualmente" : "Deshacer turno")}</Button>
        </div>
      </div>}
      {error && <p className="terminal-turn-error" role="alert"><AlertCircle size={13} />{error}</p>}
    </div>}
  </article>;
}

/** Every turn of the agents in these panes, newest first: what changed, file by file, and a way to undo it. */
export function TurnReviewPanel({ paneIds, repo, focusTurnId }: { paneIds: string[]; repo?: string; focusTurnId?: string }) {
  const allTurns = useTerminalTurnStore((s) => s.turns);
  const key = paneIds.join("|");
  const turns = useMemo(() => turnsForProject(allTurns, paneIds, repo).reverse(), [allTurns, key, repo]);
  const [expanded, setExpanded] = useState<string | null>(focusTurnId ?? null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => { if (focusTurnId) setExpanded(focusTurnId); }, [focusTurnId]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  if (!turns.length) {
    return <div className="terminal-turns-empty">
      <FileDiff size={26} strokeWidth={1.4} />
      <p>{t("Aquí verás lo que cambia cada turno de un agente, archivo por archivo, y podrás deshacerlo.")}</p>
      <small>{t("Funciona en carpetas con git.")}</small>
    </div>;
  }
  return <div className="terminal-turns">
    {turns.map((turn) => <TurnCard key={turn.id} turn={turn} now={now} expanded={expanded === turn.id} onToggle={() => setExpanded(expanded === turn.id ? null : turn.id)} />)}
  </div>;
}
