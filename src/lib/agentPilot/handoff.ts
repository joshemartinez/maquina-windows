/**
 * Passing a task from one agent to another (out of quota, stuck, or a second opinion): the brief the new agent gets,
 * and recognising an agent that ran out of quota. Pure, tested in Node.
 */

export interface HandoffInput {
  fromName: string;
  toName: string;
  cwd: string;
  branch?: string;
  /** The last lines the first agent had on screen */
  screen: string[];
  /** What its turns changed, newest first: "src/a.ts (+12 −3)" */
  changedFiles: string[];
  /** `git diff --stat` style summary of uncommitted work, if any */
  diffStat?: string;
  /** Tasks still waiting in its queue */
  queued: string[];
  /** What the user adds by hand */
  note?: string;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** Screen lines without the agent's frame (box drawing, prompts, empty rows), at most `max`. */
export function cleanScreen(lines: string[], max = 60): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.replace(CONTROL, "").replace(/[│┃║╭╮╰╯─━═┌┐└┘├┤┬┴┼▌▐█▀▄]+/g, " ").replace(/\s+$/, "");
    if (!line.trim()) { if (out.length && out[out.length - 1] !== "") out.push(""); continue; }
    if (/^\s*[>›❯]\s*$/.test(line)) continue;
    out.push(line.replace(/^\s{2,}/, "  "));
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out.slice(-max);
}

export function buildHandoffBrief(input: HandoffInput): string {
  const screen = cleanScreen(input.screen);
  const parts = [
    `Continúas un trabajo que empezó ${input.fromName} en esta misma carpeta (${input.cwd}${input.branch ? `, rama ${input.branch}` : ""}). ${input.fromName} no puede seguir, así que ahora te toca a ti.`,
    input.note?.trim() ? `Lo que pide el usuario:\n${input.note.trim()}` : "",
    input.changedFiles.length ? `Archivos que ya cambió (revisa el estado actual antes de tocar nada):\n${input.changedFiles.slice(0, 40).map((f) => `- ${f}`).join("\n")}` : "",
    input.diffStat?.trim() ? `Cambios sin commit ahora mismo:\n${input.diffStat.trim()}` : "",
    input.queued.length ? `Tareas que quedaban pendientes, en orden:\n${input.queued.map((q, i) => `${i + 1}. ${q}`).join("\n")}` : "",
    screen.length ? `Lo último que tenía en pantalla (para que sepas en qué punto estaba):\n\`\`\`\n${screen.join("\n")}\n\`\`\`` : "",
    "Primero resume en dos o tres frases qué entiendes que falta, y después sigue con ello. No deshagas lo que ya está hecho salvo que esté mal.",
  ];
  return parts.filter(Boolean).join("\n\n");
}

const SHELL_PROMPT = /^(?:PS [A-Za-z]:[^>]*>|[A-Za-z]:\\[^>]*>|\S*@\S+:[^$#]*[$#])\s*$/;

/**
 * Whether an agent that was just launched with `command` has drawn its own screen: some lines after the command
 * line, and not the shell's prompt again (that means it closed). Until then a paste would land in the shell.
 */
export function agentHasDrawn(lines: string[], command: string, agentId = ""): boolean {
  const head = command.trim().slice(0, 12);
  let at = -1;
  lines.forEach((line, i) => { if (head && line.includes(head)) at = i; });
  const after = lines.slice(at + 1).filter((line) => line.trim());
  if (after.length < 2) return false;
  if (SHELL_PROMPT.test(after[after.length - 1].trim())) return false;
  const text = after.join("\n");
  // still getting ready: updating itself, installing, downloading (a paste now would be lost)
  if (STARTING.test(after.slice(-4).join("\n"))) return false;
  const ready = READY[agentId];
  return ready ? ready.test(text) : true;
}

const STARTING = /\b(?:updating|installing|downloading|checking for updates|npm (?:install|warn|notice)|added \d+ packages?|actualizando|instalando|descargando)\b/i;

/** What each agent's own screen shows once it takes input. Agents not listed count as ready once they drew anything. */
const READY: Record<string, RegExp> = {
  codex: /OpenAI Codex|›|context left|esc to interrupt|To get started/i,
  claude: /Claude Code|\? for shortcuts|accept edits|bypass permissions|│\s*>|^\s*>\s*$/im,
  opencode: /opencode|ctrl\+[px]|tab\s+(?:to )?switch/i,
};

/** What agents print when their plan or API quota ran out (Claude Code, Codex, Gemini, OpenCode and others). */
const OUT_OF_QUOTA = [
  /usage limit (?:reached|exceeded)/i,
  /you(?:'|’)ve (?:hit|reached) your (?:usage )?limit/i,
  /(?:5-hour|weekly|daily) limit reached/i,
  /limit (?:will )?resets? (?:at|in)\b/i,
  /rate limit(?:ed)? (?:reached|exceeded)|too many requests|\b429\b.*(?:rate|limit)/i,
  /quota (?:exceeded|exhausted)|exceeded your current quota|insufficient[_ ]quota/i,
  /credit balance is too low|out of credits|no (?:remaining )?credits/i,
];

/** True when the screen says the agent ran out of quota (only the last lines count: old messages scroll away). */
export function looksOutOfQuota(lines: string[]): boolean {
  const recent = lines.slice(-14).join("\n");
  return OUT_OF_QUOTA.some((re) => re.test(recent));
}
