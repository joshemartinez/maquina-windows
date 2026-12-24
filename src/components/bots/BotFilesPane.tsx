import { askConfirm, UNSAVED } from "../ui/ask";
import React, { useEffect, useRef, useState } from "react";
import { FolderOpen, FileText, ArrowUp, RefreshCw, Save, X, ExternalLink, MessageSquare } from "lucide-react";
import { listDirectory, readTextFile, writeTextFile, openInExplorer, openFileExternal, getMediaStreamUrl, type FileEntry } from "../../lib/tauriBridge";
import type { TeamAgent } from "../../lib/team";

interface FileDraft { root: string; path: string; file: FileEntry | null; text: string; saved: string; media: string | null; binary: boolean }
const drafts = new Map<string, FileDraft>();
export const discardBotFileDraft = (id: string) => drafts.delete(id);
let unloadGuard = false;

const mediaKind = (ext: string) => /^(png|jpg|jpeg|webp|gif|svg|avif|bmp)$/i.test(ext) ? "image" : /^(mp4|webm|mov)$/i.test(ext) ? "video" : /^(mp3|wav|ogg|m4a|flac)$/i.test(ext) ? "audio" : ext === "pdf" ? "pdf" : null;
export function BotFilesPane({ agent, thread, active }: { agent: TeamAgent; thread: string; active: boolean }) {
  const roots = [agent.workspace, ...agent.projectDirs].filter(Boolean);
  const previous = drafts.get(agent.id);
  const [root, setRoot] = useState(previous?.root ?? roots[0] ?? "");
  const [path, setPath] = useState(previous?.path ?? root);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [file, setFile] = useState<FileEntry | null>(previous?.file ?? null);
  const currentFile = useRef(file); currentFile.current = file;
  const [text, setText] = useState(previous?.text ?? "");
  const [saved, setSaved] = useState(previous?.saved ?? "");
  const [media, setMedia] = useState<string | null>(previous?.media ?? null);
  const [binary, setBinary] = useState(previous?.binary ?? false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const dirty = !!file && !media && !binary && text !== saved;
  const canLeave = async () => !dirty || askConfirm(UNSAVED());
  const load = async () => {
    const n = ++generation.current; setBusy(true); setError(null);
    try { const list = await listDirectory(path); if (n === generation.current) setEntries(list); } catch (e) { if (n === generation.current) setError(String(e)); } finally { if (n === generation.current) setBusy(false); }
  };
  useEffect(() => { void load(); return () => { generation.current++; }; }, [path]);
  useEffect(() => { if (!active || file) return; const timer = setInterval(() => void load(), 3000); return () => clearInterval(timer); }, [active, path, file]);
  useEffect(() => { drafts.set(agent.id, { root, path, file, text, saved, media, binary }); }, [agent.id, root, path, file, text, saved, media, binary]);
  useEffect(() => {
    if (unloadGuard) return;
    unloadGuard = true;
    window.addEventListener("beforeunload", (e) => { if ([...drafts.values()].some((d) => d.file && !d.media && d.text !== d.saved)) e.preventDefault(); });
  }, []);
  const open = async (entry: FileEntry) => {
    if (!(await canLeave())) return;
    if (entry.is_dir) { setFile(null); setPath(entry.path); return; }
    setBinary(false);
    const n = ++generation.current; setBusy(true); setError(null);
    try {
      const kind = mediaKind(entry.extension);
      if (kind) { const url = await getMediaStreamUrl(entry.path); if (n === generation.current) { setFile(entry); setMedia(url); setText(""); setSaved(""); } }
      else { const content = await readTextFile(entry.path); if (n === generation.current) { setFile(entry); setMedia(null); setText(content); setSaved(content); } }
    } catch (e) { if (n === generation.current) { setFile(entry); setBinary(true); setMedia(null); setText(""); setSaved(""); setError(String(e)); } } finally { if (n === generation.current) setBusy(false); }
  };
  const save = async () => { if (!file || binary) return; const content = text; setBusy(true); try { await writeTextFile(file.path, content); const d = drafts.get(agent.id); if (d?.file?.path === file.path) drafts.set(agent.id, { ...d, saved: content }); if (currentFile.current?.path === file.path) setSaved(content); setError(null); } catch (e) { setError(String(e)); } finally { setBusy(false); } };
  const insert = () => file && window.dispatchEvent(new CustomEvent("maquina:bot-insert-text", { detail: { agentId: agent.id, thread, text: `@${file.path}` } }));
  const btn = "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-neutral-400 hover:bg-neutral-800 hover:text-white disabled:opacity-30 cursor-pointer";
  const kind = file ? mediaKind(file.extension) : null;
  return <div data-unsaved-file={dirty ? "" : undefined} className="flex min-h-0 flex-1 flex-col">
    <div className="flex min-h-11 shrink-0 items-center gap-1 border-b border-neutral-800 px-2">
      {file ? <><button type="button" aria-label="Volver a archivos" onClick={() => void canLeave().then((leave) => { if (leave) { generation.current++; setFile(null); } })} className={btn}><X className="h-4 w-4" /></button><span title={file.path} className="min-w-0 flex-1 truncate text-xs text-white">{file.name}{dirty ? " *" : ""}</span>
        <button type="button" aria-label="Mencionar archivo en el chat" onClick={insert} className={btn}><MessageSquare className="h-4 w-4" /></button>
        {!media && !binary && <button type="button" aria-label="Guardar archivo" disabled={!dirty || busy} onClick={() => void save()} className={btn}><Save className="h-4 w-4" /></button>}
        <button type="button" aria-label="Abrir con la aplicación del sistema" onClick={() => void openFileExternal(file.path).catch((e) => setError(String(e)))} className={btn}><ExternalLink className="h-4 w-4" /></button>
        <button type="button" aria-label="Mostrar en el explorador" onClick={() => void openInExplorer(file.path).catch((e) => setError(String(e)))} className={btn}><ExternalLink className="h-4 w-4" /></button></>
        : <><button type="button" aria-label="Subir carpeta" disabled={path.replace(/[\\/]+$/, "") === root.replace(/[\\/]+$/, "")} onClick={() => setPath(path.replace(/[\\/][^\\/]+[\\/]*$/, "") || root)} className={btn}><ArrowUp className="h-4 w-4" /></button><span title={path} className="min-w-0 flex-1 truncate text-xs text-neutral-400">{path}</span><button type="button" aria-label="Actualizar archivos" disabled={busy} onClick={() => void load()} className={btn}><RefreshCw className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} /></button></>}
    </div>
    {error && <p role="alert" className="p-3 text-xs text-red-400 break-words">{error}</p>}
    {file ? (media ? <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-2">{kind === "image" ? <img src={media} alt={file.name} className="max-h-full max-w-full object-contain" /> : kind === "video" ? <video src={media} controls className="max-h-full max-w-full" /> : kind === "audio" ? <audio src={media} controls /> : <iframe src={media} title={file.name} className="h-full w-full border-0" />}</div>
      : binary ? <p className="p-5 text-center text-xs text-neutral-500">Abre este archivo con la aplicación del sistema.</p> : <textarea aria-label="Contenido del archivo" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } }} className="min-h-0 flex-1 resize-none bg-neutral-950 p-3 font-mono text-xs leading-relaxed text-neutral-200 outline-none" />)
      : <><div className="space-y-2 p-3"><select aria-label="Carpeta del bot" value={root} onChange={(e) => { setRoot(e.target.value); setPath(e.target.value); }} className="h-8 w-full rounded-lg bg-neutral-900 px-2 text-xs text-white">{roots.map((r) => <option key={r} value={r}>{r === agent.workspace ? "Carpeta del bot" : r}</option>)}</select><input aria-label="Buscar archivos" placeholder="Buscar archivos" value={query} onChange={(e) => setQuery(e.target.value)} className="h-8 w-full rounded-lg bg-neutral-900 px-2 text-xs text-white outline-none" /></div>
        <div className="min-h-0 flex-1 overflow-auto p-2">{entries.filter((e) => e.name.toLowerCase().includes(query.toLowerCase())).sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name)).map((e) => <button key={e.path} type="button" onClick={() => void open(e)} className="flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-neutral-300 hover:bg-neutral-900 cursor-pointer">{e.is_dir ? <FolderOpen className="h-4 w-4 shrink-0 text-amber-400" /> : <FileText className="h-4 w-4 shrink-0 text-neutral-500" />}<span className="truncate">{e.name}</span></button>)}{!busy && entries.length === 0 && <p className="p-3 text-xs text-neutral-500">Esta carpeta está vacía.</p>}</div></>}
  </div>;
}
