import { invoke } from "@tauri-apps/api/core";
import { isTauriEnvironment } from "./tauriBridge";
import type { BrowserExclusion } from "./browserOverlays";

export interface MirrorPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  floating: boolean;
  resizing?: boolean;
  exclusions: BrowserExclusion[];
}

export const hiddenMirror = (floating = false): MirrorPlacement => ({
  x: 0, y: 0, width: 0, height: 0, visible: false, floating, exclusions: [],
});

export interface AndroidDevice { serial: string; state: string; model: string }
export interface AndroidDiscovery { scrcpy: boolean; adb: boolean; devices: AndroidDevice[] }
export interface AndroidMirrorStatus {
  state: "idle" | "connecting" | "streaming" | "disconnected";
  serial: string | null;
  error: string | null;
}

export const androidDiscover = () => isTauriEnvironment()
  ? invoke<AndroidDiscovery>("android_mirror_discover")
  : Promise.resolve({ scrcpy: false, adb: false, devices: [] });
export const androidStart = (owner: string, serial: string) => invoke<void>("android_mirror_start", { owner, serial });
export const androidSync = (owner: string, placement: MirrorPlacement) => isTauriEnvironment()
  ? invoke<AndroidMirrorStatus>("android_mirror_sync", { owner, placement })
  : Promise.resolve<AndroidMirrorStatus>({ state: "idle", serial: null, error: null });
export const androidStop = (owner: string) => isTauriEnvironment()
  ? invoke<void>("android_mirror_stop", { owner })
  : Promise.resolve();
export const androidCapture = (owner: string) => invoke<string>("android_mirror_capture", { owner });
/** Where the picture sits inside a region the mirror covers ([left, top, right, bottom], same units), null if all black */
export const mirrorMeasure = (x: number, y: number, width: number, height: number) => isTauriEnvironment()
  ? invoke<[number, number, number, number] | null>("mirror_measure", { x, y, width, height })
  : Promise.resolve(null);
export const iosCapture = (owner: string) => invoke<string>("uxplay_capture", { owner });

export async function saveNoteImage(image: Blob) {
  if (image.size > 25 * 1024 * 1024) throw new Error("La imagen debe ocupar como máximo 25 MB.");
  if (!isTauriEnvironment()) throw new Error("Abre Maquina de escritorio para guardar la imagen.");
  return invoke<string>("note_image_save", { bytes: Array.from(new Uint8Array(await image.arrayBuffer())) });
}
