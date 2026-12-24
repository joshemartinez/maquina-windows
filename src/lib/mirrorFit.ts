/** Border of the video left out of the measurement: it holds the window's resize grips. */
export const MIRROR_INSET = 24;
export const MIRROR_MIN_W = 240;
const MIN_H = 240;
const MAX_BODY = 1600;

/** What the black bars say about the picture's proportion (width / height). */
export interface BarReading {
  aspect: number;
  /** "low": bars at the sides; a black edge of the phone's own screen can only add to them, so the picture is at
   * least this wide. "high": bars above and below, so the picture is at most this wide. */
  kind: "low" | "high";
}

/**
 * Reads a measurement of a W×H video box. `box` is where the lit picture sits inside the box shrunk by
 * MIRROR_INSET on every side ([left, top, right, bottom], CSS px). Null when the bars are not a clean, centred pair.
 */
export function readBars(W: number, H: number, box: readonly number[]): BarReading | null {
  const [l, t, r, b] = box;
  const inset = MIRROR_INSET, innerW = W - inset * 2, innerH = H - inset * 2;
  const left = inset + l, right = inset + innerW - r, top = inset + t, bottom = inset + innerH - b;
  const touches = (margin: number) => margin <= inset + 1.5;
  const even = (a: number, c: number, size: number) => Math.abs(a - c) <= Math.max(3, size * 0.02);
  let reading: BarReading;
  if (!touches(left) && !touches(right) && even(left, right, W) && touches(top) && touches(bottom)) {
    reading = { aspect: (W - left - right) / H, kind: "low" };
  } else if (!touches(top) && !touches(bottom) && even(top, bottom, H) && touches(left) && touches(right)) {
    reading = { aspect: W / (H - top - bottom), kind: "high" };
  } else return null;
  return Number.isFinite(reading.aspect) && reading.aspect >= 0.2 && reading.aspect <= 5 ? reading : null;
}

export type AspectBounds = { low?: number; high?: number };

/** Narrows the known range of the picture's proportion with a reading; returns the best guess. */
export function settleAspect(bounds: AspectBounds, reading: BarReading): number {
  if (reading.kind === "low") bounds.low = Math.max(bounds.low ?? 0, reading.aspect);
  else bounds.high = Math.min(bounds.high ?? Infinity, reading.aspect);
  if (bounds.low !== undefined && bounds.high !== undefined) return (bounds.low + bounds.high) / 2;
  return bounds.low ?? bounds.high!;
}

export interface FitInput {
  aspect: number;
  /** node size (canvas units) and its video box (canvas units) */
  nodeW: number; nodeH: number; bodyW: number; bodyH: number;
  /** node size the last fit left, to tell which side the user dragged since */
  fitted: { w: number; h: number } | null;
}

/** Node size whose video box has the picture's proportion. Keeps the side the user dragged, else the long side. */
export function fitSize({ aspect, nodeW, nodeH, bodyW, bodyH, fitted }: FitInput): { width: number; height: number } {
  const chromeW = nodeW - bodyW, chromeH = nodeH - bodyH;
  const changedW = fitted ? Math.abs(nodeW - fitted.w) / fitted.w : 0;
  const changedH = fitted ? Math.abs(nodeH - fitted.h) / fitted.h : 0;
  let w: number, h: number;
  if (changedW > 0.005 || changedH > 0.005) {
    if (changedW > changedH) { w = bodyW; h = w / aspect; } else { h = bodyH; w = h * aspect; }
  } else if (aspect < 1) { h = Math.max(bodyW, bodyH); w = h * aspect; }
  else { w = Math.max(bodyW, bodyH); h = w / aspect; }
  if (chromeW + w < MIRROR_MIN_W) { w = MIRROR_MIN_W - chromeW; h = w / aspect; }
  if (chromeH + h < MIN_H) { h = MIN_H - chromeH; w = h * aspect; }
  if (h > MAX_BODY) { h = MAX_BODY; w = h * aspect; }
  if (w > MAX_BODY) { w = MAX_BODY; h = w / aspect; }
  return { width: Math.round(chromeW + w), height: Math.round(chromeH + h) };
}
