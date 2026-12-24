/**
 * When an agent's news should also reach Windows' own notifications: by default only while Maquina is minimised or
 * hidden (its own cards cannot be seen then), or whenever another window is in front, or never. Pure, tested.
 */

export type OsNotifyMode = "off" | "minimized" | "away";

export interface WindowState {
  focused: boolean;
  minimized: boolean;
  visible: boolean;
}

export function shouldNotifyOs(mode: OsNotifyMode, w: WindowState): boolean {
  if (mode === "off") return false;
  if (mode === "minimized") return w.minimized || !w.visible;
  return w.minimized || !w.visible || !w.focused;
}

export const OS_NOTIFY_LABEL: Record<OsNotifyMode, string> = {
  off: "Nunca",
  minimized: "Con Maquina minimizada",
  away: "Siempre que Maquina no esté delante",
};
