/** Everything the screen studio stores about a recording: what was captured and how the editor presents it. */

/** What the native recorder wrote next to the video (screen pixels, milliseconds since the start). */
export interface Telemetry {
  /** [x, y, w, h] of the recorded source when the recording began */
  rect: [number, number, number, number];
  /** [t_ms, x, y, buttons, kind, visible] */
  cursor: number[][];
  /** [t_ms, x, y, w, h] each time the source moved or changed size */
  rects: number[][];
  /** when a key went down, in ms (never which key) */
  keys: number[];
}

export interface ZoomRegion {
  id: string;
  /** Source seconds */
  start: number;
  end: number;
  /** 1.2 – 4 */
  scale: number;
  /** Where to look, 0..1 over the source; null follows the cursor */
  focus: { x: number; y: number } | null;
}

export interface SpeedRegion {
  id: string;
  start: number;
  end: number;
  /** 0.25 – 8 */
  speed: number;
}

export interface CutRegion {
  id: string;
  start: number;
  end: number;
}

export type AnnotationKind = "text" | "arrow" | "box" | "highlight";

export interface Annotation {
  id: string;
  kind: AnnotationKind;
  start: number;
  end: number;
  /** 0..1 of the output picture. Arrows go from (x, y) to (x + w, y + h) */
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color: string;
  /** Relative size, 1 = normal */
  size: number;
}

export type BackgroundKind = "gradient" | "mesh" | "solid" | "image" | "blur";

export interface Background {
  kind: BackgroundKind;
  colors: string[];
  angle: number;
  /** URL of the picture for kind "image" */
  image?: string;
  /** For kind "image": blur in px at 1080p */
  blur: number;
}

export type AspectId = "source" | "16:9" | "9:16" | "1:1" | "4:5" | "4:3" | "21:9";

export type CursorStyle = "arrow" | "dot" | "hidden";
export type ClickEffect = "none" | "ripple" | "bounce" | "both";

export interface Project {
  version: 1;
  id: string;
  name: string;
  createdAt: number;
  /** Absolute path of the recorded MP4 */
  video: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  /** Path of the webcam recording, when there is one */
  webcam: string | null;

  frame: {
    aspect: AspectId;
    /** 0..0.3 of the shorter side */
    padding: number;
    /** px at 1080p */
    radius: number;
    /** 0..1 */
    shadow: number;
    background: Background;
    /** Visible part of the source, 0..1 */
    crop: { x: number; y: number; w: number; h: number };
  };
  cursor: {
    style: CursorStyle;
    size: number;
    /** 0..1 */
    smoothing: number;
    click: ClickEffect;
    motionBlur: number;
    color: string;
  };
  zoom: {
    regions: ZoomRegion[];
    /** How tightly the camera follows: 0 loose, 1 snappy */
    response: number;
  };
  speeds: SpeedRegion[];
  cuts: CutRegion[];
  annotations: Annotation[];
  webcamLook: {
    enabled: boolean;
    shape: "circle" | "rounded";
    /** Fraction of the picture's width */
    size: number;
    /** Centre, 0..1 */
    x: number;
    y: number;
    mirror: boolean;
    /** Grows a little with the zoom so it does not look lost */
    reactToZoom: boolean;
  };
  audio: { volume: number; muted: boolean };
}

export interface ExportSettings {
  format: "mp4" | "gif";
  /** Shorter side of the output: 0 = as the source, -1 = automatic */
  height: number;
  fps: 24 | 30 | 60;
  /** mp4: 0 draft, 1 good, 2 best */
  quality: 0 | 1 | 2;
}

export const uid = (): string => Math.random().toString(36).slice(2, 10);

export const ASPECTS: { id: AspectId; label: string; ratio: number | null }[] = [
  { id: "source", label: "Original", ratio: null },
  { id: "16:9", label: "16:9", ratio: 16 / 9 },
  { id: "9:16", label: "9:16", ratio: 9 / 16 },
  { id: "1:1", label: "1:1", ratio: 1 },
  { id: "4:5", label: "4:5", ratio: 4 / 5 },
  { id: "4:3", label: "4:3", ratio: 4 / 3 },
  { id: "21:9", label: "21:9", ratio: 21 / 9 },
];

export function defaultProject(info: {
  id: string;
  name: string;
  video: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
}): Project {
  return {
    version: 1,
    ...info,
    createdAt: Date.now(),
    webcam: null,
    frame: {
      aspect: "16:9",
      padding: 0.07,
      radius: 14,
      shadow: 0.55,
      background: { kind: "mesh", colors: ["#1e1b4b", "#4338ca", "#0ea5e9"], angle: 135, blur: 0 },
      crop: { x: 0, y: 0, w: 1, h: 1 },
    },
    cursor: { style: "arrow", size: 1.4, smoothing: 0.5, click: "both", motionBlur: 0.4, color: "#ffffff" },
    zoom: { regions: [], response: 0.6 },
    speeds: [],
    cuts: [],
    annotations: [],
    webcamLook: { enabled: true, shape: "circle", size: 0.15, x: 0.86, y: 0.76, mirror: true, reactToZoom: true },
    audio: { volume: 1, muted: false },
  };
}

export const DEFAULT_EXPORT: ExportSettings = { format: "mp4", height: -1, fps: 60, quality: 2 };
