import { create } from "zustand";
import type { DirectorSource, DirectorWorkspaceContext } from "../lib/workspaceDirector";

// Git supplies the exact file or branch currently open in each widget.
type DiffReader = () => Promise<DirectorSource | undefined>;
const diffReaders = new Map<string, DiffReader>();

export function registerWorkspaceDiff(nodeId: string, reader: DiffReader) {
  diffReaders.set(nodeId, reader);
  return () => {
    if (diffReaders.get(nodeId) === reader) diffReaders.delete(nodeId);
  };
}

export async function readWorkspaceDiff(nodeId: string) {
  return diffReaders.get(nodeId)?.();
}

const TEAM_LINKS_KEY = "maquina_director_space_replies_v1";
function loadTeamRequests(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(TEAM_LINKS_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

interface WorkspaceDirectorState {
  context: DirectorWorkspaceContext | null;
  setContext: (context: DirectorWorkspaceContext | null) => void;
  teamRequests: Record<string, string>;
  linkTeamRequest: (messageId: string, workspaceId: string) => void;
}

export const useWorkspaceDirectorStore = create<WorkspaceDirectorState>((set, get) => ({
  context: null,
  setContext: (context) => set({ context }),
  teamRequests: loadTeamRequests(),
  linkTeamRequest: (messageId, workspaceId) => {
    const entries = Object.entries({ ...get().teamRequests, [messageId]: workspaceId }).slice(-100);
    const teamRequests = Object.fromEntries(entries);
    try { localStorage.setItem(TEAM_LINKS_KEY, JSON.stringify(teamRequests)); } catch {}
    set({ teamRequests });
  },
}));
