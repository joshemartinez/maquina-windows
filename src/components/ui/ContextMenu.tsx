import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookPlus,
  Bot,
  ClipboardPaste,
  Copy,
  Eraser,
  FolderOpen,
  Focus,
  GitBranch,
  Globe,
  Keyboard,
  LayoutDashboard,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Minus,
  NotebookPen,
  Pin,
  PinOff,
  Scissors,
  Search,
  Settings,
  Smartphone,
  Smile,
  SpellCheck,
  SquareTerminal,
  TextSelect,
  UserPlus,
  Workflow,
  X,
} from "lucide-react";
import { AndroidAppsIcon } from "../widgets/AndroidAppsIcon";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useViewStore } from "../../store/useViewStore";
import { useMascotStore } from "../../store/useMascotStore";
import { useTeamStore } from "../../store/useTeamStore";
import { addableAgents, addBotToBoard } from "../../lib/mascot/boardBots";
import { BotAvatar } from "../mascot/BotAvatar";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useShortcutLabels } from "../../lib/useShortcutLabel";
import {
  addWordToDictionary,
  checkWordSpelling,
  collectSpellcheckLanguages,
  extractWordAtContextClick,
  findEditableRoot,
  refreshElementSpellcheck,
  replaceWordTarget,
  setNativeInputValue,
  type SpellcheckResult,
  type WordTarget,
} from "../../lib/spellcheck";
import type { WidgetType, WorkspaceNode } from "../../types/workspace";

interface SpellcheckMenuState {
  target: WordTarget;
  languages: string[];
  result: SpellcheckResult | null;
}

interface MenuTarget {
  kind: "text" | "window" | "canvas";
  node?: WorkspaceNode;
  editableEl?: HTMLInputElement | HTMLTextAreaElement | HTMLElement;
  savedRange?: Range;
  selectedText?: string;
  spellcheck?: SpellcheckMenuState;
}

const ICON = "w-3.5 h-3.5 shrink-0 text-neutral-500";

const NEW_WIDGETS: { type: WidgetType; label: string; icon: React.ReactNode }[] = [
  { type: "terminal", label: "Terminal", icon: <SquareTerminal className={ICON} /> },
  { type: "ai-agent", label: "Agente IA", icon: <Bot className={ICON} /> },
  { type: "browser", label: "Navegador", icon: <Globe className={ICON} /> },
  { type: "files", label: "Archivos", icon: <FolderOpen className={ICON} /> },
  { type: "git", label: "Git", icon: <GitBranch className={ICON} /> },
  { type: "notes", label: "Notas", icon: <NotebookPen className={ICON} /> },
  { type: "flowchart", label: "Diagrama", icon: <Workflow className={ICON} /> },
  { type: "macropad", label: "Macro Pad", icon: <Keyboard className={ICON} /> },
  { type: "airplay", label: "Duplicar pantalla", icon: <Smartphone className={ICON} /> },
  { type: "android", label: "Android APK", icon: <AndroidAppsIcon className={ICON} /> },
];

const Item: React.FC<{
  icon: React.ReactNode;
  label: string;
  hint?: string;
  danger?: boolean;
  strong?: boolean;
  noTranslate?: boolean;
  onClick: () => void;
}> = ({ icon, label, hint, danger, strong, noTranslate, onClick }) => (
  <button
    type="button"
    role="menuitem"
    onClick={onClick}
    data-danger={danger || undefined}
    className={`w-full flex items-center gap-2 h-7 px-2 rounded-lg text-left cursor-pointer ${
      danger ? "text-red-400" : strong ? "text-white font-medium" : "text-neutral-200"
    }`}
  >
    {icon}
    <span className="flex-1 truncate" data-no-i18n={noTranslate ? "" : undefined}>
      {label}
    </span>
    {hint && <span className="text-[10px] text-neutral-500 shrink-0">{hint}</span>}
  </button>
);

const Separator = () => <div className="my-1 h-px bg-neutral-800" />;

/** App-wide right-click menu; terminals keep their own copy/paste behaviour. */
export const GlobalContextMenu: React.FC = () => {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [target, setTarget] = useState<MenuTarget | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const activeWs = useWorkspaceStore((s) => s.getActiveWorkspace());
  const addNode = useWorkspaceStore((s) => s.addNode);
  const removeNode = useWorkspaceStore((s) => s.removeNode);
  const updateNode = useWorkspaceStore((s) => s.updateNode);
  const fitViewportToNodes = useWorkspaceStore((s) => s.fitViewportToNodes);
  const autoArrangeCanvasNodes = useWorkspaceStore((s) => s.autoArrangeCanvasNodes);
  const setLayoutMode = useWorkspaceStore((s) => s.setLayoutMode);
  const focusAndFrameNode = useWorkspaceStore((s) => s.focusAndFrameNode);
  const setCommandPaletteOpen = useWorkspaceStore((s) => s.setCommandPaletteOpen);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const shortcuts = useShortcutLabels();
  const mascotOn = useMascotStore((s) => s.enabled);
  const toggleMascot = useMascotStore((s) => s.toggle);
  const agents = useTeamStore((s) => s.agents);
  // "Agregar otro bot" opens the list of your bots inside this same menu
  const [pickingBot, setPickingBot] = useState(false);
  const reqIdRef = useRef(0);

  const close = useCallback(() => {
    reqIdRef.current += 1;
    setPos(null);
    setTarget(null);
    setPickingBot(false);
  }, []);

  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      // terminals handle right click themselves (quick copy/paste)
      if (el?.closest("[data-terminal-node-id] .xterm")) return;
      // a component already showed its own menu (bot, dock, tabs…): needs the bubble phase to see it
      if (e.defaultPrevented) return;
      e.preventDefault();

      const editableRoot = findEditableRoot(el);
      const isTextControl = editableRoot instanceof HTMLInputElement || editableRoot instanceof HTMLTextAreaElement;
      const selection = isTextControl
        ? editableRoot.value.slice(editableRoot.selectionStart ?? 0, editableRoot.selectionEnd ?? 0)
        : window.getSelection()?.toString() || "";

      let savedRange: Range | undefined;
      if (editableRoot && !isTextControl) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const r = sel.getRangeAt(0);
          if (editableRoot.contains(r.startContainer)) savedRange = r.cloneRange();
        }
      }

      // canvas and window actions belong to Espacios only; other views keep just the text menu
      if (!editableRoot && !selection && useViewStore.getState().view !== "workspace") return;

      const reqId = ++reqIdRef.current;
      const clickPos = { x: e.clientX, y: e.clientY };

      let next: MenuTarget = { kind: "canvas" };
      if (editableRoot || selection.length > 0) {
        const wordTarget = editableRoot ? extractWordAtContextClick(el, e.clientX, e.clientY) : null;
        next = {
          kind: "text",
          editableEl: editableRoot ?? undefined,
          savedRange,
          selectedText: selection,
        };

        if (wordTarget) {
          const languages = collectSpellcheckLanguages(el);
          const pending = checkWordSpelling(wordTarget.word, languages);
          const quickTimeout = new Promise<"timeout">((resolve) => window.setTimeout(() => resolve("timeout"), 120));

          void Promise.race([pending, quickTimeout]).then((outcome) => {
            if (reqId !== reqIdRef.current) return;
            if (outcome !== "timeout") {
              setTarget({
                ...next,
                spellcheck: outcome?.misspelled ? { target: wordTarget, languages, result: outcome } : undefined,
              });
              setPos(clickPos);
              return;
            }
            // Cold first-time OS spellchecker init took > 120ms: open immediately and update once ready
            setTarget(next);
            setPos(clickPos);
            void pending.then((result) => {
              if (reqId !== reqIdRef.current || !result?.misspelled) return;
              setTarget((prev) =>
                prev && prev.kind === "text"
                  ? { ...prev, spellcheck: { target: wordTarget, languages, result } }
                  : prev
              );
            });
          });
          return;
        }
      } else {
        const winEl = el?.closest("[data-tiling-node-id]") || el?.closest("[data-widget-glass]");
        const nodeId =
          winEl?.getAttribute("data-tiling-node-id") ||
          winEl?.getAttribute("data-node-id") ||
          el?.closest("[data-node-id]")?.getAttribute("data-node-id");
        const found = nodeId ? activeWs.nodes.find((n) => n.id === nodeId) : undefined;
        if (found) next = { kind: "window", node: found };
      }
      setTarget(next);
      setPos(clickPos);
    };
    const onDown = (e: MouseEvent) => {
      if (menuRef.current) {
        if (!menuRef.current.contains(e.target as Node)) close();
      } else if (e.button === 0) {
        reqIdRef.current += 1;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };

    window.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [activeWs.nodes, close]);

  // keep the menu inside the window once its real size is known
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el || !pos) return;
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(pos.x, window.innerWidth - r.width - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(pos.y, window.innerHeight - r.height - 8))}px`;
  }, [pos, target, pickingBot]);

  if (!pos || !target) return null;

  const act = (fn: () => void) => () => {
    close();
    fn();
  };

  const applyCorrection = (suggestion: string) => {
    const spellTarget = target.spellcheck?.target;
    close();
    if (spellTarget) replaceWordTarget(spellTarget, suggestion);
  };

  const addCurrentWordToDictionary = () => {
    const sc = target.spellcheck;
    close();
    if (!sc) return;
    void addWordToDictionary(sc.target.word, sc.result?.language ?? null, sc.languages).then((added) => {
      if (added) refreshElementSpellcheck(sc.target.editableRoot);
    });
  };

  const textAction = async (action: "cut" | "copy" | "paste" | "select-all" | "clear") => {
    const el = target.editableEl;
    const savedRange = target.savedRange;
    const initialSelection = target.selectedText || "";
    close();

    const isTextControl = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;

    if (action === "copy") {
      const text =
        initialSelection ||
        (isTextControl ? el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0) : window.getSelection()?.toString() || "");
      if (text) await navigator.clipboard.writeText(text).catch(() => {});
      return;
    }
    if (!el || !el.isConnected) return;

    if (isTextControl) {
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (action === "cut") {
        const selected = el.value.slice(start, end);
        if (!selected) return;
        await navigator.clipboard.writeText(selected).catch(() => {});
        el.focus({ preventScroll: true });
        el.setSelectionRange(start, end);
        if (!document.execCommand("delete")) {
          setNativeInputValue(el, el.value.slice(0, start) + el.value.slice(end), start);
        }
      } else if (action === "paste") {
        try {
          const text = await navigator.clipboard.readText();
          el.focus({ preventScroll: true });
          el.setSelectionRange(start, end);
          if (!document.execCommand("insertText", false, text)) {
            setNativeInputValue(el, el.value.slice(0, start) + text + el.value.slice(end), start + text.length);
          }
        } catch {
          // clipboard access denied
        }
      } else if (action === "select-all") {
        el.focus({ preventScroll: true });
        el.select();
      } else if (action === "clear") {
        el.focus({ preventScroll: true });
        el.select();
        if (!document.execCommand("delete")) {
          setNativeInputValue(el, "", 0);
        }
      }
      return;
    }

    // contentEditable elements (e.g. rich Notes editor)
    const restoreSelection = () => {
      el.focus({ preventScroll: true });
      const sel = window.getSelection();
      if (!sel) return null;
      if (savedRange && savedRange.startContainer.isConnected && el.contains(savedRange.startContainer)) {
        sel.removeAllRanges();
        sel.addRange(savedRange);
      }
      return sel;
    };

    if (action === "cut") {
      const sel = restoreSelection();
      const selected = sel?.toString() || initialSelection;
      if (!selected) return;
      await navigator.clipboard.writeText(selected).catch(() => {});
      if (!document.execCommand("delete") && sel && sel.rangeCount > 0) {
        sel.getRangeAt(0).deleteContents();
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } else if (action === "paste") {
      try {
        const text = await navigator.clipboard.readText();
        const sel = restoreSelection();
        if (!document.execCommand("insertText", false, text) && sel && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const textNode = document.createTextNode(text);
          range.insertNode(textNode);
          const after = document.createRange();
          after.setStartAfter(textNode);
          after.collapse(true);
          sel.removeAllRanges();
          sel.addRange(after);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } catch {
        // clipboard access denied
      }
    } else if (action === "select-all") {
      el.focus({ preventScroll: true });
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else if (action === "clear") {
      el.focus({ preventScroll: true });
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (!document.execCommand("delete")) {
        el.textContent = "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
  };

  const node = target.node;
  const addable = pickingBot ? addableAgents(agents) : [];
  const spellcheck = target.spellcheck?.result?.misspelled ? target.spellcheck : null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{ left: pos.x, top: pos.y }}
      className="surface-enter menu-glass fixed z-[9999] w-56 rounded-xl border border-neutral-800 p-1.5 shadow-2xl text-xs select-none"
      onMouseDown={(e) => e.preventDefault()}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
    >
      {target.kind === "text" && (
        <>
          {spellcheck && (
            <>
              {spellcheck.result && spellcheck.result.suggestions.length > 0 ? (
                spellcheck.result.suggestions.map((suggestion, index) => (
                  <Item
                    key={suggestion}
                    icon={
                      index === 0 ? (
                        <SpellCheck className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
                      ) : (
                        <span className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      )
                    }
                    label={suggestion}
                    strong
                    noTranslate
                    onClick={() => applyCorrection(suggestion)}
                  />
                ))
              ) : (
                <div className="px-2 py-1 text-[11px] italic text-neutral-500">Sin sugerencias</div>
              )}
              <Item
                icon={<BookPlus className={ICON} />}
                label="Agregar al diccionario"
                onClick={addCurrentWordToDictionary}
              />
              <Separator />
            </>
          )}
          {target.editableEl && <Item icon={<Scissors className={ICON} />} label="Cortar" hint="Ctrl X" onClick={() => textAction("cut")} />}
          <Item icon={<Copy className={ICON} />} label="Copiar" hint="Ctrl C" onClick={() => textAction("copy")} />
          {target.editableEl && (
            <>
              <Item icon={<ClipboardPaste className={ICON} />} label="Pegar" hint="Ctrl V" onClick={() => textAction("paste")} />
              <Separator />
              <Item icon={<TextSelect className={ICON} />} label="Seleccionar todo" hint="Ctrl A" onClick={() => textAction("select-all")} />
              <Item icon={<Eraser className={ICON} />} label="Borrar texto" onClick={() => textAction("clear")} />
            </>
          )}
        </>
      )}

      {target.kind === "window" && node && (
        <>
          <div className="px-2 pt-1 pb-1.5 text-[11px] text-neutral-500 truncate">{node.title || "Ventana"}</div>
          {activeWs.layoutMode === "canvas" && (
            <Item icon={<Focus className={ICON} />} label="Encuadrar" onClick={act(() => focusAndFrameNode(node.id))} />
          )}
          <Item
            icon={node.maximized ? <Minimize2 className={ICON} /> : <Maximize2 className={ICON} />}
            label={node.maximized ? "Restaurar" : "Maximizar"}
            onClick={act(() => updateNode(node.id, { maximized: !node.maximized }))}
          />
          <Item
            icon={node.pinned ? <PinOff className={ICON} /> : <Pin className={ICON} />}
            label={node.pinned ? "Desfijar" : "Fijar"}
            onClick={act(() => updateNode(node.id, { pinned: !node.pinned }))}
          />
          <Item icon={<Minus className={ICON} />} label="Minimizar" onClick={act(() => updateNode(node.id, { minimized: true }))} />
          <Item
            icon={<Copy className={ICON} />}
            label="Duplicar"
            onClick={act(() =>
              addNode(node.type, {
                title: node.title,
                config: structuredClone(node.config),
                x: node.x + 30,
                y: node.y + 30,
              })
            )}
          />
          <Separator />
          <Item icon={<X className="w-3.5 h-3.5 shrink-0" />} label="Cerrar" danger onClick={act(() => removeNode(node.id))} />
        </>
      )}

      {target.kind === "canvas" && (
        <>
          <div className="px-2 pt-1 pb-1.5 text-[11px] text-neutral-500">Nueva ventana</div>
          {NEW_WIDGETS.map((w) => (
            <Item key={w.type} icon={w.icon} label={w.label} hint={shortcuts.byWidget(w.type)} onClick={act(() => addNode(w.type))} />
          ))}
          <Separator />
          {activeWs.layoutMode === "canvas" && (
            <>
              <Item icon={<Focus className={ICON} />} label="Ver todo" onClick={act(() => fitViewportToNodes())} />
              <Item icon={<LayoutGrid className={ICON} />} label="Ordenar ventanas" onClick={act(() => autoArrangeCanvasNodes())} />
            </>
          )}
          <Item
            icon={<LayoutDashboard className={ICON} />}
            label={activeWs.layoutMode === "canvas" ? "Pasar a mosaico" : "Pasar a pizarrón"}
            onClick={act(() => setLayoutMode(activeWs.layoutMode === "canvas" ? "tiling" : "canvas"))}
          />
          <Separator />
          <Item icon={<Smile className={ICON} />} label={mascotOn ? "Ocultar bot" : "Activar bot"} hint={shortcuts.byId("toggleMascot")} onClick={act(() => toggleMascot())} />
          {activeWs.layoutMode === "canvas" &&
            (pickingBot ? (
              <>
                <div className="px-2 pt-1 pb-1 text-[11px] text-neutral-500">Agregar otro bot</div>
                {addable.length === 0 ? (
                  <div className="px-2 pb-1.5 text-[11px] leading-snug text-neutral-500">{agents.length === 0 ? "Crea bots en la pestaña «Bots» para traerlos aquí." : "Todos tus bots ya están en este pizarrón."}</div>
                ) : (
                  <div className="max-h-56 overflow-y-auto">
                    {addable.map((agent) => (
                      <Item key={agent.id} icon={<BotAvatar source={agent.avatar} size={16} label={agent.name} still />} label={agent.name} onClick={act(() => addBotToBoard(agent, { sx: pos.x, sy: pos.y }))} />
                    ))}
                  </div>
                )}
              </>
            ) : (
              <Item icon={<UserPlus className={ICON} />} label="Agregar otro bot" onClick={() => setPickingBot(true)} />
            ))}
          <Separator />
          <Item icon={<Search className={ICON} />} label="Paleta de acciones" hint={shortcuts.byId("commandPalette")} onClick={act(() => setCommandPaletteOpen(true))} />
          <Item icon={<Settings className={ICON} />} label="Ajustes" hint={shortcuts.byId("openSettings")} onClick={act(() => openSettings())} />
        </>
      )}
    </div>,
    document.body
  );
};
