/**
 * The project check that runs when an agent finishes a turn (tests, lint, types…) and what happens when it fails:
 * the end of its output goes back to the agent, a limited number of times in a row. Pure, tested in Node.
 */

import type { ProjectTask } from "../terminalExtras/project";

export interface CheckSettings {
  /** The command, run in the agent's folder (PowerShell on Windows) */
  command: string;
  /** How many times in a row a failure goes back to the agent before Maquina stops and tells the user */
  maxAttempts: number;
  /** Longest a check may run, in seconds */
  timeoutSecs: number;
}

export const DEFAULT_CHECK: CheckSettings = { command: "", maxAttempts: 3, timeoutSecs: 600 };

/** Which task names say "this verifies the project", best first. */
const PREFERRED = [
  /^(check|verify|validate|ci)$/,
  /^test(s)?$/,
  /^(typecheck|type-check|tsc|types)$/,
  /^lint$/,
  /^test[:-]unit$/,
  /^(clippy|cargo test|cargo check)$/,
  /^build$/,
];

/** Commands from the project's own tasks that make sense as a check, best first (at most six). */
export function suggestCheckCommands(tasks: ProjectTask[]): string[] {
  const scored: { command: string; score: number }[] = [];
  for (const task of tasks) {
    const name = task.label.toLowerCase().trim();
    // watchers and dev servers never end: they cannot be a check
    if (/\b(dev|start|serve|watch|preview)\b/.test(name) || /--watch\b|\bwatch\b/.test(task.detail ?? "")) continue;
    const index = PREFERRED.findIndex((re) => re.test(name));
    if (index < 0) continue;
    scored.push({ command: task.command, score: index });
  }
  scored.sort((a, b) => a.score - b.score);
  return [...new Set(scored.map((s) => s.command))].slice(0, 6);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78]/g;

/** The part of a check's output an agent needs: no colours or progress lines, the end of it, not too long. */
export function failureExcerpt(output: string, maxLines = 80, maxChars = 6000): string {
  const lines = output
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\r/g, "").trimEnd())
    // spinners and progress bars repeat the same line many times
    .filter((line, i, all) => line !== all[i - 1]);
  // runs of blank lines become one
  const compact = lines.filter((line, i) => line.trim() || (i > 0 && lines[i - 1].trim()));
  let tail = compact.slice(-maxLines).join("\n").trim();
  if (tail.length > maxChars) tail = `…${tail.slice(tail.length - maxChars)}`;
  return tail;
}

export interface CheckOutcome {
  code: number | null;
  timedOut: boolean;
  output: string;
  durationMs: number;
}

export const checkPassed = (outcome: Pick<CheckOutcome, "code" | "timedOut">) => !outcome.timedOut && outcome.code === 0;

/** The message an agent gets when the check fails after its turn. */
export function checkFixMessage(command: string, outcome: CheckOutcome, attempt: number, maxAttempts: number): string {
  const why = outcome.timedOut
    ? `no terminó a tiempo (más de ${Math.round(outcome.durationMs / 1000)} s)`
    : `terminó con el código ${outcome.code ?? "?"}`;
  const excerpt = failureExcerpt(outcome.output);
  return [
    `La comprobación del proyecto \`${command}\` ${why} después de tu último cambio (intento ${attempt} de ${maxAttempts}).`,
    "Arregla la causa, no la comprobación: no desactives tests ni reglas para que pase.",
    excerpt ? `Final de la salida:\n\`\`\`\n${excerpt}\n\`\`\`` : "No imprimió nada.",
  ].join("\n");
}

/** Where the automatic fixing stands for one terminal. */
export interface LoopState {
  /** Failures sent back to the agent in a row */
  attempts: number;
  /** The last thing the agent was told came from Maquina (a failed check), not from the user */
  pendingAuto: boolean;
}

export type LoopDecision =
  | { action: "passed"; fixedAfter: number }
  | { action: "fix"; attempt: number }
  | { action: "giveup"; attempts: number };

/**
 * What to do with a check's result. A failure after a turn the user asked for starts counting again from 1; a failure
 * after a turn that was itself a fix Maquina asked for counts on. After `max` fixes in a row Maquina gives up.
 */
export function decideLoop(state: LoopState, passed: boolean, max: number): { decision: LoopDecision; next: LoopState } {
  const limit = Math.max(1, Math.min(10, Math.round(max) || 1));
  if (passed) {
    return { decision: { action: "passed", fixedAfter: state.pendingAuto ? state.attempts : 0 }, next: { attempts: 0, pendingAuto: false } };
  }
  const attempt = state.pendingAuto ? state.attempts + 1 : 1;
  if (attempt > limit) return { decision: { action: "giveup", attempts: limit }, next: { attempts: 0, pendingAuto: false } };
  return { decision: { action: "fix", attempt }, next: { attempts: attempt, pendingAuto: true } };
}
