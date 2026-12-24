import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriEnvironment } from "../tauriBridge";
import { useAgentPilotStore } from "../../store/useAgentPilotStore";
import { shouldNotifyOs } from "./osNotify";

let permission: Promise<boolean> | null = null;

/** A Windows notification, when the user's choice says this is a moment for one (see osNotify.ts). */
export async function notifyOs(title: string, body: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    const mode = useAgentPilotStore.getState().osNotify;
    if (mode === "off") return;
    const win = getCurrentWindow();
    const [focused, minimized, visible] = await Promise.all([win.isFocused(), win.isMinimized(), win.isVisible()]);
    if (!shouldNotifyOs(mode, { focused, minimized, visible })) return;
    const api = await import("@tauri-apps/plugin-notification");
    permission ??= (async () => (await api.isPermissionGranted()) || (await api.requestPermission()) === "granted")();
    if (!(await permission)) return;
    api.sendNotification({ title, body: body.slice(0, 240) });
  } catch {
    // notifications are a convenience: a failure must not break the agent's flow
  }
}
