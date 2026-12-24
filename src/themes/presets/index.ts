import { DEFAULT_THEME_ID, type Theme } from "../types";
import { caffeine } from "./caffeine";
import { cristal } from "./cristal";
import { amatistaNegra } from "./amatista-negra";
import { catppuccin } from "./catppuccin";
import { claude } from "./claude";
import { dracula } from "./dracula";
import { everforest } from "./everforest";
import { gruvbox } from "./gruvbox";
import { kanagawa } from "./kanagawa";
import { kanagawaDragon } from "./kanagawa-dragon";
import { nord } from "./nord";
import { oledBlack } from "./oled-black";
import { rosePine } from "./rose-pine";
import { sage } from "./sage";
import { taller } from "./taller";
import { solarized } from "./solarized";
import { maquinaDefault } from "./maquina-default";
import { tide } from "./tide";
import { tokyoNight } from "./tokyo-night";
import { xcode } from "./xcode";
import { maquinaPalettes } from "./maquina-palettes";
import { cyberpunkPalettes } from "./cyberpunk-palettes";

const BUILTIN: Theme[] = [
  cristal,
  amatistaNegra,
  ...cyberpunkPalettes,
  ...maquinaPalettes,
  maquinaDefault,
  oledBlack,
  xcode,
  claude,
  kanagawa,
  kanagawaDragon,
  tokyoNight,
  catppuccin,
  rosePine,
  everforest,
  nord,
  gruvbox,
  dracula,
  solarized,
  tide,
  sage,
  caffeine,
  taller,
];

const BY_ID = new Map<string, Theme>(BUILTIN.map((t) => [t.id, t]));

export function listBuiltinThemes(): Theme[] {
  return BUILTIN;
}

export function getBuiltinTheme(id: string): Theme | undefined {
  return BY_ID.get(id);
}

export function getDefaultTheme(): Theme {
  return BY_ID.get(DEFAULT_THEME_ID) ?? BUILTIN[0];
}
