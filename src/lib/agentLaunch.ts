/**
 * Pure helpers the director uses to start agent CLIs on the board: the exact command line for each agent (model, effort,
 * permissions, first task), a forgiving model finder and the layout maths. No stores or Tauri in here, so it can be tested.
 */

export type Autonomy = "ask" | "edits" | "full";

export const AUTONOMY_LABEL: Record<Autonomy, string> = {
  ask: "pide permiso para todo",
  edits: "edita sin preguntar, pide permiso para comandos",
  full: "SIN PEDIR PERMISOS (edita y ejecuta lo que quiera)",
};

/** Agents the director can start, with the command that opens each in a terminal */
export const LAUNCHABLE: Record<string, { command: string; label: string }> = {
  claude: { command: "claude", label: "Claude Code" },
  codex: { command: "codex", label: "Codex" },
  opencode: { command: "opencode", label: "OpenCode" },
  antigravity: { command: "agy", label: "Antigravity" },
  grok: { command: "grok", label: "Grok" },
  pi: { command: "pi", label: "Pi" },
};

/** PowerShell single-quoted literal: nothing inside is expanded, only ' needs doubling */
export function psq(text: string): string {
  const flat = text.replace(/\r?\n+/g, " ").replace(/"/g, "'").trim();
  return `'${flat.replace(/'/g, "''")}'`;
}

const SAFE_VALUE = /^[\w.:/#@+-]+$/;

const EFFORT_WORDS: Record<string, string> = {
  bajo: "low",
  baja: "low",
  low: "low",
  medio: "medium",
  media: "medium",
  medium: "medium",
  alto: "high",
  alta: "high",
  high: "high",
  "muy alto": "xhigh",
  xhigh: "xhigh",
  maximo: "max",
  máximo: "max",
  max: "max",
  ultra: "ultra",
  minimo: "minimal",
  mínimo: "minimal",
  minimal: "minimal",
  ninguno: "none",
  none: "none",
};

/** "alto", "High", "máximo"… → none | minimal | low | medium | high | xhigh | max | ultra (or "" for the CLI's default) */
export function normalizeEffort(raw: string | undefined): string {
  const key = (raw ?? "").trim().toLowerCase();
  if (!key || key === "default" || key === "predeterminado") return "";
  const v = EFFORT_WORDS[key];
  if (!v) throw new Error(`Esfuerzo no válido: «${raw}». Usa low, medium, high, xhigh, max o ultra (según el modelo)`);
  return v;
}

export function normalizeAutonomy(raw: string | undefined): Autonomy {
  const k = (raw ?? "").trim().toLowerCase();
  if (k === "full" || k === "total" || k === "todo") return "full";
  if (k === "ask" || k === "preguntar") return "ask";
  return "edits";
}

export interface AgentCommand {
  command: string;
  /** For agents that cannot take the first task on the command line: it has to be typed in once they are up */
  typeLater?: string;
  /** Things worth telling the user/model about how this agent was started */
  notes: string[];
}

function safe(value: string, what: string): string {
  if (!SAFE_VALUE.test(value)) throw new Error(`${what} no válido: «${value}»`);
  return value;
}

/**
 * The line to type in a PowerShell terminal to start `agent` with a model, a reasoning effort and a level of
 * autonomy, and its first task. `prompt` is kept short on purpose (the director writes the long task to a file and
 * points the agent at it), so it never has to survive quoting or length limits.
 */
export function buildAgentCommand(spec: { agent: string; model?: string; effort?: string; autonomy?: Autonomy; persona?: string; prompt: string }): AgentCommand {
  const known = LAUNCHABLE[spec.agent];
  if (!known) throw new Error(`Agente no válido: «${spec.agent}». Usa ${Object.keys(LAUNCHABLE).join(", ")}`);
  const model = spec.model && spec.model !== "default" ? safe(spec.model.trim(), "Modelo") : "";
  const effort = normalizeEffort(spec.effort);
  const autonomy = spec.autonomy ?? "edits";
  const persona = spec.persona ? safe(spec.persona.trim().replace(/^@/, ""), "Agente") : "";
  const notes: string[] = [];
  const parts: string[] = [known.command];
  const prompt = psq(spec.prompt);

  switch (spec.agent) {
    case "claude": {
      if (model) parts.push("--model", model);
      if (effort) parts.push("--effort", effort);
      if (persona) parts.push("--agent", persona);
      if (autonomy === "edits") parts.push("--permission-mode", "acceptEdits");
      if (autonomy === "full") parts.push("--dangerously-skip-permissions");
      parts.push(prompt);
      return { command: parts.join(" "), notes };
    }
    case "codex": {
      if (persona) notes.push("Codex no admite elegir un agente por línea de comandos: se ignoró");
      if (model) parts.push("-m", model);
      if (effort) parts.push("-c", `model_reasoning_effort=${effort}`);
      if (autonomy === "edits") parts.push("-s", "workspace-write", "-a", "on-request");
      if (autonomy === "full") parts.push("-s", "workspace-write", "-a", "never");
      parts.push(prompt);
      return { command: parts.join(" "), notes };
    }
    case "opencode": {
      if (effort) notes.push("OpenCode no tiene ajuste de esfuerzo: se ignoró");
      if (model) {
        // only `opencode run` accepts a model; it works on the task and exits when it is done
        const run = ["opencode", "run", "-m", model];
        if (persona) run.push("--agent", persona);
        if (autonomy === "full") run.push("--auto");
        run.push(prompt);
        notes.push("OpenCode con modelo se lanza con «opencode run»: trabaja la tarea y termina");
        return { command: run.join(" "), notes };
      }
      if (persona) notes.push("OpenCode solo acepta un agente cuando se lanza con modelo (opencode run): se ignoró");
      if (autonomy === "full") parts.push("--auto");
      parts.push("--prompt", prompt);
      return { command: parts.join(" "), notes };
    }
    case "antigravity": {
      if (model) parts.push("--model", model);
      if (effort) parts.push("--effort", effort);
      if (persona) parts.push("--agent", persona);
      if (autonomy === "edits") parts.push("--mode", "accept-edits");
      if (autonomy === "full") parts.push("--dangerously-skip-permissions");
      parts.push("-i", prompt);
      return { command: parts.join(" "), notes };
    }
    default:
      if (model || effort) notes.push(`${known.label} no admite modelo ni esfuerzo desde la línea de comandos: se ignoraron`);
      return { command: known.command, typeLater: spec.prompt, notes };
  }
}

/** Compares the numbers inside two ids (5-1 is newer than 5); 0 when there are none to compare */
function compareVersions(a: string, b: string): number {
  const va = (a.match(/\d+/g) ?? []).filter((n) => n.length < 8).map(Number);
  const vb = (b.match(/\d+/g) ?? []).filter((n) => n.length < 8).map(Number);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (va[i] ?? -1) - (vb[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** "deepseek v4flash" → ["deepseek", "v", "4", "flash"]: letters and digits apart, so "v4flash" still finds "v4.1-flash" */
function tokens(query: string): string[] {
  // "5.5" stays one piece ("55"): otherwise it would also find version 5
  return (query.toLowerCase().match(/[a-z]+|\d+(?:[. -]\d+)*/g) ?? []).map((t) => t.replace(/\D/g, "") || t).filter(Boolean);
}

/** Models whose id or name contain every piece of the query, in any spelling, the shortest (most exact) first */
export function matchModels<T extends { id: string; name?: string }>(models: T[], query: string, limit = 12): T[] {
  const parts = tokens(query);
  if (!parts.length) return models.slice(0, limit);
  // "opus 5.5" names a version: the closest spelling wins. "fable" does not: then the newest one does.
  const wantsVersion = /\d/.test(query);
  return models
    .filter((m) => {
      const hay = norm(`${m.id} ${m.name ?? ""}`);
      return parts.every((p) => hay.includes(p));
    })
    .sort((a, b) => (wantsVersion ? a.id.length - b.id.length : compareVersions(b.id, a.id) || a.id.length - b.id.length))
    .slice(0, limit);
}

export function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "tarea";
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Splits `area` into `count` windows laid out in a row, a column or a grid, with `gap` between them */
export function layoutBoxes(count: number, area: Box, mode: "row" | "column" | "grid", gap = 16): Box[] {
  if (count <= 0) return [];
  const snap = (v: number) => Math.round(v / 10) * 10;
  const cols = mode === "row" ? count : mode === "column" ? 1 : Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const w = (area.width - gap * (cols - 1)) / cols;
  const h = (area.height - gap * (rows - 1)) / rows;
  return Array.from({ length: count }, (_, i) => ({
    x: snap(area.x + (i % cols) * (w + gap)),
    y: snap(area.y + Math.floor(i / cols) * (h + gap)),
    width: snap(w),
    height: snap(h),
  }));
}

const ESC = String.fromCharCode(27);

/** Names a model can use for keys, and what a terminal receives for each */
const KEYS: Record<string, string> = {
  enter: "\r",
  return: "\r",
  esc: ESC,
  escape: ESC,
  tab: "\t",
  space: " ",
  backspace: String.fromCharCode(127),
  up: `${ESC}[A`,
  down: `${ESC}[B`,
  right: `${ESC}[C`,
  left: `${ESC}[D`,
  "ctrl+c": String.fromCharCode(3),
  "ctrl+d": String.fromCharCode(4),
};

/** ["down","enter"] → what to type into the terminal. A single character (y, n, 1…) is sent as it is. */
export function keySequence(keys: string[]): string {
  return keys
    .map((k) => {
      const name = k.trim().toLowerCase();
      if (KEYS[name]) return KEYS[name];
      if (k.length === 1) return k;
      throw new Error(`Tecla no válida: «${k}». Usa ${Object.keys(KEYS).join(", ")} o un solo carácter`);
    })
    .join("");
}

/**
 * Looks at what an agent printed and, when it is asking "do you trust this folder?", says which keys answer yes. The
 * highlighted option is marked with ❯ (or ›): when that one is the "no", one step down gets to the "yes".
 */
export function trustAnswer(screen: string): string[] | null {
  if (!/trust (this|the|these)\s*(folder|directory|files|workspace)|do you trust|confiar en esta carpeta/i.test(screen)) return null;
  const marked = screen
    .split("\n")
    .filter((l) => /[❯›>]\s*\S/.test(l))
    .pop();
  if (marked && /no,|exit|cancel|don.?t|salir|no\b/i.test(marked) && !/yes/i.test(marked)) return ["down", "enter"];
  return ["enter"];
}
