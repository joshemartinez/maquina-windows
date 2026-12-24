/**
 * Per-agent IDE chat metadata, seed catalogs, permission modes, resume commands,
 * launch preferences, and turn activity summaries.
 */
import type {
  AgentConfigOption,
  AgentModelOption,
  AgentPermissionModeOption,
  AgentSlashCommand,
} from "./agentChatBridge";

export const IDE_CHAT_SUPPORTED_IDS = new Set([
  "claude",
  "codex",
  "antigravity",
  "opencode",
  "pi",
  "mistral",
  "gemini",
  "grok",
  "qwen",
  "kimi",
  "copilot",
  "cursor",
  "cline",
  "goose",
  "devin",
  "hermes",
  "kiro",
  "deepseek-harness",
  "kilo",
]);

const ALIASES: Record<string, string> = {
  agy: "antigravity",
  vibe: "mistral",
  "mistral-vibe": "mistral",
  "claude-code": "claude",
  opencode2: "opencode",
  "cursor-agent": "cursor",
  "kiro-cli": "kiro",
  dsh: "deepseek-harness",
};

export function normalizeIdeAgentId(idOrCommand: string): string {
  const clean = idOrCommand.trim().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
  return ALIASES[clean] ?? clean;
}

export function supportsIdeChat(idOrCommand: string): boolean {
  return IDE_CHAT_SUPPORTED_IDS.has(normalizeIdeAgentId(idOrCommand));
}

export function ideAgentDisplayName(agentId: string): string {
  const norm = normalizeIdeAgentId(agentId);
  const map: Record<string, string> = {
    claude: "Claude Code",
    codex: "Codex",
    antigravity: "Antigravity",
    opencode: "OpenCode",
    pi: "Pi",
    mistral: "Mistral Vibe",
    gemini: "Gemini CLI",
    grok: "Grok",
    qwen: "Qwen Code",
    kimi: "Kimi Code",
    copilot: "GitHub Copilot",
    cursor: "Cursor",
    cline: "Cline",
    goose: "Goose",
    devin: "Devin",
    hermes: "Hermes",
    kiro: "Kiro",
    "deepseek-harness": "DeepSeek Harness",
    kilo: "Kilo Code",
  };
  return map[norm] ?? agentId;
}

export function ideAgentShortName(agentId: string): string {
  const norm = normalizeIdeAgentId(agentId);
  const map: Record<string, string> = {
    claude: "Claude",
    codex: "Codex",
    antigravity: "Antigravity",
    opencode: "OpenCode",
    pi: "Pi",
    mistral: "Mistral",
    gemini: "Gemini",
    grok: "Grok",
    qwen: "Qwen",
    kimi: "Kimi",
    copilot: "Copilot",
    cursor: "Cursor",
    cline: "Cline",
    goose: "Goose",
    devin: "Devin",
    hermes: "Hermes",
    kiro: "Kiro",
    "deepseek-harness": "DeepSeek",
    kilo: "Kilo",
  };
  return map[norm] ?? agentId;
}

export function ideAgentCommand(agentId: string): string {
  const norm = normalizeIdeAgentId(agentId);
  const map: Record<string, string> = {
    claude: "claude",
    codex: "codex",
    antigravity: "agy",
    opencode: "opencode",
    pi: "pi",
    mistral: "vibe",
    gemini: "gemini",
    grok: "grok",
    qwen: "qwen",
    kimi: "kimi",
    copilot: "copilot",
    cursor: "cursor-agent",
    cline: "cline",
    goose: "goose",
    devin: "devin",
    hermes: "hermes",
    kiro: "kiro-cli",
    "deepseek-harness": "dsh",
    kilo: "kilo",
  };
  return map[norm] ?? norm;
}

/** Builds a shell command to continue an IDE chat session in a regular Terminal pane. */
export function buildTerminalResumeCommand(
  agentId: string,
  sessionId?: string,
  model?: string,
  effort?: string,
): string {
  const norm = normalizeIdeAgentId(agentId);
  const sid = sessionId?.trim();
  const safeModel = model && model !== "default" ? model.trim() : "";
  const safeEffort = effort && effort !== "default" ? effort.trim() : "";
  switch (norm) {
    case "claude": {
      const parts = ["claude"];
      if (sid) parts.push("--resume", sid);
      if (safeModel) parts.push("--model", safeModel);
      if (safeEffort) parts.push("--effort", safeEffort);
      return parts.join(" ");
    }
    case "codex": {
      const parts = ["codex"];
      if (sid) parts.push("resume", sid);
      if (safeModel) parts.push("-m", safeModel);
      if (safeEffort) parts.push("-c", `model_reasoning_effort=${safeEffort}`);
      return parts.join(" ");
    }
    case "opencode": {
      const parts = ["opencode"];
      if (sid) parts.push("-s", sid);
      if (safeModel) parts.push("-m", safeModel);
      return parts.join(" ");
    }
    case "antigravity": {
      const parts = ["agy"];
      if (sid) parts.push("--resume", sid);
      if (safeModel) parts.push("--model", safeModel);
      if (safeEffort) parts.push("--effort", safeEffort);
      return parts.join(" ");
    }
    case "pi": {
      const parts = ["pi"];
      if (sid) parts.push("--session", sid);
      if (safeModel) parts.push("--model", safeModel);
      if (safeEffort) parts.push("--thinking", safeEffort);
      return parts.join(" ");
    }
    case "mistral": {
      const parts = ["vibe"];
      if (sid) parts.push("--resume", sid);
      if (safeModel) parts.push("--model", safeModel);
      if (safeEffort) parts.push("--thinking", safeEffort);
      return parts.join(" ");
    }
    default:
      return ideAgentCommand(norm);
  }
}

export interface AgentLaunchPrefs {
  model?: string;
  effort?: string;
  permissionMode?: string;
  fastMode?: boolean;
  serviceTier?: string;
  mode?: string;
}

const PREFS_KEY = "maquina_ide_agent_prefs_v1";

export function loadAgentLaunchPrefs(agentId: string): AgentLaunchPrefs {
  const norm = normalizeIdeAgentId(agentId);
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    const entry = raw?.[norm];
    if (entry && typeof entry === "object") return entry as AgentLaunchPrefs;
  } catch {
    // ignore storage errors
  }
  return {};
}

export function saveAgentLaunchPrefs(agentId: string, patch: Partial<AgentLaunchPrefs>): void {
  const norm = normalizeIdeAgentId(agentId);
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    const prev = raw?.[norm] && typeof raw[norm] === "object" ? raw[norm] : {};
    raw[norm] = { ...prev, ...patch };
    localStorage.setItem(PREFS_KEY, JSON.stringify(raw));
  } catch {
    // ignore storage errors
  }
}

export function formatEffortLabel(value: string): string {
  const lower = value.trim().toLowerCase();
  const labels: Record<string, string> = {
    default: "Predeterminado",
    off: "Desactivado",
    none: "Sin razonamiento",
    minimal: "Mínimo",
    low: "Bajo",
    medium: "Medio",
    high: "Alto",
    xhigh: "Extra alto",
    max: "Máximo",
    ultra: "Ultra",
  };
  return labels[lower] ?? value;
}

export function formatEffortPill(value: string): string {
  const lower = value.trim().toLowerCase();
  const short: Record<string, string> = {
    default: "Auto",
    off: "Off",
    none: "Off",
    minimal: "Min",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
    ultra: "Ultra",
  };
  return short[lower] ?? value;
}

const own = (name: string, description: string): AgentSlashCommand => ({ name, description, argumentHint: "", group: "Maquina", trigger: "/" });

/** Commands the IDE chat answers itself, for every agent, on top of the ones each agent reports. */
export const MAQUINA_CHAT_COMMANDS: AgentSlashCommand[] = [
  own("resume", "Retoma una conversación guardada de este agente"),
  own("new", "Empieza una conversación nueva (también /clear)"),
  own("compact", "Resume el historial para liberar contexto"),
  own("model", "Cambia el modelo (/model nombre, o sin nombre para elegirlo)"),
  own("effort", "Cambia el razonamiento (/effort nivel, o sin nivel para elegirlo)"),
  own("permissions", "Cambia qué puede hacer el agente sin preguntar"),
  own("plan", "Pasa al modo Plan: solo lee y propone"),
  own("fast", "Activa o quita el modo rápido, si el modelo lo admite"),
  own("skills", "Explora las skills disponibles para el chat"),
  own("mcp", "Explora y configura los servidores MCP del chat"),
  own("status", "Agente, modelo, permisos, sesión y contexto de este chat"),
  own("context", "Cuánto contexto lleva ocupado este chat"),
  own("copy", "Copia la última respuesta"),
  own("rename", "Renombra la pestaña (/rename nombre)"),
  own("terminal", "Sigue esta conversación en Modo Terminal"),
  own("help", "Lista todos los comandos de este chat"),
];

/** Other names for the same Maquina command, as each CLI calls it. */
const MAQUINA_ALIASES: Record<string, string> = {
  clear: "new",
  sessions: "resume",
  continue: "resume",
  models: "model",
  summarize: "compact",
  cost: "context",
};

/**
 * Built-in commands that only exist in each CLI's own terminal screen (menus, sign-in, settings…). In the IDE chat they
 * open the same conversation in Modo Terminal with the command typed.
 */
const TERMINAL_ONLY: Record<string, [string, string][]> = {
  claude: [
    ["agents", "Gestiona los subagentes"],
    ["config", "Abre los ajustes de Claude Code"],
    ["memory", "Edita los archivos de memoria (CLAUDE.md)"],
    ["hooks", "Gestiona los hooks"],
    ["doctor", "Revisa la instalación de Claude Code"],
    ["usage", "Muestra el uso y los límites del plan"],
    ["login", "Inicia sesión"],
    ["logout", "Cierra la sesión"],
    ["add-dir", "Añade otra carpeta de trabajo"],
    ["export", "Exporta la conversación"],
    ["rewind", "Vuelve a un punto anterior de la conversación"],
    ["ide", "Conecta con un editor"],
    ["statusline", "Configura la línea de estado"],
    ["output-style", "Cambia el estilo de las respuestas"],
    ["theme", "Cambia el tema"],
    ["vim", "Activa o quita el modo vim"],
    ["terminal-setup", "Configura las teclas de la terminal"],
    ["release-notes", "Novedades de la versión"],
    ["feedback", "Envía comentarios"],
  ],
  codex: [
    ["hooks", "Ve y gestiona los hooks"],
    ["goal", "Fija o muestra el objetivo de una tarea larga"],
    ["fork", "Bifurca el chat actual"],
    ["diff", "Muestra el git diff"],
    ["feedback", "Envía comentarios sobre Codex"],
  ],
  opencode: [
    ["connect", "Añade un proveedor y su clave de API"],
    ["details", "Muestra u oculta los detalles de las herramientas"],
    ["editor", "Abre tu editor externo"],
    ["export", "Exporta la conversación a Markdown"],
    ["redo", "Recupera un mensaje deshecho con /undo"],
    ["themes", "Lista los temas"],
    ["thinking", "Muestra u oculta el razonamiento"],
    ["update", "Instala una versión nueva de OpenCode"],
  ],
  antigravity: [
    ["btw", "Pregunta algo aparte sin interrumpir"],
    ["config", "Editor de ajustes"],
    ["fork", "Bifurca la conversación"],
    ["hooks", "Gestiona los hooks"],
    ["agents", "Gestor de agentes y subagentes"],
    ["logout", "Cierra la sesión"],
  ],
};

/** Commands that only the agent's terminal has, minus any the agent itself says it takes in this mode. */
export function terminalOnlyCommands(agentId: string, reported: AgentSlashCommand[] = []): AgentSlashCommand[] {
  const taken = new Set(reported.map((c) => c.name));
  return (TERMINAL_ONLY[normalizeIdeAgentId(agentId)] ?? [])
    .filter(([name]) => !taken.has(name))
    .map(([name, description]) => ({ name, description, argumentHint: "", group: "Solo en la terminal", trigger: "/" }));
}

export type ChatCommandRoute =
  | { kind: "maquina"; name: string; arg: string }
  | { kind: "terminal"; name: string; text: string }
  | { kind: "agent" };

/**
 * Who answers `/name args`: Maquina itself, the agent (its own commands, skills and anything unknown) or only the
 * agent's terminal screen.
 */
export function routeChatCommand(agentId: string, input: string, reported: AgentSlashCommand[] = []): ChatCommandRoute {
  const m = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!m) return { kind: "agent" };
  const typed = m[1].toLowerCase();
  const arg = (m[2] ?? "").trim();
  const name = MAQUINA_ALIASES[typed] ?? typed;
  if (MAQUINA_CHAT_COMMANDS.some((c) => c.name === name)) return { kind: "maquina", name, arg };
  if (reported.some((c) => c.name.toLowerCase() === typed)) return { kind: "agent" };
  if (terminalOnlyCommands(agentId, reported).some((c) => c.name === typed)) return { kind: "terminal", name: typed, text: input.trim() };
  return { kind: "agent" };
}

export interface SeedAgentCatalog {
  models: AgentModelOption[];
  currentModel: string;
  options: AgentConfigOption[];
  permissionModes: AgentPermissionModeOption[];
  currentPermissionMode: string;
  slashCommands: AgentSlashCommand[];
}

export function getSeedCatalog(agentId: string): SeedAgentCatalog {
  const norm = normalizeIdeAgentId(agentId);
  const prefs = loadAgentLaunchPrefs(norm);

  if (norm === "claude") {
    const extended = ["low", "medium", "high", "xhigh", "max"];
    return {
      models: [
        { id: "default", label: "Predeterminado", description: "Opus / modelo recomendado de Claude", isDefault: true, overflow: false, effortLevels: extended, defaultEffort: "high", supportsFastMode: true, serviceTiers: [] },
        { id: "opus", label: "Opus", description: "Mejor para tareas complejas", isDefault: false, overflow: false, effortLevels: extended, defaultEffort: "high", supportsFastMode: true, serviceTiers: [] },
        { id: "sonnet", label: "Sonnet", description: "Ágil y equilibrado", isDefault: false, overflow: false, effortLevels: extended, defaultEffort: "high", supportsFastMode: true, serviceTiers: [] },
        { id: "fable", label: "Fable", description: "Máxima capacidad para tareas largas", isDefault: false, overflow: false, effortLevels: extended, defaultEffort: "high", supportsFastMode: true, serviceTiers: [] },
        { id: "haiku", label: "Haiku", description: "El más rápido", isDefault: false, overflow: false, effortLevels: [], supportsFastMode: false, serviceTiers: [] },
      ],
      currentModel: prefs.model || "default",
      options: [
        {
          id: "effort",
          label: "Esfuerzo",
          category: "thought_level",
          kind: "select",
          choices: [
            { value: "default", label: "Predeterminado" },
            { value: "low", label: "Bajo" },
            { value: "medium", label: "Medio" },
            { value: "high", label: "Alto" },
            { value: "xhigh", label: "Extra alto" },
            { value: "max", label: "Máximo" },
          ],
          currentValue: prefs.effort || "high",
        },
        {
          id: "fastMode",
          label: "Modo rápido",
          category: "toggle",
          kind: "boolean",
          choices: [
            { value: "false", label: "Desactivado" },
            { value: "true", label: "Activado" },
          ],
          currentValue: prefs.fastMode ? "true" : "false",
        },
      ],
      permissionModes: [
        { id: "ask", label: "Preguntar", description: "Pide confirmación antes de editar archivos o ejecutar comandos" },
        { id: "accept-edits", label: "Aceptar ediciones", description: "Aprueba ediciones de archivos automáticamente" },
        { id: "auto", label: "Auto", description: "Clasificador automático de Claude para acciones seguras" },
        { id: "plan", label: "Plan", description: "Modo solo lectura para planificar antes de editar" },
        { id: "full", label: "Acceso total", description: "Omite confirmaciones (YOLO)" },
      ],
      currentPermissionMode: prefs.permissionMode || "ask",
      slashCommands: [
        { name: "clear", description: "Empieza una conversación nueva", argumentHint: "", group: "Sesión", trigger: "/" },
        { name: "compact", description: "Compacta el historial", argumentHint: "", group: "Sesión", trigger: "/" },
        { name: "plan", description: "Cambia al modo Plan", argumentHint: "", group: "Sesión", trigger: "/" },
        { name: "review", description: "Revisa los cambios actuales", argumentHint: "", group: "Claude", trigger: "/" },
        { name: "init", description: "Genera CLAUDE.md", argumentHint: "", group: "Claude", trigger: "/" },
      ],
    };
  }

  if (norm === "codex") {
    const ultra = ["low", "medium", "high", "xhigh", "max", "ultra"];
    return {
      models: [
        { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", description: "Modelo principal rápido para código", isDefault: true, overflow: false, effortLevels: ultra, defaultEffort: "medium", supportsFastMode: true, serviceTiers: [{ value: "priority", label: "Fast", description: "2x velocidad" }] },
        { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", description: "Máxima capacidad para tareas complejas", isDefault: false, overflow: false, effortLevels: ultra, defaultEffort: "high", supportsFastMode: true, serviceTiers: [{ value: "priority", label: "Fast", description: "2x velocidad" }] },
      ],
      currentModel: prefs.model || "gpt-6.2-sol",
      options: [
        {
          id: "effort",
          label: "Razonamiento",
          category: "thought_level",
          kind: "select",
          choices: [
            { value: "default", label: "Predeterminado" },
            { value: "low", label: "Bajo" },
            { value: "medium", label: "Medio" },
            { value: "high", label: "Alto" },
            { value: "xhigh", label: "Extra alto" },
            { value: "max", label: "Máximo" },
            { value: "ultra", label: "Ultra" },
          ],
          currentValue: prefs.effort || "medium",
        },
      ],
      permissionModes: [
        { id: "ask", label: "Preguntar", description: "Pide aprobación para comandos y cambios de archivos" },
        { id: "accept-edits", label: "Aceptar ediciones", description: "Permite escribir en el workspace y pregunta para comandos" },
        { id: "auto", label: "Auto", description: "Revisión automática de acciones rutinarias" },
        { id: "full", label: "Acceso total", description: "Sin sandbox ni aprobaciones" },
      ],
      currentPermissionMode: prefs.permissionMode || "accept-edits",
      slashCommands: [
        { name: "clear", description: "Empieza un hilo nuevo", argumentHint: "", group: "Sesión", trigger: "/" },
        { name: "compact", description: "Compacta el contexto", argumentHint: "", group: "Sesión", trigger: "/" },
        { name: "review", description: "Revisa los cambios del repositorio", argumentHint: "", group: "Codex", trigger: "/" },
        { name: "plan", description: "Planifica antes de editar", argumentHint: "", group: "Codex", trigger: "/" },
        { name: "init", description: "Crea AGENTS.md", argumentHint: "", group: "Codex", trigger: "/" },
      ],
    };
  }

  if (norm === "antigravity") {
    return {
      models: [
        { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, overflow: false, effortLevels: ["low", "medium", "high", "xhigh"], supportsFastMode: false, serviceTiers: [] },
        { id: "gemini-4-carbon", label: "Gemini 4 Carbon", isDefault: false, overflow: false, effortLevels: ["low", "medium", "high"], supportsFastMode: false, serviceTiers: [] },
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: false, overflow: false, effortLevels: ["low", "medium", "high"], supportsFastMode: false, serviceTiers: [] },
        { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", isDefault: false, overflow: false, effortLevels: ["low", "medium", "high"], supportsFastMode: false, serviceTiers: [] },
      ],
      currentModel: prefs.model || "gemini-4-neon",
      options: [
        {
          id: "thought_level",
          label: "Pensamiento",
          category: "thought_level",
          kind: "select",
          choices: [
            { value: "low", label: "Bajo" },
            { value: "medium", label: "Medio" },
            { value: "high", label: "Alto" },
            { value: "xhigh", label: "Extra alto" },
          ],
          currentValue: prefs.effort || "high",
        },
      ],
      permissionModes: [
        { id: "ask", label: "Preguntar", description: "Pregunta antes de editar o ejecutar comandos" },
        { id: "accept-edits", label: "Aceptar ediciones", description: "Aprueba ediciones en el workspace" },
        { id: "auto", label: "Auto", description: "Aprueba acciones seguras automáticamente" },
        { id: "plan", label: "Plan", description: "Modo planificación" },
        { id: "full", label: "Acceso total", description: "Aprueba todas las solicitudes" },
      ],
      currentPermissionMode: prefs.permissionMode || "ask",
      slashCommands: [
        { name: "clear", description: "Nueva conversación", argumentHint: "", group: "Sesión", trigger: "/" },
        { name: "compact", description: "Compacta el historial", argumentHint: "", group: "Sesión", trigger: "/" },
        { name: "plan", description: "Cambia a modo Plan", argumentHint: "", group: "Antigravity", trigger: "/" },
      ],
    };
  }

  return {
    models: [],
    currentModel: prefs.model || "default",
    options: [],
    permissionModes: [
      { id: "ask", label: "Preguntar", description: "Pregunta antes de editar o ejecutar comandos" },
      { id: "accept-edits", label: "Aceptar ediciones", description: "Aprueba ediciones en el workspace" },
      { id: "full", label: "Acceso total", description: "Aprueba todas las herramientas" },
    ],
    currentPermissionMode: prefs.permissionMode || "ask",
    slashCommands: [
      { name: "clear", description: "Nueva conversación", argumentHint: "", group: "Sesión", trigger: "/" },
      { name: "compact", description: "Compacta el historial", argumentHint: "", group: "Sesión", trigger: "/" },
    ],
  };
}

export interface ActivitySummaryItem {
  kind: "thinking" | "tool" | "text";
  toolKind?: string;
  status?: "running" | "completed" | "failed";
}

/**
 * Summarizes a batch of tool calls into one short line, e.g.
 * "Buscó en la web 1 vez, ejecutó 4 comandos y editó 2 archivos · 1 fallido".
 */
export function summarizeTurnActivity(items: ActivitySummaryItem[]): { summary: string; failedCount: number; runningCount: number } {
  let web = 0;
  let commands = 0;
  let edits = 0;
  let reads = 0;
  let searches = 0;
  let other = 0;
  let failed = 0;
  let running = 0;
  let thought = false;

  for (const item of items) {
    if (item.kind === "thinking") {
      thought = true;
      continue;
    }
    if (item.kind !== "tool") continue;
    if (item.status === "failed") failed++;
    if (item.status === "running") running++;
    switch (item.toolKind) {
      case "web": web++; break;
      case "command": commands++; break;
      case "edit": edits++; break;
      case "read": reads++; break;
      case "search": searches++; break;
      default: other++; break;
    }
  }

  const parts: string[] = [];
  if (web > 0) parts.push(web === 1 ? "buscó en la web 1 vez" : `buscó en la web ${web} veces`);
  if (searches > 0) parts.push(searches === 1 ? "hizo 1 búsqueda" : `hizo ${searches} búsquedas`);
  if (reads > 0) parts.push(reads === 1 ? "leyó 1 archivo" : `leyó ${reads} archivos`);
  if (commands > 0) parts.push(commands === 1 ? "ejecutó 1 comando" : `ejecutó ${commands} comandos`);
  if (edits > 0) parts.push(edits === 1 ? "editó 1 archivo" : `editó ${edits} archivos`);
  if (other > 0) parts.push(other === 1 ? "usó 1 herramienta" : `usó ${other} herramientas`);

  if (parts.length === 0) {
    return {
      summary: thought ? "Razonamiento" : "Actividad",
      failedCount: failed,
      runningCount: running,
    };
  }

  let joined: string;
  if (parts.length === 1) {
    joined = parts[0];
  } else {
    joined = `${parts.slice(0, -1).join(", ")} y ${parts[parts.length - 1]}`;
  }
  const capitalized = joined.charAt(0).toUpperCase() + joined.slice(1);
  return {
    summary: capitalized,
    failedCount: failed,
    runningCount: running,
  };
}

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "web"]);

/**
 * True when the turn invoked at least one tool capable of writing/mutating files on disk
 * (edit, command, mcp, agent, other). Pure Q&A or read-only inspection turns return false.
 */
export function turnMayHaveModifiedFiles(items: ActivitySummaryItem[]): boolean {
  return items.some((it) => it.kind === "tool" && !READ_ONLY_TOOL_KINDS.has(it.toolKind || "other"));
}

/** Maps git `--name-status` single-letter codes (`A`, `M`, `D`) into AgentFileChange status labels. */
export function snapshotStatusToFileStatus(status: string): "added" | "modified" | "deleted" {
  const code = status.trim().toUpperCase();
  if (code.startsWith("A")) return "added";
  if (code.startsWith("D")) return "deleted";
  return "modified";
}

/** Normalizes an absolute or relative path into a clean workspace-relative POSIX path for deduplication. */
export function normalizeChangedFilePath(rawPath: string, cwd?: string): string {
  const clean = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cwd) return clean;
  const root = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!root) return clean;
  const prefix = `${root}/`;
  if (clean.toLowerCase().startsWith(prefix.toLowerCase())) {
    return clean.slice(prefix.length);
  }
  return clean;
}

/** Splits a multi-file `git diff --no-color` output into a map keyed by normalized relative path. */
export function splitTurnDiffByFile(unifiedDiff: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!unifiedDiff.trim()) return out;

  const unquote = (s: string) => {
    const trimmed = s.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    return trimmed;
  };

  const chunks = unifiedDiff.split(/^diff --git /m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const nl = chunk.indexOf("\n");
    const header = nl >= 0 ? chunk.slice(0, nl) : chunk;
    const body = nl >= 0 ? chunk.slice(nl + 1) : "";

    let filePath = "";
    const plusMatch = /^\+\+\+\s+(.+)$/m.exec(body);
    if (plusMatch) {
      const target = unquote(plusMatch[1]);
      if (target !== "/dev/null") {
        filePath = target.startsWith("b/") ? target.slice(2) : target;
      }
    }
    if (!filePath) {
      const minusMatch = /^---\s+(.+)$/m.exec(body);
      if (minusMatch) {
        const src = unquote(minusMatch[1]);
        if (src !== "/dev/null") {
          filePath = src.startsWith("a/") ? src.slice(2) : src;
        }
      }
    }
    if (!filePath) {
      const quoted = /^"a\/(.+?)"\s+"b\/(.+?)"/.exec(header);
      if (quoted) {
        filePath = quoted[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      } else {
        const plain = /^a\/(.+?)\s+b\/(.+)$/.exec(header);
        if (plain) filePath = plain[2];
      }
    }
    if (filePath) {
      out[filePath.replace(/\\/g, "/")] = body.trimEnd();
    }
  }
  return out;
}

/** Merges file changes while deduplicating absolute Windows paths and repo-relative git paths. */
export function mergeTurnFileChanges<T extends { path: string; diff?: string }>(
  existing: T[],
  incoming: T[],
  cwd?: string,
): T[] {
  if (!incoming.length) return existing;
  const map = new Map<string, T>();
  const add = (entry: T) => {
    const rel = normalizeChangedFilePath(entry.path, cwd);
    const key = rel.toLowerCase();
    const prev = map.get(key);
    map.set(key, {
      ...entry,
      path: rel,
      diff: entry.diff || prev?.diff,
    });
  };
  for (const f of existing) add(f);
  for (const f of incoming) add(f);
  return Array.from(map.values());
}
