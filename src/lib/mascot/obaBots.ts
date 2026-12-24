import { getExample, STATES, stateDefinition, validateAvatar, type AvatarDefinition, type AvatarMood, type AvatarState, type AvatarStateDefinition } from "open-bot-avatar";
import { galleryColors, galleryDefinitions } from "./obaGallery.ts";
import { extraColors, extraEyeLook, objectDefinitions, type EyeLook } from "./obaExtra.ts";
import type { MascotState } from "./characters.ts";
import type { BotMaterial } from "./materials.ts";
import { check, toDefinition, type CustomBot } from "./obaCustom.ts";
import { useCustomBotsStore } from "../../store/useCustomBotsStore.ts";
import { GODOT_ID, isGodotAlias } from "./godot.ts";
import { CURRENCY_IDS } from "./obaGroups.ts";

/**
 * Open Bot Avatar catalog and state mapping.
 * Every avatar in Maquina runs on `open-bot-avatar`: one silhouette SVG path in a 0..100 box plus eye coordinates,
 * rendered with implied 3D volume, gaze, blinking, moods and states.
 */

export type { AvatarDefinition as ObaDefinition, AvatarMood as ObaAvatarMood, AvatarState as ObaAvatarState };

/** Resolved Open Bot Avatar presentation for a mascot state. */
export interface ObaPresentation {
  state: AvatarState;
  mood: AvatarMood;
}

/** Where a bot comes from: the open-bot-avatar library, or the ones made for Maquina */
export type ObaGroup = "library" | "objects";

export interface ObaBot {
  id: string;
  group: ObaGroup;
  /** Spanish name for the picker */
  name: string;
  def: AvatarDefinition;
  /** the gallery's own colour for it */
  color: string;
  /** its own eye colour and size, when it has them */
  eyeLook?: EyeLook;
}

export const OBA_DEFAULT_EYES = "#151515";
export const DEFAULT_OBA_ID = "controller";

/** Spanish names; ids the library does not know about show their own name */
const NAME_ES: Record<string, string> = {
  controller: "Control",
  barbell: "Pesa",
  mug: "Taza",
  lightbulb: "Bombilla",
  chat: "Chat",
  sprout: "Brote",
  "watering-can": "Regadera",
  book: "Libro",
  brain: "Cerebro",
  bull: "Toro",
  bunny: "Conejo",
  camera: "Cámara",
  cat: "Gato",
  cloud: "Nube",
  ghost: "Fantasma",
  magnifier: "Lupa",
  "paint-brush": "Pincel",
  palette: "Paleta",
  rocket: "Cohete",
  shield: "Escudo",
  star: "Estrella",
  "witch-hat": "Sombrero",
  donut: "Dona",
  mushroom: "Hongo",
  duck: "Patito",
  cactus: "Cactus",
  icecream: "Helado",
  cupcake: "Cupcake",
  saturn: "Saturno",
  sun: "Sol",
  pumpkin: "Calabaza",
  heart: "Corazón",
  bubble: "Tiburón",
  crown: "Corona",
  knight: "Caballo de ajedrez",
  boat: "Barco",
  drum: "Tambor",
  "printer-3d": "Impresora 3D",
  phantom: "Phantom",
  "hard-hat": "Casco blanco",
  "cone": "Cono",
  "tv": "Tele",
  "cart": "Carrito",
  "wrench": "Llave",
  "drill": "Taladro",
  "house": "Casa",
  "dollar": "Dólar",
};

const BUILT_IN = ["controller", "barbell", "mug", "lightbulb", "chat", "sprout", "watering-can"];

/** A bot's own eyes: the table in obaExtra, and white for every currency (keeping any size the table gives it) */
const eyeLookOf = (id: string): EyeLook | undefined => (CURRENCY_IDS.has(id) ? { ...extraEyeLook[id], color: "#ffffff" } : extraEyeLook[id]);

function load(raw: unknown[], colors: Record<string, string>, group: ObaGroup): ObaBot[] {
  const bots: ObaBot[] = [];
  for (const item of raw) {
    if (!item) continue;
    // anything that does not pass the package's own validation is left out instead of breaking the picker
    const checked = validateAvatar(item);
    if (!checked.ok) continue;
    const def = checked.value;
    bots.push({ id: def.id, group, name: NAME_ES[def.id] ?? def.name, def, color: colors[def.id] ?? "#ff6a1a", ...(eyeLookOf(def.id) ? { eyeLook: eyeLookOf(def.id) } : {}) });
  }
  return bots;
}

// Keep related characters together in every picker; unlisted future additions follow alphabetically.
const CATALOG_ORDER = [
  "cat", "bunny", "bull", "duck", "bubble", "clawd", "deepseek", "minimax", "mistral", "pi-coding-agent", "godot", "ghost",
  "sprout", "watering-can", "cactus", "mushroom", "cloud", "sun", "star", "saturn", "rocket", "ovni",
  "manzana", "platano", "tbone", "pumpkin", "donut", "icecream", "cupcake", "mug",
  "controller", "chess-king", "chess-queen", "chess-rook", "chess-bishop", "knight", "chess-pawn",
  "bitcoin", "phantom", "lingote-oro", "dollar", "euro", "yen", "pound", "won", "rupee", "ruble", "lira", "hryvnia", "shekel", "dong", "peso", "naira", "baht", "colon", "guarani", "cedi",
  "barbell", "pi", "book", "brain", "chat", "heart", "crown", "shield", "witch-hat",
  "camera", "lightbulb", "magnifier", "paint-brush", "palette", "cursor-flecha", "printer-3d", "tv",
  "hard-hat", "cone", "wrench", "drill", "cart", "house", "boat", "drum",
];
const catalogRank = new Map(CATALOG_ORDER.map((id, index) => [id, index]));

export const OBA_BOTS: ObaBot[] = [
  ...load([...BUILT_IN.map((id) => getExample(id)), ...galleryDefinitions], galleryColors, "library"),
  ...load(objectDefinitions, extraColors, "objects"),
].sort((a, b) => (catalogRank.get(a.id) ?? CATALOG_ORDER.length) - (catalogRank.get(b.id) ?? CATALOG_ORDER.length) || a.name.localeCompare(b.name, "es"));

export const obaGroup = (group: ObaGroup): ObaBot[] => OBA_BOTS.filter((b) => b.group === group);

/** The bots you made, as drawable bots; one object per saved bot, so a bot that did not change keeps the same definition */
const made = new WeakMap<CustomBot, ObaBot | null>();
export function customObaBot(c: CustomBot): ObaBot | null {
  if (!made.has(c)) {
    const r = check(toDefinition(c));
    made.set(c, r.ok ? { id: c.id, group: "library", name: c.name, def: r.def, color: c.color } : null);
  }
  return made.get(c) ?? null;
}

/** Everything you can pick: the library's bots, then yours */
export const allObaBots = (customs: CustomBot[] = useCustomBotsStore.getState().bots): ObaBot[] => [...OBA_BOTS, ...customs.map(customObaBot).filter((b): b is ObaBot => b !== null)];

export const getObaBot = (id: string): ObaBot | undefined =>
  OBA_BOTS.find((b) => b.id === id) ??
  allObaBots().find((b) => b.id === id) ??
  // a look saved while Godot was a bot of yours still finds it
  (isGodotAlias(id) ? OBA_BOTS.find((b) => b.id === GODOT_ID) : undefined);

/** Default avatar source when none is stored or an obsolete one is migrated away */
export function defaultObaSource(): { kind: "oba"; id: string; color: string; eyeColor: string; material?: BotMaterial } {
  const bot = getObaBot(DEFAULT_OBA_ID) ?? OBA_BOTS[0];
  return { kind: "oba", id: bot.id, color: bot.color, eyeColor: bot.eyeLook?.color ?? OBA_DEFAULT_EYES };
}

/** The states a bot is shown in, in picker order: not the engine's "thinking" dots or "blocked" «!» (see engineState) */
export const OBA_STATES: readonly AvatarState[] = STATES.filter((s) => s !== "thinking" && s !== "blocked");

const DONE = stateDefinition("done");
const ENGINE_WORKING = stateDefinition("working");

/**
 * «Trabajando» (the user's choice): the engine's own celebration (the cage of three ribbons flying round, the hop,
 * the rest between celebrations), with the body facing forward while the ribbons go round it: the celebration's
 * turn of the body is taken out and it keeps the yaw of its calm rest. A bot that is already working when it
 * appears starts with the ribbons out.
 */
export const WORKING_STATE: AvatarStateDefinition = {
  id: "maquina-working",
  startAge: 0,
  pose: (ctx) => ({ ...DONE.pose(ctx), yaw: ctx.rest(1.25).yaw }),
};

/**
 * «Listo» (the user's choice): the engine's original working animation, unchanged (the quick bob, eyes darting over
 * the work, now and then a turn with a band of ribbons sweeping round), with the happy eyes of a bot that is done.
 */
export const DONE_STATE: AvatarStateDefinition = {
  id: "maquina-done",
  pose: ENGINE_WORKING.pose,
};

/**
 * The engine state a bot is drawn in. The user does not want the thinking dots or the blocked «!»: a thinking bot
 * shows the working animation and a blocked one rests; «Trabajando» is WORKING_STATE and «Listo» DONE_STATE.
 */
export function engineState(state: AvatarState): AvatarState | AvatarStateDefinition {
  if (state === "done") return DONE_STATE;
  if (state === "working" || state === "thinking") return WORKING_STATE;
  if (state === "blocked") return "idle";
  return state;
}

export const OBA_STATE_LABEL: Record<AvatarState, string> = {
  idle: "En reposo",
  thinking: "Pensando",
  working: "Trabajando",
  waiting: "Esperando",
  blocked: "Bloqueado",
  done: "Listo",
};

/** What the Director or a team bot does -> native Open Bot Avatar state & mood */
export const OBA_STATE_MAP: Record<MascotState, ObaPresentation> = {
  idle: { state: "idle", mood: "neutral" },
  // the engine has no sleep: its waiting slits are the closest drowsy face
  sleeping: { state: "waiting", mood: "neutral" },
  waking: { state: "idle", mood: "happy" },
  thinking: { state: "thinking", mood: "neutral" },
  working: { state: "working", mood: "neutral" },
  searching: { state: "thinking", mood: "neutral" },
  asking: { state: "waiting", mood: "neutral" },
  listening: { state: "waiting", mood: "neutral" },
  done: { state: "done", mood: "happy" },
  celebrate: { state: "done", mood: "happy" },
  failed: { state: "blocked", mood: "neutral" },
  poked: { state: "idle", mood: "happy" },
  giggle: { state: "idle", mood: "happy" },
  carried: { state: "idle", mood: "neutral" },
  hello: { state: "idle", mood: "happy" },
};

/** The Open Bot Avatar state and mood that show a mascot state */
export const obaStateFor = (state: MascotState): ObaPresentation => OBA_STATE_MAP[state];
