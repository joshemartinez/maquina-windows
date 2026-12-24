import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ProviderIcon } from "../ui/ProviderIcon";
import { ModelSelect } from "../ui/ModelSelect";
import {
  Wrench,
  Gem,
  Sunset,
  History,
  Sparkles,
  Terminal,
  Cpu,
  FolderCode,
  Keyboard,
  Sun,
  Moon,
  Monitor,
  Upload,
  Download,
  Film,
  Volume2,
  VolumeX,
  RotateCcw,
  Trash2,
  X,
  CheckCircle2,
  XCircle,
  Plus,
  Pencil,
  Check,
  Puzzle,
  Mic,
  Search,
  SlidersHorizontal,
  Smartphone,
  Info,
  Copy,
  MoreHorizontal,
  Maximize2,
  Minimize2,
  ChevronUp,
  ChevronDown,
  GripHorizontal,
} from "lucide-react";
import { useResizeHold } from "../../lib/resizeHold";
import {
  clampSettingsBounds,
  defaultSettingsBounds,
  loadSettingsWindowState,
  maximizedSettingsBounds,
  resizeSettingsBounds,
  restoreFromMaximizedDrag,
  saveSettingsWindowState,
  SETTINGS_COLLAPSED_HEIGHT,
  SETTINGS_COMPACT_WIDTH,
  type ResizeDirection,
  type SettingsWindowBounds,
  type SettingsWindowState,
} from "../../lib/settingsWindow";
import {
  SettingsTabId,
  TerminalCursorStyle,
  TerminalFontWeight,
  UiStyle,
  WallpaperFitMode,
  useSettingsStore,
} from "../../store/useSettingsStore";
import { ShortcutsEditor, ShortcutRow } from "./ShortcutsEditor";
import { DesktopOverlaysSection } from "./DesktopOverlaysSection";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useTerminalViewStore } from "../../store/useTerminalViewStore";
import { SHORTCUT_DEFS } from "../../lib/shortcuts";
import { PerformanceCard } from "./PerformanceCard";
import { AiIntegrationsSection } from "./AiIntegrationsSection";
import { TerminalAiSection } from "./TerminalAiSection";
import { MemoryCleanerSection } from "./MemoryCleanerSection";
import { TerminalFontVariantsPanel } from "./TerminalFontVariantsPanel";
import { resolveEffectiveTerminalFont } from "../../lib/terminalFontFaceSync";
import { TERMINAL_FONT_VARIANT_SPECS } from "../../lib/terminalFontVariants";
import { BUILTIN_PROVIDERS } from "../../lib/providerCatalog";
import { CLI_CATALOG } from "../../lib/cliTools";
import { Block, Choice, Group, Row, Slider, Toggle, inputClass, inputStyle, settingId, smallButtonClass } from "./settingsUi";
import {
  mcpInfo,
  remoteInfo,
  remoteRegenerateTokens,
  ptyBackgroundStatus,
  ptySetPersistent,
  ptyShutdownBackground,
  type BackgroundStatus,
  type McpInfo,
  type RemoteInfo,
} from "../../lib/tauriBridge";
import QRCode from "qrcode";
import { MobileConnectionSection } from "./MobileConnectionSection";
import { VoiceSettingsPanel } from "../voice/VoiceSettingsModal";
import { resolveThemeAppearance } from "../../themes/applyTheme";
import { Theme, ThemePref } from "../../themes/types";
import { Select } from "../ui/kit";
import { useAgentPilotStore } from "../../store/useAgentPilotStore";
import { BUTTON_SOUNDS, BUTTON_SOUND_GROUPS, SOUND_EFFECTS, SYNTH_SOUND } from "../../lib/buttonSounds";
import { previewCompletion, previewSound } from "../../lib/appSounds";
import { OS_NOTIFY_LABEL, type OsNotifyMode } from "../../lib/agentPilot/osNotify";
import { ThemeEditor } from "./ThemeEditor";
import { LANGUAGES, t, useLanguage } from "../../lib/i18n";
import {
  BrowserExtensionInfo,
  CliAgentInfo,
  detectInstalledCliAgents,
  installBrowserExtension,
  listBrowserExtensions,
  removeBrowserExtension,
  toggleBrowserExtension,
} from "../../lib/tauriBridge";
import { scrollBehavior } from "../../lib/instantMotion";

type MaquinaStudioSection =
  | "desktop"
  | "general"
  | "visual"
  | "terminal"
  | "ai"
  | "browser"
  | "voice"
  | "workspace"
  | "shortcuts"
  | "connections"
  | "system";

function mapTabToSection(tab: SettingsTabId): MaquinaStudioSection {
  switch (tab) {
    case "desktop": return "desktop";
    case "general":
      return "general";
    case "themes":
    case "wallpaper":
      return "visual";
    case "terminal":
    case "terminalAi":
    case "terminalMemory":
      return "terminal";
    case "models":
    case "agents":
      return "ai";
    case "voice":
      return "voice";
    case "browser":
      return "browser";
    case "editor":
      return "workspace";
    case "shortcuts":
      return "shortcuts";
    case "connections":
      return "connections";
    case "about":
    case "system":
      return "system";
    default:
      return "general";
  }
}

/** Settings tab remembered in the store for each section, so reopening lands where the user left off. */
const SECTION_TAB: Record<MaquinaStudioSection, SettingsTabId> = {
  desktop: "desktop",
  general: "general",
  visual: "themes",
  terminal: "terminal",
  ai: "agents",
  browser: "browser",
  voice: "voice",
  workspace: "editor",
  shortcuts: "shortcuts",
  connections: "connections",
  system: "system",
};

const SECTIONS: {
  id: MaquinaStudioSection;
  title: string;
  subtitle: string;
  icon: React.FC<{ className?: string }>;
}[] = [
  { id: "general", title: "General", subtitle: "Idioma, modo y tamaño", icon: SlidersHorizontal },
  { id: "desktop", title: "Escritorio", subtitle: "Dock de bots", icon: Monitor },
  { id: "visual", title: "Apariencia", subtitle: "Paleta, fondo y transparencia", icon: Sparkles },
  { id: "terminal", title: "Terminal", subtitle: "Shell, texto, sesiones y AI Doctor", icon: Terminal },
  { id: "ai", title: "IA", subtitle: "Agentes, modelos locales y claves", icon: Cpu },
  { id: "browser", title: "Navegador", subtitle: "Extensiones y bloqueo de anuncios", icon: Puzzle },
  { id: "voice", title: "Voz", subtitle: "Dictado y conversación por voz", icon: Mic },
  { id: "workspace", title: "Archivos", subtitle: "Explorador y editor", icon: FolderCode },
  { id: "shortcuts", title: "Atajos", subtitle: "Teclado", icon: Keyboard },
  { id: "connections", title: "Conexiones", subtitle: "Móvil y agentes externos", icon: Smartphone },
  { id: "system", title: "Sistema", subtitle: "Rendimiento y versión", icon: Info },
];

/** Every setting row by its label, so the search box can jump to it. */
const SEARCH_INDEX: { label: string; section: MaquinaStudioSection; keywords?: string }[] = [
  { label: "Paneles de escritorio", section: "desktop", keywords: "dock flotante sidebar barra lateral arriba bots pantalla monitor" },
  { label: "Dock flotante de bots", section: "desktop", keywords: "sidebar tamaño borde izquierda derecha ocultar" },
  { label: "Bots y canales del dock", section: "desktop", keywords: "orden añadir seleccionar" },
  { label: "Idioma", section: "general", keywords: "language english chino" },
  { label: "Modo", section: "general", keywords: "oscuro claro sistema dark light tema" },
  { label: "Estilo de la interfaz", section: "general", keywords: "taller moderna vidrio optimizada tui terminal aspecto tema" },
  { label: "Escala de la interfaz", section: "general", keywords: "zoom tamaño" },
  { label: "Barra de acceso rápido a bots", section: "general", keywords: "bots acceso rapido barra avatares terminal espacios" },
  { label: "Opacidad del modo Terminal", section: "terminal", keywords: "fondo wallpaper transparencia opacidad explorador" },
  { label: "Sonido al escribir en chats", section: "general", keywords: "sonidos teclado bots audio" },
  { label: "Sonidos de acciones", section: "general", keywords: "sonidos enviar mensajes botones menus audio" },
  { label: "Sonido al terminar una tarea", section: "general", keywords: "sonidos bots tareas notificaciones audio" },
  { label: "Paleta", section: "visual", keywords: "tema colores theme importar exportar crear" },
  { label: "Imagen de fondo", section: "visual", keywords: "wallpaper fondo video gif" },
  { label: "Opacidad de las ventanas", section: "visual", keywords: "transparencia cristal" },
  { label: "Cuadrícula del pizarrón", section: "visual", keywords: "grid puntos" },
  { label: "Shell predeterminado", section: "terminal", keywords: "powershell wsl bash cmd" },
  { label: "Historial de líneas", section: "terminal", keywords: "scrollback" },
  { label: "Confirmar al cerrar una terminal en uso", section: "terminal" },
  { label: "Avisar con una notificación de Windows", section: "terminal", keywords: "notificaciones" },
  { label: "Mantener las terminales al cerrar la app", section: "terminal", keywords: "persistentes segundo plano" },
  { label: "Fuente", section: "terminal", keywords: "font tipografía openmono nerd kinky obel" },
  { label: "Variantes de caracteres", section: "terminal", keywords: "openmono obel mono cv01 ss01 ss02 ligaduras cero letras estilo" },
  { label: "Tamaño y grosor", section: "terminal", keywords: "font size bold" },
  { label: "Espaciado de letras", section: "terminal" },
  { label: "Cursor", section: "terminal", keywords: "parpadeo blink" },
  { label: "Renderizado", section: "terminal", keywords: "gpu webgl dom" },
  { label: "Detección y botones en la terminal", section: "terminal", keywords: "ai doctor por que fallo arreglar explicar comando error ia diagnostico remediacion" },
  { label: "Modo de respuesta", section: "terminal", keywords: "cli api auto claude codex opencode ollama modelo errores" },
  { label: "Instrucciones personalizadas", section: "terminal", keywords: "prompt idioma lineas salida errores terminal" },
  { label: "Herramientas CLI", section: "ai", keywords: "instalar actualizar borrar agentes consola" },
  { label: "Proveedores de API", section: "ai", keywords: "api key claves modelos endpoints" },
  ...CLI_CATALOG.map(tool => ({ label: `${tool.name} ? CLI`, section: "ai" as const, keywords: `${tool.command} ${tool.description}` })),
  ...BUILTIN_PROVIDERS.map(provider => ({ label: `${provider.name} ? API`, section: "ai" as const, keywords: `${provider.id} ${provider.keyEnv.join(" ")}` })),
  { label: "Extensiones instaladas", section: "browser", keywords: "ublock dark reader anuncios" },
  { label: "Añadir extensión", section: "browser", keywords: "zip manifest" },
  { label: "Mostrar archivos ocultos", section: "workspace", keywords: "dotfiles .env" },
  { label: "Indicadores de Git", section: "workspace" },
  { label: "Tamaño de fuente del editor", section: "workspace" },
  { label: "Ajuste de línea", section: "workspace", keywords: "word wrap" },
  { label: "Autoguardado", section: "workspace", keywords: "auto save" },
  { label: "Atajos de teclado", section: "shortcuts", keywords: "shortcuts teclas" },
  { label: "Lienzo compartido y móvil", section: "connections", keywords: "qr remoto teléfono" },
  { label: "App móvil", section: "connections", keywords: "iphone ios emparejar qr teléfono remoto bots" },
  { label: "Servidor MCP local", section: "connections", keywords: "agentes claude codex token" },
  { label: "Rendimiento", section: "system", keywords: "cpu memoria ram procesos" },
  { label: "Versión", section: "system", keywords: "acerca de about" },
];

const normalizeSearch = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

const TERMINAL_FONTS = [
  { label: 'JetBrains Mono', value: '"JetBrains Mono", Consolas, monospace' },
  { label: 'OpenMono', value: '"OpenMono", monospace' },
  { label: 'OpenMono Nerd', value: '"OpenMono Nerd", monospace' },
  { label: 'OpenMono Kinky', value: '"OpenMono Kinky", monospace' },
  { label: 'Departure Mono (pixel)', value: '"Departure Mono", monospace' },
  { label: 'Obel Mono', value: '"Obel Mono", monospace' },
  { label: 'Fira Code', value: '"Fira Code", monospace' },
  { label: 'Source Code Pro', value: '"Source Code Pro", monospace' },
  { label: 'IBM Plex Mono', value: '"IBM Plex Mono", monospace' },
  { label: 'Roboto Mono', value: '"Roboto Mono", monospace' },
  { label: 'Inconsolata', value: '"Inconsolata", monospace' },
  { label: 'Geist Mono', value: '"Geist Mono", monospace' },
  { label: 'Victor Mono', value: '"Victor Mono", monospace' },
  { label: 'Google Sans Code', value: '"Google Sans Code", monospace' },
];
const TERMINAL_FONT_SIZES = [9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 26, 28, 32, 36, 40, 48, 56, 64, 72, 96, 128, 160, 192, 256];
const EDITOR_FONT_SIZES = [11, 12, 13, 14, 15, 16, 18, 20];
const SCROLLBACK_PRESETS = [1000, 2500, 5000, 10000, 25000, 50000];
const LETTER_SPACINGS = [-2, -1, 0, 1, 2, 3, 4];

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const RESIZE_CURSORS: Record<ResizeDirection, string> = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
};

const RESIZE_HANDLES: { dir: ResizeDirection; className: string; cornerGrip?: boolean }[] = [
  { dir: "n", className: "top-0 left-3.5 right-3.5 h-1.5 cursor-ns-resize hover:bg-white/10 transition-colors" },
  { dir: "s", className: "bottom-0 left-3.5 right-5 h-1.5 cursor-ns-resize hover:bg-white/10 transition-colors" },
  { dir: "w", className: "left-0 top-3.5 bottom-3.5 w-1.5 cursor-ew-resize hover:bg-white/10 transition-colors" },
  { dir: "e", className: "right-0 top-3.5 bottom-5 w-1.5 cursor-ew-resize hover:bg-white/10 transition-colors" },
  { dir: "nw", className: "top-0 left-0 w-3.5 h-3.5 cursor-nwse-resize" },
  { dir: "ne", className: "top-0 right-0 w-3 h-3 cursor-nesw-resize" },
  { dir: "sw", className: "bottom-0 left-0 w-3.5 h-3.5 cursor-nesw-resize" },
  { dir: "se", className: "bottom-0 right-0 w-5 h-5 cursor-nwse-resize flex items-end justify-end p-1 text-neutral-500/70 hover:text-[var(--foreground)] transition-colors", cornerGrip: true },
];

function getBodyZoom(): number {
  if (typeof document === "undefined" || !document.body) return 1;
  const z = Number.parseFloat(getComputedStyle(document.body).zoom || "1");
  return Number.isFinite(z) && z > 0 ? z : 1;
}

function getEffectiveViewport(): { width: number; height: number; zoom: number; topInset: number } {
  const zoom = getBodyZoom();
  const rawW = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const rawH = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
  const topbar = typeof document !== "undefined" ? document.querySelector(".app-topbar") : null;
  const topbarBottom = topbar ? topbar.getBoundingClientRect().bottom : 0;
  const topInset = topbarBottom > 0 ? Math.round(topbarBottom / zoom + 8) : 12;
  return { width: rawW / zoom, height: rawH / zoom, zoom, topInset };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('button, input, textarea, select, a, [role="button"], [data-no-drag]'));
}

function notifyOverlayLayout(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("maquina:overlay-layout"));
}

export const SettingsModal: React.FC = () => {
  const open = useSettingsStore((s) => s.settingsModalOpen);
  const focusTick = useSettingsStore((s) => s.settingsFocusTick);
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const activeTab = useSettingsStore((s) => s.activeSettingsTab);
  const setActiveSettingsTab = useSettingsStore((s) => s.setActiveSettingsTab);
  const zoomLevel = useSettingsStore((s) => s.zoomLevel);
  useLanguage((st) => st.lang);

  const [section, setSection] = useState<MaquinaStudioSection>(() => mapTabToSection(activeTab));
  const [query, setQuery] = useState("");
  const [focusLabel, setFocusLabel] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [windowState, setWindowState] = useState<SettingsWindowState>(() => {
    const vp = getEffectiveViewport();
    return loadSettingsWindowState(vp.width, vp.height, vp.topInset);
  });
  const windowStateRef = useRef(windowState);
  windowStateRef.current = windowState;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const activeGestureCleanup = useRef<(() => void) | null>(null);

  const commitWindowState = useCallback((updater: SettingsWindowState | ((prev: SettingsWindowState) => SettingsWindowState)) => {
    setWindowState((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      saveSettingsWindowState(next);
      return next;
    });
  }, []);

  // Opening settings (from the gear, the mic menu...) always lands on the requested section,
  // expands if previously collapsed, and keeps the floating window inside the current viewport.
  useEffect(() => {
    if (open) {
      setSection(mapTabToSection(activeTab));
      const vp = getEffectiveViewport();
      commitWindowState((prev) => ({
        ...prev,
        collapsed: false,
        bounds: clampSettingsBounds(prev.bounds, vp.width, vp.height, "drag", false),
      }));
    } else {
      setQuery("");
    }
  }, [activeTab, open, focusTick, commitWindowState]);

  useEffect(() => {
    if (!open) return;
    if (!panelRef.current?.contains(document.activeElement)) {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, [open, focusTick]);

  // Keep native overlays (browser/AirPlay exclusions) in sync whenever the panel opens, closes, or shifts bounds.
  useLayoutEffect(() => {
    notifyOverlayLayout();
  }, [open, windowState]);

  // Re-clamp window bounds when the viewport or app zoom changes.
  useEffect(() => {
    if (!open) return;
    const reclamp = () => {
      const vp = getEffectiveViewport();
      commitWindowState((prev) => ({
        ...prev,
        bounds: clampSettingsBounds(prev.bounds, vp.width, vp.height, "drag", prev.collapsed),
      }));
    };
    reclamp();
    window.addEventListener("resize", reclamp);
    return () => window.removeEventListener("resize", reclamp);
  }, [open, zoomLevel, commitWindowState]);

  useEffect(() => () => activeGestureCleanup.current?.(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !open || e.defaultPrevented) return;
      if (useWorkspaceStore.getState().commandPaletteOpen) return;
      const active = document.activeElement;
      if (!active || active === document.body || panelRef.current?.contains(active)) {
        closeSettings();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, closeSettings]);

  // A search result scrolls to its row and flashes it once the section has rendered
  useEffect(() => {
    if (!focusLabel) return;
    const timer = setTimeout(() => {
      const el = document.getElementById(settingId(focusLabel));
      if (el) {
        el.scrollIntoView({ block: "center", behavior: scrollBehavior() });
        el.classList.add("settings-row-flash");
        setTimeout(() => el.classList.remove("settings-row-flash"), 1400);
      }
      setFocusLabel(null);
    }, 60);
    return () => clearTimeout(timer);
  }, [focusLabel, section]);

  const toggleMaximize = () => {
    const vp = getEffectiveViewport();
    commitWindowState((prev) => ({
      ...prev,
      collapsed: false,
      maximized: !prev.maximized,
      bounds: clampSettingsBounds(prev.bounds, vp.width, vp.height, "contain", false),
    }));
  };

  const toggleCollapsed = () => {
    const vp = getEffectiveViewport();
    commitWindowState((prev) => {
      const nextCollapsed = !prev.collapsed;
      return {
        ...prev,
        maximized: nextCollapsed ? false : prev.maximized,
        collapsed: nextCollapsed,
        bounds: clampSettingsBounds(prev.bounds, vp.width, vp.height, "drag", nextCollapsed),
      };
    });
  };

  const resetWindowBounds = () => {
    const vp = getEffectiveViewport();
    commitWindowState({
      bounds: defaultSettingsBounds(vp.width, vp.height, vp.topInset),
      maximized: false,
      collapsed: false,
    });
  };

  const beginDrag = (e: React.PointerEvent | React.MouseEvent, mode: "pointer" | "mouse") => {
    if (e.button !== 0 || isInteractiveTarget(e.target)) return;
    if (mode === "mouse" && activeGestureCleanup.current) return;
    e.stopPropagation();

    activeGestureCleanup.current?.();
    const vp = getEffectiveViewport();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    let wasMaximized = windowStateRef.current.maximized;
    let origBounds: SettingsWindowBounds = wasMaximized
      ? maximizedSettingsBounds(vp.width, vp.height, vp.topInset)
      : { ...windowStateRef.current.bounds };
    let anchorClientX = startClientX;
    let anchorClientY = startClientY;
    let moved = false;

    const onMove = (ev: PointerEvent | MouseEvent) => {
      const dist = Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY);
      if (!moved && dist < 3) return;
      if (!moved) {
        moved = true;
        setDragging(true);
        useResizeHold.getState().set(true);
        document.body.style.cursor = "grabbing";
      }

      const curVp = getEffectiveViewport();
      if (wasMaximized) {
        wasMaximized = false;
        const maxBounds = maximizedSettingsBounds(curVp.width, curVp.height, curVp.topInset);
        origBounds = restoreFromMaximizedDrag(
          windowStateRef.current.bounds,
          ev.clientX / curVp.zoom,
          ev.clientY / curVp.zoom,
          maxBounds,
          curVp.width,
          curVp.height
        );
        anchorClientX = ev.clientX;
        anchorClientY = ev.clientY;
        commitWindowState((prev) => ({ ...prev, maximized: false, collapsed: false, bounds: origBounds }));
        return;
      }

      const dx = (ev.clientX - anchorClientX) / curVp.zoom;
      const dy = (ev.clientY - anchorClientY) / curVp.zoom;
      const nextBounds = clampSettingsBounds(
        {
          ...origBounds,
          x: origBounds.x + dx,
          y: origBounds.y + dy,
        },
        curVp.width,
        curVp.height,
        "drag",
        windowStateRef.current.collapsed
      );
      commitWindowState((prev) => ({ ...prev, bounds: nextBounds }));
    };

    const cleanup = () => {
      activeGestureCleanup.current = null;
      if (moved) {
        setDragging(false);
        useResizeHold.getState().set(false);
        document.body.style.cursor = "";
        notifyOverlayLayout();
      }
      if (mode === "pointer") {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
      } else {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
      }
      window.removeEventListener("blur", cleanup);
    };

    activeGestureCleanup.current = cleanup;
    if (mode === "pointer") {
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
    } else {
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
    }
    window.addEventListener("blur", cleanup);
  };

  const beginResize = (e: React.PointerEvent | React.MouseEvent, mode: "pointer" | "mouse", dir: ResizeDirection) => {
    if (e.button !== 0 || windowStateRef.current.maximized || windowStateRef.current.collapsed) return;
    if (mode === "mouse" && activeGestureCleanup.current) return;
    e.stopPropagation();
    e.preventDefault();

    activeGestureCleanup.current?.();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startBounds = { ...windowStateRef.current.bounds };
    useResizeHold.getState().set(true);
    document.body.style.cursor = RESIZE_CURSORS[dir];

    const onMove = (ev: PointerEvent | MouseEvent) => {
      const curVp = getEffectiveViewport();
      const dx = (ev.clientX - startClientX) / curVp.zoom;
      const dy = (ev.clientY - startClientY) / curVp.zoom;
      const nextBounds = resizeSettingsBounds(startBounds, dir, dx, dy, curVp.width, curVp.height);
      commitWindowState((prev) => ({ ...prev, bounds: nextBounds }));
    };

    const cleanup = () => {
      activeGestureCleanup.current = null;
      useResizeHold.getState().set(false);
      document.body.style.cursor = "";
      notifyOverlayLayout();
      if (mode === "pointer") {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
      } else {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
      }
      window.removeEventListener("blur", cleanup);
    };

    activeGestureCleanup.current = cleanup;
    if (mode === "pointer") {
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
    } else {
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
    }
    window.addEventListener("blur", cleanup);
  };

  if (!open) return null;

  const vp = getEffectiveViewport();
  const effectiveBounds = windowState.maximized
    ? maximizedSettingsBounds(vp.width, vp.height, vp.topInset)
    : clampSettingsBounds(windowState.bounds, vp.width, vp.height, "drag", windowState.collapsed);
  const compact = !windowState.collapsed && effectiveBounds.width < SETTINGS_COMPACT_WIDTH;
  const medium = !windowState.collapsed && !compact && effectiveBounds.width < 720;

  const current = SECTIONS.find((sec) => sec.id === section);
  const goTo = (id: MaquinaStudioSection) => {
    setSection(id);
    setActiveSettingsTab(SECTION_TAB[id]);
    mainRef.current?.scrollTo({ top: 0 });
  };

  const q = normalizeSearch(query.trim());
  const results = q
    ? SEARCH_INDEX.filter((item) => {
        const sectionTitle = SECTIONS.find((sec) => sec.id === item.section)?.title ?? "";
        return [item.label, t(item.label), item.keywords ?? "", sectionTitle, t(sectionTitle)].some((text) => normalizeSearch(text).includes(q));
      })
    : [];

  const navButton = (active: boolean) =>
    compact
      ? `shrink-0 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg text-xs font-medium cursor-pointer ${active ? "menu-row-active" : "text-neutral-300 hover:text-white hover:bg-neutral-900"}`
      : `w-full flex items-center gap-2.5 h-8 px-2.5 rounded-lg text-left text-xs font-medium cursor-pointer ${active ? "menu-row-active" : "text-neutral-300 hover:text-white hover:bg-neutral-900"}`;

  const ctlBtn = "h-7 w-7 rounded-full flex items-center justify-center text-neutral-400 bg-neutral-900 hover:text-white hover:bg-[var(--accent)] cursor-pointer";
  const windowControls = (
    <div className="flex items-center gap-1.5 shrink-0">
      <button
        type="button"
        onClick={toggleCollapsed}
        className={ctlBtn}
        title={t(windowState.collapsed ? "Expandir" : "Contraer")}
        aria-label={t(windowState.collapsed ? "Expandir" : "Contraer")}
      >
        {windowState.collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
      </button>
      <button
        type="button"
        onClick={toggleMaximize}
        className={ctlBtn}
        title={t(windowState.maximized ? "Restaurar" : "Maximizar")}
        aria-label={t(windowState.maximized ? "Restaurar" : "Maximizar")}
      >
        {windowState.maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
      </button>
      <button
        type="button"
        onClick={closeSettings}
        className={`${ctlBtn} hover:!bg-[#ff5f57] hover:!text-white`}
        title={t("Cerrar (Esc)")}
        aria-label={t("Cerrar")}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );

  const searchInput = (
    <label className="flex items-center gap-2 h-8 px-2.5 rounded-lg focus-within:shadow-[0_0_0_3px_var(--tint-soft),0_0_0_1px_var(--tint)]" style={{ backgroundColor: "color-mix(in srgb, var(--foreground) 7%, transparent)" }}>
      <Search className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--muted-foreground)" }} />
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && query) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setQuery(""); }
          if (e.key === "Enter" && results[0]) { goTo(results[0].section); setFocusLabel(results[0].label); setQuery(""); }
        }}
        placeholder={t("Buscar ajuste")}
        aria-label={t("Buscar ajuste")}
        className="flex-1 min-w-0 bg-transparent text-xs focus:outline-none"
      />
      {query && (
        <button type="button" onClick={() => setQuery("")} aria-label={t("Borrar búsqueda")} className="cursor-pointer" style={{ color: "var(--muted-foreground)" }}>
          <X className="w-3 h-3" />
        </button>
      )}
    </label>
  );

  const dragBarProps = {
    "data-settings-drag": "true",
    onPointerDown: (e: React.PointerEvent) => beginDrag(e, "pointer"),
    onMouseDown: (e: React.MouseEvent) => beginDrag(e, "mouse"),
    onDoubleClick: (e: React.MouseEvent) => {
      if (isInteractiveTarget(e.target)) return;
      if (windowState.collapsed) toggleCollapsed();
      else toggleMaximize();
    },
  };

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-label={t("Ajustes")}
      data-compact={compact ? "true" : undefined}
      data-collapsed={windowState.collapsed ? "true" : undefined}
      style={{
        left: effectiveBounds.x,
        top: effectiveBounds.y,
        width: effectiveBounds.width,
        height: windowState.collapsed ? SETTINGS_COLLAPSED_HEIGHT : effectiveBounds.height,
        zIndex: 1060,
        backgroundColor: "var(--background)",
        color: "var(--foreground)",
        borderColor: "var(--border)",
      }}
      className={`sheet-enter settings-panel fixed rounded-2xl border shadow-2xl flex select-none outline-none overflow-hidden ${
        compact ? "flex-col" : "flex-row"
      } ${dragging ? "cursor-grabbing" : ""}`}
    >
      {windowState.collapsed ? (
        <div
          {...dragBarProps}
          className="flex-1 flex items-center justify-between gap-3 px-4 h-full cursor-grab active:cursor-grabbing"
        >
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-sm font-bold tracking-tight shrink-0">{t("Ajustes")}</span>
            <span className="text-xs truncate" style={{ color: "var(--muted-foreground)" }}>· {current?.title}</span>
          </div>
          {windowControls}
        </div>
      ) : (
        <>
          <aside
            style={{ backgroundColor: "var(--card)", borderColor: "var(--border)" }}
            className={`settings-aside shrink-0 flex flex-col ${
              compact
                ? "w-full border-b px-3.5 pt-3 pb-2.5 gap-2"
                : `${medium ? "w-44" : "w-56"} border-r p-3 gap-2.5`
            }`}
          >
            {compact ? (
              <div {...dragBarProps} className="flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing">
                <span className="text-[16px] font-bold tracking-tight pl-1">{t("Ajustes")}</span>
                {windowControls}
              </div>
            ) : (
              <div {...dragBarProps} className="px-2 pt-1 h-9 flex items-center text-[19px] font-bold tracking-tight cursor-grab active:cursor-grabbing">
                {t("Ajustes")}
              </div>
            )}

            {searchInput}

            <nav
              className={
                compact
                  ? q
                    ? "max-h-40 overflow-y-auto space-y-0.5"
                    : "flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5"
                  : "space-y-0.5 overflow-y-auto min-h-0"
              }
              aria-label={t("Secciones de ajustes")}
            >
              {q ? (
                results.length ? (
                  results.map((item) => {
                    const sec = SECTIONS.find((s) => s.id === item.section)!;
                    return (
                      <button
                        key={`${item.section}-${item.label}`}
                        type="button"
                        onClick={() => { goTo(item.section); setFocusLabel(item.label); setQuery(""); }}
                        className="w-full text-left px-2.5 py-1.5 rounded-md text-xs cursor-pointer text-neutral-300 hover:text-white hover:bg-neutral-900/60"
                      >
                        <span className="block truncate">{item.label}</span>
                        <span className="block text-[11px] truncate" style={{ color: "var(--muted-foreground)" }}>{sec.title}</span>
                      </button>
                    );
                  })
                ) : (
                  <p className="px-2.5 py-2 text-[11px]" style={{ color: "var(--muted-foreground)" }}>{t("Sin resultados")}</p>
                )
              ) : (
                SECTIONS.map((item) => {
                  const Icon = item.icon;
                  const isActive = section === item.id;
                  return (
                    <button key={item.id} type="button" onClick={() => goTo(item.id)} aria-current={isActive ? "page" : undefined} className={navButton(isActive)}>
                      <Icon className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{item.title}</span>
                    </button>
                  );
                })
              )}
            </nav>
          </aside>

          <div className="flex-1 flex flex-col min-w-0 min-h-0">
            <header
              {...dragBarProps}
              style={{ borderColor: "var(--border)" }}
              className={`border-b flex items-center justify-between gap-3 shrink-0 cursor-grab active:cursor-grabbing ${
                compact ? "h-11 px-4" : medium ? "h-14 pl-5 pr-4" : "h-14 pl-7 pr-5"
              }`}
            >
              <div className="flex items-baseline gap-3 min-w-0">
                <h2 className={`${compact ? "text-[15px]" : "text-[17px]"} font-semibold tracking-tight`}>{current?.title}</h2>
                <p className="text-xs truncate" style={{ color: "var(--muted-foreground)" }}>{current?.subtitle}</p>
              </div>
              {!compact && windowControls}
            </header>

            <main ref={mainRef} className={`flex-1 overflow-y-auto ${compact ? "px-4 py-4" : medium ? "px-5 py-5" : "px-7 py-6"}`}>
              <div key={current?.id} className="view-enter max-w-2xl mx-auto space-y-7">
                {section === "general" && <GeneralSection />}
                {section === "desktop" && <DesktopOverlaysSection />}
                {section === "visual" && <VisualStudioSection />}
                {section === "terminal" && <TerminalStudioSection focusTarget={focusLabel} onOpenApiProviders={() => { goTo("ai"); setFocusLabel("Proveedores de API"); }} />}
                {section === "ai" && <AiStudioSection focusTarget={focusLabel} />}
                {section === "browser" && <BrowserExtensionsSection />}
                {section === "voice" && <VoiceSection />}
                {section === "workspace" && <WorkspaceFilesSection />}
                {section === "shortcuts" && <ShortcutsSection />}
                {section === "connections" && <ConnectionsSection />}
                {section === "system" && <SystemSection />}
              </div>
            </main>
          </div>
        </>
      )}

      {!windowState.maximized && !windowState.collapsed && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-30" style={{ animation: "none" }}>
          {RESIZE_HANDLES.map(({ dir, className, cornerGrip }) => (
            <div
              key={dir}
              data-settings-resize={dir}
              onPointerDown={(e) => beginResize(e, "pointer", dir)}
              onMouseDown={(e) => beginResize(e, "mouse", dir)}
              onDoubleClick={cornerGrip ? (e) => { e.stopPropagation(); resetWindowBounds(); } : undefined}
              title={cornerGrip ? t("Arrastra para redimensionar · doble clic para restablecer") : undefined}
              className={`pointer-events-auto absolute ${className}`}
            >
              {cornerGrip && <GripHorizontal className="w-3.5 h-3.5 -rotate-45" />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const VoiceSection: React.FC = () => (
  <div style={{ backgroundColor: "var(--card)", borderColor: "var(--border)" }} className="p-4 rounded-lg border">
    <VoiceSettingsPanel />
  </div>
);

const copyText = async (text: string, done: () => void) => {
  try {
    await navigator.clipboard.writeText(text);
    done();
  } catch {
    // clipboard may be unavailable
  }
};

const Warning: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Block>
    <p className="text-[11px] leading-relaxed text-amber-400">{children}</p>
  </Block>
);

/** Terminals that survive closing the app (they live in a background host). */
const PersistentTerminalsRows: React.FC = () => {
  const persistent = useSettingsStore((st) => st.persistentTerminals);
  const update = useSettingsStore((st) => st.updatePreferences);
  const [status, setStatus] = React.useState<BackgroundStatus | null>(null);
  const [busy, setBusy] = React.useState(false);

  const refresh = React.useCallback(() => {
    void ptyBackgroundStatus().then(setStatus).catch(() => {});
  }, []);
  React.useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 4000);
    return () => clearInterval(timer);
  }, [refresh]);

  return (
    <>
      <Row
        label="Mantener las terminales al cerrar la app"
        hint="Siguen vivas en segundo plano y vuelven con su salida. Se aplica al reiniciar; se cierran tras 12 h sin abrir Maquina."
      >
        <Toggle
          label="Mantener las terminales al cerrar la app"
          checked={persistent}
          onChange={(v) => {
            update({ persistentTerminals: v });
            void ptySetPersistent(v);
          }}
        />
      </Row>
      <Row
        label="Sesiones en segundo plano"
        hint={status?.connected ? t(status.sessions === 1 ? "{n} sesión activa" : "{n} sesiones activas", { n: status.sessions }) : "Ninguna en esta ejecución"}
      >
        <button
          type="button"
          disabled={busy || !status?.connected}
          onClick={async () => {
            setBusy(true);
            try {
              await ptyShutdownBackground();
            } finally {
              setBusy(false);
              refresh();
            }
          }}
          className={smallButtonClass}
          style={{ borderColor: "var(--border)" }}
          title="Termina todos los procesos de las terminales; vuelve a abrirse una vacía en cada ventana"
        >
          Cerrar todas
        </button>
      </Row>
    </>
  );
};

/** Shared canvas and phone control: a web page on the local network. */
const RemoteGroup: React.FC = () => {
  const enabled = useSettingsStore((st) => st.remoteEnabled);
  const update = useSettingsStore((st) => st.updatePreferences);
  const [info, setInfo] = React.useState<RemoteInfo | null>(null);
  const [qr, setQr] = React.useState<{ control: string; view: string } | null>(null);
  const [copied, setCopied] = React.useState<string | null>(null);

  const load = React.useCallback(() => {
    void remoteInfo().then(setInfo).catch(() => {});
  }, []);
  React.useEffect(() => {
    const timer = setTimeout(load, 400);
    return () => clearTimeout(timer);
  }, [enabled, load]);

  const host = info?.addresses[0];
  const link = (token: string) => (host && info ? `http://${host}:${info.port}/?t=${token}` : "");
  const controlLink = info ? link(info.control_token) : "";
  const viewLink = info ? link(info.view_token) : "";

  React.useEffect(() => {
    let alive = true;
    if (!enabled || !controlLink) {
      setQr(null);
      return;
    }
    void Promise.all([
      QRCode.toDataURL(controlLink, { margin: 1, width: 160, color: { dark: "#000000", light: "#ffffff" } }),
      QRCode.toDataURL(viewLink, { margin: 1, width: 160, color: { dark: "#000000", light: "#ffffff" } }),
    ]).then(([control, view]) => alive && setQr({ control, view }));
    return () => {
      alive = false;
    };
  }, [enabled, controlLink, viewLink]);

  const copy = (what: string, text: string) =>
    copyText(text, () => {
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 1800);
    });

  const linkRow = (what: "control" | "view", title: string, url: string, img?: string) => (
    <Block>
      <div className="flex items-start gap-3">
        {img && <img src={img} alt={`Código QR: ${title}`} className="h-20 w-20 shrink-0 rounded bg-white" />}
        <div className="min-w-0 flex-1 space-y-1.5">
          <p>{title}</p>
          <code className="block truncate font-mono text-[11px]" style={{ color: "var(--muted-foreground)" }}>{url}</code>
          <button type="button" onClick={() => copy(what, url)} className={smallButtonClass} style={{ borderColor: "var(--border)" }}>
            <Copy className="w-3 h-3" />
            {copied === what ? "Copiado" : "Copiar enlace"}
          </button>
        </div>
      </div>
    </Block>
  );

  return (
    <Group title="Móvil y lienzo compartido" description="Una página en tu red local con tus terminales en vivo. Desde el móvil puedes aprobar lo que pide un agente.">
      <Row label="Lienzo compartido y móvil" hint="Abre un puerto en tu red local. Windows pedirá permiso al firewall la primera vez.">
        <Toggle label="Lienzo compartido y móvil" checked={enabled} onChange={(v) => update({ remoteEnabled: v })} />
      </Row>
      {enabled && (
        <Warning>
          La conexión es HTTP sin cifrar: cualquiera en tu red que vea el enlace puede entrar. Úsalo en una red de confianza o con una VPN (Tailscale, por ejemplo). El enlace de control puede escribir en tus terminales, es decir, ejecutar comandos.
        </Warning>
      )}
      {enabled && !host && <Block><span style={{ color: "var(--muted-foreground)" }}>No se detectó una dirección de red local. ¿Estás conectado a una red?</span></Block>}
      {enabled && host && info && (
        <>
          {linkRow("control", "Control (aprobar y escribir) · para tu móvil", controlLink, qr?.control)}
          {linkRow("view", "Solo lectura · para un compañero", viewLink, qr?.view)}
          <Row label="Enlaces nuevos" hint="Los enlaces anteriores dejan de funcionar.">
            <button type="button" onClick={async () => setInfo(await remoteRegenerateTokens())} className={smallButtonClass} style={{ borderColor: "var(--border)" }}>
              <RotateCcw className="w-3 h-3" />
              Generar
            </button>
          </Row>
        </>
      )}
    </Group>
  );
};

/** Local MCP server: lets Claude Code, Codex and friends read and drive the terminals. */
const McpGroup: React.FC = () => {
  const enabled = useSettingsStore((st) => st.mcpEnabled);
  const update = useSettingsStore((st) => st.updatePreferences);
  const [info, setInfo] = React.useState<McpInfo | null>(null);
  const [copied, setCopied] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    // the app-level bridge starts/stops the server; re-read once it has had time to react
    const timer = setTimeout(() => {
      void mcpInfo().then((i) => alive && setInfo(i));
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [enabled]);

  const claudeCmd = info?.url ? `claude mcp add --transport http maquina ${info.url} --header "Authorization: Bearer ${info.token}"` : "";
  const copy = (what: string, text: string) =>
    copyText(text, () => {
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 1800);
    });
  const copyRow = (what: string, label: string, value: string, button: string) => (
    <Row label={label} stacked>
      <div className="flex items-center gap-2">
        <code className="flex-1 truncate rounded-md px-2 py-1.5 font-mono text-[11px]" style={{ backgroundColor: "var(--background)" }}>{value}</code>
        <button type="button" onClick={() => copy(what, value)} className={`${smallButtonClass} shrink-0`} style={{ borderColor: "var(--border)" }}>
          <Copy className="w-3 h-3" />
          {copied === what ? "Copiado" : button}
        </button>
      </div>
    </Row>
  );

  return (
    <Group title="Agentes conectados (MCP)" description="Deja que Claude Code, Codex u otro cliente MCP vea tus terminales, escriba en ellas y abra páginas.">
      <Row label="Servidor MCP local" hint="Solo escucha en 127.0.0.1 y exige un token.">
        <Toggle label="Servidor MCP local" checked={enabled} onChange={(v) => update({ mcpEnabled: v })} />
      </Row>
      {enabled && (
        <Warning>
          Un agente conectado puede escribir en tus terminales, es decir, ejecutar comandos como tú. Conecta solo agentes en los que confíes y no compartas el token.
        </Warning>
      )}
      {enabled && info?.url && (
        <>
          {copyRow("url", "URL", info.url, "Copiar")}
          {copyRow("cmd", "Comando para Claude Code", claudeCmd, "Copiar")}
          <Row label="Token" hint="Herramientas: list_terminals, read_terminal, send_to_terminal, new_terminal, open_url.">
            <button type="button" onClick={() => copy("token", info.token)} className={smallButtonClass} style={{ borderColor: "var(--border)" }}>
              <Copy className="w-3 h-3" />
              {copied === "token" ? "Copiado" : "Copiar token"}
            </button>
          </Row>
        </>
      )}
    </Group>
  );
};

/* ============================================================================
   GENERAL
   ============================================================================ */

const GeneralSection: React.FC = () => {
  const s = useSettingsStore();
  const language = useLanguage((st) => st.lang);
  const setLanguage = useLanguage((st) => st.setLang);

  return (
    <>
    <Group title="Interfaz">
      <Row label="Estilo de la interfaz" stacked>
        <Choice<UiStyle>
          value={s.uiStyle}
          onChange={(v) => s.setUiStyle(v)}
          options={[
            { value: "test", label: <><Wrench className="w-3 h-3" />Taller</> },
            { value: "modern", label: <><Sparkles className="w-3 h-3" />Moderna</> },
            { value: "glass", label: <><Gem className="w-3 h-3" />Vidrio</> },
            { value: "classic", label: <><History className="w-3 h-3" />Optimizada</> },
            { value: "tui", label: <><Terminal className="w-3 h-3" />TUI</> },
          ]}
        />
      </Row>
      <Row label="Idioma" hint="Idioma de toda la interfaz de Maquina.">
        <Choice value={language} onChange={setLanguage} options={LANGUAGES.map((l) => ({ value: l.id, label: l.native, noI18n: true }))} />
      </Row>
      <Row label="Modo" hint="Oscuro, claro, suave (un claro cálido y de menos contraste, más descansado para la vista) o el del sistema.">
        <Choice<ThemePref>
          value={s.themePref}
          onChange={(v) => s.setThemePref(v)}
          options={[
            { value: "dark", label: <><Moon className="w-3 h-3" />Oscuro</> },
            { value: "light", label: <><Sun className="w-3 h-3" />Claro</> },
            { value: "soft", label: <><Sunset className="w-3 h-3" />Suave</> },
            { value: "system", label: <><Monitor className="w-3 h-3" />Sistema</> },
          ]}
        />
      </Row>
      <Row label="Escala de la interfaz" hint="Tamaño de todo el contenido (Ctrl + / Ctrl -).">
        <Slider label="Escala de la interfaz" value={s.zoomLevel} min={0.75} max={1.35} step={0.05} onChange={(v) => s.updatePreferences({ zoomLevel: v })} format={(v) => `${Math.round(v * 100)}%`} />
        <button type="button" onClick={() => s.updatePreferences({ zoomLevel: 1 })} disabled={s.zoomLevel === 1} className={smallButtonClass} style={{ borderColor: "var(--border)" }} title="Volver a 100%" aria-label="Volver a 100%">
          <RotateCcw className="w-3 h-3" />
        </button>
      </Row>
    </Group>
    <Group title="Navegación">
      <Row label="Barra de acceso rápido a bots" hint="Muestra tus bots a la izquierda de Terminal, Espacios y Bots cuando estás fuera de Bots.">
        <Toggle label="Barra de acceso rápido a bots" checked={s.showBotQuickAccess} onChange={(v) => s.updatePreferences({ showBotQuickAccess: v })} />
      </Row>
    </Group>
    <Group title="Widgets" description="Activa o desactiva los indicadores de la barra superior y de la barra de estado.">
      <Row label="Reloj digital" hint="Muestra el reloj de píxeles en la barra superior.">
        <Toggle label="Reloj digital" checked={s.showPixelClockWidget} onChange={(v) => s.updatePreferences({ showPixelClockWidget: v })} />
      </Row>
      <Row label="Widget de CPU" hint="Muestra el porcentaje de uso del procesador en la barra de estado.">
        <Toggle label="Widget de CPU" checked={s.showCpuWidget} onChange={(v) => s.updatePreferences({ showCpuWidget: v })} />
      </Row>
      <Row label="Widget de RAM" hint="Muestra el consumo de memoria RAM en la barra de estado.">
        <Toggle label="Widget de RAM" checked={s.showRamWidget} onChange={(v) => s.updatePreferences({ showRamWidget: v })} />
      </Row>
      <Row label="Widget de GPU" hint="Muestra el porcentaje de uso de la GPU en la barra de estado.">
        <Toggle label="Widget de GPU" checked={s.showGpuWidget} onChange={(v) => s.updatePreferences({ showGpuWidget: v })} />
      </Row>
      <Row label="Widget de uso de IA" hint="Muestra la cuota de uso de tus herramientas de IA.">
        <Toggle label="Widget de uso de IA" checked={s.showAiUsageWidget} onChange={(v) => s.updatePreferences({ showAiUsageWidget: v })} />
      </Row>
    </Group>
    <Group title="Sonidos">
      <Row label="Dónde suenan el teclado y los clics" hint="Solo en Bots, o también en la terminal, los espacios y el resto de la app.">
        <Choice value={s.soundScope} onChange={(v) => s.updatePreferences({ soundScope: v })} options={[{ value: "bots", label: "Solo en Bots" }, { value: "all", label: "En toda la app" }]} />
      </Row>
      <Row label="Sonido al escribir" hint="Suena cada tecla que escribes en chats, campos de texto, editores y la terminal.">
        <Toggle label="Sonido al escribir" checked={s.chatTypingSound} onChange={(v) => s.updatePreferences({ chatTypingSound: v })} />
      </Row>
      {s.chatTypingSound && (
        <Row label="Sonido del teclado" hint="El espacio usa la grabación de su propio teclado cuando la tiene.">
          <SoundPicker label="Sonido del teclado" kind="key" value={s.keyboardSound} onChange={(v) => s.updatePreferences({ keyboardSound: v })} />
        </Row>
      )}
      <Row label="Sonidos de clics y acciones" hint="Al pulsar botones, pestañas y opciones, y al enviar mensajes.">
        <Toggle label="Sonidos de clics y acciones" checked={s.actionSounds} onChange={(v) => s.updatePreferences({ actionSounds: v })} />
      </Row>
      {s.actionSounds && (
        <Row label="Sonido del clic" hint="Suena al presionar y al soltar el botón del ratón.">
          <SoundPicker label="Sonido del clic" kind="click" value={s.clickSound} onChange={(v) => s.updatePreferences({ clickSound: v })} />
        </Row>
      )}
      {s.actionSounds && (
        <Row label="Sonido de los deslizadores" hint="Un tick mientras arrastras un control deslizante.">
          <Select value={s.sliderSound} onChange={(e) => { s.updatePreferences({ sliderSound: e.target.value }); if (e.target.value !== "none") previewSound(e.target.value, "click"); }} style={inputStyle} className={inputClass} aria-label="Sonido de los deslizadores" data-app-sound="none">
            <option value="none">Sin sonido</option>
            <option value="tick-sprite">Tick</option>
            <option value="heavier-tick-sprite">Tick fuerte</option>
          </Select>
        </Row>
      )}
      {(s.chatTypingSound || s.actionSounds) && (
        <>
          <Row label="Volumen del teclado y los clics">
            <Slider label="Volumen del teclado y los clics" min={5} max={100} step={5} value={Math.round(s.soundVolume * 100)} onChange={(v) => s.updatePreferences({ soundVolume: v / 100 })} format={(n) => `${n}%`} />
          </Row>
          <Row label="Variación de tono" hint="Cada pulsación suena un poco más aguda o más grave, para que no se repita igual.">
            <Slider label="Variación de tono" min={0} max={50} step={5} value={Math.round(s.soundPitch * 100)} onChange={(v) => s.updatePreferences({ soundPitch: v / 100 })} format={(n) => `±${n}%`} />
          </Row>
          <Row label="Efecto retro (lofi)" hint="Pasa las grabaciones por un reductor de bits, con un crujido de 8 bits.">
            <Toggle label="Efecto retro (lofi)" checked={s.soundLofi} onChange={(v) => s.updatePreferences({ soundLofi: v })} />
          </Row>
        </>
      )}
      <Row label="Sonido al terminar una tarea" hint="Avisa cuando un bot termina y entrega su respuesta, también en los canales.">
        <Toggle label="Sonido al terminar una tarea" checked={s.agentNotificationSound} onChange={(v) => s.updatePreferences({ agentNotificationSound: v })} />
      </Row>
      {s.agentNotificationSound && (
        <Row label="Sonido de tarea terminada">
          <div className="flex items-center gap-2">
            <Select value={s.completionSound} onChange={(e) => { s.updatePreferences({ completionSound: e.target.value }); previewCompletion(e.target.value); }} style={inputStyle} className={inputClass} aria-label="Sonido de tarea terminada" data-app-sound="none">
              <option value={SYNTH_SOUND}>Maquina</option>
              {SOUND_EFFECTS.map((effect) => <option key={effect.id} value={effect.id}>{effect.label}</option>)}
            </Select>
            <button type="button" className={smallButtonClass} onClick={() => previewCompletion(s.completionSound)} aria-label="Probar sonido de tarea terminada" data-app-sound="none">Probar</button>
          </div>
        </Row>
      )}
      <OsNotifyRow />
    </Group>
    </>
  );
};

/** Maquina's own sound or one of the recorded keys and clicks, with a button to hear it. */
const SoundPicker: React.FC<{ label: string; kind: "key" | "click"; value: string; onChange: (id: string) => void }> = ({ label, kind, value, onChange }) => (
  <div className="flex items-center gap-2">
    <Select value={value} onChange={(e) => { onChange(e.target.value); previewSound(e.target.value, kind); }} style={inputStyle} className={inputClass} aria-label={label} data-app-sound="none">
      <option value={SYNTH_SOUND}>Maquina (sintetizado)</option>
      {BUTTON_SOUND_GROUPS.map((group) => (
        <optgroup key={group.id} label={group.label}>
          {BUTTON_SOUNDS.filter((sound) => sound.group === group.id).map((sound) => <option key={sound.id} value={sound.id}>{sound.label}</option>)}
        </optgroup>
      ))}
    </Select>
    <button type="button" className={smallButtonClass} onClick={() => previewSound(value, kind)} aria-label={`Probar ${label.toLowerCase()}`} data-app-sound="none">Probar</button>
  </div>
);

/** Windows notifications for terminal agents (done, waiting for you, check failed, out of quota, budget). */
const OsNotifyRow: React.FC = () => {
  const mode = useAgentPilotStore((st) => st.osNotify);
  return (
    <Row label="Avisos de Windows de los agentes" hint="Cuando un agente de la terminal termina, te necesita o se queda sin cuota, también en las notificaciones de Windows.">
      <Select value={mode} onChange={(e) => useAgentPilotStore.getState().setOsNotify(e.target.value as OsNotifyMode)} style={inputStyle} className={inputClass} aria-label="Avisos de Windows de los agentes">
        {(Object.keys(OS_NOTIFY_LABEL) as OsNotifyMode[]).map((m) => <option key={m} value={m}>{OS_NOTIFY_LABEL[m]}</option>)}
      </Select>
    </Row>
  );
};

/* ============================================================================
   APARIENCIA: paleta, fondo y ventanas
   ============================================================================ */
const VisualStudioSection: React.FC = () => {
  const s = useSettingsStore();
  const mode = s.getResolvedMode();
  const themes = s.getAllThemes();
  const customIds = new Set(s.customThemes.map((theme) => theme.id));

  const bgFileRef = useRef<HTMLInputElement | null>(null);
  const themeFileRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const [urlInput, setUrlInput] = useState("");
  const [urlKind, setUrlKind] = useState<"auto" | "image" | "video">("auto");
  const [draggingOver, setDraggingOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const [themeEditor, setThemeEditor] = useState<{ source: Theme; editing: boolean } | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    // Esc closes only this menu, not the whole settings window
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);

  const openThemeBuilderFrom = (source: Theme, editing: boolean) => setThemeEditor({ source, editing });

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      await s.setWallpaperFromFile(files[0]);
    } finally {
      setUploading(false);
    }
  };

  const handleApplyUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    await s.setWallpaperFromUrl(urlInput.trim(), urlKind === "auto" ? undefined : urlKind);
    setUrlInput("");
  };

  const handleImportTheme = async (files: FileList | null) => {
    setImportError(null);
    if (!files || files.length === 0) return;
    try {
      const text = await files[0].text();
      const parsed = JSON.parse(text) as Theme;
      if (!parsed.id || !parsed.name || !parsed.variants) {
        setImportError("Archivo JSON inválido: faltan campos id, name o variants.");
        return;
      }
      s.addCustomTheme(parsed);
    } catch (err) {
      setImportError(`Error al importar paleta: ${String(err)}`);
    }
  };

  const handleExportCurrentTheme = () => {
    const active = s.getActiveTheme();
    const blob = new Blob([JSON.stringify(active, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${active.id}.maquina-theme.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const menuItem = (icon: React.ReactNode, label: string, run: () => void) => (
    <button
      type="button"
      role="menuitem"
      onClick={() => { setMenuOpen(false); run(); }}
      className="w-full flex items-center gap-2 h-7 px-2 rounded text-left text-xs cursor-pointer text-neutral-300 hover:bg-neutral-900 hover:text-white"
    >
      {icon}
      {label}
    </button>
  );

  const wallpaperFilter = `blur(${Math.min(s.backgroundBlur, 8)}px) brightness(${s.backgroundBrightness}%) saturate(${s.backgroundSaturation}%)`;

  return (
    <>
      <Group
        title="Paleta"
        description={s.uiStyle === "tui"
          ? t("TUI usa sus propios colores de interfaz. La paleta se aplica a la Terminal y a los demás estilos.")
          : t("{n} disponibles. Haz clic en una para aplicarla.", { n: themes.length })}
        actions={
          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen(!menuOpen)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="Más opciones de paleta"
              title="Más opciones de paleta"
              className={smallButtonClass}
              style={{ borderColor: "var(--border)" }}
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
            </button>
            {menuOpen && (
              <div role="menu" className="surface-enter menu-glass origin-top-right absolute right-0 top-8 z-20 w-52 rounded-xl border p-1.5 shadow-2xl" style={{ borderColor: "var(--border)" }}>
                {menuItem(<Plus className="w-3.5 h-3.5" />, "Crear paleta", () => openThemeBuilderFrom(s.getActiveTheme(), false))}
                {menuItem(<Upload className="w-3.5 h-3.5" />, "Importar JSON", () => themeFileRef.current?.click())}
                {menuItem(<Download className="w-3.5 h-3.5" />, "Exportar la actual", handleExportCurrentTheme)}
              </div>
            )}
            <input
              ref={themeFileRef}
              type="file"
              accept=".json,.maquina-theme,application/json"
              className="hidden"
              onChange={(e) => {
                handleImportTheme(e.target.files);
                e.target.value = "";
              }}
            />
          </div>
        }
      >
        {importError && (
          <Block>
            <p className="text-red-400">{importError}</p>
          </Block>
        )}

        {themeEditor && <ThemeEditor source={themeEditor.source} editing={themeEditor.editing} onClose={() => setThemeEditor(null)} />}

        <Block>
          <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(136px, 1fr))" }}>
            {themes.map((theme) => {
              const v = resolveThemeAppearance(theme, s.themePref === "soft" ? "soft" : mode);
              const c = v?.colors;
              const ansi = v?.terminal?.ansi || ["#000", "#e5534b", "#57ab5a", "#c69026", "#539bf5", "#b083f0"];
              const selected = s.themeId === theme.id;
              const isCustom = customIds.has(theme.id);
              return (
                <div
                  key={theme.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  onClick={() => s.setThemeId(theme.id)}
                  onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); s.setThemeId(theme.id); } }}
                  style={{ borderColor: selected ? "var(--ring)" : "var(--border)" }}
                  className={`group relative rounded-md border overflow-hidden cursor-pointer ${selected ? "ring-1" : "hover:opacity-90"}`}
                >
                  <div style={{ backgroundColor: c?.background || "#000" }} className="h-9 px-2 flex items-end gap-1 pb-1.5">
                    {ansi.slice(1, 7).map((col, idx) => (
                      <span key={idx} className="h-1.5 flex-1 rounded-full" style={{ backgroundColor: col }} />
                    ))}
                  </div>
                  <div className="h-7 px-2 flex items-center justify-between gap-1" style={{ backgroundColor: "var(--background)" }}>
                    <span data-no-i18n className="text-[11px] truncate">{theme.name}</span>
                    <span className="flex items-center gap-0.5 shrink-0">
                      {selected && <Check className="w-3 h-3 shrink-0" aria-label="Activa" />}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); openThemeBuilderFrom(theme, isCustom); }}
                          className="p-0.5 rounded opacity-70 hover:opacity-100"
                          title={isCustom ? "Editar paleta" : "Duplicar y editar"}
                          aria-label={isCustom ? "Editar paleta" : "Duplicar y editar"}
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        {isCustom && (
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); s.removeCustomTheme(theme.id); }}
                            className="p-0.5 rounded opacity-70 hover:opacity-100 hover:text-red-400"
                            title="Eliminar paleta"
                            aria-label="Eliminar paleta"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </Block>
      </Group>

      <Group
        title="Fondo"
        actions={
          s.wallpaperUrl ? (
            <button
              type="button"
              onClick={() => s.updatePreferences({ backgroundOpacity: 0.45, backgroundBlur: 0, backgroundBrightness: 100, backgroundSaturation: 100, backgroundFit: "cover" })}
              className={smallButtonClass}
              style={{ borderColor: "var(--border)" }}
            >
              <RotateCcw className="w-3 h-3" />
              Restablecer
            </button>
          ) : undefined
        }
      >
        <Row label="Imagen de fondo" hint="Imagen, GIF o video detrás del espacio de trabajo. También puedes arrastrarlo aquí." stacked>
          <div
            onDragOver={(e) => { e.preventDefault(); setDraggingOver(true); }}
            onDragLeave={() => setDraggingOver(false)}
            onDrop={(e) => { e.preventDefault(); setDraggingOver(false); void handleFilesSelected(e.dataTransfer.files); }}
            className="flex items-center gap-3"
          >
            <div
              style={{ borderColor: draggingOver ? "var(--primary)" : "var(--border)", backgroundColor: "var(--background)" }}
              className={`relative w-28 h-16 shrink-0 rounded-md overflow-hidden flex items-center justify-center border ${s.wallpaperUrl ? "" : "border-dashed"}`}
            >
              {s.wallpaperUrl ? (
                s.wallpaperKind === "video" ? (
                  <video src={s.wallpaperUrl} autoPlay loop muted playsInline style={{ opacity: s.backgroundOpacity, filter: wallpaperFilter, objectFit: s.backgroundFit }} className="absolute inset-0 w-full h-full" />
                ) : (
                  <img src={s.wallpaperUrl} alt="" style={{ opacity: s.backgroundOpacity, filter: wallpaperFilter, objectFit: s.backgroundFit }} className="absolute inset-0 w-full h-full" />
                )
              ) : (
                <Film className="w-5 h-5" style={{ color: "var(--muted-foreground)" }} />
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => bgFileRef.current?.click()} className={smallButtonClass} style={{ borderColor: "var(--border)" }}>
                  <Upload className="w-3 h-3" />
                  {uploading ? "Cargando…" : s.wallpaperUrl ? "Cambiar" : "Elegir archivo"}
                </button>
                {s.wallpaperUrl && (
                  <button type="button" onClick={() => s.clearWallpaper()} className={smallButtonClass} style={{ borderColor: "var(--border)" }}>
                    Quitar
                  </button>
                )}
                {s.wallpaperUrl && (
                  <span data-no-i18n className="text-[11px] truncate" style={{ color: "var(--muted-foreground)" }}>
                    {s.wallpaperName}
                    {s.wallpaperSize > 0 ? ` · ${formatFileSize(s.wallpaperSize)}` : ""}
                  </span>
                )}
              </div>
              <form onSubmit={handleApplyUrl} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="O pega una URL (.png, .gif, .mp4…)"
                  aria-label="URL del fondo"
                  style={inputStyle}
                  className={`${inputClass} flex-1 min-w-0 font-mono`}
                />
                <Select value={urlKind} onChange={(e) => setUrlKind(e.target.value as "auto" | "image" | "video")} style={inputStyle} className={inputClass} aria-label="Tipo de archivo">
                  <option value="auto">Auto</option>
                  <option value="image">Imagen</option>
                  <option value="video">Video</option>
                </Select>
                <button type="submit" disabled={!urlInput.trim()} className={smallButtonClass} style={{ borderColor: "var(--border)" }}>
                  Usar
                </button>
              </form>
            </div>
            <input
              ref={bgFileRef}
              type="file"
              accept="image/*,video/*,.gif,.mp4,.webm,.mov,.mkv,.avi,.webp,.avif,.apng,.svg"
              className="hidden"
              onChange={(e) => {
                void handleFilesSelected(e.target.files);
                e.target.value = "";
              }}
            />
          </div>
        </Row>

        {s.wallpaperUrl && (
          <>
            <Row label="Opacidad del fondo">
              <Slider label="Opacidad del fondo" value={s.backgroundOpacity} min={0.02} max={1} step={0.01} onChange={(v) => s.updatePreferences({ backgroundOpacity: v })} format={(v) => `${Math.round(v * 100)}%`} />
            </Row>
            <Row label="Desenfoque">
              <Slider label="Desenfoque" value={s.backgroundBlur} min={0} max={64} step={1} onChange={(v) => s.updatePreferences({ backgroundBlur: v })} format={(v) => `${v}px`} />
            </Row>
            <Row label="Brillo">
              <Slider label="Brillo" value={s.backgroundBrightness} min={20} max={200} step={5} onChange={(v) => s.updatePreferences({ backgroundBrightness: v })} format={(v) => `${v}%`} />
            </Row>
            <Row label="Saturación">
              <Slider label="Saturación" value={s.backgroundSaturation} min={0} max={200} step={5} onChange={(v) => s.updatePreferences({ backgroundSaturation: v })} format={(v) => `${v}%`} />
            </Row>
            <Row label="Ajuste">
              <Select
                value={s.backgroundFit}
                onChange={(e) => s.updatePreferences({ backgroundFit: e.target.value as WallpaperFitMode })}
                style={inputStyle}
                className={inputClass}
              >
                <option value="cover">Rellenar</option>
                <option value="contain">Completo</option>
                <option value="fill">Estirar</option>
                <option value="none">Tamaño original</option>
              </Select>
            </Row>
            {s.wallpaperKind === "video" && (
              <>
                <Row label="Sonido del video">
                  {!s.wallpaperMuted && (
                    <Slider label="Volumen" value={s.wallpaperVolume} min={0} max={1} step={0.05} onChange={(v) => s.updatePreferences({ wallpaperVolume: v })} format={(v) => `${Math.round(v * 100)}%`} />
                  )}
                  <button
                    type="button"
                    onClick={() => s.updatePreferences({ wallpaperMuted: !s.wallpaperMuted })}
                    className={smallButtonClass}
                    style={{ borderColor: "var(--border)" }}
                    aria-label={s.wallpaperMuted ? "Activar sonido" : "Silenciar"}
                    title={s.wallpaperMuted ? "Activar sonido" : "Silenciar"}
                  >
                    {s.wallpaperMuted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                  </button>
                </Row>
                <Row label="Velocidad del video">
                  <Choice
                    value={s.wallpaperPlaybackRate}
                    onChange={(v) => s.updatePreferences({ wallpaperPlaybackRate: v })}
                    options={[0.25, 0.5, 1, 1.5, 2].map((rate) => ({ value: rate, label: `${rate}x`, noI18n: true }))}
                  />
                </Row>
              </>
            )}
          </>
        )}
      </Group>

      <Group title="Ventanas">
        <TerminalOpacitySetting />
        <Row label="Opacidad de las ventanas" hint="Deja ver el fondo a través de las ventanas del pizarrón.">
          <Slider label="Opacidad de las ventanas" value={s.widgetOpacity} min={0.05} max={1} step={0.05} onChange={(v) => s.updatePreferences({ widgetOpacity: v })} format={(v) => `${Math.round(v * 100)}%`} />
        </Row>
        <Row label="Cuadrícula del pizarrón" hint="Puntos de guía en el fondo del pizarrón.">
          <Toggle label="Cuadrícula del pizarrón" checked={s.showCanvasGrid} onChange={(v) => s.updatePreferences({ showCanvasGrid: v })} />
        </Row>
      </Group>
    </>
  );
};

/* ============================================================================
   TERMINAL
   ============================================================================ */
const TerminalOpacitySetting: React.FC = () => {
  const opacity = useSettingsStore((s) => s.terminalOpacity);
  const update = useSettingsStore((s) => s.updatePreferences);
  return (
    <Row label="Opacidad del modo Terminal" hint="Controla cuánto se ve el fondo personalizado a través de la terminal y del panel izquierdo. 0%: transparente; 100%: opaco.">
      <Slider label="Opacidad del modo Terminal" value={opacity} min={0} max={1} step={0.05} onChange={(v) => update({ terminalOpacity: v })} format={(v) => `${Math.round(v * 100)}%`} />
    </Row>
  );
};

const TERMINAL_AI_SEARCH_TARGETS = new Set([
  "Detección y botones en la terminal",
  "Modo de respuesta",
  "Instrucciones personalizadas",
]);

const TerminalStudioSection: React.FC<{ focusTarget?: string | null; onOpenApiProviders?: () => void }> = ({ focusTarget, onOpenApiProviders }) => {
  const s = useSettingsStore();
  const [terminalTab, setTerminalTab] = useState<"general" | "ai" | "memory">(
    s.activeSettingsTab === "terminalAi" ? "ai" : s.activeSettingsTab === "terminalMemory" ? "memory" : "general"
  );
  useEffect(() => {
    if (s.activeSettingsTab === "terminalAi") setTerminalTab("ai");
    else if (s.activeSettingsTab === "terminalMemory") setTerminalTab("memory");
    else if (s.activeSettingsTab === "terminal") setTerminalTab("general");
  }, [s.activeSettingsTab]);
  useEffect(() => {
    if (focusTarget && TERMINAL_AI_SEARCH_TARGETS.has(focusTarget)) setTerminalTab("ai");
  }, [focusTarget]);
  const [fontSizeInput, setFontSizeInput] = useState(String(s.terminalFontSize));
  const [customFontSize, setCustomFontSize] = useState(false);
  useEffect(() => { setFontSizeInput(String(s.terminalFontSize)); }, [s.terminalFontSize]);
  const fontSizes = [...new Set([...TERMINAL_FONT_SIZES, s.terminalFontSize])].sort((a, b) => a - b);
  const effectiveFont = resolveEffectiveTerminalFont(s.terminalFontFamily, s.terminalFontFeatures);
  const variantSpec = effectiveFont.fontKey ? TERMINAL_FONT_VARIANT_SPECS[effectiveFont.fontKey] : null;
  const applyFontSize = (size: number) => {
    // An explicit global size also replaces zoom saved on individual surfaces,
    // including terminals in tabs/workspaces that are not currently mounted.
    useWorkspaceStore.getState().resetTerminalFontSizes();
    useTerminalViewStore.getState().resetTerminalFontSizes();
    s.updatePreferences({ terminalFontSize: size });
  };
  const newlineShortcut = SHORTCUT_DEFS.find((def) => def.id === "terminalNewline")!;

  return (
    <>
      <Choice<"general" | "ai" | "memory">
        value={terminalTab}
        onChange={(next) => {
          setTerminalTab(next);
          s.setActiveSettingsTab(next === "ai" ? "terminalAi" : next === "memory" ? "terminalMemory" : "terminal");
        }}
        options={[
          { value: "general", label: t("Apariencia y sesiones") },
          { value: "ai", label: t("AI Doctor") },
          { value: "memory", label: t("Memoria") },
        ]}
      />
      {terminalTab === "ai" ? (
        <TerminalAiSection onOpenApiProviders={onOpenApiProviders} />
      ) : terminalTab === "memory" ? (
        <MemoryCleanerSection />
      ) : (
        <>
      <div
        style={{
          backgroundColor: "var(--card)",
          borderColor: "var(--border)",
          boxShadow: "0 10px 24px -12px rgba(0, 0, 0, 0.45)",
          fontFamily: effectiveFont.effectiveFontFamily,
          fontFeatureSettings: effectiveFont.featureSettings ?? "normal",
          fontSize: `${s.terminalFontSize}px`,
          fontWeight: s.terminalFontWeight,
          letterSpacing: `${s.terminalLetterSpacing}px`,
        }}
        className="sticky top-0 z-10 px-4 py-3 rounded-lg border leading-relaxed"
        aria-label="Vista previa de la terminal"
      >
        <div className="flex items-center gap-1">
          <span>PS C:\proyectos\web&gt;</span>
          <span style={{ color: "var(--muted-foreground)" }}>cargo run --release</span>
          <span
            style={{ backgroundColor: "var(--foreground)" }}
            className={`inline-block ml-0.5 ${s.terminalCursorBlink ? "animate-pulse" : ""} ${
              s.terminalCursorStyle === "block" ? "w-2.5 h-4" : s.terminalCursorStyle === "underline" ? "w-2.5 h-0.5 self-end" : "w-0.5 h-4"
            }`}
          />
        </div>
        {variantSpec && (
          <div
            data-no-i18n=""
            className="mt-1.5 pt-1.5 border-t opacity-85"
            style={{ borderColor: "color-mix(in srgb, var(--border) 60%, transparent)", color: "var(--muted-foreground)" }}
          >
            {variantSpec.previewSample}
          </div>
        )}
      </div>

      <Group title="Texto y cursor">
        <Row label="Fuente" hint="Elige una fuente o escribe una personalizada.">
          <Select
            value={TERMINAL_FONTS.some((font) => font.value === s.terminalFontFamily) ? s.terminalFontFamily : "custom"}
            onChange={(e) => s.updatePreferences({ terminalFontFamily: e.target.value === "custom" ? "monospace" : e.target.value })}
            aria-label="Fuente"
            style={inputStyle}
            className={inputClass}
          >
            {TERMINAL_FONTS.map((font) => <option key={font.value} value={font.value}>{font.label}</option>)}
            <option value="custom">Personalizada</option>
          </Select>
          {!TERMINAL_FONTS.some((font) => font.value === s.terminalFontFamily) && (
            <input type="text" value={s.terminalFontFamily} onChange={(e) => s.updatePreferences({ terminalFontFamily: e.target.value })} aria-label="Fuente personalizada" style={inputStyle} className={`${inputClass} w-52 font-mono`} />
          )}
        </Row>
        <TerminalFontVariantsPanel />
        <Row label="Tamaño y grosor">
          <Select value={customFontSize ? "custom" : s.terminalFontSize}
            onChange={(e) => {
              const custom = e.target.value === "custom";
              setCustomFontSize(custom);
              if (!custom) applyFontSize(Number(e.target.value));
            }} style={inputStyle} className={inputClass} aria-label="Tamaño">
            {fontSizes.map((size) => <option key={size} value={size}>{`${size}px`}</option>)}
            <option value="custom">Personalizado</option>
          </Select>
          {customFontSize && <label className="inline-flex items-center gap-2">
            <input type="number" min={9} step={1} value={fontSizeInput} autoFocus
              onChange={(e) => {
                setFontSizeInput(e.target.value);
                const size = e.target.valueAsNumber;
                if (Number.isFinite(size) && size >= 9) applyFontSize(size);
              }}
              onBlur={() => { setFontSizeInput(String(s.terminalFontSize)); setCustomFontSize(false); }}
              onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
              style={inputStyle} className={`${inputClass} w-24`} aria-label={t("Tamaño personalizado")} />
            <span className="text-xs text-[var(--muted-foreground)]">px</span>
          </label>}
          <Select value={s.terminalFontWeight} onChange={(e) => s.updatePreferences({ terminalFontWeight: e.target.value as TerminalFontWeight })} style={inputStyle} className={inputClass} aria-label="Grosor">
            <option value="normal">Normal</option>
            <option value="500">Medio</option>
            <option value="600">Seminegrita</option>
            <option value="bold">Negrita</option>
          </Select>
        </Row>
        <Row label="Espaciado de letras">
          <Select value={s.terminalLetterSpacing} onChange={(e) => s.updatePreferences({ terminalLetterSpacing: Number(e.target.value) })} style={inputStyle} className={inputClass}>
            {LETTER_SPACINGS.map((ls) => (
              <option key={ls} value={ls}>{`${ls}px`}</option>
            ))}
          </Select>
        </Row>
        <Row label="Cursor" hint="Forma y parpadeo.">
          <Choice<TerminalCursorStyle>
            value={s.terminalCursorStyle}
            onChange={(v) => s.updatePreferences({ terminalCursorStyle: v })}
            options={[
              { value: "bar", label: "Barra" },
              { value: "block", label: "Bloque" },
              { value: "underline", label: "Guion" },
            ]}
          />
          <Toggle label="Parpadeo del cursor" checked={s.terminalCursorBlink} onChange={(v) => s.updatePreferences({ terminalCursorBlink: v })} />
        </Row>
        <Row label="Renderizado" hint="La GPU dibuja el texto mucho más rápido; «Compatibilidad» solo es útil si algo se ve mal.">
          <Select value={s.terminalRenderer} onChange={(e) => s.updatePreferences({ terminalRenderer: e.target.value as "auto" | "webgl" | "dom" })} style={inputStyle} className={inputClass}>
            <option value="auto">Automático (GPU)</option>
            <option value="webgl">GPU (WebGL)</option>
            <option value="dom">Compatibilidad (DOM)</option>
          </Select>
        </Row>
      </Group>

      <Group title="Fondo de la terminal">
        <TerminalOpacitySetting />
      </Group>

      <Group title="Shell">
        <Row label="Shell predeterminado" hint="Con la que se abre cada terminal nueva.">
          <Select
            value={s.terminalDefaultShell}
            onChange={(e) => s.updatePreferences({ terminalDefaultShell: e.target.value as "powershell" | "cmd" | "git-bash" | "wsl" })}
            style={inputStyle}
            className={inputClass}
          >
            <option value="powershell">PowerShell</option>
            <option value="wsl">WSL (Linux)</option>
            <option value="git-bash">Git Bash</option>
            <option value="cmd">CMD</option>
          </Select>
        </Row>
        <Row label="Historial de líneas" hint="Cuántas líneas puedes subir con la rueda.">
          <Select value={s.terminalScrollback} onChange={(e) => s.updatePreferences({ terminalScrollback: Number(e.target.value) })} style={inputStyle} className={inputClass}>
            {SCROLLBACK_PRESETS.map((n) => (
              <option key={n} value={n}>{`${n.toLocaleString()} líneas`}</option>
            ))}
          </Select>
        </Row>
        <Row label="Preguntar antes de cerrar pestañas y paneles" hint="En la sección Terminal. «No volver a preguntar» en ese aviso lo desactiva; actívalo aquí para que vuelva a preguntar.">
          <Toggle label="Preguntar antes de cerrar pestañas y paneles" checked={s.confirmCloseTerminalSession} onChange={(v) => s.updatePreferences({ confirmCloseTerminalSession: v })} />
        </Row>
        <Row label="Confirmar al cerrar una terminal en uso" hint="En los widgets de terminal de Espacios.">
          <Toggle label="Confirmar al cerrar una terminal en uso" checked={s.confirmCloseRunningTerminal} onChange={(v) => s.updatePreferences({ confirmCloseRunningTerminal: v })} />
        </Row>
        <Row label="Avisar con una notificación de Windows" hint="Cuando una terminal en segundo plano termina, llama tu atención o espera una respuesta.">
          <Toggle label="Avisar con una notificación de Windows" checked={s.notifyTerminals} onChange={(v) => s.updatePreferences({ notifyTerminals: v })} />
        </Row>
      </Group>

      <Group title="Atajos" description="Elige cómo insertar una nueva línea en programas de terminal compatibles.">
        <Block><ShortcutRow def={newlineShortcut} /></Block>
      </Group>

      <Group title="Sesiones">
        <PersistentTerminalsRows />
      </Group>
        </>
      )}
    </>
  );
};

/* ============================================================================
   IA
   ============================================================================ */
const AiStudioSection = AiIntegrationsSection;

/* ============================================================================
   ARCHIVOS
   ============================================================================ */
const WorkspaceFilesSection: React.FC = () => {
  const s = useSettingsStore();

  return (
    <>
      <Group title="Explorador">
        <Row label="Mostrar archivos ocultos" hint="Archivos que empiezan por punto (.env, .gitignore).">
          <Toggle label="Mostrar archivos ocultos" checked={s.showHiddenFiles} onChange={(v) => s.updatePreferences({ showHiddenFiles: v })} />
        </Row>
        <Row label="Indicadores de Git" hint="Resalta los archivos modificados en el árbol.">
          <Toggle label="Indicadores de Git" checked={s.explorerGitDecorations} onChange={(v) => s.updatePreferences({ explorerGitDecorations: v })} />
        </Row>
      </Group>

      <Group title="Editor">
        <Row label="Tamaño de fuente del editor">
          <Select value={s.editorFontSize} onChange={(e) => s.updatePreferences({ editorFontSize: Number(e.target.value) })} style={inputStyle} className={inputClass}>
            {EDITOR_FONT_SIZES.map((sz) => (
              <option key={sz} value={sz}>{`${sz}px`}</option>
            ))}
          </Select>
        </Row>
        <Row label="Ajuste de línea" hint="Las líneas largas continúan debajo en vez de salirse.">
          <Toggle label="Ajuste de línea" checked={s.editorWordWrap} onChange={(v) => s.updatePreferences({ editorWordWrap: v })} />
        </Row>
        <Row label="Autoguardado">
          <Toggle label="Autoguardado" checked={s.editorAutoSave} onChange={(v) => s.updatePreferences({ editorAutoSave: v })} />
        </Row>
      </Group>
    </>
  );
};

/* ============================================================================
   ATAJOS, CONEXIONES Y SISTEMA
   ============================================================================ */
const ShortcutsSection: React.FC = () => (
  <Group title="Atajos de teclado" description="Pulsa un atajo para cambiarlo. Retroceso lo quita y Esc cancela.">
    <Block>
      <ShortcutsEditor />
    </Block>
  </Group>
);

const ConnectionsSection: React.FC = () => (
  <>
    <MobileConnectionSection />
    <RemoteGroup />
    <McpGroup />
  </>
);

const SystemSection: React.FC = () => (
  <>
    <Group title="Rendimiento" description="Consumo de CPU y memoria de Maquina, en vivo.">
      <Block>
        <PerformanceCard />
      </Block>
    </Group>
    <Group title="Acerca de">
      <Row label="Versión" hint="Terminales, archivos, navegador, Git y agentes de IA en un pizarrón infinito o en mosaico.">
        <span className="font-mono tabular-nums" style={{ color: "var(--muted-foreground)" }}>0.1.0</span>
      </Row>
    </Group>
  </>
);

/* ============================================================================
   NAVEGADOR: extensiones de Chromium (uBlock Origin, Dark Reader…)
   ============================================================================ */
const BrowserExtensionsSection: React.FC = () => {
  const [extensions, setExtensions] = useState<BrowserExtensionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sourceInput, setSourceInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [installing, setInstalling] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "ok" | "err"; msg: string } | null>(null);

  const refreshExtensions = async () => {
    setLoading(true);
    try {
      setExtensions(await listBrowserExtensions());
    } catch (e) {
      setFeedback({ type: "err", msg: String(e) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refreshExtensions();
  }, []);

  const handleToggle = async (ext: BrowserExtensionInfo) => {
    setBusyId(ext.id);
    setFeedback(null);
    try {
      setExtensions(await toggleBrowserExtension(ext.id, !ext.enabled));
    } catch (e) {
      setFeedback({ type: "err", msg: String(e) });
    } finally {
      setBusyId(null);
    }
  };

  const handleInstall = async () => {
    const src = sourceInput.trim();
    if (!src) return;
    setInstalling(true);
    setFeedback(null);
    try {
      setExtensions(await installBrowserExtension(src, nameInput.trim() || undefined));
      setSourceInput("");
      setNameInput("");
      setFeedback({ type: "ok", msg: "Extensión instalada y activada." });
    } catch (e) {
      setFeedback({ type: "err", msg: String(e) });
    } finally {
      setInstalling(false);
    }
  };

  const handleRemove = async (ext: BrowserExtensionInfo) => {
    setBusyId(ext.id);
    setFeedback(null);
    try {
      setExtensions(await removeBrowserExtension(ext.id));
      setFeedback({ type: "ok", msg: t("Extensión «{name}» eliminada.", { name: ext.name }) });
    } catch (e) {
      setFeedback({ type: "err", msg: String(e) });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <Group
        title="Extensiones instaladas"
        description="uBlock Origin y Dark Reader vienen incluidas."
        actions={<span className="text-[11px] tabular-nums" style={{ color: "var(--muted-foreground)" }}>{t("{n} activas", { n: extensions.filter((e) => e.enabled).length })}</span>}
      >
        {feedback && (
          <Block className="flex items-center justify-between gap-2">
            <span className={feedback.type === "ok" ? "text-emerald-400" : "text-red-400"}>{feedback.msg}</span>
            <button type="button" onClick={() => setFeedback(null)} aria-label="Descartar" className="cursor-pointer" style={{ color: "var(--muted-foreground)" }}>
              <X className="w-3.5 h-3.5" />
            </button>
          </Block>
        )}
        {loading ? (
          <Block><span style={{ color: "var(--muted-foreground)" }}>Cargando extensiones…</span></Block>
        ) : (
          extensions.map((ext) => (
            <Row
              key={ext.id}
              label={ext.name}
              icon={<Puzzle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--muted-foreground)" }} />}
              hint={`v${ext.version} · ${ext.builtin ? "Incluida" : "Añadida"}${ext.description ? ` · ${ext.description}` : ""}`}
            >
              {!ext.builtin && (
                <button
                  type="button"
                  disabled={busyId === ext.id}
                  onClick={() => handleRemove(ext)}
                  className="p-1 rounded-md text-red-400 hover:bg-red-500/15 cursor-pointer disabled:opacity-40"
                  title="Eliminar extensión"
                  aria-label={`Eliminar ${ext.name}`}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
              <Toggle label={ext.name} checked={ext.enabled} disabled={busyId === ext.id} onChange={() => handleToggle(ext)} />
            </Row>
          ))
        )}
      </Group>

      <Group title="Añadir extensión" description="Desde una carpeta con manifest.json, un archivo .zip o una URL .zip.">
        <Row label="Origen" stacked>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleInstall();
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              type="text"
              value={sourceInput}
              onChange={(e) => setSourceInput(e.target.value)}
              placeholder="Carpeta, archivo .zip o https://…/*.zip"
              aria-label="Carpeta, archivo .zip o URL"
              style={inputStyle}
              className={`${inputClass} flex-[2] min-w-48 font-mono`}
            />
            <input
              type="text"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              placeholder="Nombre (opcional)"
              aria-label="Nombre (opcional)"
              style={inputStyle}
              className={`${inputClass} flex-1 min-w-32`}
            />
            <button
              type="submit"
              disabled={installing || !sourceInput.trim()}
              style={{ backgroundColor: "var(--primary)", color: "var(--primary-foreground)", borderColor: "var(--primary)" }}
              className={smallButtonClass}
            >
              <Plus className="w-3.5 h-3.5" />
              {installing ? "Instalando…" : "Añadir"}
            </button>
          </form>
        </Row>
      </Group>
    </>
  );
};
