/** Terminal emulators measure cells in CSS pixels. Canvas workspaces scale
 * their windows with transforms, so translate wheel coordinates before a TUI
 * receives a mouse report. Ordinary scrolling and modifier flags are preserved. */
export function installTerminalWheelCoordinates(element: HTMLElement) {
  const normalized = new WeakSet<Event>();
  const wheel = (event: WheelEvent) => {
    if (normalized.has(event)) return;
    const screen = element.querySelector<HTMLElement>(".xterm-screen");
    if (!screen || !screen.clientWidth || !screen.clientHeight) return;
    const rect = screen.getBoundingClientRect();
    const scaleX = rect.width / screen.clientWidth, scaleY = rect.height / screen.clientHeight;
    if (!scaleX || !scaleY || (Math.abs(scaleX - 1) < 0.001 && Math.abs(scaleY - 1) < 0.001)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const next = new WheelEvent("wheel", {
      bubbles: true, cancelable: true, deltaX: event.deltaX, deltaY: event.deltaY, deltaZ: event.deltaZ, deltaMode: event.deltaMode,
      clientX: rect.left + (event.clientX - rect.left) / scaleX,
      clientY: rect.top + (event.clientY - rect.top) / scaleY,
      ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey,
      view: event.view,
    });
    // xterm's scrollbar also reads the browser's legacy wheel deltas.
    const original = event as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
    Object.defineProperties(next, {
      wheelDeltaX: { value: original.wheelDeltaX },
      wheelDeltaY: { value: original.wheelDeltaY },
    });
    normalized.add(next);
    (event.target ?? element).dispatchEvent(next);
  };
  element.addEventListener("wheel", wheel, { capture: true, passive: false });
  return () => element.removeEventListener("wheel", wheel, { capture: true });
}
