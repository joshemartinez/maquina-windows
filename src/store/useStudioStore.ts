import { create } from "zustand";
import { emit, listen } from "@tauri-apps/api/event";
import { minimizeAppWindow, restoreAppWindow } from "../lib/tauriBridge";
import { studio, type CaptureSource, type LibraryEntry } from "../lib/studio/bridge";
import { createProject, loadProject, type OpenProject } from "../lib/studio/projectIo";
import { WebcamRecorder } from "../lib/studio/webcam";
import { joinPath } from "../lib/studio/bridge";
import { toast } from "../lib/toast";
import { useSettingsStore } from "./useSettingsStore";

/** The whole screen, or only the widgets that were picked */
export type SourceMode = "monitor" | "widgets";
export type Quality = "standard" | "high" | "ultra";

export interface RecSetup {
  source: SourceMode;
  monitorId: string | null;
  /** Widgets to record when `source` is "widgets" */
  widgetIds: string[];
  quality: Quality;
  /** Longest side of the video, 0 keeps the size of the source */
  maxSide: 0 | 2560 | 1920;
  mic: boolean;
  micDevice: string | null;
  system: boolean;
  webcam: boolean;
  webcamDevice: string | null;
  countdown: boolean;
  /** Minimise Maquina while recording the screen */
  hideApp: boolean;
}

const DEFAULT_SETUP: RecSetup = { source: "widgets", monitorId: null, widgetIds: [], quality: "ultra", maxSide: 0, mic: false, micDevice: null, system: false, webcam: false, webcamDevice: null, countdown: true, hideApp: true };
// v2: the first version defaulted to a low bitrate, so old saved choices are not carried over
const SETUP_KEY = "maquina.studio.setup.v2";

function loadSetup(): RecSetup {
  try {
    const raw = localStorage.getItem(SETUP_KEY);
    if (raw) {
      const saved = { ...DEFAULT_SETUP, ...JSON.parse(raw) } as RecSetup;
      // older versions also offered "this app" and "a window": those are gone
      if (saved.source !== "monitor" && saved.source !== "widgets") saved.source = "widgets";
      if (!Array.isArray(saved.widgetIds)) saved.widgetIds = [];
      return saved;
    }
  } catch {
    // storage blocked: defaults
  }
  return DEFAULT_SETUP;
}

type Phase = "idle" | "countdown" | "recording" | "paused" | "saving";

interface StudioState {
  phase: Phase;
  count: number;
  elapsedMs: number;
  popoverOpen: boolean;
  setup: RecSetup;
  library: LibraryEntry[];
  editing: OpenProject | null;
  setPopover: (open: boolean) => void;
  setSetup: (patch: Partial<RecSetup>) => void;
  refreshLibrary: () => Promise<void>;
  /** `override` changes the saved setup for this recording only (the island records the whole screen) */
  start: (sources: CaptureSource[], override?: Partial<RecSetup>) => Promise<void>;
  togglePause: () => Promise<void>;
  stop: () => Promise<void>;
  open: (entry: Pick<LibraryEntry, "dir">) => Promise<void>;
  closeEditor: () => void;
  remove: (id: string) => Promise<void>;
}

// bits per pixel per frame: generous on purpose, text and thin lines are what a screen recording gets judged on
const BITS_PER_PIXEL: Record<Quality, number> = { standard: 0.22, high: 0.16, ultra: 0.26 };

let ticker: ReturnType<typeof setInterval> | null = null;
let camera: WebcamRecorder | null = null;
/** Picked widgets and the area they covered while recording (they can be moved or the canvas panned meanwhile) */
let picked: string[] = [];
let covered: Box | null = null;
let watcher: ReturnType<typeof setInterval> | null = null;
let wired = false;

function fit(w: number, h: number, maxSide: number): { w: number; h: number } {
  const longest = Math.max(w, h);
  if (!maxSide || longest <= maxSide) return { w, h };
  const k = maxSide / longest;
  return { w: w * k, h: h * k };
}

interface Box {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** Where the picked widgets are on screen right now (CSS px, inside the window), or null if none is visible */
export function measureWidgets(ids: string[]): Box | null {
  let box: Box | null = null;
  for (const id of ids) {
    const el = document.querySelector<HTMLElement>(`[data-tiling-node-id="${CSS.escape(id)}"]`);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    const l = Math.max(0, r.left);
    const t = Math.max(0, r.top);
    const rr = Math.min(window.innerWidth, r.right);
    const bb = Math.min(window.innerHeight, r.bottom);
    if (rr - l < 8 || bb - t < 8) continue;
    box = box ? { l: Math.min(box.l, l), t: Math.min(box.t, t), r: Math.max(box.r, rr), b: Math.max(box.b, bb) } : { l, t, r: rr, b: bb };
  }
  return box;
}

/** The same box as a fraction of the recorded picture (the recording is the whole window, a pixel or two of frame included) */
function cropOf(box: Box, w: number, h: number): { x: number; y: number; w: number; h: number } {
  const dpr = window.devicePixelRatio || 1;
  const offX = (w - window.innerWidth * dpr) / 2;
  const offY = (h - window.innerHeight * dpr) / 2;
  const x0 = Math.max(0, (offX + box.l * dpr - 2) / w);
  const y0 = Math.max(0, (offY + box.t * dpr - 2) / h);
  const x1 = Math.min(1, (offX + box.r * dpr + 2) / w);
  const y1 = Math.min(1, (offY + box.b * dpr + 2) / h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export const useStudioStore = create<StudioState>((set, get) => {
  const stopTicker = () => {
    if (ticker) clearInterval(ticker);
    ticker = null;
  };
  const startTicker = () => {
    stopTicker();
    ticker = setInterval(async () => {
      try {
        const st = await studio.status();
        if (st) set({ elapsedMs: st.elapsedMs, phase: st.paused ? "paused" : "recording" });
      } catch {
        // the native side is busy for a moment
      }
    }, 250);
  };

  // The small recording bar is another window: it asks the main one to pause or stop through events
  const wire = () => {
    if (wired) return;
    wired = true;
    void listen<string>("studio-hud-action", (e) => {
      if (e.payload === "stop") void get().stop();
      else if (e.payload === "pause" || e.payload === "resume") void get().togglePause();
    });
  };
  wire();

  return {
    phase: "idle",
    count: 0,
    elapsedMs: 0,
    popoverOpen: false,
    setup: loadSetup(),
    library: [],
    editing: null,

    setPopover: (open) => set({ popoverOpen: open }),

    setSetup: (patch) => {
      const setup = { ...get().setup, ...patch };
      set({ setup });
      try {
        localStorage.setItem(SETUP_KEY, JSON.stringify(setup));
      } catch {
        // not remembered, still applied
      }
    },

    refreshLibrary: async () => {
      try {
        set({ library: await studio.list() });
      } catch {
        set({ library: [] });
      }
    },

    start: async (sources, override) => {
      const { phase } = get();
      const setup = { ...get().setup, ...override };
      if (phase !== "idle") return;
      const own = sources.find((s) => s.own);
      const primary = sources.find((s) => s.kind === "monitor" && s.primary) ?? sources.find((s) => s.kind === "monitor");
      let source: CaptureSource | undefined;
      picked = [];
      covered = null;
      if (setup.source === "widgets") {
        // the widgets are inside Maquina's own window: that is recorded and then cut down to what they cover
        source = own;
        picked = setup.widgetIds;
        covered = measureWidgets(picked);
        if (!covered) {
          toast("Elige al menos un widget visible para grabar", "error");
          return;
        }
      } else {
        source = sources.find((s) => s.id === setup.monitorId) ?? primary;
      }
      if (!source) {
        toast("No se encontró lo que quieres grabar", "error");
        return;
      }
      set({ popoverOpen: false });
      camera = null;
      if (setup.webcam) {
        // asked for before the countdown, so the system's permission prompt does not eat into the recording
        try {
          camera = await WebcamRecorder.open(setup.webcamDevice);
        } catch (e) {
          toast(`No se pudo usar la cámara, grabo sin ella: ${e instanceof Error ? e.message : String(e)}`, "error", 6000);
        }
      }
      if (setup.countdown) {
        for (let n = 3; n >= 1; n--) {
          set({ phase: "countdown", count: n });
          await new Promise((r) => setTimeout(r, 1000));
          if (get().phase !== "countdown") {
            camera?.discard(); // cancelled
            camera = null;
            return;
          }
        }
        // count 0 hides the 3-2-1 overlay; capture starts only once a frame without it has been painted,
        // otherwise the first frames of the video showed "1 · La grabación empieza en un momento"
        set({ count: 0 });
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))));
        if (get().phase !== "countdown") {
          camera?.discard();
          camera = null;
          return;
        }
      }
      let started: { dir: string };
      try {
        const fps = setup.quality === "standard" ? 30 : 60;
        const out = fit(source.w, source.h, setup.maxSide);
        const mbps = (out.w * out.h * fps * BITS_PER_PIXEL[setup.quality]) / 1e6;
        started = await studio.start({
          source: source.id,
          fps,
          bitrateMbps: Math.max(10, Math.min(150, mbps)),
          maxSide: setup.maxSide,
          mic: setup.mic,
          micDevice: setup.micDevice,
          micGain: 1,
          systemAudio: setup.system,
          systemGain: 1,
        });
      } catch (e) {
        set({ phase: "idle", count: 0 });
        toast(`No se pudo empezar a grabar: ${String(e)}`, "error", 6000);
        return;
      }
      if (camera) {
        try {
          await camera.start(joinPath(started.dir, "webcam.mp4"), performance.now());
        } catch (e) {
          camera.discard();
          camera = null;
          toast(`La cámara no pudo grabar: ${e instanceof Error ? e.message : String(e)}`, "error", 6000);
        }
      }
      set({ phase: "recording", elapsedMs: 0, count: 0 });
      startTicker();
      if (setup.source === "widgets") {
        watcher = setInterval(() => {
          const now = measureWidgets(picked);
          if (!now) return;
          covered = covered ? { l: Math.min(covered.l, now.l), t: Math.min(covered.t, now.t), r: Math.max(covered.r, now.r), b: Math.max(covered.b, now.b) } : now;
        }, 250);
      }
      try {
        // the dynamic island shows the time, pause and stop while it is on screen: the recording bar would sit on top
        // of it, so it only opens when the island will not be there (off, or only shown with Maquina away and Maquina
        // stays open for this recording)
        const island = useSettingsStore.getState().desktopOverlays;
        const islandShown = island.islandEnabled && (!island.islandOnlyWhenAway || (setup.source === "monitor" && setup.hideApp));
        await studio.hud(true, !islandShown);
      } catch {
        // the bar is a convenience: the REC chip in the top bar does the same
      }
      if (setup.source === "monitor" && setup.hideApp) void minimizeAppWindow();
    },

    togglePause: async () => {
      const { phase } = get();
      if (phase !== "recording" && phase !== "paused") return;
      try {
        await studio.pause(phase === "recording");
        camera?.setPaused(phase === "recording");
        set({ phase: phase === "recording" ? "paused" : "recording" });
      } catch (e) {
        toast(String(e), "error");
      }
    },

    stop: async () => {
      const { phase } = get();
      if (phase === "countdown") {
        camera?.discard();
        camera = null;
        set({ phase: "idle", count: 0 });
        return;
      }
      if (phase !== "recording" && phase !== "paused") return;
      stopTicker();
      if (watcher) clearInterval(watcher);
      watcher = null;
      const last = measureWidgets(picked);
      if (last && covered) covered = { l: Math.min(covered.l, last.l), t: Math.min(covered.t, last.t), r: Math.max(covered.r, last.r), b: Math.max(covered.b, last.b) };
      const area = covered;
      set({ phase: "saving" });
      try {
        await studio.hud(false);
      } catch {
        // nothing to close
      }
      void restoreAppWindow();
      try {
        const info = await studio.stop();
        if (info.warnings.length) toast(info.warnings.join(" · "), "info", 6000);
        const cam = camera ? await camera.stop() : null;
        camera = null;
        const opened = await createProject(info, cam ? joinPath(info.dir, "webcam.mp4") : null, area ? cropOf(area, info.width, info.height) : null);
        set({ phase: "idle", editing: opened });
        void get().refreshLibrary();
      } catch (e) {
        set({ phase: "idle" });
        toast(`No se pudo guardar la grabación: ${String(e)}`, "error", 7000);
      }
    },

    open: async (entry) => {
      const opened = await loadProject(entry);
      if (!opened) {
        toast("No se pudo abrir esa grabación", "error");
        return;
      }
      set({ editing: opened, popoverOpen: false });
    },

    closeEditor: () => {
      set({ editing: null });
      void get().refreshLibrary();
    },

    remove: async (id) => {
      try {
        await studio.remove(id);
      } catch (e) {
        toast(String(e), "error");
      }
      await get().refreshLibrary();
    },
  };
});

// the recording bar listens to the state of the main window too
export function announce(action: "stop" | "pause" | "resume") {
  void emit("studio-hud-action", action);
}
