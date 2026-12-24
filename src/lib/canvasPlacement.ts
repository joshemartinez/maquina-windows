/** Where a new window goes on the board so it touches no other window. Pure, so it can be tested. */

export interface PlacedRect {
  x: number;
  y: number;
  width: number;
  height: number;
  minimized?: boolean;
}

const PLACE_GAP = 24;

function rectsClash(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
  gap = PLACE_GAP / 2
): boolean {
  return a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;
}

/**
 * A spot where a new window of this size touches nothing. Candidates sit to the right of or below every window
 * (plus the top-left corner); with an anchor the closest free one wins, otherwise reading order inside a row
 * width, so the board fills like a page instead of piling windows on each other.
 */
export function findFreeCanvasSpot(
  existingNodes: PlacedRect[],
  width: number,
  height: number,
  anchor?: { x: number; y: number },
  rowWidth = 1960
): { x: number; y: number } {
  const others = existingNodes.filter((n) => !n.minimized);
  const candidates: { x: number; y: number }[] = [];
  if (anchor) candidates.push({ x: Math.round(anchor.x), y: Math.round(anchor.y) });
  candidates.push({ x: 40, y: 40 });
  for (const n of others) {
    candidates.push({ x: n.x + n.width + PLACE_GAP, y: n.y });
    candidates.push({ x: n.x, y: n.y + n.height + PLACE_GAP });
    if (anchor) {
      candidates.push({ x: n.x - width - PLACE_GAP, y: n.y });
      candidates.push({ x: n.x, y: n.y - height - PLACE_GAP });
    }
  }
  const free = candidates.filter(
    (c) => c.x >= 0 && c.y >= 0 && !others.some((n) => rectsClash({ ...c, width, height }, n))
  );
  if (anchor) {
    const dist = (c: { x: number; y: number }) => Math.hypot(c.x - anchor.x, c.y - anchor.y);
    free.sort((a, b) => dist(a) - dist(b));
    if (free[0]) return free[0];
  } else {
    const inRow = free.filter((c) => c.x + width <= Math.max(rowWidth, width + 40));
    inRow.sort((a, b) => a.y - b.y || a.x - b.x);
    if (inRow[0]) return inRow[0];
  }
  const bottom = others.reduce((m, n) => Math.max(m, n.y + n.height), 0);
  return { x: 40, y: (others.length ? bottom + PLACE_GAP : 40) };
}
