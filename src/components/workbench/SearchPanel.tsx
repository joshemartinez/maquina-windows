import { useEffect, useMemo, useRef, useState } from "react";
import { CaseSensitive, ChevronRight, Regex, Replace, ReplaceAll, WholeWord, X, ListFilter } from "lucide-react";
import { t } from "../../lib/i18n";
import { errorText, replaceInProject, searchProject, type FileMatches, type SearchOptions, type SearchResults } from "../../lib/workbench/api";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { useWorkbench } from "./WorkbenchContext";
import { joinPath } from "./format";
import { Spinner, useDialogs, WbButton } from "./ui";

const OPTIONS_KEY = "maquina_workbench_search";

function loadOptions(): SearchOptions & { showFilters: boolean } {
  try { return { regex: false, caseSensitive: false, wholeWord: false, include: "", exclude: "", showFilters: false, ...JSON.parse(localStorage.getItem(OPTIONS_KEY) || "{}") }; }
  catch { return { regex: false, caseSensitive: false, wholeWord: false, include: "", exclude: "", showFilters: false }; }
}

/** Search (and replace) in every file of the project, honouring .gitignore. */
export function SearchPanel({ active }: { active: boolean }) {
  const wb = useWorkbench();
  const request = useWorkbenchStore((s) => s.benches[wb.id]?.searchRequest);
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [replaceMode, setReplaceMode] = useState(false);
  const [options, setOptions] = useState(loadOptions);
  const [results, setResults] = useState<SearchResults | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const dialogs = useDialogs();

  useEffect(() => { try { localStorage.setItem(OPTIONS_KEY, JSON.stringify(options)); } catch { /* ignore */ } }, [options]);
  useEffect(() => { if (active) requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select(); }); }, [active]);
  useEffect(() => {
    if (!request) return;
    if (request.query) setQuery(request.query);
    if (request.include) setOptions((o) => ({ ...o, include: request.include, showFilters: true }));
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [request?.nonce]);

  const run = async () => {
    const id = ++seq.current;
    if (!query) { setResults(null); setError(null); setBusy(false); return; }
    setBusy(true);
    try {
      const found = await searchProject(wb.root, query, options);
      if (id !== seq.current) return;
      setResults(found);
      setError(null);
      setDismissed(new Set());
    } catch (err) {
      if (id !== seq.current) return;
      setError(errorText(err));
      setResults(null);
    } finally {
      if (id === seq.current) setBusy(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => void run(), 280);
    return () => clearTimeout(timer);
  }, [query, options.regex, options.caseSensitive, options.wholeWord, options.include, options.exclude, wb.root]);

  const files = useMemo(() => (results?.files ?? []).filter((f) => !dismissed.has(f.path)), [results, dismissed]);
  const total = files.reduce((sum, f) => sum + f.matches.reduce((n, m) => n + m.ranges.length, 0), 0);

  const replaceIn = (targets: FileMatches[]) => {
    const count = targets.reduce((sum, f) => sum + f.matches.reduce((n, m) => n + m.ranges.length, 0), 0);
    dialogs.confirm({
      title: t("¿Reemplazar {n} coincidencias?", { n: count }),
      body: t("Se cambiarán {files} archivos en el disco. Los archivos abiertos con cambios sin guardar te avisarán.", { files: targets.length }),
      confirm: t("Reemplazar"),
      run: async () => {
        try {
          const done = await replaceInProject(wb.root, targets.map((f) => f.path), query, replacement, options);
          wb.notify(t("{n} reemplazos en {files} archivos", { n: done.replacements, files: done.filesChanged }), done.failed.length ? "error" : "done");
          await run();
        } catch (err) { wb.notify(errorText(err), "error"); }
      },
    });
  };

  const toggle = (key: "regex" | "caseSensitive" | "wholeWord") => setOptions((o) => ({ ...o, [key]: !o[key] }));

  return <div className="wb-search">
    <div className="wb-search-form">
      <div className="wb-search-row">
        <WbButton label={replaceMode ? t("Ocultar reemplazar") : t("Reemplazar")} active={replaceMode} onClick={() => setReplaceMode(!replaceMode)}><ChevronRight size={14} className={replaceMode ? "rotate-90" : ""} /></WbButton>
        <div className="wb-search-field">
          <input ref={inputRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("Buscar en el proyecto")} aria-label={t("Buscar en el proyecto")} spellCheck={false}
            onKeyDown={(e) => { if (e.key === "Enter") void run(); if (e.key === "Escape") setQuery(""); }} />
          <WbButton label={t("Distinguir mayúsculas")} active={options.caseSensitive} onClick={() => toggle("caseSensitive")}><CaseSensitive size={14} /></WbButton>
          <WbButton label={t("Palabra completa")} active={options.wholeWord} onClick={() => toggle("wholeWord")}><WholeWord size={14} /></WbButton>
          <WbButton label={t("Expresión regular")} active={options.regex} onClick={() => toggle("regex")}><Regex size={14} /></WbButton>
        </div>
      </div>
      {replaceMode && <div className="wb-search-row">
        <span className="wb-search-gap" />
        <div className="wb-search-field">
          <input value={replacement} onChange={(e) => setReplacement(e.target.value)} placeholder={options.regex ? t("Reemplazar ($1 para los grupos)") : t("Reemplazar por")} aria-label={t("Reemplazar por")} spellCheck={false} />
          <WbButton label={t("Reemplazar todo")} disabled={!files.length} onClick={() => replaceIn(files)}><ReplaceAll size={14} /></WbButton>
        </div>
      </div>}
      <div className="wb-search-row">
        <span className="wb-search-gap" />
        <button type="button" className={`wb-filters-toggle${options.showFilters ? " is-on" : ""}`} onClick={() => setOptions((o) => ({ ...o, showFilters: !o.showFilters }))}>
          <ListFilter size={13} />{t("Archivos a incluir y excluir")}{(options.include || options.exclude) && <span className="wb-filter-on" />}
        </button>
      </div>
      {options.showFilters && <div className="wb-search-filters">
        <input value={options.include} onChange={(e) => setOptions((o) => ({ ...o, include: e.target.value }))} placeholder={t("Incluir: src/**, *.ts")} aria-label={t("Archivos a incluir")} spellCheck={false} />
        <input value={options.exclude} onChange={(e) => setOptions((o) => ({ ...o, exclude: e.target.value }))} placeholder={t("Excluir: *.test.ts, dist")} aria-label={t("Archivos a excluir")} spellCheck={false} />
      </div>}
    </div>
    <div className="wb-search-summary" aria-live="polite">
      {busy ? <><Spinner size={12} />{t("Buscando…")}</>
        : error ? <span className="wb-error-text">{error}</span>
        : results ? <span>{total ? t("{n} resultados en {files} archivos", { n: total, files: files.length }) : t("Sin resultados")}{results.truncated ? ` · ${t("hay más; afina la búsqueda")}` : ""}</span>
        : <span>{t("Busca texto en todos los archivos del proyecto (respeta .gitignore).")}</span>}
    </div>
    <div className="wb-search-results" role="tree" aria-label={t("Resultados")}>
      {files.map((file) => {
        const isCollapsed = collapsed.has(file.path);
        const slash = file.path.lastIndexOf("/");
        const count = file.matches.reduce((n, m) => n + m.ranges.length, 0);
        return <div key={file.path} className="wb-result-file" role="treeitem" aria-expanded={!isCollapsed}>
          <div className="wb-result-head" onClick={() => setCollapsed((c) => { const n = new Set(c); if (n.has(file.path)) n.delete(file.path); else n.add(file.path); return n; })}>
            <ChevronRight size={12} className={`wb-caret-icon${isCollapsed ? "" : " is-open"}`} />
            <span className="wb-result-name">{file.path.slice(slash + 1)}</span>
            <small>{slash >= 0 ? file.path.slice(0, slash) : ""}</small>
            <span className="wb-count">{count}</span>
            {replaceMode && <WbButton label={t("Reemplazar en este archivo")} onClick={(e) => { e.stopPropagation(); replaceIn([file]); }}><Replace size={13} /></WbButton>}
            <WbButton label={t("Quitar de los resultados")} onClick={(e) => { e.stopPropagation(); setDismissed((d) => new Set(d).add(file.path)); }}><X size={13} /></WbButton>
          </div>
          {!isCollapsed && file.matches.map((match) => <button key={match.line} type="button" className="wb-result-line"
            onClick={() => wb.open(joinPath(wb.root, file.path), { line: match.line, column: (match.ranges[0]?.[0] ?? 0) + 1, preview: true })}>
            <span className="wb-line-no">{match.line}</span>
            <span className="wb-line-text">{highlight(match.text, match.ranges, replaceMode ? replacement : null)}</span>
          </button>)}
        </div>;
      })}
    </div>
    {dialogs.element}
  </div>;
}

function highlight(text: string, ranges: [number, number][], replacement: string | null) {
  // keep the line short around the first match
  const first = ranges[0]?.[0] ?? 0;
  const start = first > 40 ? first - 30 : 0;
  const out: React.ReactNode[] = [];
  let at = start;
  if (start > 0) out.push("…");
  ranges.forEach(([from, to], i) => {
    if (to <= at) return;
    out.push(text.slice(at, Math.max(at, from)));
    out.push(replacement !== null
      ? <span key={i}><del>{text.slice(Math.max(at, from), to)}</del><ins>{replacement}</ins></span>
      : <mark key={i}>{text.slice(Math.max(at, from), to)}</mark>);
    at = to;
  });
  out.push(text.slice(at, at + 200));
  return out;
}
