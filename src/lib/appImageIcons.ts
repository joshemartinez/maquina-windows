import { create } from "zustand";

const STORAGE_KEY = "maquina.appimage-icons.v1";
const CACHE_LIMIT = 20;
const MAX_STORED_LENGTH = 32_768;
const MAX_BUNDLED_LENGTH = 524_320;

const pathKey = (path: string) => path.replace(/\\/g, "/").toLowerCase();

function validIcon(value: unknown, limit = MAX_STORED_LENGTH): value is string {
  return typeof value === "string" && value.length <= limit &&
    /^data:image\/(png|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function readIcons(): Record<string, string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored).filter(([, icon]) => validIcon(icon)).slice(-CACHE_LIMIT));
  } catch {
    return {};
  }
}

const useIcons = create<Record<string, string>>(() => readIcons());

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY || event.key === null) useIcons.setState(readIcons(), true);
  });
}

function saveIcon(path: string, icon: string) {
  if (!validIcon(icon)) return;
  const key = pathKey(path);
  const current = { ...useIcons.getState(), ...readIcons() };
  if (current[key] === icon) return;
  delete current[key];
  const next = Object.fromEntries([...Object.entries(current), [key, icon]].slice(-CACHE_LIMIT));
  useIcons.setState(next, true);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); }
  catch { /* keep the icon in memory when storage is full or disabled */ }
}

export function cacheAppImageIcon(path: string, icon: string) {
  if (!validIcon(icon, MAX_BUNDLED_LENGTH)) return;
  if (icon.startsWith("data:image/png;") && icon.length <= MAX_STORED_LENGTH) { saveIcon(path, icon); return; }
  // Scale larger bundled icons once, outside the launch path, so they stay cheap to render and persist.
  const image = new Image();
  image.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const scale = 64 / Math.max(image.naturalWidth, image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(image, (64 - width) / 2, (64 - height) / 2, width, height);
    saveIcon(path, canvas.toDataURL());
  };
  image.src = icon;
}

export function useAppImageIcon(path?: string) {
  return useIcons((icons) => path ? icons[pathKey(path)] : undefined);
}
