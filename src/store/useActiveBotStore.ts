import { create } from "zustand";
import { DIRECTOR_ID, type TeamAgent } from "../lib/team";
import { useTeamStore } from "./useTeamStore";
import { useMascotStore } from "./useMascotStore";

/** The bot that lives on the desktop: its avatar is the mascot, and clicking the mascot talks to it. */
const KEY = "maquina_active_bot_v1";

function load(): string {
  try {
    const id = localStorage.getItem(KEY) || "";
    // the built-in Director is gone: whoever still pointed at it starts with no desktop bot
    return id === DIRECTOR_ID ? "" : id;
  } catch {
    return "";
  }
}

interface ActiveBotState {
  id: string;
  /** Makes `agent` the desktop bot; its avatar (when it has one) becomes the mascot's look */
  activate: (agent: TeamAgent) => void;
}

/**
 * The bot that answers from the desktop (the floating chat, voice, the mascot): the desktop bot when it still exists,
 * otherwise the first bot of the team; null while the user has made none.
 */
export function leadBotId(activeId: string, agents: readonly TeamAgent[]): string | null {
  if (agents.some((a) => a.id === activeId)) return activeId;
  return agents[0]?.id ?? null;
}

export const useLeadBotId = () => {
  const activeId = useActiveBotStore((s) => s.id);
  const agents = useTeamStore((s) => s.agents);
  return leadBotId(activeId, agents);
};

export const useActiveBotStore = create<ActiveBotState>((set) => ({
  id: load(),
  activate: (agent) => {
    try {
      localStorage.setItem(KEY, agent.id);
    } catch {
      // storage blocked: holds for this session
    }
    if (agent.avatar) useMascotStore.getState().setSource(structuredClone(agent.avatar));
    set({ id: agent.id });
  },
}));
