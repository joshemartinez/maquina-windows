import React, { useMemo, useState } from "react";
import { MessageSquarePlus } from "lucide-react";
import { t } from "../../lib/i18n";
import { parseUnifiedDiff, type DiffLine, type FileDiff, type Hunk } from "../../lib/workbench/diff";

export interface DiffAction { label: string; icon?: React.ReactNode; danger?: boolean; run: () => void | Promise<void> }

interface Props {
  diff: string;
  /** Lowercase search term supplied by the active chat result. */
  search?: string;
  /** Buttons for a whole hunk (stage, discard, reject…) */
  hunkActions?: (file: FileDiff, hunk: Hunk) => DiffAction[];
  /** Buttons for the lines picked inside a hunk; lines can be picked when this is given */
  lineActions?: (file: FileDiff, hunk: Hunk, picked: Set<number>, clear: () => void) => DiffAction[];
  /** A comment on one line (shown as a button on hover) */
  onComment?: (file: FileDiff, line: DiffLine) => void;
  /** Double click on a line opens the file there */
  onOpenLine?: (path: string, line: number) => void;
  /** Show the file header (several files in one diff) */
  showFiles?: boolean;
  empty?: string;
}

/** A diff with line numbers, readable at a glance, with actions per hunk (and per picked line). */
export function DiffView({ diff, search, hunkActions, lineActions, onComment, onOpenLine, showFiles, empty }: Props) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const [picked, setPicked] = useState<Map<string, Set<number>>>(new Map());
  const [busy, setBusy] = useState(false);
  if (!files.length || files.every((f) => !f.hunks.length && !f.binary)) return <p className="wb-empty">{empty ?? t("Sin cambios")}</p>;

  const pick = (key: string, index: number) => setPicked((prev) => {
    const next = new Map(prev);
    const set = new Set(next.get(key) ?? []);
    if (set.has(index)) set.delete(index); else set.add(index);
    next.set(key, set);
    return next;
  });
  const runAction = async (action: DiffAction) => {
    setBusy(true);
    try { await action.run(); } finally { setBusy(false); }
  };

  return <div className={`wb-diff${busy ? " is-busy" : ""}`}>
    {files.map((file, fi) => <div key={`${file.path}-${fi}`} className="wb-diff-file">
      {showFiles && <div className="wb-diff-file-head"><span>{file.path}</span><span className="is-added">+{file.added}</span><span className="is-removed">−{file.removed}</span></div>}
      {file.binary && <p className="wb-empty">{t("Archivo binario: no se muestran los cambios")}</p>}
      {file.hunks.map((hunk, hi) => {
        const key = `${fi}:${hi}`;
        const chosen = picked.get(key) ?? new Set<number>();
        const actions = chosen.size && lineActions ? lineActions(file, hunk, chosen, () => setPicked((p) => { const n = new Map(p); n.delete(key); return n; })) : hunkActions?.(file, hunk) ?? [];
        return <div key={key} className="wb-hunk">
          <div className="wb-hunk-head">
            <span className="wb-hunk-range">{hunk.oldStart > 0 || hunk.newStart > 0 ? `@@ −${hunk.oldStart} +${hunk.newStart}` : hunk.header}</span>
            {hunk.section && <span className="wb-hunk-section">{hunk.section}</span>}
            <span className="wb-hunk-actions">
              {chosen.size > 0 && <span className="wb-hunk-picked">{t("{n} líneas", { n: chosen.size })}</span>}
              {actions.map((action) => <button key={action.label} type="button" disabled={busy} className={action.danger ? "is-danger" : ""} onClick={() => void runAction(action)}>{action.icon}{action.label}</button>)}
            </span>
          </div>
          {hunk.lines.map((line, li) => {
            const changeable = !!lineActions && (line.kind === "add" || line.kind === "del");
            const isPicked = chosen.has(li);
            return <div key={li} className={`wb-diff-line is-${line.kind}${search && line.text.toLowerCase().includes(search) ? " is-search-line" : ""}${isPicked ? " is-picked" : ""}${changeable ? " is-pickable" : ""}`}
              onClick={changeable ? () => pick(key, li) : undefined}
              onDoubleClick={onOpenLine && (line.newNo || line.oldNo) ? () => onOpenLine(file.path, line.newNo ?? line.oldNo!) : undefined}>
              <span className="wb-ln">{line.oldNo ?? ""}</span>
              <span className="wb-ln">{line.newNo ?? ""}</span>
              <span className="wb-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}</span>
              <span className="wb-code">{line.kind === "note" ? t("Sin salto de línea al final") : line.text || " "}</span>
              {onComment && line.kind !== "note" && <button type="button" className="wb-line-comment" title={t("Comentar esta línea al agente")} aria-label={t("Comentar esta línea al agente")}
                onClick={(e) => { e.stopPropagation(); onComment(file, line); }}><MessageSquarePlus size={12} /></button>}
            </div>;
          })}
        </div>;
      })}
    </div>)}
    {lineActions && <p className="wb-diff-hint">{t("Haz clic en líneas añadidas o quitadas para actuar solo sobre ellas.")}</p>}
  </div>;
}
