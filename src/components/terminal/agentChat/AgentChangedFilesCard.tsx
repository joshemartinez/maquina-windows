/**
 * Changed files card shown at the bottom of a turn:
 * "4 archivos modificados  +295 -6" with per-file path, +/- counts, extension badge,
 * inline expandable diff (reusing Maquina's DiffView), and click-to-open in Workbench.
 */
import React, { useState } from "react";
import { CheckCircle2, Circle, ChevronDown, ChevronRight, ExternalLink, FileCode2, FileText } from "lucide-react";
import type { AgentFileChange } from "../../../lib/agentChatBridge";
import { DiffView } from "../../workbench/DiffView";
import { t } from "../../../lib/i18n";

function splitPath(fullPath: string): { file: string; dir: string; ext: string } {
  const norm = fullPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  const file = idx >= 0 ? norm.slice(idx + 1) : norm;
  const dir = idx >= 0 ? `${norm.slice(0, idx + 1)}` : "";
  const dot = file.lastIndexOf(".");
  const ext = dot > 0 ? file.slice(dot + 1).toUpperCase().slice(0, 5) : "TXT";
  return { file, dir, ext };
}

export const AgentChangedFilesCard: React.FC<{
  files: AgentFileChange[];
  cwd: string;
  paneId: string;
  search: string;
  reviewedPaths?: string[];
  onReview: (path: string) => void;
  onComment: (text: string) => void;
}> = ({ files, cwd, paneId, search, reviewedPaths, onReview, onComment }) => {
  const reviewed = new Set(reviewedPaths);
  const [pendingOnly, setPendingOnly] = useState(false);
  const remaining = files.filter(file => !reviewed.has(file.path));
  const [folded, setFolded] = useState<{ query: string; paths: string[] }>({ query: "", paths: [] });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  if (files.length === 0) return null;

  const totalAdded = files.reduce((acc, f) => acc + f.added, 0);
  const totalRemoved = files.reduce((acc, f) => acc + f.removed, 0);

  const openFile = (relOrAbs: string, line?: number) => {
    const abs = /^(?:[a-zA-Z]:[\\/]|\/)/.test(relOrAbs)
      ? relOrAbs
      : `${cwd.replace(/[\\/]+$/, "")}/${relOrAbs.replace(/^[\\/]+/, "")}`;
    window.dispatchEvent(
      new CustomEvent("maquina-workbench-open", {
        detail: { path: abs, line, paneId },
      }),
    );
  };

  return (
    <div className="ac-files-card">
      <div className="ac-files-head">
        <span className="ac-files-title">
          {files.length === 1
            ? t("1 archivo modificado")
            : t("{count} archivos modificados", { count: files.length })}
        </span>
        <span className="ac-files-totals">
          {totalAdded > 0 && <span className="ac-diff-add">+{totalAdded}</span>}
          {totalRemoved > 0 && <span className="ac-diff-del">−{totalRemoved}</span>}
        </span>
        <span className="ac-review-progress" aria-live="polite">
          {t("{done} de {total} revisados", { done: files.length - remaining.length, total: files.length })}
        </span>
        {files.length > 1 && (
          <button type="button" className="ac-review-filter" aria-pressed={pendingOnly}
            onClick={() => setPendingOnly(v => !v)}>
            {pendingOnly ? t("Ver todos") : t("Solo pendientes")}
          </button>
        )}
      </div>

      <div className="ac-files-list">
        {pendingOnly && !search && !remaining.length && <div className="ac-review-done"><CheckCircle2 size={14} />{t("Revisión completa")}</div>}
        {(pendingOnly && !search ? remaining : files).map((file) => {
          const done = reviewed.has(file.path);
          const label = done ? t("Marcar como pendiente") : t("Marcar como revisado");
          const { file: name, dir, ext } = splitPath(file.path);
          const match = !!search && (file.path.toLowerCase().includes(search) || file.diff?.toLowerCase().includes(search));
          const foldedPaths = folded.query === search ? folded.paths : [];
          const isOpen = match ? !foldedPaths.includes(file.path) : Boolean(expanded[file.path]);
          const toggleDiff = () => {
            if (match) {
              setFolded({ query: search, paths: isOpen ? [...foldedPaths, file.path] : foldedPaths.filter(p => p !== file.path) });
            } else {
              setExpanded(prev => ({ ...prev, [file.path]: !prev[file.path] }));
            }
          };
          return (
            <div key={file.path} className={match ? "ac-file-entry ac-search-file" : "ac-file-entry"}>
              <div className="ac-review-row">
                <button type="button" className="ac-review-toggle" title={label} aria-label={label + " · " + file.path}
                  aria-pressed={done}
                  onClick={() => {
                    onReview(file.path);
                    if (!done) setExpanded(prev => ({ ...prev, [file.path]: false }));
                  }}>
                  {done ? <CheckCircle2 size={15} /> : <Circle size={15} />}
                </button>
                <button
                  type="button"
                  aria-expanded={isOpen}
                  className="ac-file-row"
                  onClick={toggleDiff}
                >
                  <span className="ac-file-icon" aria-hidden="true">
                    {["TS", "TSX", "JS", "JSX", "RS", "PY", "SH", "CSS"].includes(ext) ? (
                      <FileCode2 size={14} />
                    ) : (
                      <FileText size={14} />
                    )}
                  </span>
                  <span className="ac-file-name">{name}</span>
                  {dir && (
                    <span className="ac-file-dir" title={file.path}>
                      {dir}
                    </span>
                  )}
                  <span className="ac-file-counts">
                    {file.added > 0 && <span className="ac-diff-add">+{file.added}</span>}
                    {file.removed > 0 && <span className="ac-diff-del">−{file.removed}</span>}
                  </span>
                  <span className="ac-file-ext">{ext}</span>
                  <span className="ac-file-chev" aria-hidden="true">
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </span>
                </button>
                <button
                  type="button"
                  className="ac-file-open-btn"
                  title={t("Abrir en el editor")}
                  aria-label={t("Abrir en el editor")}
                  onClick={() => openFile(file.path)}
                >
                  <ExternalLink size={12} />
                </button>
              </div>
              {isOpen && (
                <div className="ac-file-diff-body">
                  {file.diff ? (
                    <DiffView
                      diff={file.diff}
                      search={search}
                      onComment={(_, line) => {
                        const position = line.newNo ?? line.oldNo;
                        const removed = line.kind === "del" ? " (" + t("línea eliminada") + ")" : "";
                        onComment(`${file.path}:${position}${removed}\n> ${line.text}\n`);
                      }}
                      onOpenLine={(_, line) => openFile(file.path, line)}
                    />
                  ) : (
                    <div className="ac-file-diff-empty">
                      <span>{t("Vista previa de diff no disponible para este archivo.")}</span>
                      <button type="button" onClick={() => openFile(file.path)}>
                        {t("Abrir archivo")}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
