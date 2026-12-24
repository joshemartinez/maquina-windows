import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { SnapshotFileStat } from "../lib/tauriBridge";

/** One stretch of work of an agent in a terminal pane: what the files looked like before and after it. */
export interface AgentTurn {
  id: string;
  paneId: string;
  agentId: string;
  agentName: string;
  /** Folder the snapshots were taken in (inside the repository) */
  repo: string;
  from: string;
  to: string;
  startedAt: number;
  endedAt: number;
  files: SnapshotFileStat[];
  /** Put back with "Deshacer turno" */
  undoneAt?: number;
}

const MAX_TURNS = 150;

interface State {
  turns: AgentTurn[];
  record: (turn: AgentTurn) => void;
  markUndone: (id: string) => void;
  forgetPane: (paneId: string) => void;
}

export const useTerminalTurnStore = create<State>()(persist((set) => ({
  turns: [],
  record: (turn) => set((s) => ({ turns: [...s.turns.filter((t) => t.id !== turn.id), turn].slice(-MAX_TURNS) })),
  markUndone: (id) => set((s) => ({ turns: s.turns.map((t) => t.id === id ? { ...t, undoneAt: Date.now() } : t) })),
  forgetPane: (paneId) => set((s) => s.turns.some((t) => t.paneId === paneId) ? { turns: s.turns.filter((t) => t.paneId !== paneId) } : s),
}), {
  name: "maquina_terminal_turns_v1",
  version: 1,
  storage: createJSONStorage(() => localStorage),
}));

/** Lines added and removed and files touched by a turn (binary files count as a file without lines). */
export function turnTotals(turn: Pick<AgentTurn, "files">): { files: number; added: number; removed: number } {
  return turn.files.reduce((acc, file) => ({
    files: acc.files + 1,
    added: acc.added + (file.added ?? 0),
    removed: acc.removed + (file.removed ?? 0),
  }), { files: 0, added: 0, removed: 0 });
}

/** The newest turn of a pane that changed something, if any. */
export const latestPaneTurn = (turns: AgentTurn[], paneId: string): AgentTurn | undefined => {
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].paneId === paneId) return turns[i];
  return undefined;
};
