import { validateAvatar, type AvatarDefinition } from "open-bot-avatar";

/**
 * Shaking a bot makes it dizzy. Dragging it back and forth fast fills a level from 0 to 1 that drains on its own in
 * about three seconds. The look comes entirely from Open Bot Avatar: big eyes (the definition's own eye scale) that roll
 * round (`lookAt`) while the body sways (`view`).
 */

/** Speed in px/s a change of direction needs to count as a shake */
const SHAKE_SPEED = 450;
/** How much one hard change of direction adds */
const PER_SHAKE = 0.2;
/** How much drains per second */
const DRAIN = 0.35;
/** Above this it says so when you let go of it */
export const VERY_DIZZY = 0.55;

export interface DizzyMeter {
  /** 0 calm .. 1 very dizzy */
  level: number;
  /** called when it goes from calm to dizzy, so a renderer can start its loop */
  onWake: (() => void) | null;
  last: { x: number; y: number; t: number } | null;
  dirX: number;
  dirY: number;
}

export const createDizzyMeter = (): DizzyMeter => ({ level: 0, onWake: null, last: null, dirX: 0, dirY: 0 });

/** Feed one pointer position while the bot is being dragged; `t` in ms */
export function feedShake(m: DizzyMeter, x: number, y: number, t: number): void {
  const prev = m.last;
  m.last = { x, y, t };
  if (!prev) return;
  const dt = Math.max(8, t - prev.t) / 1000;
  const vx = (x - prev.x) / dt;
  const vy = (y - prev.y) / dt;
  let added = 0;
  if (Math.abs(vx) > SHAKE_SPEED) {
    const dir = Math.sign(vx);
    if (m.dirX && dir !== m.dirX) added += PER_SHAKE;
    m.dirX = dir;
  }
  if (Math.abs(vy) > SHAKE_SPEED) {
    const dir = Math.sign(vy);
    if (m.dirY && dir !== m.dirY) added += PER_SHAKE * 0.8;
    m.dirY = dir;
  }
  if (!added) return;
  const wasCalm = m.level <= 0;
  m.level = Math.min(1, m.level + added);
  if (wasCalm) m.onWake?.();
}

/** The drag ended: the next drag starts counting directions afresh */
export function endShake(m: DizzyMeter): void {
  m.last = null;
  m.dirX = 0;
  m.dirY = 0;
}

/** Lets the level drain by `dt` seconds; returns the new level */
export function drainDizzy(m: DizzyMeter, dt: number): number {
  m.level = Math.max(0, m.level - dt * DRAIN);
  return m.level;
}

/**
 * How a bot at this dizziness looks at `time` seconds: where its eyes look (each axis -1..1) and how far its body
 * sways, in degrees, on top of its own turn.
 */
export function dizzyPose(level: number, time: number): { lookAt: { x: number; y: number }; yaw: number; pitch: number } {
  const k = Math.min(1, level * 1.4);
  const spin = time * 9;
  return {
    lookAt: { x: Math.cos(spin) * k, y: Math.sin(spin) * k * 0.8 },
    yaw: Math.sin(time * 4.2) * 14 * k,
    pitch: Math.cos(time * 3.1) * 7 * k,
  };
}

/* ---------- surprised: big eyes while it is carried ---------- */

/** How much bigger the eyes try to grow, biggest first; the first one the engine accepts is used */
const SURPRISE_STEPS = [1.6, 1.5, 1.4, 1.3, 1.2];
/** The engine's eye width in viewBox units at scale 1, and how far apart it wants two eyes (spacing ≥ width × 1.75) */
const EYE_W = 4;
const MIN_GAP = 1.75;

/**
 * How many sizes the eyes pass through between their own and the big ones, so they grow and shrink smoothly. Each
 * size is its own engine geometry: ~15 ms to prepare once, then free for a flat bot. A fur or glass bot rebuilds its
 * material's mesh for every new size (~100 ms, and fur keeps only 8), so it passes through fewer.
 */
export const SURPRISE_STEP_COUNT = 24;
export const MATERIAL_SURPRISE_STEP_COUNT = 6;

const steps = new WeakMap<AvatarDefinition, Map<number, AvatarDefinition[]>>();

/** The bot with its eyes `scale` big, or null when the engine does not accept it */
function withEyes(def: AvatarDefinition, scale: number): AvatarDefinition | null {
  const spacing = Math.min(40, Math.max(def.eyes.spacing, EYE_W * scale * MIN_GAP + 0.01));
  const checked = validateAvatar({ ...def, eyes: { ...def.eyes, scale, spacing } });
  return checked.ok ? checked.value : null;
}

/**
 * The same bot from its own eyes (first) to much bigger ones (last), for while it is carried or dizzy: only the
 * definition's own `eyes.scale` (and the spacing the engine needs for it) changes, and every size must pass the
 * engine's validation, so it stays an Open Bot Avatar face. Just `[def]` when no bigger eyes fit it.
 */
export function surpriseSteps(def: AvatarDefinition, count = SURPRISE_STEP_COUNT): AvatarDefinition[] {
  let byCount = steps.get(def);
  if (!byCount) steps.set(def, (byCount = new Map()));
  const known = byCount.get(count);
  if (known) return known;
  let top = 1;
  for (const k of SURPRISE_STEPS) {
    const scale = Math.min(1.8, def.eyes.scale * k);
    if (scale <= def.eyes.scale * 1.05) break;
    if (withEyes(def, scale)) {
      top = scale / def.eyes.scale;
      break;
    }
  }
  const out: AvatarDefinition[] = [def];
  if (top > 1) {
    for (let i = 1; i <= count; i++) {
      // a size the engine refuses keeps the one before it
      out.push(withEyes(def, def.eyes.scale * (1 + ((top - 1) * i) / count)) ?? out[out.length - 1]);
    }
  }
  byCount.set(count, out);
  return out;
}

/** The bot with its biggest eyes (itself when none fit) */
export const surprisedDefinition = (def: AvatarDefinition): AvatarDefinition => {
  const all = surpriseSteps(def);
  return all[all.length - 1];
};

/**
 * The definition for `boost` 0 (its own eyes) .. 1 (the biggest). The size eases in and out of each end
 * (smoothstep), so the eyes set off and settle gently instead of changing size at a steady rate.
 */
export function surpriseAt(def: AvatarDefinition, boost: number, count = SURPRISE_STEP_COUNT): AvatarDefinition {
  const all = surpriseSteps(def, count);
  const b = Math.min(1, Math.max(0, boost));
  return all[Math.round(b * b * (3 - 2 * b) * (all.length - 1))];
}

/** Moves the eye boost toward `target`: it grows quickly when grabbed and shrinks slowly back to normal */
export function stepBoost(boost: number, target: number, dt: number): number {
  if (target > boost) return Math.min(target, boost + dt / 0.15);
  return Math.max(target, boost - dt / 0.8);
}
