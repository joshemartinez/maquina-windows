import { normalizeLayout, paneIds, type TerminalLayout } from "./terminalLayout.ts";
import type { WorkspaceIconId } from "../types/workspace.ts";

export type Workstation = { id: string; workspaceId: string; name: string; layout: TerminalLayout; activePaneId: string; maximizedPaneId?: string; root?: string; icon?: WorkspaceIconId;
  /** Put away: off the tab bar but still running; it comes back when one of its agents needs the user */
  parked?: boolean };
export type TerminalWorkspaceData = { stations: Workstation[]; activeByWorkspace: Record<string, string> };

/** The tab on show in a space; parked tabs are never on show. */
export function activeTerminal(data: TerminalWorkspaceData, workspaceId: string) {
  return data.stations.find((station) => station.workspaceId === workspaceId && station.id === data.activeByWorkspace[workspaceId] && !station.parked)
    ?? data.stations.find((station) => station.workspaceId === workspaceId && !station.parked);
}

/** Legacy sessions stay unclaimed until the workspace store has loaded its active space. */
export function migrateTerminalWorkspaces(persisted: unknown): TerminalWorkspaceData {
  const saved = (persisted ?? {}) as Partial<TerminalWorkspaceData> & { activeId?: string };
  const stations = Array.isArray(saved.stations) ? saved.stations.flatMap((station) => {
    if (!station || typeof station.id !== "string") return [];
    const layout = normalizeLayout(station.layout);
    if (!layout) return [];
    const ids = paneIds(layout);
    return [{ ...station, layout, workspaceId: typeof station.workspaceId === "string" ? station.workspaceId : "", name: typeof station.name === "string" ? station.name : "Terminal", activePaneId: ids.includes(station.activePaneId) ? station.activePaneId : ids[0], maximizedPaneId: ids.includes(station.maximizedPaneId ?? "") ? station.maximizedPaneId : undefined }];
  }) : [];
  const activeByWorkspace: Record<string, string> = {};
  for (const station of stations) {
    if (!activeByWorkspace[station.workspaceId]) activeByWorkspace[station.workspaceId] = station.id;
    if (saved.activeByWorkspace?.[station.workspaceId] === station.id || saved.activeId === station.id) activeByWorkspace[station.workspaceId] = station.id;
  }
  return { stations, activeByWorkspace };
}

export function claimLegacyTerminals(data: TerminalWorkspaceData, workspaceId: string): TerminalWorkspaceData {
  if (!workspaceId || !data.stations.some((station) => !station.workspaceId)) return data;
  const stations = data.stations.map((station) => station.workspaceId ? station : { ...station, workspaceId });
  const activeByWorkspace = { ...data.activeByWorkspace };
  activeByWorkspace[workspaceId] ||= activeByWorkspace[""] || stations.find((station) => station.workspaceId === workspaceId)!.id;
  delete activeByWorkspace[""];
  return { stations, activeByWorkspace };
}
