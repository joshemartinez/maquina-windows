import { useEffect, useMemo, useRef, useState } from "react";
import { unifiedMergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { GitCommitHorizontal, History, RotateCcw, X } from "lucide-react";
import { t } from "../../lib/i18n";
import { errorText, gitLogGraph, gitShowFile } from "../../lib/workbench/api";
import { useTerminalTurnStore } from "../../store/useTerminalTurnStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useEffectiveTerminalFontFamily } from "../../lib/terminalFontFaceSync";
import { CliAgentIcon } from "../ui/CliToolIcon";
import { editorTheme } from "./cmExtensions";
import { useWorkbench } from "./WorkbenchContext";
import { relativeTime, relativeTo } from "./format";
import { Spinner, WbButton } from "./ui";

interface Entry {
  key: string;
  kind: "commit" | "turn" | "before-turn";
  at: number;
  title: string;
  who: string;
  /** what git show reads: a commit or a snapshot */
  rev: string;
  agentId?: string;
}

/** Every version of a file: its commits and the agents' turns that touched it, each comparable with the current text. */
export function FileTimeline({ path, current, onClose, onRestore }: { path: string; current: string | null; onClose: () => void; onRestore: (text: string) => void }) {
  const wb = useWorkbench();
  const repo = wb.git?.isRepo ? wb.git.root : "";
  const rel = repo ? relativeTo(repo, path) : null;
  const turns = useTerminalTurnStore((s) => s.turns);
  const [commits, setCommits] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Entry | null>(null);
  const [version, setVersion] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    if (!repo || !rel) { setLoading(false); return; }
    let alive = true;
    setLoading(true);
    gitLogGraph(repo, { path: rel, all: false, limit: 100 }).then((list) => {
      if (!alive) return;
      setCommits(list.map((c) => ({ key: c.hash, kind: "commit", at: c.timestamp * 1000, title: c.subject, who: c.author, rev: c.hash })));
    }).catch(() => {}).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [repo, rel, wb.git?.head]);

  const entries = useMemo(() => {
    const fromTurns: Entry[] = [];
    if (rel) for (const turn of turns) {
      if (!turn.files.some((f) => f.path === rel)) continue;
      if (relativeTo(repo, turn.repo) === null && relativeTo(turn.repo, repo) === null) continue;
      fromTurns.push({ key: `${turn.id}:to`, kind: "turn", at: turn.endedAt, title: t("Después del turno de {agent}", { agent: turn.agentName }), who: turn.agentName, rev: turn.to, agentId: turn.agentId });
      fromTurns.push({ key: `${turn.id}:from`, kind: "before-turn", at: turn.startedAt, title: t("Antes del turno de {agent}", { agent: turn.agentName }), who: turn.agentName, rev: turn.from, agentId: turn.agentId });
    }
    return [...fromTurns, ...commits].sort((a, b) => b.at - a.at);
  }, [turns, commits, rel, repo]);

  useEffect(() => {
    setVersion(undefined);
    if (!selected || !rel) return;
    let alive = true;
    gitShowFile(repo, selected.rev, rel).then((text) => { if (alive) setVersion(text); }).catch((err) => { if (alive) { setVersion(null); wb.notify(errorText(err), "error"); } });
    return () => { alive = false; };
  }, [selected?.key, rel, repo]);

  if (!repo || !rel) return <div className="wb-empty-state"><History size={22} strokeWidth={1.4} /><p>{t("El historial necesita que el archivo esté en un repositorio Git.")}</p>
    <button type="button" className="wb-mini" onClick={onClose}>{t("Cerrar")}</button></div>;

  return <div className="wb-timeline">
    <div className="wb-diff-title"><History size={13} /><span>{t("Historial de {file}", { file: rel })}</span><span className="wb-grow" /><WbButton label={t("Cerrar")} onClick={onClose}><X size={13} /></WbButton></div>
    <div className="wb-timeline-list" role="list">
      {loading && <p className="wb-empty"><Spinner /></p>}
      {entries.map((entry) => <button key={entry.key} type="button" role="listitem" className={`wb-timeline-item is-${entry.kind}${selected?.key === entry.key ? " is-active" : ""}`} onClick={() => setSelected(selected?.key === entry.key ? null : entry)}>
        <span className="wb-timeline-dot">{entry.agentId ? <CliAgentIcon id={entry.agentId} className="h-[13px] w-[13px]" /> : <GitCommitHorizontal size={13} />}</span>
        <span className="wb-branch-name">{entry.title}<small>{entry.kind === "commit" ? `${entry.who} · ` : ""}{relativeTime(entry.at)}</small></span>
      </button>)}
      {!loading && !entries.length && <p className="wb-empty">{t("Este archivo aún no tiene historial")}</p>}
    </div>
    {selected && <div className="wb-timeline-compare">
      <div className="wb-diff-title">
        <span>{t("Esa versión frente a la actual")}</span><span className="wb-grow" />
        {version !== undefined && version !== null && current !== null && <button type="button" className="wb-mini" onClick={() => { onRestore(version); wb.notify(t("Versión restaurada en el editor: guarda para conservarla"), "done"); onClose(); }}><RotateCcw size={12} />{t("Volver a esta versión")}</button>}
      </div>
      {version === undefined ? <p className="wb-empty"><Spinner /></p>
        : version === null ? <p className="wb-empty">{t("El archivo no existía en esa versión")}</p>
        : <CompareView original={version} current={current ?? ""} path={path} />}
    </div>}
  </div>;
}

/** The current text with the selected version's lines shown inline where they differ (read only). */
function CompareView({ original, current, path }: { original: string; current: string; path: string }) {
  const host = useRef<HTMLDivElement>(null);
  const fontSize = useSettingsStore((s) => s.editorFontSize);
  const fontFamily = useEffectiveTerminalFontFamily();
  useEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: current,
        extensions: [
          lineNumbers(), syntaxHighlighting(classHighlighter), EditorState.readOnly.of(true), EditorView.editable.of(false),
          editorTheme(fontSize, fontFamily),
          unifiedMergeView({ original, mergeControls: false, highlightChanges: true, gutter: true, collapseUnchanged: { margin: 3, minSize: 6 } }),
          EditorView.contentAttributes.of({ "aria-label": path }),
        ],
      }),
    });
    return () => view.destroy();
  }, [original, current, fontSize, fontFamily]);
  return <div ref={host} className="wb-compare" />;
}
