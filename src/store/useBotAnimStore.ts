import { create } from "zustand";
import { useMascotStore } from "./useMascotStore";

/** What a bot does when the pointer comes over it: greets and follows it with its eyes, only follows it, or stays put */
export type HoverStyle = "wave" | "follow" | "none";

export const HOVER_STYLES: HoverStyle[] = ["wave", "follow", "none"];
export const HOVER_STYLE_LABEL: Record<HoverStyle, string> = {
  wave: "Saluda y te sigue con la mirada",
  follow: "Solo te sigue con la mirada",
  none: "Se queda quieto",
};

const isHoverStyle = (v: unknown): v is HoverStyle => v === "wave" || v === "follow" || v === "none";

/** One bot's own choice; anything missing follows the desktop bot's settings */
export interface BotAnim {
  hover?: HoverStyle;
}

interface BotAnimState {
  byBot: Record<string, BotAnim>;
  /** a bot showing its thinking animation for a moment, so a choice can be seen at once */
  preview: { agentId: string; until: number } | null;
  set: (agentId: string, patch: Partial<BotAnim>) => void;
  /** forget a choice (back to the desktop bot's setting) */
  reset: (agentId: string, key: keyof BotAnim) => void;
  showPreview: (agentId: string, ms?: number) => void;
}

const KEY = "maquina_bot_anim_v1";

function load(): Record<string, BotAnim> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, BotAnim> = {};
    for (const [id, v] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
      const anim: BotAnim = {};
      if (isHoverStyle(v?.hover)) anim.hover = v.hover;
      out[id] = anim;
    }
    return out;
  } catch {
    return {};
  }
}

function save(byBot: Record<string, BotAnim>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(byBot));
  } catch {
    // storage blocked: the choice holds for this session
  }
}

let previewTimer: ReturnType<typeof setTimeout> | null = null;

export const useBotAnimStore = create<BotAnimState>((set, get) => ({
  byBot: load(),
  preview: null,
  set: (agentId, patch) => {
    const byBot = { ...get().byBot, [agentId]: { ...get().byBot[agentId], ...patch } };
    save(byBot);
    set({ byBot });
  },
  reset: (agentId, key) => {
    const own = { ...get().byBot[agentId] };
    delete own[key];
    const byBot = { ...get().byBot, [agentId]: own };
    save(byBot);
    set({ byBot });
  },
  showPreview: (agentId, ms = 3200) => {
    if (previewTimer) clearTimeout(previewTimer);
    set({ preview: { agentId, until: Date.now() + ms } });
    previewTimer = setTimeout(() => set({ preview: null }), ms);
  },
}));

// the desktop dock and the dynamic island run in their own windows: a choice made in Maquina reaches their faces too
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) useBotAnimStore.setState({ byBot: load() });
  });
}

/** What a bot does under the pointer: its own choice, or greeting by default */
export function useHoverStyle(agentId: string | null | undefined): HoverStyle {
  const own = useBotAnimStore((s) => (agentId ? s.byBot[agentId]?.hover : undefined));
  const follow = useMascotStore((s) => s.followCursor);
  return own ?? (follow ? "wave" : "none");
}

/** Whether this bot is showing its thinking animation as a preview right now */
export function usePreviewing(agentId: string | null | undefined): boolean {
  return useBotAnimStore((s) => !!agentId && s.preview?.agentId === agentId);
}
