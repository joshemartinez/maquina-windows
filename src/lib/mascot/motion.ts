/**
 * How much the bot moves, for every kind of bot: "system" follows the computer's own "reduce motion" setting, "reduced"
 * always moves less (no floating, hops or turning toward the cursor) and "full" always moves fully.
 */
export type MascotMotion = "system" | "reduced" | "full";

export const MOTIONS: MascotMotion[] = ["system", "reduced", "full"];

export const MOTION_LABEL: Record<MascotMotion, string> = { system: "Sistema", reduced: "Reducido", full: "Completo" };

export const isMotion = (v: unknown): v is MascotMotion => v === "system" || v === "reduced" || v === "full";

/** What the Open Bot Avatar engine takes for `reducedMotion` */
export const obaReducedMotion = (m: MascotMotion): boolean | "system" => (m === "system" ? "system" : m === "reduced");

/** Whether the bot should move less right now, given the choice and what the computer says */
export const isReduced = (m: MascotMotion, systemReduces: boolean): boolean => (m === "system" ? systemReduces : m === "reduced");
