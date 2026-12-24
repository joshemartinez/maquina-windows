import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileDiff, Files, FolderGit2, KeyRound, Search } from "lucide-react";
import { t } from "../../lib/i18n";
import { gitStatus, watchProject, type StatusEx } from "../../lib/workbench/api";
import { attributeChanges, type FileActivity, type WorkingAgent } from "../../lib/workbench/activity";
import { createGitRefreshQueue } from "../../lib/workbench/gitRefresh";
import { terminalPaneCwd } from "../../lib/useTerminalTurnTracker";
import { activeTerminal, useTerminalViewStore } from "../../store/useTerminalViewStore";
import { useTerminalAgentStore } from "../../store/useTerminalAgentStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useWorkbenchStore, type WorkbenchTab } from "../../store/useWorkbenchStore";
import { WorkbenchContext, type AgentPane, type WorkbenchApi } from "./WorkbenchContext";
import { FilesView } from "./FilesView";
import { SearchPanel } from "./SearchPanel";
import { GitPanel } from "./GitPanel";
import { VaultPanel } from "./VaultPanel";
import { ChangesView } from "./ChangesView";
import { QuickOpen } from "./QuickOpen";
import { joinPath, mediaKindOf, relativeTo } from "./format";
import { useDialogs } from "./ui";
import "./workbench.css";

interface Props {
  id: string;
  root: string;
  cwd?: string;
  workspaceId: string;
  hidden: boolean;
  paneIds: string[];
  review?: { turnId?: string; nonce: number };
  openRequest?: { path: string; line?: number; column?: number; nonce: number };
}

const ACTIVITY_KEEP_MS = 10 * 60_000;

/** The terminal's project panel: files and editor, project search, the agents' changes and git. */
export function Workbench({ id, root: projectRoot, cwd, workspaceId, hidden, paneIds, review, openRequest }: Props) {
  const bench = useWorkbenchStore((s) => s.benches[id]);
  const root = bench?.explorerRoot || projectRoot;
  const store = useWorkbenchStore.getState;
  const tab = bench?.tab ?? "files";
  const [git, setGit] = useState<StatusEx | null>(null);
  const [activity, setActivity] = useState<Map<string, FileActivity>>(new Map());
  const [toast, setToast] = useState<{ text: string; tone: string; nonce: number } | null>(null);
  const listeners = useRef(new Set<(paths: string[], overflow: boolean) => void>());
  const paneKey = paneIds.join("|");
  const gitFolder = bench?.explorerRoot ? root : cwd || root;
  const dialogs = useDialogs();
  const [agentChoice, setAgentChoice] = useState<{ text: string; panes: AgentPane[] } | null>(null);

  useEffect(() => { store().restore(id); }, [id]);
  useEffect(() => { setActivity(new Map()); }, [root]);

  const setRoot = useCallback((path: string) => {
    store().set(id, { explorerRoot: path, timeline: null });
  }, [id]);

  // ---------- git ----------
  const gitQueue = useRef<ReturnType<typeof createGitRefreshQueue<StatusEx>> | null>(null);
  const refreshGit = useCallback(() => { gitQueue.current?.refresh(); }, []);
  useEffect(() => {
    setGit(null);
    if (!gitFolder) return;
    const queue = createGitRefreshQueue(() => gitStatus(gitFolder), setGit, () => setGit(null));
    gitQueue.current = queue;
    return () => {
      queue.dispose();
      if (gitQueue.current === queue) gitQueue.current = null;
    };
  }, [gitFolder]);
  useEffect(() => { if (!hidden) refreshGit(); }, [gitFolder, hidden, refreshGit]);

  const gitLetters = useMemo(() => {
    const out = new Map<string, string>();
    if (!git?.isRepo) return out;
    for (const file of git.files) {
      const rel = relativeTo(root, joinPath(git.root, file.path));
      if (rel === null) continue;
      const letter = file.conflicted ? "U" : file.untracked ? "?" : file.worktree !== " " ? file.worktree : file.index;
      out.set(rel, letter.trim() || "M");
    }
    return out;
  }, [git, root]);

  // ---------- agents ----------
  const agentPanes = useCallback((): AgentPane[] => {
    const sessions = useTerminalAgentStore.getState().sessions;
    return paneIds.filter((paneId) => sessions[paneId]).map((paneId) => ({
      paneId, agentId: sessions[paneId].id, name: sessions[paneId].name, status: sessions[paneId].status, cwd: terminalPaneCwd(paneId),
    }));
  }, [paneKey]);

  const activePane = () => activeTerminal(useTerminalViewStore.getState(), workspaceId)?.activePaneId;
  const insertText = useCallback((text: string, paneId?: string) => {
    const target = paneId || activePane();
    if (target) useWorkspaceStore.getState().insertTextToTerminal(text, target);
  }, [workspaceId]);

  const sendToAgent = useCallback((text: string, paneId?: string) => {
    if (paneId) { insertText(text, paneId); return; }
    const panes = agentPanes();
    const active = activePane();
    const chosen = panes.find((p) => p.paneId === active) ?? (panes.length === 1 ? panes[0] : undefined);
    if (chosen) { insertText(text, chosen.paneId); return; }
    if (panes.length > 1) { setAgentChoice({ text, panes }); return; }
    // no agent here: the active terminal gets it
    insertText(text);
  }, [agentPanes, insertText]);

  // ---------- watching ----------
  useEffect(() => {
    if (!root) return;
    return watchProject(root, (change) => {
      for (const listener of listeners.current) listener(change.paths, change.overflow);
      if (change.git || change.paths.length) refreshGit();
      // open files changed on disk
      const docs = store().bench(id).docs;
      for (const doc of docs) {
        const rel = relativeTo(root, doc.path);
        if (rel !== null && (change.overflow || change.paths.includes(rel))) void store().diskChanged(id, doc.path);
      }
      // what the agents working here are writing
      const sessions = useTerminalAgentStore.getState().sessions;
      const working: WorkingAgent[] = Object.entries(sessions)
        .filter(([, s]) => s.status === "working" || s.status === "blocked")
        .map(([paneId, s]) => ({ paneId, agentId: s.id, name: s.name, cwd: terminalPaneCwd(paneId) }));
      const now = Date.now();
      const found = attributeChanges(root, change.paths.filter((p) => !p.endsWith("/")), working, now);
      if (!found.length) return;
      setActivity((previous) => {
        const next = new Map([...previous].filter(([, a]) => now - a.at < ACTIVITY_KEEP_MS));
        for (const item of found) next.set(item.path, item);
        return next;
      });
      // follow the agent: show the file it just wrote
      const bench = store().bench(id);
      if (bench.follow) {
        const last = found[found.length - 1];
        const full = joinPath(root, last.path);
        if (!mediaKindOf(full)) void store().open(id, full, { preview: true });
      }
    });
  }, [root, id, refreshGit]);

  // requests from outside (terminal links, the turn chip)
  useEffect(() => { if (review) store().setTab(id, "changes"); }, [review?.nonce]);
  useEffect(() => {
    if (openRequest) void store().open(id, openRequest.path, { line: openRequest.line, column: openRequest.column });
  }, [openRequest?.nonce]);

  const notify = useCallback((text: string, tone: "info" | "error" | "done" = "info") => setToast({ text, tone, nonce: Date.now() }), []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.tone === "error" ? 6000 : 2600);
    return () => clearTimeout(timer);
  }, [toast?.nonce]);

  const api: WorkbenchApi = useMemo(() => ({
    id, root, setRoot, cwd: gitFolder, git, refreshGit,
    open: (path, opts) => { void store().open(id, path, opts); },
    insertText, agentPanes, sendToAgent,
    onFsChange: (listener) => { listeners.current.add(listener); return () => listeners.current.delete(listener); },
    activity, gitLetters, notify,
  }), [id, root, setRoot, gitFolder, git, refreshGit, insertText, agentPanes, sendToAgent, activity, gitLetters, notify]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.shiftKey && event.key.toLowerCase() === "p") { event.preventDefault(); store().set(id, { quickOpen: true }); }
    else if (mod && event.shiftKey && event.key.toLowerCase() === "f") { event.preventDefault(); store().setTab(id, "search"); }
    else if (mod && event.shiftKey && event.key.toLowerCase() === "g") { event.preventDefault(); store().setTab(id, "git"); }
  };

  const changes = git?.files.length ?? 0;
  const tabs: { id: WorkbenchTab; label: string; icon: React.ReactNode; badge?: number }[] = [
    { id: "files", label: t("Archivos"), icon: <Files size={15} /> },
    { id: "search", label: t("Buscar"), icon: <Search size={15} /> },
    { id: "changes", label: t("Agentes"), icon: <FileDiff size={15} /> },
    { id: "git", label: "Git", icon: <FolderGit2 size={15} />, badge: changes || undefined },
    { id: "vault", label: t("Bóveda"), icon: <KeyRound size={15} /> },
  ];

  return <WorkbenchContext.Provider value={api}>
    <div className="wb" onKeyDown={onKeyDown} aria-label={t("Explorador y editor")}>
      <div className="wb-body">
        <div className="wb-pane" hidden={tab !== "files"}><FilesView active={!hidden && tab === "files"} /></div>
        <div className="wb-pane" hidden={tab !== "search"}>{(tab === "search" || bench?.searchRequest) && <SearchPanel key={root} active={!hidden && tab === "search"} />}</div>
        <div className="wb-pane" hidden={tab !== "changes"}>{tab === "changes" && <ChangesView paneIds={paneIds} focusTurnId={review?.turnId} />}</div>
        <div className="wb-pane" hidden={tab !== "git"}>{tab === "git" && <GitPanel active={!hidden && tab === "git"} />}</div>
        <div className="wb-pane" hidden={tab !== "vault"}>{tab === "vault" && <VaultPanel active={!hidden && tab === "vault"} workspaceId={workspaceId} />}</div>
      </div>
      {toast && <div className={`wb-toast is-${toast.tone}`} role="status" onClick={() => setToast(null)}>{toast.text}</div>}
      <div className="wb-tabs" role="tablist" aria-label={t("Explorador y editor")}>
        {tabs.map((item) => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} title={item.label} aria-label={item.label} onClick={() => store().setTab(id, item.id)}>
          {item.icon}<span>{item.label}</span>{item.badge ? <span className="wb-tab-badge">{item.badge > 99 ? "99+" : item.badge}</span> : null}
        </button>)}
      </div>
      {bench?.quickOpen && <QuickOpen onClose={() => store().set(id, { quickOpen: false })} />}
      {agentChoice && <AgentPicker choice={agentChoice} onPick={(paneId) => { insertText(agentChoice.text, paneId); setAgentChoice(null); }} onClose={() => setAgentChoice(null)} />}
      {dialogs.element}
    </div>
  </WorkbenchContext.Provider>;
}

function AgentPicker({ choice, onPick, onClose }: { choice: { text: string; panes: AgentPane[] }; onPick: (paneId: string) => void; onClose: () => void }) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  return <div className="wb-overlay" onMouseDown={onClose}>
    <div className="wb-picker" role="dialog" aria-label={t("¿A qué agente se lo envío?")} onMouseDown={(e) => e.stopPropagation()}>
      <p>{t("¿A qué agente se lo envío?")}</p>
      {choice.panes.map((pane) => <button key={pane.paneId} type="button" onClick={() => onPick(pane.paneId)}>
        <strong>{pane.name}</strong><small>{pane.cwd}</small>
      </button>)}
    </div>
  </div>;
}

