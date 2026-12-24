import { useEffect, useMemo, useState } from "react";
import { Copy, GitBranchPlus, GitCommitHorizontal, GitFork, Search, Tag, Undo2, X, Cherry, LocateFixed } from "lucide-react";
import { t } from "../../lib/i18n";
import { errorText, gitAction, gitCommitDetails, gitCommitDiff, gitLogGraph, type CommitDetails, type GraphCommit, type Refs } from "../../lib/workbench/api";
import { graphRows, type GraphRow } from "../../lib/workbench/graph";
import { useWorkbench } from "./WorkbenchContext";
import { DiffView } from "./DiffView";
import { joinPath, relativeTime } from "./format";
import { Spinner, statusTone, useContextMenu, useDialogs, WbButton } from "./ui";

const PAGE = 150;
const LANE = 12;
const ROW = 28;
const COLORS = ["var(--wb-lane-0)", "var(--wb-lane-1)", "var(--wb-lane-2)", "var(--wb-lane-3)", "var(--wb-lane-4)", "var(--wb-lane-5)", "var(--wb-lane-6)", "var(--wb-lane-7)"];

function Graph({ row, width, head }: { row: GraphRow; width: number; head: boolean }) {
  const x = (lane: number) => LANE / 2 + lane * LANE + 2;
  const mid = ROW / 2;
  const curve = (x1: number, y1: number, x2: number, y2: number) => x1 === x2 ? `M${x1} ${y1}L${x2} ${y2}` : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2},${x2} ${(y1 + y2) / 2},${x2} ${y2}`;
  return <svg className="wb-graph" width={width * LANE + 4} height={ROW} aria-hidden>
    {row.top.map((s, i) => <path key={`t${i}`} d={curve(x(s.from), 0, x(s.to), mid)} stroke={COLORS[s.lane % COLORS.length]} />)}
    {row.bottom.map((s, i) => <path key={`b${i}`} d={curve(x(s.from), mid, x(s.to), ROW)} stroke={COLORS[s.lane % COLORS.length]} />)}
    <circle cx={x(row.lane)} cy={mid} r={head ? 4.5 : 3.5} fill={head ? "var(--background)" : COLORS[row.lane % COLORS.length]} stroke={COLORS[row.lane % COLORS.length]} strokeWidth={head ? 2.5 : 0} />
  </svg>;
}

function RefChips({ refs, current }: { refs: string[]; current: string }) {
  return <>{refs.map((ref) => {
    const name = ref.replace(/^HEAD -> /, "");
    const isTag = name.startsWith("tag: ");
    const isHead = ref.startsWith("HEAD -> ") || (name === current);
    if (name === "HEAD") return null;
    return <span key={ref} className={`wb-ref${isTag ? " is-tag" : name.includes("/") ? " is-remote" : ""}${isHead ? " is-head" : ""}`}>{isTag ? name.slice(5) : name}</span>;
  })}</>;
}

export function GitHistory({ refs }: { refs: Refs | null }) {
  const wb = useWorkbench();
  const git = wb.git!;
  const repo = git.root;
  const [commits, setCommits] = useState<GraphCommit[]>([]);
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [allBranches, setAllBranches] = useState(true);
  const [open, setOpen] = useState<string | null>(null);
  const [details, setDetails] = useState<CommitDetails | null>(null);
  const [fileDiff, setFileDiff] = useState<{ path: string; diff: string } | null>(null);
  const menu = useContextMenu();
  const dialogs = useDialogs();

  const load = async (skip: number) => {
    setLoading(true);
    try {
      const page = await gitLogGraph(repo, { limit: PAGE, skip, all: allBranches });
      setCommits((prev) => skip ? [...prev, ...page] : page);
      setMore(page.length === PAGE);
    } catch (err) { wb.notify(errorText(err), "error"); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(0); }, [repo, git.head, allBranches, refs?.local.length, refs?.tags.length]);

  useEffect(() => {
    setDetails(null); setFileDiff(null);
    if (!open) return;
    let alive = true;
    gitCommitDetails(repo, open).then((d) => { if (alive) setDetails(d); }).catch((err) => wb.notify(errorText(err), "error"));
    return () => { alive = false; };
  }, [open, repo]);

  const rows = useMemo(() => graphRows(commits), [commits]);
  const width = useMemo(() => Math.min(10, Math.max(1, ...rows.map((r) => r.width))), [rows]);
  const query = filter.trim().toLowerCase();
  const visible = useMemo(() => commits.map((c, i) => ({ c, row: rows[i] })).filter(({ c }) => !query || c.subject.toLowerCase().includes(query) || c.author.toLowerCase().includes(query) || c.hash.startsWith(query) || c.refs.some((r) => r.toLowerCase().includes(query))), [commits, rows, query]);
  const headHash = commits.find((c) => c.refs.some((r) => r.startsWith("HEAD")))?.hash;

  const run = async (action: Parameters<typeof gitAction>[1], done: string) => {
    try { await gitAction(repo, action); wb.notify(done, "done"); }
    catch (err) { wb.notify(errorText(err), "error"); }
    finally { wb.refreshGit(); void load(0); }
  };

  const commitMenu = (event: React.MouseEvent, c: GraphCommit) => menu.open(event, [
    { label: t("Copiar hash"), icon: <Copy size={14} />, run: () => void navigator.clipboard.writeText(c.hash).then(() => wb.notify(t("Hash copiado"), "done")) },
    { label: t("Crear una rama aquí…"), icon: <GitBranchPlus size={14} />, run: () => dialogs.prompt({ title: t("Nueva rama"), label: t("Desde {commit}", { commit: `${c.short} ${c.subject}` }), placeholder: "feature/nombre", confirm: t("Crear y cambiar"), run: (name) => run({ op: "branchCreate", name, start: c.hash, checkout: true }, t("Ahora estás en {branch}", { branch: name })) }) },
    { label: t("Crear una etiqueta aquí…"), icon: <Tag size={14} />, run: () => dialogs.prompt({ title: t("Nueva etiqueta"), label: `${c.short} ${c.subject}`, placeholder: "v1.0.0", confirm: t("Crear"), run: (name) => run({ op: "tagCreate", name, target: c.hash, message: null }, t("Etiqueta {name} creada", { name })) }) },
    { separator: true, label: "s" },
    { label: t("Traer este commit a {branch} (cherry-pick)", { branch: git.branch }), icon: <Cherry size={14} />, run: () => void run({ op: "cherryPick", hash: c.hash }, t("Commit aplicado")) },
    { label: t("Deshacer este commit con otro (revert)"), icon: <Undo2 size={14} />, run: () => dialogs.confirm({ title: t("¿Revertir «{subject}»?", { subject: c.subject }), body: t("Se crea un commit nuevo que deshace sus cambios. La historia no se reescribe."), confirm: t("Revertir"), run: () => run({ op: "revert", hash: c.hash }, t("Commit revertido")) }) },
    { label: t("Ir a este commit (sin rama)"), icon: <LocateFixed size={14} />, run: () => dialogs.confirm({ title: t("¿Ir a {commit}?", { commit: c.short }), body: t("Quedarás sin rama (detached HEAD) mirando ese commit. Vuelve cuando quieras eligiendo una rama."), confirm: t("Ir"), run: () => run({ op: "checkout", target: c.hash }, t("Ahora estás en {branch}", { branch: c.short })) }) },
  ]);

  return <div className="wb-history">
    <div className="wb-toolbar">
      <div className="wb-search-mini"><Search size={13} /><input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("Filtrar por mensaje, autor o hash")} aria-label={t("Filtrar commits")} /></div>
      <WbButton label={allBranches ? t("Solo la rama actual") : t("Todas las ramas")} active={allBranches} onClick={() => setAllBranches(!allBranches)}><GitFork size={14} /></WbButton>
    </div>
    <div className="wb-commits" role="list">
      {visible.map(({ c, row }) => <div key={c.hash} role="listitem">
        <div className={`wb-commit-row${open === c.hash ? " is-open" : ""}`} onClick={() => setOpen(open === c.hash ? null : c.hash)} onContextMenu={(e) => commitMenu(e, c)} title={`${c.hash}\n${c.author} <${c.email}>`}>
          {!query && row && <Graph row={row} width={width} head={c.hash === headHash} />}
          {query && <GitCommitHorizontal size={14} className="wb-commit-icon" />}
          <span className="wb-commit-text">
            <span className="wb-commit-subject"><RefChips refs={c.refs} current={git.branch} />{c.subject}</span>
            <small>{c.author} · {relativeTime(c.timestamp * 1000)} · <code>{c.short}</code></small>
          </span>
        </div>
        {open === c.hash && <div className="wb-commit-details">
          {!details ? <p className="wb-empty"><Spinner /></p> : <>
            {details.message.includes("\n") && <pre className="wb-commit-body">{details.message.split("\n").slice(1).join("\n").trim()}</pre>}
            <div className="wb-commit-actions">
              <button type="button" className="wb-mini" onClick={(e) => commitMenu(e, c)}>{t("Acciones…")}</button>
              <span>{t(details.files.length === 1 ? "{n} archivo" : "{n} archivos", { n: details.files.length })}</span>
            </div>
            <ul className="wb-commit-files">
              {details.files.map((f) => <li key={f.path}>
                <button type="button" className={fileDiff?.path === f.path ? "is-open" : ""} onClick={async () => {
                  if (fileDiff?.path === f.path) { setFileDiff(null); return; }
                  try { setFileDiff({ path: f.path, diff: await gitCommitDiff(repo, c.hash, f.path) }); } catch (err) { wb.notify(errorText(err), "error"); }
                }}>
                  <span className={`wb-git-letter ${statusTone(f.status)}`}>{f.status}</span>
                  <span className="wb-commit-file">{f.path}</span>
                  {f.added !== null && <><span className="is-added">+{f.added}</span><span className="is-removed">−{f.removed}</span></>}
                </button>
                {fileDiff?.path === f.path && <div className="wb-inline-diff">
                  <div className="wb-diff-title"><span>{f.path}</span><span className="wb-grow" />
                    <WbButton label={t("Abrir el archivo")} onClick={() => wb.open(joinPath(repo, f.path))}><GitCommitHorizontal size={13} /></WbButton>
                    <WbButton label={t("Cerrar")} onClick={() => setFileDiff(null)}><X size={13} /></WbButton>
                  </div>
                  <DiffView diff={fileDiff.diff} onOpenLine={(path, line) => wb.open(joinPath(repo, path), { line })} />
                </div>}
              </li>)}
            </ul>
          </>}
        </div>}
      </div>)}
      {!commits.length && !loading && <p className="wb-empty">{t("Aún no hay commits")}</p>}
      {loading && <p className="wb-empty"><Spinner /></p>}
      {more && !loading && commits.length > 0 && !query && <button type="button" className="wb-more" onClick={() => void load(commits.length)}>{t("Cargar más")}</button>}
    </div>
    {menu.element}
    {dialogs.element}
  </div>;
}
