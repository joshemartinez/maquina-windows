import { currentLocale } from "../../lib/i18n";

/** "hace 5 minutos" / "5 minutes ago" in the interface language. */
export function relativeTime(ms: number, now = Date.now()): string {
  let value = (ms - now) / 1000;
  const fmt = new Intl.RelativeTimeFormat(currentLocale(), { numeric: "auto" });
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [["second", 60], ["minute", 60], ["hour", 24], ["day", 7], ["week", 4.35], ["month", 12], ["year", Infinity]];
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) return fmt.format(Math.round(value), unit);
    value /= size;
  }
  return "";
}

export function formatBytes(bytes: number): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
export const dirname = (path: string) => { const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")); return i > 0 ? path.slice(0, i) : ""; };
export const separatorOf = (path: string) => path.includes("\\") ? "\\" : "/";
export const joinPath = (root: string, rel: string) => {
  const sep = separatorOf(root);
  return `${root.replace(/[\\/]+$/, "")}${sep}${rel.split("/").join(sep)}`;
};
/** `root\src\a.ts` → `src/a.ts`; null when the path is not inside root. */
export function relativeTo(root: string, path: string): string | null {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = norm(root), p = norm(path);
  if (p.toLowerCase() === r.toLowerCase()) return "";
  if (!p.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return null;
  return p.slice(r.length + 1);
}
export const extensionOf = (path: string) => { const name = basename(path); const i = name.lastIndexOf("."); return i > 0 ? name.slice(i + 1).toLowerCase() : ""; };

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);
const VIDEO = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v", "ogv"]);
const AUDIO = new Set(["mp3", "wav", "ogg", "flac", "m4a", "aac"]);
export type MediaKind = "image" | "video" | "audio";
export function mediaKindOf(path: string): MediaKind | null {
  const ext = extensionOf(path);
  return IMAGE.has(ext) ? "image" : VIDEO.has(ext) ? "video" : AUDIO.has(ext) ? "audio" : null;
}
export const isMarkdown = (path: string) => ["md", "markdown", "mdx"].includes(extensionOf(path));

/** Text pasted into a terminal for a path: quoted when it has spaces, with a trailing space. */
export const terminalPath = (path: string) => (path.includes(" ") ? `"${path}" ` : `${path} `);
