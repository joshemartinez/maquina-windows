import { browserOverlayExclusions, type BrowserExclusion } from "./browserOverlays";
import { hiddenMirror, type MirrorPlacement } from "./screenMirrorApi";

export function mirrorPlacement(element: HTMLElement | null, zoom: number, hidden: boolean, floating: boolean): MirrorPlacement {
  if (!element || hidden || floating) return hiddenMirror(floating);
  const rect = element.getBoundingClientRect();
  if (rect.width < 40 || rect.height < 40 || rect.right <= 0 || rect.bottom <= 44 ||
      rect.left >= window.innerWidth || rect.top >= window.innerHeight) return hiddenMirror();
  const root = element.closest("[data-widget-glass]") ?? element;
  const exclusions = browserOverlayExclusions(element, root, rect, zoom);
  const extend = (exclusion: BrowserExclusion) => {
    if (exclusion.width > 0 && exclusion.height > 0) exclusions.push(exclusion);
  };
  // The window's resize edges sit on top of the video: leave them to the app so the widget can still be resized.
  root.querySelectorAll<HTMLElement>("[data-resize-handle]").forEach((handle) => {
    const box = handle.getBoundingClientRect();
    const left = Math.max(box.left - 2, rect.left), top = Math.max(box.top - 2, rect.top);
    const right = Math.min(box.right + 2, rect.right), bottom = Math.min(box.bottom + 2, rect.bottom);
    extend({ x: (left - rect.left) * zoom, y: (top - rect.top) * zoom, width: (right - left) * zoom, height: (bottom - top) * zoom });
  });
  // Keep the child HWND out of the title bar even when a board window is panned past it.
  extend({ x: 0, y: 0, width: rect.width * zoom, height: (44 - rect.top) * zoom });
  return {
    x: rect.left * zoom, y: rect.top * zoom,
    width: rect.width * zoom, height: rect.height * zoom,
    visible: true, floating, exclusions,
  };
}
