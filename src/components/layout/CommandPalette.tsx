import { PACK } from "../widgets/pack/catalog";
import React, { useEffect, useRef, useState } from "react";
import {
  Search,
  SquareTerminal,
  FolderOpen,
  Globe,
  GitBranch,
  Bot,
  Workflow,
  NotebookPen,
  LayoutDashboard,
  Grid,
  Maximize,
  LayoutGrid,
  Settings,
  Palette,
  Save,
  Circle,
  Gauge,
  Puzzle,
  Smartphone,
  Sparkles,
  Video,
} from "lucide-react";
import { AndroidAppsIcon } from "../widgets/AndroidAppsIcon";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useActiveNodesApartFromPlaces } from "../../store/workspacePlaces";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useShortcutLabels } from "../../lib/useShortcutLabel";
import { LAYOUT_FILE, layoutToWorkspace, readLayoutFile, saveLayoutFile } from "../../lib/layoutFile";
import { toast } from "../../lib/toast";
import { openInExplorer, widgetCreateExample, widgetFolder, widgetList, type WidgetManifest } from "../../lib/tauriBridge";
import { useUiStore } from "../../store/useUiStore";
import { useStudioStore } from "../../store/useStudioStore";
import { useMascotStore } from "../../store/useMascotStore";
import type { ShortcutId } from "../../lib/shortcuts";
import { noteExcerpt } from "../../lib/noteMedia";
import { t } from "../../lib/i18n";

interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint: string;
  keywords?: string;
  shortcut?: string;
  icon: React.ElementType;
  run: () => void;
}

/** Case- and accent-insensitive so "terminal" finds "Terminál" and "configuracion" finds "configuración". */
const normalize = (text: string) =>
  text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export const CommandPalette: React.FC = () => {
  const open = useWorkspaceStore((s) => s.commandPaletteOpen);
  const setOpen = useWorkspaceStore((s) => s.setCommandPaletteOpen);
  const workspaceNodes = useActiveNodesApartFromPlaces();
  const addNode = useWorkspaceStore((s) => s.addNode);
  const setLayoutMode = useWorkspaceStore((s) => s.setLayoutMode);
  const fitViewportToNodes = useWorkspaceStore((s) => s.fitViewportToNodes);
  const autoArrangeCanvasNodes = useWorkspaceStore(
    (s) => s.autoArrangeCanvasNodes
  );
  const openSettings = useSettingsStore((s) => s.openSettings);

  const labels = useShortcutLabels();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const [widgets, setWidgets] = useState<WidgetManifest[]>([]);

  // start fresh every time the palette opens
  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      void widgetList().then(setWidgets).catch(() => setWidgets([]));
    }
  }, [open]);

  // keep the highlighted row in view while navigating with the keyboard
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, setOpen]);

  if (!open) return null;

  const createExampleWidget = async () => {
    try {
      const id = await widgetCreateExample();
      if (!id) {
        toast("Los widgets solo funcionan en la app de escritorio", "error");
        return;
      }
      addNode("plugin", { title: "Monitor de terminales", config: { pluginId: id } });
      toast("Widget de ejemplo creado en tu carpeta de widgets");
    } catch (e) {
      toast(`No se pudo crear el ejemplo: ${String(e)}`, "error", 6000);
    }
  };

  const openWidgetFolder = async () => {
    const dir = await widgetFolder();
    if (dir) await openInExplorer(dir);
  };

  const saveLayout = async () => {
    const ws = useWorkspaceStore.getState().getActiveWorkspace();
    try {
      const path = await saveLayoutFile(ws);
      toast(`Disposición guardada en ${path}`);
    } catch (e) {
      toast(`No se pudo guardar: ${String(e)}`, "error", 6000);
    }
  };

  const loadLayout = async () => {
    const store = useWorkspaceStore.getState();
    const root = store.getActiveWorkspace().rootPath;
    try {
      const text = await readLayoutFile(root);
      const ws = layoutToWorkspace(text, root, `ws-${Date.now().toString(36)}`);
      store.importWorkspace(ws);
      toast(`Abierto “${ws.name}” desde ${LAYOUT_FILE}`);
    } catch (e) {
      toast(`No se pudo abrir ${LAYOUT_FILE}: ${String(e).replace(/^Error:\s*/, "")}`, "error", 6000);
    }
  };

  const actions: PaletteAction[] = [
    { id: "new-term", group: "Añadir", label: "Terminal", hint: "PowerShell, WSL, Bash", keywords: "pty consola shell", shortcut: "Alt T", icon: SquareTerminal, run: () => addNode("terminal") },
    { id: "new-ai", group: "Añadir", label: "Agente IA", hint: "Claude Code, Gemini, Ollama", keywords: "chat llm asistente", shortcut: "Alt A", icon: Bot, run: () => addNode("ai-agent") },
    { id: "new-files", group: "Añadir", label: "Archivos", hint: "Explorador y editor", keywords: "carpetas editor", shortcut: "Alt E", icon: FolderOpen, run: () => addNode("files") },
    { id: "new-browser", group: "Añadir", label: "Navegador", hint: "Web y puertos locales", keywords: "localhost web", shortcut: "Alt B", icon: Globe, run: () => addNode("browser") },
    { id: "new-git", group: "Añadir", label: "Git", hint: "Cambios, commits y worktrees", keywords: "diff rama", shortcut: "Alt G", icon: GitBranch, run: () => addNode("git") },
    { id: "new-flow", group: "Añadir", label: "Diagrama", hint: "Flujos y Mermaid", keywords: "flowchart mermaid", shortcut: "Alt D", icon: Workflow, run: () => addNode("flowchart") },
    { id: "new-notes", group: "Añadir", label: "Notas", hint: "Snippets ejecutables y Markdown", keywords: "snippets markdown", shortcut: "Alt N", icon: NotebookPen, run: () => addNode("notes") },
    { id: "new-android", group: "Añadir", label: t("Android APK"), hint: t("Abre apps APK en Maquina"), keywords: "android apk apps emulador play store", icon: AndroidAppsIcon, run: () => addNode("android") },
    { id: "new-mirror", group: "Añadir", label: t("Duplicar pantalla"), hint: "iPhone, iPad y Android", keywords: "airplay android iphone usb scrcpy", icon: Smartphone, run: () => addNode("airplay") },
    { id: "mode-canvas", group: "Vista", label: "Pizarrón", hint: "Zoom y paneo libres", keywords: "canvas infinito", icon: LayoutDashboard, run: () => setLayoutMode("canvas") },
    { id: "mode-tiling", group: "Vista", label: "Mosaico", hint: "Reparte las ventanas en cuadrícula", keywords: "tiling grid", icon: Grid, run: () => setLayoutMode("tiling") },
    { id: "auto-arrange", group: "Vista", label: "Ordenar ventanas", hint: "Sin solapamientos", keywords: "auto arrange acomodar", icon: LayoutGrid, run: () => autoArrangeCanvasNodes() },
    { id: "fit-view", group: "Vista", label: "Encuadrar todo", hint: "Ajusta el zoom para verlo todo", keywords: "fit zoom", icon: Maximize, run: () => fitViewportToNodes() },
    { id: "layout-save", group: "Proyecto", label: `Guardar disposición en el repo (${LAYOUT_FILE})`, hint: "Para que tu equipo abra el mismo entorno", keywords: "layout compartir equipo exportar", icon: Save, run: () => void saveLayout() },
    { id: "layout-load", group: "Proyecto", label: `Abrir disposición del repo (${LAYOUT_FILE})`, hint: "Crea un espacio de trabajo desde el archivo", keywords: "layout importar equipo cargar", icon: FolderOpen, run: () => void loadLayout() },
    { id: "rec-open", group: "Proyecto", label: "Grabadora de sesión", hint: "Graba y repite lo que hicieron tus agentes, con instantáneas para deshacer", keywords: "grabar replay historial deshacer undo", icon: Circle, run: () => useUiStore.getState().setPanel("recorder", true) },
    { id: "usage-open", group: "Proyecto", label: "Consumo de tokens y coste", hint: "Claude Code, Codex y el chat IA, por día y modelo", keywords: "uso gasto precio dinero tokens", icon: Gauge, run: () => useUiStore.getState().setPanel("usage", true) },
    { id: "director-open", group: "Proyecto", label: "Director de agentes", hint: "Reparte un objetivo entre varios agentes, cada uno en su rama", keywords: "orquestar repartir tareas paralelo multiagente", icon: Workflow, run: () => useUiStore.getState().setPanel("director", true) },
    ...PACK.map<PaletteAction>((w) => ({
      id: `pack-${w.type}`,
      group: "Widgets",
      label: w.title,
      hint: w.description,
      keywords: `widget ${w.keywords}`,
      icon: w.icon,
      run: () => addNode(w.type),
    })),
    ...widgets.map<PaletteAction>((w) => ({
      id: `widget-${w.id}`,
      group: "Widgets",
      label: w.title,
      hint: w.description || "Widget de la comunidad",
      keywords: "widget plugin extension",
      icon: Puzzle,
      run: () => addNode("plugin", { title: w.title, config: { pluginId: w.id } }),
    })),
    { id: "widget-example", group: "Widgets", label: "Crear widget de ejemplo", hint: "Copia un widget funcional a tu carpeta de widgets para estudiarlo", keywords: "widget plugin api crear desarrollar", icon: Puzzle, run: () => void createExampleWidget() },
    { id: "widget-folder", group: "Widgets", label: "Abrir la carpeta de widgets", hint: "Aquí van los widgets de la comunidad (uno por carpeta)", keywords: "widget plugin api carpeta instalar", icon: FolderOpen, run: () => void openWidgetFolder() },
    { id: "record-screen", group: "Proyecto", label: "Grabar pantalla", hint: "Graba la pantalla o solo los widgets que elijas y edítala con zoom, cursor y fondos", keywords: "video grabar screen record captura pantalla gif demo tutorial screencast", icon: Video, run: () => useStudioStore.getState().setPopover(true) },
    { id: "mascot-edit", group: "Proyecto", label: "Bot: personalizar", hint: "Cambia el aspecto, los colores, los ojos y el carácter del bot del Director", keywords: "mascota bot avatar personaje director robot personalizar", icon: Bot, run: () => useMascotStore.getState().setStudio(true) },
    { id: "mascot-toggle", group: "Proyecto", label: "Bot: mostrar u ocultar", hint: "Quita o devuelve el bot del pizarrón", keywords: "mascota bot avatar ocultar mostrar director", icon: Bot, run: () => useMascotStore.getState().toggle() },
    { id: "mascot-speak", group: "Proyecto", label: "Bot: cuéntame algo", hint: "Un chiste, un dato curioso, algo de tu proyecto o un consejo", keywords: "bot mascota chiste dato curioso consejo compañero hablar contar", icon: Bot, run: () => useMascotStore.getState().speakNow() },
    { id: "mascot-home", group: "Proyecto", label: "Bot: traerlo aquí", hint: "El bot viene a donde estás mirando en el pizarrón", keywords: "bot mascota traer aquí mover perdida director", icon: Bot, run: () => useMascotStore.getState().callHome() },
    { id: "remote-open", group: "Proyecto", label: "Lienzo compartido y control desde el móvil", hint: "Enlace y código QR para ver tus terminales y aprobar a tus agentes desde el teléfono", keywords: "compartir movil celular qr remoto aprobar colaborar", icon: Smartphone, run: () => openSettings("connections") },
    { id: "open-themes", group: "Ajustes", label: "Tema y fondo", hint: "Paletas, wallpaper y transparencia", keywords: "colores apariencia", icon: Palette, run: () => openSettings("themes") },
    { id: "open-terminal-ai", group: "Ajustes", label: "Terminal: AI Doctor", hint: "Detección, diagnóstico asistido y modelo de IA", keywords: "terminal ai doctor errores fallos arreglar ia diagnostico remediacion claude codex", icon: Sparkles, run: () => openSettings("terminalAi") },
    { id: "open-settings", group: "Ajustes", label: "Ajustes", hint: "Terminal, IA, editor y atajos", keywords: "configuración preferencias", shortcut: "Ctrl ,", icon: Settings, run: () => openSettings() },
  ];

  const SHORTCUT_OF: Record<string, ShortcutId> = {
    "new-term": "newTerminal",
    "new-ai": "newAi",
    "new-files": "newFiles",
    "new-browser": "newBrowser",
    "new-git": "newGit",
    "new-flow": "newFlowchart",
    "new-notes": "newNotes",
    "new-mirror": "newAirplay",
    "new-android": "newAndroid",
    "open-settings": "openSettings",
    "record-screen": "recordScreen",
  };
  actions.forEach((a) => {
    const id = SHORTCUT_OF[a.id];
    a.shortcut = id ? labels.byId(id) || undefined : undefined;
  });

  const q = normalize(query.trim());
  const noteResults: PaletteAction[] = q ? (workspaceNodes ?? []).flatMap((node) => {
    if (node.type !== "notes") return [];
    return (node.config.notesList ?? []).flatMap((note) => {
      const body = noteExcerpt(note.content);
      if (!normalize(`${note.title} ${note.folder ?? ""} ${note.tags?.join(" ") ?? ""} ${body}`).includes(q)) return [];
      return [{
        id: `${node.id}/${note.id}`, group: t("Notas del espacio"), label: note.title,
        hint: body.slice(0, 120), icon: NotebookPen,
        run: () => { useWorkspaceStore.getState().openWorkspaceNote(node.id, note.id); },
      }];
    });
  }).slice(0, 30) : [];
  const filtered = q
    ? [...actions.filter((a) => normalize(`${a.label} ${a.hint} ${a.keywords ?? ""} ${a.group}`).includes(q)), ...noteResults]
    : actions;
  const current = Math.min(active, Math.max(0, filtered.length - 1));

  const runAction = (a: PaletteAction) => {
    setOpen(false);
    a.run();
  };

  const onInputKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (filtered.length ? (i + 1) % filtered.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
    } else if (e.key === "Enter" && filtered[current]) {
      e.preventDefault();
      runAction(filtered[current]);
    }
  };

  return (
    <div
      onMouseDown={() => setOpen(false)}
      className="scrim-enter app-scrim fixed inset-0 z-[1150] flex items-start justify-center pt-[14vh] p-4"
    >
      <div
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Buscar acciones"
        className="sheet-enter menu-glass w-full max-w-xl rounded-2xl border border-neutral-800 shadow-2xl overflow-hidden"
      >
        <div className="flex items-center gap-3 px-4 h-14 border-b border-neutral-800">
          <Search className="w-[18px] h-[18px] text-neutral-500 shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onInputKeyDown}
            placeholder="Buscar una acción o herramienta"
            className="flex-1 bg-transparent text-[16px] text-white focus:outline-none placeholder:text-neutral-500"
            autoFocus
            spellCheck={false}
          />
          <span className="kbd">Esc</span>
        </div>

        <div ref={listRef} className="max-h-[380px] overflow-y-auto p-2">
          {filtered.length === 0 && (
            <div className="px-3 py-8 text-center text-xs text-neutral-500">{`Nada coincide con “${query}”`}</div>
          )}
          {filtered.map((item, index) => {
            const Icon = item.icon;
            const showGroup = index === 0 || filtered[index - 1].group !== item.group;
            const isActive = index === current;
            return (
              <React.Fragment key={item.id}>
                {showGroup && (
                  <div className="px-2.5 pt-2 pb-1 text-[11px] text-neutral-500">{item.group}</div>
                )}
                <button
                  data-active={isActive}
                  onMouseMove={() => active !== index && setActive(index)}
                  onClick={() => runAction(item)}
                  className={`w-full flex items-center gap-3 h-10 px-3 rounded-xl text-left cursor-pointer ${
                    isActive ? "menu-row-active" : "text-neutral-300"
                  }`}
                >
                  <Icon className={`w-4 h-4 shrink-0 ${isActive ? "" : "text-neutral-500"}`} />
                  <span className="text-[13px] font-medium">{item.label}</span>
                  <span className={`text-xs truncate flex-1 ${isActive ? "opacity-80" : "text-neutral-500"}`}>{item.hint}</span>
                  {item.shortcut && <span className="kbd shrink-0">{item.shortcut}</span>}
                </button>
              </React.Fragment>
            );
          })}
        </div>

        <div className="flex items-center gap-4 px-3.5 h-9 border-t border-neutral-800 text-[11px] text-neutral-500">
          <span className="flex items-center gap-1.5">
            <span className="kbd">↑</span>
            <span className="kbd">↓</span>
            navegar
          </span>
          <span className="flex items-center gap-1.5">
            <span className="kbd">↵</span>
            ejecutar
          </span>
        </div>
      </div>
    </div>
  );
};
