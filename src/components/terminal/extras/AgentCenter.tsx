import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown, ArrowRightLeft, ArrowUp, Check, Coins, ShieldCheck, CirclePause, CirclePlay, Eye, Flag, GitBranch, ListPlus, MessageSquare, Octagon, Send, Trophy, Trash2, X, XCircle, FileDiff,
} from "lucide-react";
import { t } from "../../../lib/i18n";
import { writePtyData, gitWorktreeRemove, gitMergeBranch, getGitFileDiff, gitWorktreeStats, gitStageAll, gitBranchDiff, type WorktreeStats } from "../../../lib/tauriBridge";
import { buildAgentCommand, LAUNCHABLE, type Autonomy } from "../../../lib/agentLaunch";
import { launchTerminalAgent } from "../../../lib/terminalLaunch";
import { revealTerminalPane } from "../../../lib/terminalFocus";
import { terminalPaneCwd } from "../../../lib/useTerminalTurnTracker";
import { terminalAgentDuration } from "../../../lib/terminalAgent";
import { layoutBounds } from "../../../lib/terminalLayout";
import { errorText, gitAction, gitStatus } from "../../../lib/workbench/api";
import { extrasFor } from "../../../lib/terminalExtras/controller";
import { pushAppToast } from "../../../lib/toast";
import { useTerminalAgentStore, type TerminalAgentSession } from "../../../store/useTerminalAgentStore";
import { useTerminalViewStore } from "../../../store/useTerminalViewStore";
import { latestPaneTurn, turnTotals, useTerminalTurnStore } from "../../../store/useTerminalTurnStore";
import { useTerminalPrefsStore } from "../../../store/useTerminalExtrasStore";
import { useAgentRaceStore, type Race, type RaceEntry } from "../../../store/useAgentRaceStore";
import { useCliToolsStore } from "../../../store/useCliToolsStore";
import { useWorkspaceStore } from "../../../store/useWorkspaceStore";
import { AGENT_MOODS, CliAgentIcon } from "../../ui/CliToolIcon";
import { openTurnReview } from "../TerminalTurns";
import { DiffView } from "../../workbench/DiffView";
import { PilotControls } from "../pilot/PilotControls";
import { UsagePanel } from "../pilot/UsagePanel";
import { requestHandoff } from "../../../lib/agentPilot/engine";
import { dayKey } from "../../../lib/agentPilot/usage";
import { compact } from "../../../lib/pricing";
import { useAgentPilotStore } from "../../../store/useAgentPilotStore";
import "./agentCenter.css";

const STATUS_LABEL: Record<string, string> = { working: "Trabajando", blocked: "Te necesita", done: "Terminó", idle: "En espera" };

/** The last lines an agent has on screen, so the card shows what it is doing. */
function screenTail(paneId: string, lines = 7): string[] {
  const extras = extrasFor(paneId);
  if (!extras) return [];
  const buffer = extras.term.buffer.active;
  const out: string[] = [];
  for (let y = buffer.baseY + extras.term.rows - 1; y >= 0 && out.length < lines; y--) {
    const text = buffer.getLine(y)?.translateToString(true) ?? "";
    if (text.trim() || out.length) out.unshift(text);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.slice(-lines);
}

/** Every agent in every terminal tab, in one place: what it does, what it needs, what it changed, what comes next. */
export function AgentCenter({ onClose }: { onClose: () => void }) {
  const sessions = useTerminalAgentStore((s) => s.sessions);
  const stations = useTerminalViewStore((s) => s.stations);
  const [tab, setTab] = useState<"agents" | "races" | "usage">("agents");
  const [racing, setRacing] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 2000); return () => clearInterval(timer); }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);

  const agents = useMemo(() => Object.entries(sessions).map(([paneId, session]) => {
    const station = stations.find((s) => layoutBounds(s.layout).panes.some(({ pane }) => pane.node.id === paneId));
    const pane = station && layoutBounds(station.layout).panes.find(({ pane }) => pane.node.id === paneId)?.pane;
    return { paneId, session, station, branch: pane?.node.config.worktreeBranch as string | undefined };
  }).sort((a, b) => rank(b.session) - rank(a.session) || b.session.since - a.session.since), [sessions, stations]);
  const races = useAgentRaceStore((s) => s.races);
  const counts = { working: agents.filter((a) => a.session.status === "working").length, blocked: agents.filter((a) => a.session.status === "blocked").length };

  return createPortal(<div className="ac-scrim" onMouseDown={onClose}>
    <div className="ac" role="dialog" aria-label={t("Centro de agentes")} onMouseDown={(e) => e.stopPropagation()}>
      <header className="ac-head">
        <h2>{t("Centro de agentes")}</h2>
        <span className="ac-counts">
          {counts.blocked > 0 && <span className="is-blocked">{t("{n} te necesitan", { n: counts.blocked })}</span>}
          <span>{t("{n} trabajando", { n: counts.working })}</span>
        </span>
        <span className="ac-grow" />
        <div className="ac-seg" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "agents"} onClick={() => setTab("agents")}>{t("Agentes")} <small>{agents.length}</small></button>
          <button type="button" role="tab" aria-selected={tab === "races"} onClick={() => setTab("races")}>{t("Carreras")} <small>{races.length}</small></button>
          <button type="button" role="tab" aria-selected={tab === "usage"} onClick={() => setTab("usage")}>{t("Consumo")}</button>
        </div>
        <button type="button" className="ac-primary" onClick={() => setRacing(true)}><Flag size={14} />{t("Nueva carrera")}</button>
        <button type="button" className="ac-icon" aria-label={t("Cerrar")} onClick={onClose}><X size={16} /></button>
      </header>
      <div className="ac-body">
        {tab === "agents" && (agents.length
          ? <div className="ac-grid">{agents.map((a) => <AgentCard key={a.paneId} paneId={a.paneId} session={a.session} tabName={a.station?.name ?? ""} branch={a.branch} now={now} onGo={onClose} />)}</div>
          : <div className="ac-empty"><Octagon size={28} strokeWidth={1.4} /><p>{t("No hay agentes abiertos en las terminales.")}</p><small>{t("Lanza uno desde «+» en las pestañas o empieza una carrera.")}</small></div>)}
        {tab === "usage" && <UsagePanel />}
        {tab === "races" && (races.length
          ? <div className="ac-races">{[...races].reverse().map((race) => <RaceCard key={race.id} race={race} onGo={onClose} />)}</div>
          : <div className="ac-empty"><Trophy size={28} strokeWidth={1.4} /><p>{t("Dale la misma tarea a varios agentes y quédate con el mejor resultado.")}</p><small>{t("Cada uno trabaja en su propio worktree, así no se pisan.")}</small></div>)}
      </div>
      {racing && <RaceDialog onClose={(started) => { setRacing(false); if (started) setTab("races"); }} />}
    </div>
  </div>, document.body);
}

const NO_TASKS: never[] = [];
const rank = (s: TerminalAgentSession) => ({ blocked: 4, working: 3, done: 2, idle: 1 } as Record<string, number>)[s.status] ?? 0;

function AgentCard({ paneId, session, tabName, branch, now, onGo }: { paneId: string; session: TerminalAgentSession; tabName: string; branch?: string; now: number; onGo: () => void }) {
  const turn = useTerminalTurnStore((s) => latestPaneTurn(s.turns, paneId));
  const queue = useTerminalPrefsStore((s) => s.queues[paneId]) ?? NO_TASKS;
  const paused = useTerminalPrefsStore((s) => !!s.paused[paneId]);
  const [message, setMessage] = useState("");
  const [queued, setQueued] = useState("");
  const [showQueue, setShowQueue] = useState(queue.length > 0);
  const pilotOn = useAgentPilotStore((s) => !!(s.panes[paneId]?.verify || s.panes[paneId]?.review));
  const [showPilot, setShowPilot] = useState(false);
  const todayTokens = useAgentPilotStore((s) => { const day = dayKey(Date.now()); let n = 0; for (const e of s.ledger) if (e.paneId === paneId && dayKey(e.endedAt) === day) n += e.tokens; return n; });
  const tail = screenTail(paneId);
  const totals = turn && !turn.undoneAt ? turnTotals(turn) : null;
  const cwd = terminalPaneCwd(paneId);
  const send = async (text: string) => {
    if (!text.trim()) return;
    await writePtyData(paneId, text.trim()).catch(() => {});
    await new Promise((r) => setTimeout(r, 120));
    await writePtyData(paneId, "\r").catch(() => {});
  };
  return <article className={`ac-card is-${session.status}`}>
    <div className="ac-card-head">
      <CliAgentIcon id={session.id} mood={AGENT_MOODS[session.status]} className="h-[18px] w-[18px]" />
      <span className="ac-card-title">{session.name}<small>{tabName}</small></span>
      <span className={`ac-pill is-${session.status}`}>{t(STATUS_LABEL[session.status] ?? session.status)} · {terminalAgentDuration(session.since, now)}</span>
    </div>
    <p className="ac-meta">
      <span title={cwd}>{cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd}</span>
      {branch && <span><GitBranch size={11} />{branch}</span>}
      {todayTokens > 0 && <span title={t("Tokens de hoy en esta terminal")}><Coins size={11} />{compact(todayTokens)}</span>}
      {totals && <button type="button" className="ac-link" onClick={() => { openTurnReview(paneId, turn!.id); onGo(); }}><FileDiff size={11} />{totals.files} · <b className="is-added">+{totals.added}</b> <b className="is-removed">−{totals.removed}</b></button>}
    </p>
    <pre className="ac-screen">{tail.join("\n") || " "}</pre>
    <div className="ac-actions">
      {session.status === "blocked" && <>
        <button type="button" className="is-primary" onClick={() => void writePtyData(paneId, "\r")}><Check size={13} />{t("Aprobar")}</button>
        <button type="button" onClick={() => void writePtyData(paneId, "\x1b")}><XCircle size={13} />{t("Rechazar")}</button>
      </>}
      {session.status === "working" && <button type="button" onClick={() => void writePtyData(paneId, "\x1b")} title={t("Esc: interrumpe lo que está haciendo")}><Octagon size={13} />{t("Detener")}</button>}
      <button type="button" onClick={() => { revealTerminalPane(paneId); onGo(); }}><Eye size={13} />{t("Ir")}</button>
      <button type="button" className={showQueue ? "is-on" : ""} onClick={() => setShowQueue(!showQueue)}><ListPlus size={13} />{t("Cola")}{queue.length > 0 && <small>{queue.length}</small>}</button>
      <button type="button" className={showPilot || pilotOn ? "is-on" : ""} onClick={() => setShowPilot(!showPilot)} title={t("Comprobar y revisar al terminar cada turno")}><ShieldCheck size={13} />{t("Piloto")}</button>
      <button type="button" onClick={() => { requestHandoff(paneId); onGo(); }} title={t("Pasar la tarea a otro agente")}><ArrowRightLeft size={13} />{t("Pasar a otro")}</button>
    </div>
    <form className="ac-send" onSubmit={(e) => { e.preventDefault(); void send(message); setMessage(""); }}>
      <MessageSquare size={13} />
      <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder={t("Escribirle ahora…")} />
      <button type="submit" disabled={!message.trim()} aria-label={t("Enviar")}><Send size={13} /></button>
    </form>
    {showPilot && <div className="ac-queue"><PilotControls paneId={paneId} /></div>}
    {showQueue && <div className="ac-queue">
      <div className="ac-queue-head">
        <span>{t("Siguientes tareas")}</span>
        <button type="button" onClick={() => useTerminalPrefsStore.getState().setPaused(paneId, !paused)}>{paused ? <CirclePlay size={13} /> : <CirclePause size={13} />}{paused ? t("Reanudar") : t("Pausar")}</button>
      </div>
      {queue.map((item, i) => <div key={item.id} className="ac-queue-item">
        <span>{i + 1}. {item.text}</span>
        <button type="button" aria-label={t("Subir")} disabled={i === 0} onClick={() => useTerminalPrefsStore.getState().moveQueued(paneId, item.id, -1)}><ArrowUp size={12} /></button>
        <button type="button" aria-label={t("Bajar")} disabled={i === queue.length - 1} onClick={() => useTerminalPrefsStore.getState().moveQueued(paneId, item.id, 1)}><ArrowDown size={12} /></button>
        <button type="button" aria-label={t("Quitar")} onClick={() => useTerminalPrefsStore.getState().removeQueued(paneId, item.id)}><Trash2 size={12} /></button>
      </div>)}
      <form onSubmit={(e) => { e.preventDefault(); if (queued.trim()) { useTerminalPrefsStore.getState().enqueue(paneId, queued.trim()); setQueued(""); } }}>
        <input value={queued} onChange={(e) => setQueued(e.target.value)} placeholder={t("Se enviará cuando termine lo que está haciendo")} />
      </form>
    </div>}
  </article>;
}

function RaceDialog({ onClose }: { onClose: (started: boolean) => void }) {
  const statuses = useCliToolsStore((s) => s.statuses);
  const workspace = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId));
  const installed = Object.keys(LAUNCHABLE).filter((id) => statuses[id]?.installed);
  const [task, setTask] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set(installed.slice(0, 2)));
  const [autonomy, setAutonomy] = useState<Autonomy>("edits");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { if (!Object.keys(statuses).length) void useCliToolsStore.getState().detect(); }, []);
  const repo = workspace?.rootPath ?? "";

  const start = async () => {
    if (!workspace || !task.trim() || picked.size < 2) return;
    setBusy(true); setError("");
    const raceId = `race-${Date.now()}`;
    const entries: RaceEntry[] = [];
    try {
      for (const agentId of picked) {
        const built = buildAgentCommand({ agent: agentId, prompt: task, autonomy });
        const paneId = `race-${agentId}-${Date.now().toString(36)}`;
        const cwd = await launchTerminalAgent({ workspaceId: workspace.id, agentId, command: built.command, cwd: repo, name: `${t("Carrera")} · ${LAUNCHABLE[agentId].label}`, worktree: true, paneId, background: true, icon: "git" });
        if (built.typeLater) { const text = built.typeLater; setTimeout(() => void writePtyData(paneId, `${text}\r`).catch(() => {}), 6000); }
        entries.push({ agentId, label: LAUNCHABLE[agentId].label, paneId, cwd, state: "running" });
        // worktrees are created one after another: git locks the repository while it adds one
        await new Promise((r) => setTimeout(r, 400));
      }
      useAgentRaceStore.getState().add({ id: raceId, task: task.trim(), repo, workspaceId: workspace.id, createdAt: Date.now(), entries });
      pushAppToast({ title: t("Carrera en marcha"), body: t("{n} agentes trabajan en «{task}»", { n: entries.length, task: task.trim().slice(0, 80) }), tone: "info" });
      onClose(true);
    } catch (err) {
      setError(errorText(err));
      if (entries.length) useAgentRaceStore.getState().add({ id: raceId, task: task.trim(), repo, workspaceId: workspace.id, createdAt: Date.now(), entries });
    } finally { setBusy(false); }
  };

  return <div className="ac-dialog-scrim" onMouseDown={() => onClose(false)}>
    <div className="ac-dialog" role="dialog" aria-label={t("Nueva carrera")} onMouseDown={(e) => e.stopPropagation()}>
      <h3><Flag size={16} />{t("Nueva carrera de agentes")}</h3>
      <p className="ac-muted">{t("Cada agente recibe la misma tarea en su propio worktree de {repo}. Después comparas y te quedas con el mejor.", { repo: repo.split(/[\\/]/).pop() ?? repo })}</p>
      <textarea autoFocus rows={5} value={task} onChange={(e) => setTask(e.target.value)} placeholder={t("Describe la tarea con detalle…")} />
      <div className="ac-agents">
        {installed.length ? installed.map((id) => <label key={id} className={picked.has(id) ? "is-on" : ""}>
          <input type="checkbox" checked={picked.has(id)} onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; })} />
          <CliAgentIcon id={id} className="h-[16px] w-[16px]" />{LAUNCHABLE[id].label}
        </label>) : <p className="ac-muted">{t("No se encontró ningún agente instalado.")}</p>}
      </div>
      <label className="ac-field">{t("Permisos")}
        <select value={autonomy} onChange={(e) => setAutonomy(e.target.value as Autonomy)}>
          <option value="ask">{t("Preguntar antes de cambiar nada")}</option>
          <option value="edits">{t("Editar archivos sin preguntar")}</option>
          <option value="full">{t("Todo sin preguntar")}</option>
        </select>
      </label>
      {error && <p className="ac-error">{error}</p>}
      <div className="ac-dialog-actions">
        <button type="button" onClick={() => onClose(false)}>{t("Cancelar")}</button>
        <button type="button" className="is-primary" disabled={busy || !task.trim() || picked.size < 2 || !repo} onClick={() => void start()}>
          <Flag size={13} />{busy ? t("Preparando worktrees…") : t("Empezar con {n} agentes", { n: picked.size })}
        </button>
      </div>
    </div>
  </div>;
}

function RaceCard({ race, onGo }: { race: Race; onGo: () => void }) {
  const sessions = useTerminalAgentStore((s) => s.sessions);
  const [stats, setStats] = useState<Record<string, WorktreeStats & { branch: string }>>({});
  const [diff, setDiff] = useState<{ paneId: string; text: string } | null>(null);
  const [busy, setBusy] = useState("");
  const load = async () => {
    const out: Record<string, WorktreeStats & { branch: string }> = {};
    for (const entry of race.entries) {
      try {
        const status = await gitStatus(entry.cwd);
        const [stat] = await gitWorktreeStats(race.repo, [{ path: entry.cwd, branch: status.branch }]);
        if (stat) out[entry.paneId] = { ...stat, branch: status.branch };
      } catch { /* worktree gone */ }
    }
    setStats(out);
  };
  useEffect(() => { void load(); const timer = setInterval(() => void load(), 15_000); return () => clearInterval(timer); }, [race.id]);

  const keep = async (entry: RaceEntry) => {
    const branch = stats[entry.paneId]?.branch;
    if (!branch) return;
    setBusy(entry.paneId);
    try {
      // what the agent left uncommitted goes into one commit on its branch, then the branch merges into the main checkout
      const status = await gitStatus(entry.cwd);
      if (status.files.length) {
        await gitStageAll(entry.cwd);
        await gitAction(entry.cwd, { op: "commit", message: `${entry.label}: ${race.task.slice(0, 60)}`, amend: false });
      }
      await gitMergeBranch(race.repo, branch);
      useAgentRaceStore.getState().setEntry(race.id, entry.paneId, { state: "kept" });
      pushAppToast({ title: t("Te quedas con {agent}", { agent: entry.label }), body: t("{branch} fusionada en tu rama.", { branch }), tone: "done" });
    } catch (err) {
      pushAppToast({ title: t("No se pudo fusionar"), body: errorText(err), tone: "error" });
    } finally { setBusy(""); void load(); }
  };

  const discard = async (entry: RaceEntry) => {
    setBusy(entry.paneId);
    try {
      const tab = useTerminalViewStore.getState().stations.find((s) => layoutBounds(s.layout).panes.some(({ pane }) => pane.node.id === entry.paneId));
      if (tab) useTerminalViewStore.getState().remove(tab.id);
      await gitWorktreeRemove(race.repo, entry.cwd, stats[entry.paneId]?.branch ?? null, true);
      useAgentRaceStore.getState().setEntry(race.id, entry.paneId, { state: "discarded" });
    } catch (err) {
      pushAppToast({ title: t("No se pudo descartar"), body: errorText(err), tone: "error" });
    } finally { setBusy(""); }
  };

  const showDiff = async (entry: RaceEntry) => {
    if (diff?.paneId === entry.paneId) { setDiff(null); return; }
    try {
      const branch = stats[entry.paneId]?.branch;
      const committed = branch ? await gitBranchDiff(race.repo, branch).catch(() => "") : "";
      const pending = await getGitFileDiff(entry.cwd, undefined, false).catch(() => "");
      setDiff({ paneId: entry.paneId, text: `${committed}\n${pending}` });
    } catch (err) { pushAppToast({ title: t("No se pudo leer el diff"), body: errorText(err), tone: "error" }); }
  };

  return <article className="ac-race">
    <header>
      <Flag size={14} />
      <p>{race.task}</p>
      <button type="button" className="ac-icon" aria-label={t("Quitar de la lista")} onClick={() => useAgentRaceStore.getState().remove(race.id)}><Trash2 size={13} /></button>
    </header>
    <div className="ac-race-entries">
      {race.entries.map((entry) => {
        const session = sessions[entry.paneId];
        const st = stats[entry.paneId];
        return <div key={entry.paneId} className={`ac-race-entry is-${entry.state}`}>
          <div className="ac-card-head">
            <CliAgentIcon id={entry.agentId} className="h-[16px] w-[16px]" />
            <span className="ac-card-title">{entry.label}<small>{st?.branch ?? ""}</small></span>
            <span className={`ac-pill is-${entry.state === "running" ? session?.status ?? "idle" : entry.state}`}>
              {entry.state === "kept" ? t("Elegido") : entry.state === "discarded" ? t("Descartado") : t(STATUS_LABEL[session?.status ?? "idle"] ?? "En espera")}
            </span>
          </div>
          {st ? <p className="ac-meta"><span>{t("{n} archivos", { n: st.files + st.dirty })}</span><b className="is-added">+{st.insertions}</b><b className="is-removed">−{st.deletions}</b>{st.dirty > 0 && <span>{t("{n} sin commit", { n: st.dirty })}</span>}</p> : <p className="ac-meta">{t("Sin cambios todavía")}</p>}
          {entry.state === "running" && <div className="ac-actions">
            <button type="button" onClick={() => { revealTerminalPane(entry.paneId); onGo(); }}><Eye size={13} />{t("Ir")}</button>
            <button type="button" className={diff?.paneId === entry.paneId ? "is-on" : ""} onClick={() => void showDiff(entry)}><FileDiff size={13} />{t("Cambios")}</button>
            <button type="button" className="is-primary" disabled={!!busy || !st} onClick={() => void keep(entry)}><Trophy size={13} />{t("Quedarse con este")}</button>
            <button type="button" disabled={!!busy} onClick={() => void discard(entry)}><Trash2 size={13} />{t("Descartar")}</button>
          </div>}
        </div>;
      })}
    </div>
    {diff && <div className="ac-diff"><DiffView diff={diff.text} showFiles empty={t("Este agente aún no ha cambiado nada.")} /></div>}
  </article>;
}
