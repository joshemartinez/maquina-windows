import type { CameraTrack } from "./camera.ts";
import type { CursorTrack } from "./cursor.ts";
import type { Annotation, Background, Project } from "./types.ts";
import { ASPECTS } from "./types.ts";

/**
 * One picture of the finished video. The preview and the export both call renderFrame with the same inputs, so what
 * you see while editing is exactly what ends up in the file.
 */

export type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface Scene {
  project: Project;
  cursor: CursorTrack | null;
  camera: CameraTrack;
  /** Picture for backgrounds of kind "image" */
  bgImage: CanvasImageSource | null;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** Size of the finished video; `shorter` is its shorter side in px (0 keeps the source's) */
export function outputSize(project: Project, shorter: number): { w: number; h: number } {
  const { crop, aspect } = project.frame;
  const cw = crop.w * project.width;
  const ch = crop.h * project.height;
  const ratio = ASPECTS.find((a) => a.id === aspect)?.ratio ?? cw / ch;
  const base = shorter > 0 ? shorter : Math.min(cw, ch);
  return ratio >= 1 ? { w: even(base * ratio), h: even(base) } : { w: even(base), h: even(base / ratio) };
}

/** Export height meaning "pick the one that suits this recording" */
export const AUTO_HEIGHT = -1;

/** How many output pixels one recorded pixel gets at a given output height (1 = shown pixel for pixel) */
export function sourceScale(project: Project, shorter: number): number {
  const { w, h } = outputSize(project, shorter);
  return screenRect(w, h, project).w / (project.frame.crop.w * project.width);
}

/**
 * The smallest standard size that shows the recording pixel for pixel. Going beyond that only stretches the same
 * pixels (bigger file, same detail); going under it throws detail away.
 */
export function autoShorter(project: Project): number {
  for (const cand of [1080, 1440, 2160]) {
    if (sourceScale(project, cand) >= 0.95) return cand;
  }
  return 2160;
}

/** The shorter side an export setting stands for */
export function resolveHeight(project: Project, height: number): number {
  return height === AUTO_HEIGHT ? autoShorter(project) : height;
}

/** Where the recorded screen sits inside the picture */
export function screenRect(W: number, H: number, project: Project): Rect {
  const pad = project.frame.padding * Math.min(W, H);
  const box = { x: pad, y: pad, w: W - 2 * pad, h: H - 2 * pad };
  const ar = (project.frame.crop.w * project.width) / (project.frame.crop.h * project.height);
  let w = box.w;
  let h = w / ar;
  if (h > box.h) {
    h = box.h;
    w = h * ar;
  }
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

function rrect(ctx: Ctx, r: Rect, radius: number) {
  const rad = Math.max(0, Math.min(radius, r.w / 2, r.h / 2));
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, rad);
}

function fract(v: number) {
  return v - Math.floor(v);
}

export function drawBackground(ctx: Ctx, W: number, H: number, bg: Background, bgImage: CanvasImageSource | null, video: CanvasImageSource | null, vw: number, vh: number) {
  const colors = bg.colors.length ? bg.colors : ["#111827"];
  const k = H / 1080;
  const cover = (img: CanvasImageSource, iw: number, ih: number) => {
    const s = Math.max(W / iw, H / ih);
    ctx.drawImage(img, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
  };
  const linear = () => {
    const rad = (bg.angle * Math.PI) / 180;
    const dx = Math.cos(rad);
    const dy = Math.sin(rad);
    const half = (Math.abs(W * dx) + Math.abs(H * dy)) / 2;
    const g = ctx.createLinearGradient(W / 2 - dx * half, H / 2 - dy * half, W / 2 + dx * half, H / 2 + dy * half);
    colors.forEach((c, i) => g.addColorStop(colors.length === 1 ? 0 : i / (colors.length - 1), c));
    ctx.fillStyle = colors.length === 1 ? colors[0] : g;
    ctx.fillRect(0, 0, W, H);
  };
  if (bg.kind === "solid") {
    ctx.fillStyle = colors[0];
    ctx.fillRect(0, 0, W, H);
  } else if (bg.kind === "mesh") {
    linear();
    colors.forEach((c, i) => {
      const x = (0.12 + 0.76 * fract(i * 0.61803 + 0.2)) * W;
      const y = (0.18 + 0.64 * fract(i * 0.38197 + 0.35)) * H;
      const r = 0.75 * Math.max(W, H);
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, c + "cc");
      g.addColorStop(1, c + "00");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    });
  } else if (bg.kind === "image" && bgImage) {
    const iw = (bgImage as HTMLImageElement).naturalWidth || (bgImage as ImageBitmap).width || W;
    const ih = (bgImage as HTMLImageElement).naturalHeight || (bgImage as ImageBitmap).height || H;
    ctx.save();
    if (bg.blur > 0) ctx.filter = `blur(${bg.blur * k}px)`;
    // a little larger so the blur does not fade at the edges
    ctx.translate(W / 2, H / 2);
    ctx.scale(bg.blur > 0 ? 1.08 : 1, bg.blur > 0 ? 1.08 : 1);
    ctx.translate(-W / 2, -H / 2);
    cover(bgImage, iw, ih);
    ctx.restore();
  } else if (bg.kind === "blur" && video && vw > 0) {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.filter = `blur(${48 * k}px) brightness(0.55) saturate(1.35)`;
    ctx.translate(W / 2, H / 2);
    ctx.scale(1.15, 1.15);
    ctx.translate(-W / 2, -H / 2);
    cover(video, vw, vh);
    ctx.restore();
  } else {
    linear();
  }
}

/* ---------- pointer ---------- */

const ARROW = new Path2D("M0 0 L0 17.5 L4.4 13.6 L7.2 20 L10.1 18.8 L7.3 12.6 L13 12.6 Z");
const HAND = new Path2D("M4.2 0.4 C5.5 0.4 6.2 1.2 6.2 2.4 L6.2 8 C6.6 7.3 7.4 7 8.2 7.2 C9 7.4 9.5 8 9.6 8.6 C10.1 8.1 11 7.9 11.7 8.3 C12.3 8.6 12.7 9.2 12.8 9.8 C13.4 9.4 14.4 9.5 14.9 10.2 C15.2 10.6 15.3 11 15.3 11.5 L15.3 16 C15.3 18.6 13.7 20.6 11 20.6 L8.6 20.6 C6.9 20.6 5.8 19.8 5 18.6 L1.4 13 C0.9 12.2 1.3 11.2 2.2 11 C2.8 10.9 3.3 11.1 3.7 11.6 L4.4 12.5 L4.4 2.4 C4.4 1.2 3 0.4 4.2 0.4 Z");

/** Draws the pointer with its hotspot at (x, y); `s` is its size in px */
function drawPointer(ctx: Ctx, kind: number, x: number, y: number, s: number, color: string, alpha: number, style: string) {
  const u = s / 20;
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.translate(x, y);
  if (style === "dot") {
    ctx.beginPath();
    ctx.arc(0, 0, s * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = color + "e6";
    ctx.shadowColor = "rgba(0,0,0,.4)";
    ctx.shadowBlur = s * 0.35;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = Math.max(1, u * 1.4);
    ctx.strokeStyle = "rgba(0,0,0,.55)";
    ctx.stroke();
    ctx.restore();
    return;
  }
  ctx.shadowColor = "rgba(0,0,0,.45)";
  ctx.shadowBlur = s * 0.28;
  ctx.shadowOffsetY = s * 0.08;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  if (kind === 1) {
    ctx.beginPath();
    ctx.moveTo(-3.6 * u, -9 * u);
    ctx.lineTo(3.6 * u, -9 * u);
    ctx.moveTo(0, -9 * u);
    ctx.lineTo(0, 9 * u);
    ctx.moveTo(-3.6 * u, 9 * u);
    ctx.lineTo(3.6 * u, 9 * u);
    ctx.strokeStyle = "rgba(0,0,0,.9)";
    ctx.lineWidth = 4.2 * u;
    ctx.stroke();
    ctx.shadowColor = "transparent";
    ctx.strokeStyle = color;
    ctx.lineWidth = 2 * u;
    ctx.stroke();
  } else if (kind === 2) {
    ctx.scale(u, u);
    ctx.translate(-4, -0.4);
    ctx.fillStyle = color;
    ctx.fill(HAND);
    ctx.shadowColor = "transparent";
    ctx.lineWidth = 1.3;
    ctx.strokeStyle = "rgba(0,0,0,.9)";
    ctx.stroke(HAND);
  } else if (kind === 3 || (kind >= 4 && kind <= 8)) {
    const arms = kind === 5 ? [[1, 0]] : kind === 6 ? [[0, 1]] : kind === 7 ? [[0.7, 0.7]] : kind === 8 ? [[0.7, -0.7]] : [[1, 0], [0, 1]];
    const reach = kind === 3 ? 9 : 8;
    ctx.beginPath();
    for (const [ax, ay] of arms) {
      ctx.moveTo(-ax * reach * u, -ay * reach * u);
      ctx.lineTo(ax * reach * u, ay * reach * u);
    }
    ctx.strokeStyle = "rgba(0,0,0,.9)";
    ctx.lineWidth = 4.2 * u;
    ctx.stroke();
    ctx.shadowColor = "transparent";
    ctx.strokeStyle = color;
    ctx.lineWidth = 2 * u;
    ctx.stroke();
  } else {
    ctx.scale(u, u);
    ctx.fillStyle = color;
    ctx.fill(ARROW);
    ctx.shadowColor = "transparent";
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(0,0,0,.92)";
    ctx.stroke(ARROW);
  }
  ctx.restore();
}

/* ---------- annotations ---------- */

function drawAnnotation(ctx: Ctx, a: Annotation, W: number, H: number, t: number) {
  const k = H / 1080;
  const fade = clamp(Math.min((t - a.start) / 0.2, (a.end - t) / 0.2), 0, 1);
  if (fade <= 0) return;
  ctx.save();
  ctx.globalAlpha = fade;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const x = a.x * W;
  const y = a.y * H;
  if (a.kind === "text") {
    const px = 30 * a.size * k;
    ctx.font = `600 ${px}px "Geist", "Segoe UI", system-ui, sans-serif`;
    ctx.textBaseline = "top";
    const lines = (a.text || "Texto").split("\n");
    const lw = Math.max(...lines.map((l) => ctx.measureText(l).width));
    const padX = px * 0.55;
    const padY = px * 0.4;
    const box = { x: x - padX, y: y - padY, w: lw + padX * 2, h: lines.length * px * 1.25 + padY * 2 - px * 0.25 };
    ctx.shadowColor = "rgba(0,0,0,.35)";
    ctx.shadowBlur = 18 * k;
    ctx.shadowOffsetY = 6 * k;
    rrect(ctx, box, px * 0.45);
    ctx.fillStyle = "rgba(10,10,12,.78)";
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.fillStyle = a.color;
    lines.forEach((l, i) => ctx.fillText(l, x, y + i * px * 1.25));
  } else if (a.kind === "arrow") {
    const x2 = (a.x + a.w) * W;
    const y2 = (a.y + a.h) * H;
    const ang = Math.atan2(y2 - y, x2 - x);
    const head = 20 * a.size * k;
    ctx.shadowColor = "rgba(0,0,0,.4)";
    ctx.shadowBlur = 10 * k;
    ctx.strokeStyle = a.color;
    ctx.fillStyle = a.color;
    ctx.lineWidth = 5 * a.size * k;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x2 - Math.cos(ang) * head * 0.6, y2 - Math.sin(ang) * head * 0.6);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - Math.cos(ang - 0.45) * head, y2 - Math.sin(ang - 0.45) * head);
    ctx.lineTo(x2 - Math.cos(ang + 0.45) * head, y2 - Math.sin(ang + 0.45) * head);
    ctx.closePath();
    ctx.fill();
  } else {
    const r = { x, y, w: a.w * W, h: a.h * H };
    rrect(ctx, r, 12 * k);
    if (a.kind === "highlight") {
      ctx.fillStyle = a.color + "47";
      ctx.fill();
    }
    ctx.strokeStyle = a.color;
    ctx.lineWidth = (a.kind === "box" ? 5 : 2.5) * a.size * k;
    ctx.stroke();
  }
  ctx.restore();
}

/* ---------- the picture ---------- */

export interface WebcamInput {
  source: CanvasImageSource;
  w: number;
  h: number;
}

export function renderFrame(ctx: Ctx, W: number, H: number, scene: Scene, video: CanvasImageSource, t: number, webcam: WebcamInput | null = null) {
  const { project } = scene;
  const k = H / 1080;
  const vw = project.width;
  const vh = project.height;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  drawBackground(ctx, W, H, project.frame.background, scene.bgImage, video, vw, vh);

  const fr = screenRect(W, H, project);
  const radius = project.frame.radius * k;
  const shadow = project.frame.shadow;
  if (shadow > 0) {
    ctx.save();
    ctx.shadowColor = `rgba(0,0,0,${0.6 * shadow})`;
    ctx.shadowBlur = 60 * shadow * k;
    ctx.shadowOffsetY = 22 * shadow * k;
    ctx.fillStyle = "#000";
    rrect(ctx, fr, radius);
    ctx.fill();
    ctx.restore();
  }

  // the screen, looked at through the camera
  const cam = scene.camera.at(t);
  const crop = project.frame.crop;
  const cx0 = crop.x * vw;
  const cy0 = crop.y * vh;
  const cw = crop.w * vw;
  const ch = crop.h * vh;
  const sw = cw / cam.z;
  const sh = ch / cam.z;
  const sx = clamp(cam.cx * vw - sw / 2, cx0, cx0 + cw - sw);
  const sy = clamp(cam.cy * vh - sh / 2, cy0, cy0 + ch - sh);
  ctx.save();
  rrect(ctx, fr, radius);
  ctx.clip();
  ctx.fillStyle = "#000";
  ctx.fillRect(fr.x, fr.y, fr.w, fr.h);
  ctx.drawImage(video, sx, sy, sw, sh, fr.x, fr.y, fr.w, fr.h);

  const cur = scene.cursor;
  const style = project.cursor.style;
  if (cur && style !== "hidden") {
    const toX = (nx: number) => fr.x + ((nx * vw - sx) / sw) * fr.w;
    const toY = (ny: number) => fr.y + ((ny * vh - sy) / sh) * fr.h;
    const state = cur.at(t);
    const size = 22 * project.cursor.size * (fr.h / 1080) * (1 + (cam.z - 1) * 0.6);
    const fx = project.cursor.click;
    // rings that open where a button was pressed
    if (fx === "ripple" || fx === "both") {
      for (const c of cur.clicks) {
        const age = t - c.t;
        if (age < 0 || age > 0.6) continue;
        const e = 1 - Math.pow(1 - age / 0.6, 3);
        const fade = 1 - age / 0.6;
        ctx.beginPath();
        ctx.arc(toX(c.x), toY(c.y), size * (0.3 + 1.1 * e), 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(255,255,255,${0.85 * fade})`;
        ctx.lineWidth = Math.max(1.5, size * 0.1 * fade);
        ctx.stroke();
        ctx.fillStyle = `rgba(255,255,255,${0.07 * fade})`;
        ctx.fill();
      }
    }
    if (state.visible && state.inside) {
      const press = fx === "bounce" || fx === "both" ? cur.press(t) : 0;
      const scale = 1 - 0.28 * press;
      const px = toX(state.x);
      const py = toY(state.y);
      // a few fading copies behind a fast pointer read as motion blur
      const v = cur.speed(t);
      const pxSpeed = Math.hypot((v.vx * vw) / sw * fr.w, (v.vy * vh) / sh * fr.h);
      if (project.cursor.motionBlur > 0 && pxSpeed > 400) {
        const ghosts = 4;
        for (let g = ghosts; g >= 1; g--) {
          const back = cur.at(t - g * 0.011);
          drawPointer(ctx, state.kind, toX(back.x), toY(back.y), size * scale, project.cursor.color, (0.16 * project.cursor.motionBlur * (ghosts + 1 - g)) / ghosts, style);
        }
      }
      drawPointer(ctx, state.kind, px, py, size * scale, project.cursor.color, 1, style);
    }
  }
  ctx.restore();

  if (webcam && project.webcamLook.enabled) {
    const look = project.webcamLook;
    const grow = look.reactToZoom ? 1 + (cam.z - 1) * 0.22 : 1;
    const bw = look.size * W * grow;
    const ar = webcam.w / webcam.h;
    const bh = look.shape === "circle" ? bw : bw / ar;
    const box = { x: look.x * W - bw / 2, y: look.y * H - bh / 2, w: bw, h: bh };
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,.5)";
    ctx.shadowBlur = 30 * k;
    ctx.shadowOffsetY = 10 * k;
    rrect(ctx, box, look.shape === "circle" ? bw / 2 : 18 * k);
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.clip();
    // cover-fit the camera into the bubble
    const s = Math.max(box.w / webcam.w, box.h / webcam.h);
    const dw = webcam.w * s;
    const dh = webcam.h * s;
    if (look.mirror) {
      ctx.translate(box.x + box.w, box.y);
      ctx.scale(-1, 1);
      ctx.drawImage(webcam.source, (box.w - dw) / 2, (box.h - dh) / 2, dw, dh);
    } else {
      ctx.drawImage(webcam.source, box.x + (box.w - dw) / 2, box.y + (box.h - dh) / 2, dw, dh);
    }
    ctx.restore();
    ctx.save();
    rrect(ctx, box, look.shape === "circle" ? bw / 2 : 18 * k);
    ctx.strokeStyle = "rgba(255,255,255,.35)";
    ctx.lineWidth = 2.5 * k;
    ctx.stroke();
    ctx.restore();
  }

  for (const a of project.annotations) {
    if (t >= a.start && t <= a.end) drawAnnotation(ctx, a, W, H, t);
  }
  ctx.restore();
}
