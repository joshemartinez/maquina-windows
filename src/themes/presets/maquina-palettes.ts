import type { Theme, ThemeVariant } from "../types";

type Palette = {
  background: string; card: string; panel: string; foreground: string; muted: string;
  accent: string; ink: string; border: string;
  ansi: readonly [string, string, string, string, string, string];
};

function variant(p: Palette): ThemeVariant {
  const [red, green, yellow, blue, magenta, cyan] = p.ansi;
  return {
    colors: {
      background: p.background, foreground: p.foreground,
      card: p.card, cardForeground: p.foreground, popover: p.card, popoverForeground: p.foreground,
      primary: p.accent, primaryForeground: p.ink,
      secondary: p.panel, secondaryForeground: p.foreground,
      muted: p.panel, mutedForeground: p.muted,
      accent: p.panel, accentForeground: p.foreground,
      destructive: red, border: p.border, input: p.border, ring: p.accent,
      sidebar: p.card, sidebarForeground: p.foreground,
      sidebarPrimary: p.accent, sidebarPrimaryForeground: p.ink,
      sidebarAccent: p.panel, sidebarAccentForeground: p.foreground,
      sidebarBorder: p.border, sidebarRing: p.accent, radius: "0.5rem",
    },
    terminal: {
      background: p.background, foreground: p.foreground, cursor: p.accent, cursorAccent: p.background,
      selection: `color-mix(in srgb, ${p.accent} 25%, transparent)`,
      ansi: [p.panel, red, green, yellow, blue, magenta, cyan, p.foreground,
        p.muted, red, green, yellow, blue, magenta, cyan, p.foreground],
    },
  };
}

function palette(id: string, name: string, description: string, dark: Palette, light: Palette): Theme {
  return { id, name, description, author: "Maquina", editorTheme: { dark: "github-dark", light: "github-light" }, variants: { dark: variant(dark), light: variant(light) } };
}

/** Original Maquina palettes. Both modes have their own surfaces and readable terminal inks. */
export const maquinaPalettes: Theme[] = [
  // Stay above the OLED luminance cutoff so the frame keeps subtle borders instead of a near-white outline.
  palette("maquina-violeta-profundo", "Violeta profundo", "Morado casi negro con amatista mate, bordes discretos y colores de terminal apagados. Una alternativa serena a Neón violeta.", {
    background: "#16111e", card: "#18131f", panel: "#241d2e", foreground: "#d4cedc", muted: "#9a8fa8",
    accent: "#9981b4", ink: "#16111e", border: "#332a40",
    ansi: ["#b58b95", "#8fa995", "#b6a17e", "#8b9dbb", "#9981b4", "#86a6ad"],
  }, {
    background: "#efecf3", card: "#f8f6fa", panel: "#e1dbe8", foreground: "#302939", muted: "#63576f",
    accent: "#6d5288", ink: "#ffffff", border: "#c9bfd4",
    ansi: ["#964e62", "#466c50", "#786021", "#4e628c", "#6d5288", "#396c77"],
  }),
  palette("maquina-ciruela-nocturna", "Ciruela nocturna", "Ciruela oscura y malva suave sobre superficies de carbón, con una variante clara de lino rosado.", {
    background: "#151015", card: "#1f171e", panel: "#2d222c", foreground: "#d8cfd6", muted: "#a38f9e",
    accent: "#ad8aa5", ink: "#151015", border: "#3d2e3b",
    ansi: ["#bd8e96", "#99aa92", "#b7a181", "#929fb9", "#ad8aa5", "#89a8ad"],
  }, {
    background: "#f2ecef", card: "#faf6f8", panel: "#e6dce3", foreground: "#382b35", muted: "#6a5664",
    accent: "#80546f", ink: "#ffffff", border: "#cebfca",
    ansi: ["#985361", "#4e6c47", "#7b602d", "#51628a", "#80546f", "#3e6e75"],
  }),
  palette("maquina-tinta-azul", "Tinta azul", "Azul medianoche con acentos de acero y grises fríos, sin destellos eléctricos.", {
    background: "#0e121a", card: "#151b26", panel: "#202a38", foreground: "#cdd4de", muted: "#8e9eb3",
    accent: "#829cbd", ink: "#0e121a", border: "#2e3c4e",
    ansi: ["#b88c95", "#8eaa9c", "#b4a580", "#829cbd", "#a294b8", "#81a7b2"],
  }, {
    background: "#ecf0f5", card: "#f7f9fc", panel: "#dce3ed", foreground: "#293648", muted: "#526175",
    accent: "#47658b", ink: "#ffffff", border: "#bdcadb",
    ansi: ["#995363", "#436d57", "#776126", "#47658b", "#755a8e", "#376d7d"],
  }),
  palette("maquina-petroleo", "Petróleo", "Carbón azulado y verde petróleo mate, con tonos de niebla en modo claro.", {
    background: "#0d1517", card: "#141f22", panel: "#1f2e32", foreground: "#cbd7d8", muted: "#8da4a8",
    accent: "#7fa8ad", ink: "#0d1517", border: "#2e4247",
    ansi: ["#b68e91", "#8eab98", "#b3a580", "#8a9fba", "#a793b0", "#7fa8ad"],
  }, {
    background: "#ebf1f1", card: "#f6fafa", panel: "#d9e6e7", foreground: "#293b3e", muted: "#4d6469",
    accent: "#3d6d75", ink: "#ffffff", border: "#b8ced1",
    ansi: ["#96575e", "#486e53", "#786329", "#4c6587", "#795c85", "#3d6d75"],
  }),
  palette("maquina-pino-oscuro", "Pino oscuro", "Verde de bosque a la sombra, con salvia apagada y superficies profundas para trabajar de noche.", {
    background: "#101612", card: "#18201b", panel: "#242f27", foreground: "#cfd8cf", muted: "#92a493",
    accent: "#8da78f", ink: "#101612", border: "#344237",
    ansi: ["#b98e87", "#8da78f", "#b3a17d", "#8e9fb3", "#a593ab", "#83a8a2"],
  }, {
    background: "#edf1eb", card: "#f7faf5", panel: "#dde5d9", foreground: "#2e3d2f", muted: "#556853",
    accent: "#4b704e", ink: "#ffffff", border: "#becdb9",
    ansi: ["#975649", "#4b704e", "#79612b", "#52678a", "#7c6085", "#3f7068"],
  }),
  palette("maquina-oliva-ahumado", "Oliva ahumado", "Grafito oliva, musgo y latón envejecido; colores terrosos de baja saturación.", {
    background: "#15160f", card: "#1e2017", panel: "#2c2f22", foreground: "#d5d7c9", muted: "#9fa38a",
    accent: "#a1a77f", ink: "#15160f", border: "#3f4331",
    ansi: ["#b88f82", "#9da781", "#b8a579", "#8e9eae", "#aa94a8", "#88a59b"],
  }, {
    background: "#f0f1e8", card: "#fafbf4", panel: "#e3e5d5", foreground: "#373c29", muted: "#61674c",
    accent: "#646e3f", ink: "#ffffff", border: "#c8cdb3",
    ansi: ["#96573f", "#596f42", "#7c6427", "#526780", "#7d6080", "#456f60"],
  }),
  palette("maquina-cobre-mate", "Cobre mate", "Carbón cálido y cobre envejecido con acentos contenidos, sin el resplandor de una brasa.", {
    background: "#18120f", card: "#221a16", panel: "#31251f", foreground: "#dbd0c8", muted: "#aa9586",
    accent: "#b3947e", ink: "#18120f", border: "#47372d",
    ansi: ["#bd8e85", "#98a68a", "#b7a17d", "#8e9fb4", "#ab91a4", "#86a7a2"],
  }, {
    background: "#f3eee8", card: "#fbf8f3", panel: "#e7ddd2", foreground: "#403126", muted: "#6e5945",
    accent: "#875d40", ink: "#ffffff", border: "#d1c0ae",
    ansi: ["#9c5546", "#566e42", "#7e612b", "#526a8b", "#805d7a", "#407169"],
  }),
  palette("maquina-borgona", "Borgoña", "Rojo vino apagado sobre carbón rojizo; una paleta sobria con papel rosado en modo claro.", {
    background: "#180f13", card: "#23171c", panel: "#33222a", foreground: "#dcced3", muted: "#ad929c",
    accent: "#b58a98", ink: "#180f13", border: "#49313b",
    ansi: ["#ba8b95", "#96aa94", "#b8a280", "#929fba", "#ac91b1", "#88a7ad"],
  }, {
    background: "#f4ecee", card: "#fcf7f8", panel: "#e9dce1", foreground: "#432b34", muted: "#735562",
    accent: "#8d4f65", ink: "#ffffff", border: "#d5bdc7",
    ansi: ["#985161", "#4d704d", "#7c622d", "#53658d", "#7e5b8c", "#3e717a"],
  }),
  palette("maquina-pizarra", "Pizarra", "Grises azulados y acero mate, con superficies neutras y una terminal de colores suaves.", {
    background: "#121416", card: "#1b1e22", panel: "#282d33", foreground: "#d0d4d9", muted: "#999fa9",
    accent: "#98a3b3", ink: "#121416", border: "#3a414a",
    ansi: ["#b88f95", "#95aa9b", "#b2a586", "#8f9fb9", "#a595b3", "#8ba8af"],
  }, {
    background: "#eef0f2", card: "#f8f9fa", panel: "#dfe3e8", foreground: "#30363e", muted: "#57616e",
    accent: "#596b82", ink: "#ffffff", border: "#c2cad5",
    ansi: ["#965863", "#4c6e59", "#78632f", "#50678d", "#775f89", "#426f7b"],
  }),
  palette("maquina-ceniza-rosa", "Ceniza rosa", "Grafito cálido con rosa empolvado y tonos ceniza, suave y discreto en ambas variantes.", {
    background: "#171315", card: "#211c1f", panel: "#30282c", foreground: "#d9cfd2", muted: "#aa979f",
    accent: "#b39aa5", ink: "#171315", border: "#44383e",
    ansi: ["#bc9399", "#9aa992", "#b5a485", "#969fb6", "#ad98b0", "#90a8aa"],
  }, {
    background: "#f2eded", card: "#faf7f7", panel: "#e6dddd", foreground: "#3d3036", muted: "#6d5963",
    accent: "#826273", ink: "#ffffff", border: "#cec0c6",
    ansi: ["#985962", "#536f4d", "#7b642e", "#59688c", "#80618a", "#467177"],
  }),
  palette("maquina-cobalto", "Cobalto", "Azul eléctrico sobre tinta azul, con una variante clara de porcelana.", {
    background: "#101827", card: "#172338", panel: "#23334d", foreground: "#e5edfa", muted: "#9aaecb",
    accent: "#82b1ff", ink: "#101827", border: "#344866",
    ansi: ["#ff8e98", "#8bd5af", "#efcb83", "#82b1ff", "#c5a5f5", "#79d4e4"],
  }, {
    background: "#edf3fc", card: "#ffffff", panel: "#dce7f7", foreground: "#1c3152", muted: "#536b8a",
    accent: "#245ac2", ink: "#ffffff", border: "#b7c9e3",
    ansi: ["#b73146", "#267044", "#87610a", "#245ac2", "#7e46ab", "#166b83"],
  }),
  palette("maquina-brasa", "Brasa", "Carbón cálido y naranja de cobre; papel crema en modo claro.", {
    background: "#1c1512", card: "#291f1a", panel: "#3b2b22", foreground: "#f6e8dd", muted: "#bda291",
    accent: "#f5a56c", ink: "#27180e", border: "#594132",
    ansi: ["#f58c83", "#b3cb8a", "#edca7c", "#96bbdf", "#d8a0be", "#8bc9bd"],
  }, {
    background: "#faf2e9", card: "#fffaf4", panel: "#eddfd0", foreground: "#443024", muted: "#7d6250",
    accent: "#a64b20", ink: "#ffffff", border: "#d6bda7",
    ansi: ["#b13930", "#496c2a", "#88630d", "#356a9d", "#924d78", "#277269"],
  }),
  palette("maquina-orquidea", "Orquídea", "Ciruela y lavanda con acentos rosados y superficies suaves.", {
    background: "#211827", card: "#2d2235", panel: "#3d3048", foreground: "#f1e7f7", muted: "#ba9fc7",
    accent: "#ddb0ef", ink: "#2d1738", border: "#584263",
    ansi: ["#f29aaf", "#a5d6af", "#e9cd8d", "#a5baf5", "#ddb0ef", "#91d3d7"],
  }, {
    background: "#f8f0fa", card: "#fffbff", panel: "#edddf1", foreground: "#493151", muted: "#7e6087",
    accent: "#895099", ink: "#ffffff", border: "#d6bddd",
    ansi: ["#b53b61", "#36754a", "#896612", "#4a62b5", "#895099", "#26767d"],
  }),
  palette("maquina-manglar", "Manglar", "Verde profundo, jade y tonos naturales para sesiones largas.", {
    background: "#101e1b", card: "#192c26", panel: "#263d33", foreground: "#e1efe5", muted: "#9bb7a7",
    accent: "#9cd6ad", ink: "#132b1c", border: "#3e5b4d",
    ansi: ["#ef9d90", "#9cd6ad", "#decb88", "#97bddb", "#c7a8d9", "#81d0c5"],
  }, {
    background: "#eff5ed", card: "#fbfdf8", panel: "#dfeadc", foreground: "#284331", muted: "#597460",
    accent: "#31734a", ink: "#ffffff", border: "#bbceba",
    ansi: ["#af4936", "#31734a", "#81620d", "#396b9f", "#88549e", "#24746a"],
  }),
  palette("maquina-duna", "Duna", "Arena y oro mate, con una noche de tonos tierra.", {
    background: "#211e17", card: "#2c281e", panel: "#3c3528", foreground: "#f0e9d8", muted: "#b9ac8e",
    accent: "#debf79", ink: "#28200e", border: "#574c36",
    ansi: ["#e99a85", "#b5c78b", "#debf79", "#a0bdd4", "#c6a6c9", "#93c7ba"],
  }, {
    background: "#f5f0e4", card: "#fffcf4", panel: "#e8dfcb", foreground: "#453d2c", muted: "#75694d",
    accent: "#81601d", ink: "#ffffff", border: "#d1c3a4",
    ansi: ["#ad4934", "#51702d", "#81601d", "#3e6a94", "#88538c", "#307365"],
  }),
  palette("maquina-cereza", "Cereza", "Grafito con rojo cereza y una variante clara de rosa pálido.", {
    background: "#20171c", card: "#2e2129", panel: "#402e38", foreground: "#f7e7ee", muted: "#c0a0b0",
    accent: "#ff9dbb", ink: "#3b1424", border: "#604151",
    ansi: ["#ff9dbb", "#a8d5a8", "#edc58c", "#a2bdf2", "#d5aff0", "#94d2d5"],
  }, {
    background: "#fcf0f3", card: "#fffbfc", panel: "#f1dfe6", foreground: "#4e2d3b", muted: "#855e70",
    accent: "#b3325c", ink: "#ffffff", border: "#ddbbc9",
    ansi: ["#b3325c", "#397643", "#876013", "#4468af", "#8d4ea4", "#287780"],
  }),
];
