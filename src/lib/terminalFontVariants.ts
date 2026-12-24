/**
 * Pure catalog and state helpers for OpenType character variants and stylistic sets
 * of Maquina's bundled terminal fonts (OpenMono, OpenMono Nerd, OpenMono Kinky, Obel Mono).
 *
 * Kept free of DOM / Vite asset imports so Node unit tests can import it directly.
 */

export type TerminalFontVariantKey = "OpenMono" | "OpenMono Nerd" | "OpenMono Kinky" | "Obel Mono";

export type FontFeatureGroup = "style" | "symbols" | "letters" | "cyrillic";

export interface FontFeatureOption {
  tag: string;
  label: string;
  hint?: string;
  /** Sample characters rendered in the live before/after glyph preview pill */
  sample: string;
  /** True when the font enables this OpenType feature by default (e.g. `calt` ligatures) */
  defaultOn?: boolean;
  group: FontFeatureGroup;
  /** Other feature tags on the same font that cannot be active at the same time */
  exclusiveWith?: string[];
}

export interface TerminalFontVariantSpec {
  key: TerminalFontVariantKey;
  /** Short sample shown inside the Settings live terminal preview when this font is active */
  previewSample: string;
  /** Optional informational note shown above/below the switches (e.g. OpenMono Kinky's built-in alternates) */
  note?: string;
  options: FontFeatureOption[];
}

/** Per-font map of OpenType feature overrides (`{ "OpenMono": { cv01: true, calt: false } }`). */
export type TerminalFontFeaturesMap = Partial<Record<TerminalFontVariantKey, Record<string, boolean>>>;

const OPENMONO_OPTIONS: FontFeatureOption[] = [
  {
    tag: "cv01",
    label: "Cero tachado",
    hint: "Barra diagonal alta en vez de punto",
    sample: "0",
    group: "symbols",
  },
  {
    tag: "cv02",
    label: "«a» simple",
    hint: "Letra a de un solo piso",
    sample: "a",
    group: "letters",
  },
  {
    tag: "cv03",
    label: "«f» con cola",
    hint: "Cola inferior y barra media",
    sample: "f",
    group: "letters",
  },
  {
    tag: "cv04",
    label: "«g» de dos pisos",
    hint: "Doble bucle clásico",
    sample: "g",
    group: "letters",
  },
  {
    tag: "calt",
    label: "Ligaduras de código",
    hint: "Une flechas y operadores",
    sample: "-> !== >=",
    defaultOn: true,
    group: "style",
  },
];

const OBEL_MONO_OPTIONS: FontFeatureOption[] = [
  {
    tag: "ss02",
    label: "Estilo manuscrito",
    hint: "Activa el estilo cursivo en varias letras",
    sample: "afgilqy",
    group: "style",
  },
  {
    tag: "ss01",
    label: "Ocultar secretos",
    hint: "Enmascara claves y tokens compatibles",
    sample: "sk-1234",
    group: "style",
  },
  {
    tag: "cv01",
    label: "Cero con punto",
    hint: "Punto central en el cero",
    sample: "0",
    group: "symbols",
    exclusiveWith: ["cv10"],
  },
  {
    tag: "cv10",
    label: "Cero simple",
    hint: "Sin punto ni barra diagonal",
    sample: "0",
    group: "symbols",
    exclusiveWith: ["cv01"],
  },
  {
    tag: "cv14",
    label: "«1» simple",
    hint: "Sin base ni remate inferior",
    sample: "1",
    group: "symbols",
  },
  {
    tag: "cv11",
    label: "Asterisco centrado",
    hint: "Centrado verticalmente en la línea",
    sample: "*",
    group: "symbols",
  },
  {
    tag: "cv12",
    label: "Dólar con barra partida",
    hint: "Trazo vertical interrumpido",
    sample: "$",
    group: "symbols",
  },
  {
    tag: "cv13",
    label: "Arroba abierta",
    hint: "Bucle exterior abierto",
    sample: "@",
    group: "symbols",
  },
  {
    tag: "cv02",
    label: "«a» simple",
    sample: "a",
    group: "letters",
  },
  {
    tag: "cv03",
    label: "«l» con cola",
    sample: "l",
    group: "letters",
  },
  {
    tag: "cv04",
    label: "«i» con cola",
    sample: "i",
    group: "letters",
  },
  {
    tag: "cv05",
    label: "«j» con cola",
    sample: "j",
    group: "letters",
  },
  {
    tag: "cv06",
    label: "«t» con cola",
    sample: "t",
    group: "letters",
  },
  {
    tag: "cv07",
    label: "«g» con gancho",
    sample: "g",
    group: "letters",
  },
  {
    tag: "cv08",
    label: "«f» descendente",
    sample: "f",
    group: "letters",
  },
  {
    tag: "cv09",
    label: "«y» con cola",
    sample: "y",
    group: "letters",
  },
  {
    tag: "cv15",
    label: "Formas búlgaras",
    hint: "Variantes cirílicas búlgaras",
    sample: "вгдж",
    group: "cyrillic",
  },
  {
    tag: "cv16",
    label: "Formas serbias",
    hint: "Variantes cirílicas serbias",
    sample: "бгдпт",
    group: "cyrillic",
  },
];

export const TERMINAL_FONT_VARIANT_SPECS: Record<TerminalFontVariantKey, TerminalFontVariantSpec> = {
  OpenMono: {
    key: "OpenMono",
    previewSample: "01 a f g  -> !== >=",
    options: OPENMONO_OPTIONS,
  },
  "OpenMono Nerd": {
    key: "OpenMono Nerd",
    previewSample: "01 a f g  -> !== >=  ✓ ✗ ⚠",
    options: OPENMONO_OPTIONS,
  },
  "OpenMono Kinky": {
    key: "OpenMono Kinky",
    previewSample: "0 Q a f g i l k q x y  -> !== >=",
    note: "Esta variante ya activa por defecto las 11 letras alternativas (0, Q, a, f, g, i, l, k, q, x, y).",
    options: [
      {
        tag: "calt",
        label: "Ligaduras de código",
        hint: "Une flechas y operadores",
        sample: "-> !== >=",
        defaultOn: true,
        group: "style",
      },
    ],
  },
  "Obel Mono": {
    key: "Obel Mono",
    previewSample: "01 a f g i j l t y  * $ @",
    options: OBEL_MONO_OPTIONS,
  },
};

const KNOWN_KEYS: readonly TerminalFontVariantKey[] = [
  "OpenMono Nerd",
  "OpenMono Kinky",
  "OpenMono",
  "Obel Mono",
];

/** Extracts the primary font family name from a CSS `font-family` list. */
export function detectTerminalFontKey(fontFamily: string): TerminalFontVariantKey | null {
  if (!fontFamily) return null;
  const first = fontFamily
    .split(",")[0]
    ?.trim()
    .replace(/^['"]|['"]$/g, "")
    .toLowerCase();
  if (!first) return null;
  for (const key of KNOWN_KEYS) {
    if (key.toLowerCase() === first) return key;
  }
  return null;
}

/** Validates and normalizes persisted `terminalFontFeatures` from localStorage. */
export function normalizeTerminalFontFeatures(raw: unknown): TerminalFontFeaturesMap {
  if (!raw || typeof raw !== "object") return {};
  const out: TerminalFontFeaturesMap = {};
  for (const [fontKey, spec] of Object.entries(TERMINAL_FONT_VARIANT_SPECS) as [
    TerminalFontVariantKey,
    TerminalFontVariantSpec,
  ][]) {
    const entry = (raw as Record<string, unknown>)[fontKey];
    if (!entry || typeof entry !== "object") continue;
    const allowed = new Map(spec.options.map((o) => [o.tag, Boolean(o.defaultOn)]));
    const cleaned: Record<string, boolean> = {};
    for (const [tag, val] of Object.entries(entry as Record<string, unknown>)) {
      if (typeof val !== "boolean" || !allowed.has(tag)) continue;
      if (val !== allowed.get(tag)) {
        cleaned[tag] = val;
      }
    }
    // Enforce mutual exclusion if both tags somehow ended up enabled in storage
    for (const opt of spec.options) {
      if (cleaned[opt.tag] === true && opt.exclusiveWith) {
        for (const other of opt.exclusiveWith) {
          delete cleaned[other];
        }
      }
    }
    if (Object.keys(cleaned).length > 0) {
      out[fontKey] = cleaned;
    }
  }
  return out;
}

/** Whether a specific OpenType feature tag is currently active for `fontKey`. */
export function isFontFeatureEnabled(
  fontKey: TerminalFontVariantKey,
  tag: string,
  featuresMap: TerminalFontFeaturesMap | undefined
): boolean {
  const opt = TERMINAL_FONT_VARIANT_SPECS[fontKey].options.find((o) => o.tag === tag);
  const fallback = Boolean(opt?.defaultOn);
  const override = featuresMap?.[fontKey]?.[tag];
  return typeof override === "boolean" ? override : fallback;
}

/** Returns a new features map with `tag` set to `enabled` for `fontKey`, respecting mutual exclusions. */
export function toggleFontFeature(
  fontKey: TerminalFontVariantKey,
  tag: string,
  enabled: boolean,
  featuresMap: TerminalFontFeaturesMap | undefined
): TerminalFontFeaturesMap {
  const spec = TERMINAL_FONT_VARIANT_SPECS[fontKey];
  const opt = spec.options.find((o) => o.tag === tag);
  if (!opt) return featuresMap ?? {};

  const nextForFont: Record<string, boolean> = { ...(featuresMap?.[fontKey] ?? {}) };
  const defaultOn = Boolean(opt.defaultOn);

  if (enabled === defaultOn) {
    delete nextForFont[tag];
  } else {
    nextForFont[tag] = enabled;
  }

  if (enabled && opt.exclusiveWith) {
    for (const otherTag of opt.exclusiveWith) {
      const otherOpt = spec.options.find((o) => o.tag === otherTag);
      if (otherOpt?.defaultOn) nextForFont[otherTag] = false;
      else delete nextForFont[otherTag];
    }
  }

  const nextMap: TerminalFontFeaturesMap = { ...(featuresMap ?? {}) };
  if (Object.keys(nextForFont).length > 0) {
    nextMap[fontKey] = nextForFont;
  } else {
    delete nextMap[fontKey];
  }
  return nextMap;
}

/** Resets all feature overrides for `fontKey` back to the font's defaults. */
export function resetFontFeatures(
  fontKey: TerminalFontVariantKey,
  featuresMap: TerminalFontFeaturesMap | undefined
): TerminalFontFeaturesMap {
  if (!featuresMap?.[fontKey]) return featuresMap ?? {};
  const nextMap: TerminalFontFeaturesMap = { ...featuresMap };
  delete nextMap[fontKey];
  return nextMap;
}

/** Count of non-default overrides currently set for `fontKey`. */
export function countActiveFontFeatureOverrides(
  fontKey: TerminalFontVariantKey,
  featuresMap: TerminalFontFeaturesMap | undefined
): number {
  const map = featuresMap?.[fontKey];
  return map ? Object.keys(map).length : 0;
}

/**
 * Builds the CSS `font-feature-settings` string for non-default overrides (e.g. `'"cv01" 1, "cv02" 1'`),
 * or `null` when all features are at their defaults.
 */
export function buildFontFeatureSettingsCss(
  fontKey: TerminalFontVariantKey,
  featuresMap: TerminalFontFeaturesMap | undefined
): string | null {
  const spec = TERMINAL_FONT_VARIANT_SPECS[fontKey];
  const entries: string[] = [];
  for (const opt of spec.options) {
    const enabled = isFontFeatureEnabled(fontKey, opt.tag, featuresMap);
    const defaultOn = Boolean(opt.defaultOn);
    if (enabled !== defaultOn) {
      entries.push(`"${opt.tag}" ${enabled ? 1 : 0}`);
    }
  }
  return entries.length > 0 ? entries.join(", ") : null;
}

/**
 * Generates a deterministic CSS `@font-face` family alias for a font + feature combination,
 * e.g. `"OpenMono--cv01-cv02"` or `"Obel Mono--cv01-ss02"`, or `null` when using defaults.
 */
export function variantFamilyAlias(
  fontKey: TerminalFontVariantKey,
  featuresMap: TerminalFontFeaturesMap | undefined
): string | null {
  const spec = TERMINAL_FONT_VARIANT_SPECS[fontKey];
  const tokens: string[] = [];
  for (const opt of spec.options) {
    const enabled = isFontFeatureEnabled(fontKey, opt.tag, featuresMap);
    const defaultOn = Boolean(opt.defaultOn);
    if (enabled !== defaultOn) {
      tokens.push(enabled ? opt.tag : `${opt.tag}0`);
    }
  }
  if (tokens.length === 0) return null;
  return `${fontKey}--${tokens.join("-")}`;
}

export interface EffectiveTerminalFont {
  fontKey: TerminalFontVariantKey | null;
  alias: string | null;
  featureSettings: string | null;
  effectiveFontFamily: string;
}

/** Computes the effective CSS `font-family` (prepending the variant alias when active) and feature string. */
export function buildEffectiveFontFamily(
  fontFamily: string,
  featuresMap: TerminalFontFeaturesMap | undefined
): EffectiveTerminalFont {
  const fontKey = detectTerminalFontKey(fontFamily);
  if (!fontKey) {
    return { fontKey: null, alias: null, featureSettings: null, effectiveFontFamily: fontFamily };
  }
  const featureSettings = buildFontFeatureSettingsCss(fontKey, featuresMap);
  const alias = variantFamilyAlias(fontKey, featuresMap);
  if (!alias || !featureSettings) {
    return { fontKey, alias: null, featureSettings: null, effectiveFontFamily: fontFamily };
  }
  return {
    fontKey,
    alias,
    featureSettings,
    effectiveFontFamily: `"${alias}", ${fontFamily}`,
  };
}
