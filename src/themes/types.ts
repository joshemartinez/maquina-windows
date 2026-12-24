export type ThemeMode = "light" | "dark";
/** "soft": a warm, lower-contrast light mode that is easier on the eyes (it is the light variant of the theme, toned down) */
export type ThemePref = "system" | "light" | "dark" | "soft";

export type ThemeColors = Partial<{
  background: string;
  foreground: string;
  card: string;
  cardForeground: string;
  popover: string;
  popoverForeground: string;
  primary: string;
  primaryForeground: string;
  secondary: string;
  secondaryForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  destructive: string;
  border: string;
  input: string;
  ring: string;
  sidebar: string;
  sidebarForeground: string;
  sidebarPrimary: string;
  sidebarPrimaryForeground: string;
  sidebarAccent: string;
  sidebarAccentForeground: string;
  sidebarBorder: string;
  sidebarRing: string;
  radius: string;
}>;

export type TerminalPalette = Partial<{
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selection: string;
  fontFamily: string;
  fontWeight: string;
  fontSize: number;
  ansi: readonly [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
}>;

export type ThemeVariant = {
  colors?: ThemeColors;
  terminal?: TerminalPalette;
};

export type Theme = {
  id: string;
  name: string;
  author?: string;
  description?: string;
  variants: {
    light?: ThemeVariant;
    dark?: ThemeVariant;
  };
  editorTheme?: {
    light?: string;
    dark?: string;
  };
};

/** The theme a new install starts with: Apple-style system greys ("Cristal"). */
export const DEFAULT_THEME_ID = "cristal";
/** The previous default; people still on it move to Cristal once (see loadPreferences). */
export const PREVIOUS_DEFAULT_THEME_ID = "t3r-oled";
/** The theme the «Taller» interface style (value "test") comes with (Settings → Interfaz). */
export const TEST_THEME_ID = "taller";
