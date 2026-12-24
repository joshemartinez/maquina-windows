import { readTextFile, writeTextFile } from "./tauriBridge";
import type { NodeAccentColor, NodeConnection, Workspace, WorkspaceNode, WidgetConfig, WidgetType } from "../types/workspace";

/** The layout a team commits next to the code so everyone opens the same environment. */
export const LAYOUT_FILE = ".maquina.json";
const VERSION = 1;
const WIDGET_TYPES: WidgetType[] = ["terminal", "files", "browser", "git", "ai-agent", "flowchart", "notes", "plugin", "clock", "calendar", "quota", "tasks", "system", "ports", "toolbox", "launcher", "macropad", "airplay", "android"];

interface LayoutNode {
  type: WidgetType;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  tilingColSpan?: 1 | 2 | 3;
  tilingHeight?: number;
  accent?: NodeAccentColor;
  config?: WidgetConfig;
}

export interface LayoutFile {
  maquina: number;
  name?: string;
  layoutMode?: Workspace["layoutMode"];
  tilingPreset?: Workspace["tilingPreset"];
  viewport?: Workspace["viewport"];
  nodes: LayoutNode[];
  /** pairs of indexes into `nodes` */
  connections?: { from: number; to: number; label?: string }[];
}

const usesBackslash = (p: string) => p.includes("\\");
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

/** Paths inside the project are stored relative ("./src") so the file works on any machine. */
function relativize(path: string | undefined, root: string): string | undefined {
  if (!path) return undefined;
  const p = norm(path);
  const r = norm(root);
  if (p.toLowerCase() === r.toLowerCase()) return ".";
  if (p.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return `./${p.slice(r.length + 1)}`;
  return undefined; // outside the project: personal to this machine, not shareable
}

function absolutize(path: string | undefined, root: string): string | undefined {
  if (!path) return undefined;
  if (path !== "." && !path.startsWith("./")) return undefined;
  const base = root.replace(/[\\/]+$/, "");
  if (path === ".") return base;
  const rest = path.slice(2);
  return usesBackslash(root) ? `${base}\\${rest.replace(/\//g, "\\")}` : `${base}/${rest}`;
}

function shareableConfig(type: WidgetType, c: WidgetConfig, root: string): WidgetConfig {
  // Deliberately an allow-list: API keys, chat history and git worktree branches must never reach the repo
  const out: WidgetConfig = {};
  if (type === "terminal") {
    if (c.shell) out.shell = c.shell;
    if (c.initCommand) out.initCommand = c.initCommand;
    const cwd = relativize(c.cwd, root);
    if (cwd) out.cwd = cwd;
  } else if (type === "files") {
    const cur = relativize(c.currentPath, root);
    if (cur) out.currentPath = cur;
  } else if (type === "browser") {
    if (c.url) out.url = c.url;
    if (c.searchEngine) out.searchEngine = c.searchEngine;
    if (c.browserZoom) out.browserZoom = c.browserZoom;
    if (c.viewportMode) out.viewportMode = c.viewportMode;
  } else if (type === "git") {
    const repo = relativize(c.repoPath, root);
    if (repo) out.repoPath = repo;
  } else if (type === "ai-agent") {
    if (c.agentMode) out.agentMode = c.agentMode;
    if (c.cliTool) out.cliTool = c.cliTool;
    if (c.apiProvider) out.apiProvider = c.apiProvider;
    if (c.apiModel) out.apiModel = c.apiModel;
    if (c.systemPrompt) out.systemPrompt = c.systemPrompt;
  } else if (type === "flowchart") {
    if (c.diagramMode) out.diagramMode = c.diagramMode;
    if (c.mermaidCode) out.mermaidCode = c.mermaidCode;
    if (c.flowBoxes) out.flowBoxes = c.flowBoxes;
    if (c.flowEdges) out.flowEdges = c.flowEdges;
  } else if (type === "plugin") {
    if (c.pluginId) out.pluginId = c.pluginId;
  } else if (type === "notes") {
    if (c.markdownNote) out.markdownNote = c.markdownNote;
    if (c.notesList) out.notesList = c.notesList;
    if (c.activeNoteId) out.activeNoteId = c.activeNoteId;
    if (c.snippets) out.snippets = c.snippets;
  } else if (type === "macropad") {
    if (c.snippets) out.snippets = c.snippets;
  } else if (type === "clock") {
    if (c.clockStyle) out.clockStyle = c.clockStyle;
    if (c.clockShowSeconds !== undefined) out.clockShowSeconds = c.clockShowSeconds;
    if (c.clock24h !== undefined) out.clock24h = c.clock24h;
  } else if (type === "airplay") {
    if (c.airplayServerName) out.airplayServerName = c.airplayServerName;
    if (c.airplayResolution) out.airplayResolution = c.airplayResolution;
    if (c.airplayFps) out.airplayFps = c.airplayFps;
    if (c.airplayRenderer) out.airplayRenderer = c.airplayRenderer;
    if (c.airplayAudio !== undefined) out.airplayAudio = c.airplayAudio;
    if (c.airplayBle !== undefined) out.airplayBle = c.airplayBle;
    if (c.airplayRotation !== undefined) out.airplayRotation = c.airplayRotation;
  } else if (type === "android") {
    if (c.androidAppPackage !== undefined) out.androidAppPackage = c.androidAppPackage;
    if (c.androidAppName) out.androidAppName = c.androidAppName;
    if (c.androidView) out.androidView = c.androidView;
  }
  return out;
}

export function serializeLayout(ws: Workspace): string {
  const nodes = ws.nodes.filter((node) => node.type !== "appimage");
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const file: LayoutFile = {
    maquina: VERSION,
    name: ws.name,
    layoutMode: ws.layoutMode,
    tilingPreset: ws.tilingPreset,
    viewport: ws.viewport,
    nodes: nodes.map((n) => ({
      type: n.type,
      title: n.title,
      x: Math.round(n.x),
      y: Math.round(n.y),
      width: Math.round(n.width),
      height: Math.round(n.height),
      ...(n.tilingColSpan ? { tilingColSpan: n.tilingColSpan } : {}),
      ...(n.tilingHeight ? { tilingHeight: n.tilingHeight } : {}),
      accent: n.accent,
      config: shareableConfig(n.type, n.config, ws.rootPath),
    })),
    connections: ws.connections
      .filter((c) => index.has(c.fromNodeId) && index.has(c.toNodeId))
      .map((c) => ({ from: index.get(c.fromNodeId)!, to: index.get(c.toNodeId)!, ...(c.label ? { label: c.label } : {}) })),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

const finite = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/** Turns the file into a ready-to-add workspace; throws a readable Error when the file is not usable. */
export function layoutToWorkspace(text: string, rootPath: string, id: string): Workspace {
  let raw: LayoutFile;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${LAYOUT_FILE} no es un JSON válido`);
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.nodes)) {
    throw new Error(`${LAYOUT_FILE} no tiene la lista "nodes"`);
  }
  if (raw.maquina !== VERSION) {
    throw new Error(`${LAYOUT_FILE} es de una versión que esta Maquina no entiende (${String(raw.maquina)})`);
  }

  const nodes: WorkspaceNode[] = [];
  const keep: number[] = []; // original index of every accepted node, to remap connections
  raw.nodes.forEach((n, i) => {
    if (!n || !WIDGET_TYPES.includes(n.type)) return;
    const c: WidgetConfig = { ...(n.config ?? {}) };
    if (n.type === "terminal") {
      c.cwd = absolutize(c.cwd, rootPath) ?? rootPath;
    }
    if (n.type === "files") c.currentPath = absolutize(c.currentPath, rootPath);
    if (n.type === "git") c.repoPath = absolutize(c.repoPath, rootPath);
    keep.push(i);
    nodes.push({
      id: `${id}-n${nodes.length}`,
      type: n.type,
      title: typeof n.title === "string" && n.title ? n.title.slice(0, 80) : n.type,
      x: finite(n.x, 40),
      y: finite(n.y, 40),
      width: Math.max(260, finite(n.width, 560)),
      height: Math.max(160, finite(n.height, 380)),
      zIndex: nodes.length + 1,
      tilingColSpan: n.tilingColSpan,
      tilingHeight: n.tilingHeight,
      accent: (n.accent ?? "cyan") as NodeAccentColor,
      config: c,
    });
  });
  if (!nodes.length) throw new Error(`${LAYOUT_FILE} no contiene ventanas reconocibles`);

  const remap = new Map(keep.map((orig, i) => [orig, i]));
  const connections: NodeConnection[] = [];
  for (const c of raw.connections ?? []) {
    const a = remap.get(c.from);
    const b = remap.get(c.to);
    if (a === undefined || b === undefined || a === b) continue;
    connections.push({ id: `${id}-c${connections.length}`, fromNodeId: nodes[a].id, toNodeId: nodes[b].id, label: c.label });
  }

  const name = (typeof raw.name === "string" && raw.name.trim()) || rootPath.split(/[\\/]/).filter(Boolean).pop() || "Proyecto";
  return {
    id,
    name,
    icon: "terminal",
    badge: name.slice(0, 4).toUpperCase(),
    rootPath,
    layoutMode: raw.layoutMode === "tiling" ? "tiling" : "canvas",
    tilingPreset: raw.tilingPreset ?? "grid-2x2",
    viewport: raw.viewport && Number.isFinite(raw.viewport.zoom) ? raw.viewport : { x: 0, y: 0, zoom: 1 },
    nodes,
    connections,
    createdAt: Date.now(),
  };
}

export const layoutFilePath = (root: string) =>
  `${root.replace(/[\\/]+$/, "")}${usesBackslash(root) ? "\\" : "/"}${LAYOUT_FILE}`;

export async function saveLayoutFile(ws: Workspace): Promise<string> {
  const path = layoutFilePath(ws.rootPath);
  await writeTextFile(path, serializeLayout(ws));
  return path;
}

export async function readLayoutFile(root: string): Promise<string> {
  return readTextFile(layoutFilePath(root));
}
