import { create } from "zustand";

/** The same task given to several agents, each in its own worktree, to keep the best result. Kept across restarts. */

export interface RaceEntry { agentId: string; label: string; paneId: string; cwd: string; state: "running" | "kept" | "discarded" }
export interface Race { id: string; task: string; repo: string; workspaceId: string; createdAt: number; entries: RaceEntry[] }

const KEY = "maquina.agent.races.v1";
const load = (): Race[] => { try { const v = JSON.parse(localStorage.getItem(KEY) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };

interface RaceState {
  races: Race[];
  add: (race: Race) => void;
  setEntry: (raceId: string, paneId: string, patch: Partial<RaceEntry>) => void;
  remove: (raceId: string) => void;
}

export const useAgentRaceStore = create<RaceState>((set, get) => {
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(get().races.slice(-20))); } catch { /* storage full */ } };
  return {
    races: load(),
    add: (race) => { set((s) => ({ races: [...s.races, race] })); save(); },
    setEntry: (raceId, paneId, patch) => {
      set((s) => ({ races: s.races.map((r) => r.id !== raceId ? r : { ...r, entries: r.entries.map((e) => e.paneId === paneId ? { ...e, ...patch } : e) }) }));
      save();
    },
    remove: (raceId) => { set((s) => ({ races: s.races.filter((r) => r.id !== raceId) })); save(); },
  };
});
