export const BOT_PANES = ["browser", "files", "settings", "voice"] as const;
export type BotPane = typeof BOT_PANES[number];
export interface BotSidePanelState { open: boolean; panes: BotPane[]; selected: BotPane | null; width: number; maximized: boolean }
export const emptyBotSidePanel = (): BotSidePanelState => ({ open: false, panes: [], selected: null, width: 420, maximized: false });
export function normalizeBotSidePanel(value: unknown): BotSidePanelState {
  const v = (value ?? {}) as Partial<BotSidePanelState>;
  const panes = Array.isArray(v.panes) ? [...new Set(v.panes.filter((p) => BOT_PANES.includes(p)))] : [];
  return { open: v.open === true, panes, selected: panes.includes(v.selected!) ? v.selected! : panes[0] ?? null,
    width: typeof v.width === "number" && Number.isFinite(v.width) ? Math.min(1000, Math.max(300, v.width)) : 420, maximized: v.maximized === true };
}
export function openBotPane(state: BotSidePanelState, pane: BotPane): BotSidePanelState {
  return { ...state, open: true, panes: state.panes.includes(pane) ? state.panes : [...state.panes, pane], selected: pane };
}
export function closeBotPane(state: BotSidePanelState, pane: BotPane): BotSidePanelState {
  const index = state.panes.indexOf(pane);
  const panes = state.panes.filter((p) => p !== pane);
  return { ...state, panes, selected: state.selected === pane ? panes[Math.min(index, panes.length - 1)] ?? null : state.selected, maximized: panes.length ? state.maximized : false };
}
/** A side panel as stored: the Voice tab is not restored, because its conversation ends with the window. */
export function restoreBotSidePanel(value: unknown): BotSidePanelState {
  const state = normalizeBotSidePanel(value);
  return state.panes.includes("voice") ? closeBotPane(state, "voice") : state;
}
