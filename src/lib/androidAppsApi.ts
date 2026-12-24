import { invoke } from "@tauri-apps/api/core";
import { isTauriEnvironment } from "./tauriBridge";
import type { MirrorPlacement } from "./screenMirrorApi";

export type AndroidPower = "off" | "starting" | "ready" | "stopping";

export interface AndroidAppsStatus {
  supported: boolean;
  /** the official Android emulator is installed (Android Studio's SDK) */
  emulator: boolean;
  /** best system image found, e.g. "Android 16 · Google Play" */
  image: string | null;
  scrcpy: boolean;
  downloading: boolean;
  power: AndroidPower;
  /** Maquina's device has never started: the first start takes a few minutes */
  firstBoot: boolean;
  seconds: number;
  error: string | null;
}

export interface AndroidApp { name: string; package: string; system: boolean; /** real icon (data URL) */ icon: string | null }

export interface AndroidAppWindow {
  state: "idle" | "opening" | "open" | "closed";
  package: string | null;
  error: string | null;
  /** size of the picture (the phone's screen as it is turned), once the app shows */
  frame?: [number, number] | null;
  /** the window was opened with its own frame (floating) */
  floating?: boolean;
  needsNativeSize?: boolean;
}

const OFFLINE: AndroidAppsStatus = {
  supported: false, emulator: false, image: null, scrcpy: false, downloading: false,
  power: "off", firstBoot: true, seconds: 0, error: null,
};

let pendingStatus: Promise<AndroidAppsStatus> | undefined;
export function androidAppsStatus(): Promise<AndroidAppsStatus> {
  if (!isTauriEnvironment()) return Promise.resolve(OFFLINE);
  pendingStatus ??= invoke<AndroidAppsStatus>("android_apps_status")
    .finally(() => { pendingStatus = undefined; });
  return pendingStatus;
}
export const androidAppsPowerOn = () => invoke<void>("android_apps_power_on");
export const androidAppsPowerOff = () => invoke<void>("android_apps_power_off");
export const androidAppsList = (refresh = false) => invoke<AndroidApp[]>("android_apps_list", { refresh });
/** Resolves to the package that was newly installed, if any */
export const androidAppsInstall = (path: string) => invoke<string | null>("android_apps_install", { path });
export const androidAppsUninstall = (pkg: string) => invoke<void>("android_apps_uninstall", { package: pkg });
export const androidAppsPick = () => invoke<string | null>("android_apps_pick");
/** `pkg` "" shows the whole phone; the box is the widget body in window units (zoom applied) */
export const androidAppsOpen = (owner: string, pkg: string, box: { x: number; y: number; width: number; height: number },
  zoom: number, floating: boolean, name: string) =>
  invoke<void>("android_apps_open", { owner, package: pkg, ...box, zoom, floating, name });
export const androidAppsSync = (owner: string, placement: MirrorPlacement) => isTauriEnvironment()
  ? invoke<AndroidAppWindow>("android_apps_sync", { owner, placement })
  : Promise.resolve<AndroidAppWindow>({ state: "idle", package: null, error: null });
export const androidAppsClose = (owner: string) => isTauriEnvironment()
  ? invoke<void>("android_apps_close", { owner })
  : Promise.resolve();
export const androidAppsKey = (owner: string, key: "back" | "home" | "recents") =>
  invoke<void>("android_apps_key", { owner, key });
export const androidAppsLaunch = (pkg: string) => invoke<void>("android_apps_launch", { package: pkg });
export const androidAppsGetScrcpy = () => invoke<void>("android_apps_get_scrcpy");

export const isAndroidPackage = (path: string) => /\.(apk|xapk|apks)$/i.test(path);
