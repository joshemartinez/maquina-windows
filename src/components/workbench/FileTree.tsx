import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown, ChevronRight, ClipboardCopy, Copy, Crosshair, ExternalLink, File, FileCode, FileImage, FileJson, FileText, Folder, FolderOpen, FolderPlus,
  FilePlus, History, ListCollapse, Pencil, RefreshCw, Search, SquareTerminal, Trash2, Bot, Files,
} from "lucide-react";
import { t } from "../../lib/i18n";
import { IS_LINUX } from "../../lib/platform";
import { createFsItem, deleteFsItem, listDirectory, openInExplorer, renameFsItem, type FileEntry } from "../../lib/tauriBridge";
import { copyPath, errorText } from "../../lib/workbench/api";
import { activeFolders } from "../../lib/workbench/activity";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useTerminalViewStore } from "../../store/useTerminalViewStore";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { CliAgentIcon } from "../ui/CliToolIcon";
import { DirectoryPickerModal } from "../layout/DirectoryPickerModal";
import { useWorkbench } from "./WorkbenchContext";
import { basename, extensionOf, joinPath, mediaKindOf, relativeTo, terminalPath } from "./format";
import { statusTone, useContextMenu, useDialogs, validName, WbButton, type MenuItem } from "./ui";

interface Row { entry: FileEntry; rel: string; depth: number }

const MAX_CHILDREN = 3000;
const EXPANDED_KEY = "maquina_workbench_expanded";
const CODE = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php", "swift", "lua", "sh", "ps1", "vue", "svelte", "css", "scss", "html", "sql"]);

function FileIcon({ entry, open }: { entry: FileEntry; open?: boolean }) {
  if (entry.is_dir) return open ? <FolderOpen size={14} className="wb-ico is-folder" /> : <Folder size={14} className="wb-ico is-folder" />;
  const ext = extensionOf(entry.name);
  if (mediaKindOf(entry.name) === "image") return <FileImage size={14} className="wb-ico is-image" />;
  if (ext === "json" || ext === "jsonc") return <FileJson size={14} className="wb-ico is-json" />;
  if (ext === "md" || ext === "mdx" || ext === "txt") return <FileText size={14} className="wb-ico is-doc" />;
  if (CODE.has(ext)) return <FileCode size={14} className={`wb-ico is-code ext-${ext}`} />;
  return <File size={14} className="wb-ico" />;
}

function loadExpanded(root: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) || "{}")[root] ?? []); } catch { return new Set(); }
}
function saveExpanded(root: string, expanded: Set<string>) {
  try {
    const all = JSON.parse(localStorage.getItem(EXPANDED_KEY) || "{}");
    all[root] = [...expanded].slice(0, 300);
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(all));
  } catch { /* ignore */ }
}

export function FileTree({ active }: { active: boolean }) {
  const wb = useWorkbench();
  const { root, id } = wb;
  const showHidden = useSettingsStore((s) => s.showHiddenFiles);
  const activeDoc = useWorkbenchStore((s) => s.benches[id]?.active ?? null);
  const [children, setChildren] = useState<Map<string, FileEntry[]>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpanded(root));
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [drag, setDrag] = useState<{ name: string; x: number; y: number; target: "terminal" | "folder" | null } | null>(null);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const menu = useContextMenu();
  const dialogs = useDialogs();
  const listRef = useRef<HTMLDivElement>(null);
  const folderButtonRef = useRef<HTMLButtonElement>(null);
  const [folderAnchor, setFolderAnchor] = useState<DOMRect | null>(null);
  const suppressClick = useRef(false);
  const childrenRef = useRef(children);
  childrenRef.current = children;

  const abs = useCallback((rel: string) => rel ? joinPath(root, rel) : root, [root]);

  const load = useCallback(async (rel: string) => {
    try {
      const list = await listDirectory(abs(rel));
      setChildren((prev) => new Map(prev).set(rel, list));
      if (!rel) setError(null);
    } catch (err) {
      if (!rel) setError(errorText(err));
      setChildren((prev) => { const next = new Map(prev); next.delete(rel); return next; });
    }
  }, [abs]);

  const reloadAll = useCallback(async () => {
    setLoading(true);
    await Promise.all([...new Set(["", ...childrenRef.current.keys()])].map((rel) => load(rel)));
    setLoading(false);
  }, [load]);

  // a new project: start from its top folder and the folders that were open last time
  useEffect(() => {
    setChildren(new Map());
    const opened = loadExpanded(root);
    setExpanded(opened);
    if (!root) return;
    void load("");
    for (const rel of opened) void load(rel);
  }, [root]);
  useEffect(() => { saveExpanded(root, expanded); }, [expanded, root]);

  // files changed on disk: reload the folders that hold them
  useEffect(() => wb.onFsChange((paths, overflow) => {
    if (overflow) { void reloadAll(); return; }
    const dirs = new Set<string>();
    for (const path of paths) {
      dirs.add(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
      // a changed folder that is loaded: its own listing may have changed too
      if (childrenRef.current.has(path)) dirs.add(path);
    }
    for (const dir of dirs) if (childrenRef.current.has(dir)) void load(dir);
  }), [wb.onFsChange, load, reloadAll]);

  const toggle = (rel: string, open?: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      const willOpen = open ?? !next.has(rel);
      if (willOpen) { next.add(rel); if (!childrenRef.current.has(rel)) void load(rel); } else next.delete(rel);
      return next;
    });
  };

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (rel: string, depth: number) => {
      const list = children.get(rel);
      if (!list) return;
      let shown = 0;
      for (const entry of list) {
        if (entry.name === ".git" && entry.is_dir) continue;
        if (!showHidden && entry.name.startsWith(".")) continue;
        if (++shown > MAX_CHILDREN) break;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        out.push({ entry, rel: childRel, depth });
        if (entry.is_dir && expanded.has(childRel)) walk(childRel, depth + 1);
      }
    };
    walk("", 0);
    return out;
  }, [children, expanded, showHidden]);

  const activityFolders = useMemo(() => activeFolders(wb.activity.keys()), [wb.activity]);
  const changedFolders = useMemo(() => activeFolders(wb.gitLetters.keys()), [wb.gitLetters]);
  const now = Date.now();

  // the open file's folders unfold, so the tree can show where it is
  const reveal = useCallback(async (path: string | null) => {
    if (!path) return;
    const rel = relativeTo(root, path);
    if (!rel) return;
    const parts = rel.split("/");
    const folders = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
    for (const folder of folders) if (!childrenRef.current.has(folder)) await load(folder);
    setExpanded((prev) => new Set([...prev, ...folders]));
    setSelected(rel);
    requestAnimationFrame(() => listRef.current?.querySelector(`[data-rel="${CSS.escape(rel)}"]`)?.scrollIntoView({ block: "nearest" }));
  }, [root, load]);

  const openFile = (row: Row, preview: boolean) => {
    setSelected(row.rel);
    if (row.entry.is_dir) { toggle(row.rel); return; }
    wb.open(row.entry.path, { preview });
  };

  // ---------- file operations ----------
  const create = (parentRel: string, isDir: boolean) => dialogs.prompt({
    title: isDir ? t("Nueva carpeta") : t("Nuevo archivo"),
    label: parentRel ? t("Dentro de {folder}", { folder: parentRel }) : t("En la carpeta del proyecto"),
    placeholder: isDir ? "carpeta" : "archivo.ts",
    confirm: t("Crear"),
    validate: validName,
    run: async (name) => {
      const rel = parentRel ? `${parentRel}/${name}` : name;
      try {
        await createFsItem(abs(rel), isDir);
        if (parentRel) toggle(parentRel, true);
        await load(parentRel);
        if (name.includes("/")) await reloadAll();
        setSelected(rel);
        if (!isDir) wb.open(abs(rel));
      } catch (err) { wb.notify(errorText(err), "error"); }
    },
  });

  const rename = (row: Row) => dialogs.prompt({
    title: t("Renombrar"), label: row.rel, value: row.entry.name, confirm: t("Renombrar"), validate: validName,
    run: async (name) => {
      if (name === row.entry.name) return;
      const parentRel = row.rel.includes("/") ? row.rel.slice(0, row.rel.lastIndexOf("/")) : "";
      const target = abs(parentRel ? `${parentRel}/${name}` : name);
      try {
        await renameFsItem(row.entry.path, target);
        useWorkbenchStore.getState().renamed(id, row.entry.path, target);
        await load(parentRel);
      } catch (err) { wb.notify(errorText(err), "error"); }
    },
  });

  const remove = (row: Row) => dialogs.confirm({
    title: row.entry.is_dir ? t("¿Eliminar la carpeta «{name}»?", { name: row.entry.name }) : t("¿Eliminar «{name}»?", { name: row.entry.name }),
    body: row.entry.is_dir ? t("Se borrará con todo su contenido. No se puede deshacer.") : t("No se puede deshacer."),
    confirm: t("Eliminar"), danger: true,
    run: async () => {
      try {
        await deleteFsItem(row.entry.path);
        useWorkbenchStore.getState().removed(id, row.entry.path);
        await load(row.rel.includes("/") ? row.rel.slice(0, row.rel.lastIndexOf("/")) : "");
      } catch (err) { wb.notify(errorText(err), "error"); }
    },
  });

  const duplicate = async (row: Row) => {
    const parentRel = row.rel.includes("/") ? row.rel.slice(0, row.rel.lastIndexOf("/")) : "";
    const dot = row.entry.is_dir ? -1 : row.entry.name.lastIndexOf(".");
    const stem = dot > 0 ? row.entry.name.slice(0, dot) : row.entry.name;
    const ext = dot > 0 ? row.entry.name.slice(dot) : "";
    const siblings = new Set((children.get(parentRel) ?? []).map((e) => e.name.toLowerCase()));
    let n = 1, name = `${stem} copia${ext}`;
    while (siblings.has(name.toLowerCase())) name = `${stem} copia ${++n}${ext}`;
    try {
      await copyPath(row.entry.path, abs(parentRel ? `${parentRel}/${name}` : name));
      await load(parentRel);
    } catch (err) { wb.notify(errorText(err), "error"); }
  };

  const copyText = (text: string, what: string) => { void navigator.clipboard.writeText(text).then(() => wb.notify(what, "done")).catch(() => {}); };

  const rowMenu = (event: React.MouseEvent, row: Row | null) => {
    const folderRel = row ? (row.entry.is_dir ? row.rel : row.rel.includes("/") ? row.rel.slice(0, row.rel.lastIndexOf("/")) : "") : "";
    const items: MenuItem[] = [];
    if (row && !row.entry.is_dir) items.push(
      { label: t("Abrir"), icon: <File size={14} />, run: () => wb.open(row.entry.path) },
      { label: t("Historial del archivo"), icon: <History size={14} />, run: () => { wb.open(row.entry.path); useWorkbenchStore.getState().set(id, { timeline: row.entry.path }); } },
      { separator: true, label: "s1" },
    );
    items.push(
      { label: t("Nuevo archivo"), icon: <FilePlus size={14} />, run: () => create(folderRel, false) },
      { label: t("Nueva carpeta"), icon: <FolderPlus size={14} />, run: () => create(folderRel, true) },
    );
    if (row) items.push(
      { separator: true, label: "s2" },
      { label: t("Renombrar"), icon: <Pencil size={14} />, hint: "F2", run: () => rename(row) },
      { label: t("Duplicar"), icon: <Files size={14} />, run: () => void duplicate(row) },
      { label: t("Eliminar"), icon: <Trash2 size={14} />, hint: "Supr", danger: true, run: () => remove(row) },
      { separator: true, label: "s3" },
      { label: t("Copiar ruta"), icon: <Copy size={14} />, run: () => copyText(row.entry.path, t("Ruta copiada")) },
      { label: t("Copiar ruta relativa"), icon: <ClipboardCopy size={14} />, run: () => copyText(row.rel, t("Ruta copiada")) },
      { label: t("Insertar la ruta en la terminal"), icon: <SquareTerminal size={14} />, run: () => wb.insertText(terminalPath(row.entry.path)) },
      { label: t("Mencionar al agente"), icon: <Bot size={14} />, run: () => wb.sendToAgent(`@${row.rel} `) },
    );
    items.push(
      { separator: true, label: "s4" },
      { label: t("Buscar en esta carpeta"), icon: <Search size={14} />, run: () => useWorkbenchStore.getState().searchFor(id, "", folderRel ? `${folderRel}/**` : "") },
      { label: t("Abrir una terminal aquí"), icon: <SquareTerminal size={14} />, run: () => useTerminalViewStore.getState().add(useTerminalViewStore.getState().stations.find((s) => s.id === id)?.workspaceId ?? "", { cwd: abs(folderRel) }) },
      { label: t(IS_LINUX ? "Mostrar en el gestor de archivos" : "Mostrar en el Explorador de Windows"), icon: <ExternalLink size={14} />, run: () => void openInExplorer(row ? row.entry.path : root) },
    );
    menu.open(event, items);
  };

  // ---------- keyboard ----------
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!rows.length) return;
    const index = Math.max(0, rows.findIndex((r) => r.rel === selected));
    const row = rows[index];
    const move = (to: number) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
      setSelected(next.rel);
      listRef.current?.querySelector(`[data-rel="${CSS.escape(next.rel)}"]`)?.scrollIntoView({ block: "nearest" });
    };
    if (event.key === "ArrowDown") { event.preventDefault(); move(selected ? index + 1 : 0); }
    else if (event.key === "ArrowUp") { event.preventDefault(); move(index - 1); }
    else if (event.key === "ArrowRight" && row?.entry.is_dir) { event.preventDefault(); if (!expanded.has(row.rel)) toggle(row.rel, true); else move(index + 1); }
    else if (event.key === "ArrowLeft" && row) {
      event.preventDefault();
      if (row.entry.is_dir && expanded.has(row.rel)) toggle(row.rel, false);
      else if (row.rel.includes("/")) { const parent = row.rel.slice(0, row.rel.lastIndexOf("/")); move(rows.findIndex((r) => r.rel === parent)); }
    }
    else if (event.key === "Enter" && row) { event.preventDefault(); openFile(row, false); }
    else if (event.key === "F2" && row) { event.preventDefault(); rename(row); }
    else if (event.key === "Delete" && row) { event.preventDefault(); remove(row); }
  };

  // ---------- dragging (to a terminal: insert the path; to a folder: move it there) ----------
  const onPointerDown = (row: Row, event: React.PointerEvent) => {
    if (event.button !== 0) return;
    const start = { x: event.clientX, y: event.clientY };
    let started = false;
    let terminalEl: HTMLElement | null = null;
    let folderTarget: string | null = null;
    const highlight = (el: HTMLElement | null) => {
      if (terminalEl === el) return;
      if (terminalEl) { terminalEl.style.outline = ""; terminalEl.style.outlineOffset = ""; }
      terminalEl = el;
      if (el) { el.style.outline = "2px solid var(--tint)"; el.style.outlineOffset = "-2px"; }
    };
    const move = (e: PointerEvent) => {
      if (!started && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6) return;
      if (!started) { started = true; suppressClick.current = true; document.body.style.userSelect = "none"; }
      let term: HTMLElement | null = null;
      let folder: string | null = null;
      for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
        const t2 = (el as HTMLElement).closest?.("[data-terminal-node-id]") as HTMLElement | null;
        if (t2) { term = t2; break; }
        const rowEl = (el as HTMLElement).closest?.("[data-rel]") as HTMLElement | null;
        if (rowEl && listRef.current?.contains(rowEl)) {
          const rel = rowEl.dataset.rel!;
          const isDir = rowEl.dataset.dir === "1";
          folder = isDir ? rel : rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
          break;
        }
        if (listRef.current?.contains(el)) { folder = ""; break; }
      }
      highlight(term);
      // a folder can't move into itself or where it already is
      const currentParent = row.rel.includes("/") ? row.rel.slice(0, row.rel.lastIndexOf("/")) : "";
      if (folder !== null && (folder === currentParent || folder === row.rel || folder.startsWith(`${row.rel}/`))) folder = null;
      folderTarget = folder;
      setDropFolder(folder);
      setDrag({ name: row.entry.name, x: e.clientX, y: e.clientY, target: term ? "terminal" : folder !== null ? "folder" : null });
    };
    const up = async () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.userSelect = "";
      const termId = terminalEl?.getAttribute("data-terminal-node-id");
      highlight(null);
      setDrag(null);
      setDropFolder(null);
      setTimeout(() => { suppressClick.current = false; }, 60);
      if (!started) return;
      if (termId) { wb.insertText(terminalPath(row.entry.path), termId); return; }
      if (folderTarget !== null) {
        const target = abs(folderTarget ? `${folderTarget}/${row.entry.name}` : row.entry.name);
        try {
          await renameFsItem(row.entry.path, target);
          useWorkbenchStore.getState().renamed(id, row.entry.path, target);
          await Promise.all([load(row.rel.includes("/") ? row.rel.slice(0, row.rel.lastIndexOf("/")) : ""), load(folderTarget)]);
          if (folderTarget) toggle(folderTarget, true);
        } catch (err) { wb.notify(errorText(err), "error"); }
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const collapseAll = () => setExpanded(new Set());
  const projectName = basename(root) || root;

  return <div className="wb-tree" data-active={active || undefined}>
    <div className="wb-toolbar">
      <button ref={folderButtonRef} type="button" className="wb-folder-picker" title={`${t("Cambiar carpeta del explorador")}\n${root}`}
        aria-label={t("Cambiar carpeta del explorador")} aria-haspopup="dialog" aria-expanded={!!folderAnchor}
        onClick={(event) => setFolderAnchor(folderAnchor ? null : event.currentTarget.getBoundingClientRect())}>
        <FolderOpen size={14} /><span className="wb-toolbar-title">{projectName || t("Elegir carpeta")}</span><ChevronDown size={12} />
      </button>
      <WbButton label={t("Ir a un archivo (Ctrl+P)")} onClick={() => useWorkbenchStore.getState().set(id, { quickOpen: true })}><Search size={14} /></WbButton>
      <WbButton label={t("Nuevo archivo")} onClick={() => create(selectedFolder(selected, rows), false)}><FilePlus size={14} /></WbButton>
      <WbButton label={t("Nueva carpeta")} onClick={() => create(selectedFolder(selected, rows), true)}><FolderPlus size={14} /></WbButton>
      <WbButton label={t("Mostrar el archivo abierto")} disabled={!activeDoc} onClick={() => void reveal(activeDoc)}><Crosshair size={14} /></WbButton>
      <WbButton label={t("Plegar todo")} onClick={collapseAll}><ListCollapse size={14} /></WbButton>
      <WbButton label={t("Actualizar")} onClick={() => void reloadAll()}><RefreshCw size={14} className={loading ? "animate-spin" : ""} /></WbButton>
    </div>
    {error && <p className="wb-error" role="alert">{error}</p>}
    <div ref={listRef} className={`wb-tree-list${dropFolder === "" ? " is-drop" : ""}`} role="tree" aria-label={t("Archivos del proyecto")} tabIndex={0}
      onKeyDown={onKeyDown} onContextMenu={(e) => { if (e.target === e.currentTarget) rowMenu(e, null); }}>
      {rows.map((row) => {
        const letter = row.entry.is_dir ? undefined : wb.gitLetters.get(row.rel);
        const act = wb.activity.get(row.rel);
        const live = act && now - act.at < 30_000;
        const folderActive = row.entry.is_dir && activityFolders.has(row.rel);
        const folderChanged = row.entry.is_dir && changedFolders.has(row.rel);
        const isOpen = row.entry.is_dir && expanded.has(row.rel);
        const isActiveDoc = !!activeDoc && relativeTo(root, activeDoc) === row.rel;
        return <div key={row.rel} data-rel={row.rel} data-dir={row.entry.is_dir ? "1" : "0"} role="treeitem" aria-level={row.depth + 1}
          aria-expanded={row.entry.is_dir ? isOpen : undefined} aria-selected={selected === row.rel}
          className={`wb-row${selected === row.rel ? " is-selected" : ""}${isActiveDoc ? " is-open-doc" : ""}${dropFolder === row.rel ? " is-drop" : ""}${letter ? ` ${statusTone(letter)}` : ""}${folderChanged ? " has-changes" : ""}`}
          style={{ paddingLeft: 6 + row.depth * 12 }}
          title={row.entry.path}
          onPointerDown={(e) => onPointerDown(row, e)}
          onClick={() => { if (suppressClick.current) return; openFile(row, false); }}
          onDoubleClick={() => { if (!row.entry.is_dir) { useWorkbenchStore.getState().pin(id, row.entry.path); wb.open(row.entry.path); } }}
          onContextMenu={(e) => { setSelected(row.rel); rowMenu(e, row); }}>
          {Array.from({ length: row.depth }, (_, i) => <span key={i} className="wb-guide" style={{ left: 12 + i * 12 }} />)}
          <span className={`wb-caret${row.entry.is_dir ? "" : " is-leaf"}${isOpen ? " is-open" : ""}`}><ChevronRight size={12} /></span>
          <FileIcon entry={row.entry} open={isOpen} />
          <span className="wb-row-name">{row.entry.name}</span>
          {act && <span className={`wb-agent-mark${live ? " is-live" : ""}`} title={t("{agent} cambió este archivo", { agent: act.agents.map((a) => a.name).join(", ") })}>
            <CliAgentIcon id={act.agents[0].agentId} className="h-[12px] w-[12px]" />
          </span>}
          {folderActive && !act && <span className="wb-agent-dot" title={t("Un agente está cambiando archivos aquí")} />}
          {letter && <span className={`wb-git-letter ${statusTone(letter)}`}>{letter === "?" ? "U" : letter}</span>}
          {folderChanged && !letter && <span className="wb-git-dot" />}
        </div>;
      })}
      {!rows.length && !error && <p className="wb-empty">{children.has("") ? t("Carpeta vacía") : t("Cargando…")}</p>}
    </div>
    {drag && createPortal(<div className={`wb-drag-chip${drag.target ? " is-over" : ""}`} style={{ left: drag.x + 14, top: drag.y + 14 }}>
      {drag.target === "terminal" ? <SquareTerminal size={13} /> : <Folder size={13} />}
      <span>{drag.name}</span>
      <small>{drag.target === "terminal" ? t("Suelta para insertar la ruta") : drag.target === "folder" ? t("Suelta para mover aquí") : t("Arrastra a una terminal o a una carpeta")}</small>
    </div>, document.body)}
    {menu.element}
    {dialogs.element}
    <DirectoryPickerModal open={!!folderAnchor} initialPath={root} anchor={folderAnchor} ignoreEl={folderButtonRef.current}
      onSelect={(path) => wb.setRoot(path)} onClose={() => { setFolderAnchor(null); folderButtonRef.current?.focus(); }} />
  </div>;
}

/** Where "new file" goes: the selected folder, or the selected file's folder. */
function selectedFolder(selected: string | null, rows: Row[]): string {
  const row = rows.find((r) => r.rel === selected);
  if (!row) return "";
  return row.entry.is_dir ? row.rel : row.rel.includes("/") ? row.rel.slice(0, row.rel.lastIndexOf("/")) : "";
}
