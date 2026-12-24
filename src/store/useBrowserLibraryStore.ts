import { create } from "zustand";
import {
  addFolder,
  addSite,
  EMPTY_LIBRARY,
  moveFolder,
  moveSite,
  removeFolder,
  removeSite,
  renameFolder,
  renameSite,
  sanitizeLibrary,
  toggleFolder,
  toggleSite,
  type Library,
  type Zone,
} from "../lib/browserLibrary";
import { engineById, type SearchEngineId } from "../lib/browserUrl";

const KEY = "maquina.browser.library.v1";
export const SIDEBAR_MIN = 168;
export const SIDEBAR_MAX = 360;
export const SIDEBAR_DEFAULT = 208;

interface BrowserLibraryState extends Library {
  /** Width of the side bar, shared by every browser window */
  width: number;
  /** The search engine of every browser: its home page is where a new browser opens */
  engine: SearchEngineId;
  setWidth: (width: number) => void;
  setEngine: (engine: SearchEngineId) => void;
  toggle: (zone: Zone, url: string, title?: string) => void;
  save: (zone: Zone, url: string, title?: string) => void;
  remove: (id: string) => void;
  rename: (id: string, title: string) => void;
  move: (id: string, zone: Zone, beforeId?: string) => void;
  newFolder: (name: string) => string;
  renameFolder: (id: string, name: string) => void;
  toggleFolder: (id: string) => void;
  removeFolder: (id: string) => void;
  moveFolder: (id: string, beforeId?: string) => void;
}

function load(): Library & { width: number; engine: SearchEngineId } {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "null") as { width?: number; engine?: string } | null;
    const width = typeof raw?.width === "number" ? Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, raw.width)) : SIDEBAR_DEFAULT;
    return { ...sanitizeLibrary(raw), width, engine: engineById(raw?.engine).id };
  } catch {
    return { ...EMPTY_LIBRARY, width: SIDEBAR_DEFAULT, engine: engineById(undefined).id };
  }
}

const libraryOf = (s: Library): Library => ({ pinned: s.pinned, favorites: s.favorites, folders: s.folders, loose: s.loose });

export const useBrowserLibrary = create<BrowserLibraryState>((set, get) => {
  /** Apply a change to the library part and remember it */
  const edit = (change: (lib: Library) => Library) => set((s) => change(libraryOf(s)));
  return {
    ...load(),
    setEngine: (engine) => set({ engine: engineById(engine).id }),
    setWidth: (width) => set({ width: Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(width))) }),
    toggle: (zone, url, title) => edit((l) => toggleSite(l, zone, url, title)),
    save: (zone, url, title) => edit((l) => addSite(l, zone, url, title)),
    remove: (id) => edit((l) => removeSite(l, id)),
    rename: (id, title) => edit((l) => renameSite(l, id, title)),
    move: (id, zone, beforeId) => edit((l) => moveSite(l, id, zone, beforeId)),
    newFolder: (name) => {
      const { library, id } = addFolder(libraryOf(get()), name);
      set(library);
      return id;
    },
    renameFolder: (id, name) => edit((l) => renameFolder(l, id, name)),
    toggleFolder: (id) => edit((l) => toggleFolder(l, id)),
    removeFolder: (id) => edit((l) => removeFolder(l, id)),
    moveFolder: (id, beforeId) => edit((l) => moveFolder(l, id, beforeId)),
  };
});

useBrowserLibrary.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...libraryOf(s), width: s.width, engine: s.engine }));
  } catch {
    /* private window or full storage: the bar still works for this session */
  }
});
