import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Folder,
  FileCode,
  FileText,
  FileImage,
  FileVideo,
  FileAudio,
  ArrowUp,
  RefreshCw,
  FilePlus,
  FolderPlus,
  FolderOpen,
  Trash2,
  Save,
  Terminal,
  ExternalLink,
  Search,
  Sparkles,
  ZoomIn,
  ZoomOut,
  Maximize2,
  X,
} from "lucide-react";
import { WorkspaceNode } from "../../types/workspace";
import {
  createFsItem,
  deleteFsItem,
  FileEntry,
  getMediaStreamUrl,
  listDirectory,
  openInExplorer,
  readTextFile,
  writeTextFile,
} from "../../lib/tauriBridge";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { defaultChatConfig } from "../../lib/aiProviders";
import { t } from "../../lib/i18n";
import { askConfirm } from "../ui/ask";
import { IS_LINUX } from "../../lib/platform";
import { Divider, EmptyHint, Toolbar, ToolButton } from "../ui/kit";
import { DirectoryPickerModal } from "../layout/DirectoryPickerModal";

interface Props {
  node: WorkspaceNode;
  workspaceRoot: string;
  onOpenTerminal?: (path: string) => void;
  onInsertPath?: (text: string, target?: string) => void;
  onRevealCanvas?: () => void;
  active?: boolean;
}

type MediaKind = "image" | "video" | "audio" | null;

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
]);

const VIDEO_EXTENSIONS = new Set([
  "mp4",
  "webm",
  "mov",
  "mkv",
  "avi",
  "m4v",
  "ogv",
]);

const AUDIO_EXTENSIONS = new Set([
  "mp3",
  "wav",
  "ogg",
  "flac",
  "m4a",
  "aac",
]);

function getMediaKind(ext: string): MediaKind {
  const clean = ext.toLowerCase().replace(/^\./, "");
  if (IMAGE_EXTENSIONS.has(clean)) return "image";
  if (VIDEO_EXTENSIONS.has(clean)) return "video";
  if (AUDIO_EXTENSIONS.has(clean)) return "audio";
  return null;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTerminalPath(rawPath: string): string {
  return rawPath.includes(" ") ? `"${rawPath}" ` : `${rawPath} `;
}

export const FileManagerWidget: React.FC<Props> = ({ node, workspaceRoot, onOpenTerminal, onInsertPath, onRevealCanvas, active = true }) => {
  const showHiddenFiles = useSettingsStore((s) => s.showHiddenFiles);
  const editorFontSize = useSettingsStore((s) => s.editorFontSize);
  const editorWordWrap = useSettingsStore((s) => s.editorWordWrap);
  const editorAutoSave = useSettingsStore((s) => s.editorAutoSave);
  const editorAutoSaveDelay = useSettingsStore((s) => s.editorAutoSaveDelay);

  const [currentPath, setCurrentPath] = useState(
    node.config.currentPath || workspaceRoot
  );
  const [pathInput, setPathInput] = useState(
    node.config.currentPath || workspaceRoot
  );
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<FileEntry | null>(null);
  const [fileContent, setFileContent] = useState<string>("");
  const [mediaKind, setMediaKind] = useState<MediaKind>(null);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [imageZoom, setImageZoom] = useState<number>(1);
  const [imageDimensions, setImageDimensions] = useState<{
    w: number;
    h: number;
  } | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [folderAnchor, setFolderAnchor] = useState<DOMRect | null>(null);
  const folderBtnRef = useRef<HTMLSpanElement>(null);
  useEffect(() => { if (!active) setFolderPickerOpen(false); }, [active]);

  const [creatingMode, setCreatingMode] = useState<"file" | "dir" | null>(null);
  const [newItemName, setNewItemName] = useState("");

  // Pointer drag-to-terminal state
  const [draggingEntry, setDraggingEntry] = useState<{
    entry: FileEntry;
    x: number;
    y: number;
    targetTerminalId: string | null;
  } | null>(null);
  const suppressClickRef = useRef(false);
  // Opening a file is async: only the most recent click may fill the editor (fast clicks resolve out of order)
  const openRequestRef = useRef(0);

  const updateNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);
  const addNode = useWorkspaceStore((s) => s.addNode);
  const addConnection = useWorkspaceStore((s) => s.addConnection);
  const dispatchTerminalInput = useWorkspaceStore((s) => s.insertTextToTerminal);
  const insertTextToTerminal = onInsertPath ?? dispatchTerminalInput;

  const loadDir = async (targetPath: string) => {
    setLoading(true);
    setError(null);
    try {
      const list = await listDirectory(targetPath);
      setEntries(list);
      setCurrentPath(targetPath);
      setPathInput(targetPath);
      updateNodeConfig(node.id, { currentPath: targetPath });
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const initialTarget =
      node.config.currentPath && !node.config.currentPath.includes("T3R")
        ? node.config.currentPath
        : workspaceRoot;
    loadDir(initialTarget);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceRoot]);

  const toggleFolderPicker = () => {
    if (folderPickerOpen) {
      setFolderPickerOpen(false);
      return;
    }
    setFolderAnchor(folderBtnRef.current?.getBoundingClientRect() ?? null);
    setFolderPickerOpen(true);
  };

  const navigateUp = () => {
    const normalized = currentPath.replace(/[\\/]+$/, "");
    const lastSep = Math.max(
      normalized.lastIndexOf("\\"),
      normalized.lastIndexOf("/")
    );
    if (lastSep > 0) {
      const parent = normalized.slice(0, lastSep);
      loadDir(parent.endsWith(":") ? `${parent}\\` : parent);
    }
  };

  const handleEntryClick = async (entry: FileEntry) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (entry.is_dir) {
      loadDir(entry.path);
      return;
    }

    if (
      isDirty &&
      selectedFile &&
      selectedFile.path !== entry.path &&
      !(await askConfirm({
        title: t("Cambios sin guardar"),
        body: t("«{name}» tiene cambios sin guardar. ¿Descartarlos y abrir «{next}»?", { name: selectedFile.name, next: entry.name }),
        confirm: t("Descartar"),
        danger: true,
      }))
    ) {
      return;
    }

    const requestId = ++openRequestRef.current;
    setSelectedFile(entry);
    setIsDirty(false);
    setError(null);

    const detectedMedia = getMediaKind(entry.extension);
    if (detectedMedia) {
      setMediaKind(detectedMedia);
      setFileContent("");
      setImageZoom(1);
      setImageDimensions(null);
      try {
        const streamUrl = await getMediaStreamUrl(entry.path);
        if (requestId !== openRequestRef.current) return;
        setMediaUrl(streamUrl);
      } catch (err) {
        if (requestId !== openRequestRef.current) return;
        setMediaUrl(null);
        setError(`No se pudo cargar vista previa multimedia: ${String(err)}`);
      }
      return;
    }

    setMediaKind(null);
    setMediaUrl(null);
    try {
      const text = await readTextFile(entry.path);
      if (requestId !== openRequestRef.current) return;
      setFileContent(text);
    } catch (err) {
      if (requestId !== openRequestRef.current) return;
      // Keep the failure out of the editable buffer: saving it would overwrite the real file with the message
      setSelectedFile(null);
      setFileContent("");
      setError(`No se pudo abrir "${entry.name}": ${String(err)}`);
    }
  };

  useEffect(() => {
    const path = node.config.selectedFile;
    if (!path) return;
    const name = path.split(/[\\/]/).pop() || path;
    void handleEntryClick({ path, name, is_dir: false, size: 0, modified: 0, extension: name.includes(".") ? name.split(".").pop()! : "" });
    // Only an explicit request should open a file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.config.selectedFile]);

  const handleEntryMouseDown = (entry: FileEntry, e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.stopPropagation();

    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;
    let currentHoveredTerminalEl: HTMLElement | null = null;
    let currentTargetTerminalId: string | null = null;

    const clearHighlight = () => {
      if (currentHoveredTerminalEl) {
        currentHoveredTerminalEl.style.outline = "";
        currentHoveredTerminalEl.style.outlineOffset = "";
        currentHoveredTerminalEl = null;
      }
    };

    const onMove = (ev: MouseEvent) => {
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
      if (!started && dist > 6) {
        started = true;
        suppressClickRef.current = true;
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
      }
      if (!started) return;

      const elements = document.elementsFromPoint(ev.clientX, ev.clientY);
      let foundTerminalEl: HTMLElement | null = null;
      let foundTermId: string | null = null;

      for (const el of elements) {
        const termContainer = (el as HTMLElement).closest?.(
          "[data-terminal-node-id]"
        ) as HTMLElement | null;
        if (termContainer) {
          foundTerminalEl = termContainer;
          foundTermId = termContainer.getAttribute("data-terminal-node-id");
          break;
        }
      }

      if (foundTerminalEl !== currentHoveredTerminalEl) {
        clearHighlight();
        if (foundTerminalEl) {
          foundTerminalEl.style.outline = "2px solid #22d3ee";
          foundTerminalEl.style.outlineOffset = "-2px";
          currentHoveredTerminalEl = foundTerminalEl;
        }
      }

      currentTargetTerminalId = foundTermId;
      setDraggingEntry({
        entry,
        x: ev.clientX,
        y: ev.clientY,
        targetTerminalId: foundTermId,
      });
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      clearHighlight();
      document.body.style.userSelect = "";
      document.body.style.cursor = "";

      if (started) {
        if (currentTargetTerminalId) {
          insertTextToTerminal(
            formatTerminalPath(entry.path),
            currentTargetTerminalId
          );
        }
        setDraggingEntry(null);
        setTimeout(() => {
          suppressClickRef.current = false;
        }, 60);
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleSaveFile = async () => {
    if (!selectedFile || mediaKind) return;
    try {
      await writeTextFile(selectedFile.path, fileContent);
      setIsDirty(false);
      setSaveMessage("Guardado");
      setTimeout(() => setSaveMessage(null), 1800);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleCreateItem = async () => {
    if (!creatingMode || !newItemName.trim()) return;
    // A name is a single path segment: no separators, no traversal, nothing Windows rejects
    const name = newItemName.trim();
    if (/[\\/:*?"<>|]/.test(name) || name === "." || name === "..") {
      setError('Nombre inválido: no puede contener \\ / : * ? " < > |');
      return;
    }
    const sep = currentPath.includes("\\") ? "\\" : "/";
    const fullPath = `${currentPath.replace(/[\\/]+$/, "")}${sep}${name}`;
    try {
      await createFsItem(fullPath, creatingMode === "dir");
      setCreatingMode(null);
      setNewItemName("");
      await loadDir(currentPath);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleDeleteItem = async (entry: FileEntry, e: React.MouseEvent) => {
    e.stopPropagation();
    if (
      !(await askConfirm({
        title: t("¿Eliminar «{name}»?", { name: entry.name }),
        body: entry.is_dir ? t("Se elimina la carpeta con todo su contenido. No se puede deshacer.") : t("Se elimina el archivo. No se puede deshacer."),
        confirm: t("Eliminar"),
        danger: true,
      }))
    ) {
      return;
    }
    try {
      await deleteFsItem(entry.path);
      if (selectedFile?.path === entry.path) {
        setSelectedFile(null);
        setFileContent("");
        setMediaKind(null);
        setMediaUrl(null);
      }
      await loadDir(currentPath);
    } catch (err) {
      setError(String(err));
    }
  };

  const openTerminalHere = () => {
    if (onOpenTerminal) { onOpenTerminal(currentPath); return; }
    const termId = addNode("terminal", {
      title: `Terminal (${currentPath.split(/[\\/]/).pop() || "Root"})`,
      x: node.x,
      y: node.y + node.height + 24,
      config: {
        shell: "powershell",
        cwd: currentPath,
      },
    });
    addConnection(node.id, termId, "CWD");
  };

  const sendFileToAi = () => {
    if (!selectedFile) return;
    const aiId = addNode("ai-agent", {
      title: `Revisión IA (${selectedFile.name})`,
      x: node.x + node.width + 24,
      y: node.y,
      config: {
        agentMode: "api",
        ...defaultChatConfig(useSettingsStore.getState().providers),
        chatHistory: [],
      },
    });
    if (onRevealCanvas) onRevealCanvas();
    else addConnection(node.id, aiId, selectedFile.name);
    const prompt = mediaKind
      ? t("Archivo multimedia seleccionado: {path} ({name}, {size}).", { path: `\`${selectedFile.path}\``, name: selectedFile.name, size: formatBytes(selectedFile.size) })
      : `${t("Revisa y explica este archivo {path}:", { path: `\`${selectedFile.path}\`` })}\n\`\`\`${selectedFile.extension || "txt"}\n${fileContent.slice(0, 3500)}\n\`\`\``;
    // sent as soon as the new chat mounts, with the provider chosen in Ajustes
    useWorkspaceStore.getState().dispatchTextToAi(prompt, true, aiId);
  };

  useEffect(() => {
    if (!isDirty || !selectedFile || mediaKind || !editorAutoSave) return;
    const timer = setTimeout(() => {
      handleSaveFile();
    }, editorAutoSaveDelay);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isDirty,
    fileContent,
    selectedFile,
    mediaKind,
    editorAutoSave,
    editorAutoSaveDelay,
  ]);

  const filteredEntries = entries.filter((e) => {
    if (!showHiddenFiles && e.name.startsWith(".")) return false;
    return e.name.toLowerCase().includes(filter.toLowerCase());
  });

  const renderEntryIcon = (entry: FileEntry) => {
    if (entry.is_dir) {
      return <Folder className="w-3.5 h-3.5 shrink-0 text-neutral-400 fill-neutral-400/10" />;
    }
    const kind = getMediaKind(entry.extension);
    if (kind === "image") {
      return <FileImage className="w-3.5 h-3.5 shrink-0 text-neutral-500" />;
    }
    if (kind === "video") {
      return <FileVideo className="w-3.5 h-3.5 shrink-0 text-neutral-500" />;
    }
    if (kind === "audio") {
      return <FileAudio className="w-3.5 h-3.5 shrink-0 text-neutral-500" />;
    }
    if (
      ["ts", "tsx", "rs", "js", "json", "py", "css", "html", "toml", "md"].includes(
        entry.extension.toLowerCase()
      )
    ) {
      return <FileCode className="w-3.5 h-3.5 shrink-0 text-neutral-500" />;
    }
    return <FileText className="w-3.5 h-3.5 shrink-0 text-neutral-500" />;
  };

  return (
    <div className="flex flex-col h-full w-full bg-black text-white text-xs">
      <Toolbar className="gap-1.5">
        <ToolButton onClick={navigateUp} icon={<ArrowUp className="w-3.5 h-3.5" />} title="Subir una carpeta" />
        <span ref={folderBtnRef} className="shrink-0 flex">
          <ToolButton
            active={folderPickerOpen}
            onClick={toggleFolderPicker}
            icon={<FolderOpen className="w-3.5 h-3.5" />}
            title="Elegir otra carpeta"
          />
        </span>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            loadDir(pathInput);
          }}
          className="flex-1 min-w-0"
        >
          <input
            type="text"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            spellCheck={false}
            aria-label="Ruta"
            className="w-full h-6 bg-black border border-neutral-800 focus:border-neutral-600 rounded px-2 font-mono text-[11px] text-neutral-200 focus:outline-none"
          />
        </form>

        <div className="flex items-center gap-0.5 shrink-0">
          <ToolButton
            onClick={() => loadDir(currentPath)}
            icon={<RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />}
            title="Actualizar"
          />
          <ToolButton
            onClick={() => {
              setCreatingMode("file");
              setNewItemName("");
            }}
            icon={<FilePlus className="w-3.5 h-3.5" />}
            title="Nuevo archivo"
          />
          <ToolButton
            onClick={() => {
              setCreatingMode("dir");
              setNewItemName("");
            }}
            icon={<FolderPlus className="w-3.5 h-3.5" />}
            title="Nueva carpeta"
          />
          <Divider className="mx-1" />
          <ToolButton
            onClick={openTerminalHere}
            icon={<Terminal className="w-3.5 h-3.5" />}
            title="Abrir una terminal en esta carpeta"
          />
          <ToolButton
            onClick={() => openInExplorer(currentPath)}
            icon={<ExternalLink className="w-3.5 h-3.5" />}
            title={IS_LINUX ? "Mostrar en el gestor de archivos" : "Mostrar en el Explorador de Windows"}
          />
        </div>
      </Toolbar>

      <DirectoryPickerModal
        open={folderPickerOpen}
        initialPath={currentPath}
        anchor={folderAnchor}
        placement="below"
        ignoreEl={folderBtnRef.current}
        onSelect={(picked) => loadDir(picked)}
        onClose={() => setFolderPickerOpen(false)}
      />

      {creatingMode && (
        <div className="flex items-center gap-2 px-2.5 h-9 shrink-0 bg-neutral-950 border-b border-neutral-800">
          <span className="text-[11px] text-neutral-400 shrink-0">
            {creatingMode === "dir" ? "Nueva carpeta" : "Nuevo archivo"}
          </span>
          <input
            type="text"
            value={newItemName}
            onChange={(e) => setNewItemName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleCreateItem();
              if (e.key === "Escape") setCreatingMode(null);
            }}
            placeholder={creatingMode === "dir" ? "nombre-carpeta" : "archivo.ts"}
            className="flex-1 h-6 bg-black border border-neutral-800 rounded px-2 font-mono text-xs text-white focus:outline-none focus:border-neutral-600 placeholder:text-neutral-600"
            autoFocus
          />
          <ToolButton onClick={handleCreateItem} disabled={!newItemName.trim()} active>
            Crear
          </ToolButton>
          <ToolButton onClick={() => setCreatingMode(null)}>Cancelar</ToolButton>
        </div>
      )}

      {error && (
        <div className="px-3 py-1.5 bg-red-500/10 border-b border-red-500/20 text-red-300 text-[11px] flex items-center justify-between gap-2">
          <span className="truncate">{error}</span>
          <button onClick={() => setError(null)} className="text-red-300/70 hover:text-red-200 cursor-pointer" aria-label="Descartar">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Listing */}
        <div className="w-[44%] min-w-[150px] border-r border-neutral-800 flex flex-col min-h-0">
          <div className="flex items-center gap-2 px-2.5 h-8 shrink-0 border-b border-neutral-800">
            <Search className="w-3 h-3 text-neutral-500 shrink-0" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filtrar"
              aria-label="Filtrar archivos"
              className="w-full bg-transparent text-[11px] text-white focus:outline-none placeholder:text-neutral-600"
            />
          </div>

          <div className="flex-1 overflow-y-auto p-1">
            {filteredEntries.map((entry) => {
              const isSelected = selectedFile?.path === entry.path;
              return (
                <div
                  key={entry.path}
                  onMouseDown={(e) => handleEntryMouseDown(entry, e)}
                  onClick={() => handleEntryClick(entry)}
                  title={`${entry.path}\nArrastra hasta una terminal para insertar la ruta`}
                  className={`group flex items-center justify-between gap-2 px-2 h-7 rounded cursor-pointer select-none ${
                    isSelected ? "bg-neutral-800 text-white" : "hover:bg-neutral-900 text-neutral-300"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {renderEntryIcon(entry)}
                    <span className="truncate text-xs">{entry.name}</span>
                  </div>

                  <div className="flex items-center gap-0.5 shrink-0">
                    {!entry.is_dir && (
                      <span className="text-[11px] tabular-nums text-neutral-600 group-hover:hidden">
                        {formatBytes(entry.size)}
                      </span>
                    )}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        insertTextToTerminal(formatTerminalPath(entry.path));
                      }}
                      className="hidden group-hover:flex w-5 h-5 items-center justify-center rounded text-neutral-400 hover:text-white hover:bg-neutral-700/60 cursor-pointer"
                      title="Insertar la ruta en la terminal activa"
                    >
                      <Terminal className="w-3 h-3" />
                    </button>
                    <button
                      onClick={(e) => handleDeleteItem(entry, e)}
                      className="hidden group-hover:flex w-5 h-5 items-center justify-center rounded text-neutral-400 hover:text-red-300 hover:bg-neutral-700/60 cursor-pointer"
                      title="Eliminar"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })}

            {filteredEntries.length === 0 && !loading && (
              <div className="p-6 text-center text-neutral-600 text-[11px]">
                {filter ? "Sin coincidencias" : "Carpeta vacía"}
              </div>
            )}
          </div>
        </div>

        {/* Preview / editor */}
        <div className="flex-1 flex flex-col min-h-0 min-w-0 bg-black">
          {selectedFile ? (
            <>
              <div className="flex items-center justify-between gap-2 px-2.5 h-8 shrink-0 bg-neutral-950 border-b border-neutral-800">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-xs text-neutral-200 truncate">{selectedFile.name}</span>
                  {imageDimensions && mediaKind === "image" && (
                    <span className="text-[11px] tabular-nums text-neutral-600 shrink-0">
                      {imageDimensions.w}×{imageDimensions.h}
                    </span>
                  )}
                  {isDirty && !mediaKind && (
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" title="Cambios sin guardar" />
                  )}
                  {saveMessage && <span className="text-[11px] text-emerald-400 shrink-0">{saveMessage}</span>}
                </div>

                <div className="flex items-center gap-0.5 shrink-0">
                  {mediaKind === "image" && (
                    <>
                      <ToolButton
                        onClick={() => setImageZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))))}
                        icon={<ZoomOut className="w-3.5 h-3.5" />}
                        title="Alejar"
                      />
                      <ToolButton onClick={() => setImageZoom(1)} className="tabular-nums" title="Zoom al 100%">
                        {Math.round(imageZoom * 100)}%
                      </ToolButton>
                      <ToolButton
                        onClick={() => setImageZoom((z) => Math.min(5, Number((z + 0.25).toFixed(2))))}
                        icon={<ZoomIn className="w-3.5 h-3.5" />}
                        title="Acercar"
                      />
                      <Divider className="mx-1" />
                    </>
                  )}

                  <ToolButton
                    onClick={() => insertTextToTerminal(formatTerminalPath(selectedFile.path))}
                    icon={<Terminal className="w-3.5 h-3.5" />}
                    title="Enviar la ruta a la terminal activa"
                  />
                  <ToolButton
                    onClick={sendFileToAi}
                    icon={<Sparkles className="w-3.5 h-3.5" />}
                    title="Analizar con un agente IA"
                  />

                  {!mediaKind ? (
                    <ToolButton
                      onClick={handleSaveFile}
                      active={isDirty}
                      icon={<Save className="w-3.5 h-3.5" />}
                      title="Guardar (Ctrl+S)"
                    >
                      Guardar
                    </ToolButton>
                  ) : (
                    <ToolButton
                      onClick={() => openInExplorer(selectedFile.path)}
                      icon={<Maximize2 className="w-3.5 h-3.5" />}
                      title="Abrir con la aplicación del sistema"
                    />
                  )}
                </div>
              </div>

              {mediaKind === "image" && mediaUrl ? (
                <div
                  onMouseDown={(e) => e.stopPropagation()}
                  onWheel={(e) => {
                    if (e.ctrlKey) {
                      e.preventDefault();
                      const delta = e.deltaY < 0 ? 0.15 : -0.15;
                      setImageZoom((z) => Math.min(5, Math.max(0.25, Number((z + delta).toFixed(2)))));
                    }
                  }}
                  className="flex-1 w-full h-full overflow-auto flex items-center justify-center p-4 bg-neutral-950/80 select-none"
                >
                  <img
                    src={mediaUrl}
                    alt={selectedFile.name}
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      if (img.naturalWidth && img.naturalHeight) {
                        setImageDimensions({ w: img.naturalWidth, h: img.naturalHeight });
                      }
                    }}
                    style={{ transform: `scale(${imageZoom})`, transformOrigin: "center center" }}
                    className="max-w-full max-h-full object-contain rounded border border-neutral-800 transition-transform duration-75"
                  />
                </div>
              ) : mediaKind === "video" && mediaUrl ? (
                <div
                  onMouseDown={(e) => e.stopPropagation()}
                  className="flex-1 w-full h-full overflow-hidden flex items-center justify-center p-3 bg-neutral-950"
                >
                  <video
                    key={mediaUrl}
                    src={mediaUrl}
                    controls
                    autoPlay
                    playsInline
                    className="max-w-full max-h-full rounded border border-neutral-800 bg-black focus:outline-none"
                  />
                </div>
              ) : mediaKind === "audio" && mediaUrl ? (
                <div
                  onMouseDown={(e) => e.stopPropagation()}
                  className="flex-1 w-full h-full flex flex-col items-center justify-center gap-4 p-6 bg-neutral-950"
                >
                  <FileAudio className="w-8 h-8 text-neutral-600" />
                  <div className="text-center">
                    <p className="text-xs text-neutral-200">{selectedFile.name}</p>
                    <p className="text-[11px] text-neutral-500 mt-0.5">{formatBytes(selectedFile.size)}</p>
                  </div>
                  <audio key={mediaUrl} src={mediaUrl} controls autoPlay className="w-full max-w-md" />
                </div>
              ) : (
                <textarea
                  value={fileContent}
                  onChange={(e) => {
                    setFileContent(e.target.value);
                    setIsDirty(true);
                  }}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      handleSaveFile();
                    }
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  spellCheck={false}
                  wrap={editorWordWrap ? "soft" : "off"}
                  style={{ fontSize: `${editorFontSize}px` }}
                  className={`flex-1 w-full p-3 bg-black text-neutral-100 font-mono leading-relaxed resize-none focus:outline-none ${
                    !editorWordWrap ? "whitespace-pre overflow-x-auto" : ""
                  }`}
                />
              )}
            </>
          ) : (
            <EmptyHint icon={<FileCode className="w-7 h-7" strokeWidth={1.4} />} title="Ningún archivo abierto">
              Elige un archivo de la lista para verlo o editarlo. También puedes arrastrarlo a una terminal.
            </EmptyHint>
          )}
        </div>
      </div>

      {/* Drag chip while dragging a file toward a terminal */}
      {draggingEntry &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            style={{
              position: "fixed",
              left: draggingEntry.x + 14,
              top: draggingEntry.y + 14,
              zIndex: 99999,
              pointerEvents: "none",
            }}
            className={`flex items-center gap-2 px-2.5 h-7 rounded-md border shadow-2xl text-[11px] ${
              draggingEntry.targetTerminalId
                ? "bg-neutral-100 border-white text-black"
                : "bg-neutral-900/95 border-neutral-700 text-white"
            }`}
          >
            <Terminal className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate max-w-[220px] font-medium">{draggingEntry.entry.name}</span>
            <span className="opacity-70">
              {draggingEntry.targetTerminalId ? "Suelta para insertar la ruta" : "Arrastra hasta una terminal"}
            </span>
          </div>,
          document.body
        )}
    </div>
  );
};
