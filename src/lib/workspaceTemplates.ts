import type { WidgetConfig, WidgetType, WorkspaceLayout, WorkspaceNode } from "../types/workspace.ts";
import { workspaceViewLayout } from "./workspaceViews.ts";

export const BUILTIN_WORKSPACE_TEMPLATES = [
  { id: "terminal", name: "Terminal", summary: "Una terminal en la carpeta del proyecto.", widgets: ["terminal"] },
  { id: "web", name: "Desarrollo web", summary: "Archivos, Git, terminal y navegador.", widgets: ["files", "git", "terminal", "browser"] },
  { id: "research", name: "Investigación", summary: "Navegador, notas y agente IA.", widgets: ["browser", "notes", "ai-agent"] },
  { id: "blank", name: "En blanco", summary: "Un pizarrón vacío para organizarlo a tu manera.", widgets: [] },
] as const satisfies { id: string; name: string; summary: string; widgets: readonly WidgetType[] }[];

export type WorkspaceTemplate = {
  id: string;
  name: string;
  layout: WorkspaceLayout;
};

function reusableConfig({ type, config }: WorkspaceNode): WidgetConfig {
  switch (type) {
    case "terminal":
      return {
        shell: /^(powershell|cmd|git-bash|bash|wsl)(:[\w.-]+)?$/.test(config.shell ?? "") ? config.shell : undefined,
        terminalFontSize: config.terminalFontSize,
        terminalCommandInput: config.terminalCommandInput,
      };
    case "browser":
      return { viewportMode: config.viewportMode, browserZoom: config.browserZoom, browserSidebar: config.browserSidebar, searchEngine: config.searchEngine };
    case "ai-agent":
      return { agentMode: config.agentMode, cliTool: config.cliTool };
    case "clock":
      return { clockStyle: config.clockStyle, clockShowSeconds: config.clockShowSeconds, clock24h: config.clock24h };
    case "plugin":
      return { pluginId: config.pluginId };
    case "flowchart":
      return { diagramMode: config.diagramMode };
    default:
      return {};
  }
}

export function captureWorkspaceTemplate(workspace: WorkspaceLayout, id: string, name: string): WorkspaceTemplate {
  return {
    id,
    name: name.trim(),
    layout: {
      layoutMode: workspace.layoutMode,
      tilingPreset: workspace.tilingPreset,
      viewport: workspace.viewport,
      nodes: workspace.nodes.filter((node) => node.type !== "appimage")
        .map((node) => ({ ...node, config: reusableConfig(node), maximized: false })),
      connections: workspace.connections,
      activeViewId: workspace.activeViewId,
      allWidgetsLayout: workspace.allWidgetsLayout,
      savedViews: workspace.savedViews?.map((view) =>
        view.id === workspace.activeViewId ? { ...view, layout: workspaceViewLayout(workspace) } : view),
    },
  };
}

export function instantiateWorkspaceTemplate(layout: WorkspaceLayout, workspaceId: string, defaults: (type: WidgetType) => WidgetConfig): WorkspaceLayout {
  const ids = new Map(layout.nodes.map((node, index) => [node.id, `${workspaceId}-widget-${index}`]));
  function remapView(view: WorkspaceLayout["allWidgetsLayout"]) {
    if (!view) return undefined;
    return { ...view, frames: view.frames.flatMap((entry) => {
      const id = ids.get(entry.id);
      return id ? [{ ...entry, id }] : [];
    }) };
  }
  return {
    ...layout,
    nodes: layout.nodes.map((node) => ({
      ...node,
      id: ids.get(node.id)!,
      config: Object.fromEntries([
        ...Object.entries(defaults(node.type)),
        ...Object.entries(reusableConfig(node)).filter(([, value]) => value !== undefined),
      ]),
    })),
    connections: layout.connections.flatMap((connection, index) => {
      const fromNodeId = ids.get(connection.fromNodeId);
      const toNodeId = ids.get(connection.toNodeId);
      return fromNodeId && toNodeId ? [{ ...connection, id: `${workspaceId}-connection-${index}`, fromNodeId, toNodeId }] : [];
    }),
    allWidgetsLayout: remapView(layout.allWidgetsLayout),
    savedViews: layout.savedViews?.map((view) => ({
      ...view,
      layout: remapView(view.layout)!,
      nodeIds: view.nodeIds.flatMap((id) => ids.get(id) ?? []),
    })),
  };
}
