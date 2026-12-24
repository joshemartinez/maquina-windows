import { useEffect, useState } from "react";
import {
  AlertTriangle, ArrowDown, ArrowUp, ChevronRight, Eye, GitBranch, GitMerge, GitPullRequestCreate, Layers, MoreHorizontal, Plus, SquareTerminal, Tag, Trash2, X,
} from "lucide-react";
import { t } from "../../lib/i18n";
import { getGitRepoOverview, gitBranchDiff, gitMergeBranch, gitWorktreeAdd, gitWorktreeRemove, gitWorktreeStats, type WorktreeStats } from "../../lib/tauriBridge";
import { errorText, gitAction, gitWorktreeOverlap, type BranchRef, type Overlap, type Refs } from "../../lib/workbench/api";
import { useTerminalViewStore } from "../../store/useTerminalViewStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useWorkbench } from "./WorkbenchContext";
import { DiffView } from "./DiffView";
import { CreatePullRequest } from "./GitPullRequests";
import { relativeTime } from "./format";
import { useContextMenu, useDialogs, WbButton } from "./ui";

interface Worktree { path: string; branch: string; head: string }

export function GitBranches({ refs, onChanged }: { refs: Refs | null; onChanged: () => void }) {
  const wb = useWorkbench();
  const git = wb.git!;
  const repo = git.root;
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  const [stats, setStats] = useState<Record<string, WorktreeStats>>({});
  const [overlaps, setOverlaps] = useState<Overlap[]>([]);
  const [review, setReview] = useState<{ branch: string; diff: string } | null>(null);
  const [prFor, setPrFor] = useState<Worktree | null>(null);
  const [showRemote, setShowRemote] = useState(false);
  const [showTags, setShowTags] = useState(false);
  const menu = useContextMenu();
  const dialogs = useDialogs();

  const loadWorktrees = async () => {
    try {
      const overview = await getGitRepoOverview(repo);
      setWorktrees(overview.worktrees);
      if (overview.worktrees.length > 1) {
        const list = await gitWorktreeStats(repo, overview.worktrees.slice(1).map((w) => ({ path: w.path, branch: w.branch })));
        setStats(Object.fromEntries(list.map((s) => [s.path, s])));
        setOverlaps(await gitWorktreeOverlap(repo));
      } else { setStats({}); setOverlaps([]); }
    } catch { setWorktrees([]); }
  };
  useEffect(() => { void loadWorktrees(); }, [repo, git.head, git.files.length]);

  const run = async (action: Parameters<typeof gitAction>[1], done: string) => {
    try { await gitAction(repo, action); wb.notify(done, "done"); }
    catch (err) { wb.notify(errorText(err), "error"); }
    finally { onChanged(); void loadWorktrees(); }
  };

  const branchMenu = (event: React.MouseEvent, b: BranchRef) => menu.open(event, [
    { label: t("Cambiar a esta rama"), icon: <GitBranch size={14} />, disabled: b.current, run: () => void run({ op: "checkout", target: b.name }, t("Ahora estás en {branch}", { branch: b.name })) },
    { label: t("Fusionar en {branch}", { branch: git.branch }), icon: <GitMerge size={14} />, disabled: b.current, run: () => dialogs.confirm({
      title: t("¿Fusionar {from} en {to}?", { from: b.name, to: git.branch }), body: t("Si hay conflictos, podrás resolverlos en Cambios o abortar la fusión."), confirm: t("Fusionar"),
      run: () => run({ op: "merge", branch: b.name }, t("{from} fusionada en {to}", { from: b.name, to: git.branch })),
    }) },
    { label: t("Ver lo que añade"), icon: <Eye size={14} />, disabled: b.current, run: async () => { try { setReview({ branch: b.name, diff: await gitBranchDiff(repo, b.name) }); } catch (err) { wb.notify(errorText(err), "error"); } } },
    { separator: true, label: "s" },
    { label: t("Renombrar…"), run: () => dialogs.prompt({ title: t("Renombrar rama"), label: b.name, value: b.name, confirm: t("Renombrar"), run: (to) => run({ op: "branchRename", from: b.name, to }, t("Rama renombrada")) }) },
    { label: t("Eliminar"), icon: <Trash2 size={14} />, danger: true, disabled: b.current, run: () => dialogs.confirm({
      title: t("¿Eliminar la rama {branch}?", { branch: b.name }), body: t("Solo se borra si ya está fusionada; si no, git lo impedirá."), confirm: t("Eliminar"), danger: true,
      run: async () => {
        try { await gitAction(repo, { op: "branchDelete", name: b.name, force: false }); wb.notify(t("Rama eliminada"), "done"); onChanged(); }
        catch (err) {
          dialogs.confirm({ title: t("La rama {branch} no está fusionada", { branch: b.name }), body: t("Si la borras igualmente, sus commits solo quedarán en el reflog. ¿Borrarla?"), confirm: t("Borrar igualmente"), danger: true,
            run: () => run({ op: "branchDelete", name: b.name, force: true }, t("Rama eliminada")) });
          void err;
        }
      },
    }) },
  ]);

  const newWorktree = () => dialogs.prompt({
    title: t("Nuevo worktree"), label: t("Una rama nueva en su propia carpeta, para que un agente trabaje sin pisar a los demás"), placeholder: "agente/tarea", confirm: t("Crear"),
    run: async (branch) => {
      try {
        const path = await gitWorktreeAdd(repo, branch);
        wb.notify(t("Worktree creado en {path}", { path }), "done");
        await loadWorktrees();
        onChanged();
      } catch (err) { wb.notify(errorText(err), "error"); }
    },
  });

  const openInTerminal = (wt: Worktree) => {
    const station = useTerminalViewStore.getState().stations.find((s) => s.id === wb.id);
    useTerminalViewStore.getState().add(station?.workspaceId ?? useWorkspaceStore.getState().activeWorkspaceId, { cwd: wt.path });
  };

  const worktreeMenu = (event: React.MouseEvent, wt: Worktree) => menu.open(event, [
    { label: t("Abrir una terminal en él"), icon: <SquareTerminal size={14} />, run: () => openInTerminal(wt) },
    { label: t("Abrir en un espacio nuevo"), icon: <Layers size={14} />, run: () => useWorkspaceStore.getState().createWorkspace(wt.branch, wt.path, "git") },
    { label: t("Crear un pull request"), icon: <GitPullRequestCreate size={14} />, run: () => setPrFor(wt) },
    { separator: true, label: "s" },
    { label: t("Eliminar el worktree"), icon: <Trash2 size={14} />, danger: true, run: () => dialogs.confirm({
      title: t("¿Eliminar el worktree {branch}?", { branch: wt.branch }), body: t("Se borra su carpeta. La rama se conserva si tiene trabajo sin fusionar."), confirm: t("Eliminar"), danger: true,
      run: async () => {
        try {
          let note: string;
          try { note = await gitWorktreeRemove(repo, wt.path, wt.branch, false); } catch { note = await gitWorktreeRemove(repo, wt.path, null, true); }
          wb.notify(note, "done");
        } catch (err) { wb.notify(errorText(err), "error"); }
        await loadWorktrees();
        onChanged();
      },
    }) },
  ]);

  const local = refs?.local ?? [];
  const remote = refs?.remote ?? [];
  const tags = refs?.tags ?? [];
  const agentTrees = worktrees.slice(1);

  return <div className="wb-branches">
    <section className="wb-git-section">
      <div className="wb-section-head is-static">
        <span>{t("Worktrees de agentes")}</span><span className="wb-count">{agentTrees.length}</span><span className="wb-grow" />
        <WbButton label={t("Nuevo worktree")} onClick={newWorktree}><Plus size={13} /></WbButton>
      </div>
      {overlaps.length > 0 && <div className="wb-overlaps" role="alert">
        <p><AlertTriangle size={13} />{t(overlaps.length === 1 ? "1 archivo lo están cambiando varios a la vez: chocará al fusionar." : "{n} archivos los están cambiando varios a la vez: chocarán al fusionar.", { n: overlaps.length })}</p>
        <ul>{overlaps.slice(0, 8).map((o) => <li key={o.path}><code>{o.path}</code><small>{o.owners.join(" · ")}</small></li>)}</ul>
      </div>}
      {!agentTrees.length && <p className="wb-hint">{t("Cada agente puede trabajar en su propia rama y carpeta. Crea uno aquí o al lanzar un agente.")}</p>}
      {agentTrees.map((wt) => {
        const st = stats[wt.path];
        const clashes = overlaps.filter((o) => o.owners.includes(wt.branch)).length;
        return <div key={wt.path} className="wb-worktree" onContextMenu={(e) => worktreeMenu(e, wt)}>
          <div className="wb-worktree-main">
            <span className="wb-worktree-branch"><GitBranch size={13} />{wt.branch}</span>
            <small title={wt.path}>{wt.path}</small>
            {st && <span className="wb-worktree-stats">
              <span>{t(st.ahead === 1 ? "{n} commit" : "{n} commits", { n: st.ahead })}</span>
              <span className="is-added">+{st.insertions}</span><span className="is-removed">−{st.deletions}</span>
              {st.dirty > 0 && <span className="is-warn">{t("{n} sin commit", { n: st.dirty })}</span>}
              {clashes > 0 && <span className="is-warn"><AlertTriangle size={11} />{t(clashes === 1 ? "1 choque" : "{n} choques", { n: clashes })}</span>}
            </span>}
          </div>
          <div className="wb-worktree-actions">
            <WbButton label={t("Ver lo que añade")} active={review?.branch === wt.branch} onClick={async () => {
              if (review?.branch === wt.branch) { setReview(null); return; }
              try { setReview({ branch: wt.branch, diff: await gitBranchDiff(repo, wt.branch) }); } catch (err) { wb.notify(errorText(err), "error"); }
            }}><Eye size={13} /></WbButton>
            <WbButton label={t("Fusionar en {branch}", { branch: git.branch })} disabled={!!st && st.ahead === 0} onClick={() => dialogs.confirm({
              title: t("¿Fusionar {from} en {to}?", { from: wt.branch, to: git.branch }), body: t("Si hay conflictos, la fusión se deshace y no se toca nada."), confirm: t("Fusionar"),
              run: async () => { try { await gitMergeBranch(repo, wt.branch); wb.notify(t("{from} fusionada en {to}", { from: wt.branch, to: git.branch }), "done"); } catch (err) { wb.notify(errorText(err), "error"); } onChanged(); void loadWorktrees(); },
            })}><GitMerge size={13} /></WbButton>
            <WbButton label={t("Crear un pull request")} disabled={!git.remotes.length} onClick={() => setPrFor(wt)}><GitPullRequestCreate size={13} /></WbButton>
            <WbButton label={t("Más")} onClick={(e) => worktreeMenu(e, wt)}><MoreHorizontal size={13} /></WbButton>
          </div>
        </div>;
      })}
    </section>
    {review && <div className="wb-inline-diff">
      <div className="wb-diff-title"><Eye size={13} /><span>{t("Lo que añade {branch}", { branch: review.branch })}</span><span className="wb-grow" /><WbButton label={t("Cerrar")} onClick={() => setReview(null)}><X size={13} /></WbButton></div>
      <DiffView diff={review.diff} showFiles empty={t("Esta rama no añade cambios respecto a la actual.")} />
    </div>}
    {prFor && <CreatePullRequest from={prFor.path} branch={prFor.branch} base={git.branch} onClose={() => setPrFor(null)} />}

    <section className="wb-git-section">
      <div className="wb-section-head is-static"><span>{t("Ramas locales")}</span><span className="wb-count">{local.length}</span><span className="wb-grow" />
        <WbButton label={t("Nueva rama")} onClick={() => dialogs.prompt({ title: t("Nueva rama"), label: t("Se crea desde {from} y pasas a ella", { from: git.branch }), placeholder: "feature/nombre", confirm: t("Crear"), run: (name) => run({ op: "branchCreate", name, start: null, checkout: true }, t("Ahora estás en {branch}", { branch: name })) })}><Plus size={13} /></WbButton>
      </div>
      {local.map((b) => <div key={b.name} className={`wb-branch-row${b.current ? " is-current" : ""}`} onDoubleClick={() => !b.current && void run({ op: "checkout", target: b.name }, t("Ahora estás en {branch}", { branch: b.name }))} onContextMenu={(e) => branchMenu(e, b)}>
        <GitBranch size={13} />
        <span className="wb-branch-name">{b.name}<small>{b.subject} · {relativeTime(b.timestamp * 1000)}</small></span>
        {b.upstream && !b.gone && (b.ahead > 0 || b.behind > 0) && <span className="wb-sync is-small"><span className={b.ahead ? "is-on" : ""}><ArrowUp size={11} />{b.ahead}</span><span className={b.behind ? "is-on" : ""}><ArrowDown size={11} />{b.behind}</span></span>}
        {b.gone && <span className="wb-tagline">{t("remota borrada")}</span>}
        <WbButton label={t("Más")} onClick={(e) => branchMenu(e, b)}><MoreHorizontal size={13} /></WbButton>
      </div>)}
    </section>

    <section className="wb-git-section">
      <div className="wb-section-head" onClick={() => setShowRemote(!showRemote)}><ChevronRight size={12} className={`wb-caret-icon${showRemote ? " is-open" : ""}`} /><span>{t("Ramas remotas")}</span><span className="wb-count">{remote.length}</span></div>
      {showRemote && remote.map((b) => <div key={b.name} className="wb-branch-row" onDoubleClick={() => void run({ op: "checkoutRemote", remoteBranch: b.name }, t("Ahora estás en {branch}", { branch: b.name.split("/").slice(1).join("/") }))}>
        <GitBranch size={13} /><span className="wb-branch-name">{b.name}<small>{b.subject} · {relativeTime(b.timestamp * 1000)}</small></span>
        <button type="button" className="wb-mini" onClick={() => void run({ op: "checkoutRemote", remoteBranch: b.name }, t("Ahora estás en {branch}", { branch: b.name.split("/").slice(1).join("/") }))}>{t("Usar")}</button>
      </div>)}
    </section>

    <section className="wb-git-section">
      <div className="wb-section-head" onClick={() => setShowTags(!showTags)}><ChevronRight size={12} className={`wb-caret-icon${showTags ? " is-open" : ""}`} /><span>{t("Etiquetas")}</span><span className="wb-count">{tags.length}</span></div>
      {showTags && tags.map((tag) => <div key={tag.name} className="wb-branch-row">
        <Tag size={13} /><span className="wb-branch-name">{tag.name}<small>{tag.subject}</small></span>
        <WbButton label={t("Subir la etiqueta")} disabled={!git.remotes.length} onClick={() => void run({ op: "pushTag", name: tag.name }, t("Etiqueta subida"))}><ArrowUp size={13} /></WbButton>
        <WbButton label={t("Eliminar la etiqueta")} onClick={() => dialogs.confirm({ title: t("¿Eliminar la etiqueta {name}?", { name: tag.name }), body: t("Solo se borra en tu copia local."), confirm: t("Eliminar"), danger: true, run: () => run({ op: "tagDelete", name: tag.name }, t("Etiqueta eliminada")) })}><Trash2 size={13} /></WbButton>
      </div>)}
    </section>
    {menu.element}
    {dialogs.element}
  </div>;
}
