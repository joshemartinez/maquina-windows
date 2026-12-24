import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Check, ChevronRight, Folder, FolderPlus, HardDrive, Home, Search } from "lucide-react";
import {
  createFsItem,
  FileEntry,
  listDirectory,
  listSystemDrives,
  SystemDrive,
} from "../../lib/tauriBridge";
import { Button, IconButton } from "../ui/kit";

interface Props {
  open: boolean;
  initialPath: string;
  onSelect: (selectedPath: string) => void;
  onClose: () => void;
  /** Rectangle of the control (or panel) this picker hangs from. */
  anchor?: DOMRect | null;
  /** Position relative to the control that opened the picker. */
  placement?: "below" | "above" | "right";
  /** A click on this element is not an outside click (it toggles the picker itself). */
  ignoreEl?: Element | null;
}

const WIDTH = 400;
const HEIGHT = 400;
const GAP = 8;
let cachedDrives: SystemDrive[] | null = null;

/** Compact folder picker that opens as a popover next to the control that asked for it. */
export const DirectoryPickerModal: React.FC<Props> = ({
  open,
  initialPath,
  onSelect,
  onClose,
  anchor,
  placement = "below",
  ignoreEl,
}) => {
  const popRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [drives, setDrives] = useState<SystemDrive[]>([]);
  const [currentPath, setCurrentPath] = useState(initialPath || "D:\\");
  const [folders, setFolders] = useState<FileEntry[]>([]);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  /** Folder highlighted for the keyboard (arrows move it, Enter opens it). */
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  /** Latest keyboard handler, read by the window listener so it never sees stale state. */
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});

  const navigateTo = async (targetPath: string) => {
    setLoading(true);
    setError(null);
    setFilter("");
    try {
      const items = await listDirectory(targetPath);
      setFolders(items.filter((i) => i.is_dir));
      setCurrentPath(targetPath);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    if (cachedDrives) setDrives(cachedDrives);
    listSystemDrives().then((d) => {
      cachedDrives = d;
      setDrives(d);
    });
    setCreatingFolder(false);
    navigateTo(initialPath || "D:\\");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPath]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || ignoreEl?.contains(target)) return;
      onCloseRef.current();
    };
    // Capture phase on window: runs before the terminal (or any other focused
    // widget) sees the key, so the picker owns arrows/Enter while it is open.
    const onKey = (e: KeyboardEvent) => keyHandlerRef.current(e);
    const onResize = () => onCloseRef.current();
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, ignoreEl]);

  const navigateUp = () => {
    const clean = currentPath.replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
    if (idx > 0) {
      const parent = clean.slice(0, idx);
      navigateTo(parent.endsWith(":") ? `${parent}\\` : parent);
    }
  };

  const filteredFolders = folders.filter((f) => f.name.toLowerCase().includes(filter.toLowerCase()));

  // new listing or filter → highlight the first folder again
  useEffect(() => {
    setActiveIndex(0);
  }, [folders, filter]);

  // keep the highlighted folder visible
  useEffect(() => {
    if (!open) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open, filteredFolders.length]);

  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const claim = () => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    if (e.key === "Escape") {
      claim();
      if (creatingFolder) setCreatingFolder(false);
      else onCloseRef.current();
      return;
    }
    // typing the name of a new folder: leave its keys alone (Enter submits the form)
    const target = e.target as HTMLElement | null;
    if (creatingFolder && target?.closest?.("form") && popRef.current?.contains(target)) return;
    if (e.altKey || e.metaKey) return;

    const count = filteredFolders.length;
    switch (e.key) {
      case "ArrowDown":
        claim();
        if (count) setActiveIndex((i) => (i + 1) % count);
        return;
      case "ArrowUp":
        claim();
        if (count) setActiveIndex((i) => (i - 1 + count) % count);
        return;
      case "PageDown":
        claim();
        if (count) setActiveIndex((i) => Math.min(count - 1, i + 8));
        return;
      case "PageUp":
        claim();
        if (count) setActiveIndex((i) => Math.max(0, i - 8));
        return;
      case "Home":
      case "End":
        if (filter) return; // caret movement inside the filter
        claim();
        if (count) setActiveIndex(e.key === "Home" ? 0 : count - 1);
        return;
      case "ArrowRight":
        if (filter) return;
        claim();
        if (count) navigateTo(filteredFolders[Math.min(activeIndex, count - 1)].path);
        return;
      case "ArrowLeft":
      case "Backspace":
        if (filter) return;
        claim();
        navigateUp();
        return;
      case "Enter":
        claim();
        if (e.ctrlKey) {
          // Ctrl+Enter chooses the highlighted folder right away (or currentPath if none is listed)
          const targetFolder = count ? filteredFolders[Math.min(activeIndex, count - 1)] : null;
          onSelect(targetFolder ? targetFolder.path : currentPath);
          onCloseRef.current();
        } else if (count) {
          navigateTo(filteredFolders[Math.min(activeIndex, count - 1)].path);
        }
        return;
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    const sep = currentPath.includes("/") ? "/" : "\\";
    const full = `${currentPath.replace(/[\\/]+$/, "")}${sep}${newFolderName.trim()}`;
    try {
      await createFsItem(full, true);
      setCreatingFolder(false);
      setNewFolderName("");
      await navigateTo(full);
    } catch (err) {
      setError(String(err));
    }
  };

  if (!open) return null;

  // position next to the anchor, always inside the viewport
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const a = anchor ?? new DOMRect(vw / 2 - 1, 48, 2, 0);
  let left: number;
  let top: number;
  if (placement === "right") {
    left = a.right + GAP + WIDTH <= vw - 8 ? a.right + GAP : Math.max(8, a.left - GAP - WIDTH);
    top = a.top;
  } else {
    left = a.left + a.width / 2 - WIDTH / 2;
    top = placement === "above" ? a.top - HEIGHT - GAP : a.bottom + GAP;
  }
  left = Math.max(8, Math.min(left, vw - WIDTH - 8));
  top = Math.max(8, Math.min(top, vh - HEIGHT - 8));
  const caretX = placement !== "right" ? Math.max(16, Math.min(a.left + a.width / 2 - left - 5, WIDTH - 26)) : null;

  const sep = currentPath.includes("/") ? "/" : "\\";
  const parts = currentPath.split(/[\\/]+/).filter(Boolean);
  const breadcrumbs: { label: string; fullPath: string }[] = [];
  let acc = "";
  parts.forEach((p, i) => {
    if (i === 0 && p.endsWith(":")) {
      acc = `${p}\\`;
    } else {
      acc = acc.endsWith("\\") || acc.endsWith("/") ? `${acc}${p}` : `${acc}${sep}${p}`;
    }
    breadcrumbs.push({ label: p, fullPath: acc });
  });

  const places = [...drives.filter((d) => d.kind === "drive"), ...drives.filter((d) => d.kind === "shortcut")];

  return createPortal(
    <div
      ref={popRef}
      role="dialog"
      aria-label="Elegir carpeta"
      style={{ left, top, width: WIDTH, height: HEIGHT, transformOrigin: placement === "below" ? "top center" : "top left" }}
      className="surface-enter fixed z-[1250] rounded-xl bg-neutral-950 border border-neutral-800 shadow-2xl flex flex-col select-none text-xs text-white"
    >
      {caretX !== null && (
        <span
          aria-hidden="true"
          style={{ left: caretX, ...(placement === "above" ? { bottom: -5, transform: "rotate(225deg)" } : { top: -5 }) }}
          className="absolute w-2.5 h-2.5 rotate-45 bg-neutral-950 border-l border-t border-neutral-800"
        />
      )}

      {/* Path bar */}
      <div className="flex items-center gap-1 px-2 h-10 shrink-0 border-b border-neutral-800">
        <IconButton onClick={navigateUp} title="Subir una carpeta">
          <ArrowUp className="w-3.5 h-3.5" />
        </IconButton>

        <div className="flex-1 min-w-0 flex items-center overflow-x-auto no-scrollbar">
          {breadcrumbs.map((bc, idx) => (
            <React.Fragment key={bc.fullPath}>
              {idx > 0 && <ChevronRight className="w-3 h-3 text-neutral-600 shrink-0" />}
              <button
                onClick={() => navigateTo(bc.fullPath)}
                className={`h-6 px-1.5 rounded font-mono text-[11px] shrink-0 cursor-pointer hover:bg-neutral-900 hover:text-white ${
                  idx === breadcrumbs.length - 1 ? "text-white" : "text-neutral-500"
                }`}
              >
                {bc.label}
              </button>
            </React.Fragment>
          ))}
        </div>

        <IconButton
          active={creatingFolder}
          onClick={() => setCreatingFolder((v) => !v)}
          title="Nueva carpeta aquí"
        >
          <FolderPlus className="w-3.5 h-3.5" />
        </IconButton>
      </div>

      {/* Drives and common places */}
      <div className="flex flex-wrap items-center gap-1 px-2 py-1.5 shrink-0 border-b border-neutral-800">
        {places.map((p) => {
          const isDrive = p.kind === "drive";
          const active = isDrive
            ? currentPath.toLowerCase().startsWith(p.path.toLowerCase())
            : currentPath.toLowerCase() === p.path.toLowerCase();
          return (
            <button
              key={p.path}
              onClick={() => navigateTo(p.path)}
              title={p.path}
              className={`h-6 px-2 rounded flex items-center gap-1.5 shrink-0 cursor-pointer ${
                active ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
              }`}
            >
              {isDrive ? <HardDrive className="w-3 h-3" /> : <Home className="w-3 h-3" />}
              <span className="text-[11px]">{isDrive ? p.path.replace(/[\\/]+$/, "") : p.label}</span>
            </button>
          );
        })}
      </div>

      {creatingFolder && (
        <form onSubmit={handleCreateFolder} className="flex items-center gap-1.5 px-2 h-10 shrink-0 border-b border-neutral-800 bg-black/40">
          <input
            type="text"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder="Nombre de la carpeta nueva"
            className="flex-1 h-7 rounded-md bg-black border border-neutral-800 focus:border-neutral-600 px-2 font-mono text-[11px] focus:outline-none placeholder:text-neutral-600"
            autoFocus
          />
          <Button size="sm" type="submit" variant="primary" disabled={!newFolderName.trim()}>
            Crear
          </Button>
        </form>
      )}

      {/* Filter */}
      <div className="flex items-center gap-2 px-3 h-9 shrink-0 border-b border-neutral-800">
        <Search className="w-3.5 h-3.5 text-neutral-600 shrink-0" />
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filtrar · ↑↓ para moverte"
          aria-label="Filtrar carpetas"
          className="flex-1 bg-transparent text-xs focus:outline-none placeholder:text-neutral-600"
          autoFocus={!creatingFolder}
        />
        <span className="text-[11px] tabular-nums text-neutral-600">{filteredFolders.length}</span>
      </div>

      {error && <div className="px-3 py-1.5 bg-red-500/10 border-b border-red-500/20 text-[11px] text-red-300 break-words">{error}</div>}

      {/* Folders */}
      <div ref={listRef} role="listbox" aria-label="Carpetas" className="flex-1 overflow-y-auto p-1">
        {filteredFolders.map((folder, idx) => (
          <div
            key={folder.path}
            data-index={idx}
            role="option"
            aria-selected={idx === activeIndex}
            onClick={() => navigateTo(folder.path)}
            onMouseMove={() => idx !== activeIndex && setActiveIndex(idx)}
            className={`group flex items-center justify-between gap-2 px-2 h-8 rounded cursor-pointer hover:text-white ${
              idx === activeIndex ? "bg-neutral-900 text-white" : "text-neutral-300"
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Folder className="w-3.5 h-3.5 shrink-0 text-neutral-500 fill-neutral-500/10" />
              <span className="truncate text-xs">{folder.name}</span>
            </div>
            <button
              type="button"
              title="Elegir esta carpeta (Ctrl+Enter)"
              onClick={(e) => {
                e.stopPropagation();
                onSelect(folder.path);
                onClose();
              }}
              className="hidden group-hover:inline-flex group-aria-selected:inline-flex items-center gap-1.5 h-5 px-2 rounded bg-neutral-800 text-[11px] text-white hover:bg-neutral-700 cursor-pointer shrink-0"
            >
              <span>Elegir</span>
              <span className="hidden group-aria-selected:inline font-mono text-[9.5px] text-neutral-400">Ctrl+↵</span>
            </button>
          </div>
        ))}

        {filteredFolders.length === 0 && !loading && (
          <div className="py-10 text-center text-[11px] text-neutral-600">
            {filter ? "Sin coincidencias" : "No hay subcarpetas aquí"}
          </div>
        )}
      </div>

      {/* Keyboard legend */}
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 shrink-0 border-t border-neutral-800/80 bg-neutral-900/40 text-[11px] text-neutral-400">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="inline-flex items-center gap-1 shrink-0">
            <kbd className="px-1.5 py-0.5 rounded bg-neutral-900 border border-neutral-700 font-mono text-[10px] text-neutral-200 leading-none">↵</kbd>
            <span>abrir</span>
          </span>
          <span className="inline-flex items-center gap-1 min-w-0 text-neutral-200">
            <kbd className="px-1.5 py-0.5 rounded bg-neutral-900 border border-neutral-700 font-mono text-[10px] text-white leading-none shrink-0">Ctrl+↵</kbd>
            <span className="truncate">{filteredFolders.length > 0 ? "elegir y trabajar aquí" : "elegir carpeta actual"}</span>
          </span>
        </div>
        <span className="inline-flex items-center gap-1 shrink-0 text-neutral-500">
          <kbd className="px-1.5 py-0.5 rounded bg-neutral-900 border border-neutral-700/70 font-mono text-[10px] text-neutral-300 leading-none">Esc</kbd>
          <span>cerrar</span>
        </span>
      </div>

      {/* Confirm */}
      <div className="flex items-center justify-between gap-3 px-3 h-12 shrink-0 border-t border-neutral-800">
        <span className="font-mono text-[11px] text-neutral-400 truncate" title={currentPath}>
          {currentPath}
        </span>
        <Button
          size="sm"
          variant="primary"
          onClick={() => {
            onSelect(currentPath);
            onClose();
          }}
          className="shrink-0"
        >
          <Check className="w-3.5 h-3.5" />
          Elegir
        </Button>
      </div>
    </div>,
    document.body
  );
};
