/** true when interface movement should happen at once: the computer asks for less motion, or the TUI style is on
 *  (an old system draws each state in one go). Bots and the terminal's agent icons keep moving either way; they do
 *  not read this. CSS motion in TUI is handled by tui.css. */
export function instantMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.dataset.ui === "tui") return true;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** scrollIntoView behaviour that respects instantMotion */
export const scrollBehavior = (): ScrollBehavior => (instantMotion() ? "auto" : "smooth");
