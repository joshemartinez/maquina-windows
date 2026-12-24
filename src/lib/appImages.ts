export interface AppImagePin {
  id: string;
  path: string;
  distro: string;
  name: string;
}

/** What a Linux app file is, by its name: the backend checks its contents again before opening it. */
export type LinuxAppKind = "appimage" | "deb" | "rpm" | "snap" | "tar";

const KINDS: [RegExp, LinuxAppKind][] = [
  [/\.appimage$/i, "appimage"],
  [/\.deb$/i, "deb"],
  [/\.rpm$/i, "rpm"],
  [/\.snap$/i, "snap"],
  [/\.(tar(\.(gz|xz|bz2|zst))?|tgz|txz|tbz2?|tzst)$/i, "tar"],
];

export function linuxAppKind(path: string): LinuxAppKind | null {
  const filename = path.split(/[\\/]/).pop() ?? "";
  for (const [pattern, kind] of KINDS) {
    const match = filename.match(pattern);
    if (match && match.index! > 0) return kind;
  }
  return null;
}

/** Packages that the distribution installs (as root) before opening them; the rest open in place or extracted. */
export const installsPackage = (path: string) => ["deb", "rpm", "snap"].includes(linuxAppKind(path) ?? "");

/**
 * A readable name from the filename until the app reports its own: `obsidian_1.15.1_amd64.deb` → `obsidian`,
 * `sublime-text-4200-1.x86_64.rpm` → `sublime-text`. AppImages keep their whole name.
 */
export function appImageName(path: string) {
  const filename = path.split(/[\\/]/).pop() ?? "";
  const kind = linuxAppKind(filename);
  if (!kind) return null;
  let name = filename.replace(KINDS.find(([, other]) => other === kind)![0], "").trim();
  if (kind === "deb" || kind === "snap") name = name.split("_")[0];
  if (kind === "rpm") name = name.replace(/\.(x86_64|aarch64|noarch|i[3-6]86)$/i, "").replace(/-\d[^-]*-[^-]+$/, "");
  return name.trim() || null;
}

export function appImagePin(path: string, distro: string): AppImagePin | null {
  const name = appImageName(path);
  if (!name || !distro) return null;
  const key = path.replace(/\\/g, "/").toLowerCase();
  return { id: `appimage:${JSON.stringify([distro, key])}`, path, distro, name };
}

export function parseAppImagePins(raw: string | null): AppImagePin[] {
  let data: unknown;
  try { data = JSON.parse(raw ?? "[]"); }
  catch { return []; }
  if (!Array.isArray(data)) return [];
  const pins = new Map<string, AppImagePin>();
  for (const entry of data) {
    if (typeof entry?.path !== "string" || typeof entry?.distro !== "string") continue;
    const pin = appImagePin(entry.path, entry.distro);
    // Keep the name the app reported about itself once it opened.
    if (pin && typeof entry.name === "string" && entry.name.trim()) pin.name = entry.name.trim().slice(0, 120);
    if (pin) pins.set(pin.id, pin);
  }
  return [...pins.values()];
}
