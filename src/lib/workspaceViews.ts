import type { Workspace, WorkspaceLayout, WorkspaceNode, WorkspaceSavedView, WorkspaceViewLayout } from "../types/workspace.ts";

export function workspaceViewNodes(workspace: Workspace): WorkspaceNode[] {
  const view = workspace.savedViews?.find((item) => item.id === workspace.activeViewId);
  if (!view) return workspace.nodes;
  const ids = new Set(view.nodeIds);
  return workspace.nodes.filter((node) => ids.has(node.id));
}

export function workspaceViewLayout(workspace: WorkspaceLayout): WorkspaceViewLayout {
  return {
    layoutMode: workspace.layoutMode,
    tilingPreset: workspace.tilingPreset,
    viewport: workspace.viewport,
    frames: workspace.nodes.map(({ id, x, y, width, height, zIndex, minimized, tilingColSpan, tilingHeight }) => ({
      id, frame: { x, y, width, height, zIndex, minimized, tilingColSpan, tilingHeight },
    })),
  };
}

function restoreLayout(workspace: Workspace, layout?: WorkspaceViewLayout): Workspace {
  if (!layout) return workspace;
  const byId = new Map(workspace.nodes.map((node) => [node.id, node]));
  const nodes = layout.frames.flatMap(({ id, frame }) => {
    const node = byId.get(id);
    if (!node) return [];
    byId.delete(id);
    return [{ ...node, ...frame, maximized: false }];
  });
  return {
    ...workspace,
    layoutMode: layout.layoutMode,
    tilingPreset: layout.tilingPreset,
    viewport: layout.viewport,
    nodes: [...nodes, ...byId.values()],
  };
}

export function switchWorkspaceView(workspace: Workspace, id?: string): Workspace {
  if (workspace.activeViewId === id) return workspace;
  const target = workspace.savedViews?.find((view) => view.id === id);
  if (id && !target) return workspace;
  const current = workspaceViewLayout(workspace);
  const next = restoreLayout(workspace, target?.layout ?? workspace.allWidgetsLayout);
  return {
    ...next,
    activeViewId: id,
    allWidgetsLayout: workspace.activeViewId ? workspace.allWidgetsLayout : current,
    savedViews: workspace.savedViews?.map((view) =>
      view.id === workspace.activeViewId ? { ...view, layout: current } : view),
  };
}

export function saveWorkspaceView(workspace: Workspace, id: string, name: string, nodeIds: string[]): Workspace {
  const included = new Set(nodeIds);
  const views = workspace.savedViews ?? [];
  const existing = views.find((view) => view.id === id);
  const view: WorkspaceSavedView = {
    id,
    name: name.trim(),
    nodeIds: workspace.nodes.filter((node) => included.has(node.id)).map((node) => node.id),
    layout: existing?.layout ?? workspaceViewLayout(workspace),
  };
  if (!view.name) return workspace;
  const next = { ...workspace, savedViews: existing
    ? views.map((item) => item.id === id ? view : item)
    : [...views, view] };
  const restored = switchWorkspaceView(next, id);
  return {
    ...restored,
    nodes: restored.nodes.map((node) => included.has(node.id) && !existing?.nodeIds.includes(node.id)
      ? { ...node, minimized: false } : node),
  };
}

export function removeWorkspaceView(workspace: Workspace, id: string): Workspace {
  const next = workspace.activeViewId === id ? switchWorkspaceView(workspace) : workspace;
  return { ...next, savedViews: next.savedViews?.filter((view) => view.id !== id) };
}

export function setWorkspaceViewMembership(workspace: Workspace, id: string, included: boolean): Workspace {
  if (!workspace.activeViewId && included) return workspace;
  return {
    ...workspace,
    savedViews: workspace.savedViews?.map((view) => {
      if (included) {
        if (view.id !== workspace.activeViewId || view.nodeIds.includes(id)) return view;
        return { ...view, nodeIds: [...view.nodeIds, id] };
      }
      return {
        ...view,
        nodeIds: view.nodeIds.filter((nodeId) => nodeId !== id),
        layout: { ...view.layout, frames: view.layout.frames.filter((entry) => entry.id !== id) },
      };
    }),
    allWidgetsLayout: !included && workspace.allWidgetsLayout
      ? { ...workspace.allWidgetsLayout, frames: workspace.allWidgetsLayout.frames.filter((entry) => entry.id !== id) }
      : workspace.allWidgetsLayout,
  };
}
