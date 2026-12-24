import { create } from "zustand";
import type { UsageSectionId } from "../lib/usageAnalytics";
import type { UsageWidgetSource } from "../lib/usageWidget";

/** Open/closed state of the app-level panels that are not tied to a widget. */
interface UiState {
  recorderOpen: boolean;
  usageOpen: boolean;
  usageSection: UsageSectionId;
  usageFocusSource: UsageWidgetSource | null;
  usageFocusTick: number;
  directorOpen: boolean;
  remoteOpen: boolean;
  setPanel: (panel: "recorder" | "usage" | "director" | "remote", open: boolean) => void;
  openUsage: (section?: UsageSectionId, focusSource?: UsageWidgetSource | null) => void;
  setUsageSection: (section: UsageSectionId) => void;
  clearUsageFocusSource: () => void;
}

export const useUiStore = create<UiState>((set) => ({
  recorderOpen: false,
  usageOpen: false,
  usageSection: "overview",
  usageFocusSource: null,
  usageFocusTick: 0,
  directorOpen: false,
  remoteOpen: false,
  setPanel: (panel, open) =>
    set((state) => {
      if (panel === "usage" && open) {
        return { usageOpen: true, usageFocusTick: state.usageFocusTick + 1 };
      }
      return { [`${panel}Open`]: open } as Partial<UiState>;
    }),
  openUsage: (section = "overview", focusSource = null) =>
    set((state) => ({
      usageOpen: true,
      usageSection: section,
      usageFocusSource: focusSource,
      usageFocusTick: state.usageFocusTick + 1,
    })),
  setUsageSection: (section) => set({ usageSection: section }),
  clearUsageFocusSource: () => set({ usageFocusSource: null }),
}));
