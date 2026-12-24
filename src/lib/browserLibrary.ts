/**
 * The saved sites of the browser sidebar: pinned ones, favorites and folders. Pure functions over plain data so
 * they can be tested without a window; the store only keeps the result.
 */

export interface Site {
  id: string;
  url: string;
  title: string;
}

export interface Folder {
  id: string;
  name: string;
  open: boolean;
  items: Site[];
}

export interface Library {
  pinned: Site[];
  favorites: Site[];
  folders: Folder[];
  loose: Site[];
}

/** Where a site can live: one of the three flat lists or a folder id */
export type Zone = "pinned" | "favorites" | "loose" | (string & {});

export const EMPTY_LIBRARY: Library = { pinned: [], favorites: [], folders: [], loose: [] };

let counter = 0;
export const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** Two addresses that open the same page compare equal (a trailing slash or a #fragment does not make a new page) */
export function sameSite(a: string, b: string): boolean {
  return pageKey(a) === pageKey(b);
}

export function pageKey(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    return u.href.replace(/\/$/, "");
  } catch {
    return raw.trim();
  }
}

export function hostOf(raw: string): string {
  try {
    return new URL(raw).host.replace(/^www\./, "");
  } catch {
    return raw;
  }
}

/** Where the icon of a site is: its own /favicon.ico (no third party is told what you visit) */
export function faviconOf(raw: string): string | null {
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) ? `${u.origin}/favicon.ico` : null;
  } catch {
    return null;
  }
}

export function defaultTitle(url: string, title?: string): string {
  return (title ?? "").trim() || hostOf(url);
}

const listsOf = (lib: Library): Site[][] => [lib.pinned, lib.favorites, lib.loose, ...lib.folders.map((f) => f.items)];

export function allSites(lib: Library): Site[] {
  return listsOf(lib).flat();
}

export function inList(list: Site[], url: string): Site | undefined {
  return list.find((s) => sameSite(s.url, url));
}

function listOf(lib: Library, zone: Zone): Site[] | null {
  if (zone === "pinned") return lib.pinned;
  if (zone === "favorites") return lib.favorites;
  if (zone === "loose") return lib.loose;
  return lib.folders.find((f) => f.id === zone)?.items ?? null;
}

function withList(lib: Library, zone: Zone, next: Site[]): Library {
  if (zone === "pinned") return { ...lib, pinned: next };
  if (zone === "favorites") return { ...lib, favorites: next };
  if (zone === "loose") return { ...lib, loose: next };
  return { ...lib, folders: lib.folders.map((f) => (f.id === zone ? { ...f, items: next } : f)) };
}

/** Add the site to the zone (does nothing when that zone already has the address) */
export function addSite(lib: Library, zone: Zone, url: string, title?: string): Library {
  const list = listOf(lib, zone);
  if (!list || !url || inList(list, url)) return lib;
  return withList(lib, zone, [...list, { id: newId("s"), url, title: defaultTitle(url, title) }]);
}

/** Star / pin: adds the address to the zone, or takes it out when it was already there */
export function toggleSite(lib: Library, zone: Zone, url: string, title?: string): Library {
  const list = listOf(lib, zone);
  if (!list || !url) return lib;
  const hit = inList(list, url);
  return hit ? withList(lib, zone, list.filter((s) => s.id !== hit.id)) : addSite(lib, zone, url, title);
}

export function removeSite(lib: Library, id: string): Library {
  return {
    pinned: lib.pinned.filter((s) => s.id !== id),
    favorites: lib.favorites.filter((s) => s.id !== id),
    loose: lib.loose.filter((s) => s.id !== id),
    folders: lib.folders.map((f) => ({ ...f, items: f.items.filter((s) => s.id !== id) })),
  };
}

export function renameSite(lib: Library, id: string, title: string): Library {
  const name = title.trim();
  if (!name) return lib;
  const rename = (list: Site[]) => list.map((s) => (s.id === id ? { ...s, title: name } : s));
  return {
    pinned: rename(lib.pinned),
    favorites: rename(lib.favorites),
    loose: rename(lib.loose),
    folders: lib.folders.map((f) => ({ ...f, items: rename(f.items) })),
  };
}

/** Move a site to a zone, before another site of that zone (or at the end) */
export function moveSite(lib: Library, id: string, zone: Zone, beforeId?: string): Library {
  const site = allSites(lib).find((s) => s.id === id);
  if (!site || !listOf(lib, zone) || id === beforeId) return lib;
  const without = removeSite(lib, id);
  const list = listOf(without, zone);
  if (!list) return lib;
  const at = beforeId ? list.findIndex((s) => s.id === beforeId) : -1;
  const next = at < 0 ? [...list, site] : [...list.slice(0, at), site, ...list.slice(at)];
  return withList(without, zone, next);
}

export function addFolder(lib: Library, name: string): { library: Library; id: string } {
  const id = newId("f");
  const clean = name.trim() || "Carpeta nueva";
  return { library: { ...lib, folders: [...lib.folders, { id, name: clean, open: true, items: [] }] }, id };
}

export function renameFolder(lib: Library, id: string, name: string): Library {
  const clean = name.trim();
  if (!clean) return lib;
  return { ...lib, folders: lib.folders.map((f) => (f.id === id ? { ...f, name: clean } : f)) };
}

export function toggleFolder(lib: Library, id: string): Library {
  return { ...lib, folders: lib.folders.map((f) => (f.id === id ? { ...f, open: !f.open } : f)) };
}

/** Deleting a folder keeps its sites: they go to the loose list instead of being lost */
export function removeFolder(lib: Library, id: string): Library {
  const folder = lib.folders.find((f) => f.id === id);
  if (!folder) return lib;
  const known = new Set(lib.loose.map((s) => pageKey(s.url)));
  const rescued = folder.items.filter((s) => !known.has(pageKey(s.url)));
  return { ...lib, loose: [...lib.loose, ...rescued], folders: lib.folders.filter((f) => f.id !== id) };
}

export function moveFolder(lib: Library, id: string, beforeId?: string): Library {
  const folder = lib.folders.find((f) => f.id === id);
  if (!folder || id === beforeId) return lib;
  const rest = lib.folders.filter((f) => f.id !== id);
  const at = beforeId ? rest.findIndex((f) => f.id === beforeId) : -1;
  return { ...lib, folders: at < 0 ? [...rest, folder] : [...rest.slice(0, at), folder, ...rest.slice(at)] };
}

/** Keeps only what a saved library can contain, so a hand-edited or old file never breaks the sidebar */
export function sanitizeLibrary(raw: unknown): Library {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const sites = (v: unknown): Site[] =>
    (Array.isArray(v) ? v : []).flatMap((s) => {
      const x = s as Partial<Site> | null;
      return x && typeof x.url === "string" && x.url
        ? [{ id: typeof x.id === "string" && x.id ? x.id : newId("s"), url: x.url, title: defaultTitle(x.url, typeof x.title === "string" ? x.title : "") }]
        : [];
    });
  const folders = (Array.isArray(o.folders) ? o.folders : []).flatMap((f) => {
    const x = f as Partial<Folder> | null;
    return x && typeof x.name === "string"
      ? [{ id: typeof x.id === "string" && x.id ? x.id : newId("f"), name: x.name || "Carpeta", open: x.open !== false, items: sites(x.items) }]
      : [];
  });
  return { pinned: sites(o.pinned), favorites: sites(o.favorites), loose: sites(o.loose), folders };
}
