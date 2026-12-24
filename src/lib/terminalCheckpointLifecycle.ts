import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriEnvironment } from "./tauriBridge";
import { checkpointWindowClose } from "./terminalCloseFlush";

const writers = new Map<string, () => Promise<void>>();
let installed = false;
let closing = false;

/** Save terminals on close. Native code hides main in the tray; detached windows are destroyed. */
export function registerTerminalCheckpoint(id: string, flush: () => Promise<void>) {
  writers.set(id, flush);
  if (!installed && isTauriEnvironment()) {
    installed = true;
    void getCurrentWindow().onCloseRequested(async (event) => {
      if (closing) return;
      event.preventDefault();
      closing = true;
      try {
        const window = getCurrentWindow();
        // Only detached workspaces use destroy(), skipping a second close-requested round trip.
        await checkpointWindowClose(window.label, writers.values(), () => window.destroy());
      } catch (error) {
        console.error("[terminal checkpoint] close failed", error);
      } finally {
        closing = false;
      }
    }).catch(() => { installed = false; });
  }
  return () => { if (writers.get(id) === flush) writers.delete(id); };
}
