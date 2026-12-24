import type { CutRegion, SpeedRegion } from "./types";

/** A stretch of the source that survives the cuts, played at one speed. */
export interface Segment {
  src0: number;
  src1: number;
  speed: number;
  /** Where it starts in the output, in seconds */
  out0: number;
}

const EPS = 1e-6;

/** The source cut into pieces: what the cuts remove is gone, the rest keeps the speed of the region that covers it. */
export function buildSegments(duration: number, cuts: CutRegion[], speeds: SpeedRegion[]): Segment[] {
  const points = new Set<number>([0, duration]);
  for (const r of [...cuts, ...speeds]) {
    points.add(Math.min(duration, Math.max(0, r.start)));
    points.add(Math.min(duration, Math.max(0, r.end)));
  }
  const sorted = [...points].sort((a, b) => a - b);
  const out: Segment[] = [];
  let acc = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (b - a < EPS) continue;
    const mid = (a + b) / 2;
    if (cuts.some((c) => mid >= c.start && mid < c.end)) continue;
    let speed = 1;
    for (const s of speeds) if (mid >= s.start && mid < s.end) speed = s.speed;
    const last = out[out.length - 1];
    if (last && Math.abs(last.src1 - a) < EPS && last.speed === speed) {
      last.src1 = b;
      acc += (b - a) / speed;
      continue;
    }
    out.push({ src0: a, src1: b, speed, out0: acc });
    acc += (b - a) / speed;
  }
  return out;
}

export function outputDuration(segs: Segment[]): number {
  const last = segs[segs.length - 1];
  return last ? last.out0 + (last.src1 - last.src0) / last.speed : 0;
}

/** Output time of a source time (a time inside a cut maps to where the cut closes). */
export function srcToOut(segs: Segment[], t: number): number {
  for (const s of segs) {
    if (t < s.src0) return s.out0;
    if (t <= s.src1) return s.out0 + (t - s.src0) / s.speed;
  }
  return outputDuration(segs);
}

/** Source time shown at an output time */
export function outToSrc(segs: Segment[], o: number): number {
  if (!segs.length) return 0;
  for (const s of segs) {
    const len = (s.src1 - s.src0) / s.speed;
    if (o < s.out0 + len) return s.src0 + Math.max(0, o - s.out0) * s.speed;
  }
  return segs[segs.length - 1].src1;
}

export function segmentAt(segs: Segment[], t: number): Segment | null {
  for (const s of segs) if (t >= s.src0 && t < s.src1) return s;
  return null;
}

/** First kept time at or after `t` (jumps over a cut) */
export function nextKept(segs: Segment[], t: number): number | null {
  for (const s of segs) {
    if (t < s.src0) return s.src0;
    if (t < s.src1) return t;
  }
  return null;
}
