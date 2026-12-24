import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, CloudUpload, FolderGit2, GitBranch, GitPullRequest, History, Layers, ListChecks, MoreHorizontal, RefreshCw, Archive, RotateCcw, Undo2 } from "lucide-react";
import { t } from "../../lib/i18n";
import { gitInitRepo } from "../../lib/tauriBridge";
import { errorText, gitAction, gitRefs, type GitAction, type Refs } from "../../lib/workbench/api";
import { useWorkbench } from "./WorkbenchContext";
import { GitChanges } from "./GitChanges";
import { GitHistory } from "./GitHistory";
import { GitBranches } from "./GitBranches";
import { GitStash } from "./GitStash";
import { GitPullRequests } from "./GitPullRequests";
import { Spinner, useContextMenu, useDialogs, WbButton } from "./ui";

type View = "changes" | "history" | "branches" | "stash" | "prs";

const OPERATION: Record<string, string> = {
  merge: "Fusión en curso",
  rebase: "Rebase en curso",
  "cherry-pick": "Cherry-pick en curso",
  revert: "Revert en curso",
};

/** Git for the project: changes and commits, history, branches and worktrees, stash and pull requests. */
export function GitPanel({ active }: { active: boolean }) {
  const wb = useWorkbench();
  const git = wb.git;
  const [view, setView] = useState<View>("changes");
  const [busy, setBusy] = useState<string | null>(null);
  const [refs, setRefs] = useState<Refs | null>(null);
  const menu = useContextMenu();
  const dialogs = useDialogs();
  const repo = git?.root ?? wb.cwd;

  useEffect(() => { if (active) wb.refreshGit(); }, [active]);
  useEffect(() => {
    if (!git?.isRepo) return;
    gitRefs(git.root).then(setRefs).catch(() => setRefs(null));
  }, [git?.root, git?.head, git?.branch]);

  const run = async (label: string, action: GitAction, done?: string) => {
    setBusy(label);
    try {
      await gitAction(repo, action);
      if (done) wb.notify(done, "done");
    } catch (err) {
      wb.notify(errorText(err), "error");
    } finally {
      setBusy(null);
      wb.refreshGit();
    }
  };

  if (!git) return <p className="wb-empty"><Spinner /> {t("Leyendo git…")}</p>;
  if (!git.isRepo) return <div className="wb-empty-state">
    <FolderGit2 size={26} strokeWidth={1.4} />
    <p>{t("Esta carpeta no tiene un repositorio Git")}</p>
    <small>{wb.cwd}</small>
    <button type="button" className="btn-tint wb-cta" onClick={async () => {
      try { await gitInitRepo(wb.cwd); wb.refreshGit(); } catch (err) { wb.notify(errorText(err), "error"); }
    }}>{t("Inicializar repositorio")}</button>
  </div>;

  const hasRemote = git.remotes.length > 0;
  const publish = !git.upstream && hasRemote && !git.detached && git.hasCommits;

  const branchMenu = (event: React.MouseEvent) => {
    const local = refs?.local ?? [];
    menu.open(event, [
      ...local.slice(0, 12).map((b) => ({ label: b.name, icon: b.current ? <GitBranch size={14} /> : undefined, disabled: b.current, run: () => void run(b.name, { op: "checkout", target: b.name }, t("Ahora estás en {branch}", { branch: b.name })) })),
      ...(local.length > 12 ? [{ label: t("Todas las ramas…"), run: () => setView("branches") }] : []),
      { separator: true, label: "s" },
      { label: t("Nueva rama…"), run: () => dialogs.prompt({
        title: t("Nueva rama"), label: t("Se crea desde {from} y pasas a ella", { from: git.branch }), placeholder: "feature/nombre", confirm: t("Crear"),
        run: (name) => run("branch", { op: "branchCreate", name, start: null, checkout: true }, t("Ahora estás en {branch}", { branch: name })),
      }) },
    ]);
  };

  const moreMenu = (event: React.MouseEvent) => menu.open(event, [
    { label: t("Traer cambios del remoto (fetch)"), icon: <RefreshCw size={14} />, disabled: !hasRemote, run: () => void run("fetch", { op: "fetch" }, t("Remoto actualizado")) },
    { label: t("Traer y combinar (pull)"), icon: <ArrowDown size={14} />, disabled: !git.upstream, run: () => void run("pull", { op: "pull", rebase: false }, t("Rama actualizada")) },
    { label: t("Traer con rebase (pull --rebase)"), icon: <ArrowDown size={14} />, disabled: !git.upstream, run: () => void run("pull", { op: "pull", rebase: true }, t("Rama actualizada")) },
    { label: t("Subir (push)"), icon: <ArrowUp size={14} />, disabled: !git.upstream, run: () => void run("push", { op: "push", setUpstream: false, forceWithLease: false }, t("Cambios subidos")) },
    { label: t("Subir forzando con seguridad"), icon: <ArrowUp size={14} />, disabled: !git.upstream, danger: true, run: () => dialogs.confirm({
      title: t("¿Subir forzando?"), body: t("Reescribe la rama remota con la tuya (--force-with-lease: falla si alguien subió algo que no tienes)."), confirm: t("Subir forzando"), danger: true,
      run: () => run("push", { op: "push", setUpstream: false, forceWithLease: true }, t("Cambios subidos")),
    }) },
    { separator: true, label: "s" },
    { label: t("Guardar cambios aparte (stash)"), icon: <Archive size={14} />, disabled: !git.files.length, run: () => void run("stash", { op: "stashPush", message: null, includeUntracked: true, paths: null }, t("Cambios guardados aparte")) },
    { label: t("Deshacer el último commit"), icon: <Undo2 size={14} />, disabled: !git.hasCommits, run: () => dialogs.confirm({
      title: t("¿Deshacer el último commit?"), body: t("Sus cambios vuelven a quedar preparados; no se pierde nada. Si ya lo subiste, tendrás que subir forzando."), confirm: t("Deshacer commit"),
      run: () => run("undo", { op: "undoLastCommit" }, t("Commit deshecho: sus cambios están preparados")),
    }) },
  ]);

  const views: { id: View; label: string; icon: React.ReactNode; count?: number }[] = [
    { id: "changes", label: t("Cambios"), icon: <ListChecks size={14} />, count: git.files.length || undefined },
    { id: "history", label: t("Historial"), icon: <History size={14} /> },
    { id: "branches", label: t("Ramas"), icon: <GitBranch size={14} /> },
    { id: "stash", label: t("Stash"), icon: <Layers size={14} />, count: git.stashCount || undefined },
    { id: "prs", label: "PR", icon: <GitPullRequest size={14} /> },
  ];

  return <div className="wb-git">
    <div className="wb-git-head">
      <button type="button" className="wb-branch" onClick={branchMenu} title={t("Cambiar de rama")}>
        <GitBranch size={14} /><span>{git.detached ? t("sin rama ({head})", { head: git.head }) : git.branch || "main"}</span><ChevronDown size={12} />
      </button>
      {git.upstream && <span className="wb-sync" title={t("{ahead} por subir, {behind} por traer de {upstream}", { ahead: git.ahead, behind: git.behind, upstream: git.upstream })}>
        <span className={git.ahead ? "is-on" : ""}><ArrowUp size={12} />{git.ahead}</span>
        <span className={git.behind ? "is-on" : ""}><ArrowDown size={12} />{git.behind}</span>
      </span>}
      <span className="wb-grow" />
      {busy && <Spinner />}
      {publish
        ? <button type="button" className="wb-pill" disabled={!!busy} onClick={() => void run("push", { op: "push", setUpstream: true, forceWithLease: false }, t("Rama publicada"))}><CloudUpload size={13} />{t("Publicar rama")}</button>
        : git.upstream && (git.behind > 0 || git.ahead > 0) && <button type="button" className="wb-pill" disabled={!!busy}
          onClick={async () => {
            if (git.behind > 0) await run("pull", { op: "pull", rebase: false });
            if (git.ahead > 0) await run("push", { op: "push", setUpstream: false, forceWithLease: false }, t("Rama sincronizada"));
            else wb.notify(t("Rama sincronizada"), "done");
          }}><RotateCcw size={13} />{t("Sincronizar")}</button>}
      <WbButton label={t("Traer cambios del remoto (fetch)")} disabled={!hasRemote || !!busy} onClick={() => void run("fetch", { op: "fetch" }, t("Remoto actualizado"))}><RefreshCw size={14} /></WbButton>
      <WbButton label={t("Más acciones de git")} onClick={moreMenu}><MoreHorizontal size={14} /></WbButton>
    </div>
    {git.operation && <div className="wb-banner is-warn" role="alert">
      <span>{t(OPERATION[git.operation] ?? git.operation)}: {git.files.some((f) => f.conflicted) ? t("resuelve los conflictos y continúa") : t("todo resuelto, puedes continuar")}</span>
      <button type="button" disabled={git.files.some((f) => f.conflicted) || !!busy} onClick={() => void run("continue", { op: "continue" }, t("Operación terminada"))}>{t("Continuar")}</button>
      <button type="button" disabled={!!busy} onClick={() => dialogs.confirm({ title: t("¿Abortar?"), body: t("Todo vuelve a como estaba antes de empezar."), confirm: t("Abortar"), danger: true, run: () => run("abort", { op: "abort" }, t("Operación abortada")) })}>{t("Abortar")}</button>
    </div>}
    <div className="wb-subtabs" role="tablist">
      {views.map((v) => <button key={v.id} type="button" role="tab" aria-selected={view === v.id} onClick={() => setView(v.id)}>
        {v.icon}<span>{v.label}</span>{v.count ? <span className="wb-count">{v.count}</span> : null}
      </button>)}
    </div>
    <div className="wb-git-body">
      {view === "changes" && <GitChanges key={repo} />}
      {view === "history" && <GitHistory refs={refs} />}
      {view === "branches" && <GitBranches refs={refs} onChanged={() => { wb.refreshGit(); if (git.root) gitRefs(git.root).then(setRefs).catch(() => {}); }} />}
      {view === "stash" && <GitStash />}
      {view === "prs" && <GitPullRequests refs={refs} />}
    </div>
    {menu.element}
    {dialogs.element}
  </div>;
}
