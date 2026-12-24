import { create } from "zustand";
import { readTextFile } from "../lib/tauriBridge";
import { mediaKindOf } from "../components/workbench/format";

/** The project panel of each terminal tab: open files (with their unsaved text), the active one and the panel's tab. */

export type WorkbenchTab = "files" | "search" | "changes" | "git" | "vault";

export interface OpenDoc {
  /** absolute path */
  path: string;
  kind: "text" | "media" | "error";
  /** the text as it is on disk */
  loaded: string;
  /** the text in the editor */
  content: string;
  /** bumps when `loaded` must replace the editor's text (a reload) */
  version: number;
  dirty: boolean;
  loading: boolean;
  /** a preview tab (opened with one click) is replaced by the next preview */
  preview: boolean;
  error?: string;
  /** the file changed on disk while it had unsaved changes here */
  diskChanged?: boolean;
  reveal?: { line: number; column?: number; nonce: number };
}

export interface Bench {
  /** Folder selected in the explorer; defaults to the workspace's project folder. */
  explorerRoot?: string;
  docs: OpenDoc[];
  active: string | null;
  tab: WorkbenchTab;
  maximized: boolean;
  follow: boolean;
  quickOpen: boolean;
  /** a request to search for something (from the tree's "search in folder", a selection…) */
  searchRequest?: { query: string; include: string; nonce: number };
  /** file history shown for this path */
  timeline: string | null;
}

const EMPTY: Bench = { docs: [], active: null, tab: "files", maximized: false, follow: false, quickOpen: false, timeline: null };
const STORAGE = "maquina_workbench_v1";
const samePath = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();

interface Store {
  benches: Record<string, Bench>;
  bench: (id: string) => Bench;
  open: (id: string, path: string, opts?: { line?: number; column?: number; preview?: boolean }) => Promise<void>;
  close: (id: string, path: string) => void;
  closeOthers: (id: string, path: string) => void;
  closeSaved: (id: string) => void;
  setActive: (id: string, path: string) => void;
  pin: (id: string, path: string) => void;
  edit: (id: string, path: string, content: string) => void;
  saved: (id: string, path: string, content: string) => void;
  /** a file changed on disk: reload it when it has no unsaved changes, flag it otherwise */
  diskChanged: (id: string, path: string) => Promise<void>;
  reloadFromDisk: (id: string, path: string) => Promise<void>;
  renamed: (id: string, from: string, to: string) => void;
  removed: (id: string, path: string) => void;
  setTab: (id: string, tab: WorkbenchTab) => void;
  set: (id: string, patch: Partial<Pick<Bench, "maximized" | "follow" | "quickOpen" | "timeline" | "explorerRoot">>) => void;
  searchFor: (id: string, query: string, include?: string) => void;
  restore: (id: string) => void;
}

function persist(benches: Record<string, Bench>) {
  try {
    const out: Record<string, { paths: string[]; active: string | null; tab: WorkbenchTab; explorerRoot?: string }> = {};
    for (const [id, bench] of Object.entries(benches)) {
      const paths = bench.docs.filter((d) => d.kind !== "error").map((d) => d.path).slice(-20);
      if (paths.length || bench.tab !== "files" || bench.explorerRoot) out[id] = { paths, active: bench.active, tab: bench.tab, explorerRoot: bench.explorerRoot };
    }
    localStorage.setItem(STORAGE, JSON.stringify(out));
  } catch { /* storage unavailable */ }
}

let persistTimer: ReturnType<typeof setTimeout> | undefined;

export const useWorkbenchStore = create<Store>((set, get) => {
  const update = (id: string, fn: (bench: Bench) => Bench) => {
    set((state) => ({ benches: { ...state.benches, [id]: fn(state.benches[id] ?? EMPTY) } }));
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => persist(get().benches), 400);
  };
  const updateDoc = (id: string, path: string, fn: (doc: OpenDoc) => OpenDoc) =>
    update(id, (bench) => ({ ...bench, docs: bench.docs.map((d) => samePath(d.path, path) ? fn(d) : d) }));

  const load = async (id: string, path: string, dropOnError = false) => {
    if (mediaKindOf(path)) { updateDoc(id, path, (d) => ({ ...d, kind: "media", loading: false })); return; }
    try {
      const text = await readTextFile(path);
      updateDoc(id, path, (d) => ({ ...d, kind: "text", loaded: text, content: text, version: d.version + 1, loading: false, dirty: false, error: undefined, diskChanged: false }));
    } catch (error) {
      // a file remembered from last time that is gone now just leaves the list
      if (dropOnError) { get().close(id, path); return; }
      updateDoc(id, path, (d) => ({ ...d, kind: "error", loading: false, error: String(error).replace(/^Error:\s*/, "") }));
    }
  };

  return {
    benches: {},
    bench: (id) => get().benches[id] ?? EMPTY,

    open: async (id, path, opts = {}) => {
      const bench = get().bench(id);
      const existing = bench.docs.find((d) => samePath(d.path, path));
      const reveal = opts.line ? { line: opts.line, column: opts.column, nonce: Date.now() + Math.random() } : undefined;
      if (existing) {
        update(id, (b) => ({ ...b, active: existing.path, tab: "files", docs: b.docs.map((d) => d === existing ? { ...d, preview: d.preview && !!opts.preview, reveal: reveal ?? d.reveal } : d) }));
        return;
      }
      const doc: OpenDoc = { path, kind: "text", loaded: "", content: "", version: 0, dirty: false, loading: true, preview: !!opts.preview, reveal };
      update(id, (b) => {
        // a new preview replaces the previous preview tab when that one has no changes
        const docs = opts.preview ? b.docs.filter((d) => !(d.preview && !d.dirty)) : b.docs;
        const at = b.active ? docs.findIndex((d) => samePath(d.path, b.active!)) : -1;
        const next = [...docs];
        next.splice(at >= 0 ? at + 1 : next.length, 0, doc);
        return { ...b, docs: next, active: path, tab: "files" };
      });
      await load(id, path);
    },

    close: (id, path) => update(id, (b) => {
      const index = b.docs.findIndex((d) => samePath(d.path, path));
      if (index < 0) return b;
      const docs = b.docs.filter((_, i) => i !== index);
      const active = b.active && samePath(b.active, path) ? (docs[index] ?? docs[index - 1])?.path ?? null : b.active;
      return { ...b, docs, active };
    }),
    closeOthers: (id, path) => update(id, (b) => ({ ...b, docs: b.docs.filter((d) => samePath(d.path, path) || d.dirty), active: path })),
    closeSaved: (id) => update(id, (b) => {
      const docs = b.docs.filter((d) => d.dirty);
      return { ...b, docs, active: docs.some((d) => d.path === b.active) ? b.active : docs[0]?.path ?? null };
    }),
    setActive: (id, path) => update(id, (b) => ({ ...b, active: path })),
    pin: (id, path) => updateDoc(id, path, (d) => ({ ...d, preview: false })),
    edit: (id, path, content) => updateDoc(id, path, (d) => ({ ...d, content, dirty: content !== d.loaded, preview: false })),
    saved: (id, path, content) => updateDoc(id, path, (d) => ({ ...d, loaded: content, dirty: d.content !== content, diskChanged: false })),

    diskChanged: async (id, path) => {
      const doc = get().bench(id).docs.find((d) => samePath(d.path, path));
      if (!doc || doc.kind === "media" || doc.loading) return;
      if (doc.dirty) {
        try {
          const text = await readTextFile(path);
          if (text !== doc.loaded) updateDoc(id, path, (d) => ({ ...d, diskChanged: true }));
        } catch { updateDoc(id, path, (d) => ({ ...d, diskChanged: true })); }
        return;
      }
      try {
        const text = await readTextFile(path);
        if (text !== doc.loaded) updateDoc(id, path, (d) => d.dirty ? { ...d, diskChanged: true } : ({ ...d, loaded: text, content: text, version: d.version + 1 }));
      } catch (error) {
        updateDoc(id, path, (d) => ({ ...d, kind: "error", error: String(error).replace(/^Error:\s*/, "") }));
      }
    },
    reloadFromDisk: (id, path) => load(id, path),

    renamed: (id, from, to) => update(id, (b) => {
      const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
      const move = (p: string) => norm(p) === norm(from) || norm(p).startsWith(`${norm(from)}/`) ? to + p.slice(from.length) : p;
      return { ...b, active: b.active ? move(b.active) : null, docs: b.docs.map((d) => ({ ...d, path: move(d.path) })) };
    }),
    removed: (id, path) => update(id, (b) => {
      const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
      const gone = (p: string) => norm(p) === norm(path) || norm(p).startsWith(`${norm(path)}/`);
      const docs = b.docs.filter((d) => !gone(d.path) || d.dirty);
      return { ...b, docs, active: b.active && docs.some((d) => d.path === b.active) ? b.active : docs[0]?.path ?? null };
    }),

    setTab: (id, tab) => update(id, (b) => ({ ...b, tab })),
    set: (id, patch) => update(id, (b) => ({ ...b, ...patch })),
    searchFor: (id, query, include = "") => update(id, (b) => ({ ...b, tab: "search", searchRequest: { query, include, nonce: Date.now() } })),

    restore: (id) => {
      if (get().benches[id]) return;
      let saved: { paths: string[]; active: string | null; tab: WorkbenchTab; explorerRoot?: string } | undefined;
      try { saved = JSON.parse(localStorage.getItem(STORAGE) || "{}")[id]; } catch { saved = undefined; }
      update(id, (b) => ({ ...b, tab: saved?.tab ?? "files", explorerRoot: typeof saved?.explorerRoot === "string" ? saved.explorerRoot : undefined }));
      if (!saved?.paths.length) return;
      update(id, (b) => ({
        ...b,
        active: saved!.active,
        docs: saved!.paths.map((path) => ({ path, kind: "text", loaded: "", content: "", version: 0, dirty: false, loading: true, preview: false })),
      }));
      for (const path of saved.paths) void load(id, path, true);
    },
  };
});
