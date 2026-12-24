import { browserOverlayContour, hasOverlaySurface, type BrowserPoint } from "./browserOverlayShape";

/** Contours in the native page's logical coordinates. They affect drawing and
 * hit testing, without changing the viewport or hiding the browser controller. */
export interface BrowserExclusion {
  x: number;
  y: number;
  width: number;
  height: number;
  points?: BrowserPoint[];
}

export const BROWSER_OVERLAY_SELECTOR = '[data-native-overlay], [data-dock-menu], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"], .menu-panel, .menu-glass, [data-widget-glass]';
export const NATIVE_MODAL_COVER = 'dialog[data-native-overlay="cover"]:modal';

export function hasAnimatingBrowserOverlay(root: Element | null): boolean {
  return document.getAnimations().some(animation => {
    const effect = animation.effect as KeyframeEffect | null;
    const target = effect?.target;
    return animation.playState === "running" && Number.isFinite(effect?.getComputedTiming().endTime) &&
      target instanceof Element && !root?.contains(target) && Boolean(target.closest(BROWSER_OVERLAY_SELECTOR));
  });
}

export function browserOverlayExclusions(page: HTMLElement, root: Element, rect: DOMRect, scale: number): BrowserExclusion[] {
  const cover = document.querySelector(NATIVE_MODAL_COVER);
  if (cover && !cover.contains(page)) {
    return [{ x: 0, y: 0, width: Math.ceil(rect.width * scale), height: Math.ceil(rect.height * scale) }];
  }
  const exclusions: BrowserExclusion[] = [];
  const seen = new Set<Element>();
  const add = (element: Element, sampled = false) => {
    if (seen.has(element) || root.contains(element) || element.contains(root) || element.closest('[data-canvas-backdrop]')) return;
    // A dock menu paints its blurred glass and SVG frame on `.dock-menu` around a transparent `[role="menu"]` list:
    // exclude the whole rounded `.dock-menu` frame once instead of punching per-button holes that expose gaps between rows.
    const dockMenu = element.closest('[data-dock-menu]');
    if (dockMenu && element !== dockMenu) {
      add(dockMenu, sampled);
      return;
    }
    seen.add(element);
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return;
    const box = element.getBoundingClientRect();
    const left = Math.max(rect.left, box.left, 0);
    const top = Math.max(rect.top, box.top, 0);
    const right = Math.min(rect.right, box.right, window.innerWidth);
    const bottom = Math.min(rect.bottom, box.bottom, window.innerHeight);
    if (right <= left || bottom <= top) return;

    // Check each candidate's own overlap, so a small popup cannot fall between
    // the browser's sample points. Ignore sibling windows behind this page.
    const above = sampled || (style.pointerEvents === "none" && element.matches('[data-native-overlay], [role="tooltip"]')) ||
      [[.5, .5], [.1, .1], [.9, .1], [.1, .9], [.9, .9]].some(([fx, fy]) => {
        const stack = document.elementsFromPoint(left + (right - left) * fx, top + (bottom - top) * fy);
        const overlayIndex = stack.findIndex(hit => element.contains(hit));
        const pageIndex = stack.findIndex(hit => page.contains(hit));
        return overlayIndex >= 0 && (pageIndex < 0 || overlayIndex < pageIndex);
      });
    if (!above) return;

    // A transparent layout wrapper has no rectangular surface of its own.
    // Reserve its controls separately, leaving the gaps between them live.
    if (!element.matches('[data-dock-menu]') && !hasOverlaySurface(element, style) && element.children.length) {
      [...element.children].forEach(child => add(child, true));
      return;
    }
    const x = Math.floor((left - rect.left) * scale);
    const y = Math.floor((top - rect.top) * scale);
    const points = browserOverlayContour(element, style).map(point => ({
      x: (point.x - rect.left) * scale,
      y: (point.y - rect.top) * scale,
    }));
    if (points.length >= 3) exclusions.push({ x, y, width: Math.ceil((right - rect.left) * scale) - x, height: Math.ceil((bottom - rect.top) * scale) - y, points });

    // Popover carets protrude outside the rounded panel. Preserve their own
    // rotated outline instead of expanding the panel to a larger rectangle.
    if (style.overflowX === "visible" && style.overflowY === "visible") {
      [...element.children].forEach(child => {
        const bounds = child.getBoundingClientRect();
        if (bounds.left < box.left || bounds.right > box.right || bounds.top < box.top || bounds.bottom > box.bottom) add(child, true);
      });
    }
  };

  document.querySelectorAll(BROWSER_OVERLAY_SELECTOR).forEach(element => add(element));
  // Catch unregistered floating surfaces too. Registered portals above are
  // checked independently of this grid, including those mounted in body.
  const left = Math.max(rect.left, 0), right = Math.min(rect.right, window.innerWidth);
  const top = Math.max(rect.top, 44), bottom = Math.min(rect.bottom, window.innerHeight);
  if (right > left && bottom > top) {
    for (let row = 0; row < 5; row++) for (let col = 0; col < 6; col++) {
      const hit = document.elementFromPoint(left + (right - left) * (col + .5) / 6, top + (bottom - top) * (row + .5) / 5);
      if (!hit || root.contains(hit) || hit.contains(root)) continue;
      let surface = hit.closest(BROWSER_OVERLAY_SELECTOR);
      if (!surface) {
        surface = hit;
        for (let parent: Element | null = hit; parent && parent !== document.body; parent = parent.parentElement) {
          if (["fixed", "absolute"].includes(getComputedStyle(parent).position)) { surface = parent; break; }
        }
      }
      add(surface, true);
    }
  }
  return exclusions.sort((a, b) => a.y - b.y || a.x - b.x || a.width - b.width || a.height - b.height);
}
