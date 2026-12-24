import type { CursorTrack } from "./cursor";
import type { Project, ZoomRegion } from "./types";
import { uid } from "./types.ts";

const HZ = 120;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

export interface Camera {
  /** Zoom factor over the visible crop */
  z: number;
  /** Centre of the view, 0..1 over the whole source */
  cx: number;
  cy: number;
}

export interface AutoZoomOptions {
  scale: number;
  /** Seconds the camera arrives before the first click */
  lead: number;
  /** Seconds it stays after the last one */
  hold: number;
}

export const AUTO_ZOOM: AutoZoomOptions = { scale: 2, lead: 0.6, hold: 1.6 };

interface Event {
  t: number;
  x: number;
  y: number;
}

/**
 * Zoom suggestions from what the person did: every click and every burst of typing is a place worth looking at.
 * Events that are close in time and space share one zoom; the ones that are far apart get their own.
 */
export function autoZoomRegions(track: CursorTrack, duration: number, opts: AutoZoomOptions = AUTO_ZOOM): ZoomRegion[] {
  const events: Event[] = track.clicks.map((c) => ({ t: c.t, x: c.x, y: c.y }));
  // typing: a burst of at least three presses with less than a second between them
  let burst: number[] = [];
  const flush = () => {
    if (burst.length >= 3) {
      const p = track.at(burst[0]);
      events.push({ t: burst[0], x: p.x, y: p.y });
    }
    burst = [];
  };
  for (const k of track.keys) {
    if (burst.length && k - burst[burst.length - 1] > 1) flush();
    burst.push(k);
  }
  flush();
  events.sort((a, b) => a.t - b.t);

  const clusters: Event[][] = [];
  for (const e of events) {
    const cur = clusters[clusters.length - 1];
    if (cur) {
      const last = cur[cur.length - 1];
      const cx = cur.reduce((s, v) => s + v.x, 0) / cur.length;
      const cy = cur.reduce((s, v) => s + v.y, 0) / cur.length;
      if (e.t - last.t < 2.6 && Math.hypot(e.x - cx, e.y - cy) < 0.3) {
        cur.push(e);
        continue;
      }
    }
    clusters.push([e]);
  }

  const regions: ZoomRegion[] = [];
  for (const c of clusters) {
    if (c[0].x < -0.02 || c[0].x > 1.02 || c[0].y < -0.02 || c[0].y > 1.02) continue;
    const cx = c.reduce((s, v) => s + v.x, 0) / c.length;
    const cy = c.reduce((s, v) => s + v.y, 0) / c.length;
    const spread = Math.max(...c.map((v) => Math.hypot(v.x - cx, v.y - cy)));
    const start = Math.max(0, c[0].t - opts.lead);
    let end = Math.min(duration, c[c.length - 1].t + opts.hold);
    if (end - start < 1.4) end = Math.min(duration, start + 1.4);
    const prev = regions[regions.length - 1];
    if (prev && start - prev.end < 0.5) {
      // so close to the previous one that zooming out and in again would only be nervous
      prev.end = end;
      prev.focus = null;
      continue;
    }
    regions.push({ id: uid(), start, end, scale: opts.scale, focus: spread < 0.15 ? { x: clamp(cx, 0, 1), y: clamp(cy, 0, 1) } : null });
  }
  return regions;
}

/**
 * The camera over the whole recording: where the view is and how much it is zoomed at any time. The zoom regions say
 * where it WANTS to be; a critically damped spring takes it there, which gives the ease-in/ease-out of a hand-made
 * camera move and a natural pan from one region to the next. It is computed ahead of time (not while playing), so
 * scrubbing, playing and exporting always show the very same picture.
 */
export class CameraTrack {
  private zs: Float32Array;
  private cxs: Float32Array;
  private cys: Float32Array;

  constructor(project: Pick<Project, "zoom" | "frame">, track: CursorTrack | null, duration: number) {
    const n = Math.max(2, Math.ceil(duration * HZ) + 2);
    this.zs = new Float32Array(n);
    this.cxs = new Float32Array(n);
    this.cys = new Float32Array(n);
    const crop = project.frame.crop;
    const regions = [...project.zoom.regions].sort((a, b) => a.start - b.start);
    const w = 3.2 + 5.5 * clamp(project.zoom.response, 0, 1);
    const dt = 1 / HZ;
    let z = 1;
    let vz = 0;
    let x = crop.x + crop.w / 2;
    let vx = 0;
    let y = crop.y + crop.h / 2;
    let vy = 0;
    for (let i = 0; i < n; i++) {
      const t = i * dt;
      let region: ZoomRegion | null = null;
      for (const r of regions) if (t >= r.start && t < r.end) region = r;
      let tz = 1;
      let tx = crop.x + crop.w / 2;
      let ty = crop.y + crop.h / 2;
      if (region) {
        tz = clamp(region.scale, 1, 6);
        let fx = region.focus?.x;
        let fy = region.focus?.y;
        if (fx === undefined || fy === undefined) {
          // follow the pointer, looking a little ahead of where it is
          const p = track ? track.at(t + 0.12) : { x: 0.5, y: 0.5 };
          fx = p.x;
          fy = p.y;
        }
        const hw = crop.w / tz / 2;
        const hh = crop.h / tz / 2;
        tx = clamp(fx, crop.x + hw, crop.x + crop.w - hw);
        ty = clamp(fy, crop.y + hh, crop.y + crop.h - hh);
      }
      // semi-implicit Euler on a critically damped spring
      vz += (w * w * (tz - z) - 2 * w * vz) * dt;
      z += vz * dt;
      vx += (w * w * (tx - x) - 2 * w * vx) * dt;
      x += vx * dt;
      vy += (w * w * (ty - y) - 2 * w * vy) * dt;
      y += vy * dt;
      this.zs[i] = z;
      this.cxs[i] = x;
      this.cys[i] = y;
    }
  }

  at(t: number): Camera {
    const f = clamp(t * HZ, 0, this.zs.length - 1);
    const i = Math.floor(f);
    const j = Math.min(i + 1, this.zs.length - 1);
    const u = f - i;
    return {
      z: Math.max(1, this.zs[i] + (this.zs[j] - this.zs[i]) * u),
      cx: this.cxs[i] + (this.cxs[j] - this.cxs[i]) * u,
      cy: this.cys[i] + (this.cys[j] - this.cys[i]) * u,
    };
  }
}
