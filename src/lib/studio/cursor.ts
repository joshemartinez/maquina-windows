import type { Telemetry } from "./types";

export interface Click {
  /** Seconds */
  t: number;
  /** When the button went up */
  up: number;
  x: number;
  y: number;
  button: number;
}

export interface CursorState {
  /** 0..1 over the source (can leave that range when the pointer is outside a recorded window) */
  x: number;
  y: number;
  /** 0 arrow, 1 text, 2 hand, 3 cross, 4 move, 5..8 resize, 9 busy, 10 forbidden, 11 help */
  kind: number;
  down: boolean;
  /** The pointer was visible on the desktop (a game or a video hides it) */
  visible: boolean;
  /** Inside the recorded area */
  inside: boolean;
}

const HZ = 120;

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/**
 * The pointer of a recording as a smooth function of time. The raw samples come from the operating system; they are
 * normalised against the area that was recorded (which can move when it is a window), resampled at 120 Hz and smoothed
 * both ways in time, so the line has no lag and no staircase.
 */
export class CursorTrack {
  readonly clicks: Click[] = [];
  /** Seconds of each key press */
  readonly keys: number[];
  readonly duration: number;
  private xs: Float32Array;
  private ys: Float32Array;
  private rawT: number[] = [];
  private rawKind: number[] = [];
  private rawButtons: number[] = [];
  private rawVisible: number[] = [];

  constructor(tele: Telemetry, smoothing: number) {
    this.keys = tele.keys.map((k) => k / 1000);
    const rects = tele.rects;
    let ri = -1;
    const rawX: number[] = [];
    const rawY: number[] = [];
    for (const s of tele.cursor) {
      const [tms, x, y, buttons, kind, visible] = s;
      while (ri + 1 < rects.length && rects[ri + 1][0] <= tms) ri++;
      const r = ri >= 0 ? [rects[ri][1], rects[ri][2], rects[ri][3], rects[ri][4]] : tele.rect;
      const w = r[2] || 1;
      const h = r[3] || 1;
      this.rawT.push(tms / 1000);
      rawX.push((x - r[0]) / w);
      rawY.push((y - r[1]) / h);
      this.rawButtons.push(buttons);
      this.rawKind.push(kind);
      this.rawVisible.push(visible);
    }
    const last = this.rawT.length ? this.rawT[this.rawT.length - 1] : 0;
    this.duration = last;
    const n = Math.max(2, Math.floor(last * HZ) + 2);
    this.xs = new Float32Array(n);
    this.ys = new Float32Array(n);
    // linear resampling; a long gap holds the last position
    let k = 0;
    for (let i = 0; i < n; i++) {
      const t = i / HZ;
      while (k + 1 < this.rawT.length && this.rawT[k + 1] <= t) k++;
      if (!this.rawT.length) {
        this.xs[i] = 0.5;
        this.ys[i] = 0.5;
      } else if (k + 1 >= this.rawT.length || t < this.rawT[0]) {
        this.xs[i] = rawX[Math.min(k, rawX.length - 1)];
        this.ys[i] = rawY[Math.min(k, rawY.length - 1)];
      } else {
        const span = this.rawT[k + 1] - this.rawT[k];
        const f = span > 0.3 || span <= 0 ? 0 : (t - this.rawT[k]) / span;
        this.xs[i] = rawX[k] + (rawX[k + 1] - rawX[k]) * f;
        this.ys[i] = rawY[k] + (rawY[k + 1] - rawY[k]) * f;
      }
    }
    const tau = clamp(smoothing, 0, 1) * 0.12;
    if (tau > 0.001) {
      const a = 1 - Math.exp(-1 / HZ / tau);
      for (const arr of [this.xs, this.ys]) {
        for (let i = 1; i < n; i++) arr[i] = arr[i - 1] + (arr[i] - arr[i - 1]) * a;
        for (let i = n - 2; i >= 0; i--) arr[i] = arr[i + 1] + (arr[i] - arr[i + 1]) * a;
      }
    }
    // clicks: a button going down; it ends when that button goes up
    let held = 0;
    const open: Record<number, Click> = {};
    for (let i = 0; i < this.rawT.length; i++) {
      const b = this.rawButtons[i];
      for (const bit of [1, 2, 4]) {
        if (b & bit && !(held & bit)) {
          const p = this.pos(this.rawT[i]);
          open[bit] = { t: this.rawT[i], up: this.rawT[i] + 0.12, x: p.x, y: p.y, button: bit };
          this.clicks.push(open[bit]);
        } else if (!(b & bit) && held & bit && open[bit]) {
          open[bit].up = Math.max(open[bit].up - 0.12 + 0.02, this.rawT[i]);
          delete open[bit];
        }
      }
      held = b;
    }
    for (const bit of Object.keys(open)) open[Number(bit)].up = last;
  }

  private pos(t: number): { x: number; y: number } {
    const f = clamp(t * HZ, 0, this.xs.length - 1);
    const i = Math.floor(f);
    const j = Math.min(i + 1, this.xs.length - 1);
    const u = f - i;
    return { x: this.xs[i] + (this.xs[j] - this.xs[i]) * u, y: this.ys[i] + (this.ys[j] - this.ys[i]) * u };
  }

  private rawIndex(t: number): number {
    let lo = 0;
    let hi = this.rawT.length - 1;
    if (hi < 0) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.rawT[mid] <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  at(t: number): CursorState {
    const p = this.pos(t);
    const i = this.rawIndex(t);
    return {
      x: p.x,
      y: p.y,
      kind: i < 0 ? 0 : this.rawKind[i],
      down: i < 0 ? false : this.rawButtons[i] !== 0,
      visible: i < 0 ? true : this.rawVisible[i] !== 0,
      inside: p.x > -0.02 && p.x < 1.02 && p.y > -0.02 && p.y < 1.02,
    };
  }

  /** Normalised units per second */
  speed(t: number): { vx: number; vy: number } {
    const d = 0.03;
    const a = this.pos(t - d);
    const b = this.pos(t + d);
    return { vx: (b.x - a.x) / (2 * d), vy: (b.y - a.y) / (2 * d) };
  }

  /** 0..1: how pressed the pointer looks at that moment (it eases in and springs back) */
  press(t: number): number {
    let v = 0;
    for (const c of this.clicks) {
      if (t < c.t - 0.01 || t > c.up + 0.3) continue;
      const down = clamp((t - c.t) / 0.07, 0, 1);
      const release = t > c.up ? clamp((t - c.up) / 0.22, 0, 1) : 0;
      v = Math.max(v, down * (1 - release));
    }
    return v;
  }
}
