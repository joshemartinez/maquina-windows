import { useEffect, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import {
  Bot, Eye, ExternalLink, FileWarning, History, Maximize2, Minimize2, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Save, Search, UserRound, X,
} from "lucide-react";
import { t } from "../../lib/i18n";
import { getMediaStreamUrl, openFileExternal, writeTextFile } from "../../lib/tauriBridge";
import { errorText, gitBlame, gitShowFile, type BlameRange } from "../../lib/workbench/api";
import type { ConflictBlock } from "../../lib/workbench/conflicts";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useEffectiveTerminalFontFamily } from "../../lib/terminalFontFaceSync";
import { useWorkbenchStore, type OpenDoc } from "../../store/useWorkbenchStore";
import { useWorkbenchLayout } from "../../store/useWorkbenchLayout";
import { CodeEditor, type CodeEditorHandle, type EditorSelectionInfo } from "./CodeEditor";
import { FileTimeline } from "./FileTimeline";
import { useWorkbench } from "./WorkbenchContext";
import { basename, isMarkdown, mediaKindOf, relativeTo } from "./format";
import { askConfirm } from "../ui/ask";
import { useContextMenu, WbButton } from "./ui";

const BLAME_KEY = "maquina_workbench_blame";

/** Tabs of the open files and the editor (or a preview) of the active one. */
export function EditorPane() {
  const wb = useWorkbench();
  const { id } = wb;
  const bench = useWorkbenchStore((s) => s.benches[id]);
  const store = useWorkbenchStore.getState;
  const docs = bench?.docs ?? [];
  const doc = docs.find((d) => d.path === bench?.active) ?? docs[0];
  const fontSize = useSettingsStore((s) => s.editorFontSize);
  const wrap = useSettingsStore((s) => s.editorWordWrap);
  const fontFamily = useEffectiveTerminalFontFamily();
  const autoSave = useSettingsStore((s) => s.editorAutoSave);
  const autoSaveDelay = useSettingsStore((s) => s.editorAutoSaveDelay);
  const wide = useWorkbenchLayout((s) => s.wide);
  const handle = useRef<CodeEditorHandle | null>(null);
  const [cursor, setCursor] = useState<EditorSelectionInfo | null>(null);
  const [showBlame, setShowBlame] = useState(() => { try { return localStorage.getItem(BLAME_KEY) !== "0"; } catch { return true; } });
  const [preview, setPreview] = useState<Record<string, boolean>>({});
  const [baseline, setBaseline] = useState<string | null>(null);
  const [blame, setBlame] = useState<BlameRange[] | null>(null);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const menu = useContextMenu();
  const tabsRef = useRef<HTMLDivElement>(null);

  const repoRel = useMemo(() => {
    if (!doc || !wb.git?.isRepo) return null;
    const rel = relativeTo(wb.git.root, doc.path);
    return rel || null;
  }, [doc?.path, wb.git?.root, wb.git?.isRepo]);

  // the file as it is in the last commit, for the gutter
  useEffect(() => {
    setBaseline(null);
    if (!doc || doc.kind !== "text" || !repoRel || !wb.git?.hasCommits) return;
    let alive = true;
    gitShowFile(wb.git.root, "HEAD", repoRel).then((text) => { if (alive) setBaseline(text ?? ""); }).catch(() => {});
    return () => { alive = false; };
  }, [doc?.path, doc?.kind, repoRel, wb.git?.head, wb.git?.root]);

  // who wrote each line, for the line the cursor is on; refreshed a moment after edits
  useEffect(() => {
    setBlame(null);
    if (!showBlame || !doc || doc.kind !== "text" || !repoRel || !wb.git?.hasCommits || doc.loading) return;
    let alive = true;
    const timer = setTimeout(() => {
      gitBlame(wb.git!.root, repoRel, doc.content).then((ranges) => { if (alive) setBlame(ranges); }).catch(() => { if (alive) setBlame(null); });
    }, doc.dirty ? 900 : 150);
    return () => { alive = false; clearTimeout(timer); };
  }, [showBlame, doc?.path, doc?.loading, doc?.version, doc?.dirty ? doc.content : "", repoRel, wb.git?.head]);
  useEffect(() => { try { localStorage.setItem(BLAME_KEY, showBlame ? "1" : "0"); } catch { /* ignore */ } }, [showBlame]);

  useEffect(() => {
    setMediaUrl(null);
    if (!doc || doc.kind !== "media") return;
    let alive = true;
    getMediaStreamUrl(doc.path).then((url) => { if (alive) setMediaUrl(url); }).catch(() => {});
    return () => { alive = false; };
  }, [doc?.path, doc?.kind]);

  const save = async (target: OpenDoc | undefined = doc) => {
    if (!target || target.kind !== "text" || target.loading) return;
    const content = useWorkbenchStore.getState().bench(id).docs.find((d) => d.path === target.path)?.content ?? target.content;
    try {
      await writeTextFile(target.path, content);
      store().saved(id, target.path, content);
    } catch (err) { wb.notify(t("No se pudo guardar: {error}", { error: errorText(err) }), "error"); }
  };

  useEffect(() => {
    if (!autoSave || !doc?.dirty || doc.diskChanged) return;
    const timer = setTimeout(() => void save(doc), autoSaveDelay);
    return () => clearTimeout(timer);
  }, [autoSave, autoSaveDelay, doc?.path, doc?.content, doc?.dirty, doc?.diskChanged]);

  // going to another file (or closing the panel) stops that timer: the file left behind is saved then
  const saveLeft = useRef<(path: string) => void>(() => {});
  saveLeft.current = (path) => {
    const left = useWorkbenchStore.getState().bench(id).docs.find((d) => d.path === path);
    if (autoSave && left?.dirty && !left.diskChanged) void save(left);
  };
  useEffect(() => {
    const path = doc?.path;
    return () => { if (path) saveLeft.current(path); };
  }, [id, doc?.path]);

  useEffect(() => { tabsRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [doc?.path]);

  const close = async (target: OpenDoc) => {
    if (target.dirty && !(await askConfirm({
      title: t("Cambios sin guardar"),
      body: t("«{name}» tiene cambios sin guardar. ¿Cerrar sin guardar?", { name: basename(target.path) }),
      confirm: t("Cerrar sin guardar"),
      danger: true,
    }))) return;
    store().close(id, target.path);
  };

  const rel = doc ? relativeTo(wb.root, doc.path) ?? doc.path : "";

  const sendSelection = () => {
    if (!doc) return;
    const sel = cursor && cursor.text ? cursor : null;
    const lines = sel ? (sel.fromLine === sel.toLine ? `${sel.fromLine}` : `${sel.fromLine}-${sel.toLine}`) : `${cursor?.line ?? 1}`;
    const text = sel
      ? `@${rel}:${lines}\n\`\`\`\n${sel.text.length > 6000 ? `${sel.text.slice(0, 6000)}\n…` : sel.text}\n\`\`\`\n`
      : `@${rel}:${lines} `;
    wb.sendToAgent(text);
  };

  const askAgentAboutConflict = (block: ConflictBlock) => {
    wb.sendToAgent(t("Resuelve el conflicto de git en {file} (líneas {from}-{to}): combina «{ours}» y «{theirs}» conservando la intención de ambos lados, quita los marcadores y no toques nada más.", {
      file: rel, from: block.start + 1, to: block.end + 1, ours: block.oursLabel || "HEAD", theirs: block.theirsLabel || t("la otra rama"),
    }));
  };

  const moreMenu = (event: React.MouseEvent) => {
    if (!doc) return;
    menu.open(event, [
      { label: t("Copiar ruta"), run: () => void navigator.clipboard.writeText(doc.path) },
      { label: t("Copiar ruta relativa"), run: () => void navigator.clipboard.writeText(rel) },
      { label: t("Abrir con la aplicación del sistema"), icon: <ExternalLink size={14} />, run: () => void openFileExternal(doc.path).catch((err) => wb.notify(errorText(err), "error")) },
      { separator: true, label: "s" },
      { label: t("Ir a una línea"), hint: "Ctrl+G", run: () => handle.current?.goToLine() },
      { label: t("Recargar desde el disco"), run: () => void store().reloadFromDisk(id, doc.path) },
      { separator: true, label: "s2" },
      { label: t("Cerrar las demás"), run: () => store().closeOthers(id, doc.path) },
      { label: t("Cerrar las guardadas"), run: () => store().closeSaved(id) },
    ]);
  };

  const tabMenu = (event: React.MouseEvent, target: OpenDoc) => menu.open(event, [
    { label: t("Cerrar"), run: () => void close(target) },
    { label: t("Cerrar las demás"), run: () => store().closeOthers(id, target.path) },
    { label: t("Cerrar las guardadas"), run: () => store().closeSaved(id) },
    { separator: true, label: "s" },
    { label: t("Copiar ruta"), run: () => void navigator.clipboard.writeText(target.path) },
  ]);

  if (!doc) return null;
  const isMd = doc.kind === "text" && isMarkdown(doc.path);
  const showPreview = isMd && !!preview[doc.path];
  const timeline = bench?.timeline && bench.timeline === doc.path;
  const media = mediaKindOf(doc.path);

  return <div className="wb-editor">
    <div className="wb-doc-tabs" ref={tabsRef} role="tablist" aria-label={t("Archivos abiertos")}>
      {docs.map((d) => <div key={d.path} role="tab" aria-selected={d.path === doc.path} tabIndex={0}
        className={`wb-doc-tab${d.path === doc.path ? " is-active" : ""}${d.preview ? " is-preview" : ""}${d.dirty ? " is-dirty" : ""}`}
        title={d.path}
        onClick={() => store().setActive(id, d.path)}
        onDoubleClick={() => store().pin(id, d.path)}
        onAuxClick={(e) => { if (e.button === 1) void close(d); }}
        onContextMenu={(e) => tabMenu(e, d)}
        onKeyDown={(e) => { if (e.key === "Enter") store().setActive(id, d.path); }}>
        <span className="wb-doc-name">{basename(d.path)}</span>
        {wb.gitLetters.get(relativeTo(wb.root, d.path) ?? "") && <span className="wb-doc-git" />}
        <button type="button" className="wb-doc-close" aria-label={t("Cerrar {name}", { name: basename(d.path) })} onClick={(e) => { e.stopPropagation(); void close(d); }}>
          <X size={12} />
          {d.dirty && <span className="wb-dirty-dot" />}
        </button>
      </div>)}
    </div>
    <div className="wb-editor-bar">
      <span className="wb-crumbs" title={doc.path}>{rel.split("/").map((part, i, all) => <span key={i} className={i === all.length - 1 ? "is-last" : ""}>{part}</span>)}</span>
      {doc.kind === "text" && <>
        <WbButton label={t("Guardar (Ctrl+S)")} disabled={!doc.dirty} onClick={() => void save()}><Save size={14} /></WbButton>
        <WbButton label={t("Buscar en el archivo (Ctrl+F)")} onClick={() => handle.current?.search()}><Search size={14} /></WbButton>
        {repoRel && <WbButton label={t("Quién cambió cada línea")} active={showBlame} onClick={() => setShowBlame(!showBlame)}><UserRound size={14} /></WbButton>}
        {isMd && <WbButton label={t("Vista previa")} active={showPreview} onClick={() => setPreview((p) => ({ ...p, [doc.path]: !p[doc.path] }))}><Eye size={14} /></WbButton>}
        <WbButton label={t("Enviar al agente (Ctrl+Alt+L)")} onClick={sendSelection}><Bot size={14} /></WbButton>
      </>}
      <WbButton label={t("Historial del archivo")} active={!!timeline} onClick={() => store().set(id, { timeline: timeline ? null : doc.path })}><History size={14} /></WbButton>
      <WbButton label={bench?.maximized ? t("Mostrar el árbol") : t("Ocultar el árbol")} active={bench?.maximized} onClick={() => store().set(id, { maximized: !bench?.maximized })}>
        {bench?.maximized ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
      </WbButton>
      <WbButton label={wide ? t("Panel normal") : t("Panel ancho")} active={wide} onClick={() => useWorkbenchLayout.getState().setWide(!wide)}>{wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</WbButton>
      <WbButton label={t("Más")} onClick={moreMenu}><MoreHorizontal size={14} /></WbButton>
    </div>
    {doc.diskChanged && <div className="wb-banner is-warn" role="alert">
      <FileWarning size={14} /><span>{t("El archivo cambió en el disco y aquí tienes cambios sin guardar.")}</span>
      <button type="button" onClick={() => void store().reloadFromDisk(id, doc.path)}>{t("Recargar")}</button>
      <button type="button" onClick={() => useWorkbenchStore.setState((s) => ({ benches: { ...s.benches, [id]: { ...s.benches[id], docs: s.benches[id].docs.map((d) => d.path === doc.path ? { ...d, diskChanged: false } : d) } } }))}>{t("Mantener el mío")}</button>
    </div>}
    <div className="wb-editor-body">
      {timeline ? <FileTimeline path={doc.path} onClose={() => store().set(id, { timeline: null })} onRestore={(text) => handle.current?.replaceAll(text)} current={doc.kind === "text" ? doc.content : null} />
        : doc.loading ? <p className="wb-empty">{t("Cargando…")}</p>
        : doc.kind === "error" ? <div className="wb-doc-error"><FileWarning size={20} /><p>{doc.error}</p>
          <button type="button" onClick={() => void openFileExternal(doc.path).catch(() => {})}>{t("Abrir con la aplicación del sistema")}</button></div>
        : doc.kind === "media" ? <MediaPreview path={doc.path} url={mediaUrl} kind={media} />
        : showPreview ? <MarkdownPreview text={doc.content} />
        : <CodeEditor docKey={doc.path} path={doc.path} value={doc.content} version={doc.version} openKeys={docs.map((d) => d.path)}
          baseline={baseline} blame={showBlame ? blame : null} reveal={doc.reveal}
          fontSize={fontSize} fontFamily={fontFamily} wrap={wrap}
          onChange={(text) => store().edit(id, doc.path, text)}
          onSave={() => void save()}
          onCursor={setCursor}
          onAskConflict={askAgentAboutConflict}
          onSendSelection={sendSelection}
          handleRef={handle} />}
    </div>
    {doc.kind === "text" && !timeline && <div className="wb-status">
      <span>{t("Lín {line}, col {column}", { line: cursor?.line ?? 1, column: cursor?.column ?? 1 })}</span>
      {cursor?.text && <span>{t("{n} seleccionados", { n: cursor.text.length })}</span>}
      {doc.dirty && <span className="wb-status-dirty">{t("Sin guardar")}</span>}
      <span className="wb-status-grow" />
      <span>{doc.content.includes("\r\n") ? "CRLF" : "LF"}</span>
      <span>{languageName(doc.path)}</span>
    </div>}
    {menu.element}
  </div>;
}

function languageName(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const names: Record<string, string> = { ts: "TypeScript", tsx: "TypeScript JSX", js: "JavaScript", jsx: "JavaScript JSX", mjs: "JavaScript", rs: "Rust", py: "Python", md: "Markdown", json: "JSON", css: "CSS", html: "HTML", toml: "TOML", yml: "YAML", yaml: "YAML", go: "Go", java: "Java", cs: "C#", cpp: "C++", c: "C", sh: "Shell", ps1: "PowerShell", sql: "SQL", xml: "XML", svg: "SVG" };
  return names[ext] ?? (ext ? ext.toUpperCase() : t("Texto"));
}

function MediaPreview({ path, url, kind }: { path: string; url: string | null; kind: ReturnType<typeof mediaKindOf> }) {
  const [zoom, setZoom] = useState(1);
  if (!url) return <p className="wb-empty">{t("Cargando…")}</p>;
  if (kind === "image") return <div className="wb-media" onWheel={(e) => { if (e.ctrlKey) { e.preventDefault(); setZoom((z) => Math.min(6, Math.max(0.2, z + (e.deltaY < 0 ? 0.15 : -0.15)))); } }}>
    <img src={url} alt={basename(path)} style={{ transform: `scale(${zoom})` }} onDoubleClick={() => setZoom(1)} />
  </div>;
  if (kind === "video") return <div className="wb-media"><video src={url} controls playsInline /></div>;
  return <div className="wb-media"><audio src={url} controls /></div>;
}

function MarkdownPreview({ text }: { text: string }) {
  const html = useMemo(() => {
    const raw = marked.parse(text, { async: false, gfm: true }) as string;
    return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
  }, [text]);
  return <div className="wb-markdown" dangerouslySetInnerHTML={{ __html: html }} onClick={(e) => {
    // links open in the system browser, never inside the app
    const a = (e.target as HTMLElement).closest("a");
    if (a) { e.preventDefault(); const href = a.getAttribute("href"); if (href && /^https?:/i.test(href)) void import("../../lib/tauriBridge").then((m) => m.openExternalUrl(href)); }
  }} />;
}

