import { useEffect, useState } from "react";
import { CheckCircle2, CircleDot, ExternalLink, GitMerge, GitPullRequest, GitPullRequestCreate, GitPullRequestDraft, MessageSquare, RefreshCw, Sparkles, XCircle, Download } from "lucide-react";
import { t } from "../../lib/i18n";
import { openExternalUrl } from "../../lib/tauriBridge";
import { errorText, ghAction, gitAction, gitLogGraph, type Refs } from "../../lib/workbench/api";
import { pullRequestFor } from "../../lib/workbench/aiText";
import { useWorkbench } from "./WorkbenchContext";
import { relativeTime } from "./format";
import { Spinner, useDialogs, WbButton } from "./ui";
import { Modal, Button } from "../ui/kit";

interface GhStatus { installed: boolean; authenticated: boolean; repo: { nameWithOwner: string; url: string; defaultBranchRef?: { name: string } } | null }
interface Check { name?: string; context?: string; status?: string; conclusion?: string; state?: string }
interface PrSummary {
  number: number; title: string; state: string; isDraft: boolean; headRefName: string; baseRefName: string;
  author: { login: string }; url: string; updatedAt: string; reviewDecision?: string; statusCheckRollup?: Check[]; additions?: number; deletions?: number;
}
interface PrDetail extends PrSummary {
  body: string; comments: { author: { login: string }; body: string; createdAt: string }[];
  reviews: { author: { login: string }; body: string; state: string; submittedAt: string }[];
  changedFiles: number; mergeable: string;
}

function checksState(checks?: Check[]): "ok" | "fail" | "pending" | null {
  if (!checks?.length) return null;
  const outcome = (c: Check) => (c.conclusion || c.state || c.status || "").toUpperCase();
  if (checks.some((c) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(outcome(c)))) return "fail";
  if (checks.every((c) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(outcome(c)))) return "ok";
  return "pending";
}

function ChecksIcon({ checks }: { checks?: Check[] }) {
  const state = checksState(checks);
  if (!state) return null;
  if (state === "ok") return <CheckCircle2 size={13} className="wb-ok" aria-label={t("Comprobaciones correctas")} />;
  if (state === "fail") return <XCircle size={13} className="wb-bad" aria-label={t("Alguna comprobación falló")} />;
  return <CircleDot size={13} className="wb-pending" aria-label={t("Comprobaciones en curso")} />;
}

/** Pull requests of the repository on GitHub, through the `gh` command. */
export function GitPullRequests({ refs }: { refs: Refs | null }) {
  const wb = useWorkbench();
  const git = wb.git!;
  const repo = git.root;
  const [status, setStatus] = useState<GhStatus | null>(null);
  const [list, setList] = useState<PrSummary[] | null>(null);
  const [open, setOpen] = useState<PrDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [comment, setComment] = useState("");
  const dialogs = useDialogs();

  const load = async () => {
    setLoading(true);
    try {
      const s = await ghAction<GhStatus>(repo, { op: "status" });
      setStatus(s);
      if (s.authenticated && s.repo) setList(await ghAction<PrSummary[]>(repo, { op: "prList" }));
    } catch (err) { wb.notify(errorText(err), "error"); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, [repo]);

  const view = async (number: number) => {
    try { setOpen(await ghAction<PrDetail>(repo, { op: "prView", number })); } catch (err) { wb.notify(errorText(err), "error"); }
  };

  if (!status) return <p className="wb-empty"><Spinner /> {t("Preguntando a GitHub…")}</p>;
  if (!status.installed) return <div className="wb-empty-state"><GitPullRequest size={24} strokeWidth={1.4} />
    <p>{t("Para ver y crear pull requests hace falta GitHub CLI (gh)")}</p>
    <button type="button" className="btn-tint wb-cta" onClick={() => void openExternalUrl("https://cli.github.com")}>{t("Descargar gh")}</button>
    <small>{t("Después ejecuta «gh auth login» en una terminal.")}</small>
  </div>;
  if (!status.authenticated) return <div className="wb-empty-state"><GitPullRequest size={24} strokeWidth={1.4} />
    <p>{t("gh no tiene una sesión iniciada")}</p>
    <button type="button" className="btn-tint wb-cta" onClick={() => wb.insertText("gh auth login")}>{t("Escribir «gh auth login» en la terminal")}</button>
  </div>;
  if (!status.repo) return <div className="wb-empty-state"><p>{t("Este repositorio no está en GitHub")}</p></div>;

  const mine = list?.find((pr) => pr.headRefName === git.branch);

  if (open) return <div className="wb-pr-detail">
    <div className="wb-toolbar">
      <button type="button" className="wb-mini" onClick={() => setOpen(null)}>← {t("Volver")}</button>
      <span className="wb-grow" />
      <WbButton label={t("Abrir en GitHub")} onClick={() => void openExternalUrl(open.url)}><ExternalLink size={14} /></WbButton>
    </div>
    <div className="wb-pr-body">
      <h3>{open.isDraft ? <GitPullRequestDraft size={15} /> : <GitPullRequest size={15} />} #{open.number} {open.title}</h3>
      <p className="wb-pr-meta">{open.author.login} · {open.headRefName} → {open.baseRefName} · <span className="is-added">+{open.additions}</span> <span className="is-removed">−{open.deletions}</span> · {t(open.changedFiles === 1 ? "{n} archivo" : "{n} archivos", { n: open.changedFiles })}</p>
      {open.statusCheckRollup && open.statusCheckRollup.length > 0 && <div className="wb-pr-checks">
        {open.statusCheckRollup.map((c, i) => <span key={i} className="wb-pr-check"><ChecksIcon checks={[c]} />{c.name || c.context}</span>)}
      </div>}
      {open.body && <pre className="wb-pr-text">{open.body}</pre>}
      {[...open.reviews.filter((r) => r.body).map((r) => ({ who: r.author.login, body: r.body, at: r.submittedAt, kind: r.state })), ...open.comments.map((c) => ({ who: c.author.login, body: c.body, at: c.createdAt, kind: "" }))]
        .sort((a, b) => a.at.localeCompare(b.at))
        .map((c, i) => <div key={i} className="wb-pr-comment">
          <p><strong>{c.who}</strong>{c.kind && <span className="wb-tagline">{c.kind === "APPROVED" ? t("aprobó") : c.kind === "CHANGES_REQUESTED" ? t("pidió cambios") : t("revisó")}</span>}<small>{relativeTime(Date.parse(c.at))}</small></p>
          <pre className="wb-pr-text">{c.body}</pre>
          <button type="button" className="wb-mini" onClick={() => wb.sendToAgent(t("Atiende este comentario de la revisión del PR #{n} ({who}): {body}", { n: open.number, who: c.who, body: c.body }))}><MessageSquare size={12} />{t("Pasárselo al agente")}</button>
        </div>)}
      <div className="wb-pr-reply">
        <textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t("Escribe un comentario")} rows={3} />
        <div className="wb-commit-row">
          <button type="button" className="wb-mini" onClick={async () => {
            try { await ghAction(repo, { op: "prCheckout", number: open.number }); wb.notify(t("Rama del PR descargada"), "done"); wb.refreshGit(); } catch (err) { wb.notify(errorText(err), "error"); }
          }}><Download size={12} />{t("Probar en local")}</button>
          <button type="button" className="wb-mini" onClick={() => dialogs.confirm({ title: t("¿Fusionar el PR #{n}?", { n: open.number }), body: open.title, confirm: t("Fusionar (squash)"),
            run: async () => { try { await ghAction(repo, { op: "prMerge", number: open.number, method: "squash" }); wb.notify(t("PR fusionado"), "done"); setOpen(null); void load(); } catch (err) { wb.notify(errorText(err), "error"); } } })}><GitMerge size={12} />{t("Fusionar")}</button>
          <span className="wb-grow" />
          <button type="button" className="wb-commit-btn" disabled={!comment.trim()} onClick={async () => {
            try { await ghAction(repo, { op: "prComment", number: open.number, body: comment }); setComment(""); void view(open.number); } catch (err) { wb.notify(errorText(err), "error"); }
          }}>{t("Comentar")}</button>
        </div>
      </div>
    </div>
    {dialogs.element}
  </div>;

  return <div className="wb-prs">
    <div className="wb-toolbar">
      <span className="wb-toolbar-title">{status.repo.nameWithOwner}</span>
      <WbButton label={t("Actualizar")} onClick={() => void load()}><RefreshCw size={14} className={loading ? "animate-spin" : ""} /></WbButton>
      <WbButton label={t("Abrir en GitHub")} onClick={() => void openExternalUrl(`${status.repo!.url}/pulls`)}><ExternalLink size={14} /></WbButton>
    </div>
    {!mine && !git.detached && git.branch !== (status.repo.defaultBranchRef?.name ?? "main") && <button type="button" className="wb-pr-create" onClick={() => setCreating(true)}>
      <GitPullRequestCreate size={15} /><span>{t("Crear un pull request de {branch}", { branch: git.branch })}</span>
    </button>}
    {(list ?? []).map((pr) => <button key={pr.number} type="button" className={`wb-pr-row${pr.headRefName === git.branch ? " is-mine" : ""}`} onClick={() => void view(pr.number)}>
      {pr.isDraft ? <GitPullRequestDraft size={14} /> : <GitPullRequest size={14} className="wb-ok" />}
      <span className="wb-branch-name">#{pr.number} {pr.title}<small>{pr.author.login} · {pr.headRefName} · {relativeTime(Date.parse(pr.updatedAt))}</small></span>
      <ChecksIcon checks={pr.statusCheckRollup} />
      {pr.reviewDecision === "APPROVED" && <span className="wb-tagline is-ok">{t("aprobado")}</span>}
      {pr.reviewDecision === "CHANGES_REQUESTED" && <span className="wb-tagline is-warn">{t("cambios pedidos")}</span>}
    </button>)}
    {list && !list.length && <p className="wb-empty">{t("No hay pull requests abiertos")}</p>}
    {creating && <CreatePullRequest from={repo} branch={git.branch} base={status.repo.defaultBranchRef?.name ?? refs?.local.find((b) => b.name === "main" || b.name === "master")?.name ?? "main"} onClose={() => { setCreating(false); void load(); }} />}
  </div>;
}

/** Pushes a branch (from its checkout or worktree) and opens a pull request for it, with a description written by AI. */
export function CreatePullRequest({ from, branch, base, onClose }: { from: string; branch: string; base: string; onClose: () => void }) {
  const wb = useWorkbench();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [target, setTarget] = useState(base);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const write = async () => {
    setBusy("ai");
    try {
      const commits = await gitLogGraph(from, { limit: 30, all: false });
      const pr = await pullRequestFor(commits.map((c) => `- ${c.subject}`).join("\n"), commits.map((c) => c.short).join(" "));
      setTitle(pr.title);
      setBody(pr.body);
    } catch (err) { wb.notify(errorText(err), "error"); }
    finally { setBusy(null); }
  };

  const create = async () => {
    setBusy("create");
    try {
      await gitAction(from, { op: "push", setUpstream: true, forceWithLease: false });
      const result = await ghAction<{ url: string }>(from, { op: "prCreate", title, body, base: target || null, draft });
      wb.notify(t("Pull request creado"), "done");
      if (result.url) void openExternalUrl(result.url);
      onClose();
    } catch (err) { wb.notify(errorText(err), "error"); }
    finally { setBusy(null); }
  };

  return <Modal title={t("Pull request de {branch}", { branch })} onClose={onClose} width="max-w-lg" footer={<>
    <Button onClick={onClose}>{t("Cancelar")}</Button>
    <Button variant="primary" disabled={!title.trim() || !!busy} onClick={() => void create()}>{busy === "create" ? t("Subiendo…") : t("Subir y crear")}</Button>
  </>}>
    <div className="wb-pr-form">
      <label className="wb-field"><span>{t("Título")}</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label className="wb-field"><span>{t("Descripción")}</span><textarea rows={8} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      <div className="wb-commit-row">
        <button type="button" className="wb-mini" disabled={!!busy} onClick={() => void write()}>{busy === "ai" ? <Spinner size={12} /> : <Sparkles size={12} />}{t("Escribirlo con IA")}</button>
        <label className="wb-field is-inline"><span>{t("Hacia")}</span><input value={target} onChange={(e) => setTarget(e.target.value)} /></label>
        <label className="wb-check"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />{t("Borrador")}</label>
      </div>
    </div>
  </Modal>;
}
