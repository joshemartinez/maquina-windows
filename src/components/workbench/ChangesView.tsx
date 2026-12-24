import { useMemo, useState } from "react";
import { GitCommitVertical, Sparkles } from "lucide-react";
import { t } from "../../lib/i18n";
import { gitSnapshotFileDiff } from "../../lib/tauriBridge";
import { errorText, gitCommitTurns } from "../../lib/workbench/api";
import { turnMessageFor } from "../../lib/workbench/aiText";
import { useTerminalTurnStore, type AgentTurn } from "../../store/useTerminalTurnStore";
import { TurnReviewPanel } from "../terminal/TerminalTurns";
import { Button, Modal } from "../ui/kit";
import { useWorkbench } from "./WorkbenchContext";
import { relativeTime } from "./format";
import { Spinner } from "./ui";
import { turnsForProject } from "../../lib/terminalTurns";

/** A first message for a turn, before anyone writes a better one. */
export function defaultTurnMessage(turn: Pick<AgentTurn, "agentName" | "files">): string {
  const names = turn.files.map((f) => f.path.split("/").pop() ?? f.path);
  const what = names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} y ${names[1]}` : `${names[0]} y ${names.length - 1} más`;
  return `${turn.agentName}: cambia ${what}`;
}

/** The agents' turns of this tab, each one reviewable and undoable, and a way to turn them into commits. */
export function ChangesView({ paneIds, focusTurnId }: { paneIds: string[]; focusTurnId?: string }) {
  const wb = useWorkbench();
  const repo = wb.git?.root || wb.cwd;
  const turns = useTerminalTurnStore((s) => s.turns);
  const [committing, setCommitting] = useState(false);
  const key = paneIds.join("|");
  const pending = useMemo(() => turnsForProject(turns, paneIds, repo).filter((turn) => !turn.undoneAt && turn.files.length), [turns, key, repo]);
  return <div className="wb-turns">
    {pending.length > 0 && <div className="wb-turns-bar">
      <span>{t(pending.length === 1 ? "1 turno con cambios" : "{n} turnos con cambios", { n: pending.length })}</span>
      <span className="wb-grow" />
      <button type="button" className="wb-pill" onClick={() => setCommitting(true)}><GitCommitVertical size={13} />{t("Convertir en commits")}</button>
    </div>}
    <div className="wb-turns-list"><TurnReviewPanel paneIds={paneIds} repo={repo} focusTurnId={focusTurnId} /></div>
    {committing && <TurnsToCommits turns={pending} onClose={() => setCommitting(false)} />}
  </div>;
}

function TurnsToCommits({ turns, onClose }: { turns: AgentTurn[]; onClose: () => void }) {
  const wb = useWorkbench();
  // oldest first: that is the order the commits go in
  const ordered = useMemo(() => [...turns].sort((a, b) => a.endedAt - b.endedAt), [turns]);
  const repo = ordered[0]?.repo ?? "";
  const sameRepo = ordered.filter((turn) => turn.repo === repo);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(sameRepo.map((turn) => turn.id)));
  const [messages, setMessages] = useState<Record<string, string>>(() => Object.fromEntries(sameRepo.map((turn) => [turn.id, defaultTurnMessage(turn)])));
  const [busy, setBusy] = useState<string | null>(null);

  const writeAll = async () => {
    setBusy("ai");
    try {
      for (const turn of sameRepo.filter((turn) => picked.has(turn.id))) {
        const diff = await gitSnapshotFileDiff(turn.repo, turn.from, turn.to);
        const text = await turnMessageFor(turn.agentName, turn.files.map((f) => f.path), diff);
        if (text) setMessages((m) => ({ ...m, [turn.id]: text }));
      }
    } catch (err) { wb.notify(errorText(err), "error"); }
    finally { setBusy(null); }
  };

  const commit = async () => {
    setBusy("commit");
    try {
      const chosen = sameRepo.filter((turn) => picked.has(turn.id));
      const made = await gitCommitTurns(repo, chosen.map((turn) => ({ to: turn.to, files: turn.files.map((f) => f.path), message: messages[turn.id] || defaultTurnMessage(turn) })));
      wb.notify(t("{n} commits creados a partir de los turnos", { n: made.length }), "done");
      wb.refreshGit();
      onClose();
    } catch (err) { wb.notify(errorText(err), "error"); }
    finally { setBusy(null); }
  };

  return <Modal title={t("Convertir turnos en commits")} onClose={onClose} width="max-w-xl" footer={<>
    <Button onClick={onClose}>{t("Cancelar")}</Button>
    <Button variant="primary" disabled={!picked.size || !!busy} onClick={() => void commit()}>{busy === "commit" ? t("Creando…") : t("Crear {n} commits", { n: picked.size })}</Button>
  </>}>
    <p className="wb-dialog-body">{t("Cada turno será un commit en tu rama actual, con sus archivos tal como quedaron al terminar. Lo que cambiaste después sigue sin confirmar.")}</p>
    {sameRepo.length < ordered.length && <p className="wb-hint is-warn">{t("Solo se incluyen los turnos de {repo}.", { repo })}</p>}
    <button type="button" className="wb-mini" disabled={!!busy} onClick={() => void writeAll()}>{busy === "ai" ? <Spinner size={12} /> : <Sparkles size={12} />}{t("Escribir los mensajes con IA")}</button>
    <ol className="wb-turn-commits">
      {sameRepo.map((turn) => <li key={turn.id}>
        <label className="wb-check"><input type="checkbox" checked={picked.has(turn.id)} onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(turn.id)) n.delete(turn.id); else n.add(turn.id); return n; })} />
          <span>{turn.agentName} · {relativeTime(turn.endedAt)} · {t(turn.files.length === 1 ? "{n} archivo" : "{n} archivos", { n: turn.files.length })}</span></label>
        <input value={messages[turn.id] ?? ""} disabled={!picked.has(turn.id)} onChange={(e) => setMessages((m) => ({ ...m, [turn.id]: e.target.value }))} aria-label={t("Mensaje del commit")} />
      </li>)}
    </ol>
  </Modal>;
}
