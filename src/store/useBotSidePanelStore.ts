import { create } from "zustand";
import { emptyBotSidePanel, normalizeBotSidePanel, openBotPane, closeBotPane, restoreBotSidePanel, type BotPane, type BotSidePanelState } from "../lib/botSidePanel";
const KEY = "maquina:bot-side-panels:v1";
function load(): Record<string, BotSidePanelState> {
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? "{}"); return Object.fromEntries(Object.entries(v).map(([id, s]) => [id, restoreBotSidePanel(s)])); } catch { return {}; }
}
export const EMPTY_BOT_PANEL = emptyBotSidePanel();
export const useBotSidePanelStore = create<{
  byBot: Record<string, BotSidePanelState>;
  update: (id: string, change: (state: BotSidePanelState) => BotSidePanelState) => void;
  toggle: (id: string) => void;
  openPane: (id: string, pane: BotPane) => void;
  closePane: (id: string, pane: BotPane) => void;
}>((set, get) => ({
  byBot: load(),
  update: (id, change) => set((s) => {
    const byBot = { ...s.byBot, [id]: normalizeBotSidePanel(change(s.byBot[id] ?? emptyBotSidePanel())) };
    try { localStorage.setItem(KEY, JSON.stringify(byBot)); } catch { /* page-only state */ }
    return { byBot };
  }),
  toggle: (id) => get().update(id, (s) => ({ ...s, open: !s.open, maximized: s.open ? false : s.maximized })),
  openPane: (id, pane) => get().update(id, (s) => openBotPane(s, pane)),
  closePane: (id, pane) => get().update(id, (s) => closeBotPane(s, pane)),
}));
