import { create } from "zustand";
import { MAX_CUSTOM, readSaved, type CustomBot } from "../lib/mascot/obaCustom.ts";

/** The Open Bot Avatar bots you made or imported. Only valid ones are ever in here (the editor checks before it saves). */
const KEY = "maquina.mascot.custombots.v1";

function load(): CustomBot[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: CustomBot[] = [];
    for (const item of raw.slice(0, MAX_CUSTOM)) {
      const bot = readSaved(item);
      if (bot && !seen.has(bot.id)) {
        seen.add(bot.id);
        out.push(bot);
      }
    }
    return out;
  } catch {
    return [];
  }
}

interface CustomBotsState {
  bots: CustomBot[];
  /** false when the limit is reached */
  add: (bot: CustomBot) => boolean;
  update: (id: string, patch: Partial<Pick<CustomBot, "name" | "path" | "eyes" | "color">>) => void;
  remove: (id: string) => void;
}

export const useCustomBotsStore = create<CustomBotsState>((set, get) => {
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(get().bots));
    } catch {
      // not remembered
    }
  };
  return {
    bots: load(),
    add: (bot) => {
      if (get().bots.length >= MAX_CUSTOM || get().bots.some((b) => b.id === bot.id)) return false;
      set((s) => ({ bots: [...s.bots, bot] }));
      save();
      return true;
    },
    update: (id, patch) => {
      set((s) => ({ bots: s.bots.map((b) => (b.id === id ? { ...b, ...patch } : b)) }));
      save();
    },
    remove: (id) => {
      set((s) => ({ bots: s.bots.filter((b) => b.id !== id) }));
      save();
    },
  };
});
