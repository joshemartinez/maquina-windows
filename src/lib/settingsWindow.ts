export const SETTINGS_WINDOW_STORAGE_KEY = "maquina_settings_window_v1";
export const SETTINGS_MIN_WIDTH = 420;
export const SETTINGS_MIN_HEIGHT = 320;
export const SETTINGS_DEFAULT_MAX_WIDTH = 896;
export const SETTINGS_COLLAPSED_HEIGHT = 48;
export const SETTINGS_COMPACT_WIDTH = 580;

export interface SettingsWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SettingsWindowState {
  bounds: SettingsWindowBounds;
  maximized: boolean;
  collapsed: boolean;
}

export type ResizeDirection = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

export function getSettingsMinSize(viewportW: number, viewportH: number) {
  return {
    minW: Math.min(SETTINGS_MIN_WIDTH, Math.max(240, Math.round(viewportW - 16))),
    minH: Math.min(SETTINGS_MIN_HEIGHT, Math.max(200, Math.round(viewportH - 16))),
  };
}

export function clampSettingsSize(
  width: number,
  height: number,
  viewportW: number,
  viewportH: number
): { width: number; height: number } {
  const { minW, minH } = getSettingsMinSize(viewportW, viewportH);
  const maxW = Math.max(minW, Math.round(viewportW - 16));
  const maxH = Math.max(minH, Math.round(viewportH - 16));
  return {
    width: Math.round(clamp(width, minW, maxW)),
    height: Math.round(clamp(height, minH, maxH)),
  };
}

export function defaultSettingsBounds(
  viewportW: number,
  viewportH: number,
  topInset = 12,
  maxWidth = SETTINGS_DEFAULT_MAX_WIDTH
): SettingsWindowBounds {
  const safeTop = Math.max(8, Math.round(topInset));
  const availW = Math.max(240, Math.round(viewportW - 32));
  const availH = Math.max(180, Math.round(viewportH - safeTop - 12));
  const { minW, minH } = getSettingsMinSize(viewportW, viewportH);
  const width = Math.min(maxWidth, Math.max(Math.min(minW, availW), availW));
  const height = Math.min(
    availH,
    Math.max(Math.min(minH, availH), Math.round(viewportH * 0.82))
  );
  const x = Math.max(8, Math.round((viewportW - width) / 2));
  const y = Math.max(safeTop, Math.min(Math.round((viewportH - height) / 2), Math.max(safeTop, viewportH - height - 8)));
  return { x, y, width, height };
}

export function clampSettingsBounds(
  bounds: SettingsWindowBounds,
  viewportW: number,
  viewportH: number,
  mode: "contain" | "drag" = "contain",
  collapsed = false
): SettingsWindowBounds {
  const { width, height } = clampSettingsSize(bounds.width, bounds.height, viewportW, viewportH);
  if (mode === "drag") {
    const maxX = Math.max(0, Math.round(viewportW - width));
    const maxY = Math.max(0, Math.round(viewportH - SETTINGS_COLLAPSED_HEIGHT));
    return {
      x: Math.round(clamp(bounds.x, 0, maxX)),
      y: Math.round(clamp(bounds.y, 0, maxY)),
      width,
      height,
    };
  }
  const visibleH = collapsed ? SETTINGS_COLLAPSED_HEIGHT : height;
  const maxX = Math.max(8, Math.round(viewportW - width - 8));
  const maxY = Math.max(8, Math.round(viewportH - visibleH - 8));
  return {
    x: Math.round(clamp(bounds.x, 8, maxX)),
    y: Math.round(clamp(bounds.y, 8, maxY)),
    width,
    height,
  };
}

export function resizeSettingsBounds(
  start: SettingsWindowBounds,
  dir: ResizeDirection,
  dx: number,
  dy: number,
  viewportW: number,
  viewportH: number
): SettingsWindowBounds {
  const { minW, minH } = getSettingsMinSize(viewportW, viewportH);
  const rightEdge = Math.max(minW, Math.round(start.x + start.width));
  const bottomEdge = Math.max(minH, Math.round(start.y + start.height));

  let x = Math.round(start.x);
  let y = Math.round(start.y);
  let width = Math.round(start.width);
  let height = Math.round(start.height);

  if (dir.includes("w")) {
    const maxW = Math.max(minW, rightEdge);
    width = Math.round(clamp(start.width - dx, minW, maxW));
    x = rightEdge - width;
  } else if (dir.includes("e")) {
    const maxW = Math.max(minW, Math.round(viewportW - start.x));
    width = Math.round(clamp(start.width + dx, minW, maxW));
  }

  if (dir.includes("n")) {
    const maxH = Math.max(minH, bottomEdge);
    height = Math.round(clamp(start.height - dy, minH, maxH));
    y = bottomEdge - height;
  } else if (dir.includes("s")) {
    const maxH = Math.max(minH, Math.round(viewportH - start.y));
    height = Math.round(clamp(start.height + dy, minH, maxH));
  }

  return { x, y, width, height };
}

export function maximizedSettingsBounds(
  viewportW: number,
  viewportH: number,
  topInset = 10
): SettingsWindowBounds {
  const margin = 10;
  const top = Math.max(margin, Math.round(topInset));
  const width = Math.max(240, Math.round(viewportW - margin * 2));
  const height = Math.max(200, Math.round(viewportH - top - margin));
  return { x: margin, y: top, width, height };
}

export function restoreFromMaximizedDrag(
  restoredBounds: SettingsWindowBounds,
  pointerX: number,
  pointerY: number,
  maxBounds: SettingsWindowBounds,
  viewportW: number,
  viewportH: number
): SettingsWindowBounds {
  const size = clampSettingsSize(restoredBounds.width, restoredBounds.height, viewportW, viewportH);
  const ratio = maxBounds.width > 0 ? clamp((pointerX - maxBounds.x) / maxBounds.width, 0.1, 0.9) : 0.5;
  const offsetY = clamp(pointerY - maxBounds.y, 12, 44);
  return clampSettingsBounds(
    {
      x: pointerX - size.width * ratio,
      y: pointerY - offsetY,
      width: size.width,
      height: size.height,
    },
    viewportW,
    viewportH,
    "drag"
  );
}

export function loadSettingsWindowState(
  viewportW: number,
  viewportH: number,
  topInset = 12,
  storageKey = SETTINGS_WINDOW_STORAGE_KEY,
  maxWidth = SETTINGS_DEFAULT_MAX_WIDTH
): SettingsWindowState {
  const fallback: SettingsWindowState = {
    bounds: defaultSettingsBounds(viewportW, viewportH, topInset, maxWidth),
    maximized: false,
    collapsed: false,
  };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SettingsWindowState> | null;
    if (!parsed || typeof parsed !== "object" || !parsed.bounds) return fallback;
    const b = parsed.bounds;
    if (
      typeof b.x !== "number" ||
      typeof b.y !== "number" ||
      typeof b.width !== "number" ||
      typeof b.height !== "number" ||
      !Number.isFinite(b.x) ||
      !Number.isFinite(b.y) ||
      !Number.isFinite(b.width) ||
      !Number.isFinite(b.height)
    ) {
      return fallback;
    }
    const collapsed = Boolean(parsed.collapsed);
    const maximized = Boolean(parsed.maximized) && !collapsed;
    return {
      bounds: clampSettingsBounds(b, viewportW, viewportH, "drag", collapsed),
      maximized,
      collapsed,
    };
  } catch {
    return fallback;
  }
}

export function saveSettingsWindowState(
  state: SettingsWindowState,
  storageKey = SETTINGS_WINDOW_STORAGE_KEY
): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // ignore quota errors
  }
}

export function overlapsSettingsPanel(rect: DOMRect): boolean {
  if (typeof document === "undefined") return false;
  const panels = document.querySelectorAll(".settings-panel");
  for (const panel of panels) {
    const box = panel.getBoundingClientRect();
    if (
      box.right > rect.left &&
      box.left < rect.right &&
      box.bottom > rect.top &&
      box.top < rect.bottom
    ) {
      return true;
    }
  }
  return false;
}
