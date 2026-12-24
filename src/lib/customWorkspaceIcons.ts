import type { WorkspaceIconId } from "../types/workspace";

export const CUSTOM_WORKSPACE_ICON_PREFIX = "custom:";
export const CUSTOM_WORKSPACE_ICONS_STORAGE_KEY = "maquina_custom_workspace_icons_v1";
export const MAX_CUSTOM_ICON_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_CUSTOM_SVG_BYTES = 128 * 1024;
export const MAX_CUSTOM_RASTER_BYTES = 220 * 1024;
export const CUSTOM_ICON_TARGET_PX = 128;
export const MAX_SAVED_CUSTOM_ICONS = 32;

export type CustomWorkspaceIconId = `custom:${string}`;

export interface CustomWorkspaceIconEntry {
  id: CustomWorkspaceIconId;
  name: string;
  createdAt: number;
}

const ALLOWED_CUSTOM_DATA_URL =
  /^data:image\/(?:png|jpeg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon|avif|bmp);base64,[A-Za-z0-9+/=]+$/i;

const DANGEROUS_SVG_PATTERN =
  /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\son\w+\s*=|javascript:|data:\s*text\/html|(?:xlink:)?href\s*=\s*["']\s*https?:/i;

const listeners = new Set<() => void>();

function notifyListeners(): void {
  listeners.forEach((fn) => fn());
}

export function subscribeCustomWorkspaceIcons(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isCustomWorkspaceIcon(iconId: unknown): iconId is CustomWorkspaceIconId {
  if (typeof iconId !== "string" || !iconId.startsWith(CUSTOM_WORKSPACE_ICON_PREFIX)) return false;
  if (iconId.length > 300_000) return false;
  return ALLOWED_CUSTOM_DATA_URL.test(iconId.slice(CUSTOM_WORKSPACE_ICON_PREFIX.length));
}

const normalizedSvgCache = new Map<string, string>();

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseSvgDimension(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = raw.trim().match(/^([\d.]+)(px|em)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  return m[2]?.toLowerCase() === "em" ? n * 16 : n;
}

/** Ensure custom SVGs (including old ones saved in localStorage) have a viewBox and no fixed size lock. */
export function normalizeCustomSvgText(text: string): string {
  return text.replace(/<svg\b([^>]*)>/i, (full, attrs: string) => {
    let nextAttrs = attrs;
    const hasViewBox = /\bviewBox\s*=/i.test(nextAttrs);
    if (!hasViewBox) {
      const wMatch = nextAttrs.match(/\bwidth\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const hMatch = nextAttrs.match(/\bheight\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const w = parseSvgDimension(wMatch?.[1] ?? wMatch?.[2]);
      const h = parseSvgDimension(hMatch?.[1] ?? hMatch?.[2]);
      if (!w || !h) return full;
      nextAttrs = `${nextAttrs} viewBox="0 0 ${w} ${h}"`;
    }
    nextAttrs = nextAttrs.replace(/\s+(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
    if (!/\bpreserveAspectRatio\s*=/i.test(nextAttrs)) {
      nextAttrs = `${nextAttrs} preserveAspectRatio="xMidYMid meet"`;
    }
    return `<svg${nextAttrs}>`;
  });
}

export function customWorkspaceIconSrc(iconId: unknown): string | null {
  if (!isCustomWorkspaceIcon(iconId)) return null;
  const rawSrc = iconId.slice(CUSTOM_WORKSPACE_ICON_PREFIX.length);
  const svgPrefix = "data:image/svg+xml;base64,";
  if (!rawSrc.toLowerCase().startsWith(svgPrefix)) return rawSrc;
  const cached = normalizedSvgCache.get(rawSrc);
  if (cached) return cached;
  try {
    const text = new TextDecoder().decode(base64ToBytes(rawSrc.slice(svgPrefix.length)));
    const normalized = normalizeCustomSvgText(text);
    const result = normalized === text ? rawSrc : `${svgPrefix}${bytesToBase64(new TextEncoder().encode(normalized))}`;
    if (normalizedSvgCache.size >= 256) normalizedSvgCache.clear();
    normalizedSvgCache.set(rawSrc, result);
    return result;
  } catch {
    return rawSrc;
  }
}

export function sanitizeWorkspaceIconId(iconId: unknown): WorkspaceIconId | undefined {
  if (typeof iconId !== "string" || !iconId) return undefined;
  if (iconId.startsWith(CUSTOM_WORKSPACE_ICON_PREFIX)) {
    return isCustomWorkspaceIcon(iconId) ? iconId : undefined;
  }
  return iconId as WorkspaceIconId;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function svgTextToDataUrl(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_CUSTOM_SVG_BYTES) {
    throw new Error("El SVG no puede superar 128 KB.");
  }
  if (!/<svg[\s>]/i.test(text) || DANGEROUS_SVG_PATTERN.test(text)) {
    throw new Error("SVG no válido.");
  }
  const normalized = normalizeCustomSvgText(text);
  const encodedBytes = normalized === text ? bytes : new TextEncoder().encode(normalized);
  return `data:image/svg+xml;base64,${bytesToBase64(encodedBytes)}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("No se pudo leer la imagen."));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) resolve(img);
      else reject(new Error("No se pudo leer la imagen."));
    };
    img.onerror = () => reject(new Error("No se pudo leer la imagen."));
    img.src = src;
  });
}

function downscaleToPngDataUrl(img: HTMLImageElement, targetPx = CUSTOM_ICON_TARGET_PX): string {
  const scale = Math.min(1, targetPx / Math.max(img.naturalWidth, img.naturalHeight));
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No se pudo procesar la imagen.");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  return canvas.toDataURL("image/png");
}

function cleanIconName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, "").trim();
  return base.slice(0, 60) || "Icono personalizado";
}

export async function fileToCustomWorkspaceIcon(file: File): Promise<CustomWorkspaceIconEntry> {
  if (!file) throw new Error("Archivo no válido.");
  if (file.size > MAX_CUSTOM_ICON_FILE_BYTES) {
    throw new Error("La imagen no puede superar 5 MB.");
  }

  const isSvg = file.type === "image/svg+xml" || /\.svg$/i.test(file.name);
  let dataUrl: string;

  if (isSvg) {
    dataUrl = svgTextToDataUrl(await file.text());
  } else {
    const isSupportedRaster =
      file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|ico|bmp|avif)$/i.test(file.name);
    if (!isSupportedRaster) {
      throw new Error("Formato no compatible. Usa PNG, SVG, JPG, WebP, GIF o ICO.");
    }
    const raw = (await readFileAsDataUrl(file)).replace(/^data:image\/jpg;/i, "data:image/jpeg;");
    if (!ALLOWED_CUSTOM_DATA_URL.test(raw)) {
      throw new Error("Formato no compatible. Usa PNG, SVG, JPG, WebP, GIF o ICO.");
    }
    const img = await loadImageElement(raw);
    const keepAnimatedOrIcon =
      (/^data:image\/(?:gif|x-icon|vnd\.microsoft\.icon);/i.test(raw) ||
        (img.naturalWidth <= CUSTOM_ICON_TARGET_PX && img.naturalHeight <= CUSTOM_ICON_TARGET_PX)) &&
      raw.length <= MAX_CUSTOM_RASTER_BYTES;

    dataUrl = keepAnimatedOrIcon ? raw : downscaleToPngDataUrl(img);
    if (dataUrl.length > MAX_CUSTOM_RASTER_BYTES) {
      dataUrl = downscaleToPngDataUrl(img, 96);
    }
    if (dataUrl.length > MAX_CUSTOM_RASTER_BYTES) {
      dataUrl = downscaleToPngDataUrl(img, 64);
    }
    if (!ALLOWED_CUSTOM_DATA_URL.test(dataUrl) || dataUrl.length > MAX_CUSTOM_RASTER_BYTES) {
      throw new Error("La imagen es demasiado grande para guardarla como icono.");
    }
  }

  return {
    id: `${CUSTOM_WORKSPACE_ICON_PREFIX}${dataUrl}`,
    name: cleanIconName(file.name),
    createdAt: Date.now(),
  };
}

export function loadCustomWorkspaceIcons(): CustomWorkspaceIconEntry[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(CUSTOM_WORKSPACE_ICONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is CustomWorkspaceIconEntry =>
          Boolean(item) &&
          typeof item === "object" &&
          isCustomWorkspaceIcon((item as CustomWorkspaceIconEntry).id) &&
          typeof (item as CustomWorkspaceIconEntry).name === "string"
      )
      .slice(0, MAX_SAVED_CUSTOM_ICONS);
  } catch {
    return [];
  }
}

function writeCustomWorkspaceIcons(entries: CustomWorkspaceIconEntry[]): CustomWorkspaceIconEntry[] {
  if (typeof localStorage === "undefined") return entries;
  let list = entries.slice(0, MAX_SAVED_CUSTOM_ICONS);
  while (list.length > 0) {
    try {
      localStorage.setItem(CUSTOM_WORKSPACE_ICONS_STORAGE_KEY, JSON.stringify(list));
      notifyListeners();
      return list;
    } catch {
      list = list.slice(0, -1);
    }
  }
  try {
    localStorage.setItem(CUSTOM_WORKSPACE_ICONS_STORAGE_KEY, "[]");
  } catch {
    // ignore storage errors
  }
  notifyListeners();
  return [];
}

export function saveCustomWorkspaceIcon(entry: CustomWorkspaceIconEntry): CustomWorkspaceIconEntry[] {
  if (!isCustomWorkspaceIcon(entry.id)) return loadCustomWorkspaceIcons();
  const existing = loadCustomWorkspaceIcons().filter((item) => item.id !== entry.id);
  return writeCustomWorkspaceIcons([entry, ...existing]);
}

export function removeCustomWorkspaceIcon(id: string): CustomWorkspaceIconEntry[] {
  const next = loadCustomWorkspaceIcons().filter((item) => item.id !== id);
  return writeCustomWorkspaceIcons(next);
}
