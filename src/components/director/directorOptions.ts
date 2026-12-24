/** The agent CLIs the director can think through, in the order they are offered */
export const CLI_AGENTS = ["claude", "codex", "opencode", "antigravity", "mistral", "pi"];

export const EFFORT_LABEL: Record<string, string> = {
  default: "Predeterminado de la CLI",
  none: "Sin razonamiento",
  off: "Sin razonamiento",
  minimal: "Mínimo",
  low: "Bajo",
  medium: "Medio",
  high: "Alto",
  xhigh: "Muy alto",
  max: "Máximo",
  ultra: "Ultra",
};

/** Agents whose CLI takes a reasoning effort, with the levels each accepts */
export const EFFORT_LEVELS: Record<string, string[]> = {
  claude: ["default", "low", "medium", "high", "xhigh", "max"],
  codex: ["default", "low", "medium", "high", "xhigh"],
  antigravity: ["default", "low", "medium", "high", "xhigh", "max"],
};
