export type WallpaperMediaKind = "image" | "video";

export interface StoredWallpaperRecord {
  id: string;
  blob?: Blob;
  externalUrl?: string;
  name: string;
  mimeType: string;
  kind: WallpaperMediaKind;
  size: number;
  updatedAt: number;
}

const DB_NAME = "maquina_wallpaper_db_v1";
const STORE_NAME = "wallpapers";
const CURRENT_KEY = "active_wallpaper";

const VIDEO_EXTENSIONS = [
  ".mp4",
  ".webm",
  ".mov",
  ".mkv",
  ".ogv",
  ".ogg",
  ".avi",
  ".m4v",
];

export function detectWallpaperKind(
  fileOrUrl: File | { name?: string; type?: string; url?: string }
): WallpaperMediaKind {
  if (fileOrUrl instanceof File) {
    if (fileOrUrl.type.startsWith("video/")) return "video";
    const lower = fileOrUrl.name.toLowerCase();
    if (VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext))) return "video";
    return "image";
  }

  if (fileOrUrl.type && fileOrUrl.type.startsWith("video/")) {
    return "video";
  }
  const target = (fileOrUrl.name || fileOrUrl.url || "").toLowerCase().split("?")[0];
  if (VIDEO_EXTENSIONS.some((ext) => target.endsWith(ext))) {
    return "video";
  }
  return "image";
}

function openWallpaperDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveWallpaperFileToIdb(
  file: File
): Promise<StoredWallpaperRecord> {
  const kind = detectWallpaperKind(file);
  const record: StoredWallpaperRecord = {
    id: CURRENT_KEY,
    blob: file,
    name: file.name,
    mimeType: file.type || (kind === "video" ? "video/mp4" : "image/png"),
    kind,
    size: file.size,
    updatedAt: Date.now(),
  };

  const db = await openWallpaperDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(record);
    req.onsuccess = () => resolve(record);
    req.onerror = () => reject(req.error);
  });
}

export async function saveWallpaperUrlToIdb(
  url: string,
  forcedKind?: WallpaperMediaKind
): Promise<StoredWallpaperRecord> {
  const kind = forcedKind || detectWallpaperKind({ url });
  const name = url.split("/").pop()?.split("?")[0] || "Wallpaper URL";
  const record: StoredWallpaperRecord = {
    id: CURRENT_KEY,
    externalUrl: url,
    name,
    mimeType: kind === "video" ? "video/mp4" : "image/*",
    kind,
    size: 0,
    updatedAt: Date.now(),
  };

  const db = await openWallpaperDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(record);
    req.onsuccess = () => resolve(record);
    req.onerror = () => reject(req.error);
  });
}

export async function loadWallpaperFromIdb(): Promise<StoredWallpaperRecord | null> {
  try {
    const db = await openWallpaperDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(CURRENT_KEY);
      req.onsuccess = () => resolve((req.result as StoredWallpaperRecord) || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function clearWallpaperFromIdb(): Promise<void> {
  try {
    const db = await openWallpaperDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(CURRENT_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // ignore
  }
}
