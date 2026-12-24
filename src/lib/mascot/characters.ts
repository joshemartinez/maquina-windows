/**
 * Shared mascot types and helpers: Director/bot states and the turn the user gives the bot.
 * Eyes, motion and states are all Open Bot Avatar's own.
 */

export type MascotState =
  | "idle"
  | "sleeping"
  | "waking"
  | "thinking"
  | "working"
  | "searching"
  | "asking"
  | "listening"
  | "done"
  | "celebrate"
  | "failed"
  | "poked"
  | "giggle"
  | "carried"
  | "hello";

export const MASCOT_STATES: readonly MascotState[] = [
  "idle",
  "sleeping",
  "waking",
  "thinking",
  "working",
  "searching",
  "asking",
  "listening",
  "done",
  "celebrate",
  "failed",
  "poked",
  "giggle",
  "carried",
  "hello",
];

/* ---------- turning it around ---------- */

/**
 * How far the bot is turned from the engine's resting view, in degrees: x tips it forward or back (pitch), y turns it
 * left or right (yaw). Open Bot Avatar applies it through its own `view` option.
 */
export interface Turn {
  x: number;
  y: number;
}

export const NO_TURN: Turn = { x: 0, y: 0 };

export const isTurned = (t: Turn) => t.x !== 0 || t.y !== 0;

/** Degrees a drag of one pixel turns the bot */
const DEG_PER_PX = 0.6;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Turning by dragging: right turns it to the right (yaw), down tips it forward (pitch); the tip stops at ±80° */
export function turnByDrag(from: Turn, dx: number, dy: number): Turn {
  const y = ((((from.y + dx * DEG_PER_PX + 180) % 360) + 360) % 360) - 180;
  return { x: clamp(from.x - dy * DEG_PER_PX, -80, 80), y };
}
