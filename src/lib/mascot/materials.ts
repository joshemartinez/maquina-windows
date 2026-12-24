/**
 * The body's finish, drawn by Open Bot Avatar (v0.5+): flat colour, fur or glass.
 * Stored by name (in a bot's avatar and the desktop bot's source); ObaAvatar maps the name to the engine's
 * imported material, as the engine asks hosts to do. No engine import here, so node tests can load it.
 */
export const BOT_MATERIALS = ["flat", "fluffy", "glass"] as const;
export type BotMaterial = (typeof BOT_MATERIALS)[number];

export const BOT_MATERIAL_LABEL: Record<BotMaterial, string> = {
  flat: "Liso",
  fluffy: "Peluche",
  glass: "Cristal",
};

export const isBotMaterial = (v: unknown): v is BotMaterial => typeof v === "string" && (BOT_MATERIALS as readonly string[]).includes(v);
