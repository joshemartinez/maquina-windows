import { create } from "zustand";

/**
 * Up to when the user has read each bot's own chat (the time of the newest message they saw there). A bot whose
 * newest answer is later than that shows as unread in the bots list. Kept on this device.
 */
const KEY = "maquina:bots-seen:v1";

function load(): Record<string, number> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

interface BotsSeenState {
  seen: Record<string, number>;
  /** marks a bot's chat read up to `at` (never moves back) */
  markSeen: (agentId: string, at: number) => void;
}

export const useBotsSeen = create<BotsSeenState>((set, get) => ({
  seen: load(),
  markSeen: (agentId, at) => {
    if ((get().seen[agentId] ?? 0) >= at) return;
    const seen = { ...get().seen, [agentId]: at };
    try {
      localStorage.setItem(KEY, JSON.stringify(seen));
    } catch {
      // storage blocked: holds for this session
    }
    set({ seen });
  },
}));
