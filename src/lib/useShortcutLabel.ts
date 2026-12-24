import { useSettingsStore } from "../store/useSettingsStore";
import { formatCombo, getCombo, ShortcutId, SHORTCUT_DEFS } from "./shortcuts";
import type { WidgetType } from "../types/workspace";

/** Current combo of a shortcut as display text ("Alt T"), following the user's overrides. */
export function useShortcutLabel(id: ShortcutId): string {
  const overrides = useSettingsStore((s) => s.shortcutOverrides);
  return formatCombo(getCombo(id, overrides));
}

/** Lookup for several shortcuts at once (e.g. one per tool in a list). */
export function useShortcutLabels(): {
  byId: (id: ShortcutId) => string;
  byWidget: (type: WidgetType) => string;
} {
  const overrides = useSettingsStore((s) => s.shortcutOverrides);
  const byId = (id: ShortcutId) => formatCombo(getCombo(id, overrides));
  return {
    byId,
    byWidget: (type) => {
      const def = SHORTCUT_DEFS.find((d) => d.widget === type);
      return def ? byId(def.id) : "";
    },
  };
}
