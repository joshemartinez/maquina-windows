import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Bot, Check, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, CloudUpload, Eye, File as FileIcon, Minus, Plus, ShieldAlert, Sparkles, Undo2, X } from "lucide-react";
import { t } from "../../lib/i18n";
import { getGitFileDiff, gitStageAll, gitStageFile, gitUnstageFile } from "../../lib/tauriBridge";
import { errorText, gitAction, gitApplyPatch, gitCommitDetails, gitLogGraph, gitPrecommitScan, type Finding, type StatusEntry } from "../../lib/workbench/api";
import { hunkPatch, linesPatch } from "../../lib/workbench/diff";
import { commitMessageFor } from "../../lib/workbench/aiText";
import { useWorkbench } from "./WorkbenchContext";
import { DiffView, type DiffAction } from "./DiffView";
import { joinPath } from "./format";
import { Spinner, statusTone, useDialogs, WbButton } from "./ui";

type Selected = { path: string; staged: boolean } | null;
const PAGE_SIZE = 100;

const FINDING_LABEL: Record<Finding["kind"], string> = {
  secret: "Posible secreto",
  debug: "Código de depuración",
  conflict: "Marcador de conflicto",
  large: "Archivo muy grande",
  env: "Archivo .env",
};

export function GitChanges() {
  const wb = useWorkbench();
  const git = wb.git!;
  const repo = git.root;
  const [selected, setSelected] = useState<Selected>(null);
  const [diff, setDiff] = useState<string>("");
  const [diffError, setDiffError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [writing, setWriting] = useState(false);
  const [findings, setFindings] = useState<{ list: Finding[]; push: boolean } | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [pages, setPages] = useState<Record<string, number>>({});
  const dialogs = useDialogs();
  const messageRef = useRef<HTMLTextAreaElement>(null);

  const { conflicts, staged, unstaged } = useMemo(() => {
    const conflicts: StatusEntry[] = [], staged: StatusEntry[] = [], unstaged: StatusEntry[] = [];
    for (const file of git.files) {
      if (file.conflicted) conflicts.push(file);
      else {
        if (file.staged) staged.push(file);
        if (file.unstaged) unstaged.push(file);
      }
    }
    return { conflicts, staged, unstaged };
  }, [git.files]);

  useEffect(() => {
    setPages((previous) => {
      const next = { ...previous };
      for (const [id, count] of [["conflicts", conflicts.length], ["staged", staged.length], ["unstaged", unstaged.length]] as const) {
        if (id in next) next[id] = Math.min(next[id], Math.max(0, Math.ceil(count / PAGE_SIZE) - 1));
      }
      return Object.keys(next).some((id) => next[id] !== previous[id]) ? next : previous;
    });
  }, [conflicts.length, staged.length, unstaged.length]);

  // keep the diff of the selected file in step with git
  useEffect(() => {
    if (!selected) return;
    const still = git.files.find((f) => f.path === selected.path && (selected.staged ? f.staged : f.unstaged));
    if (!still) { setSelected(null); setDiff(""); return; }
    let cancelled = false;
    setDiff("");
    setDiffError(null);
    void getGitFileDiff(repo, selected.path, selected.staged).then((value) => {
      if (!cancelled) setDiff(value);
    }).catch((err) => { if (!cancelled) setDiffError(errorText(err)); });
    return () => { cancelled = true; };
  }, [repo, git, selected?.path, selected?.staged]);

  const act = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try { await work(); if (done) wb.notify(done, "done"); }
    catch (err) { wb.notify(errorText(err), "error"); }
    finally { setBusy(false); wb.refreshGit(); }
  };

  const discard = (files: StatusEntry[]) => dialogs.confirm({
    title: files.length === 1 ? t("¿Descartar los cambios de «{name}»?", { name: files[0].path }) : t("¿Descartar los cambios de {n} archivos?", { n: files.length }),
    body: t("Se pierden los cambios sin preparar; los archivos nuevos se borran. No se puede deshacer."),
    confirm: t("Descartar"), danger: true,
    run: () => act(async () => {
      const tracked = files.filter((f) => !f.untracked).map((f) => f.path);
      const fresh = files.filter((f) => f.untracked).map((f) => f.path);
      if (tracked.length) await gitAction(repo, { op: "discard", paths: tracked });
      if (fresh.length) await gitAction(repo, { op: "clean", paths: fresh });
    }, t("Cambios descartados")),
  });

  // ---------- hunks and lines ----------
  const hunkActions = (file: Parameters<typeof hunkPatch>[0], hunk: Parameters<typeof hunkPatch>[1]): DiffAction[] => {
    if (!selected) return [];
    const entry = git.files.find((f) => f.path === selected.path);
    if (entry?.untracked) return [];
    const patch = hunkPatch(file, hunk);
    if (selected.staged) return [{ label: t("Quitar"), icon: <Minus size={12} />, run: () => act(() => gitApplyPatch(repo, patch, true, true)) }];
    return [
      { label: t("Preparar"), icon: <Plus size={12} />, run: () => act(() => gitApplyPatch(repo, patch, true, false)) },
      { label: t("Descartar"), icon: <Undo2 size={12} />, danger: true, run: () => dialogs.confirm({
        title: t("¿Descartar este bloque?"), body: t("Esas líneas vuelven a como están en el último commit."), confirm: t("Descartar"), danger: true,
        run: () => act(() => gitApplyPatch(repo, patch, false, true)),
      }) },
    ];
  };
  const lineActions = (file: Parameters<typeof hunkPatch>[0], hunk: Parameters<typeof hunkPatch>[1], picked: Set<number>, clear: () => void): DiffAction[] => {
    if (!selected) return [];
    const entry = git.files.find((f) => f.path === selected.path);
    if (entry?.untracked) return [];
    const apply = (cached: boolean, reverse: boolean) => async () => {
      const patch = linesPatch(file, hunk, picked, reverse);
      if (!patch) return;
      await act(() => gitApplyPatch(repo, patch, cached, reverse));
      clear();
    };
    if (selected.staged) return [{ label: t("Quitar líneas"), icon: <Minus size={12} />, run: apply(true, true) }];
    return [
      { label: t("Preparar líneas"), icon: <Plus size={12} />, run: apply(true, false) },
      { label: t("Descartar líneas"), icon: <Undo2 size={12} />, danger: true, run: apply(false, true) },
    ];
  };

  // ---------- committing ----------
  const nothingStaged = staged.length === 0;
  const canCommit = !busy && !!message.trim() && (staged.length > 0 || unstaged.length > 0 || amend) && !conflicts.length;

  const commit = async (push: boolean, skipChecks = false) => {
    if (!message.trim()) { messageRef.current?.focus(); return; }
    setBusy(true);
    try {
      if (nothingStaged && !amend) await gitStageAll(repo);
      if (!skipChecks) {
        const found = await gitPrecommitScan(repo);
        if (found.length) { setFindings({ list: found, push }); return; }
      }
      setFindings(null);
      await gitAction(repo, { op: "commit", message: message.trim(), amend });
      setMessage("");
      setAmend(false);
      wb.notify(amend ? t("Commit corregido") : t("Commit creado"), "done");
      if (push) await gitAction(repo, { op: "push", setUpstream: !git.upstream, forceWithLease: amend && !!git.upstream });
      if (push) wb.notify(t("Commit creado y subido"), "done");
    } catch (err) {
      wb.notify(errorText(err), "error");
    } finally {
      setBusy(false);
      wb.refreshGit();
    }
  };

  const toggleAmend = async () => {
    const next = !amend;
    setAmend(next);
    if (next && !message.trim()) {
      try { setMessage((await gitCommitDetails(repo, "HEAD")).message); } catch { /* no commits */ }
    }
  };

  const writeMessage = async () => {
    setWriting(true);
    try {
      let text = await getGitFileDiff(repo, undefined, true);
      if (!text.trim()) text = await getGitFileDiff(repo, undefined, false);
      if (!text.trim()) { wb.notify(t("No hay cambios para describir"), "info"); return; }
      const recent = (await gitLogGraph(repo, { limit: 10, all: false })).map((c) => c.subject);
      setMessage(await commitMessageFor(text, recent));
      messageRef.current?.focus();
    } catch (err) {
      wb.notify(errorText(err), "error");
    } finally {
      setWriting(false);
    }
  };

  const askAgentToResolve = (file: StatusEntry) => wb.sendToAgent(t("Hay un conflicto de git en {file}. Resuélvelo combinando los dos lados según la intención de cada uno, quita los marcadores <<<<<<< ======= >>>>>>> y márcalo con git add. No toques otros archivos.", { file: file.path }));

  const section = (id: string, title: string, files: StatusEntry[], kind: "conflict" | "staged" | "unstaged") => {
    if (!files.length) return null;
    const isCollapsed = collapsed.has(id);
    const lastPage = Math.ceil(files.length / PAGE_SIZE) - 1;
    const page = Math.min(pages[id] ?? 0, lastPage);
    const start = page * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, files.length);
    const go = (next: number) => setPages((previous) => ({ ...previous, [id]: next }));
    return <section className="wb-git-section">
      <div className="wb-section-head" onClick={() => setCollapsed((c) => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n; })}>
        <ChevronRight size={12} className={`wb-caret-icon${isCollapsed ? "" : " is-open"}`} />
        <span>{title}</span><span className="wb-count">{files.length}</span>
        <span className="wb-grow" />
        {kind === "staged" && <WbButton label={t("Quitar todo de la preparación")} disabled={busy} onClick={(e) => { e.stopPropagation(); void act(async () => { for (const f of files) await gitUnstageFile(repo, f.path); }); }}><Minus size={13} /></WbButton>}
        {kind === "unstaged" && <>
          <WbButton label={t("Descartar todo")} disabled={busy} onClick={(e) => { e.stopPropagation(); discard(files); }}><Undo2 size={13} /></WbButton>
          <WbButton label={t("Preparar todo")} disabled={busy} onClick={(e) => { e.stopPropagation(); void act(() => gitStageAll(repo)); }}><Plus size={13} /></WbButton>
        </>}
      </div>
      {!isCollapsed && lastPage > 0 && <div className="wb-change-pages">
        <span aria-live="polite">{t("{from}–{to} de {total}", { from: start + 1, to: end, total: files.length })}</span>
        <WbButton label={t("Primera página")} disabled={page === 0} onClick={() => go(0)}><ChevronsLeft size={13} /></WbButton>
        <WbButton label={t("Página anterior")} disabled={page === 0} onClick={() => go(page - 1)}><ChevronLeft size={13} /></WbButton>
        <WbButton label={t("Página siguiente")} disabled={page === lastPage} onClick={() => go(page + 1)}><ChevronRight size={13} /></WbButton>
        <WbButton label={t("Última página")} disabled={page === lastPage} onClick={() => go(lastPage)}><ChevronsRight size={13} /></WbButton>
      </div>}
      {!isCollapsed && files.slice(start, end).map((file) => {
        const letter = file.conflicted ? "U" : file.untracked ? "U" : kind === "staged" ? file.index : file.worktree;
        const tone = file.conflicted ? "is-conflict" : file.untracked ? "is-added" : statusTone(letter);
        const isSel = selected?.path === file.path && selected.staged === (kind === "staged");
        const slash = file.path.lastIndexOf("/");
        return <div key={`${kind}:${file.path}`} className={`wb-change${isSel ? " is-selected" : ""}`}
          onClick={() => kind !== "conflict" && setSelected(isSel ? null : { path: file.path, staged: kind === "staged" })}
          onDoubleClick={() => wb.open(joinPath(repo, file.path))}>
          <span className="wb-change-name"><span>{file.path.slice(slash + 1)}</span><small>{slash >= 0 ? file.path.slice(0, slash) : ""}</small></span>
          <span className="wb-change-actions">
            <WbButton label={t("Abrir el archivo")} onClick={(e) => { e.stopPropagation(); wb.open(joinPath(repo, file.path)); }}><FileIcon size={13} /></WbButton>
            {kind === "conflict" && <>
              <button type="button" className="wb-mini" onClick={(e) => { e.stopPropagation(); void act(() => gitAction(repo, { op: "takeSide", path: file.path, theirs: false }), t("Te quedas con tu versión")); }}>{t("Mía")}</button>
              <button type="button" className="wb-mini" onClick={(e) => { e.stopPropagation(); void act(() => gitAction(repo, { op: "takeSide", path: file.path, theirs: true }), t("Te quedas con la otra versión")); }}>{t("Suya")}</button>
              <WbButton label={t("Pedir a un agente que lo resuelva")} onClick={(e) => { e.stopPropagation(); askAgentToResolve(file); }}><Bot size={13} /></WbButton>
              <WbButton label={t("Marcar como resuelto")} onClick={(e) => { e.stopPropagation(); void act(() => gitAction(repo, { op: "markResolved", paths: [file.path] })); }}><Check size={13} /></WbButton>
            </>}
            {kind === "staged" && <WbButton label={t("Quitar de la preparación")} disabled={busy} onClick={(e) => { e.stopPropagation(); void act(() => gitUnstageFile(repo, file.path)); }}><Minus size={13} /></WbButton>}
            {kind === "unstaged" && <>
              <WbButton label={t("Descartar cambios")} disabled={busy} onClick={(e) => { e.stopPropagation(); discard([file]); }}><Undo2 size={13} /></WbButton>
              <WbButton label={t("Preparar")} disabled={busy} onClick={(e) => { e.stopPropagation(); void act(() => gitStageFile(repo, file.path)); }}><Plus size={13} /></WbButton>
            </>}
          </span>
          <span className={`wb-git-letter ${tone}`} title={file.origPath ? t("Renombrado desde {path}", { path: file.origPath }) : undefined}>{letter.trim() || "M"}</span>
        </div>;
      })}
    </section>;
  };

  const findingsByKind = useMemo(() => {
    const groups = new Map<Finding["kind"], Finding[]>();
    for (const f of findings?.list ?? []) groups.set(f.kind, [...(groups.get(f.kind) ?? []), f]);
    return groups;
  }, [findings]);

  return <div className="wb-changes">
    <div className="wb-commit">
      <textarea ref={messageRef} value={message} rows={Math.min(6, Math.max(2, message.split("\n").length))} spellCheck={false}
        placeholder={nothingStaged && unstaged.length ? t("Mensaje del commit (se incluirán todos los cambios)") : t("Mensaje del commit")}
        aria-label={t("Mensaje del commit")}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (canCommit) void commit(e.shiftKey); } }} />
      <div className="wb-commit-row">
        <WbButton label={t("Escribir el mensaje con IA")} disabled={writing || !git.files.length} onClick={() => void writeMessage()}>{writing ? <Spinner size={13} /> : <Sparkles size={14} />}</WbButton>
        <label className="wb-check"><input type="checkbox" checked={amend} onChange={() => void toggleAmend()} disabled={!git.hasCommits} />{t("Corregir el último")}</label>
        <span className="wb-grow" />
        <button type="button" className="wb-commit-btn" disabled={!canCommit} onClick={() => void commit(false)} title={t("Ctrl+Enter")}>
          <Check size={14} />{amend ? t("Corregir commit") : nothingStaged && unstaged.length ? t("Commit de todo") : t("Commit")}
        </button>
        <WbButton label={t("Commit y subir (Ctrl+Mayús+Enter)")} disabled={!canCommit || !git.remotes.length} onClick={() => void commit(true)}><CloudUpload size={14} /></WbButton>
      </div>
      {conflicts.length > 0 && <p className="wb-hint is-warn"><AlertTriangle size={13} />{t("Resuelve los conflictos antes de hacer commit.")}</p>}
    </div>
    {findings && <div className="wb-findings" role="alertdialog" aria-label={t("Revisión antes del commit")}>
      <p className="wb-findings-title"><ShieldAlert size={15} />{t("Antes de hacer commit, revisa esto:")}</p>
      {[...findingsByKind].map(([kind, list]) => <div key={kind} className={`wb-finding-group is-${kind}`}>
        <strong>{t(FINDING_LABEL[kind])} ({list.length})</strong>
        {list.slice(0, 6).map((f, i) => <button key={i} type="button" onClick={() => wb.open(joinPath(repo, f.path), f.line ? { line: f.line } : undefined)}>
          <span>{f.path}{f.line ? `:${f.line}` : ""}</span>{f.text && <small>{f.text}</small>}
        </button>)}
        {list.length > 6 && <small>{t("y {n} más", { n: list.length - 6 })}</small>}
      </div>)}
      <div className="wb-findings-actions">
        <button type="button" onClick={() => setFindings(null)}><X size={13} />{t("Cancelar")}</button>
        <button type="button" className="is-danger" onClick={() => void commit(findings.push, true)}>{t("Hacer commit igualmente")}</button>
      </div>
    </div>}
    <div className="wb-change-lists">
      {!git.files.length && <div className="wb-empty-state"><Check size={22} /><p>{t("Sin cambios pendientes")}</p><small>{git.upstream ? t("Al día con {upstream}", { upstream: git.upstream }) : ""}</small></div>}
      {section("conflicts", t("Conflictos"), conflicts, "conflict")}
      {section("staged", t("Preparados"), staged, "staged")}
      {section("unstaged", t("Cambios"), unstaged, "unstaged")}
    </div>
    {selected && <div className="wb-change-diff">
      <div className="wb-diff-title">
        <Eye size={13} /><span>{selected.path}</span><small>{selected.staged ? t("preparado") : t("sin preparar")}</small>
        <span className="wb-grow" />
        <WbButton label={t("Cerrar")} onClick={() => setSelected(null)}><X size={13} /></WbButton>
      </div>
      {diffError ? <p className="wb-error">{diffError}</p>
        : <DiffView diff={diff} hunkActions={hunkActions} lineActions={lineActions}
          onOpenLine={(path, line) => wb.open(joinPath(repo, path), { line })} />}
    </div>}
    {busy && <div className="wb-busy-line" />}
    {dialogs.element}
  </div>;
}
