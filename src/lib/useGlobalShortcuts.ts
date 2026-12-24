import { useEffect } from "react";
import { eventMatches, getCombo, isShortcutCapturing, SHORTCUT_DEFS, ShortcutId } from "./shortcuts";
import { useSettingsStore } from "../store/useSettingsStore";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { useMascotStore } from "../store/useMascotStore";
import { useStudioStore } from "../store/useStudioStore";

const ZOOM_MIN = 0.75;
const ZOOM_MAX = 1.5;

function run(id: ShortcutId) {
  const settings = useSettingsStore.getState();
  const workspace = useWorkspaceStore.getState();
  const def = SHORTCUT_DEFS.find((d) => d.id === id);

  if (def?.widget) {
    workspace.addNode(def.widget);
    return;
  }
  switch (id) {
    case "commandPalette":
      workspace.setCommandPaletteOpen(!workspace.commandPaletteOpen);
      break;
    case "openSettings":
      if (workspace.commandPaletteOpen) workspace.setCommandPaletteOpen(false);
      settings.openSettings();
      break;
    case "recordScreen": {
      // while recording it stops; otherwise it opens the recording panel
      const studio = useStudioStore.getState();
      if (studio.phase === "recording" || studio.phase === "paused" || studio.phase === "countdown") void studio.stop();
      else if (studio.phase === "idle") studio.setPopover(!studio.popoverOpen);
      break;
    }
    case "toggleMascot":
      useMascotStore.getState().toggle();
      break;
    case "zoomIn":
      settings.updatePreferences({ zoomLevel: Math.min(ZOOM_MAX, Number((settings.zoomLevel + 0.1).toFixed(2))) });
      break;
    case "zoomOut":
      settings.updatePreferences({ zoomLevel: Math.max(ZOOM_MIN, Number((settings.zoomLevel - 0.1).toFixed(2))) });
      break;
    case "zoomReset":
      settings.updatePreferences({ zoomLevel: 1 });
      break;
  }
}

/** One window-level listener for every rebindable shortcut; the combos come from the settings store. */
export function useGlobalShortcuts() {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isShortcutCapturing() || e.isComposing) return;
      const overrides = useSettingsStore.getState().shortcutOverrides;
      for (const def of SHORTCUT_DEFS) {
        if (def.scope) continue;
        if (eventMatches(e, getCombo(def.id, overrides))) {
          e.preventDefault();
          if (!e.repeat || def.id.startsWith("zoom")) run(def.id);
          return;
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
