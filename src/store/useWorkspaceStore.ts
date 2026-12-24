import { create } from "zustand";
import {
  CanvasViewport,
  LayoutMode,
  NodeAccentColor,
  NodeConnection,
  TilingPreset,
  WidgetConfig,
  WidgetType,
  Workspace,
  WorkspaceIconId,
  WorkspaceNode,
} from "../types/workspace";

import { killPtySession, detachWorkspaceWindow, reattachWorkspaceWindow, listDetachedWorkspaceWindows, uxplayStop } from "../lib/tauriBridge";
import { androidStop } from "../lib/screenMirrorApi";
import { androidAppsClose } from "../lib/androidAppsApi";
import { closeAppImage } from "../lib/appImageCanvas";
import { paneIds, useTerminalViewStore } from "./useTerminalViewStore";
import { useTerminalAgentStore } from "./useTerminalAgentStore";
import { IS_LINUX } from "../lib/platform";
import { homeFolder } from "../lib/homeFolder";

/** Linux/Omarchy: D:\web2\maquina, guardado desde Windows, es el mismo disco montado en /run/media/jcmb/LAB */
const LINUX_ROOT = "/run/media/jcmb/LAB/WEB2/maquina";
import { useViewStore } from "./useViewStore";
import { useSettingsStore } from "./useSettingsStore";
import { defaultChatConfig } from "../lib/aiProviders";
import { findFreeCanvasSpot } from "../lib/canvasPlacement";
import { kindForView, separateWorkspaceKinds, workspaceKind } from "../lib/workspaceKinds";
import type { WorkspaceKind } from "../types/workspace";
import { normalizeWorkspaceIconColor } from "../lib/workspaceIconColor";
import { sanitizeWorkspaceIconId } from "../lib/customWorkspaceIcons";
import { removeWorkspaceView, saveWorkspaceView, setWorkspaceViewMembership, switchWorkspaceView, workspaceViewNodes } from "../lib/workspaceViews";
import { BUILTIN_WORKSPACE_TEMPLATES, captureWorkspaceTemplate, instantiateWorkspaceTemplate, type WorkspaceTemplate } from "../lib/workspaceTemplates";
import { matchingCanvasWorkspace, matchingTerminalWorkspace, sameWorkspaceFolder } from "../lib/workspaceProjectLink";

const STORAGE_KEY = "maquina_spatial_workspaces_v1";
const ACTIVE_BY_KIND_KEY = "maquina_active_workspace_by_kind_v1";
const TEMPLATES_KEY = "maquina_workspace_templates_v1";

function loadWorkspaceTemplates(): WorkspaceTemplate[] {
  try {
    const templates = JSON.parse(localStorage.getItem(TEMPLATES_KEY) ?? "[]");
    return Array.isArray(templates) ? templates : [];
  } catch {
    return [];
  }
}

function loadActiveByKind(): Partial<Record<WorkspaceKind, string>> {
  try {
    const parsed = JSON.parse(localStorage.getItem(ACTIVE_BY_KIND_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveActiveByKind(value: Partial<Record<WorkspaceKind, string>>) {
  try {
    localStorage.setItem(ACTIVE_BY_KIND_KEY, JSON.stringify(value));
  } catch {}
}

const isDetachedWindowLocation = () =>
  typeof window !== "undefined" && new URLSearchParams(window.location.search).has("workspace");
const DETACHED_WORKSPACES_KEY = "maquina_detached_workspaces_v1";

function loadDetachedWorkspaceIds(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(DETACHED_WORKSPACES_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveDetachedWorkspaceIds(ids: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(DETACHED_WORKSPACES_KEY, JSON.stringify(ids));
  } catch {}
}
const MAX_PERSISTED_CHAT_TURNS = 200;

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 7)}`;
}

/** PTY sessions outlive their widgets (layout/workspace switches), so closing a node must end its shell. */
function killTerminalSessions(nodes: WorkspaceNode[]) {
  for (const n of nodes) {
    if (n.type === "terminal") {
      killPtySession(n.id).catch(() => {});
      // its widget is gone before the exit event: end the agent shown for it (island, navigator, toasts)
      useTerminalAgentStore.getState().end(n.id);
    }
  }
}

function closeMirrorSessions(nodes: WorkspaceNode[]) {
  for (const node of nodes) {
    if (node.type === "android") void androidAppsClose(node.id).catch(() => {});
    if (node.type === "appimage") void closeAppImage(node.id).catch(() => {});
    if (node.type !== "airplay") continue;
    void androidStop(node.id).catch(() => {});
    void uxplayStop(node.id).catch(() => {});
  }
}

const DEFAULT_MERMAID = `flowchart LR
  subgraph User["Maquina Spatial Canvas"]
    Term["Terminales PTY"]
    Files["Gestor de Archivos"]
    Git["Control Git & Worktrees"]
    Browser["Localhost & Web"]
  end
  subgraph Agents["Orquestador Multi-Agente"]
    CLI["Claude / Gemini / Codex CLI"]
    LocalLLM["Ollama / OpenRouter API"]
  end
  Term -->|"Output Context"| CLI
  Files -->|"AST / Code"| LocalLLM
  CLI -->|"Auto Patch"| Git
  Git -->|"Hot Reload"| Browser`;

function createDefaultNodes(rootPath: string): WorkspaceNode[] {
  return [
    {
      id: "node-term-main",
      type: "terminal",
      title: "Terminal",
      x: 40,
      y: 40,
      width: 640,
      height: 410,
      zIndex: 10,
      accent: "cyan",
      config: {
        shell: "powershell",
        cwd: rootPath,
      },
    },
    {
      id: "node-files-main",
      type: "files",
      title: "Archivos",
      x: 705,
      y: 40,
      width: 560,
      height: 410,
      zIndex: 11,
      accent: "sky",
      config: {
        currentPath: rootPath,
      },
    },
    {
      id: "node-ai-main",
      type: "ai-agent",
      title: "Agentes",
      x: 1290,
      y: 40,
      width: 560,
      height: 450,
      zIndex: 12,
      accent: "violet",
      config: {
        agentMode: "cli",
        cliTool: "claude",
        apiProvider: "ollama",
        apiEndpoint: "http://localhost:11434/v1/chat/completions",
        apiModel: "qwen2.5-coder:7b",
        systemPrompt:
          "Eres el agente de arquitectura integrado en Maquina. Ayudas a programar, depurar terminales, analizar diffs de Git y diseñar diagramas de flujo.",
        chatHistory: [
          {
            id: "welcome-1",
            role: "assistant",
            content:
              "Hola. Elige un modelo en los ajustes de esta ventana y escríbeme. Puedo leer la salida de tus terminales o el estado de Git si los añades como contexto.",
            timestamp: "Ahora",
          },
        ],
      },
    },
    {
      id: "node-git-main",
      type: "git",
      title: "Git",
      x: 40,
      y: 475,
      width: 640,
      height: 420,
      zIndex: 13,
      accent: "emerald",
      config: {
        repoPath: rootPath,
      },
    },
    {
      id: "node-browser-main",
      type: "browser",
      title: "Navegador",
      x: 705,
      y: 475,
      width: 560,
      height: 420,
      zIndex: 14,
      accent: "amber",
      config: {
        viewportMode: "desktop",
      },
    },
    {
      id: "node-flow-main",
      type: "flowchart",
      title: "Diagrama",
      x: 1290,
      y: 515,
      width: 560,
      height: 380,
      zIndex: 15,
      accent: "rose",
      config: {
        diagramMode: "visual",
        mermaidCode: DEFAULT_MERMAID,
        flowBoxes: [
          {
            id: "b1",
            label: "Frontend React 19",
            kind: "start",
            x: 30,
            y: 45,
            color: "#06b6d4",
          },
          {
            id: "b2",
            label: "Tauri v2 IPC Bridge",
            kind: "process",
            x: 225,
            y: 45,
            color: "#8b5cf6",
          },
          {
            id: "b3",
            label: "Native PTY & Git",
            kind: "database",
            x: 225,
            y: 165,
            color: "#10b981",
          },
          {
            id: "b4",
            label: "Multi-Agentes IA",
            kind: "agent",
            x: 30,
            y: 165,
            color: "#f43f5e",
          },
        ],
        flowEdges: [
          { id: "e1", from: "b1", to: "b2", label: "invoke()" },
          { id: "e2", from: "b2", to: "b3", label: "Rust" },
          { id: "e3", from: "b4", to: "b1", label: "Context" },
          { id: "e4", from: "b3", to: "b4", label: "Salida" },
        ],
      },
    },
  ];
}

/** The first projects open in the folder of whoever uses the computer (main.tsx learns it before this loads) */
const DEFAULT_ROOT = homeFolder();

const DEFAULT_WORKSPACES: Workspace[] = [
  {
    id: "ws-t3r-core",
    name: "Maquina Core",
    kind: "spaces",
    badge: "CORE",
    rootPath: DEFAULT_ROOT,
    layoutMode: "canvas",
    tilingPreset: "grid-2x2",
    viewport: { x: 20, y: 12, zoom: 0.82 },
    nodes: createDefaultNodes(DEFAULT_ROOT),
    connections: [
      {
        id: "conn-1",
        fromNodeId: "node-term-main",
        toNodeId: "node-ai-main",
        label: "Salida a IA",
      },
      {
        id: "conn-2",
        fromNodeId: "node-files-main",
        toNodeId: "node-git-main",
        label: "Archivos",
      },
    ],
    createdAt: Date.now(),
  },
  {
    id: "ws-multi-agent-lab",
    name: "Laboratorio",
    kind: "spaces",
    badge: "AI LAB",
    rootPath: DEFAULT_ROOT,
    layoutMode: "tiling",
    tilingPreset: "ide-3pane",
    viewport: { x: 40, y: 40, zoom: 0.9 },
    nodes: [
      {
        id: "lab-term-1",
        type: "terminal",
        title: "Servidor",
        x: 40,
        y: 40,
        width: 600,
        height: 420,
        zIndex: 10,
        accent: "cyan",
        config: { shell: "powershell", cwd: DEFAULT_ROOT },
      },
      {
        id: "lab-ai-1",
        type: "ai-agent",
        title: "Agente",
        x: 660,
        y: 40,
        width: 600,
        height: 420,
        zIndex: 11,
        accent: "violet",
        config: {
          agentMode: "api",
          apiProvider: "ollama",
          apiEndpoint: "http://localhost:11434/v1/chat/completions",
          apiModel: "deepseek-r1:8b",
          chatHistory: [
            {
              id: "lab-msg-1",
              role: "assistant",
              content:
                "Listo en modo **Mosaico IDE 3-Paneles**. Puedes alternar entre **Pizarrón Infinito** y **Mosaico** arriba en cualquier momento.",
              timestamp: "Ahora",
            },
          ],
        },
      },
      {
        id: "lab-notes-1",
        type: "notes",
        title: "Notas",
        x: 40,
        y: 480,
        width: 600,
        height: 380,
        zIndex: 12,
        accent: "emerald",
        config: {},
      },
    ],
    connections: [],
    createdAt: Date.now() + 1,
  },
];

function isWorkspaceShape(value: unknown): value is Workspace {
  const ws = value as Partial<Workspace> | null;
  return (
    !!ws &&
    typeof ws.id === "string" &&
    typeof ws.name === "string" &&
    Array.isArray(ws.nodes)
  );
}

/** Persisted data may come from older versions or be hand-edited: fill whatever a render would crash on. */
const LEGACY_TITLES: Record<string, string> = {
  "Terminal Principal (PowerShell PTY)": "Terminal",
  "Terminal (PowerShell PTY)": "Terminal",
  "Terminal PTY": "Terminal",
  "Explorador & Editor Rápido": "Archivos",
  "Gestor de Archivos": "Archivos",
  "Orquestador de Agentes IA": "Agentes",
  "Git Control, Diff & Worktrees": "Git",
  "Control Git & Worktrees": "Git",
  "Navegador Web & Escáner Localhost": "Navegador",
  "Navegador & Localhost": "Navegador",
  "Pizarrón de Diagramas de Flujo": "Diagrama",
  "Diagrama de Flujo": "Diagrama",
  "Notas & Snippets Rápidos": "Notas",
  "Terminal Server / Watcher": "Servidor",
  "Agente #1 — Arquitecto Principal": "Agente",
  "Runbook & Snippets Ejecutables": "Notas",
};

/** Older builds opened new browsers on this app's own dev server (localhost:1420) or a demo site: start blank instead. */
function stripLegacyBrowserUrl(type: string, config: WidgetConfig): WidgetConfig {
  if (type !== "browser" || !config.url) return config;
  const legacy = /^https?:\/\/localhost:1420\/?$/i.test(config.url);
  if (!legacy) return config;
  const { url: _legacy, ...rest } = config;
  return rest;
}

function sanitizeWorkspace(ws: Workspace): Workspace {
  return {
    ...ws,
    icon: sanitizeWorkspaceIconId(ws.icon),
    iconColor: normalizeWorkspaceIconColor(ws.iconColor),
    name: ws.name === "Laboratorio Multi-Agente & DevOps" ? "Laboratorio" : ws.name,
    rootPath: typeof ws.rootPath === "string" ? ws.rootPath : "",
    layoutMode: ws.layoutMode === "tiling" ? "tiling" : "canvas",
    tilingPreset: ws.tilingPreset || "grid-2x2",
    viewport: {
      x: Number.isFinite(ws.viewport?.x) ? ws.viewport.x : 20,
      y: Number.isFinite(ws.viewport?.y) ? ws.viewport.y : 20,
      zoom: Number.isFinite(ws.viewport?.zoom) ? ws.viewport.zoom : 1,
    },
    nodes: ws.nodes
      .filter((n) => n && typeof n.id === "string" && n.type in WIDGET_DEFAULTS)
      .map((n) => ({
        ...n,
        title: n.type === "airplay"
          ? (typeof n.title === "string" ? n.title.replace(/^(?:iPhone AirPlay|Duplicar iPhone)(?= #\d+$|$)/, "Duplicar pantalla") : "Duplicar pantalla")
          : LEGACY_TITLES[n.title] ?? n.title,
        config: stripLegacyBrowserUrl(n.type, n.config || {}),
      })),
    connections: Array.isArray(ws.connections) ? ws.connections : [],
  };
}

function loadInitialWorkspaces(): Workspace[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      // Automatically migrate legacy D:\web2\T3R paths to D:\web2\maquina
      const migratedRaw = raw.replace(/D:\\\\web2\\\\T3R/gi, "D:\\\\web2\\\\maquina");
      // On Linux the Windows project folder (D:\web2\maquina, any case) is the LAB disk's mount point
      const linuxRaw = IS_LINUX ? migratedRaw.replace(/D:\\\\web2\\\\maquina/gi, LINUX_ROOT) : migratedRaw;
      if (linuxRaw !== raw) {
        localStorage.setItem(STORAGE_KEY, linuxRaw);
      }
      const parsed = JSON.parse(linuxRaw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(isWorkspaceShape).map(sanitizeWorkspace);
        if (valid.length > 0) {
          return valid;
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_WORKSPACES;
}

/** Splits pre-kind data into Espacios and Terminal lists and moves terminal tabs to their twin. */
function loadSeparatedWorkspaces(): Workspace[] {
  const loaded = loadInitialWorkspaces();
  const terminals = useTerminalViewStore.getState();
  const { workspaces, moves, changed } = separateWorkspaceKinds(loaded, terminals.stations, DEFAULT_WORKSPACES[0]);
  if (Object.keys(moves).length) {
    const stations = terminals.stations.map((station) => moves[station.id] ? { ...station, workspaceId: moves[station.id] } : station);
    const activeByWorkspace = { ...terminals.activeByWorkspace };
    for (const [stationId, twinId] of Object.entries(moves)) {
      const fromId = terminals.stations.find((station) => station.id === stationId)!.workspaceId;
      if (activeByWorkspace[fromId] === stationId || !activeByWorkspace[twinId]) activeByWorkspace[twinId] = stationId;
      if (activeByWorkspace[fromId] === stationId) delete activeByWorkspace[fromId];
    }
    useTerminalViewStore.setState({ stations, activeByWorkspace });
  }
  if (changed && loaded !== DEFAULT_WORKSPACES) saveWorkspaces(workspaces);
  return workspaces;
}

// Dragging/resizing/panning updates the store on every mouse move: serialising the whole workspace
// (chat histories included) synchronously each time makes the UI stutter, so writes are coalesced.
let pendingSave: Workspace[] | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function flushWorkspaces() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!pendingSave) return;
  const snapshot = pendingSave;
  pendingSave = null;
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(snapshot, (key, value) => {
        // API keys live in the settings store, never inside workspace data
        if (key === "apiKey") return undefined;
        if (key === "chatHistory" && Array.isArray(value)) {
          return value.slice(-MAX_PERSISTED_CHAT_TURNS);
        }
        return value;
      })
    );
  } catch {
    // ignore quota errors
  }
}

function saveWorkspaces(workspaces: Workspace[]) {
  pendingSave = workspaces;
  if (!saveTimer) {
    saveTimer = setTimeout(flushWorkspaces, 400);
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushWorkspaces);
  window.addEventListener("beforeunload", flushWorkspaces);
}

const WIDGET_DEFAULTS: Record<
  WidgetType,
  { title: string; width: number; height: number; accent: NodeAccentColor }
> = {
  terminal: {
    title: "Terminal",
    width: 620,
    height: 400,
    accent: "cyan",
  },
  files: {
    title: "Archivos",
    width: 560,
    height: 420,
    accent: "sky",
  },
  browser: {
    title: "Navegador",
    width: 600,
    height: 430,
    accent: "amber",
  },
  git: {
    title: "Git",
    width: 620,
    height: 430,
    accent: "emerald",
  },
  "ai-agent": {
    title: "Agente IA",
    width: 560,
    height: 450,
    accent: "violet",
  },
  "agent-chat": {
    title: "Chat IDE",
    width: 680,
    height: 520,
    accent: "violet",
  },
  flowchart: {
    title: "Diagrama",
    width: 580,
    height: 400,
    accent: "rose",
  },
  notes: {
    title: "Bloc de notas",
    width: 560,
    height: 440,
    accent: "amber",
  },
  plugin: {
    title: "Widget",
    width: 460,
    height: 380,
    accent: "violet",
  },
  clock: { title: "Reloj", width: 400, height: 540, accent: "amber" },
  calendar: { title: "Calendario", width: 400, height: 580, accent: "rose" },
  quota: { title: "Cuotas", width: 420, height: 540, accent: "violet" },
  tasks: { title: "Tareas", width: 640, height: 440, accent: "emerald" },
  system: { title: "Sistema", width: 400, height: 580, accent: "sky" },
  ports: { title: "Puertos", width: 460, height: 400, accent: "cyan" },
  toolbox: { title: "Herramientas", width: 480, height: 540, accent: "amber" },
  launcher: { title: "Lanzador", width: 380, height: 340, accent: "sky" },
  macropad: { title: "Macro Pad", width: 440, height: 380, accent: "amber" },
  airplay: { title: "Duplicar pantalla", width: 420, height: 680, accent: "sky" },
  android: { title: "Android APK", width: 360, height: 800, accent: "emerald" },
  appimage: { title: "Aplicación de Linux", width: 810, height: 580, accent: "emerald" },
};

function widgetConfig(type: WidgetType, rootPath: string): WidgetConfig {
  return type === "terminal"
      ? { shell: "powershell", cwd: rootPath }
      : type === "files"
      ? { currentPath: rootPath }
      : type === "git"
      ? { repoPath: rootPath }
      : type === "browser"
      ? { viewportMode: "desktop" }
      : type === "ai-agent"
      ? {
          agentMode: "cli",
          cliTool: useSettingsStore.getState().defaultCliAgent || "claude",
          ...defaultChatConfig(useSettingsStore.getState().providers),
          chatHistory: [],
        }
      : type === "flowchart"
      ? {
          diagramMode: "visual",
          mermaidCode: DEFAULT_MERMAID,
          flowBoxes: [
            {
              id: "n1",
              label: "Inicio / Trigger",
              kind: "start",
              x: 40,
              y: 60,
              color: "#06b6d4",
            },
            {
              id: "n2",
              label: "Servicio / Agente",
              kind: "agent",
              x: 250,
              y: 60,
              color: "#8b5cf6",
            },
          ],
          flowEdges: [{ id: "e1", from: "n1", to: "n2", label: "Event" }],
        }
      : {};
}

function templateWidgetConfig(type: WidgetType, rootPath: string): WidgetConfig {
  return type === "notes" ? { markdownNote: "# Notas del proyecto\n" } : widgetConfig(type, rootPath);
}

/** When each terminal last printed something. Kept apart from the store: it changes with every chunk and nothing renders from it. */
const lastOutput = new Map<string, number>();
export const terminalLastOutputAt = (nodeId: string): number | undefined => lastOutput.get(nodeId);

interface WorkspaceStoreState {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  activeNodeId: string | null;
  commandPaletteOpen: boolean;
  linkingFromNodeId: string | null;
  terminalBuffers: Record<string, string>;
  dispatchedCommand: {
    targetNodeId?: string;
    command: string;
    nonce: number;
  } | null;
  dispatchedTerminalInput: {
    targetNodeId?: string;
    text: string;
    nonce: number;
  } | null;
  dispatchedAiInput: {
    targetNodeId: string;
    text: string;
    send: boolean;
    nonce: number;
  } | null;

  // Getters
  getActiveWorkspace: () => Workspace;

  // Workspace actions
  setActiveWorkspace: (id: string) => void;
  /** Makes the remembered (or first) workspace of that list active, when the current one belongs to the other list. */
  activateKind: (kind: WorkspaceKind) => void;
  createWorkspace: (
    name: string,
    rootPath: string,
    icon?: WorkspaceIconId,
    options?: { empty?: boolean; kind?: WorkspaceKind; templateId?: string }
  ) => string;
  templates: WorkspaceTemplate[];
  saveTemplate: (workspaceId: string, name: string) => void;
  removeTemplate: (id: string) => void;
  saveView: (name: string, nodeIds: string[], id?: string) => void;
  selectView: (id?: string) => void;
  removeView: (id: string) => void;
  openProjectTerminal: (workspaceId: string) => void;
  /** The other way round: opens (or creates) the Spaces workspace of a terminal workspace's folder. */
  openProjectSpaces: (workspaceId: string) => void;
  saveNoteInWorkspace: (workspaceId: string, text: string, title: string) => string | undefined;
  openWorkspaceNote: (nodeId: string, noteId: string) => boolean;
  renameWorkspace: (id: string, name: string) => void;
  /** Spaces created or renamed in t3r (the console terminal): created with their own ids, without switching to them. */
  adoptWorkspaces: (list: { id: string; name: string; rootPath?: string }[]) => void;
  updateWorkspaceIcon: (id: string, icon: WorkspaceIconId) => void;
  updateWorkspaceIconColor: (id: string, color: string | null | undefined) => void;
  /** Moves a terminal project into the Proyectos panel's archive, or back out of it. */
  setWorkspaceArchived: (id: string, archived: boolean) => void;
  reorderWorkspaces: (fromIndex: number, toIndex: number) => void;
  deleteWorkspace: (id: string) => Promise<void>;
  updateWorkspaceRootPath: (rootPath: string) => void;
  resetCurrentWorkspace: () => void;
  detachedWorkspaceIds: string[];
  detachWorkspace: (workspaceId: string, screenX?: number, screenY?: number) => Promise<void>;
  reattachWorkspace: (workspaceId: string) => Promise<void>;
  syncDetachedWorkspaces: () => Promise<void>;
  /** Adds an already built workspace (e.g. read from a project's .maquina.json) and switches to it. */
  importWorkspace: (ws: Workspace) => void;

  // Layout & Viewport actions
  setLayoutMode: (mode: LayoutMode) => void;
  setTilingPreset: (preset: TilingPreset) => void;
  setViewport: (patch: Partial<CanvasViewport>) => void;
  fitViewportToNodes: (canvasWidth?: number, canvasHeight?: number) => void;
  focusAndFrameNode: (nodeId: string) => void;
  autoArrangeCanvasNodes: () => void;

  // Node actions
  addNode: (type: WidgetType, custom?: Partial<WorkspaceNode>) => string;
  updateNode: (nodeId: string, patch: Partial<WorkspaceNode>) => void;
  updateNodeConfig: (nodeId: string, configPatch: Partial<WidgetConfig>) => void;
  resetTerminalFontSizes: () => void;
  reorderNodes: (fromNodeId: string, toNodeId: string) => void;
  removeNode: (nodeId: string) => void;
  focusNode: (nodeId: string) => void;

  // Node Connection actions
  setLinkingFromNode: (nodeId: string | null) => void;
  addConnection: (fromNodeId: string, toNodeId: string, label?: string) => void;
  removeConnection: (connectionId: string) => void;

  // Inter-widget bus (Terminal output & command runner)
  appendTerminalBuffer: (nodeId: string, chunk: string) => void;
  dispatchCommandToTerminal: (command: string, targetNodeId?: string) => void;
  insertTextToTerminal: (text: string, targetNodeId?: string) => void;
  /** Appends text to an AI agent's prompt box (and optionally sends it). Creates an agent if none exists. */
  dispatchTextToAi: (text: string, send?: boolean, targetNodeId?: string) => void;
  setCommandPaletteOpen: (open: boolean) => void;
}

function nodesOverlap(a: WorkspaceNode, b: WorkspaceNode): boolean {
  const overlapX = Math.max(
    0,
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  );
  const overlapY = Math.max(
    0,
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  );
  if (overlapX <= 0 || overlapY <= 0) return false;
  const minArea = Math.min(a.width * a.height, b.width * b.height);
  // Only windows piled on top of each other count (an old or broken layout). A window the user moved a bit over
  // another is a choice: switching Mosaico → Pizarrón must not throw the whole free layout away because of it.
  return overlapX * overlapY > minArea * 0.6;
}

function hasAnyOverlappingNodes(nodes: WorkspaceNode[]): boolean {
  const visible = nodes.filter((n) => !n.minimized);
  for (let i = 0; i < visible.length; i++) {
    for (let j = i + 1; j < visible.length; j++) {
      if (nodesOverlap(visible[i], visible[j])) {
        return true;
      }
    }
  }
  return false;
}

function arrangeNodesCleanly(nodes: WorkspaceNode[]): {
  nodes: WorkspaceNode[];
  viewport: CanvasViewport;
} {
  const count = nodes.length;
  const cols = count <= 2 ? 2 : count <= 4 ? 2 : 3;
  const padX = 36;
  const padY = 36;
  const cardW = 580;
  const cardH = 415;

  let slotIdx = 0;
  const arranged = nodes.map((node) => {
    if (node.pinned) {
      return { ...node, maximized: false, minimized: false };
    }
    const col = slotIdx % cols;
    const row = Math.floor(slotIdx / cols);
    slotIdx++;
    return {
      ...node,
      minimized: false,
      maximized: false,
      x: 40 + col * (cardW + padX),
      y: 40 + row * (cardH + padY),
      width: node.width || cardW,
      height: node.height || cardH,
    };
  });

  const rows = Math.max(1, Math.ceil(slotIdx / cols));
  const totalW = Math.min(cols, Math.max(1, slotIdx)) * (cardW + padX) + 40;
  const totalH = rows * (cardH + padY) + 40;
  const availW = typeof window !== "undefined" ? window.innerWidth - 80 : 1440;
  const availH = typeof window !== "undefined" ? window.innerHeight - 120 : 800;
  const zoom = Math.min(
    1,
    Math.max(0.45, Number(Math.min(availW / totalW, availH / totalH).toFixed(2)))
  );

  return {
    nodes: arranged,
    viewport: { x: 24, y: 20, zoom },
  };
}

/** The terminal the user touched last: focusing a window raises its zIndex, so the highest visible one wins. */
function lastUsedTerminal(nodes: WorkspaceNode[]): WorkspaceNode | undefined {
  const terminals = nodes.filter((n) => n.type === "terminal");
  const visible = terminals.filter((n) => !n.minimized);
  return (visible.length ? visible : terminals).reduce<WorkspaceNode | undefined>(
    (best, n) => (!best || n.zIndex > best.zIndex ? n : best),
    undefined
  );
}

function topVisibleNodeId(nodes: WorkspaceNode[]): string | null {
  let best: WorkspaceNode | null = null;
  for (const n of nodes) {
    if (n.minimized) continue;
    if (!best || n.zIndex >= best.zIndex) {
      best = n;
    }
  }
  return best?.id ?? nodes[0]?.id ?? null;
}

/** Pans (never zooms) so a window that landed outside the visible board can be seen. */
function revealNode(
  node: WorkspaceNode,
  viewport: CanvasViewport,
  setViewport: (patch: Partial<CanvasViewport>) => void
) {
  const { width, height } = measureCanvasViewport();
  const z = viewport.zoom || 1;
  const left = -viewport.x / z;
  const top = -viewport.y / z;
  const visibleW = width / z;
  const visibleH = height / z;
  const inside =
    node.x >= left && node.y >= top && node.x + node.width <= left + visibleW && node.y + node.height <= top + visibleH;
  if (inside) return;
  setViewport({
    x: Math.round(width / 2 - (node.x + node.width / 2) * z),
    y: Math.round(height / 2 - (node.y + node.height / 2) * z),
  });
}

function measureCanvasViewport(
  canvasWidth?: number,
  canvasHeight?: number
): { width: number; height: number } {
  if (
    typeof canvasWidth === "number" &&
    typeof canvasHeight === "number" &&
    Number.isFinite(canvasWidth) &&
    Number.isFinite(canvasHeight) &&
    canvasWidth > 100 &&
    canvasHeight > 100
  ) {
    return { width: canvasWidth, height: canvasHeight };
  }
  if (typeof document !== "undefined") {
    const el = document.querySelector(
      '.maquina-canvas-viewport, [data-board="canvas"]'
    );
    if (el) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 100 && rect.height > 100) {
        return { width: rect.width, height: rect.height };
      }
    }
  }
  const w = typeof window !== "undefined" ? window.innerWidth : 1440;
  const h = typeof window !== "undefined" ? window.innerHeight - 104 : 800;
  return { width: Math.max(400, w), height: Math.max(300, h) };
}

export const useWorkspaceStore = create<WorkspaceStoreState>((set, get) => {
  const initial = loadSeparatedWorkspaces();
  const activeByKind = loadActiveByKind();
  const firstOfKind = (list: Workspace[], kind: WorkspaceKind) =>
    list.find((w) => w.id === activeByKind[kind] && workspaceKind(w) === kind) ?? list.find((w) => workspaceKind(w) === kind);
  const rememberActive = (ws: Workspace | undefined) => {
    if (!ws || isDetachedWindowLocation()) return;
    activeByKind[workspaceKind(ws)] = ws.id;
    saveActiveByKind(activeByKind);
  };
  const initialActive = (() => {
    if (typeof window !== "undefined") {
      const urlWs = new URLSearchParams(window.location.search).get("workspace");
      if (urlWs && initial.some((w) => w.id === urlWs)) return initial.find((w) => w.id === urlWs)!;
    }
    return firstOfKind(initial, kindForView(useViewStore.getState().view)) ?? initial[0];
  })();

  const updateActiveWs = (updater: (ws: Workspace) => Workspace) => {
    set((state) => {
      const next = state.workspaces.map((ws) =>
        ws.id === state.activeWorkspaceId ? updater(ws) : ws
      );
      saveWorkspaces(next);
      return { workspaces: next };
    });
  };
  const updateView = (updater: (ws: Workspace) => Workspace) => {
    if (workspaceKind(get().getActiveWorkspace()) !== "spaces") return;
    updateActiveWs(updater);
    set({
      activeNodeId: topVisibleNodeId(workspaceViewNodes(get().getActiveWorkspace())),
      linkingFromNodeId: null,
    });
  };
  const persistTemplates = (templates: WorkspaceTemplate[]) => {
    localStorage.setItem(TEMPLATES_KEY, JSON.stringify(templates));
    set({ templates });
  };

  return {
    workspaces: initial,
    activeWorkspaceId: initialActive?.id || "ws-t3r-core",
    detachedWorkspaceIds: loadDetachedWorkspaceIds(),
    activeNodeId: initialActive ? topVisibleNodeId(workspaceViewNodes(initialActive)) : null,
    templates: loadWorkspaceTemplates(),
    commandPaletteOpen: false,
    linkingFromNodeId: null,
    terminalBuffers: {},
    dispatchedCommand: null,
    dispatchedTerminalInput: null,
    dispatchedAiInput: null,

    getActiveWorkspace: () => {
      const state = get();
      return (
        state.workspaces.find((w) => w.id === state.activeWorkspaceId) ||
        state.workspaces[0]
      );
    },

    setActiveWorkspace: (id) => {
      const ws = get().workspaces.find((w) => w.id === id);
      const { availableViews, view, setView } = useViewStore.getState();
      const targetView = workspaceKind(ws) === "terminal" ? "terminal" : "workspace";
      if (ws && !availableViews.includes(targetView)) return;
      rememberActive(ws);
      set((state) => ({
        activeWorkspaceId: id,
        activeNodeId: ws ? topVisibleNodeId(workspaceViewNodes(ws)) : state.activeNodeId,
        linkingFromNodeId: null,
      }));
      // Switching to a workspace of the other list (palette, orchestrator) opens its view
      if (ws && view !== "bots" && !isDetachedWindowLocation() && view !== targetView) {
        setView(targetView);
      }
    },

    activateKind: (kind) => {
      const state = get();
      if (workspaceKind(state.workspaces.find((w) => w.id === state.activeWorkspaceId)) === kind) return;
      const visible = state.workspaces.filter((w) => !state.detachedWorkspaceIds.includes(w.id));
      const target = firstOfKind(visible, kind);
      if (target) get().setActiveWorkspace(target.id);
    },

    createWorkspace: (name, rootPath, icon, options) => {
      const cleanPath = rootPath.trim() || homeFolder();
      const id = uid("ws");
      const termW = 720;
      const termH = 450;
      const winW = typeof window !== "undefined" ? window.innerWidth : 1540;
      const winH = typeof window !== "undefined" ? window.innerHeight - 100 : 840;
      const centeredX = Math.max(40, Math.round((winW - termW) / 2));
      const centeredY = Math.max(40, Math.round((winH - termH) / 2));

      const singleCenteredTerminal: WorkspaceNode = {
        id: `${id}-term-0`,
        type: "terminal",
        title: "Terminal",
        x: centeredX,
        y: centeredY,
        width: termW,
        height: termH,
        zIndex: 10,
        accent: "cyan",
        config: {
          shell: "powershell",
          cwd: cleanPath,
        },
      };

      const newWs: Workspace = {
        id,
        name: name.trim() || "Nuevo Workspace",
        kind: options?.kind ?? "spaces",
        icon: icon || "terminal",
        badge: name.trim().slice(0, 4).toUpperCase() || "DEV",
        rootPath: cleanPath,
        layoutMode: "canvas",
        tilingPreset: "grid-2x2",
        viewport: { x: 0, y: 0, zoom: 1 },
        nodes: options?.empty ? [] : [singleCenteredTerminal],
        connections: [],
        createdAt: Date.now(),
      };
      if (newWs.kind === "spaces" && options?.templateId) {
        const builtin = BUILTIN_WORKSPACE_TEMPLATES.find((item) => item.id === options.templateId);
        const custom = get().templates.find((item) => item.id === options.templateId);
        if (custom) {
          Object.assign(newWs, instantiateWorkspaceTemplate(custom.layout, id, (type) => templateWidgetConfig(type, cleanPath)));
        } else if (builtin && builtin.id !== "terminal") {
          newWs.nodes = builtin.widgets.map((type, index) => ({
            ...WIDGET_DEFAULTS[type],
            id: `${id}-widget-${index}`, type,
            x: 40 + index % 2 * 664, y: 40 + Math.floor(index / 2) * 470,
            zIndex: 10 + index,
            config: templateWidgetConfig(type, cleanPath),
          }));
          if (newWs.nodes.length) {
            newWs.layoutMode = "tiling";
            newWs.viewport = { x: 20, y: 15, zoom: 0.8 };
          }
        }
        if (custom || (builtin && builtin.id !== "terminal")) {
          newWs.initialTemplateLayout = captureWorkspaceTemplate(newWs, id, newWs.name).layout;
        }
      }

      set((state) => {
        const next = [...state.workspaces, newWs];
        saveWorkspaces(next);
        return {
          workspaces: next,
          activeWorkspaceId: id,
          activeNodeId: topVisibleNodeId(workspaceViewNodes(newWs)),
          linkingFromNodeId: null,
        };
      });
      rememberActive(newWs);
      return id;
    },

    saveTemplate: (workspaceId, name) => {
      const source = get().workspaces.find((item) => item.id === workspaceId);
      if (!source || workspaceKind(source) !== "spaces" || !name.trim()) return;
      persistTemplates([...get().templates, captureWorkspaceTemplate(source, uid("template"), name)]);
    },

    removeTemplate: (id) => persistTemplates(get().templates.filter((item) => item.id !== id)),

    saveView: (name, nodeIds, id) => updateView((ws) => saveWorkspaceView(ws, id ?? uid("view"), name, nodeIds)),
    selectView: (id) => updateView((ws) => switchWorkspaceView(ws, id)),
    removeView: (id) => updateView((ws) => removeWorkspaceView(ws, id)),

    openProjectTerminal: (workspaceId) => {
      if (!useViewStore.getState().availableViews.includes("terminal")) return;
      const state = get();
      const source = state.workspaces.find((item) => item.id === workspaceId);
      if (!source?.rootPath || workspaceKind(source) !== "spaces") return;
      const terminal = matchingTerminalWorkspace(source, state.workspaces, state.detachedWorkspaceIds);
      const id = terminal?.id ?? state.createWorkspace(source.name, source.rootPath, source.icon, { kind: "terminal", empty: true });
      set((current) => {
        const workspaces = current.workspaces.map((item) => item.id === source.id ? { ...item, terminalWorkspaceId: id } : item);
        saveWorkspaces(workspaces);
        return { workspaces };
      });
      const sessions = useTerminalViewStore.getState();
      if (!sessions.stations.some((station) => station.workspaceId === id)) sessions.add(id, { cwd: source.rootPath });
      get().setActiveWorkspace(id);
    },

    openProjectSpaces: (workspaceId) => {
      if (!useViewStore.getState().availableViews.includes("workspace")) return;
      const state = get();
      const source = state.workspaces.find((item) => item.id === workspaceId);
      if (!source?.rootPath || workspaceKind(source) !== "terminal") return;
      const canvas = matchingCanvasWorkspace(source, state.workspaces, state.detachedWorkspaceIds);
      const id = canvas?.id ?? state.createWorkspace(source.name, source.rootPath, source.icon, { kind: "spaces" });
      set((current) => {
        const workspaces = current.workspaces.map((item) => item.id === id ? { ...item, terminalWorkspaceId: source.id } : item);
        saveWorkspaces(workspaces);
        return { workspaces };
      });
      get().setActiveWorkspace(id);
    },

    saveNoteInWorkspace: (workspaceId, text, title) => {
      const source = get().workspaces.find((item) => item.id === workspaceId);
      if (!source || workspaceKind(source) !== "spaces" || !text.trim()) return undefined;
      const id = uid("node-notes");
      const defaults = WIDGET_DEFAULTS.notes;
      const spot = findFreeCanvasSpot(workspaceViewNodes(source), defaults.width, defaults.height);
      const node: WorkspaceNode = {
        ...defaults, ...spot, id, type: "notes", title,
        zIndex: Math.max(10, ...source.nodes.map((item) => item.zIndex)) + 1,
        config: { markdownNote: text, activeNoteId: id, notesList: [{ id, title, content: text, updatedAt: Date.now() }] },
      };
      set((state) => {
        const next = state.workspaces.map((item) => item.id === workspaceId
          ? setWorkspaceViewMembership({ ...item, nodes: [...item.nodes, node] }, id, true) : item);
        saveWorkspaces(next);
        return { workspaces: next };
      });
      return id;
    },

    openWorkspaceNote: (nodeId, noteId) => {
      const state = get();
      const workspace = state.getActiveWorkspace();
      const node = workspace.nodes.find((item) => item.id === nodeId && item.type === "notes");
      const note = node?.config.notesList?.find((item) => item.id === noteId);
      if (!note) return false;
      state.updateNodeConfig(nodeId, { activeNoteId: noteId, markdownNote: note.content });
      if (workspace.layoutMode === "canvas") state.focusAndFrameNode(nodeId);
      else state.focusNode(nodeId);
      return true;
    },

    adoptWorkspaces: (list) => {
      set((state) => {
        let changed = false;
        const next = state.workspaces.map((ws) => {
          const other = list.find((o) => o.id === ws.id);
          if (!other || !other.name.trim() || other.name.trim() === ws.name) return ws;
          changed = true;
          return { ...ws, name: other.name.trim() };
        });
        for (const o of list) {
          if (!o.id || next.some((ws) => ws.id === o.id)) continue;
          changed = true;
          const name = o.name.trim() || "Espacio";
          next.push({
            id: o.id, name, kind: "terminal", icon: "terminal", badge: name.slice(0, 4).toUpperCase(), rootPath: o.rootPath?.trim() || "",
            layoutMode: "canvas", tilingPreset: "grid-2x2", viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], connections: [], createdAt: Date.now(),
          });
        }
        if (!changed) return {};
        saveWorkspaces(next);
        return { workspaces: next };
      });
    },

    renameWorkspace: (id, name) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      set((state) => {
        const next = state.workspaces.map((ws) =>
          ws.id === id ? { ...ws, name: trimmed } : ws
        );
        saveWorkspaces(next);
        return { workspaces: next };
      });
    },

    updateWorkspaceIcon: (id, icon) => {
      const sanitized = sanitizeWorkspaceIconId(icon);
      if (!sanitized) return;
      set((state) => {
        const next = state.workspaces.map((ws) =>
          ws.id === id ? { ...ws, icon: sanitized } : ws
        );
        saveWorkspaces(next);
        return { workspaces: next };
      });
    },

    updateWorkspaceIconColor: (id, color) => {
      const iconColor = normalizeWorkspaceIconColor(color);
      if (typeof color === "string" && iconColor === undefined) return;
      set((state) => {
        const next = state.workspaces.map(ws => ws.id === id ? { ...ws, iconColor } : ws);
        saveWorkspaces(next);
        return { workspaces: next };
      });
    },

    setWorkspaceArchived: (id, archived) => {
      set((state) => {
        const next = state.workspaces.map(ws => {
          if (ws.id !== id) return ws;
          const { archived: _was, ...rest } = ws;
          return archived ? { ...rest, archived: true } : rest;
        });
        saveWorkspaces(next);
        return { workspaces: next };
      });
    },

    reorderWorkspaces: (fromIndex, toIndex) => {
      set((state) => {
        if (
          fromIndex === toIndex ||
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= state.workspaces.length ||
          toIndex >= state.workspaces.length
        ) {
          return state;
        }
        const next = [...state.workspaces];
        const [moved] = next.splice(fromIndex, 1);
        next.splice(toIndex, 0, moved);
        saveWorkspaces(next);
        return { workspaces: next };
      });
    },

    deleteWorkspace: async (id) => {
      const doomed = get().workspaces.find((w) => w.id === id);
      const kind = workspaceKind(doomed);
      const lastOfKind = () => kind !== "terminal" && get().workspaces.filter((w) => workspaceKind(w) === kind).length <= 1;
      if (!doomed || lastOfKind()) return;
      const terminals = useTerminalViewStore.getState();
      const sessionIds = new Set([
        ...doomed.nodes.filter((node) => node.type === "terminal").map((node) => node.id),
        ...terminals.stations.filter((station) => station.workspaceId === id).flatMap((station) => paneIds(station.layout)),
      ]);
      const results = await Promise.allSettled([...sessionIds].map((sessionId) => killPtySession(sessionId)));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failed) throw new Error(String(failed.reason));
      if (!get().workspaces.some((workspace) => workspace.id === id) || lastOfKind()) return;
      closeMirrorSessions(doomed.nodes);
      terminals.dropWorkspace(id);
      sessionIds.forEach((sessionId) => useTerminalAgentStore.getState().end(sessionId));
      set((state) => {
        const next = state.workspaces.filter((w) => w.id !== id);
        saveWorkspaces(next);
        const nextOfKind =
          next.find((w) => workspaceKind(w) === kind && !state.detachedWorkspaceIds.includes(w.id)) ??
          next.find((w) => workspaceKind(w) === kind);
        if (activeByKind[kind] === id) {
          if (nextOfKind) activeByKind[kind] = nextOfKind.id;
          else delete activeByKind[kind];
          saveActiveByKind(activeByKind);
        }
        const activeId =
          state.activeWorkspaceId === id
            ? (nextOfKind ?? next[0])?.id ?? ""
            : state.activeWorkspaceId;
        const activeWs = next.find((workspace) => workspace.id === activeId);
        const buffers = { ...state.terminalBuffers };
        doomed.nodes.forEach((n) => delete buffers[n.id]);
        sessionIds.forEach((sessionId) => delete buffers[sessionId]);
        return {
          workspaces: next,
          activeWorkspaceId: activeId,
          activeNodeId: activeWs ? topVisibleNodeId(workspaceViewNodes(activeWs)) : null,
          linkingFromNodeId: null,
          terminalBuffers: buffers,
        };
      });
    },

    updateWorkspaceRootPath: (rootPath) => {
      updateActiveWs((ws) => ({
        ...ws,
        rootPath,
        terminalWorkspaceId: sameWorkspaceFolder(ws.rootPath, rootPath) ? ws.terminalWorkspaceId : undefined,
      }));
    },

    importWorkspace: (imported) => {
      const ws: Workspace = { ...imported, kind: workspaceKind(imported) };
      rememberActive(ws);
      set((state) => {
        const next = [...state.workspaces, ws];
        saveWorkspaces(next);
        return {
          workspaces: next,
          activeWorkspaceId: ws.id,
          activeNodeId: topVisibleNodeId(workspaceViewNodes(ws)),
          linkingFromNodeId: null,
        };
      });
    },

    detachWorkspace: async (workspaceId: string, screenX?: number, screenY?: number) => {
      const state = get();
      const ws = state.workspaces.find((w) => w.id === workspaceId);
      if (!ws) return;

      const nonDetached = state.workspaces.filter((w) => !state.detachedWorkspaceIds.includes(w.id) && workspaceKind(w) === workspaceKind(ws));
      if (nonDetached.length <= 1) return;

      const nextDetached = Array.from(new Set([...state.detachedWorkspaceIds, workspaceId]));
      saveDetachedWorkspaceIds(nextDetached);

      await detachWorkspaceWindow({
        workspaceId,
        title: ws.name,
        x: screenX ? Math.max(0, screenX - 120) : undefined,
        y: screenY ? Math.max(0, screenY - 24) : undefined,
      });

      const nextActiveId =
        state.activeWorkspaceId === workspaceId
          ? nonDetached.find((w) => w.id !== workspaceId)?.id || nonDetached[0]?.id || state.activeWorkspaceId
          : state.activeWorkspaceId;

      set({
        detachedWorkspaceIds: nextDetached,
        activeWorkspaceId: nextActiveId,
      });

      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("maquina:detached-change"));
      }
    },

    reattachWorkspace: async (workspaceId: string) => {
      const state = get();
      await reattachWorkspaceWindow(workspaceId);

      const nextDetached = state.detachedWorkspaceIds.filter((id) => id !== workspaceId);
      saveDetachedWorkspaceIds(nextDetached);

      set({
        detachedWorkspaceIds: nextDetached,
        activeWorkspaceId: workspaceId,
      });

      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("maquina:detached-change"));
      }
    },

    syncDetachedWorkspaces: async () => {
      const activeInWindows = await listDetachedWorkspaceWindows();
      const saved = loadDetachedWorkspaceIds();
      const merged = Array.from(new Set([...activeInWindows, ...saved]));
      saveDetachedWorkspaceIds(merged);
      set({ detachedWorkspaceIds: merged });
    },

    resetCurrentWorkspace: () => {
      const nodes = get().getActiveWorkspace().nodes;
      killTerminalSessions(nodes);
      closeMirrorSessions(nodes);
      updateActiveWs((ws) => {
        const viewState = { savedViews: undefined, activeViewId: undefined, allWidgetsLayout: undefined };
        if (ws.initialTemplateLayout) {
          const layout = instantiateWorkspaceTemplate(ws.initialTemplateLayout, uid(ws.id), (type) => templateWidgetConfig(type, ws.rootPath));
          return { ...ws, ...layout };
        }
        const suffix = () => Math.random().toString(36).slice(2, 6);
        // "the initial layout" is the one this workspace was born with: a built-in one keeps its own windows,
        // mode and links (Laboratorio is a 3-pane Mosaico), not a generic set of six windows
        const builtin = DEFAULT_WORKSPACES.find((w) => w.id === ws.id);
        if (builtin) {
          const ids = new Map<string, string>();
          const retarget = (v: unknown) => (v === builtin.rootPath ? ws.rootPath : v);
          const nodes = builtin.nodes.map((n) => {
            const id = `${n.id}-${suffix()}`;
            ids.set(n.id, id);
            const config = { ...n.config };
            for (const key of ["cwd", "currentPath", "repoPath"] as const) {
              if (key in config) (config as Record<string, unknown>)[key] = retarget(config[key]);
            }
            return { ...n, id, config };
          });
          return {
            ...ws,
            ...viewState,
            layoutMode: builtin.layoutMode,
            tilingPreset: builtin.tilingPreset,
            viewport: { ...builtin.viewport },
            nodes,
            connections: builtin.connections
              .filter((c) => ids.has(c.fromNodeId) && ids.has(c.toNodeId))
              .map((c) => ({ ...c, id: `${c.id}-${suffix()}`, fromNodeId: ids.get(c.fromNodeId)!, toNodeId: ids.get(c.toNodeId)! })),
          };
        }
        // a workspace the user created started with one terminal in its folder (see createWorkspace)
        const termW = 720;
        const termH = 450;
        const winW = typeof window !== "undefined" ? window.innerWidth : 1540;
        const winH = typeof window !== "undefined" ? window.innerHeight - 100 : 840;
        return {
          ...ws,
          ...viewState,
          layoutMode: "canvas",
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes:
            ws.kind === "terminal"
              ? []
              : [
                  {
                    id: `${ws.id}-term-${suffix()}`,
                    type: "terminal",
                    title: "Terminal",
                    x: Math.max(40, Math.round((winW - termW) / 2)),
                    y: Math.max(40, Math.round((winH - termH) / 2)),
                    width: termW,
                    height: termH,
                    zIndex: 10,
                    accent: "cyan",
                    config: { shell: "powershell", cwd: ws.rootPath },
                  },
                ],
          connections: [],
        };
      });
      set({ activeNodeId: topVisibleNodeId(workspaceViewNodes(get().getActiveWorkspace())), linkingFromNodeId: null });
    },

    setLayoutMode: (mode) => {
      updateActiveWs((ws) => {
        const shown = workspaceViewNodes(ws);
        if (mode === "canvas" && shown.length > 1 && hasAnyOverlappingNodes(shown)) {
          const { nodes, viewport } = arrangeNodesCleanly(shown);
          const byId = new Map(nodes.map((node) => [node.id, node]));
          return {
            ...ws,
            layoutMode: mode,
            nodes: ws.nodes.map((node) => byId.get(node.id) ?? node),
            viewport,
          };
        }
        return { ...ws, layoutMode: mode };
      });
    },

    setTilingPreset: (preset) => {
      updateActiveWs((ws) => ({
        ...ws,
        layoutMode: "tiling",
        tilingPreset: preset,
      }));
    },

    setViewport: (patch) => {
      updateActiveWs((ws) => ({
        ...ws,
        viewport: {
          ...ws.viewport,
          ...patch,
          zoom:
            patch.zoom !== undefined
              ? Math.min(2.0, Math.max(0.25, Number(patch.zoom.toFixed(2))))
              : ws.viewport.zoom,
        },
      }));
    },

    fitViewportToNodes: (canvasWidth, canvasHeight) => {
      const ws = get().getActiveWorkspace();
      const visible = workspaceViewNodes(ws).filter((n) => !n.minimized);
      const { width: availW, height: availH } = measureCanvasViewport(
        canvasWidth,
        canvasHeight
      );
      if (visible.length === 0) {
        get().setViewport({ x: 40, y: 40, zoom: 1 });
        return;
      }
      const minX = Math.min(...visible.map((n) => n.x));
      const minY = Math.min(...visible.map((n) => n.y));
      const maxX = Math.max(...visible.map((n) => n.x + n.width));
      const maxY = Math.max(...visible.map((n) => n.y + n.height));

      const boxW = Math.max(200, maxX - minX);
      const boxH = Math.max(160, maxY - minY);
      const pad = 48;
      const usableW = Math.max(240, availW - pad * 2);
      const usableH = Math.max(180, availH - pad * 2);

      const rawZoom = Math.min(usableW / boxW, usableH / boxH);
      const zoom = Number(
        Math.min(1.15, Math.max(0.25, rawZoom)).toFixed(2)
      );

      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;

      get().setViewport({
        x: Math.round(availW / 2 - centerX * zoom),
        y: Math.round(availH / 2 - centerY * zoom),
        zoom,
      });
    },

    focusAndFrameNode: (nodeId) => {
      get().focusNode(nodeId);
      const ws = get().getActiveWorkspace();
      const node = ws.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const { width: availW, height: availH } = measureCanvasViewport();
      const pad = 64;
      const usableW = Math.max(240, availW - pad * 2);
      const usableH = Math.max(180, availH - pad * 2);
      const rawZoom = Math.min(
        usableW / Math.max(200, node.width),
        usableH / Math.max(160, node.height)
      );
      const zoom = Number(
        Math.min(1.0, Math.max(0.45, rawZoom)).toFixed(2)
      );
      const centerX = node.x + node.width / 2;
      const centerY = node.y + node.height / 2;
      get().setViewport({
        x: Math.round(availW / 2 - centerX * zoom),
        y: Math.round(availH / 2 - centerY * zoom),
        zoom,
      });
    },

    autoArrangeCanvasNodes: () => {
      updateActiveWs((ws) => {
        const cols = 3;
        const padX = 32;
        const padY = 32;
        const cardW = 580;
        const cardH = 415;

        let unpinnedIdx = 0;
        const visible = new Set(workspaceViewNodes(ws).map((node) => node.id));
        const arranged = ws.nodes.map((node) => {
          if (node.pinned || !visible.has(node.id)) {
            return node;
          }
          const col = unpinnedIdx % cols;
          const row = Math.floor(unpinnedIdx / cols);
          unpinnedIdx++;
          return {
            ...node,
            minimized: false,
            maximized: false,
            x: 40 + col * (cardW + padX),
            y: 40 + row * (cardH + padY),
            width: cardW,
            height: cardH,
          };
        });

        return {
          ...ws,
          layoutMode: "canvas",
          viewport: { x: 20, y: 15, zoom: 0.8 },
          nodes: arranged,
        };
      });
    },

    addNode: (type, custom) => {
      const ws = get().getActiveWorkspace();
      const defaults = WIDGET_DEFAULTS[type];
      const maxZ = ws.nodes.reduce((m, n) => Math.max(m, n.zIndex), 10);
      const newId = uid(`node-${type}`);

      const defaultConfig = widgetConfig(type, ws.rootPath);

      const nodeW = custom?.width ?? defaults.width;
      const nodeH = custom?.height ?? defaults.height;
      // a requested spot (e.g. "next to this terminal") is kept when free, otherwise the closest free one is used
      const anchor =
        custom?.x !== undefined && custom?.y !== undefined ? { x: custom.x, y: custom.y } : undefined;
      const freePos = findFreeCanvasSpot(workspaceViewNodes(ws), nodeW, nodeH, anchor);

      const newNode: WorkspaceNode = {
        id: newId,
        type,
        title: custom?.title || `${defaults.title} #${ws.nodes.filter((n) => n.type === type).length + 1}`,
        x: freePos.x,
        y: freePos.y,
        width: nodeW,
        height: nodeH,
        zIndex: maxZ + 1,
        accent: custom?.accent ?? defaults.accent,
        config: {
          ...defaultConfig,
          ...(custom?.config || {}),
        },
      };

      updateActiveWs((curr) => setWorkspaceViewMembership({
        ...curr,
        nodes: [...curr.nodes, newNode],
      }, newId, true));
      set({ activeNodeId: newId });
      if (ws.layoutMode === "canvas") revealNode(newNode, ws.viewport, get().setViewport);

      return newId;
    },

    updateNode: (nodeId, patch) => {
      updateActiveWs((ws) => ({
        ...ws,
        nodes: ws.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
      }));
    },

    updateNodeConfig: (nodeId, configPatch) => {
      updateActiveWs((ws) => ({
        ...ws,
        nodes: ws.nodes.map((n) =>
          n.id === nodeId
            ? { ...n, config: { ...n.config, ...configPatch } }
            : n
        ),
      }));
    },

    resetTerminalFontSizes: () => {
      set((state) => {
        const workspaces = state.workspaces.map((ws) => ({ ...ws, nodes: ws.nodes.map((node) =>
          node.type === "terminal" && node.config.terminalFontSize !== undefined
            ? { ...node, config: { ...node.config, terminalFontSize: undefined } } : node
        ) }));
        saveWorkspaces(workspaces);
        return { workspaces };
      });
    },

    reorderNodes: (fromNodeId, toNodeId) => {
      if (fromNodeId === toNodeId) return;
      updateActiveWs((ws) => {
        const fromIdx = ws.nodes.findIndex((n) => n.id === fromNodeId);
        const toIdx = ws.nodes.findIndex((n) => n.id === toNodeId);
        if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return ws;
        if (ws.nodes[fromIdx].pinned || ws.nodes[toIdx].pinned) return ws;

        const nextNodes = [...ws.nodes];
        const [moved] = nextNodes.splice(fromIdx, 1);
        nextNodes.splice(toIdx, 0, moved);
        if (ws.layoutMode === "tiling") {
          return {
            ...ws,
            nodes: nextNodes,
          };
        }
        const { nodes: arrangedNodes } = arrangeNodesCleanly(nextNodes);
        return {
          ...ws,
          nodes: arrangedNodes,
        };
      });
    },

    removeNode: (nodeId) => {
      const target = get()
        .getActiveWorkspace()
        .nodes.find((n) => n.id === nodeId);
      if (target) {
        killTerminalSessions([target]);
        closeMirrorSessions([target]);
      }
      updateActiveWs((ws) => setWorkspaceViewMembership({
        ...ws,
        nodes: ws.nodes.filter((n) => n.id !== nodeId),
        connections: ws.connections.filter(
          (c) => c.fromNodeId !== nodeId && c.toNodeId !== nodeId
        ),
      }, nodeId, false));
      set((state) => {
        const nextActiveNodeId =
          state.activeNodeId === nodeId
            ? topVisibleNodeId(workspaceViewNodes(get().getActiveWorkspace()))
            : state.activeNodeId;
        if (!(nodeId in state.terminalBuffers)) {
          return { activeNodeId: nextActiveNodeId };
        }
        const buffers = { ...state.terminalBuffers };
        delete buffers[nodeId];
        return { terminalBuffers: buffers, activeNodeId: nextActiveNodeId };
      });
    },

    focusNode: (nodeId) => {
      if (!get().getActiveWorkspace().nodes.some((node) => node.id === nodeId)) return;
      updateActiveWs((ws) => {
        const maxZ = ws.nodes.reduce((m, n) => Math.max(m, n.zIndex), 10);
        return setWorkspaceViewMembership({
          ...ws,
          nodes: ws.nodes.map((n) =>
            n.id === nodeId ? { ...n, zIndex: maxZ + 1, minimized: false } : n
          ),
        }, nodeId, true);
      });
      set({ activeNodeId: nodeId });
    },

    setLinkingFromNode: (nodeId) => set({ linkingFromNodeId: nodeId }),

    addConnection: (fromNodeId, toNodeId, label) => {
      if (fromNodeId === toNodeId) return;
      updateActiveWs((ws) => {
        const exists = ws.connections.some(
          (c) =>
            (c.fromNodeId === fromNodeId && c.toNodeId === toNodeId) ||
            (c.fromNodeId === toNodeId && c.toNodeId === fromNodeId)
        );
        if (exists) return ws;
        const newConn: NodeConnection = {
          id: uid("conn"),
          fromNodeId,
          toNodeId,
          label: label || "Contexto",
        };
        return {
          ...ws,
          connections: [...ws.connections, newConn],
        };
      });
      set({ linkingFromNodeId: null });
    },

    removeConnection: (connectionId) => {
      updateActiveWs((ws) => ({
        ...ws,
        connections: ws.connections.filter((c) => c.id !== connectionId),
      }));
    },

    appendTerminalBuffer: (nodeId, chunk) => {
      lastOutput.set(nodeId, Date.now());
      set((state) => {
        const prev = state.terminalBuffers[nodeId] || "";
        // Strip ANSI escape codes for readable AI context and keep last 6000 chars
        const clean = chunk.replace(
          // eslint-disable-next-line no-control-regex
          /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g,
          ""
        );
        const combined = (prev + clean).slice(-6000);
        return {
          terminalBuffers: {
            ...state.terminalBuffers,
            [nodeId]: combined,
          },
        };
      });
    },

    dispatchCommandToTerminal: (command, targetNodeId) => {
      const ws = get().getActiveWorkspace();
      let target = targetNodeId;
      if (!target) {
        const termNode = lastUsedTerminal(workspaceViewNodes(ws));
        if (termNode) {
          target = termNode.id;
        } else {
          // Automatically spawn a terminal node if none exists
          target = get().addNode("terminal", {
            config: {
              shell: "powershell",
              cwd: ws.rootPath,
              initCommand: command,
            },
          });
          return;
        }
      }
      set({
        dispatchedCommand: {
          targetNodeId: target,
          command,
          nonce: Date.now() + Math.random(),
        },
      });
    },

    insertTextToTerminal: (text, targetNodeId) => {
      const ws = get().getActiveWorkspace();
      let target = targetNodeId;
      if (!target) {
        const termNode = lastUsedTerminal(workspaceViewNodes(ws));
        if (termNode) {
          target = termNode.id;
        } else {
          target = get().addNode("terminal", {
            config: {
              shell: "powershell",
              cwd: ws.rootPath,
            },
          });
        }
      }
      get().focusNode(target);
      set({
        dispatchedTerminalInput: {
          targetNodeId: target,
          text,
          nonce: Date.now() + Math.random(),
        },
      });
    },

    dispatchTextToAi: (text, send = false, targetNodeId) => {
      const ws = get().getActiveWorkspace();
      let target = targetNodeId;
      if (!target) {
        const candidates = workspaceViewNodes(ws)
          .filter((n) => n.type === "ai-agent" && !n.minimized)
          .sort((a, b) => b.zIndex - a.zIndex);
        target =
          candidates[0]?.id ??
          get().addNode("ai-agent", { config: { agentMode: "api" } });
      }
      get().focusNode(target);
      set({
        dispatchedAiInput: {
          targetNodeId: target,
          text,
          send,
          nonce: Date.now() + Math.random(),
        },
      });
    },

    setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  };
});

// Each view shows its own list: entering Terminal or Espacios restores that list's last workspace
if (!isDetachedWindowLocation()) {
  useViewStore.subscribe((state, prev) => {
    if (state.view !== prev.view && state.view !== "bots") useWorkspaceStore.getState().activateKind(kindForView(state.view));
  });
}
