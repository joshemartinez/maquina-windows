/**
 * Godot, a silhouette that comes with Maquina. It started as a bot of your own and is now part of the library, so it is
 * always there after an update. The numbers are the ones it was drawn with: a 0..100 box and its eyes a little below
 * the middle.
 */
export const GODOT_ID = "godot";

/** The engine's blue */
export const GODOT_COLOR = "#478cbf";

/** White eyes, like the bot it came from */
export const GODOT_EYE_COLOR = "#ffffff";

/**
 * The ids Godot had while it was a bot of yours (`mi-godot`, `mi-godot-2`, …): a saved look that still says one of them
 * draws the bundled one.
 */
export const isGodotAlias = (id: string): boolean => /^mi-godot(?:-\d+)?$/.test(id);

export const GODOT_DEF = {
  version: 1,
  id: GODOT_ID,
  name: "Godot",
  body: {
    path: "M32 23L32 16Q32 13 35 12L40 10Q43 9 45 13L47 19H53L55 13Q57 9 60 10L65 12Q68 13 68 16V23Q73 25 77 29L82 26Q85 24 87 27L91 33Q93 36 90 39L87 42V70C87 80 76 87 50 88C24 87 13 80 13 70V42L10 39Q7 36 9 33L13 27Q15 24 18 26L23 29Q27 25 32 23Z",
  },
  eyes: { x: 50, y: 51, spacing: 18, scale: 1.15 },
} as const;
