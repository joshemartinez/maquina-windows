import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { isTauriEnvironment } from "../tauriBridge";

/** Calls to the native half of the screen studio (src-tauri/src/studio.rs). */

export interface CaptureSource {
  id: string;
  kind: "monitor" | "window";
  title: string;
  app: string;
  x: number;
  y: number;
  w: number;
  h: number;
  primary: boolean;
  own: boolean;
}

export interface AudioInput {
  name: string;
  default: boolean;
}

export interface StartRequest {
  source: string;
  fps: number;
  bitrateMbps: number;
  maxSide: number;
  mic: boolean;
  micDevice: string | null;
  micGain: number;
  systemAudio: boolean;
  systemGain: number;
}

export interface StartInfo {
  id: string;
  dir: string;
  path: string;
}

export interface RecordingStatus {
  elapsedMs: number;
  paused: boolean;
  frames: number;
  path: string;
  bytes: number;
  id: string;
  dir: string;
}

export interface StopInfo {
  id: string;
  dir: string;
  path: string;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frames: number;
  hasAudio: boolean;
  warnings: string[];
  telemetry: { rect: [number, number, number, number]; cursor: number[][]; rects: number[][]; keys: number[] };
}

export interface LibraryEntry {
  id: string;
  dir: string;
  meta: string | null;
  sizeBytes: number;
  modifiedMs: number;
  hasVideo: boolean;
}

const need = () => {
  if (!isTauriEnvironment()) throw new Error("La grabación de pantalla solo está disponible en la app de escritorio");
};

export const studio = {
  available: isTauriEnvironment,
  root: async () => (need(), invoke<string>("studio_root")),
  sources: async () => (need(), invoke<CaptureSource[]>("studio_sources")),
  audioInputs: async () => (need(), invoke<AudioInput[]>("studio_audio_inputs")),
  start: async (req: StartRequest) => (need(), invoke<StartInfo>("studio_start", { req })),
  pause: async (paused: boolean) => (need(), invoke<void>("studio_pause", { paused })),
  status: async () => (need(), invoke<RecordingStatus | null>("studio_status")),
  stop: async () => (need(), invoke<StopInfo>("studio_stop")),
  list: async () => (need(), invoke<LibraryEntry[]>("studio_list")),
  remove: async (id: string) => (need(), invoke<void>("studio_delete", { id })),
  readText: async (path: string) => (need(), invoke<string | null>("studio_text_read", { path })),
  writeText: async (path: string, text: string) => (need(), invoke<void>("studio_text_write", { path, text })),
  size: async (path: string) => (need(), invoke<number>("studio_file_size", { path })),
  readRange: async (path: string, start: number, len: number) => (need(), invoke<ArrayBuffer>("studio_read_range", { path, start, len })),
  reveal: async (path: string) => (need(), invoke<void>("studio_reveal", { path })),
  /** `bar` false keeps the recording bar closed (the dynamic island shows the controls); the island still leaves the video */
  hud: async (show: boolean, bar = true) => (need(), invoke<void>("studio_hud", { show, bar })),
  /** Writes bytes at an offset of a file of the studio (raw body: no JSON in between) */
  writeAt: async (path: string, offset: number, bytes: Uint8Array, truncate = false) => {
    need();
    await invoke<void>("studio_write_at", bytes, { headers: { "x-path": encodeURIComponent(path), "x-offset": String(offset), "x-truncate": truncate ? "1" : "0" } });
  },
  /** A URL the video element can play */
  url: (path: string) => (isTauriEnvironment() ? convertFileSrc(path) : path),
};

export async function readJson<T>(path: string): Promise<T | null> {
  const text = await studio.readText(path);
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** Joins a folder and a name with the separator the folder itself uses: Studio recordings live under
 *  the OS's own video folder, so on Linux the recorded files must be joined with "/". */
export const joinPath = (dir: string, name: string) => {
  const separator = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return `${dir.replace(/[\\/]+$/, "")}${separator}${name}`;
};
