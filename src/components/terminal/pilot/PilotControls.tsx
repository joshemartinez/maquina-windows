import { useEffect, useState } from "react";
import { FlaskConical, ScanEye } from "lucide-react";
import { t } from "../../../lib/i18n";
import { suggestCheckCommands } from "../../../lib/agentPilot/checks";
import { REVIEWER_LABEL, REVIEWERS } from "../../../lib/agentPilot/review";
import { loadProjectTasks } from "../../../lib/agentPilot/projectTasks";
import { aiCliAgents } from "../../../lib/tauriBridge";
import { terminalPaneCwd } from "../../../lib/useTerminalTurnTracker";
import { DEFAULT_PANE_PILOT, repoKey, useAgentPilotStore } from "../../../store/useAgentPilotStore";
import { DEFAULT_CHECK } from "../../../lib/agentPilot/checks";
import "./pilot.css";

/** What Maquina does when this terminal's agent finishes a turn: run the project's check, ask another agent to review. */
export function PilotControls({ paneId }: { paneId: string }) {
  const pilot = useAgentPilotStore((s) => s.panes[paneId]) ?? DEFAULT_PANE_PILOT;
  const cwd = terminalPaneCwd(paneId);
  const check = useAgentPilotStore((s) => s.checks[repoKey(cwd)]) ?? DEFAULT_CHECK;
  const [suggested, setSuggested] = useState<string[]>([]);
  const [installed, setInstalled] = useState<string[]>([]);
  const [draft, setDraft] = useState(check.command);
  useEffect(() => setDraft(check.command), [check.command]);
  useEffect(() => {
    let alive = true;
    void loadProjectTasks(cwd).then((tasks) => { if (alive) setSuggested(suggestCheckCommands(tasks)); });
    void aiCliAgents().then((list) => { if (alive) setInstalled(list.filter((a) => a.installed).map((a) => a.id)); }).catch(() => {});
    return () => { alive = false; };
  }, [cwd]);
  const store = useAgentPilotStore.getState;
  const setPane = (patch: Partial<typeof pilot>) => store().setPane(paneId, patch);
  const saveCommand = (command: string) => { setDraft(command); store().setCheck(cwd, { command: command.trim() }); };
  const enableVerify = (on: boolean) => {
    // switching it on without a command picks the project's best guess, so it works at once
    if (on && !check.command.trim() && suggested[0]) saveCommand(suggested[0]);
    setPane({ verify: on });
  };

  return <div className="pilot">
    <div className="pilot-row">
      <label className="pilot-switch">
        <input type="checkbox" checked={pilot.verify} onChange={(e) => enableVerify(e.target.checked)} />
        <span><FlaskConical size={12} style={{ display: "inline", verticalAlign: "-2px", marginRight: 4 }} />{t("Comprobar al terminar cada turno")}
          <small>{t("Si falla, le devuelve el error al agente para que lo arregle.")}</small></span>
      </label>
    </div>
    {pilot.verify && <div className="pilot-sub">
      <div className="pilot-row">
        <input className="pilot-input is-wide" value={draft} spellCheck={false} aria-label={t("Comando de comprobación")}
          placeholder={suggested[0] ?? "npm test"} onChange={(e) => setDraft(e.target.value)} onBlur={() => saveCommand(draft)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); saveCommand(draft); } }} />
        <select className="pilot-select" aria-label={t("Intentos seguidos")} value={check.maxAttempts} onChange={(e) => store().setCheck(cwd, { maxAttempts: Number(e.target.value) })}>
          {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{t("{n} intentos", { n })}</option>)}
        </select>
      </div>
      {suggested.length > 0 && <div className="pilot-chips">{suggested.filter((c) => c !== check.command).map((command) => <button key={command} type="button" onClick={() => saveCommand(command)}>{command}</button>)}</div>}
      {!check.command.trim() && <p className="pilot-muted">{t("Escribe el comando que comprueba este proyecto (tests, lint, tipos…).")}</p>}
    </div>}
    <div className="pilot-row">
      <label className="pilot-switch">
        <input type="checkbox" checked={pilot.review} onChange={(e) => setPane({ review: e.target.checked })} />
        <span><ScanEye size={12} style={{ display: "inline", verticalAlign: "-2px", marginRight: 4 }} />{t("Revisión cruzada")}
          <small>{t("Otro agente revisa cada cambio y deja comentarios.")}</small></span>
      </label>
    </div>
    {pilot.review && <div className="pilot-sub">
      <div className="pilot-row">
        <span className="pilot-muted">{t("Revisa")}</span>
        <select className="pilot-select" aria-label={t("Revisor")} value={pilot.reviewer} onChange={(e) => setPane({ reviewer: e.target.value })}>
          <option value="auto">{t("Otro agente (automático)")}</option>
          {REVIEWERS.filter((id) => installed.includes(id)).map((id) => <option key={id} value={id}>{REVIEWER_LABEL[id]}</option>)}
          <option value="terminal">{t(REVIEWER_LABEL.terminal)}</option>
        </select>
      </div>
      <label className="pilot-switch">
        <input type="checkbox" checked={pilot.autoSendReview} onChange={(e) => setPane({ autoSendReview: e.target.checked })} />
        <span>{t("Enviar los comentarios al agente sin preguntar")}<small>{t("Como mucho dos rondas seguidas.")}</small></span>
      </label>
    </div>}
  </div>;
}
