import { create } from "zustand";

/** A window as the snapping sees it, in board coordinates */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A guide line: vertical (`axis` "x", at x = pos) or horizontal ("y"), drawn from `from` to `to` along the other axis */
export interface Guide {
  axis: "x" | "y";
  pos: number;
  from: number;
  to: number;
}

/** Space left between two windows that sit side by side */
export const GAP = 16;
/** How close (in screen pixels) an edge has to get before it is pulled in */
export const PULL = 9;

interface SnapStore {
  guides: Guide[];
  set: (guides: Guide[]) => void;
}

export const useSnapStore = create<SnapStore>((set) => ({
  guides: [],
  set: (guides) => set({ guides }),
}));

type Lane = { start: number; size: number };

const lane = (b: Box, axis: "x" | "y"): Lane => (axis === "x" ? { start: b.x, size: b.w } : { start: b.y, size: b.h });
const across = (b: Box, axis: "x" | "y"): Lane => (axis === "x" ? { start: b.y, size: b.h } : { start: b.x, size: b.w });

/** Positions an edge can be pulled to, from one other window: its edges and middle, and a gap away from its sides */
function targets(o: Lane, side: "start" | "end"): number[] {
  const t = [o.start, o.start + o.size / 2, o.start + o.size];
  // a window put beside another keeps a little air between them
  t.push(side === "start" ? o.start + o.size + GAP : o.start - GAP);
  return t;
}

/** Best pull for a set of edges of the moving window: the smallest shift that lands one of them on a target */
function bestShift(edges: { pos: number; side: "start" | "end" | "mid" }[], others: Lane[], threshold: number, extra: (edge: number) => number[] = () => []): number | null {
  let best: number | null = null;
  for (const e of edges) {
    for (const o of others) {
      const list = e.side === "mid" ? [o.start, o.start + o.size / 2, o.start + o.size] : targets(o, e.side);
      for (const t of [...list, ...extra(e.pos)]) {
        const d = t - e.pos;
        if (Math.abs(d) <= threshold && (best === null || Math.abs(d) < Math.abs(best))) best = d;
      }
    }
  }
  return best;
}

/** Lines to show for the edges of `box` that now coincide with an edge (or a gap) of another window */
function guidesFor(box: Box, others: Box[], axes: ("x" | "y")[]): Guide[] {
  const out: Guide[] = [];
  for (const axis of axes) {
    const mine = lane(box, axis);
    const myAcross = across(box, axis);
    const feats = [mine.start, mine.start + mine.size / 2, mine.start + mine.size];
    for (const o of others) {
      const theirs = lane(o, axis);
      const theirAcross = across(o, axis);
      const pairs: [number, number][] = [];
      const tf = [theirs.start, theirs.start + theirs.size / 2, theirs.start + theirs.size];
      feats.forEach((f, fi) => {
        tf.forEach((t) => {
          if (Math.abs(f - t) < 0.5) pairs.push([f, t]);
        });
        // sitting a gap away from a side
        if (fi === 0 && Math.abs(f - (theirs.start + theirs.size + GAP)) < 0.5) pairs.push([f, f]);
        if (fi === 2 && Math.abs(f - (theirs.start - GAP)) < 0.5) pairs.push([f, f]);
      });
      for (const [pos] of pairs) {
        const from = Math.min(myAcross.start, theirAcross.start);
        const to = Math.max(myAcross.start + myAcross.size, theirAcross.start + theirAcross.size);
        const existing = out.find((g) => g.axis === axis && Math.abs(g.pos - pos) < 0.5);
        if (existing) {
          existing.from = Math.min(existing.from, from);
          existing.to = Math.max(existing.to, to);
        } else out.push({ axis, pos, from, to });
      }
    }
  }
  return out;
}

/** A moving window pulled onto the edges, middles and gaps of the others. Returns where it lands and the guides to draw. */
export function snapMove(box: Box, others: Box[], zoom: number): { x: number; y: number; guides: Guide[] } {
  const threshold = PULL / zoom;
  const dx = bestShift(
    [
      { pos: box.x, side: "start" },
      { pos: box.x + box.w / 2, side: "mid" },
      { pos: box.x + box.w, side: "end" },
    ],
    others.map((o) => lane(o, "x")),
    threshold
  );
  const dy = bestShift(
    [
      { pos: box.y, side: "start" },
      { pos: box.y + box.h / 2, side: "mid" },
      { pos: box.y + box.h, side: "end" },
    ],
    others.map((o) => lane(o, "y")),
    threshold
  );
  const next = { ...box, x: box.x + (dx ?? 0), y: box.y + (dy ?? 0) };
  const axes: ("x" | "y")[] = [];
  if (dx !== null) axes.push("x");
  if (dy !== null) axes.push("y");
  return { x: next.x, y: next.y, guides: guidesFor(next, others, axes) };
}

/** A window being resized by its right and/or bottom edge: the edge is pulled onto the others, and a size equal to a neighbour's counts too. */
export function snapResize(box: Box, others: Box[], zoom: number, horizontal: boolean, vertical: boolean): { w: number; h: number; guides: Guide[] } {
  const threshold = PULL / zoom;
  let w = box.w;
  let h = box.h;
  const axes: ("x" | "y")[] = [];
  if (horizontal) {
    const d = bestShift([{ pos: box.x + box.w, side: "end" }], others.map((o) => lane(o, "x")), threshold, () => others.map((o) => box.x + o.w));
    if (d !== null) {
      w = box.w + d;
      axes.push("x");
    }
  }
  if (vertical) {
    const d = bestShift([{ pos: box.y + box.h, side: "end" }], others.map((o) => lane(o, "y")), threshold, () => others.map((o) => box.y + o.h));
    if (d !== null) {
      h = box.h + d;
      axes.push("y");
    }
  }
  return { w, h, guides: guidesFor({ ...box, w, h }, others, axes) };
}
