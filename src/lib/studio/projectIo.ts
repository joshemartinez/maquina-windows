import { autoZoomRegions } from "./camera.ts";
import { CursorTrack } from "./cursor.ts";
import { defaultProject, type Project, type Telemetry } from "./types.ts";
import { joinPath, readJson, studio, type LibraryEntry, type StopInfo } from "./bridge.ts";

/** What the library shows about a recording without opening it */
export interface RecordingMeta {
  id: string;
  name: string;
  createdAt: number;
  duration: number;
  width: number;
  height: number;
  /** Small JPEG as a data URL */
  thumb: string | null;
}

export interface OpenProject {
  dir: string;
  project: Project;
  telemetry: Telemetry;
}

const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

export function defaultName(t = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Grabación ${t.getDate()} ${MONTHS[t.getMonth()]} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

/** First picture of a video as a small JPEG (for the library) */
export async function makeThumbnail(url: string, at = 0.4): Promise<string | null> {
  try {
    const v = document.createElement("video");
    v.crossOrigin = "anonymous";
    v.muted = true;
    v.preload = "auto";
    v.src = url;
    await new Promise<void>((res, rej) => {
      v.onloadeddata = () => res();
      v.onerror = () => rej(new Error("video"));
    });
    v.currentTime = Math.min(at, Math.max(0, (v.duration || 1) - 0.05));
    await new Promise<void>((res) => (v.onseeked = () => res()));
    const w = 320;
    const h = Math.round((w * v.videoHeight) / v.videoWidth);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d")!.drawImage(v, 0, 0, w, h);
    v.removeAttribute("src");
    v.load();
    return c.toDataURL("image/jpeg", 0.65);
  } catch {
    return null;
  }
}

export async function saveProject(dir: string, project: Project): Promise<void> {
  await studio.writeText(joinPath(dir, "project.json"), JSON.stringify(project));
}

export async function saveMeta(dir: string, meta: RecordingMeta): Promise<void> {
  await studio.writeText(joinPath(dir, "meta.json"), JSON.stringify(meta));
}

/** A fresh project for a recording that has just been made, with the zoom the person's clicks suggest */
export async function createProject(info: StopInfo, webcam: string | null = null, crop: { x: number; y: number; w: number; h: number } | null = null): Promise<OpenProject> {
  const duration = Math.max(0.1, info.durationMs / 1000);
  const project = defaultProject({
    id: info.id,
    name: defaultName(),
    video: info.path,
    duration,
    width: info.width,
    height: info.height,
    fps: info.fps,
    hasAudio: info.hasAudio,
  });
  project.webcam = webcam;
  if (crop && crop.w > 0.02 && crop.h > 0.02) {
    // recording only some widgets: show just what they covered, in its own shape
    project.frame.crop = crop;
    project.frame.aspect = "source";
  }
  const telemetry: Telemetry = info.telemetry;
  try {
    project.zoom.regions = autoZoomRegions(new CursorTrack(telemetry, project.cursor.smoothing), duration);
  } catch {
    // no pointer track: the recording is still editable, just without suggestions
  }
  await saveProject(info.dir, project);
  const thumb = await makeThumbnail(studio.url(info.path), Math.min(1, duration / 2));
  await saveMeta(info.dir, { id: info.id, name: project.name, createdAt: project.createdAt, duration, width: info.width, height: info.height, thumb });
  return { dir: info.dir, project, telemetry };
}

export async function loadProject(entry: Pick<LibraryEntry, "dir">): Promise<OpenProject | null> {
  const project = await readJson<Project>(joinPath(entry.dir, "project.json"));
  const telemetry = await readJson<Telemetry>(joinPath(entry.dir, "telemetry.json"));
  if (!project) return null;
  return { dir: entry.dir, project, telemetry: telemetry ?? { rect: [0, 0, project.width, project.height], cursor: [], rects: [], keys: [] } };
}

export function parseMeta(entry: LibraryEntry): RecordingMeta | null {
  if (!entry.meta) return null;
  try {
    return JSON.parse(entry.meta) as RecordingMeta;
  } catch {
    return null;
  }
}
