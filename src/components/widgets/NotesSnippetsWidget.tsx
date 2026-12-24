import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bold,
  Bot,
  Check,
  CheckSquare,
  Code,
  Copy,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  Heading1,
  Heading2,
  History,
  Italic,
  LayoutGrid,
  List,
  Link2,
  PanelLeft,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Quote,
  RemoveFormatting,
  Save,
  Search,
  Table,
  Trash2,
  X,
} from "lucide-react";
import { NodeAccentColor, NoteItem, WidgetConfig, WorkspaceNode } from "../../types/workspace";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useActiveNodesApartFromPlaces } from "../../store/workspacePlaces";
import { readTextFile, writeTextFile } from "../../lib/tauriBridge";
import { saveNoteImage } from "../../lib/screenMirrorApi";
import { noteExcerpt, noteImageMarkdown, noteImageUrl, noteLinkHref, noteLinkTarget, noteVersions } from "../../lib/noteMedia";
import { t } from "../../lib/i18n";
import {
  baseFileName,
  domToNoteMarkdown,
  markdownToNoteHtml,
  parentDirPath,
  sanitizeNoteFilename,
  titleFromNoteFile,
} from "../../lib/notesRichFormat";
import { AnchoredPopover, Divider, EmptyHint, Toolbar, ToolButton } from "../ui/kit";
import { NoteFileDialog } from "./NoteFileDialog";
import "./notesRich.css";

export type { NoteItem };

type NoteTemplateId = "blank" | "checklist" | "bug" | "architecture";

const DEFAULT_FOLDERS = ["General", "Arquitectura", "Tareas", "Bugs", "Reuniones"];

const DEFAULT_NOTE_CONTENT = `# Notas del proyecto

Escribe tus ideas, decisiones técnicas y listas de tareas aquí.

## Tareas activas
- [x] Configurar entorno de trabajo
- [ ] Documentar endpoints principales
- [ ] Revisar rendimiento de consultas

## Comandos frecuentes
\`\`\`bash
pnpm build
pnpm test:unit
\`\`\`
`;

function extractTitleFromMarkdown(md: string, fallback = "Notas del proyecto"): string {
  const lines = md.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    const headingMatch = /^#+\s+(.+)$/.exec(trimmed);
    if (headingMatch && headingMatch[1].trim()) {
      return headingMatch[1].trim().slice(0, 64);
    }
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.replace(/^[-*>#\s]+/, "").slice(0, 48) || fallback;
    }
  }
  return fallback;
}

function buildTemplate(kind: NoteTemplateId): { title: string; folder: string; content: string; color: NodeAccentColor } {
  const dateStr = new Date().toLocaleDateString("es-ES", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
  switch (kind) {
    case "checklist":
      return {
        title: "Checklist de tareas",
        folder: "Tareas",
        color: "emerald",
        content: `# Checklist de tareas

## Prioridad alta
- [ ] Revisar cambios pendientes en la rama actual
- [ ] Ejecutar pruebas unitarias y de integración
- [ ] Validar tipos y compilación limpia

## Seguimiento
- [ ] Actualizar documentación técnica
- [ ] Preparar despliegue
`,
      };
    case "bug":
      return {
        title: `Registro / Bug (${dateStr})`,
        folder: "Bugs",
        color: "rose",
        content: `# Registro de reunión / Bug — ${dateStr}

## Contexto / Síntoma
Describe brevemente el problema observado o el objetivo de la sesión.

## Pasos para reproducir
1. Abrir el módulo correspondiente
2. Ejecutar la acción
3. Observar el resultado en consola

## Diagnóstico y comandos
\`\`\`bash
git status -sb
\`\`\`

## Acciones acordadas
- [ ] Aislar la causa raíz
- [ ] Añadir prueba de regresión
`,
      };
    case "architecture":
      return {
        title: "Decisión de arquitectura",
        folder: "Arquitectura",
        color: "violet",
        content: `# Decisión de arquitectura (ADR)

| Campo | Detalle |
| --- | --- |
| Estado | Propuesto |
| Fecha | ${dateStr} |
| Impacto | Módulos principales |

## Contexto
¿Qué necesidad técnica o de producto estamos resolviendo?

## Propuesta
> Resumen claro de la arquitectura elegida y sus límites.

## Alternativas evaluadas
- Opción A: Simple pero menos escalable
- Opción B: Modular con contratos tipados
`,
      };
    case "blank":
    default:
      return {
        title: "Nueva nota",
        folder: "General",
        color: "cyan",
        content: "",
      };
  }
}

function formatRelativeDate(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "Ahora";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Hace ${diffMin}m`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Hace ${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `Hace ${diffDays}d`;
  return new Date(ts).toLocaleDateString("es-ES", { day: "2-digit", month: "short" });
}

function stripMarkdownPreview(md: string): string {
  const lines = md
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("```"));
  if (!lines.length) return "Sin contenido adicional";
  return lines[0]
    .replace(/^- \[[ xX]\]\s*/, "")
    .replace(/^[-*>]+\s*/, "")
    .replace(/[*_`~]/g, "")
    .slice(0, 60);
}

function placeCaretAtStart(el: Node) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function placeCaretAtEnd(el: Node) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function getCaretOffsetInBlock(block: Element): number | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!block.contains(range.startContainer)) return null;
  const pre = document.createRange();
  pre.selectNodeContents(block);
  pre.setEnd(range.startContainer, range.startOffset);
  return pre.toString().length;
}

function makeTaskElement(checked = false): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "note-rich-task";
  el.dataset.noteTask = "true";
  el.dataset.checked = checked ? "true" : "false";
  return el;
}

function replaceBlockElement(oldEl: HTMLElement, newEl: HTMLElement, atStart = false) {
  while (oldEl.firstChild) {
    newEl.appendChild(oldEl.firstChild);
  }
  if (!newEl.childNodes.length) {
    newEl.appendChild(document.createElement("br"));
  }
  oldEl.replaceWith(newEl);
  if (atStart) placeCaretAtStart(newEl);
  else placeCaretAtEnd(newEl);
}

interface Props {
  node: WorkspaceNode;
  /** Where notes persist (defaults to board node config; terminal view keeps its own panes). */
  onConfigChange?: (id: string, patch: Partial<WidgetConfig>) => void;
}

export const NotesSnippetsWidget: React.FC<Props> = ({ node, onConfigChange }) => {
  const storeUpdateNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);
  const updateNodeConfig = onConfigChange ?? storeUpdateNodeConfig;
  const dispatchCommandToTerminal = useWorkspaceStore((s) => s.dispatchCommandToTerminal);
  const dispatchTextToAi = useWorkspaceStore((s) => s.dispatchTextToAi);
  const addNode = useWorkspaceStore((s) => s.addNode);
  const activeWorkspaceRoot = useWorkspaceStore(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.rootPath || ""
  );
  const workspaceNodes = useActiveNodesApartFromPlaces();

  const cfg = node.config;

  const initialNotes = useMemo<NoteItem[]>(() => {
    if (Array.isArray(cfg.notesList) && cfg.notesList.length > 0) {
      return cfg.notesList;
    }
    const rawMd =
      typeof cfg.markdownNote === "string" && cfg.markdownNote.trim().length > 0
        ? cfg.markdownNote
        : DEFAULT_NOTE_CONTENT;
    return [
      {
        id: "note-default",
        title: extractTitleFromMarkdown(rawMd, "Notas del proyecto"),
        content: rawMd,
        folder: "General",
        tags: [],
        pinned: true,
        color: "cyan",
        updatedAt: Date.now(),
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [notes, setNotes] = useState<NoteItem[]>(initialNotes);
  const [notePanel, setNotePanel] = useState<{ type: "links" | "history"; anchor: DOMRect } | null>(null);
  const [activeNoteId, setActiveNoteId] = useState<string>(
    cfg.activeNoteId && initialNotes.some((n) => n.id === cfg.activeNoteId)
      ? cfg.activeNoteId
      : initialNotes[0].id
  );
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [folderFilter, setFolderFilter] = useState<string>("all");
  const [templateAnchor, setTemplateAnchor] = useState<DOMRect | null>(null);
  const [fileDialog, setFileDialog] = useState<{ mode: "open" | "save"; anchor: DOMRect } | null>(null);
  const [lastBrowseDir, setLastBrowseDir] = useState<string>("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [sentToAi, setSentToAi] = useState<boolean>(false);

  const templateBtnRef = useRef<HTMLButtonElement>(null);
  const openBtnRef = useRef<HTMLButtonElement>(null);
  const saveBtnRef = useRef<HTMLButtonElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const activeTableCellRef = useRef<HTMLTableCellElement | null>(null);
  const renderedNoteIdRef = useRef<string>("");
  const lastSyncedMarkdownRef = useRef<string>(
    initialNotes.find((n) => n.id === activeNoteId)?.content ?? initialNotes[0].content
  );

  // Persist initial migration if notesList was empty on first mount
  useEffect(() => {
    if (!Array.isArray(cfg.notesList) || cfg.notesList.length === 0) {
      const first = initialNotes[0];
      lastSyncedMarkdownRef.current = first.content;
      updateNodeConfig(node.id, {
        notesList: initialNotes,
        activeNoteId: first.id,
        markdownNote: first.content,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeNote = useMemo(
    () => notes.find((n) => n.id === activeNoteId) || notes[0],
    [notes, activeNoteId]
  );

  // Sync external updates from AI Director (node.config.markdownNote) into active note
  useEffect(() => {
    const extMd = cfg.markdownNote;
    if (cfg.activeNoteId && cfg.activeNoteId !== activeNote?.id) return;
    if (
      typeof extMd === "string" &&
      extMd !== lastSyncedMarkdownRef.current &&
      activeNote &&
      extMd !== activeNote.content
    ) {
      lastSyncedMarkdownRef.current = extMd;
      const nextTitle = extractTitleFromMarkdown(extMd, activeNote.title);
      const updated = notes.map((n) =>
        n.id === activeNote.id
          ? { ...n, content: extMd, title: nextTitle, versions: noteVersions(n, Date.now()), updatedAt: Date.now() }
          : n
      );
      setNotes(updated);
      updateNodeConfig(node.id, {
        notesList: updated,
        activeNoteId: activeNote.id,
      });
    }
  }, [cfg.markdownNote, cfg.activeNoteId, activeNote, notes, node.id, updateNodeConfig]);

  // Also sync external notesList updates if another tool updates notesList directly
  useEffect(() => {
    if (Array.isArray(cfg.notesList) && cfg.notesList.length > 0) {
      if (cfg.notesList !== notes) setNotes(cfg.notesList);
      if (cfg.activeNoteId && cfg.notesList.some((n) => n.id === cfg.activeNoteId)) {
        setActiveNoteId(cfg.activeNoteId);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg.notesList, cfg.activeNoteId]);

  // Keep rich "Ver" DOM hydrated cleanly when active note or external content changes, never overwriting active user typing
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || !activeNote) return;
    if (renderedNoteIdRef.current === activeNote.id && lastSyncedMarkdownRef.current === activeNote.content) {
      return;
    }
    renderedNoteIdRef.current = activeNote.id;
    lastSyncedMarkdownRef.current = activeNote.content;
    el.innerHTML = markdownToNoteHtml(activeNote.content);
  }, [activeNote]);

  const persistNotes = useCallback(
    (nextNotes: NoteItem[], nextActiveId: string) => {
      const current = nextNotes.find((n) => n.id === nextActiveId) || nextNotes[0];
      const md = current ? current.content : "";
      lastSyncedMarkdownRef.current = md;
      setNotes(nextNotes);
      setActiveNoteId(current ? current.id : "");
      updateNodeConfig(node.id, {
        notesList: nextNotes,
        activeNoteId: current ? current.id : "",
        markdownNote: md,
      });
    },
    [node.id, updateNodeConfig]
  );

  const handleSelectNote = (id: string) => {
    const target = notes.find((n) => n.id === id);
    if (!target) return;
    lastSyncedMarkdownRef.current = target.content;
    setActiveNoteId(id);
    updateNodeConfig(node.id, {
      activeNoteId: id,
      markdownNote: target.content,
    });
  };

  const latestNotes = useRef({ notes, activeNoteId });
  latestNotes.current = { notes, activeNoteId };
  const links = [
    ...notes.map((item) => ({ nodeId: node.id, ...item })),
    ...(workspaceNodes ?? []).flatMap((widget) => widget.id !== node.id && widget.type === "notes"
      ? (widget.config.notesList ?? []).map((item) => ({ nodeId: widget.id, ...item })) : []),
  ].filter((item) => item.nodeId !== node.id || item.id !== activeNote?.id);

  const handleUpdateActiveNote = useCallback(
    (patch: Partial<NoteItem>) => {
      if (!activeNote) return;
      const nextNotes = notes.map((n) => {
        if (n.id !== activeNote.id) return n;
        const updatedContent = patch.content !== undefined ? patch.content : n.content;
        const autoTitle =
          patch.title !== undefined
            ? patch.title
            : patch.content !== undefined && (!n.title || n.title === "Nueva nota" || n.title === "Notas del proyecto")
              ? extractTitleFromMarkdown(updatedContent, n.title)
              : n.title;
        const titleOrContentChanged = autoTitle !== n.title || updatedContent !== n.content;
        return {
          ...n,
          ...patch,
          title: autoTitle,
          versions: patch.versions ?? (titleOrContentChanged ? noteVersions(n, Date.now()) : n.versions),
          updatedAt: Date.now(),
        };
      });
      persistNotes(nextNotes, activeNote.id);
    },
    [activeNote, notes, persistNotes]
  );

  const syncFromDom = useCallback(() => {
    const el = surfaceRef.current;
    if (!el || !activeNote) return;
    if (!el.firstElementChild && !(el.textContent ?? "").trim()) {
      const p = document.createElement("p");
      p.appendChild(document.createElement("br"));
      el.innerHTML = "";
      el.appendChild(p);
      placeCaretAtStart(p);
    }
    const md = domToNoteMarkdown(el);
    lastSyncedMarkdownRef.current = md;
    renderedNoteIdRef.current = activeNote.id;
    handleUpdateActiveNote({ content: md });
  }, [activeNote, handleUpdateActiveNote]);

  const handleCreateNote = (kind: NoteTemplateId = "blank") => {
    const tpl = buildTemplate(kind);
    const newNote: NoteItem = {
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: tpl.title,
      content: tpl.content,
      folder: tpl.folder,
      tags: [],
      pinned: false,
      color: tpl.color,
      updatedAt: Date.now(),
    };
    const nextNotes = [newNote, ...notes];
    renderedNoteIdRef.current = "";
    persistNotes(nextNotes, newNote.id);
    setTemplateAnchor(null);
    requestAnimationFrame(() => {
      const el = surfaceRef.current;
      if (el) {
        el.focus();
        const first = el.firstElementChild;
        if (first) placeCaretAtEnd(first);
      }
    });
  };

  const handleTogglePin = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const nextNotes = notes.map((n) =>
      n.id === id ? { ...n, pinned: !n.pinned, updatedAt: Date.now() } : n
    );
    persistNotes(nextNotes, activeNote?.id || nextNotes[0].id);
  };

  const handleDuplicateNote = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const orig = notes.find((n) => n.id === id);
    if (!orig) return;
    const copy: NoteItem = {
      ...orig,
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: `${orig.title} (copia)`,
      pinned: false,
      updatedAt: Date.now(),
    };
    const nextNotes = [copy, ...notes];
    persistNotes(nextNotes, copy.id);
  };

  const handleDeleteNote = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    renderedNoteIdRef.current = "";
    if (notes.length <= 1) {
      const blank = buildTemplate("blank");
      const resetNote: NoteItem = {
        id: "note-default",
        title: blank.title,
        content: blank.content,
        folder: "General",
        pinned: false,
        color: "cyan",
        updatedAt: Date.now(),
      };
      persistNotes([resetNote], resetNote.id);
      return;
    }
    const nextNotes = notes.filter((n) => n.id !== id);
    const nextActive = activeNoteId === id ? nextNotes[0].id : activeNoteId;
    persistNotes(nextNotes, nextActive);
  };

  const folders = useMemo(() => {
    const set = new Set<string>(DEFAULT_FOLDERS);
    for (const n of notes) {
      if (n.folder && n.folder.trim()) set.add(n.folder.trim());
    }
    return Array.from(set);
  }, [notes]);

  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return notes
      .filter((n) => {
        if (folderFilter === "pinned" && !n.pinned) return false;
        if (folderFilter !== "all" && folderFilter !== "pinned" && (n.folder || "General") !== folderFilter) {
          return false;
        }
        if (!q) return true;
        return (
          n.title.toLowerCase().includes(q) ||
          n.content.toLowerCase().includes(q) ||
          (n.folder || "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) {
          return a.pinned ? -1 : 1;
        }
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
  }, [notes, searchQuery, folderFilter]);

  /** Finds the current top-level editable block inside `surfaceRef`, focusing the editor if needed. */
  const findCurrentBlock = useCallback((): HTMLElement | null => {
    const root = surfaceRef.current;
    if (!root) return null;
    root.focus();
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      let cur: Node | null = sel.getRangeAt(0).startContainer;
      if (cur === root) {
        const idx = Math.min(sel.getRangeAt(0).startOffset, Math.max(0, root.children.length - 1));
        const direct = root.children[idx];
        if (direct instanceof HTMLElement) return direct;
      }
      while (cur && cur.parentNode && cur.parentNode !== root) {
        cur = cur.parentNode;
      }
      if (cur instanceof HTMLElement && cur.parentNode === root) {
        return cur;
      }
    }
    let last = root.lastElementChild;
    if (!last) {
      const p = document.createElement("p");
      p.appendChild(document.createElement("br"));
      root.appendChild(p);
      last = p;
    }
    if (last instanceof HTMLElement) {
      placeCaretAtEnd(last);
      return last;
    }
    return null;
  }, []);

  const applyHeading = (tag: "h1" | "h2") => {
    const block = findCurrentBlock();
    if (!block) return;
    if (block.dataset.noteCodeblock === "true" || block.dataset.noteTable === "true") return;
    const nextTag = block.tagName.toLowerCase() === tag ? "p" : tag;
    replaceBlockElement(block, document.createElement(nextTag));
    syncFromDom();
  };

  const applyTaskToggle = () => {
    const block = findCurrentBlock();
    if (!block) return;
    if (block.dataset.noteCodeblock === "true" || block.dataset.noteTable === "true") return;
    if (block.tagName === "UL" || block.tagName === "OL") {
      const p = makeTaskElement(false);
      p.textContent = block.textContent ?? "";
      if (!p.textContent) p.appendChild(document.createElement("br"));
      block.replaceWith(p);
      placeCaretAtEnd(p);
      syncFromDom();
      return;
    }
    if (block.dataset.noteTask === "true") {
      replaceBlockElement(block, document.createElement("p"));
    } else {
      replaceBlockElement(block, makeTaskElement(false));
    }
    syncFromDom();
  };

  const applyQuoteToggle = () => {
    const block = findCurrentBlock();
    if (!block) return;
    if (block.dataset.noteCodeblock === "true" || block.dataset.noteTable === "true") return;
    const nextTag = block.tagName === "BLOCKQUOTE" ? "p" : "blockquote";
    replaceBlockElement(block, document.createElement(nextTag));
    syncFromDom();
  };

  const applyBulletList = () => {
    const root = surfaceRef.current;
    if (!root) return;
    root.focus();
    document.execCommand("insertUnorderedList");
    syncFromDom();
  };

  const applyInlineStyle = (cmd: "bold" | "italic") => {
    const root = surfaceRef.current;
    if (!root) return;
    root.focus();
    document.execCommand(cmd);
    syncFromDom();
  };

  const clearFormatting = () => {
    const root = surfaceRef.current;
    if (!root) return;
    root.focus();
    document.execCommand("removeFormat");
    const block = findCurrentBlock();
    if (
      block &&
      (block.tagName === "H1" ||
        block.tagName === "H2" ||
        block.tagName === "H3" ||
        block.tagName === "BLOCKQUOTE" ||
        block.dataset.noteTask === "true")
    ) {
      replaceBlockElement(block, document.createElement("p"));
    } else if (block && (block.tagName === "UL" || block.tagName === "OL")) {
      document.execCommand(block.tagName === "UL" ? "insertUnorderedList" : "insertOrderedList");
    }
    syncFromDom();
  };

  const applyInlineCode = () => {
    const root = surfaceRef.current;
    if (!root) return;
    root.focus();
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return;
    const ancestorEl =
      range.commonAncestorContainer.nodeType === 1
        ? (range.commonAncestorContainer as HTMLElement)
        : range.commonAncestorContainer.parentElement;
    const existing = ancestorEl?.closest("code:not(.note-rich-pre code)");
    if (existing && root.contains(existing)) {
      const txt = document.createTextNode(existing.textContent ?? "");
      existing.replaceWith(txt);
      placeCaretAtEnd(txt);
      syncFromDom();
      return;
    }
    const code = document.createElement("code");
    code.className = "note-rich-inline-code";
    code.textContent = range.collapsed ? "codigo" : range.toString();
    range.deleteContents();
    range.insertNode(code);
    const nextRange = document.createRange();
    if (range.collapsed) {
      nextRange.selectNodeContents(code);
    } else {
      nextRange.setStartAfter(code);
      nextRange.collapse(true);
    }
    sel.removeAllRanges();
    sel.addRange(nextRange);
    syncFromDom();
  };

  const insertCodeBlock = () => {
    const root = surfaceRef.current;
    if (!root) return;
    const block = findCurrentBlock();
    const wrapper = document.createElement("div");
    wrapper.innerHTML = markdownToNoteHtml("```bash\npnpm dev\n```");
    const codeBlock = wrapper.firstElementChild as HTMLElement | null;
    if (!codeBlock) return;
    const trailingP = document.createElement("p");
    trailingP.appendChild(document.createElement("br"));

    if (block && block.tagName === "P" && !(block.textContent ?? "").trim()) {
      block.replaceWith(codeBlock);
    } else if (block) {
      block.after(codeBlock);
    } else {
      root.appendChild(codeBlock);
    }
    if (!codeBlock.nextElementSibling) {
      codeBlock.after(trailingP);
    }
    const codeTarget = codeBlock.querySelector("pre code");
    if (codeTarget) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(codeTarget);
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    syncFromDom();
  };

  const insertTableBlock = () => {
    const root = surfaceRef.current;
    if (!root) return;
    const block = findCurrentBlock();
    const wrapper = document.createElement("div");
    wrapper.innerHTML = markdownToNoteHtml("| Columna 1 | Columna 2 |\n| --- | --- |\n| Dato | Valor |");
    const tableWrap = wrapper.firstElementChild as HTMLElement | null;
    if (!tableWrap) return;
    const trailingP = document.createElement("p");
    trailingP.appendChild(document.createElement("br"));

    if (block && block.tagName === "P" && !(block.textContent ?? "").trim()) {
      block.replaceWith(tableWrap);
    } else if (block) {
      block.after(tableWrap);
    } else {
      root.appendChild(tableWrap);
    }
    if (!tableWrap.nextElementSibling) {
      tableWrap.after(trailingP);
    }
    const firstCell = tableWrap.querySelector("tbody td");
    if (firstCell) placeCaretAtEnd(firstCell);
    syncFromDom();
  };

  /** Converts intuitive plain-text prefixes (`# `, `- `, `[] `, `> `) into visual blocks as the user types. */
  const tryAutoConvertPrefix = useCallback(() => {
    const root = surfaceRef.current;
    if (!root) return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
    let node: Node | null = sel.getRangeAt(0).startContainer;
    while (node && node.parentNode && node.parentNode !== root) {
      node = node.parentNode;
    }
    if (!(node instanceof HTMLElement) || node.parentNode !== root) return false;
    if (node.tagName !== "P" && node.tagName !== "DIV") return false;
    if (node.dataset.noteTask || node.dataset.noteCodeblock || node.dataset.noteTable) return false;

    const raw = (node.textContent ?? "").replaceAll("\u00a0", " ");
    const offset = getCaretOffsetInBlock(node);
    if (offset === null) return false;

    const matchPrefix = (prefix: string, createFn: () => HTMLElement): boolean => {
      if (!raw.startsWith(prefix) || offset < prefix.length) return false;
      const rest = raw.slice(prefix.length);
      const next = createFn();
      if (next.tagName === "UL" || next.tagName === "OL") {
        const li = document.createElement("li");
        if (rest) li.textContent = rest;
        else li.appendChild(document.createElement("br"));
        next.appendChild(li);
        node.replaceWith(next);
        placeCaretAtStart(li);
      } else {
        if (rest) next.textContent = rest;
        else next.appendChild(document.createElement("br"));
        node.replaceWith(next);
        placeCaretAtStart(next);
      }
      return true;
    };

    if (matchPrefix("- [ ] ", () => makeTaskElement(false))) return true;
    if (matchPrefix("[] ", () => makeTaskElement(false))) return true;
    if (matchPrefix("### ", () => document.createElement("h3"))) return true;
    if (matchPrefix("## ", () => document.createElement("h2"))) return true;
    if (matchPrefix("# ", () => document.createElement("h1"))) return true;
    if (matchPrefix("- ", () => document.createElement("ul"))) return true;
    if (matchPrefix("* ", () => document.createElement("ul"))) return true;
    if (matchPrefix("1. ", () => document.createElement("ol"))) return true;
    if (matchPrefix("> ", () => document.createElement("blockquote"))) return true;
    return false;
  }, []);

  const handleEditorInput = () => {
    tryAutoConvertPrefix();
    syncFromDom();
  };

  const removeRichBlockElement = useCallback(
    (blockEl: HTMLElement) => {
      const root = surfaceRef.current;
      if (!root) return;
      const nextSibling = blockEl.nextElementSibling;
      const prevSibling = blockEl.previousElementSibling;
      blockEl.remove();
      if (!root.firstElementChild) {
        const p = document.createElement("p");
        p.appendChild(document.createElement("br"));
        root.appendChild(p);
        placeCaretAtStart(p);
      } else if (nextSibling instanceof HTMLElement && !nextSibling.dataset.noteTable && !nextSibling.dataset.noteCodeblock) {
        placeCaretAtStart(nextSibling);
      } else if (prevSibling instanceof HTMLElement && !prevSibling.dataset.noteTable && !prevSibling.dataset.noteCodeblock) {
        placeCaretAtEnd(prevSibling);
      }
      syncFromDom();
    },
    [syncFromDom]
  );

  const handleTableAction = useCallback(
    (actionEl: HTMLElement, tableWrap: HTMLElement) => {
      const table = tableWrap.querySelector("table");
      if (!table) return;
      const headRow = table.querySelector("thead tr");
      let tbody = table.querySelector("tbody");
      if (!tbody) {
        tbody = document.createElement("tbody");
        table.appendChild(tbody);
      }
      if (!headRow) return;

      const activeCell =
        activeTableCellRef.current && table.contains(activeTableCellRef.current)
          ? activeTableCellRef.current
          : null;
      const activeRow = activeCell?.closest("tr") ?? null;
      const colCount = Math.max(1, headRow.children.length);

      if (actionEl.dataset.noteTableDelete) {
        removeRichBlockElement(tableWrap);
        return;
      }

      if (actionEl.dataset.noteTableAddRow) {
        const tr = document.createElement("tr");
        for (let c = 0; c < colCount; c++) {
          const td = document.createElement("td");
          td.appendChild(document.createElement("br"));
          tr.appendChild(td);
        }
        if (activeRow && activeRow.parentElement === tbody) {
          activeRow.after(tr);
        } else {
          tbody.appendChild(tr);
        }
        const firstTd = tr.children[0] as HTMLTableCellElement | undefined;
        if (firstTd) {
          activeTableCellRef.current = firstTd;
          placeCaretAtStart(firstTd);
        }
        syncFromDom();
        return;
      }

      if (actionEl.dataset.noteTableDelRow) {
        const rows = Array.from(tbody.children).filter((el): el is HTMLTableRowElement => el.tagName === "TR");
        if (rows.length <= 1) return;
        const targetRow =
          activeRow && activeRow.parentElement === tbody
            ? (activeRow as HTMLTableRowElement)
            : rows[rows.length - 1];
        const fallbackRow =
          (targetRow.previousElementSibling as HTMLTableRowElement | null) ||
          (targetRow.nextElementSibling as HTMLTableRowElement | null);
        targetRow.remove();
        const fallbackCell = fallbackRow?.children[0] as HTMLTableCellElement | undefined;
        if (fallbackCell) {
          activeTableCellRef.current = fallbackCell;
          placeCaretAtStart(fallbackCell);
        }
        syncFromDom();
        return;
      }

      if (actionEl.dataset.noteTableAddCol) {
        const insertAt = activeCell ? Math.min(colCount, activeCell.cellIndex + 1) : colCount;
        const th = document.createElement("th");
        th.textContent = `Columna ${colCount + 1}`;
        headRow.insertBefore(th, headRow.children[insertAt] ?? null);
        for (const row of Array.from(tbody.children)) {
          if (row.tagName !== "TR") continue;
          const td = document.createElement("td");
          td.appendChild(document.createElement("br"));
          row.insertBefore(td, row.children[insertAt] ?? null);
        }
        activeTableCellRef.current = th;
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(th);
        sel?.removeAllRanges();
        sel?.addRange(range);
        syncFromDom();
        return;
      }

      if (actionEl.dataset.noteTableDelCol) {
        if (colCount <= 1) return;
        const delIdx = activeCell ? Math.min(colCount - 1, activeCell.cellIndex) : colCount - 1;
        headRow.children[delIdx]?.remove();
        for (const row of Array.from(tbody.children)) {
          if (row.tagName === "TR") row.children[delIdx]?.remove();
        }
        const nextCol = Math.min(delIdx, Math.max(0, headRow.children.length - 1));
        const nextCell = headRow.children[nextCol] as HTMLTableCellElement | undefined;
        if (nextCell) {
          activeTableCellRef.current = nextCell;
          placeCaretAtStart(nextCell);
        }
        syncFromDom();
      }
    },
    [removeRichBlockElement, syncFromDom]
  );

  const handleEditorMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const cell = target.closest<HTMLTableCellElement>("td, th");
    if (cell) activeTableCellRef.current = cell;

    if (
      target.closest(
        "[data-note-code-copy], [data-note-code-run], [data-note-code-delete], [data-note-table-add-row], [data-note-table-del-row], [data-note-table-add-col], [data-note-table-del-col], [data-note-table-delete]"
      )
    ) {
      e.preventDefault();
      return;
    }
    const taskEl = target.closest<HTMLElement>('[data-note-task="true"]');
    if (taskEl) {
      const rect = taskEl.getBoundingClientRect();
      if (e.clientX - rect.left <= 24) {
        e.preventDefault();
        taskEl.dataset.checked = taskEl.dataset.checked === "true" ? "false" : "true";
        syncFromDom();
      }
    }
  };

  const handleEditorChange = (e: React.FormEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLSelectElement && target.dataset.noteCodeLang) {
      const codeBlock = target.closest<HTMLElement>("[data-note-codeblock]");
      if (codeBlock) {
        codeBlock.dataset.lang = target.value;
        syncFromDom();
      }
    }
  };

  const handleEditorClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const tableBtn = target.closest<HTMLElement>(
      "[data-note-table-add-row], [data-note-table-del-row], [data-note-table-add-col], [data-note-table-del-col], [data-note-table-delete]"
    );
    if (tableBtn) {
      e.preventDefault();
      const wrap = tableBtn.closest<HTMLElement>("[data-note-table]");
      if (wrap) handleTableAction(tableBtn, wrap);
      return;
    }
    const delCodeBtn = target.closest<HTMLButtonElement>("[data-note-code-delete]");
    if (delCodeBtn) {
      e.preventDefault();
      const codeBlock = delCodeBtn.closest<HTMLElement>("[data-note-codeblock]");
      if (codeBlock) removeRichBlockElement(codeBlock);
      return;
    }
    const copyBtn = target.closest<HTMLButtonElement>("[data-note-code-copy]");
    if (copyBtn) {
      e.preventDefault();
      const code = copyBtn.closest("[data-note-codeblock]")?.querySelector("pre code")?.textContent ?? "";
      navigator.clipboard.writeText(code.replaceAll("\u00a0", " ")).catch(() => {});
      copyBtn.textContent = "Copiado";
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = "Copiar";
      }, 1500);
      return;
    }
    const runBtn = target.closest<HTMLButtonElement>("[data-note-code-run]");
    if (runBtn) {
      e.preventDefault();
      const code = (runBtn.closest("[data-note-codeblock]")?.querySelector("pre code")?.textContent ?? "")
        .replaceAll("\u00a0", " ")
        .trim();
      if (code) dispatchCommandToTerminal(code);
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a[href]");
    const href = link?.getAttribute("href");
    const note = href && noteLinkTarget(href);
    if (note) {
      e.preventDefault();
      if (note.nodeId === node.id && notes.some((item) => item.id === note.noteId)) handleSelectNote(note.noteId);
      else if (!useWorkspaceStore.getState().openWorkspaceNote(note.nodeId, note.noteId)) setFileError(t("No se encontró la nota enlazada."));
      return;
    }
    if (href && /^(https?:|mailto:)/i.test(href) && (e.ctrlKey || e.metaKey || e.detail === 1)) {
      e.preventDefault();
      window.open(href, "_blank", "noopener,noreferrer");
    }
  };

  const handleEditorPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const image = [...e.clipboardData.files].find((file) => file.type.startsWith("image/"));
    if (image && activeNote) {
      e.preventDefault();
      const noteId = activeNote.id;
      const block = findCurrentBlock();
      void saveNoteImage(image).then((id) => {
        const { notes: current, activeNoteId: selected } = latestNotes.current;
        const root = surfaceRef.current;
        const previous = current.find((item) => item.id === noteId);
        if (!previous || !root) return;
        const label = t("Imagen pegada");
        let content = `${previous.content.trimEnd()}\n\n${noteImageMarkdown(id, label)}`.trim();
        if (noteId === selected && block && root.contains(block)) {
          const paragraph = document.createElement("p");
          const attachment = document.createElement("img");
          attachment.dataset.noteImage = id;
          attachment.alt = label;
          attachment.src = noteImageUrl(id) ?? "";
          attachment.className = "note-rich-image";
          attachment.draggable = false;
          paragraph.append(attachment);
          block.after(paragraph);
          paragraph.after(document.createElement("p"));
          const next = paragraph.nextElementSibling!;
          next.append(document.createElement("br"));
          placeCaretAtStart(next);
          content = domToNoteMarkdown(root);
          renderedNoteIdRef.current = noteId;
        } else if (noteId === selected) {
          renderedNoteIdRef.current = "";
        }
        persistNotes(current.map((item) => item.id === noteId ? {
          ...item, content, versions: noteVersions(item, Date.now()), updatedAt: Date.now(),
        } : item), selected);
      }).catch((error) => setFileError(String(error)));
      return;
    }
    const plain = e.clipboardData.getData("text/plain");
    if (!plain) return;
    e.preventDefault();
    const sel = window.getSelection();
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const inCode =
      range &&
      (range.startContainer.nodeType === 1
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement)?.closest("[data-note-codeblock] pre code");
    if (inCode && range && sel) {
      range.deleteContents();
      const textNode = document.createTextNode(plain.replace(/\r\n?/g, "\n"));
      range.insertNode(textNode);
      const after = document.createRange();
      after.setStartAfter(textNode);
      after.collapse(true);
      sel.removeAllRanges();
      sel.addRange(after);
    } else {
      document.execCommand("insertText", false, plain);
    }
    syncFromDom();
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const root = surfaceRef.current;
    if (!root) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);

    const tableCell =
      (range.startContainer.nodeType === 1
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement)?.closest<HTMLTableCellElement>("[data-note-table] td, [data-note-table] th") ?? null;

    if (tableCell) {
      activeTableCellRef.current = tableCell;
      const table = tableCell.closest("table");
      if (table && e.key === "Tab") {
        e.preventDefault();
        const cells = Array.from(table.querySelectorAll<HTMLTableCellElement>("th, td"));
        const idx = cells.indexOf(tableCell);
        if (e.shiftKey) {
          if (idx > 0) {
            activeTableCellRef.current = cells[idx - 1];
            placeCaretAtStart(cells[idx - 1]);
          }
        } else if (idx >= 0 && idx + 1 < cells.length) {
          activeTableCellRef.current = cells[idx + 1];
          placeCaretAtStart(cells[idx + 1]);
        } else {
          const tableWrap = table.closest<HTMLElement>("[data-note-table]");
          const addRowBtn = tableWrap?.querySelector<HTMLElement>("[data-note-table-add-row]");
          if (addRowBtn && tableWrap) handleTableAction(addRowBtn, tableWrap);
        }
        return;
      }
      if (table && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>("tr"));
        const curRow = tableCell.closest("tr");
        const rIdx = curRow ? rows.indexOf(curRow) : -1;
        const nextCell = rIdx >= 0 && rIdx + 1 < rows.length ? rows[rIdx + 1].cells[tableCell.cellIndex] : null;
        if (nextCell) {
          activeTableCellRef.current = nextCell;
          placeCaretAtStart(nextCell);
        } else {
          const tableWrap = table.closest<HTMLElement>("[data-note-table]");
          if (tableWrap) {
            const p = document.createElement("p");
            p.appendChild(document.createElement("br"));
            tableWrap.after(p);
            placeCaretAtStart(p);
            syncFromDom();
          }
        }
        return;
      }
    }

    const codeTarget =
      (range.startContainer.nodeType === 1
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement)?.closest("[data-note-codeblock] pre code") ?? null;

    if (codeTarget && e.key === "Backspace" && sel.isCollapsed) {
      const offset = getCaretOffsetInBlock(codeTarget);
      if (offset === 0) {
        e.preventDefault();
        if (!(codeTarget.textContent ?? "").trim()) {
          const codeBlock = codeTarget.closest("[data-note-codeblock]") as HTMLElement;
          const p = document.createElement("p");
          p.appendChild(document.createElement("br"));
          codeBlock.replaceWith(p);
          placeCaretAtStart(p);
          syncFromDom();
        }
        return;
      }
    }

    if (codeTarget && e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        const block = codeTarget.closest("[data-note-codeblock]") as HTMLElement;
        const p = document.createElement("p");
        p.appendChild(document.createElement("br"));
        block.after(p);
        placeCaretAtStart(p);
      } else {
        range.deleteContents();
        const nl = document.createTextNode("\n");
        range.insertNode(nl);
        const after = document.createRange();
        after.setStartAfter(nl);
        after.collapse(true);
        sel.removeAllRanges();
        sel.addRange(after);
      }
      syncFromDom();
      return;
    }

    let block: Node | null = range.startContainer;
    while (block && block.parentNode && block.parentNode !== root) {
      block = block.parentNode;
    }
    if (!(block instanceof HTMLElement) || block.parentNode !== root) return;

    const isTask = block.dataset.noteTask === "true";
    const isHeadingOrQuote =
      block.tagName === "H1" || block.tagName === "H2" || block.tagName === "H3" || block.tagName === "BLOCKQUOTE";

    if ((isTask || isHeadingOrQuote) && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (isTask && !(block.textContent ?? "").trim()) {
        replaceBlockElement(block, document.createElement("p"), true);
        syncFromDom();
        return;
      }
      const tailRange = document.createRange();
      tailRange.setStart(range.endContainer, range.endOffset);
      tailRange.setEndAfter(block.lastChild ?? block);
      if (!range.collapsed) range.deleteContents();
      const frag = tailRange.extractContents();
      const nextEl = isTask ? makeTaskElement(false) : document.createElement("p");
      nextEl.appendChild(frag);
      if (!nextEl.textContent?.trim() && !nextEl.querySelector("br")) {
        nextEl.innerHTML = "";
        nextEl.appendChild(document.createElement("br"));
      }
      if (!block.textContent?.trim() && !block.querySelector("br")) {
        block.innerHTML = "";
        block.appendChild(document.createElement("br"));
      }
      block.after(nextEl);
      placeCaretAtStart(nextEl);
      syncFromDom();
      return;
    }

    if ((isTask || isHeadingOrQuote) && e.key === "Backspace" && sel.isCollapsed) {
      const offset = getCaretOffsetInBlock(block);
      if (offset === 0) {
        e.preventDefault();
        replaceBlockElement(block, document.createElement("p"), true);
        syncFromDom();
      }
    }
  };

  const saveToPath = useCallback(
    async (targetPath: string) => {
      if (!activeNote) return;
      const contentToWrite = surfaceRef.current
        ? domToNoteMarkdown(surfaceRef.current)
        : activeNote.content;
      lastSyncedMarkdownRef.current = contentToWrite;
      await writeTextFile(targetPath, contentToWrite);
      const dir = parentDirPath(targetPath);
      if (dir) setLastBrowseDir(dir);
      setFileError(null);
      handleUpdateActiveNote({
        content: contentToWrite,
        filePath: targetPath,
        savedContent: contentToWrite,
      });
      setCopiedId("save-note");
      setTimeout(() => {
        setCopiedId((curr) => (curr === "save-note" ? null : curr));
      }, 1500);
    },
    [activeNote, handleUpdateActiveNote]
  );

  const openFromPath = useCallback(
    async (targetPath: string) => {
      const content = await readTextFile(targetPath);
      const dir = parentDirPath(targetPath);
      if (dir) setLastBrowseDir(dir);
      setFileError(null);
      const existing = notes.find((n) => n.filePath === targetPath);
      const fallbackTitle = titleFromNoteFile(targetPath);
      const nextTitle = extractTitleFromMarkdown(content, fallbackTitle);
      const parentName = dir ? baseFileName(dir) : "Externas";
      renderedNoteIdRef.current = "";

      if (existing) {
        const nextNotes = notes.map((n) =>
          n.id === existing.id
            ? { ...n, title: nextTitle, content, savedContent: content, updatedAt: Date.now() }
            : n
        );
        persistNotes(nextNotes, existing.id);
      } else {
        const loaded: NoteItem = {
          id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title: nextTitle,
          content,
          folder: parentName || "Externas",
          filePath: targetPath,
          savedContent: content,
          tags: [],
          pinned: false,
          color: "cyan",
          updatedAt: Date.now(),
        };
        persistNotes([loaded, ...notes], loaded.id);
      }
    },
    [notes, persistNotes]
  );

  const handleSaveButtonClick = useCallback(() => {
    if (!activeNote) return;
    if (activeNote.filePath) {
      void saveToPath(activeNote.filePath).catch((err) => {
        setFileError(String(err).replace(/^Error:\s*/, ""));
      });
      return;
    }
    const rect = saveBtnRef.current?.getBoundingClientRect();
    if (rect) setFileDialog({ mode: "save", anchor: rect });
  }, [activeNote, saveToPath]);

  const handleCopyText = (text: string, id: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
    setCopiedId(id);
    setTimeout(() => {
      setCopiedId((curr) => (curr === id ? null : curr));
    }, 1500);
  };

  const handleSendToAi = () => {
    if (!activeNote) return;
    const prompt = `Contexto de la nota "${activeNote.title}":\n\n${activeNote.content}`;
    dispatchTextToAi(prompt, false);
    setSentToAi(true);
    setTimeout(() => setSentToAi(false), 1600);
  };

  const handleOpenMacroPadWithSnippets = () => {
    const legacySnippets = Array.isArray(cfg.snippets) ? cfg.snippets : [];
    addNode("macropad", {
      title: "Macro Pad",
      config: {
        snippets: legacySnippets,
      },
    });
  };

  const stats = useMemo(() => {
    const content = activeNote?.content || "";
    const chars = content.length;
    const words = content.trim() ? content.trim().split(/\s+/).length : 0;
    const lines = content ? content.split(/\r?\n/).length : 1;
    const readingMin = Math.max(1, Math.ceil(words / 200));
    const tasksTotal = (content.match(/^\s*[-*]\s+\[[ xX]\]/gm) || []).length;
    const tasksDone = (content.match(/^\s*[-*]\s+\[[xX]\]/gm) || []).length;
    return { chars, words, lines, readingMin, tasksTotal, tasksDone };
  }, [activeNote?.content]);

  const hasLegacySnippets = Array.isArray(cfg.snippets) && cfg.snippets.length > 0;
  const editorIsEmpty = !(activeNote?.content ?? "").trim();
  const hasUnsavedFileChanges =
    Boolean(activeNote?.filePath) && activeNote?.content !== activeNote?.savedContent;
  const dialogInitialDir =
    (activeNote?.filePath ? parentDirPath(activeNote.filePath) : "") ||
    lastBrowseDir ||
    activeWorkspaceRoot ||
    "";

  return (
    <div
      className="flex flex-col h-full w-full bg-black text-white text-xs select-none overflow-hidden"
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          e.stopPropagation();
          handleSaveButtonClick();
        }
      }}
    >
      {/* Top Toolbar */}
      <Toolbar className="gap-1.5 @container">
        <div className="flex items-center gap-0.5 min-w-0 overflow-x-auto no-scrollbar">
          <ToolButton
            active={sidebarOpen}
            onClick={() => setSidebarOpen((v) => !v)}
            icon={
              sidebarOpen ? (
                <PanelLeftClose className="w-3.5 h-3.5" />
              ) : (
                <PanelLeft className="w-3.5 h-3.5" />
              )
            }
            title={sidebarOpen ? "Ocultar lista de notas" : "Mostrar lista de notas"}
          />
          <ToolButton
            onClick={() => handleCreateNote("blank")}
            icon={<Plus className="w-3.5 h-3.5" />}
            title="Nueva nota"
            aria-label="Nueva nota"
          />
          <ToolButton
            ref={templateBtnRef}
            active={Boolean(templateAnchor)}
            onClick={() =>
              setTemplateAnchor((prev) =>
                prev ? null : templateBtnRef.current?.getBoundingClientRect() ?? null
              )
            }
            icon={<FilePlus2 className="w-3.5 h-3.5" />}
            title="Crear nota desde plantilla"
          />

          <Divider className="mx-0.5" />
          <div className="flex items-center gap-0.5" onMouseDown={(e) => e.preventDefault()}>
            <ToolButton
              onClick={() => applyHeading("h1")}
              icon={<Heading1 className="w-3.5 h-3.5" />}
              title="Título"
            />
            <ToolButton
              onClick={() => applyHeading("h2")}
              icon={<Heading2 className="w-3.5 h-3.5" />}
              title="Subtítulo"
            />
            <ToolButton
              onClick={() => applyInlineStyle("bold")}
              icon={<Bold className="w-3.5 h-3.5" />}
              title="Negrita (Ctrl+B)"
            />
            <ToolButton
              onClick={() => applyInlineStyle("italic")}
              icon={<Italic className="w-3.5 h-3.5" />}
              title="Cursiva (Ctrl+I)"
            />
            <ToolButton
              onClick={applyTaskToggle}
              icon={<CheckSquare className="w-3.5 h-3.5" />}
              title="Lista de tareas"
            />
            <ToolButton
              onClick={applyBulletList}
              icon={<List className="w-3.5 h-3.5" />}
              title="Lista con viñetas"
            />
            <ToolButton
              onClick={insertCodeBlock}
              icon={<FileCode2 className="w-3.5 h-3.5" />}
              title="Bloque de código ejecutable"
            />
            <div className="hidden @[480px]:flex items-center gap-0.5">
              <ToolButton
                onClick={applyInlineCode}
                icon={<Code className="w-3.5 h-3.5" />}
                title="Código en línea"
              />
              <ToolButton
                onClick={applyQuoteToggle}
                icon={<Quote className="w-3.5 h-3.5" />}
                title="Cita"
              />
              <ToolButton
                onClick={insertTableBlock}
                icon={<Table className="w-3.5 h-3.5" />}
                title="Insertar tabla"
              />
              <ToolButton
                onClick={clearFormatting}
                icon={<RemoveFormatting className="w-3.5 h-3.5" />}
                title="Limpiar formato"
              />
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {hasLegacySnippets && (
            <ToolButton
              onClick={handleOpenMacroPadWithSnippets}
              icon={<LayoutGrid className="w-3.5 h-3.5" />}
              title="Abrir tus comandos guardados en un Macro Pad"
            >
              Macro Pad
            </ToolButton>
          )}
          <ToolButton
            ref={openBtnRef}
            active={fileDialog?.mode === "open"}
            onClick={() => {
              const rect = openBtnRef.current?.getBoundingClientRect();
              if (!rect) return;
              setFileDialog((prev) =>
                prev?.mode === "open" ? null : { mode: "open", anchor: rect }
              );
            }}
            icon={<FolderOpen className="w-3.5 h-3.5" />}
            title="Abrir nota desde otra carpeta"
            aria-label="Abrir nota de otro directorio"
          >
            <span className="hidden @[400px]:inline">Abrir</span>
          </ToolButton>
          <ToolButton disabled={!activeNote || !links.length}
            icon={<Link2 size={14} />} title={t("Enlazar nota")} aria-label={t("Enlazar nota")}
            onClick={(event) => setNotePanel({ type: "links", anchor: event.currentTarget.getBoundingClientRect() })} />
          <ToolButton disabled={!activeNote}
            icon={<History size={14} />} title={t("Historial de versiones")} aria-label={t("Historial de versiones")}
            onClick={(event) => setNotePanel({ type: "history", anchor: event.currentTarget.getBoundingClientRect() })} />
          <ToolButton
            ref={saveBtnRef}
            active={fileDialog?.mode === "save"}
            onClick={handleSaveButtonClick}
            disabled={!activeNote}
            icon={copiedId === "save-note" ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Save className="w-3.5 h-3.5" />}
            title={
              activeNote?.filePath
                ? `Guardar cambios en ${activeNote.filePath} (Ctrl+S)`
                : "Guardar nota en una carpeta (Ctrl+S)"
            }
            aria-label="Guardar nota"
          >
            <span className="hidden @[400px]:inline">
              {copiedId === "save-note" ? "Guardada" : "Guardar"}
            </span>
          </ToolButton>
        </div>
      </Toolbar>

      {notePanel && activeNote && (
        <AnchoredPopover anchor={notePanel.anchor} onClose={() => setNotePanel(null)}
          label={t(notePanel.type === "links" ? "Enlazar nota" : "Historial de versiones")}>
          <h3 className="text-sm font-semibold">{t(notePanel.type === "links" ? "Enlazar nota" : "Historial de versiones")}</h3>
          <div className="max-h-64 space-y-1 overflow-y-auto text-xs">
            {notePanel.type === "links" ? links.map((item) => (
              <button key={`${item.nodeId}/${item.id}`} type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-[var(--tint-soft)] cursor-pointer"
                onClick={() => {
                  const label = item.title.replace(/[\[\]\r\n]/g, " ");
                  renderedNoteIdRef.current = "";
                  handleUpdateActiveNote({ content: `${activeNote.content.trimEnd()}\n\n[${label}](${noteLinkHref(item.nodeId, item.id)})`.trim() });
                  setNotePanel(null);
                }}><Link2 size={13} className="shrink-0" /><span className="truncate">{item.title}</span></button>
            )) : (activeNote.versions ?? []).map((version, index) => (
              <div className="space-y-1.5 rounded-md border border-[var(--border)] p-2" key={`${version.createdAt}-${index}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{version.title}</span>
                  <time className="shrink-0 text-[10px] text-[var(--muted-foreground)]">{new Date(version.createdAt).toLocaleString()}</time>
                </div>
                <p className="line-clamp-2 text-[var(--muted-foreground)]">{noteExcerpt(version.content) || t("Nota vacía")}</p>
                <button type="button" className="rounded px-1.5 py-1 text-[var(--tint)] hover:bg-[var(--tint-soft)] cursor-pointer"
                  onClick={() => {
                    renderedNoteIdRef.current = "";
                    handleUpdateActiveNote({ title: version.title, content: version.content, versions: noteVersions(activeNote, Date.now(), true) });
                    setNotePanel(null);
                  }}>{t("Restaurar versión")}</button>
              </div>
            ))}
            {notePanel.type === "history" && !activeNote.versions?.length && (
              <p className="text-[var(--muted-foreground)]">{t("Las versiones aparecerán al editar la nota.")}</p>
            )}
          </div>
        </AnchoredPopover>
      )}

      <NoteFileDialog
        open={Boolean(fileDialog)}
        mode={fileDialog?.mode ?? "open"}
        anchor={fileDialog?.anchor ?? null}
        ignoreEl={fileDialog?.mode === "open" ? openBtnRef.current : saveBtnRef.current}
        initialDir={dialogInitialDir}
        workspaceRoot={activeWorkspaceRoot}
        defaultFileName={
          activeNote?.filePath
            ? baseFileName(activeNote.filePath)
            : sanitizeNoteFilename(activeNote?.title || "nota")
        }
        onConfirm={fileDialog?.mode === "save" ? saveToPath : openFromPath}
        onClose={() => setFileDialog(null)}
      />

      {/* Templates Popover */}
      {templateAnchor && (
        <AnchoredPopover
          anchor={templateAnchor}
          ignoreEl={templateBtnRef.current}
          label="Plantillas de nota"
          onClose={() => setTemplateAnchor(null)}
          width={240}
        >
          <div className="space-y-1">
            <div className="px-2.5 pb-1 text-[11px] text-neutral-500">Plantillas</div>
            {(
              [
                { id: "blank", label: "En blanco", desc: "Una nota vacía" },
                { id: "checklist", label: "Checklist", desc: "Lista de tareas" },
                { id: "bug", label: "Bug o reunión", desc: "Síntoma, pasos y acciones" },
                { id: "architecture", label: "Decisión (ADR)", desc: "Contexto, propuesta y alternativas" },
              ] as const
            ).map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                onClick={() => handleCreateNote(tpl.id)}
                className="w-full flex flex-col items-start gap-0.5 px-2.5 py-1.5 rounded-md text-left hover:bg-neutral-900 cursor-pointer"
              >
                <span className="text-xs font-medium text-neutral-200">{tpl.label}</span>
                <span className="text-[10px] text-neutral-500">{tpl.desc}</span>
              </button>
            ))}
          </div>
        </AnchoredPopover>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Collapsible Left Sidebar */}
        {sidebarOpen && (
          <aside className="w-44 shrink-0 flex flex-col border-r border-neutral-800 bg-neutral-950 min-h-0">
            <div className="p-2 space-y-1.5 border-b border-neutral-800">
              <div className="relative flex items-center">
                <Search className="w-3 h-3 text-neutral-500 absolute left-2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Buscar"
                  aria-label="Buscar nota"
                  className="w-full h-7 pl-6 pr-6 rounded-md bg-black border border-neutral-800 text-[11px] text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-600"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    className="absolute right-1.5 text-neutral-500 hover:text-white cursor-pointer"
                    title="Limpiar búsqueda"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5">
                {[
                  { id: "all", label: "Todas" },
                  { id: "pinned", label: "Fijadas" },
                  ...folders.map((f) => ({ id: f, label: f })),
                ].map((pill) => {
                  const active = folderFilter === pill.id;
                  return (
                    <button
                      key={pill.id}
                      type="button"
                      onClick={() => setFolderFilter(pill.id)}
                      className={`px-1.5 h-5 rounded text-[10px] shrink-0 cursor-pointer ${
                        active ? "bg-neutral-800 text-white" : "text-neutral-500 hover:text-white"
                      }`}
                    >
                      {pill.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-1 space-y-px">
              {filteredNotes.length === 0 ? (
                <div className="py-8 px-3 text-center text-[11px] text-neutral-500">
                  Sin resultados
                </div>
              ) : (
                filteredNotes.map((item) => {
                  const isSelected = activeNote?.id === item.id;
                  return (
                    <div
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => handleSelectNote(item.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleSelectNote(item.id);
                        }
                      }}
                      className={`group relative flex flex-col gap-0.5 px-2 py-1.5 rounded-md text-left cursor-pointer outline-none focus-visible:bg-neutral-900 ${
                        isSelected ? "bg-neutral-900 text-white" : "text-neutral-300 hover:bg-neutral-900/60"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="text-[11px] font-medium truncate">{item.title || "Sin título"}</span>
                        {item.pinned && <Pin className="w-3 h-3 text-neutral-500 shrink-0 group-hover:opacity-0" />}
                      </div>

                      <div className="text-[10px] text-neutral-500 truncate">
                        {stripMarkdownPreview(item.content)}
                      </div>

                      <div className="flex items-center justify-between text-[10px] text-neutral-500">
                        <span className="truncate">{item.folder || "General"}</span>
                        <span>{formatRelativeDate(item.updatedAt || Date.now())}</span>
                      </div>

                      <div className="absolute top-1 right-1 hidden group-hover:flex items-center gap-0.5 rounded bg-neutral-900 p-0.5">
                        <button
                          type="button"
                          onClick={(e) => handleTogglePin(item.id, e)}
                          title={item.pinned ? "Desfijar nota" : "Fijar nota"}
                          className="p-0.5 text-neutral-400 hover:text-white cursor-pointer"
                        >
                          {item.pinned ? <PinOff className="w-3 h-3" /> : <Pin className="w-3 h-3" />}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => handleDuplicateNote(item.id, e)}
                          title="Duplicar nota"
                          className="p-0.5 text-neutral-400 hover:text-white cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => handleDeleteNote(item.id, e)}
                          title="Eliminar nota"
                          className="p-0.5 text-neutral-400 hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}

        {/* Active Rich User-Friendly Notepad Canvas ("Ver" visual style + live editing) */}
        {activeNote ? (
          <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-black">
            <div className="flex items-center justify-between gap-2 px-3.5 h-9 border-b border-neutral-900 shrink-0">
              <input
                type="text"
                value={activeNote.title}
                onChange={(e) => handleUpdateActiveNote({ title: e.target.value })}
                placeholder="Sin título"
                aria-label="Título de la nota"
                className="flex-1 min-w-0 bg-transparent text-[13px] font-medium text-white placeholder:text-neutral-500 focus:outline-none"
              />

              {activeNote.filePath && (
                <button
                  type="button"
                  onClick={(e) =>
                    setFileDialog({ mode: "save", anchor: e.currentTarget.getBoundingClientRect() })
                  }
                  title={`${activeNote.filePath} · Clic para guardar en otra carpeta`}
                  className="inline-flex items-center gap-1 h-6 max-w-[160px] px-1.5 rounded bg-neutral-950 border border-neutral-800 hover:border-neutral-700 text-[10.5px] font-mono text-neutral-400 hover:text-white cursor-pointer shrink-0"
                >
                  <FileText className="w-3 h-3 shrink-0" />
                  <span className="truncate">{baseFileName(activeNote.filePath)}</span>
                  {hasUnsavedFileChanges && (
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" title="Cambios sin guardar" />
                  )}
                </button>
              )}

              <div className="flex items-center gap-1 h-6 px-1.5 rounded text-[11px] text-neutral-500 shrink-0 hover:bg-neutral-950 focus-within:bg-neutral-900">
                <Folder className="w-3 h-3 shrink-0" />
                <input
                  type="text"
                  value={activeNote.folder || "General"}
                  onChange={(e) => handleUpdateActiveNote({ folder: e.target.value })}
                  placeholder="Carpeta"
                  aria-label="Carpeta de la nota"
                  className="w-20 bg-transparent text-[11px] text-neutral-400 focus:outline-none focus:text-white"
                />
              </div>
            </div>

            {fileError && (
              <div className="flex items-center justify-between gap-2 px-3.5 py-1.5 bg-red-500/10 border-b border-red-500/20 text-[11px] text-red-300 shrink-0">
                <span className="truncate">{fileError}</span>
                <button
                  type="button"
                  onClick={() => setFileError(null)}
                  className="text-red-300 hover:text-white cursor-pointer shrink-0"
                  aria-label="Cerrar error"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )}

            <div className="flex-1 min-h-0 overflow-y-auto bg-black">
              <div
                ref={surfaceRef}
                role="textbox"
                aria-multiline="true"
                aria-label="Contenido de la nota"
                data-note-editor="rich"
                data-placeholder="Empieza a escribir tu nota…"
                contentEditable
                suppressContentEditableWarning
                spellCheck
                onInput={handleEditorInput}
                onChange={handleEditorChange}
                onMouseDown={handleEditorMouseDown}
                onClick={handleEditorClick}
                onKeyDown={handleEditorKeyDown}
                onPaste={handleEditorPaste}
                className={`note-rich-editor px-5 py-4 select-text${editorIsEmpty ? " is-empty" : ""}`}
              />
            </div>
          </div>
        ) : (
          <EmptyHint icon={<FileText className="w-6 h-6" />} title="Sin nota activa">
            Crea una nueva nota desde la barra superior para empezar.
          </EmptyHint>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-2 pl-3.5 pr-1.5 h-7 border-t border-neutral-900 text-[11px] text-neutral-500 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0 truncate">
          <span>{`${stats.words} palabras`}</span>
          {stats.tasksTotal > 0 && <span>{`· ${stats.tasksDone}/${stats.tasksTotal} tareas`}</span>}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <ToolButton
            onClick={() => activeNote && handleCopyText(activeNote.content, "copy-md")}
            icon={
              copiedId === "copy-md" ? (
                <Check className="w-3 h-3" />
              ) : (
                <Copy className="w-3 h-3" />
              )
            }
            title="Copiar nota"
          >
            {copiedId === "copy-md" ? "Copiado" : "Copiar"}
          </ToolButton>

          <ToolButton
            onClick={handleSendToAi}
            icon={
              sentToAi ? <Check className="w-3 h-3" /> : <Bot className="w-3 h-3" />
            }
            title="Enviar esta nota al agente de IA como contexto"
          >
            {sentToAi ? "Enviada" : "Enviar a IA"}
          </ToolButton>
        </div>
      </div>
    </div>
  );
};
