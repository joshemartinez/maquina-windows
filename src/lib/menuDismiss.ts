/**
 * Closes an open menu on any press outside it. A right-click outside only closes it: the context
 * menu that press would open is swallowed, so a second right-click never reopens a menu elsewhere.
 */
export function closeMenuOnOutsidePress(menu: () => HTMLElement | null, onClose: () => void) {
  const press = (event: MouseEvent) => {
    if (menu()?.contains(event.target as Node)) return;
    if (event.button === 2) {
      const swallow = (e: Event) => { e.preventDefault(); e.stopPropagation(); };
      window.addEventListener("contextmenu", swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("contextmenu", swallow, true), 500);
    }
    onClose();
  };
  window.addEventListener("mousedown", press, true);
  window.addEventListener("blur", onClose);
  return () => { window.removeEventListener("mousedown", press, true); window.removeEventListener("blur", onClose); };
}
