import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  FileText,
  Folder,
  FolderPlus,
  HardDrive,
  Home,
  Search,
} from "lucide-react";
import {
  createFsItem,
  FileEntry,
  getDefaultCwd,
  listDirectory,
  listSystemDrives,
  SystemDrive,
} from "../../lib/tauriBridge";
import {
  ensureNoteExtension,
  isNoteFileName,
  joinNotePath,
  parentDirPath,
} from "../../lib/notesRichFormat";
import { AnchoredPopover, Button, IconButton } from "../ui/kit";

interface Props {
  open: boolean;
  mode: "open" | "save";
  initialDir: string;
  workspaceRoot?: string;
  defaultFileName?: string;
  anchor: DOMRect | null;
  ignoreEl?: Element | null;
  onConfirm: (fullPath: string) => void | Promise<void>;
  onClose: () => void;
}

let cachedDrives: SystemDrive[] | null = null;

/** Compact file & folder browser popover for opening notes from any directory or saving notes to disk. */
export const NoteFileDialog: React.FC<Props> = ({
  open,
  mode,
  initialDir,
  workspaceRoot,
  defaultFileName = "nota.md",
  anchor,
  ignoreEl,
  onConfirm,
  onClose,
}) => {
  const [drives, setDrives] = useState<SystemDrive[]>(cachedDrives ?? []);
  const [currentPath, setCurrentPath] = useState<string>(initialDir || "");
  const [pathDraft, setPathDraft] = useState<string>(initialDir || "");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [filter, setFilter] = useState("");
  const [onlyNotes, setOnlyNotes] = useState(true);
  const [selectedFile, setSelectedFile] = useState<FileEntry | null>(null);
  const [fileName, setFileName] = useState(defaultFileName);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const genRef = useRef(0);

  const navigateTo = async (targetPath: string) => {
    const clean = targetPath.trim();
    if (!clean) return;
    const myGen = ++genRef.current;
    setLoading(true);
    setError(null);
    setSelectedFile(null);
    try {
      const items = await listDirectory(clean);
      if (genRef.current !== myGen) return;
      setEntries(items);
      setCurrentPath(clean);
      setPathDraft(clean);
      setFilter("");
    } catch (err) {
      if (genRef.current !== myGen) return;
      setError(String(err).replace(/^Error:\s*/, ""));
    } finally {
      if (genRef.current === myGen) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open || !anchor) return;
    setCreatingFolder(false);
    setNewFolderName("");
    setFileName(defaultFileName);
    setError(null);
    setOnlyNotes(true);
    listSystemDrives().then((list) => {
      cachedDrives = list;
      setDrives(list);
    });
    const seed = initialDir || workspaceRoot;
    if (seed) {
      void navigateTo(seed);
    } else {
      void getDefaultCwd().then((dir) => void navigateTo(dir));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode]);

  const places = useMemo<SystemDrive[]>(() => {
    const out: SystemDrive[] = [];
    if (workspaceRoot) {
      out.push({ label: "Espacio", path: workspaceRoot, kind: "shortcut" });
    }
    for (const d of drives) {
      if (!out.some((x) => x.path.toLowerCase() === d.path.toLowerCase())) {
        out.push(d);
      }
    }
    return out;
  }, [workspaceRoot, drives]);

  if (!open || !anchor) return null;

  const dirs = entries
    .filter((e) => e.is_dir && e.name.toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name));

  const files = entries
    .filter(
      (e) =>
        !e.is_dir &&
        (!onlyNotes || isNoteFileName(e.name)) &&
        e.name.toLowerCase().includes(filter.toLowerCase())
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const navigateUp = () => {
    const parent = parentDirPath(currentPath);
    if (parent && parent !== currentPath) void navigateTo(parent);
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed || !currentPath) return;
    const full = joinNotePath(currentPath, trimmed);
    try {
      await createFsItem(full, true);
      setCreatingFolder(false);
      setNewFolderName("");
      await navigateTo(full);
    } catch (err) {
      setError(String(err).replace(/^Error:\s*/, ""));
    }
  };

  const handleOpenConfirm = async (entry?: FileEntry) => {
    const chosen = entry ?? selectedFile;
    if (!chosen || chosen.is_dir || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(chosen.path);
      onClose();
    } catch (err) {
      setError(String(err).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfirm = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!currentPath || !fileName.trim() || busy) return;
    const resolved = joinNotePath(currentPath, ensureNoteExtension(fileName));
    setBusy(true);
    setError(null);
    try {
      await onConfirm(resolved);
      onClose();
    } catch (err) {
      setError(String(err).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };

  const saveTargetPreview = currentPath
    ? joinNotePath(currentPath, ensureNoteExtension(fileName))
    : "";

  return (
    <AnchoredPopover
      anchor={anchor}
      placement="below"
      label={mode === "open" ? "Abrir nota de otra carpeta" : "Guardar nota en carpeta"}
      onClose={onClose}
      ignoreEl={ignoreEl}
      width={440}
    >
      <div className="flex flex-col h-[390px] text-xs -m-1">
        {/* Path navigation bar */}
        <div className="flex items-center gap-1 pb-2 border-b border-neutral-800 shrink-0">
          <IconButton onClick={navigateUp} title="Subir de carpeta" aria-label="Subir de carpeta">
            <ArrowUp className="w-3.5 h-3.5" />
          </IconButton>
          <form
            className="flex-1 min-w-0"
            onSubmit={(e) => {
              e.preventDefault();
              void navigateTo(pathDraft);
            }}
          >
            <input
              type="text"
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              aria-label="Ruta de carpeta"
              placeholder="C:\ruta\carpeta"
              className="w-full h-7 rounded-md bg-black border border-neutral-800 focus:border-neutral-600 px-2 font-mono text-[11px] text-neutral-200 focus:outline-none"
            />
          </form>
          {mode === "save" && (
            <IconButton
              active={creatingFolder}
              onClick={() => setCreatingFolder((v) => !v)}
              title="Nueva carpeta aquí"
              aria-label="Nueva carpeta"
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </IconButton>
          )}
        </div>

        {/* Drives & Quick Directories */}
        <div className="flex flex-wrap items-center gap-1 py-1.5 border-b border-neutral-800 shrink-0">
          {places.map((p) => {
            const isDrive = p.kind === "drive";
            const active = isDrive
              ? currentPath.toLowerCase().startsWith(p.path.toLowerCase())
              : currentPath.toLowerCase() === p.path.toLowerCase();
            return (
              <button
                key={p.path}
                type="button"
                onClick={() => void navigateTo(p.path)}
                title={p.path}
                className={`h-6 px-2 rounded flex items-center gap-1.5 shrink-0 cursor-pointer ${
                  active
                    ? "bg-neutral-800 text-white"
                    : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
                }`}
              >
                {isDrive ? <HardDrive className="w-3 h-3" /> : <Home className="w-3 h-3" />}
                <span className="text-[11px]">{isDrive ? p.path.replace(/[\\/]+$/, "") : p.label}</span>
              </button>
            );
          })}
        </div>

        {creatingFolder && (
          <form
            onSubmit={handleCreateFolder}
            className="flex items-center gap-1.5 py-1.5 border-b border-neutral-800 shrink-0"
          >
            <input
              type="text"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder="Nombre de la carpeta nueva"
              className="flex-1 h-7 rounded-md bg-black border border-neutral-800 focus:border-neutral-600 px-2 font-mono text-[11px] text-white focus:outline-none placeholder:text-neutral-600"
              autoFocus
            />
            <Button size="sm" type="submit" variant="primary" disabled={!newFolderName.trim()}>
              Crear
            </Button>
          </form>
        )}

        {/* Search filter & extension toggle */}
        <div className="flex items-center gap-2 py-1.5 border-b border-neutral-800 shrink-0">
          <Search className="w-3.5 h-3.5 text-neutral-600 shrink-0" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filtrar archivos o carpetas…"
            aria-label="Filtrar notas y carpetas"
            className="flex-1 bg-transparent text-xs text-white focus:outline-none placeholder:text-neutral-600"
          />
          <button
            type="button"
            onClick={() => setOnlyNotes((v) => !v)}
            className={`px-2 h-5 rounded text-[10px] shrink-0 cursor-pointer ${
              onlyNotes ? "bg-neutral-800 text-neutral-200" : "text-neutral-400 hover:text-white"
            }`}
            title="Alternar entre notas (.md, .txt) o todos los archivos"
          >
            {onlyNotes ? "Notas (.md, .txt)" : "Todos"}
          </button>
        </div>

        {error && (
          <div className="px-2.5 py-1.5 mt-1 rounded bg-red-500/10 border border-red-500/20 text-[11px] text-red-300 break-words shrink-0">
            {error}
          </div>
        )}

        {/* Directories and files */}
        <div role="listbox" aria-label="Archivos y carpetas" className="flex-1 overflow-y-auto py-1 space-y-px">
          {loading ? (
            <div className="py-10 text-center text-[11px] text-neutral-500">Cargando carpeta…</div>
          ) : (
            <>
              {dirs.map((folder) => (
                <button
                  key={folder.path}
                  type="button"
                  onClick={() => void navigateTo(folder.path)}
                  className="w-full flex items-center gap-2 px-2 h-7 rounded text-left text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer"
                >
                  <Folder className="w-3.5 h-3.5 shrink-0 text-neutral-400 fill-neutral-500/10" />
                  <span className="truncate text-xs">{folder.name}</span>
                </button>
              ))}

              {files.map((file) => {
                const isSelected = selectedFile?.path === file.path;
                return (
                  <button
                    key={file.path}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => {
                      if (mode === "open") {
                        setSelectedFile(file);
                      } else {
                        setSelectedFile(file);
                        setFileName(file.name);
                      }
                    }}
                    onDoubleClick={() => {
                      if (mode === "open") void handleOpenConfirm(file);
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-2 h-7 rounded text-left cursor-pointer ${
                      isSelected
                        ? "bg-neutral-800 text-white"
                        : mode === "save"
                          ? "text-neutral-500 hover:bg-neutral-900/60 hover:text-neutral-200"
                          : "text-neutral-200 hover:bg-neutral-900"
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <FileText className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                      <span className="truncate text-xs">{file.name}</span>
                    </span>
                    <span className="font-mono text-[10px] text-neutral-500 shrink-0">
                      {file.extension ? `.${file.extension}` : ""}
                    </span>
                  </button>
                );
              })}

              {dirs.length === 0 && files.length === 0 && (
                <div className="py-10 text-center text-[11px] text-neutral-500">
                  {filter
                    ? "Sin coincidencias"
                    : mode === "open"
                      ? "No hay carpetas ni notas aquí (prueba cambiar a «Todos»)"
                      : "Esta carpeta está vacía"}
                </div>
              )}
            </>
          )}
        </div>

        {/* Bottom action bar */}
        {mode === "save" ? (
          <form onSubmit={handleSaveConfirm} className="pt-2 border-t border-neutral-800 space-y-2 shrink-0">
            <div className="flex items-center gap-2">
              <label className="text-[11px] text-neutral-400 shrink-0">Archivo</label>
              <input
                type="text"
                value={fileName}
                onChange={(e) => setFileName(e.target.value)}
                placeholder="mi-nota.md"
                aria-label="Nombre del archivo de nota"
                className="flex-1 h-7 rounded-md bg-black border border-neutral-800 focus:border-neutral-600 px-2 font-mono text-[11px] text-white focus:outline-none"
                autoFocus
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[10px] text-neutral-500 truncate" title={saveTargetPreview}>
                {saveTargetPreview}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button size="sm" type="button" onClick={onClose}>
                  Cancelar
                </Button>
                <Button
                  size="sm"
                  type="submit"
                  variant="primary"
                  disabled={!currentPath || !fileName.trim() || busy}
                >
                  {busy ? "Guardando…" : "Guardar"}
                </Button>
              </div>
            </div>
          </form>
        ) : (
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-neutral-800 shrink-0">
            <span className="font-mono text-[10.5px] text-neutral-400 truncate" title={selectedFile?.path || currentPath}>
              {selectedFile ? selectedFile.name : currentPath}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button size="sm" type="button" onClick={onClose}>
                Cancelar
              </Button>
              <Button
                size="sm"
                type="button"
                variant="primary"
                disabled={!selectedFile || busy}
                onClick={() => void handleOpenConfirm()}
              >
                {busy ? "Abriendo…" : "Abrir"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </AnchoredPopover>
  );
};
