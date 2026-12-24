import type { Theme, ThemeColors, ThemeMode, ThemeVariant, TerminalPalette } from "./types";

const COLOR_VAR: Record<keyof ThemeColors, string> = {
  background: "--background",
  foreground: "--foreground",
  card: "--card",
  cardForeground: "--card-foreground",
  popover: "--popover",
  popoverForeground: "--popover-foreground",
  primary: "--primary",
  primaryForeground: "--primary-foreground",
  secondary: "--secondary",
  secondaryForeground: "--secondary-foreground",
  muted: "--muted",
  mutedForeground: "--muted-foreground",
  accent: "--accent",
  accentForeground: "--accent-foreground",
  destructive: "--destructive",
  border: "--border",
  input: "--input",
  ring: "--ring",
  sidebar: "--sidebar",
  sidebarForeground: "--sidebar-foreground",
  sidebarPrimary: "--sidebar-primary",
  sidebarPrimaryForeground: "--sidebar-primary-foreground",
  sidebarAccent: "--sidebar-accent",
  sidebarAccentForeground: "--sidebar-accent-foreground",
  sidebarBorder: "--sidebar-border",
  sidebarRing: "--sidebar-ring",
  radius: "--radius",
};

const ANSI_VARS: readonly string[] = [
  "--terminal-ansi-black",
  "--terminal-ansi-red",
  "--terminal-ansi-green",
  "--terminal-ansi-yellow",
  "--terminal-ansi-blue",
  "--terminal-ansi-magenta",
  "--terminal-ansi-cyan",
  "--terminal-ansi-white",
  "--terminal-ansi-bright-black",
  "--terminal-ansi-bright-red",
  "--terminal-ansi-bright-green",
  "--terminal-ansi-bright-yellow",
  "--terminal-ansi-bright-blue",
  "--terminal-ansi-bright-magenta",
  "--terminal-ansi-bright-cyan",
  "--terminal-ansi-bright-white",
];

export function resolveThemeVariant(theme: Theme, mode: ThemeMode) {
  return theme.variants[mode] ?? theme.variants.dark ?? theme.variants.light;
}

export function applyThemeToDom(theme: Theme, mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("dark", mode === "dark");
  root.classList.toggle("light", mode === "light");

  const variant = resolveThemeVariant(theme, mode);
  if (!variant) return;

  const colors = variant.colors;
  const terminal = variant.terminal;

  // Some themes use a neutral primary and a coloured sidebar primary (e.g. Cristal).
  // Pick the interaction accent afresh so partial themes cannot inherit the previous one.
  root.style.setProperty(
    "--tint",
    colors?.sidebarPrimary ? "var(--sidebar-primary)" : colors?.primary ? "var(--primary)" : "var(--foreground)"
  );
  root.style.setProperty(
    "--tint-ink",
    colors?.sidebarPrimary && colors.sidebarPrimaryForeground
      ? "var(--sidebar-primary-foreground)"
      : colors?.primaryForeground ? "var(--primary-foreground)" : "var(--background)"
  );

  if (colors) {
    for (const k of Object.keys(COLOR_VAR) as (keyof ThemeColors)[]) {
      const val = colors[k];
      if (val) {
        root.style.setProperty(COLOR_VAR[k], val);
      }
    }
  }

  // a near-black page leaves the frame (one step darker) black on black: the frame then draws its edge near-white
  const deep = mode === "dark" && isDeepDark(colors?.background ?? getComputedStyle(root).getPropertyValue("--background"));
  if (deep) root.dataset.deepDark = "";
  else delete root.dataset.deepDark;

  // A terminal background of its own (edited by the user, or a theme that asks for one) paints Terminal mode's terminal
  // box. When it is just the page colour, each interface style keeps its own surface (card, glass, canvas).
  // It points at --terminal-background so the soft tone's mix applies to it too.
  const ownTerminalBg = terminal?.background?.trim().toLowerCase();
  if (ownTerminalBg && ownTerminalBg !== colors?.background?.trim().toLowerCase()) {
    root.style.setProperty("--terminal-own-background", "var(--terminal-background)");
  } else {
    root.style.removeProperty("--terminal-own-background");
  }

  if (terminal) {
    writeTerminalVars(root, terminal, colors);
  } else if (colors) {
    if (colors.background)
      root.style.setProperty("--terminal-background", colors.background);
    if (colors.foreground)
      root.style.setProperty("--terminal-foreground", colors.foreground);
    if (colors.foreground)
      root.style.setProperty("--terminal-cursor", colors.foreground);
    if (colors.background)
      root.style.setProperty("--terminal-cursor-accent", colors.background);
  }
}

/** Relative luminance under which a background counts as near-black: pure black (0) and #111 (0.0056) do; #141414 (0.0070) and Taller's #1a1a1a (0.010) keep their normal frame */
const DEEP_DARK_LUMINANCE = 0.0065;

/** True for near-black colours in any CSS syntax: the browser resolves it by painting one pixel. */
export function isDeepDark(color: string | undefined): boolean {
  const value = color?.trim();
  if (!value) return false;
  try {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!ctx) return false;
    ctx.fillStyle = "#808080";
    ctx.fillStyle = value; // an invalid colour is ignored, leaving mid grey
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    const lin = (c: number) => {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) < DEEP_DARK_LUMINANCE;
  } catch {
    return false;
  }
}

function writeTerminalVars(
  root: HTMLElement,
  t: TerminalPalette,
  c?: ThemeColors
) {
  root.style.setProperty(
    "--terminal-background",
    t.background || c?.background || "#141414"
  );
  root.style.setProperty(
    "--terminal-foreground",
    t.foreground || c?.foreground || "#f7f7f7"
  );
  root.style.setProperty(
    "--terminal-cursor",
    t.cursor || t.foreground || c?.foreground || "#f7f7f7"
  );
  root.style.setProperty(
    "--terminal-cursor-accent",
    t.cursorAccent || t.background || c?.background || "#141414"
  );
  root.style.setProperty(
    "--terminal-selection",
    t.selection || "rgba(255, 255, 255, 0.2)"
  );
  if (t.ansi) {
    for (let i = 0; i < ANSI_VARS.length && i < t.ansi.length; i++) {
      root.style.setProperty(ANSI_VARS[i], t.ansi[i]);
    }
  }
}

export function hexToRgba(hex: string, alpha: number): string {
  if (alpha >= 0.999) return hex;
  const clean = hex.replace("#", "").trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(2)})`;
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(2)})`;
  }
  return `rgba(0, 0, 0, ${alpha.toFixed(2)})`;
}

/* ---------- soft light: the light variant toned down to warm paper ---------- */

type Rgba = [number, number, number, number];

function parseColor(value: string): Rgba | null {
  const v = value.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(v);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = h.split("").map((ch) => ch + ch).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }
  const fn = /^rgba?\(([^)]+)\)$/i.exec(v);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.some((p) => Number.isNaN(p))) return null;
    return [parts[0], parts[1], parts[2], parts[3] ?? 1];
  }
  return null;
}

const toCss = ([r, g, b, a]: Rgba) => {
  const c = (x: number) => Math.round(Math.max(0, Math.min(255, x)));
  return a >= 0.999
    ? `#${[r, g, b].map((x) => c(x).toString(16).padStart(2, "0")).join("")}`
    : `rgba(${c(r)}, ${c(g)}, ${c(b)}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`;
};

/** `amount` of `to` mixed into `from`; colours that cannot be read are left as they are */
export function mixColor(from: string, to: string, amount: number): string {
  const a = parseColor(from);
  const b = parseColor(to);
  if (!a || !b) return from;
  return toCss(a.map((x, i) => x + (b[i] - x) * amount) as Rgba);
}

/** Warm paper: what every surface, text and line leans toward in the soft light mode */
const SOFT_TARGET: Partial<Record<keyof ThemeColors, string>> = {
  background: "#efe9dd",
  foreground: "#3e3a34",
  card: "#f8f3ea",
  cardForeground: "#3e3a34",
  popover: "#faf6ee",
  popoverForeground: "#3e3a34",
  primary: "#3e3a34",
  primaryForeground: "#f8f3ea",
  secondary: "#e7dfd1",
  secondaryForeground: "#3e3a34",
  muted: "#ece5d8",
  mutedForeground: "#857b6e",
  accent: "#e2d9c8",
  accentForeground: "#3e3a34",
  destructive: "#b4574b",
  border: "rgba(80, 62, 40, 0.13)",
  input: "rgba(80, 62, 40, 0.17)",
  ring: "#b3a894",
  sidebar: "#f3eee4",
  sidebarForeground: "#3e3a34",
  sidebarAccent: "#e7dfd1",
  sidebarAccentForeground: "#3e3a34",
  sidebarBorder: "rgba(80, 62, 40, 0.13)",
  sidebarRing: "#b3a894",
};
/** how far toward the paper: far enough to calm any theme, not so far that its own character is lost */
const SOFT_AMOUNT = 0.72;

const softened = (key: keyof ThemeColors, value: string) => {
  const target = SOFT_TARGET[key];
  return target ? mixColor(value, target, SOFT_AMOUNT) : value;
};

const isSoft = () => typeof document !== "undefined" && document.documentElement.classList.contains("soft");

/** Shared appearance values for the app and isolated previews; soft edits the light palette. */
export function resolveThemeAppearance(theme: Theme, appearance: ThemeMode | "soft"): ThemeVariant | undefined {
  const variant = resolveThemeVariant(theme, appearance === "dark" ? "dark" : "light");
  if (!variant || appearance !== "soft") return variant;
  const colors = Object.fromEntries(Object.entries(variant.colors ?? {}).map(([key, value]) =>
    [key, key === "radius" ? value : softened(key as keyof ThemeColors, value)]
  )) as ThemeColors;
  // Small secondary labels still need to be readable after the warm-paper blend.
  if (colors.mutedForeground) {
    for (const surface of [colors.background, colors.card, colors.secondary, colors.muted, colors.sidebar]) {
      if (surface) colors.mutedForeground = ensureTextContrast(colors.mutedForeground, surface, 4.5);
    }
  }
  return {
    ...variant, colors,
    terminal: {
      ...variant.terminal,
      background: mixColor(variant.terminal?.background || variant.colors?.background || "#141414", SOFT_TARGET.card!, SOFT_AMOUNT),
      foreground: mixColor(variant.terminal?.foreground || variant.colors?.foreground || "#f7f7f7", SOFT_TARGET.foreground!, SOFT_AMOUNT),
    },
  };
}

/**
 * Soft light mode: after the light variant is applied, every surface, text and line is pulled toward warm paper, so
 * there is no pure white, no pure black and less blue. Off: only the class goes (applyThemeToDom has already written
 * the plain colours again).
 */
export function applySoftTone(theme: Theme, on: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("soft", on);
  if (!on) return;
  const colors = resolveThemeAppearance(theme, "soft")?.colors;
  if (colors) {
    for (const k of Object.keys(COLOR_VAR) as (keyof ThemeColors)[]) {
      const val = colors[k];
      if (val && k !== "radius") root.style.setProperty(COLOR_VAR[k], val);
    }
  }
  const terminalBg = root.style.getPropertyValue("--terminal-background");
  if (terminalBg) root.style.setProperty("--terminal-background", mixColor(terminalBg, SOFT_TARGET.card!, SOFT_AMOUNT));
  const terminalFg = root.style.getPropertyValue("--terminal-foreground");
  if (terminalFg) root.style.setProperty("--terminal-foreground", mixColor(terminalFg, SOFT_TARGET.foreground!, SOFT_AMOUNT));
}

/** Adjust glyph ink only. ANSI backgrounds retain the application's palette. */
export function ensureTextContrast(foreground: string, background: string, minimum: number): string {
  const fg = parseColor(foreground), bg = parseColor(background);
  if (minimum <= 1 || !fg || !bg) return foreground;
  const luminance = (rgb: number[]) => rgb.slice(0, 3).map(value => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  const backdrop = luminance(bg);
  const contrast = (rgb: number[]) => {
    const ink = luminance(rgb);
    return (Math.max(ink, backdrop) + 0.05) / (Math.min(ink, backdrop) + 0.05);
  };
  if (contrast(fg) >= minimum) return foreground;
  const target = contrast([255, 255, 255]) > contrast([0, 0, 0]) ? 255 : 0;
  const mix = (amount: number) => fg.slice(0, 3).map(value => Math.round(value + (target - value) * amount));
  let low = 0, high = 1;
  for (let i = 0; i < 12; i++) {
    const amount = (low + high) / 2;
    if (contrast(mix(amount)) >= minimum) high = amount;
    else low = amount;
  }
  const adjusted = mix(high);
  return toCss([adjusted[0], adjusted[1], adjusted[2], 1]);
}

export function buildXtermTheme(theme: Theme, mode: ThemeMode, _alpha = 1) {
  const variant = resolveThemeVariant(theme, mode);
  const c = variant?.colors;
  const t = variant?.terminal;
  const ansi = t?.ansi;
  const soft = mode === "light" && isSoft();

  const rawBg = t?.background || c?.background || "#141414";
  const background = parseColor(soft ? mixColor(rawBg, SOFT_TARGET.card!, SOFT_AMOUNT) : rawBg);
  const fg = soft
    ? mixColor(t?.foreground || c?.foreground || "#1d1d1f", SOFT_TARGET.foreground!, SOFT_AMOUNT)
    : t?.foreground || c?.foreground || "#f7f7f7";

  return {
    // Keep the theme's RGB for contrast calculations, with zero alpha so the
    // parent controls opacity. Transparent black made light ANSI text stay pale.
    background: background ? toCss([background[0], background[1], background[2], 0]) : "rgba(0, 0, 0, 0)",
    foreground: fg,
    cursor: t?.cursor || fg,
    cursorAccent: t?.cursorAccent || rawBg,
    selectionBackground: t?.selection || "rgba(128, 128, 128, 0.28)",
    black: ansi?.[0] || "#3f3f3f",
    red: ansi?.[1] || "#e35d5d",
    green: ansi?.[2] || "#6ec48f",
    yellow: ansi?.[3] || "#e0b34d",
    blue: ansi?.[4] || "#6ea8e8",
    magenta: ansi?.[5] || "#b98ce0",
    cyan: ansi?.[6] || "#5fc6cc",
    white: ansi?.[7] || "#d8d8d8",
    brightBlack: ansi?.[8] || "#6e6e6e",
    brightRed: ansi?.[9] || "#f27f7f",
    brightGreen: ansi?.[10] || "#85d9a4",
    brightYellow: ansi?.[11] || "#eec469",
    brightBlue: ansi?.[12] || "#8dbcf2",
    brightMagenta: ansi?.[13] || "#cba5ee",
    brightCyan: ansi?.[14] || "#7bdbe0",
    brightWhite: ansi?.[15] || "#f7f7f7",
  };
}
