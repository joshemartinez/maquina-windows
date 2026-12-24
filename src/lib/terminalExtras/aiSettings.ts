/**
 * Preferences and prompt builders for the terminal's AI helpers:
 * failure detection/fixing ("Por qué falló") and `# request` natural-language commands.
 * Pure TypeScript so it runs and is unit-tested in Node without React or Tauri.
 */

export type TerminalAiMode = "auto" | "cli" | "api";
export type TerminalAiCliChoice = "auto" | SupportedTerminalCli;
/** A reasoning level as the CLI names it ("low", "xhigh", "max", "ultra"…) or "default"; each CLI and model has its own. */
export type TerminalAiEffort = string;
export type TerminalAiLanguage = "auto" | "es" | "en" | "zh";
export type UiLang = "es" | "en" | "zh";

export interface TerminalAiSettings {
  /** Show the floating pill when the last command exits non-zero. */
  showFailedBadge: boolean;
  /** Show the "Arreglar" button inside a failed command block's toolbar. */
  showBlockFixButton: boolean;
  /** Open the explanation card automatically right after a command fails. */
  autoExplainOnError: boolean;
  /** Translate `# sentence` at the prompt into a shell command on Enter. */
  enableNaturalCommands: boolean;
  /** Routing mode: API with CLI fallback, CLI only, or API provider. */
  mode: TerminalAiMode;
  /** Preferred CLI agent when using CLI mode or CLI fallback. */
  cliAgent: TerminalAiCliChoice;
  /** CLI model id (`"default"` lets the CLI choose its own default). */
  cliModel: string;
  /** Reasoning effort forwarded to the CLI; the levels on offer come from the CLI and model (ai_cli_efforts). */
  cliEffort: TerminalAiEffort;
  /** Specific API provider id, or `""` to inherit Ajustes -> IA's default provider. */
  apiProvider: string;
  /** Specific API model id, or `""` to inherit that provider's configured model. */
  apiModel: string;
  /** In `"api"` mode, fall back to an installed CLI if the API cannot answer. */
  fallbackToCli: boolean;
  /** Number of trailing output lines included when explaining a failed command. */
  contextLines: number;
  /** Language the AI writes explanations in (`"auto"` follows Maquina's UI language). */
  responseLanguage: TerminalAiLanguage;
  /** Extra instructions appended to terminal AI prompts. */
  customInstructions: string;
}

/** Every CLI the backend can ask (ai_cli_chat), in the order "Automático" tries them. Mistral Vibe's id is "mistral",
 *  as in the terminal launcher. */
export const CLI_PRIORITY = ["claude", "codex", "opencode", "antigravity", "mistral", "pi"] as const;
export type SupportedTerminalCli = (typeof CLI_PRIORITY)[number];

export const CLI_LABELS: Record<SupportedTerminalCli, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  mistral: "Mistral Vibe",
  pi: "Pi",
};

export const CONTEXT_LINE_PRESETS = [60, 120, 250, 400] as const;

export const DEFAULT_TERMINAL_AI_SETTINGS: TerminalAiSettings = {
  showFailedBadge: true,
  showBlockFixButton: true,
  autoExplainOnError: false,
  enableNaturalCommands: true,
  mode: "auto",
  cliAgent: "auto",
  cliModel: "default",
  cliEffort: "low",
  apiProvider: "",
  apiModel: "",
  fallbackToCli: true,
  contextLines: 120,
  responseLanguage: "auto",
  customInstructions: "",
};

const MODES: readonly TerminalAiMode[] = ["auto", "cli", "api"];
const CLI_CHOICES: readonly TerminalAiCliChoice[] = ["auto", ...CLI_PRIORITY];
/** Any plain level name: the list itself depends on the CLI and model, and is checked again before each call. */
const EFFORT_PATTERN = /^[a-z0-9_-]{1,24}$/;
const LANGS: readonly TerminalAiLanguage[] = ["auto", "es", "en", "zh"];

export function normalizeTerminalAiSettings(value: unknown): TerminalAiSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...DEFAULT_TERMINAL_AI_SETTINGS };
  }
  const raw = value as Partial<TerminalAiSettings>;
  const linesNum = typeof raw.contextLines === "number" && Number.isFinite(raw.contextLines)
    ? Math.round(raw.contextLines)
    : DEFAULT_TERMINAL_AI_SETTINGS.contextLines;
  return {
    showFailedBadge: raw.showFailedBadge !== false,
    showBlockFixButton: raw.showBlockFixButton !== false,
    autoExplainOnError: raw.autoExplainOnError === true,
    enableNaturalCommands: raw.enableNaturalCommands !== false,
    mode: MODES.includes(raw.mode as TerminalAiMode) ? (raw.mode as TerminalAiMode) : DEFAULT_TERMINAL_AI_SETTINGS.mode,
    cliAgent: CLI_CHOICES.includes(raw.cliAgent as TerminalAiCliChoice) ? (raw.cliAgent as TerminalAiCliChoice) : DEFAULT_TERMINAL_AI_SETTINGS.cliAgent,
    cliModel: typeof raw.cliModel === "string" && raw.cliModel.trim() ? raw.cliModel.trim().slice(0, 160) : "default",
    cliEffort: typeof raw.cliEffort === "string" && EFFORT_PATTERN.test(raw.cliEffort.trim()) ? raw.cliEffort.trim() : DEFAULT_TERMINAL_AI_SETTINGS.cliEffort,
    apiProvider: typeof raw.apiProvider === "string" ? raw.apiProvider.trim().slice(0, 120) : "",
    apiModel: typeof raw.apiModel === "string" ? raw.apiModel.trim().slice(0, 200) : "",
    fallbackToCli: raw.fallbackToCli !== false,
    contextLines: Math.min(500, Math.max(20, linesNum)),
    responseLanguage: LANGS.includes(raw.responseLanguage as TerminalAiLanguage) ? (raw.responseLanguage as TerminalAiLanguage) : DEFAULT_TERMINAL_AI_SETTINGS.responseLanguage,
    customInstructions: typeof raw.customInstructions === "string" ? raw.customInstructions.slice(0, 1500) : "",
  };
}

/**
 * The level to use with a CLI/model that offers `levels` ("default" first): the chosen one when it is there, else the
 * nearest weaker one the CLI knows, else its default. Keeps a choice of "ultra" from reaching a model without it.
 */
export function effortFor(levels: readonly string[], chosen: string): string {
  if (levels.includes(chosen)) return chosen;
  const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
  const rank = order.indexOf(chosen);
  if (rank >= 0) {
    for (let i = rank - 1; i >= 0; i--) if (levels.includes(order[i])) return order[i];
  }
  return levels.includes("default") ? "default" : levels[0] ?? "default";
}

export function resolveCliAgent<T extends { id: string; installed: boolean }>(
  choice: TerminalAiCliChoice,
  agents: readonly T[]
): T | null {
  if (choice !== "auto") {
    return agents.find((a) => a.id === choice && a.installed) ?? null;
  }
  for (const id of CLI_PRIORITY) {
    const hit = agents.find((a) => a.id === id && a.installed);
    if (hit) return hit;
  }
  return null;
}

export function effectiveContextCharLimit(lines: number): number {
  return Math.min(24_000, Math.max(3_000, Math.round(lines * 70)));
}

export function effectiveResponseLanguage(setting: TerminalAiLanguage, uiLang: UiLang): UiLang {
  return setting === "auto" ? uiLang : setting;
}

export function shellDisplayName(shell: string): string {
  const name = shell.toLowerCase();
  if (name.includes("wsl")) return "bash en WSL (Linux)";
  if (name.includes("bash")) return "Git Bash (bash en Windows)";
  if (name.includes("cmd")) return "cmd.exe de Windows";
  if (name.includes("pwsh")) return "PowerShell 7 en Windows";
  return "Windows PowerShell";
}

export function buildExplainPrompts(
  command: string,
  output: string,
  exitCode: number | null,
  ctx: { shell: string; cwd: string },
  settings: TerminalAiSettings,
  uiLang: UiLang
): { system: string; prompt: string } {
  const lang = effectiveResponseLanguage(settings.responseLanguage, uiLang);
  const lines = Math.min(500, Math.max(20, settings.contextLines));
  const tail = output.split("\n").slice(-lines).join("\n").slice(-effectiveContextCharLimit(lines));
  const extra = settings.customInstructions.trim();

  if (lang === "en") {
    const system = "You are a terminal expert. Reply in English, briefly and concretely, only with valid JSON.";
    const parts = [
      `This command failed in ${shellDisplayName(ctx.shell)}, in folder ${ctx.cwd || "(unknown)"}, with exit code ${exitCode ?? "unknown"}.`,
      `Command:\n${command}`,
      `Output (tail):\n${tail || "(no output)"}`,
      'Reply only with this JSON: {"explicacion": "why it failed, in 1-3 sentences", "comando": "the fixed command for that same shell, or empty string if none"}.',
      "The command must be ready to paste as-is; do not invent paths that do not appear.",
    ];
    if (extra) parts.push(`User instructions:\n${extra}`);
    return { system, prompt: parts.join("\n\n") };
  }

  if (lang === "zh") {
    const system = "你是终端专家。请用简体中文简短、具体地回答，并且只返回合法的 JSON。";
    const parts = [
      `该命令在 ${shellDisplayName(ctx.shell)} 中执行失败，文件夹为 ${ctx.cwd || "（未知）"}，退出码为 ${exitCode ?? "未知"}。`,
      `命令：\n${command}`,
      `输出（末尾）：\n${tail || "（无输出）"}`,
      '请只返回以下 JSON：{"explicacion": "用 1-3 句话说明失败原因", "comando": "适用于同一 shell 的修正命令；如果没有则留空字符串"}。',
      "命令必须可直接粘贴运行；不要编造未出现的路径。",
    ];
    if (extra) parts.push(`用户附加要求：\n${extra}`);
    return { system, prompt: parts.join("\n\n") };
  }

  const system = "Eres un experto en terminales. Respondes en español, breve y concreto, solo con JSON válido.";
  const parts = [
    `Este comando falló en ${shellDisplayName(ctx.shell)}, en la carpeta ${ctx.cwd || "(desconocida)"}, con código ${exitCode ?? "desconocido"}.`,
    `Comando:\n${command}`,
    `Salida (final):\n${tail || "(sin salida)"}`,
    'Responde solo con este JSON: {"explicacion": "por qué falló, en 1-3 frases", "comando": "el comando corregido para ese mismo shell, o cadena vacía si no hay uno"}.',
    "El comando debe poder pegarse tal cual; no inventes rutas que no aparezcan.",
  ];
  if (extra) parts.push(`Instrucciones adicionales del usuario:\n${extra}`);
  return { system, prompt: parts.join("\n\n") };
}

export function buildNaturalCommandPrompts(
  request: string,
  ctx: { shell: string; cwd: string },
  settings: TerminalAiSettings,
  uiLang: UiLang
): { system: string; prompt: string } {
  const lang = effectiveResponseLanguage(settings.responseLanguage, uiLang);
  const extra = settings.customInstructions.trim();

  if (lang === "en") {
    const system = "You translate requests into a single terminal command. Reply only with valid JSON.";
    const parts = [
      `Shell: ${shellDisplayName(ctx.shell)}. Current folder: ${ctx.cwd || "(unknown)"}.`,
      `Request: ${request}`,
      'Reply only with: {"comando": "the command (one line; chain with ; or && if needed)", "explicacion": "what it does in one sentence in English; warn if it deletes or changes something"}.',
    ];
    if (extra) parts.push(`User instructions:\n${extra}`);
    return { system, prompt: parts.join("\n") };
  }

  if (lang === "zh") {
    const system = "你将自然语言请求翻译为单行终端命令。请只返回合法的 JSON。";
    const parts = [
      `Shell：${shellDisplayName(ctx.shell)}。当前文件夹：${ctx.cwd || "（未知）"}。`,
      `请求：${request}`,
      '请只返回：{"comando": "单行命令（需要时用 ; 或 && 连接）", "explicacion": "用一句简体中文说明它的作用；如果会删除或修改内容请提示"}。',
    ];
    if (extra) parts.push(`用户附加要求：\n${extra}`);
    return { system, prompt: parts.join("\n") };
  }

  const system = "Traduces peticiones a un único comando de terminal. Respondes solo con JSON válido.";
  const parts = [
    `Shell: ${shellDisplayName(ctx.shell)}. Carpeta actual: ${ctx.cwd || "(desconocida)"}.`,
    `Petición: ${request}`,
    'Responde solo con: {"comando": "el comando (una línea; encadena con ; o && si hace falta)", "explicacion": "qué hace, en una frase; avisa si borra o cambia algo"}.',
  ];
  if (extra) parts.push(`Instrucciones adicionales del usuario:\n${extra}`);
  return { system, prompt: parts.join("\n") };
}
