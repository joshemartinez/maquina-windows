import { useEffect, useMemo, useState } from "react";
import { ArrowRightLeft } from "lucide-react";
import { Button, Modal } from "../../ui/kit";
import { CliAgentIcon } from "../../ui/CliToolIcon";
import { t } from "../../../lib/i18n";
import { buildAgentCommand, LAUNCHABLE } from "../../../lib/agentLaunch";
import { launchTerminalAgent } from "../../../lib/terminalLaunch";
import { buildHandoffBrief } from "../../../lib/agentPilot/handoff";
import { paneScreen, sendToAgentPane, workspaceOfPane } from "../../../lib/agentPilot/runtime";
import { waitForAgent } from "../../../lib/agentPilot/waitForAgent";
import { terminalPaneCwd } from "../../../lib/useTerminalTurnTracker";
import { layoutBounds } from "../../../lib/terminalLayout";
import { errorText, gitStatus } from "../../../lib/workbench/api";
import { pushAppToast } from "../../../lib/toast";
import { writePtyData } from "../../../lib/tauriBridge";
import { useCliToolsStore } from "../../../store/useCliToolsStore";
import { useTerminalAgentStore } from "../../../store/useTerminalAgentStore";
import { useTerminalTurnStore } from "../../../store/useTerminalTurnStore";
import { useTerminalPrefsStore } from "../../../store/useTerminalExtrasStore";
import { useTerminalViewStore } from "../../../store/useTerminalViewStore";
import "./pilot.css";

/** Passes an agent's task to another agent: same folder, with what it changed, what it had on screen and its queue. */
export function HandoffDialog({ paneId, onClose }: { paneId: string; onClose: () => void }) {
  const session = useTerminalAgentStore((s) => s.sessions[paneId]);
  const statuses = useCliToolsStore((s) => s.statuses);
  useEffect(() => { if (!Object.keys(statuses).length) void useCliToolsStore.getState().detect(); }, []);
  const fromId = session?.id ?? "";
  const options = Object.keys(LAUNCHABLE).filter((id) => statuses[id]?.installed && id !== fromId && !(fromId === "agy" && id === "antigravity"));
  const [target, setTarget] = useState("");
  useEffect(() => { if (!target && options[0]) setTarget(options[0]); }, [options.join("|")]);
  const [note, setNote] = useState("");
  const [stopOld, setStopOld] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cwd = terminalPaneCwd(paneId);
  const station = useTerminalViewStore((s) => s.stations.find((st) => layoutBounds(st.layout).panes.some(({ pane }) => pane.node.id === paneId)));
  const branch = station && layoutBounds(station.layout).panes.find(({ pane }) => pane.node.id === paneId)?.pane.node.config.worktreeBranch as string | undefined;
  const turns = useTerminalTurnStore((s) => s.turns);
  const changed = useMemo(() => {
    const seen = new Map<string, { added: number; removed: number }>();
    for (const turn of turns) if (turn.paneId === paneId && !turn.undoneAt) for (const f of turn.files) {
      const prev = seen.get(f.path) ?? { added: 0, removed: 0 };
      seen.set(f.path, { added: prev.added + (f.added ?? 0), removed: prev.removed + (f.removed ?? 0) });
    }
    return [...seen].map(([path, n]) => `${path} (+${n.added} −${n.removed})`).reverse();
  }, [turns, paneId]);

  const go = async () => {
    if (!target || !session) return;
    setBusy(true); setError("");
    try {
      const status = await gitStatus(cwd).catch(() => null);
      const diffStat = status?.files.length ? status.files.slice(0, 40).map((f) => `${f.index}${f.worktree} ${f.path}`.trim()).join("\n") : "";
      const brief = buildHandoffBrief({
        fromName: session.name, toName: LAUNCHABLE[target].label, cwd, branch,
        screen: paneScreen(paneId, 80), changedFiles: changed, diffStat,
        queued: (useTerminalPrefsStore.getState().queues[paneId] ?? []).map((q) => q.text), note,
      });
      const newPane = `handoff-${target}-${Date.now().toString(36)}`;
      // the agent opens without a first task (an empty one could start an empty turn); the brief is pasted once it is ready
      const command = buildAgentCommand({ agent: target, prompt: "", autonomy: "edits" }).command.replace(/\s+(?:--prompt\s+|-i\s+)?''$/, "");
      await launchTerminalAgent({ workspaceId: workspaceOfPane(paneId) || station?.workspaceId || "", agentId: target, command, cwd, name: `${LAUNCHABLE[target].label} · ${t("sigue a {agent}", { agent: session.name })}`, paneId: newPane });
      if (stopOld) void writePtyData(paneId, "\x1b").catch(() => {});
      onClose();
      if (!(await waitForAgent(newPane, command, target))) {
        // it never drew its screen (still starting, or it closed): keep the brief for the user instead of typing into the shell
        await navigator.clipboard.writeText(brief).catch(() => {});
        pushAppToast({ title: t("{agent} no terminó de arrancar", { agent: LAUNCHABLE[target].label }), body: t("El resumen está en el portapapeles: pégalo cuando esté listo."), tone: "blocked", dedupeKey: `handoff:${newPane}` });
        return;
      }
      await sendToAgentPane(newPane, brief);
      // the queue moves with the task
      const queue = useTerminalPrefsStore.getState().queues[paneId] ?? [];
      for (const q of queue) { useTerminalPrefsStore.getState().enqueue(newPane, q.text); useTerminalPrefsStore.getState().removeQueued(paneId, q.id); }
      pushAppToast({ title: t("Tarea pasada a {agent}", { agent: LAUNCHABLE[target].label }), body: t("Le di el contexto de {agent}: archivos cambiados, pantalla y cola.", { agent: session.name }), tone: "done", dedupeKey: `handoff:${newPane}` });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return <Modal title={<><ArrowRightLeft size={16} />{t("Pasar la tarea a otro agente")}</>} onClose={onClose} width="max-w-lg"
    footer={<><Button onClick={onClose}>{t("Cancelar")}</Button><Button variant="primary" disabled={busy || !target || !session} onClick={() => void go()}>{busy ? t("Preparando…") : t("Pasar a {agent}", { agent: target ? LAUNCHABLE[target]?.label ?? target : "…" })}</Button></>}>
    <div className="pilot">
      {!session ? <p className="pilot-error">{t("Ya no hay un agente en esta terminal.")}</p> : <>
        <p className="pilot-muted">{t("Se abre otro agente en la misma carpeta ({folder}) y recibe un resumen: los archivos que {agent} cambió, lo último que tenía en pantalla y sus tareas en cola.", { folder: cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd, agent: session.name })}</p>
        <div className="ac-agents" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {options.length ? options.map((id) => <button key={id} type="button" onClick={() => setTarget(id)} className="pilot-row"
            style={{ height: 30, padding: "0 12px", borderRadius: 999, boxShadow: `inset 0 0 0 ${target === id ? "1.5px var(--tint)" : "1px var(--border)"}` }}>
            <CliAgentIcon id={id} className="h-[16px] w-[16px]" />{LAUNCHABLE[id].label}
          </button>) : <p className="pilot-muted">{t("No hay otro agente instalado.")}</p>}
        </div>
        <textarea className="pilot-input" style={{ height: 80, padding: 8, fontFamily: "inherit", resize: "vertical" }} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("Algo más que deba saber (opcional)")} />
        <label className="pilot-switch"><input type="checkbox" checked={stopOld} onChange={(e) => setStopOld(e.target.checked)} /><span>{t("Detener a {agent} (Esc) para que no sigan los dos a la vez", { agent: session.name })}</span></label>
        <p className="pilot-muted">{t("{n} archivos cambiados en sus turnos.", { n: changed.length })}</p>
        {error && <p className="pilot-error">{error}</p>}
      </>}
    </div>
  </Modal>;
}
