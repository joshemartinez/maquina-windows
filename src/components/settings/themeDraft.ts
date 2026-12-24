import { resolveThemeVariant } from "../../themes/applyTheme";
import { getDefaultTheme } from "../../themes/presets";
import type { Theme, ThemeColors, ThemeMode, ThemeVariant } from "../../themes/types";

/** Materialize the inherited values once so preview, editing and saving use the same palette. */
export function createThemeDraft(source: Theme, editing: boolean): Theme {
  const complete = (mode: ThemeMode): ThemeVariant => {
    const fallback = resolveThemeVariant(getDefaultTheme(), mode)!;
    const original = resolveThemeVariant(source, mode);
    const colors = { ...fallback.colors, ...original?.colors };
    return {
      colors,
      terminal: {
        ...fallback.terminal, ...original?.terminal,
        background: original?.terminal?.background ?? colors.background,
        foreground: original?.terminal?.foreground ?? colors.foreground,
        cursor: original?.terminal?.cursor ?? original?.terminal?.foreground ?? colors.foreground,
        cursorAccent: original?.terminal?.cursorAccent ?? original?.terminal?.background ?? colors.background,
        selection: original?.terminal?.selection ?? "rgba(255, 255, 255, 0.2)",
        ansi: [...(original?.terminal?.ansi ?? fallback.terminal!.ansi!)] as NonNullable<ThemeVariant["terminal"]>["ansi"],
      },
    };
  };
  return {
    ...source,
    id: editing ? source.id : `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: editing ? source.name : `${source.name} · Personalizada`,
    author: "Usuario",
    variants: { dark: complete("dark"), light: complete("light") },
  };
}

export type ColorControl = { key: keyof ThemeColors; label: string; related?: (keyof ThemeColors)[] };

export const INTERFACE_COLORS: ColorControl[] = [
  { key: "background", label: "Fondo" },
  { key: "card", label: "Tarjetas", related: ["popover", "muted"] },
  { key: "secondary", label: "Paneles", related: ["accent"] },
  { key: "border", label: "Bordes", related: ["input"] },
  { key: "foreground", label: "Texto", related: ["cardForeground", "popoverForeground", "secondaryForeground", "accentForeground"] },
  { key: "mutedForeground", label: "Texto secundario" },
  { key: "primary", label: "Acento", related: ["ring"] },
  { key: "primaryForeground", label: "Texto en acento" },
];

export const SIDEBAR_COLORS: ColorControl[] = [
  { key: "sidebar", label: "Fondo lateral" },
  { key: "sidebarForeground", label: "Texto lateral" },
  { key: "sidebarPrimary", label: "Acento lateral", related: ["sidebarRing"] },
  { key: "sidebarPrimaryForeground", label: "Texto en acento lateral" },
  { key: "sidebarAccent", label: "Selección lateral" },
  { key: "sidebarAccentForeground", label: "Texto de selección lateral" },
  { key: "sidebarBorder", label: "Borde lateral" },
];

/** ColorField accepts hex; retain the original CSS/alpha in the draft until the user changes it. */
export function colorSwatchHex(value: string): string {
  if (/^#[\da-f]{6}$/i.test(value)) return value;
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return "#808080";
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  return "#" + [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(n => n.toString(16).padStart(2, "0")).join("");
}
