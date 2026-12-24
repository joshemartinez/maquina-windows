import React, { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Braces, Check, CircleSlash, ClipboardCopy, Copy, CornerDownLeft, FileText, History, Play, RotateCw, Settings2, Sparkles, X } from "lucide-react";
import { t } from "../../../lib/i18n";
import type { TerminalExtras } from "../../../lib/terminalExtras/controller";
import { formatDuration, type CommandBlock } from "../../../lib/terminalExtras/blocks";
import { searchHistory } from "../../../lib/terminalExtras/history";
import { findJson, stripAnsi } from "../../../lib/terminalExtras/output";
import { useSettingsStore } from "../../../store/useSettingsStore";
import { useTerminalExtrasStore, type ExtrasOverlay } from "../../../store/useTerminalExtrasStore";
import { relativeTime } from "../../workbench/format";
import { JsonTree } from "./JsonTree";
import "./terminalExtras.css";

interface Geometry { left: number; top: number; width: number; height: number; cellH: number; cellW: number }

const copy = (text: string) => void navigator.clipboard.writeText(text).catch(() => {});

/** Everything drawn over a terminal's output: command blocks and the panels that act on the command line. */
export function TerminalExtrasLayer({ extras, container, fontFamily, fontSize }: { extras: TerminalExtras; container: HTMLElement | null; fontFamily: string; fontSize: number }) {
  const pane = useTerminalExtrasStore((s) => s.panes[extras.paneId]);
  const terminalAi = useSettingsStore((s) => s.terminalAi);
  const [geo, setGeo] = useState<Geometry | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [hovered, setHovered] = useState<number | null>(null);
  const frame = useRef(0);

  // follow the screen's position and every scroll, write and resize
  useLayoutEffect(() => {
    const term = extras.term;
    const measure = () => {
      frame.current = 0;
      const screen = container?.querySelector<HTMLElement>(".xterm-screen");
      const root = container?.parentElement;
      if (!screen || !root || !term.rows || !term.cols) { setGeo(null); return; }
      const rootRect = root.getBoundingClientRect(), rect = screen.getBoundingClientRect();
      const scale = root.offsetWidth ? rootRect.width / root.offsetWidth : 1;
      const next = { left: (rect.left - rootRect.left) / scale, top: (rect.top - rootRect.top) / scale, width: screen.clientWidth, height: screen.clientHeight, cellH: screen.clientHeight / term.rows, cellW: screen.clientWidth / term.cols };
      setGeo((prev) => prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height ? prev : next);
      redraw();
    };
    const schedule = () => { if (!frame.current) frame.current = requestAnimationFrame(measure); };
    const subs = [term.onScroll(schedule), term.onWriteParsed(schedule), term.onResize(schedule)];
    const observer = new ResizeObserver(schedule);
    if (container) observer.observe(container);
    schedule();
    // the pending frame is cancelled AND forgotten: a frame id left behind would make schedule() a no-op forever
    // when the effect runs again (React StrictMode, or a new container), and the layer would never be measured
    return () => { subs.forEach((s) => s.dispose()); observer.disconnect(); cancelAnimationFrame(frame.current); frame.current = 0; };
  }, [extras, container]);

  const term = extras.term;
  const buffer = term.buffer.active;
  const overlay = pane?.overlay ?? null;
  const close = () => { useTerminalExtrasStore.getState().setOverlay(extras.paneId, null); term.focus(); };
  const openAiSettings = () => { close(); useSettingsStore.getState().openSettings("terminalAi"); };

  const visible = useMemo(() => {
    if (!geo || buffer.type !== "normal") return [];
    const top = buffer.viewportY, bottom = buffer.viewportY + term.rows - 1;
    const cursor = buffer.baseY + buffer.cursorY;
    return extras.blocks.live().filter((b) => b.state !== "prompt").map((block) => {
      const start = block.prompt.line;
      const end = block.end && !block.end.isDisposed ? Math.max(start, block.end.line - 1) : block.state === "running" ? cursor : start;
      return { block, start, end };
    }).filter(({ start, end }) => end >= top && start <= bottom).map(({ block, start, end }) => ({
      block, startVisible: start >= top,
      y: (Math.max(start, top) - top) * geo.cellH,
      h: (Math.min(end, bottom) - Math.max(start, top) + 1) * geo.cellH,
      endY: (Math.min(end + 1, bottom) - top) * geo.cellH,
    }));
  }, [geo, pane?.version, buffer.viewportY, buffer.baseY, buffer.cursorY, term.rows]);

  if (!geo) return null;
  const selected = pane?.selected ?? null;
  const lastDone = [...extras.blocks.blocks].reverse().find((b) => b.state === "done");
  const failedBadge = terminalAi.showFailedBadge && lastDone && lastDone.exitCode !== null && lastDone.exitCode !== 0 ? visible.find((v) => v.block === lastDone) : undefined;
  const toolbarFor = visible.find((v) => v.block.id === (hovered ?? selected));

  return <div className="tx-layer" style={{ left: geo.left, top: geo.top, width: geo.width, height: geo.height, fontFamily }}>
    {visible.map(({ block, y, h }) => <div key={block.id}
      className={`tx-gutter ${block.state === "running" ? "is-running" : block.exitCode === 0 ? "is-ok" : block.exitCode === null ? "is-unknown" : "is-failed"}${selected === block.id ? " is-selected" : ""}`}
      style={{ top: y, height: Math.max(h, geo.cellH) }}
      onMouseEnter={() => setHovered(block.id)} onMouseLeave={() => setHovered((v) => (v === block.id ? null : v))}
      onClick={() => useTerminalExtrasStore.getState().select(extras.paneId, selected === block.id ? null : block.id)}
      title={block.command} />)}
    {selected !== null && visible.some((v) => v.block.id === selected) && (() => {
      const v = visible.find((x) => x.block.id === selected)!;
      return <div className="tx-selection" style={{ top: v.y, height: Math.max(v.h, geo.cellH) }} />;
    })()}
    {toolbarFor && toolbarFor.startVisible && <BlockToolbar block={toolbarFor.block} extras={extras} top={toolbarFor.y} cellH={geo.cellH} showFixButton={terminalAi.showBlockFixButton}
      onEnter={() => setHovered(toolbarFor.block.id)} onLeave={() => setHovered(null)} />}
    {failedBadge && !toolbarFor && overlay?.kind !== "explain" && <button type="button" className="tx-failed-badge" style={{ top: Math.min(geo.height - geo.cellH, failedBadge.endY) }}
      onClick={() => void extras.explain(failedBadge.block.id)}>
      <AlertTriangle size={12} />{t("Falló ({code})", { code: failedBadge.block.exitCode ?? "?" })}<span>·</span><Sparkles size={12} />{t("Explicar y arreglar")}
    </button>}
    {overlay?.kind === "history" && <HistorySearch extras={extras} initial={overlay.query} onClose={close} />}
    {overlay?.kind === "complete" && <CompletionMenu extras={extras} overlay={overlay} geo={geo} fontSize={fontSize} />}
    {overlay?.kind === "nl" && <Card className="is-nl" onClose={close} onConfigure={openAiSettings}>
      <p className="tx-card-title"><Sparkles size={14} /><span>{overlay.request}</span>{overlay.source && <span className="tx-card-source" data-no-i18n="">{overlay.source}</span>}</p>
      {overlay.status === "loading" && <p className="tx-muted"><span className="tx-spinner" />{t("Pensando el comando…")}</p>}
      {overlay.status === "error" && <p className="tx-error">{overlay.error}</p>}
      {overlay.status === "ready" && overlay.command && <>
        <code className="tx-command">{overlay.command}</code>
        {overlay.note && <p className="tx-muted">{overlay.note}</p>}
        <div className="tx-actions">
          <button type="button" onClick={() => { close(); extras.replaceInput(overlay.command!); }}><CornerDownLeft size={13} />{t("Escribirlo")}<kbd>↵</kbd></button>
          <button type="button" className="is-primary" onClick={() => { close(); extras.replaceInput(overlay.command!, true); }}><Play size={13} />{t("Ejecutar")}<kbd>Ctrl ↵</kbd></button>
        </div>
      </>}
    </Card>}
    {overlay?.kind === "guard" && <Card className="is-guard" onClose={close}>
      <p className="tx-card-title"><AlertTriangle size={15} />{t("¿Seguro que quieres ejecutarlo?")}</p>
      <p>{t(overlay.reason)}</p>
      <code className="tx-command">{overlay.command}</code>
      <div className="tx-actions">
        <button type="button" autoFocus onClick={close}><CircleSlash size={13} />{t("Cancelar")}<kbd>Esc</kbd></button>
        <button type="button" className="is-danger" onClick={() => extras.confirmGuarded()}><Play size={13} />{t("Ejecutar igualmente")}</button>
      </div>
    </Card>}
    {overlay?.kind === "explain" && <ExplainCard extras={extras} overlay={overlay} onClose={close} onConfigure={openAiSettings} />}
    {overlay?.kind === "output" && <OutputViewer extras={extras} blockId={overlay.blockId} onClose={close} />}
  </div>;
}

function BlockToolbar({ block, extras, top, cellH, showFixButton, onEnter, onLeave }: { block: CommandBlock; extras: TerminalExtras; top: number; cellH: number; showFixButton: boolean; onEnter: () => void; onLeave: () => void }) {
  const failed = block.state === "done" && block.exitCode !== null && block.exitCode !== 0;
  const duration = block.startedAt ? (block.finishedAt ?? Date.now()) - block.startedAt : null;
  const store = useTerminalExtrasStore.getState();
  return <div className="tx-toolbar" style={{ top: Math.max(0, top - Math.max(0, 26 - cellH) / 2) }} onMouseEnter={onEnter} onMouseLeave={onLeave}>
    <span className={`tx-status ${block.state === "running" ? "is-running" : failed ? "is-failed" : "is-ok"}`}>
      {block.state === "running" ? <span className="tx-spinner" /> : failed ? <X size={11} /> : <Check size={11} />}
      {block.state === "running" ? t("En curso") : failed ? t("Código {code}", { code: block.exitCode ?? "?" }) : t("Bien")}
      {duration !== null && <small>{formatDuration(duration)}</small>}
    </span>
    <button type="button" title={t("Copiar el comando")} aria-label={t("Copiar el comando")} onClick={() => copy(block.command)}><Copy size={13} /></button>
    <button type="button" title={t("Copiar la salida")} aria-label={t("Copiar la salida")} disabled={block.state !== "done"} onClick={() => copy(stripAnsi(block.output || extras.blocks.readOutput(block)))}><ClipboardCopy size={13} /></button>
    <button type="button" title={t("Ver la salida")} aria-label={t("Ver la salida")} disabled={block.state !== "done"} onClick={() => store.setOverlay(extras.paneId, { kind: "output", blockId: block.id })}><FileText size={13} /></button>
    <button type="button" title={t("Volver a ejecutar")} aria-label={t("Volver a ejecutar")} disabled={block.state === "running"} onClick={() => extras.run(block.command)}><RotateCw size={13} /></button>
    {failed && showFixButton && <button type="button" className="is-ai" title={t("Explicar y arreglar")} onClick={() => void extras.explain(block.id)}><Sparkles size={13} />{t("Arreglar")}</button>}
  </div>;
}

function Card({ className = "", children, onClose, onConfigure }: { className?: string; children: React.ReactNode; onClose: () => void; onConfigure?: () => void }) {
  // Esc closes it also when the focus is on one of its buttons (the guard focuses «Cancelar» by itself)
  return <div className={`tx-card ${className}`} role="dialog" onMouseDown={(e) => e.stopPropagation()}
    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
    <div className="tx-card-corner">
      {onConfigure && <button type="button" className="tx-card-close" title={t("Configurar AI Doctor")} aria-label={t("Configurar AI Doctor")} onClick={onConfigure}><Settings2 size={13} /></button>}
      <button type="button" className="tx-card-close" aria-label={t("Cerrar")} onClick={onClose}><X size={13} /></button>
    </div>
    {children}
  </div>;
}

function ExplainCard({ extras, overlay, onClose, onConfigure }: { extras: TerminalExtras; overlay: Extract<ExtrasOverlay, { kind: "explain" }>; onClose: () => void; onConfigure: () => void }) {
  const block = extras.block(overlay.blockId);
  return <Card className="is-explain" onClose={onClose} onConfigure={onConfigure}>
    <p className="tx-card-title"><Sparkles size={14} /><span>{t("Por qué falló")}</span>{overlay.source && <span className="tx-card-source" data-no-i18n="">{overlay.source}</span>}</p>
    {block && <code className="tx-command is-small">{block.command}</code>}
    {overlay.status === "loading" && <p className="tx-muted"><span className="tx-spinner" />{t("Leyendo el error…")}</p>}
    {overlay.status === "error" && <p className="tx-error">{overlay.error}</p>}
    {overlay.status === "ready" && <>
      <p className="tx-explanation">{overlay.explanation}</p>
      {overlay.command && <>
        <p className="tx-muted">{t("Comando corregido:")}</p>
        <code className="tx-command">{overlay.command}</code>
        <div className="tx-actions">
          <button type="button" onClick={() => copy(overlay.command!)}><Copy size={13} />{t("Copiar")}</button>
          <button type="button" onClick={() => { onClose(); extras.replaceInput(overlay.command!); }}><CornerDownLeft size={13} />{t("Escribirlo")}</button>
          <button type="button" className="is-primary" onClick={() => { onClose(); extras.run(overlay.command!); }}><Play size={13} />{t("Ejecutar")}</button>
        </div>
      </>}
    </>}
  </Card>;
}

function HistorySearch({ extras, initial, onClose }: { extras: TerminalExtras; initial: string; onClose: () => void }) {
  const [query, setQuery] = useState(initial);
  const [onlyHere, setOnlyHere] = useState(false);
  const [failed, setFailed] = useState(false);
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const results = useMemo(() => searchHistory(query, { cwd: extras.cwd(), onlyHere, failedOnly: failed, limit: 150 }), [query, onlyHere, failed]);
  useEffect(() => setIndex(0), [query, onlyHere, failed]);
  useEffect(() => { listRef.current?.children[index]?.scrollIntoView({ block: "nearest" }); }, [index]);
  const pick = (command: string, run: boolean) => { onClose(); extras.replaceInput(command, run); };
  return <div className="tx-history" role="dialog" aria-label={t("Historial de comandos")} onMouseDown={(e) => e.stopPropagation()}>
    <div className="tx-history-search">
      <History size={14} />
      <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("Busca en todos los comandos que has ejecutado")} spellCheck={false}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); onClose(); }
          else if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(results.length - 1, i + 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
          else if (e.key === "Enter" && results[index]) { e.preventDefault(); pick(results[index].entry.command, e.ctrlKey); }
        }} />
      <label className={onlyHere ? "is-on" : ""}><input type="checkbox" checked={onlyHere} onChange={(e) => setOnlyHere(e.target.checked)} />{t("Solo aquí")}</label>
      <label className={failed ? "is-on" : ""}><input type="checkbox" checked={failed} onChange={(e) => setFailed(e.target.checked)} />{t("Fallidos")}</label>
    </div>
    <div className="tx-history-list" ref={listRef} role="listbox">
      {results.map((match, i) => {
        const marks = new Set(match.positions);
        const e = match.entry;
        return <button key={e.command} type="button" role="option" aria-selected={i === index} className={i === index ? "is-active" : ""}
          onMouseEnter={() => setIndex(i)} onClick={() => pick(e.command, false)} onDoubleClick={() => pick(e.command, true)}>
          <span className={`tx-dot ${e.exitCode === 0 ? "is-ok" : e.exitCode === null ? "" : "is-failed"}`} />
          <code>{[...e.command].map((ch, k) => (marks.has(k) ? <mark key={k}>{ch}</mark> : ch))}</code>
          <small>{e.cwd.split(/[\\/]/).filter(Boolean).pop() ?? ""}{match.runs > 1 ? ` · ×${match.runs}` : ""} · {relativeTime(e.at)}{e.durationMs !== null ? ` · ${formatDuration(e.durationMs)}` : ""}</small>
        </button>;
      })}
      {!results.length && <p className="tx-muted tx-pad">{query ? t("Ningún comando coincide") : t("Aún no hay comandos en el historial")}</p>}
    </div>
    <p className="tx-history-hint">{t("↵ escribirlo · Ctrl+↵ ejecutarlo · Esc cerrar")}</p>
  </div>;
}

function CompletionMenu({ extras, overlay, geo, fontSize }: { extras: TerminalExtras; overlay: { word: string; items: string[]; index: number; loading?: boolean }; geo: Geometry; fontSize: number }) {
  const buffer = extras.term.buffer.active;
  const left = Math.min(geo.width - 220, buffer.cursorX * geo.cellW - overlay.word.length * geo.cellW);
  const below = (buffer.cursorY + 1) * geo.cellH;
  const up = below + 220 > geo.height;
  return <div className="tx-complete" role="listbox" style={{ left: Math.max(0, left), ...(up ? { bottom: geo.height - buffer.cursorY * geo.cellH } : { top: below }), fontSize }}>
    {overlay.loading && <p className="tx-muted tx-pad"><span className="tx-spinner" /></p>}
    {!overlay.loading && !overlay.items.length && <p className="tx-muted tx-pad">{t("Sin sugerencias aquí")}</p>}
    {overlay.items.map((item, i) => <button key={item} type="button" role="option" aria-selected={i === overlay.index} className={i === overlay.index ? "is-active" : ""}
      onMouseDown={(e) => { e.preventDefault(); extras.acceptCompletion(item, overlay.word); }}>{item}</button>)}
  </div>;
}

function OutputViewer({ extras, blockId, onClose }: { extras: TerminalExtras; blockId: number; onClose: () => void }) {
  const block = extras.block(blockId);
  const text = useMemo(() => stripAnsi(block ? block.output || extras.blocks.readOutput(block) : ""), [block]);
  const json = useMemo(() => findJson(text), [text]);
  const [view, setView] = useState<"text" | "json">(json !== undefined ? "json" : "text");
  const [filter, setFilter] = useState("");
  const lines = useMemo(() => (filter ? text.split("\n").filter((l) => l.toLowerCase().includes(filter.toLowerCase())) : text.split("\n")), [text, filter]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  if (!block) return null;
  return createPortal(<div className="tx-viewer-scrim" onMouseDown={onClose}>
    <div className="tx-viewer" role="dialog" aria-label={t("Salida del comando")} onMouseDown={(e) => e.stopPropagation()}>
      <div className="tx-viewer-head">
        <code>{block.command}</code>
        <span className={`tx-status ${block.exitCode === 0 ? "is-ok" : "is-failed"}`}>{block.exitCode === 0 ? <Check size={11} /> : <X size={11} />}{block.startedAt && block.finishedAt ? formatDuration(block.finishedAt - block.startedAt) : ""}</span>
        <span className="tx-grow" />
        {json !== undefined && <div className="tx-seg">
          <button type="button" aria-pressed={view === "json"} onClick={() => setView("json")}><Braces size={13} />JSON</button>
          <button type="button" aria-pressed={view === "text"} onClick={() => setView("text")}><FileText size={13} />{t("Texto")}</button>
        </div>}
        <button type="button" className="tx-icon" title={t("Copiar la salida")} onClick={() => copy(view === "json" ? JSON.stringify(json, null, 2) : text)}><ClipboardCopy size={14} /></button>
        <button type="button" className="tx-icon" title={t("Cerrar")} onClick={onClose}><X size={14} /></button>
      </div>
      {view === "text" && <input className="tx-viewer-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("Filtrar líneas")} />}
      <div className="tx-viewer-body">
        {view === "json" ? <JsonTree value={json} /> : <pre>{lines.join("\n") || t("(sin salida)")}</pre>}
      </div>
      <p className="tx-history-hint">{(() => { const n = text ? text.split("\n").length : 0; return t(n === 1 ? "1 línea" : "{n} líneas", { n }); })()}</p>
    </div>
  </div>, document.body);
}
