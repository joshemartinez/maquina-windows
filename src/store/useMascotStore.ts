import { create } from "zustand";
import { DEFAULT_DEPTH } from "open-bot-avatar";
import { toast } from "../lib/toast.ts";
import { CHATTER_KINDS, CHATTER_RATES, type ChatterKind, type ChatterRate } from "../lib/mascot/chatter.ts";
import { defaultObaSource, getObaBot, OBA_DEFAULT_EYES } from "../lib/mascot/obaBots.ts";
import { isMotion, type MascotMotion } from "../lib/mascot/motion.ts";
import { NO_TURN, type Turn } from "../lib/mascot/characters.ts";
import { isBotMaterial, type BotMaterial } from "../lib/mascot/materials.ts";

/** Every avatar in Maquina is rendered by the Open Bot Avatar engine. */
export type MascotSource = {
  kind: "oba";
  id: string;
  color: string;
  eyeColor: string;
  /** the body's finish (Open Bot Avatar material); left out when flat */
  material?: BotMaterial;
};

export interface MascotPrefs {
  enabled: boolean;
  /** 1 = about 150 px wide at 100 % zoom of the board */
  scale: number;
  /** 3D extrusion volume for Open Bot Avatar (0 = flat .. 14 = deep; default 6) */
  depth: number;
  /** show what the Director is doing in a speech bubble */
  bubble: boolean;
  /** step aside while the screen is being recorded, so it does not end up in the video */
  hideWhileRecording: boolean;
  /** seconds without anybody around before it falls asleep (0 = never) */
  sleepAfter: number;
  /** how far it has been turned from the engine's resting view, in degrees (right click and drag on it) */
  turn: Turn;
  /** stays at the same place on the screen, following you around the board, instead of standing on the board */
  followView: boolean;
  /** says things when nobody is talking to it: jokes, curiosities, the project, tips */
  chatter: boolean;
  chatterRate: ChatterRate;
  chatterKinds: Record<ChatterKind, boolean>;
  /** the bot turns and looks toward the cursor */
  followCursor: boolean;
  /** how much it moves: the system's choice, less, or all of it */
  motion: MascotMotion;
}

interface Point {
  x: number;
  y: number;
}

export interface ExtraBot extends Point {
  agentId: string;
}

/** How many extra bots one board can hold */
export const MAX_EXTRAS = 12;

interface MascotState extends MascotPrefs {
  source: MascotSource;
  /** Where it stands on each board, in the board's own coordinates (so it moves with the board when you pan or zoom) */
  places: Record<string, Point>;
  /** Where it stands on screen: in tiling mode (the board does not move) and when it follows you around the board */
  tilingPos: Point | null;
  studioOpen: boolean;
  /** the little dialog beside the bot, to talk to the Director without opening the whole chat */
  quickOpen: boolean;
  /** goes up each time something asks the bot to say something right now */
  speakTick: number;
  /** goes up each time something asks the mascot to come back to where you are looking */
  homeTick: number;
  setSource: (source: MascotSource) => void;
  patchPrefs: (patch: Partial<MascotPrefs>) => void;
  setPlace: (workspaceId: string, p: Point) => void;
  /** More bots of your team standing on each board, besides the Director's one (board coordinates of their feet) */
  extras: Record<string, ExtraBot[]>;
  addExtra: (workspaceId: string, agentId: string, p: Point) => void;
  moveExtra: (workspaceId: string, agentId: string, p: Point) => void;
  removeExtra: (workspaceId: string, agentId: string) => void;
  /** The extra bot `agentId` becomes the Director's one where it stands; the one that was takes its place */
  swapExtra: (workspaceId: string, agentId: string, previousId: string | null) => void;
  setTilingPos: (p: Point | null) => void;
  setStudio: (open: boolean) => void;
  setQuick: (open: boolean) => void;
  callHome: () => void;
  speakNow: () => void;
  /** shows or hides it, and says how to bring it back when it is hidden */
  toggle: () => void;
}

/** Width in px of the bot at scale 1 and 100 % zoom of the board; the minimap draws it at the same size */
export const BOT_BASE_SIZE = 150;

const KEY = "maquina.mascot.v4";
const DEFAULT_PREFS: MascotPrefs = {
  enabled: true,
  scale: 1,
  depth: DEFAULT_DEPTH,
  bubble: true,
  hideWhileRecording: true,
  sleepAfter: 180,
  turn: NO_TURN,
  followCursor: true,
  motion: "system",
  followView: false,
  chatter: true,
  chatterRate: "normal",
  chatterKinds: { joke: true, fact: true, project: true, tip: true, care: true },
};

const hexOr = (v: unknown, fallback: string) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback);

/**
 * Resolves any stored avatar source (including legacy silhouette `spec` entries saved before the unified engine)
 * into a valid Open Bot Avatar source, or null if unknown/removed.
 */
export function resolveObaSource(raw: unknown): MascotSource | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.kind === "oba" && typeof o.id === "string") {
    const bot = getObaBot(o.id === "planet" ? "saturn" : o.id);
    if (!bot) return null;
    return {
      kind: "oba",
      id: bot.id,
      color: hexOr(o.color, bot.color),
      eyeColor: hexOr(o.eyeColor, bot.eyeLook?.color ?? OBA_DEFAULT_EYES),
      ...(isBotMaterial(o.material) && o.material !== "flat" ? { material: o.material } : {}),
    };
  }
  // Legacy silhouette characters saved under the old 3D engine migrate seamlessly to Open Bot Avatar.
  if (o.kind === "spec" && o.spec && typeof o.spec === "object") {
    const spec = o.spec as { body?: { silhouette?: unknown }; colors?: { body?: unknown; eyes?: unknown } };
    const sil = typeof spec.body?.silhouette === "string" ? spec.body.silhouette : null;
    if (!sil) return null;
    const bot = getObaBot(sil === "planet" ? "saturn" : sil);
    if (!bot) return null;
    return {
      kind: "oba",
      id: bot.id,
      color: hexOr(spec.colors?.body, bot.color),
      eyeColor: hexOr(spec.colors?.eyes, bot.eyeLook?.color ?? OBA_DEFAULT_EYES),
    };
  }
  return null;
}

/** Body and eye colours of whatever is drawn (the minimap paints the bot with them) */
export function colorsOf(source: MascotSource | null | undefined): { body: string; eyes: string } {
  const resolved = resolveObaSource(source) ?? defaultObaSource();
  return { body: resolved.color, eyes: resolved.eyeColor };
}

const point = (v: unknown): Point | null => {
  const p = v as Partial<Point> | null;
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: Number(p.x), y: Number(p.y) } : null;
};

function readExtras(raw: unknown): Record<string, ExtraBot[]> {
  const out: Record<string, ExtraBot[]> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [ws, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const bots: ExtraBot[] = [];
    for (const item of list) {
      const p = point(item);
      const id = (item as { agentId?: unknown })?.agentId;
      if (p && typeof id === "string" && id.length <= 128 && !bots.some((b) => b.agentId === id)) bots.push({ agentId: id, ...p });
    }
    if (bots.length) out[ws] = bots.slice(0, MAX_EXTRAS);
  }
  return out;
}

function load(): Pick<MascotState, "source" | "places" | "tilingPos" | "extras"> & { prefs: MascotPrefs } {
  const fallback = { source: defaultObaSource(), places: {}, tilingPos: null, extras: {}, prefs: DEFAULT_PREFS };
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "null");
    if (!raw || typeof raw !== "object") return fallback;
    const source = resolveObaSource(raw.source) ?? defaultObaSource();
    const places: Record<string, Point> = {};
    for (const [id, p] of Object.entries(raw.places ?? {})) {
      const pt = point(p);
      if (pt) places[id] = pt;
    }
    const p = raw.prefs ?? {};
    return {
      source,
      places,
      tilingPos: point(raw.tilingPos),
      extras: readExtras(raw.extras),
      prefs: {
        enabled: typeof p.enabled === "boolean" ? p.enabled : DEFAULT_PREFS.enabled,
        scale: Math.min(2.6, Math.max(0.5, Number(p.scale) || DEFAULT_PREFS.scale)),
        depth: Number.isFinite(p.depth) ? Math.min(14, Math.max(0, Number(p.depth))) : DEFAULT_PREFS.depth,
        bubble: typeof p.bubble === "boolean" ? p.bubble : DEFAULT_PREFS.bubble,
        hideWhileRecording: typeof p.hideWhileRecording === "boolean" ? p.hideWhileRecording : DEFAULT_PREFS.hideWhileRecording,
        sleepAfter: Number.isFinite(p.sleepAfter) ? Math.min(1800, Math.max(0, Number(p.sleepAfter))) : DEFAULT_PREFS.sleepAfter,
        turn: {
          x: Number.isFinite(p.turn?.x) ? Math.min(80, Math.max(-80, Number(p.turn.x))) : 0,
          y: Number.isFinite(p.turn?.y) ? Math.min(180, Math.max(-180, Number(p.turn.y))) : 0,
        },
        followView: typeof p.followView === "boolean" ? p.followView : false,
        followCursor: typeof p.followCursor === "boolean" ? p.followCursor : true,
        motion: isMotion(p.motion) ? p.motion : "system",
        chatter: typeof p.chatter === "boolean" ? p.chatter : true,
        chatterRate: p.chatterRate in CHATTER_RATES ? p.chatterRate : "normal",
        chatterKinds: Object.fromEntries(CHATTER_KINDS.map((k) => [k, typeof p.chatterKinds?.[k] === "boolean" ? p.chatterKinds[k] : true])) as Record<ChatterKind, boolean>,
      },
    };
  } catch {
    return fallback;
  }
}

let timer: ReturnType<typeof setTimeout> | null = null;

export const useMascotStore = create<MascotState>((set, get) => {
  const start = load();
  // a burst of slider changes is written once
  const save = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const { source, places, tilingPos, extras, enabled, scale, depth, bubble, hideWhileRecording, sleepAfter, turn, followCursor, motion, followView, chatter, chatterRate, chatterKinds } = get();
      try {
        localStorage.setItem(KEY, JSON.stringify({ source, places, tilingPos, extras, prefs: { enabled, scale, depth, bubble, hideWhileRecording, sleepAfter, turn, followCursor, motion, followView, chatter, chatterRate, chatterKinds } }));
      } catch {
        // not remembered
      }
    }, 250);
  };
  return {
    ...start.prefs,
    source: start.source,
    places: start.places,
    tilingPos: start.tilingPos,
    extras: start.extras,
    studioOpen: false,
    quickOpen: false,
    homeTick: 0,
    speakTick: 0,
    setSource: (source) => {
      set({ source: resolveObaSource(source) ?? defaultObaSource() });
      save();
    },
    patchPrefs: (patch) => {
      const hiding = patch.enabled === false && get().enabled;
      set(patch);
      save();
      if (hiding) toast("Bot oculto. Para traerlo de vuelta: Ctrl+Shift+M, la paleta de comandos (Ctrl+K) o el botón de la carita junto a «Director» (clic derecho: sus ajustes).", "info", 7000);
    },
    toggle: () => get().patchPrefs({ enabled: !get().enabled }),
    setPlace: (workspaceId, p) => {
      set((s) => ({ places: { ...s.places, [workspaceId]: p } }));
      save();
    },
    addExtra: (workspaceId, agentId, p) => {
      const list = get().extras[workspaceId] ?? [];
      if (list.length >= MAX_EXTRAS || list.some((b) => b.agentId === agentId)) return;
      set((s) => ({ extras: { ...s.extras, [workspaceId]: [...list, { agentId, x: p.x, y: p.y }] } }));
      save();
    },
    moveExtra: (workspaceId, agentId, p) => {
      set((s) => ({ extras: { ...s.extras, [workspaceId]: (s.extras[workspaceId] ?? []).map((b) => (b.agentId === agentId ? { agentId, x: p.x, y: p.y } : b)) } }));
      save();
    },
    removeExtra: (workspaceId, agentId) => {
      set((s) => ({ extras: { ...s.extras, [workspaceId]: (s.extras[workspaceId] ?? []).filter((b) => b.agentId !== agentId) } }));
      save();
    },
    swapExtra: (workspaceId, agentId, previousId) => {
      const s = get();
      const list = s.extras[workspaceId] ?? [];
      const slot = list.find((b) => b.agentId === agentId);
      if (!slot) return;
      const main = s.places[workspaceId];
      const rest = list.filter((b) => b.agentId !== agentId);
      // the bot that was the Director's stays on the board, where the chosen one stood
      const next = previousId && main && !rest.some((b) => b.agentId === previousId) ? [...rest, { agentId: previousId, x: main.x, y: main.y }] : rest;
      set({ extras: { ...s.extras, [workspaceId]: next }, places: { ...s.places, [workspaceId]: { x: slot.x, y: slot.y } } });
      save();
    },
    setTilingPos: (tilingPos) => {
      set({ tilingPos });
      save();
    },
    setStudio: (studioOpen) => set({ studioOpen }),
    setQuick: (quickOpen) => set({ quickOpen }),
    callHome: () => set((s) => ({ homeTick: s.homeTick + 1 })),
    speakNow: () => set((s) => ({ speakTick: s.speakTick + 1 })),
  };
});
