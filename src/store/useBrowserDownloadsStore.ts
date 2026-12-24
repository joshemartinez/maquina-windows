import { create } from "zustand";
import { browserDownloadAction, onBrowserDownload, revealBrowserDownload, type BrowserDownloadUpdate } from "../lib/tauriBridge";
import { pushAppToast } from "../lib/toast";

/** What the downloads tray of the browsers' side bar shows. Shared by every browser, like in any browser. */

const KEY = "maquina.browser.downloads.v1";
const KEEP = 40;

export type DownloadState = BrowserDownloadUpdate["state"];

export interface BrowserDownload {
  /** Unique across runs of the app (the engine numbers them again on each run) */
  key: string;
  /** The engine's number for this run, to pause, resume or cancel it */
  id: number;
  label: string;
  url: string;
  path: string;
  fileName: string;
  received: number;
  total: number;
  state: DownloadState;
  canResume: boolean;
  /** bytes per second, smoothed */
  speed: number;
  startedAt: number;
  updatedAt: number;
  /** the file is no longer where it was saved */
  missing?: boolean;
}

interface DownloadsState {
  items: BrowserDownload[];
  /** whether the tray is unfolded */
  open: boolean;
  setOpen: (open: boolean) => void;
  apply: (u: BrowserDownloadUpdate) => void;
  remove: (key: string) => void;
  markMissing: (key: string) => void;
  /** forgets everything that is not running any more */
  clearFinished: () => void;
}

const RUN = Date.now().toString(36);
export const isActive = (d: BrowserDownload) => d.state === "progress" || d.state === "paused" || d.state === "confirm";

function load(): { items: BrowserDownload[]; open: boolean } {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "null") as { items?: BrowserDownload[]; open?: boolean } | null;
    const items = Array.isArray(raw?.items) ? raw!.items.filter((d) => d && typeof d.key === "string" && typeof d.fileName === "string") : [];
    // a download that was running when the app closed cannot be picked up again
    return {
      items: items.map((d) => (isActive(d) ? { ...d, state: "failed" as const, canResume: false, speed: 0 } : { ...d, speed: 0 })).slice(0, KEEP),
      open: raw?.open !== false,
    };
  } catch {
    return { items: [], open: true };
  }
}

export const useBrowserDownloads = create<DownloadsState>((set) => ({
  ...load(),
  setOpen: (open) => set({ open }),
  apply: (u) =>
    set((s) => {
      const key = `${RUN}-${u.id}`;
      const now = Date.now();
      const prev = s.items.find((d) => d.key === key);
      if (!prev) {
        const item: BrowserDownload = { key, id: u.id, label: u.label, url: u.url, path: u.path, fileName: u.fileName, received: u.received, total: u.total, state: u.state, canResume: u.canResume, speed: 0, startedAt: now, updatedAt: now };
        return { items: [item, ...s.items].slice(0, KEEP), open: true };
      }
      const dt = (now - prev.updatedAt) / 1000;
      const instant = dt > 0 && u.received >= prev.received ? (u.received - prev.received) / dt : prev.speed;
      const speed = u.state === "progress" && u.received < u.total ? (prev.speed ? prev.speed * 0.6 + instant * 0.4 : instant) : 0;
      const next: BrowserDownload = {
        ...prev,
        path: u.path || prev.path,
        fileName: u.fileName || prev.fileName,
        received: u.received,
        total: u.total > 0 ? u.total : prev.total,
        state: u.state,
        canResume: u.canResume,
        speed,
        updatedAt: now,
      };
      return { items: s.items.map((d) => (d.key === key ? next : d)) };
    }),
  remove: (key) => set((s) => ({ items: s.items.filter((d) => d.key !== key) })),
  markMissing: (key) => set((s) => ({ items: s.items.map((d) => (d.key === key ? { ...d, missing: true } : d)) })),
  clearFinished: () => set((s) => ({ items: s.items.filter(isActive) })),
}));

let saveTimer = 0;
useBrowserDownloads.subscribe((s) => {
  // progress arrives several times a second: write at most once a second
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ items: s.items, open: s.open }));
    } catch {
      /* full storage: the tray still works for this session */
    }
  }, 1000);
});

/** A notice when a download ends or needs the user, like any browser */
function announce(before: DownloadState | undefined, d: BrowserDownload) {
  if (before === d.state) return;
  const dedupeKey = `download:${d.key}`;
  if (d.state === "done") {
    pushAppToast({ title: "Descarga completada", body: d.fileName, tone: "done", dedupeKey, onClick: () => void revealBrowserDownload(d.path).catch(() => {}) });
  } else if (d.state === "confirm") {
    pushAppToast({
      title: "Confirma la descarga",
      body: `${d.fileName}: elige «Conservar» en el aviso del navegador para guardarla.`,
      tone: "blocked",
      dedupeKey,
      onClick: () => void browserDownloadAction(d.id, "review").catch(() => {}),
    });
  } else if (d.state === "failed" && before !== "paused") {
    pushAppToast({ title: "La descarga falló", body: d.fileName, tone: "error", dedupeKey });
  }
}

/** One report from the engine: into the tray, and a notice when it ends or needs the user */
export function receiveDownloadUpdate(u: BrowserDownloadUpdate) {
  const key = `${RUN}-${u.id}`;
  const before = useBrowserDownloads.getState().items.find((d) => d.key === key)?.state;
  useBrowserDownloads.getState().apply(u);
  const after = useBrowserDownloads.getState().items.find((d) => d.key === key);
  if (after) announce(before, after);
}

// one listener for the whole app, whichever browser is showing
void onBrowserDownload(receiveDownloadUpdate);

const UNITS = ["B", "KB", "MB", "GB", "TB"];
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  let i = 0;
  while (n >= 1024 && i < UNITS.length - 1) {
    n /= 1024;
    i++;
  }
  const digits = i === 0 || n >= 100 ? 0 : 1;
  return `${n.toLocaleString("es-ES", { maximumFractionDigits: digits, minimumFractionDigits: digits })} ${UNITS[i]}`;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.ceil(seconds)} s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
  const h = Math.floor(seconds / 3600);
  return `${h} h ${Math.ceil((seconds - h * 3600) / 60)} min`;
}
