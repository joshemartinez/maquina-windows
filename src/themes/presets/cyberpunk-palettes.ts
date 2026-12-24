import type { Theme, ThemeVariant } from "../types";

type CyberpunkPalette = {
  background: string; card: string; panel: string; foreground: string; muted: string;
  neon: string; ink: string; border: string;
  ansi: readonly [string, string, string, string, string, string];
};

function variant(p: CyberpunkPalette): ThemeVariant {
  const [red, green, yellow, blue, magenta, cyan] = p.ansi;
  return {
    colors: {
      background: p.background, foreground: p.foreground,
      card: p.card, cardForeground: p.foreground,
      popover: p.card, popoverForeground: p.foreground,
      primary: p.neon, primaryForeground: p.ink,
      secondary: p.panel, secondaryForeground: p.foreground,
      muted: p.panel, mutedForeground: p.muted,
      accent: p.panel, accentForeground: p.foreground,
      destructive: red, border: p.border, input: p.border, ring: p.neon,
      sidebar: p.card, sidebarForeground: p.foreground,
      sidebarPrimary: p.neon, sidebarPrimaryForeground: p.ink,
      sidebarAccent: p.panel, sidebarAccentForeground: p.foreground,
      sidebarBorder: p.border, sidebarRing: p.neon, radius: "0.5rem",
    },
    terminal: {
      background: p.background, foreground: p.foreground,
      cursor: p.neon, cursorAccent: p.background,
      selection: `color-mix(in srgb, ${p.neon} 28%, transparent)`,
      ansi: [p.panel, red, green, yellow, blue, magenta, cyan, p.foreground,
        p.muted, red, green, yellow, blue, magenta, cyan, p.foreground],
    },
  };
}

function palette(id: string, name: string, description: string, dark: CyberpunkPalette, light: CyberpunkPalette): Theme {
  return {
    id: `maquina-cyber-${id}`, name, description, author: "Maquina",
    editorTheme: { dark: "github-dark", light: "github-light" },
    variants: { dark: variant(dark), light: variant(light) },
  };
}

/** Neon accents and tinted night surfaces; light variants follow the global appearance preference. */
export const cyberpunkPalettes: Theme[] = [
  palette("violeta", "Neón violeta", "Una ciudad a medianoche: morado eléctrico, destellos fucsia y señales de cian sobre tinta violeta.", {
    background: "#190f29", card: "#231637", panel: "#35234b", foreground: "#f3eaff", muted: "#bda6d3",
    neon: "#c77dff", ink: "#190f29", border: "#61407d",
    ansi: ["#ff718f", "#8df5ba", "#f7e578", "#8baaff", "#ed82ff", "#66edff"],
  }, {
    background: "#f4edff", card: "#fdfaff", panel: "#e8d9f8", foreground: "#321947", muted: "#6f5385",
    neon: "#7e28b6", ink: "#ffffff", border: "#c7a8df",
    ansi: ["#b52a52", "#1b7045", "#806000", "#3b58b8", "#9d279e", "#076e82"],
  }),
  palette("acido", "Código ácido", "Verde láser sobre grafito verdoso, con cian de circuito y magenta de interferencia.", {
    background: "#0e1a14", card: "#15271c", panel: "#243a29", foreground: "#e8ffe9", muted: "#a1c3a4",
    neon: "#a3ff12", ink: "#102006", border: "#426440",
    ansi: ["#ff7c98", "#a3ff12", "#e6f76a", "#8ab4ff", "#f28dff", "#4defd1"],
  }, {
    background: "#eff8e6", card: "#fbfff5", panel: "#dfedcf", foreground: "#20351a", muted: "#536d44",
    neon: "#426c00", ink: "#ffffff", border: "#b0c88e",
    ansi: ["#b52e52", "#426c00", "#766000", "#355fb0", "#9b359e", "#087360"],
  }),
  palette("reactor", "Reactor", "Naranja incandescente sobre metal oscuro, con azul hielo y rosa de plasma.", {
    background: "#1e1311", card: "#2d1c18", panel: "#432b23", foreground: "#fff0e5", muted: "#d0ad98",
    neon: "#ff9345", ink: "#291308", border: "#78503b",
    ansi: ["#ff7e87", "#b5ed81", "#ffd16a", "#80baff", "#ff8cda", "#69e5ed"],
  }, {
    background: "#fff0e7", card: "#fffaf6", panel: "#f5dccb", foreground: "#492619", muted: "#835b45",
    neon: "#aa4200", ink: "#ffffff", border: "#d8ad90",
    ansi: ["#b52d42", "#426f17", "#856000", "#285fb0", "#a12d82", "#08727b"],
  }),
  palette("voltaje", "Alto voltaje", "Amarillo eléctrico y señales de peligro sobre titanio oscuro, atravesados por azul y fucsia.", {
    background: "#191a10", card: "#252719", panel: "#373b24", foreground: "#fafce3", muted: "#bfc39a",
    neon: "#f5ff3d", ink: "#1c2006", border: "#63693b",
    ansi: ["#ff808c", "#b5f576", "#f5ff3d", "#8aafff", "#f88df6", "#6ce9df"],
  }, {
    background: "#f8f8e4", card: "#fffff5", panel: "#e9eac5", foreground: "#343719", muted: "#666b3d",
    neon: "#686600", ink: "#ffffff", border: "#c4c68e",
    ansi: ["#b13249", "#46721d", "#786200", "#375bb5", "#9c339c", "#08746b"],
  }),
  palette("holograma", "Holograma", "Cian de holograma sobre azul abisal, con pulsos de rosa neón y luz ultravioleta.", {
    background: "#0e1a24", card: "#142735", panel: "#203b4b", foreground: "#e6faff", muted: "#9ebfce",
    neon: "#40efff", ink: "#07242c", border: "#35657a",
    ansi: ["#ff7fa8", "#7af2bf", "#f5e580", "#86adff", "#da94ff", "#40efff"],
  }, {
    background: "#eaf9fc", card: "#f7feff", panel: "#d3edf3", foreground: "#173d4c", muted: "#446978",
    neon: "#006d80", ink: "#ffffff", border: "#9fcbd7",
    ansi: ["#b42d5a", "#167149", "#806200", "#355db5", "#8837ac", "#006d80"],
  }),
];
