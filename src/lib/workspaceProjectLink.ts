import type { Workspace } from "../types/workspace.ts";

function folderKey(path: string) {
  const value = path.trim();
  const windows = /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}/.test(value);
  return windows
    ? value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
    : value.replace(/\/+$/, "") || (value.startsWith("/") ? "/" : "");
}

export function sameWorkspaceFolder(first: string, second: string) {
  const path = folderKey(first);
  return !!path && path === folderKey(second);
}

export function matchingTerminalWorkspace(source: Workspace, workspaces: Workspace[], detachedIds: string[]) {
  const candidates = workspaces.filter((workspace) =>
    workspace.kind === "terminal" && !detachedIds.includes(workspace.id) &&
    sameWorkspaceFolder(source.rootPath, workspace.rootPath));
  const owner = (id: string) => workspaces.find((workspace) =>
    workspace.kind !== "terminal" && workspace.terminalWorkspaceId === id &&
    sameWorkspaceFolder(workspace.rootPath, source.rootPath));
  return candidates.find((workspace) => workspace.id === source.terminalWorkspaceId)
    ?? candidates.find((workspace) => workspace.id === `${source.id}-terminal` && !owner(workspace.id))
    ?? candidates.find((workspace) => !owner(workspace.id));
}

/** The Spaces workspace a terminal workspace opens with: its linked one, else one of the same folder not linked to another terminal. */
export function matchingCanvasWorkspace(terminal: Workspace, workspaces: Workspace[], detachedIds: string[]) {
  const linked = linkedCanvasWorkspace(terminal, workspaces, detachedIds);
  if (linked) return linked;
  const owned = (workspace: Workspace) => workspaces.some((other) => other.kind === "terminal" &&
    other.id === workspace.terminalWorkspaceId && sameWorkspaceFolder(other.rootPath, workspace.rootPath));
  return workspaces.find((workspace) => workspace.kind !== "terminal" && !detachedIds.includes(workspace.id) &&
    sameWorkspaceFolder(terminal.rootPath, workspace.rootPath) && !owned(workspace));
}

export function linkedCanvasWorkspace(terminal: Workspace, workspaces: Workspace[], detachedIds: string[]) {
  return workspaces.find((workspace) => workspace.kind !== "terminal" &&
    !detachedIds.includes(workspace.id) && workspace.terminalWorkspaceId === terminal.id &&
    sameWorkspaceFolder(workspace.rootPath, terminal.rootPath));
}
