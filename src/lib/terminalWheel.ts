export interface WheelTerminal {
  buffer: { active: { type: "normal" | "alternate" } };
  modes: { mouseTrackingMode: "none" | "x10" | "vt200" | "drag" | "any" };
  input(data: string, wasUserInput: boolean): void;
}

type WheelGesture = Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "preventDefault" | "stopPropagation">;

/** Preserve xterm's scrollback and negotiated mouse reporting. In a fullscreen
 * app without wheel reporting, use viewport navigation rather than xterm's
 * default arrow keys (which can edit a prompt or move a selection).
 * No process names or CLI-specific keybindings are involved.
 */
export function createTerminalWheelHandler(terminal: WheelTerminal): (event: WheelGesture) => boolean {
  let remainder = 0;
  let direction = 0;
  let lastWheelAt = 0;
  return (event) => {
    const mouse = terminal.modes.mouseTrackingMode;
    if (terminal.buffer.active.type !== "alternate" || (mouse !== "none" && mouse !== "x10") ||
        event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        !Number.isFinite(event.deltaY) || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      remainder = 0;
      direction = 0;
      return true;
    }

    event.preventDefault();
    event.stopPropagation();
    const now = Date.now();
    const nextDirection = Math.sign(event.deltaY);
    if (nextDirection !== direction || now - lastWheelAt > 250) remainder = 0;
    direction = nextDirection;
    lastWheelAt = now;
    // Accumulate fractional trackpad deltas instead of sending a page for every
    // pixel. A physical notch is usually 100–120 pixels, 3 lines, or 1 page.
    const unit = event.deltaMode === 1 ? 3 : event.deltaMode === 2 ? 1 : 100;
    remainder += Math.abs(event.deltaY) / unit;
    const wholePages = Math.floor(remainder + 1e-9);
    const pages = Math.min(5, wholePages);
    remainder = Math.max(0, remainder - wholePages);
    if (pages) terminal.input((direction < 0 ? "\x1b[5~" : "\x1b[6~").repeat(pages), true);
    return false;
  };
}
