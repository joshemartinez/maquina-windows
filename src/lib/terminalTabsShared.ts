import type { TerminalWorkspaceData } from "./terminalWorkspaces.ts";

/**
 * The terminal tabs are shared with t3r, the console version of the terminal: both publish the same document
 * (`terminal-tabs.json` in the app data folder) and both show the shells of the same background host, so a tab
 * opened, split, renamed or closed in one appears in the other.
 */
export interface SharedTabsDoc extends TerminalWorkspaceData {
  rev: number;
  /** Who wrote this revision. */
  by: "app" | "tui" | string;
  workspaces?: SharedSpace[];
  activeWorkspaceId?: string;
  /** The app's colour theme, so t3r can look the same: a theme id of src/themes and the mode on show. */
  theme?: { id: string; mode: "light" | "dark" };
}

export interface SharedSpace { id: string; name: string; rootPath?: string }

export function buildSharedTabs(data: TerminalWorkspaceData, workspaces: SharedSpace[], activeWorkspaceId: string, rev: number, theme?: SharedTabsDoc["theme"]): SharedTabsDoc {
  return {
    rev,
    by: "app",
    stations: data.stations,
    activeByWorkspace: data.activeByWorkspace,
    workspaces: workspaces.map(({ id, name, rootPath }) => ({ id, name, ...(rootPath ? { rootPath } : {}) })),
    activeWorkspaceId,
    ...(theme ? { theme } : {}),
  };
}

/** The tabs t3r published, when they are new to this app (null otherwise). */
export function foreignTabs(text: string | null, lastSeen: string): SharedTabsDoc | null {
  if (!text || text === lastSeen) return null;
  try {
    const doc = JSON.parse(text) as SharedTabsDoc;
    if (!doc || doc.by !== "tui" || !Array.isArray(doc.stations)) return null;
    return doc;
  } catch {
    return null;
  }
}
