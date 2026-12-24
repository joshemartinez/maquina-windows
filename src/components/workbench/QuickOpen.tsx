import { useEffect, useMemo, useRef, useState } from "react";
import { FileSearch } from "lucide-react";
import { t } from "../../lib/i18n";
import { listProjectFiles } from "../../lib/workbench/api";
import { rankFiles } from "../../lib/workbench/fuzzy";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { useWorkbench } from "./WorkbenchContext";
import { joinPath, relativeTo } from "./format";

const NO_DOCS: never[] = [];

/** Cache of each project's file list, refreshed in the background every time the box opens. */
const fileCache = new Map<string, string[]>();

/** "Go to file" (Ctrl+P): type part of a name; `:42` at the end jumps to that line. */
export function QuickOpen({ onClose }: { onClose: () => void }) {
  const wb = useWorkbench();
  const recentDocs = useWorkbenchStore((s) => s.benches[wb.id]?.docs) ?? NO_DOCS;
  const [files, setFiles] = useState<string[]>(() => fileCache.get(wb.root) ?? []);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(!fileCache.has(wb.root));
  const [truncated, setTruncated] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    let alive = true;
    listProjectFiles(wb.root).then((result) => {
      if (!alive) return;
      fileCache.set(wb.root, result.files);
      setFiles(result.files);
      setTruncated(result.truncated);
      setLoading(false);
    }).catch(() => setLoading(false));
    return () => { alive = false; };
  }, [wb.root]);

  const [text, line] = useMemo(() => {
    const m = /^(.*?)(?::(\d+))?$/.exec(query.trim());
    return [m?.[1] ?? "", m?.[2] ? Number(m[2]) : undefined];
  }, [query]);

  const results = useMemo(() => {
    if (!text) {
      // open files first, most recent last opened at the top
      const open = recentDocs.map((d) => relativeTo(wb.root, d.path)).filter((p): p is string => !!p).reverse();
      return open.map((path) => ({ path, score: 0, positions: [] as number[] }));
    }
    return rankFiles(text, files, 80);
  }, [text, files, recentDocs, wb.root]);

  useEffect(() => { setIndex(0); }, [text]);
  useEffect(() => { listRef.current?.children[index]?.scrollIntoView({ block: "nearest" }); }, [index]);

  const pick = (path: string, pin: boolean) => {
    wb.open(joinPath(wb.root, path), { line, preview: !pin });
    onClose();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); setIndex((i) => Math.min(results.length - 1, i + 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
    else if (event.key === "Enter" && results[index]) { event.preventDefault(); pick(results[index].path, true); }
  };

  return <div className="wb-overlay" onMouseDown={onClose}>
    <div className="wb-quick" role="dialog" aria-label={t("Ir a un archivo")} onMouseDown={(e) => e.stopPropagation()}>
      <div className="wb-quick-input">
        <FileSearch size={15} />
        <input ref={inputRef} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKeyDown} spellCheck={false}
          placeholder={t("Nombre del archivo (añade :42 para ir a una línea)")} aria-label={t("Ir a un archivo")}
          role="combobox" aria-expanded aria-controls="wb-quick-list" aria-activedescendant={results[index] ? `wb-q-${index}` : undefined} />
      </div>
      <div className="wb-quick-list" id="wb-quick-list" role="listbox" ref={listRef}>
        {results.map((result, i) => {
          const slash = result.path.lastIndexOf("/");
          const name = result.path.slice(slash + 1);
          const folder = slash >= 0 ? result.path.slice(0, slash) : "";
          const marks = new Set(result.positions);
          return <button key={result.path} id={`wb-q-${i}`} type="button" role="option" aria-selected={i === index}
            className={i === index ? "is-active" : ""} onMouseEnter={() => setIndex(i)} onClick={() => pick(result.path, true)}>
            <span className="wb-quick-name">{[...name].map((ch, k) => marks.has(slash + 1 + k) ? <mark key={k}>{ch}</mark> : ch)}</span>
            <small>{folder}</small>
          </button>;
        })}
        {!results.length && <p className="wb-empty">{loading ? t("Leyendo los archivos del proyecto…") : text ? t("Ningún archivo coincide") : t("Escribe para buscar un archivo")}</p>}
      </div>
      {truncated && <p className="wb-quick-note">{t("El proyecto es muy grande: solo se buscan los primeros 60 000 archivos.")}</p>}
    </div>
  </div>;
}
