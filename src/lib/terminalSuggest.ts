import type { IMarker, Terminal } from "@xterm/xterm";

/**
 * Warp/fish-style history suggestions: the rest of the most recent command that starts with what is typed is
 * drawn faded after the cursor, and → accepts it. Shared by every terminal and kept across restarts.
 */
const STORAGE_KEY = "maquina.terminal.history.v1";
const MAX_ENTRIES = 1000;

let history: string[] | null = null;

function load(): string[] {
  if (history) return history;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    history = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    history = [];
  }
  return history;
}

/** Most recent last. A repeated command moves to the end instead of being stored twice. */
export function recordTerminalCommand(command: string): void {
  const clean = command.replace(/\s+$/, "").replace(/^\s+/, "");
  if (!clean || clean.length > 2000 || /[\x00-\x08\x0b-\x1f]/.test(clean)) return;
  const list = load();
  const at = list.lastIndexOf(clean);
  if (at !== -1) list.splice(at, 1);
  list.push(clean);
  if (list.length > MAX_ENTRIES) list.splice(0, list.length - MAX_ENTRIES);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    /* storage full or blocked: the history still works for this session */
  }
}

/** The text that would complete `typed`, or "" when nothing in the history extends it. */
export function suggestCompletion(typed: string): string {
  if (!typed.trim()) return "";
  const list = load();
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (entry.length > typed.length && entry.startsWith(typed)) return entry.slice(typed.length);
  }
  return "";
}

/** The next word of a suggestion (leading spaces included), for Ctrl+→. */
export function firstWord(suggestion: string): string {
  const match = /^\s*\S+/.exec(suggestion);
  return match ? match[0] : suggestion;
}

export interface PromptInput {
  /** Text from the end of the prompt up to the cursor. */
  before: string;
  /** Text after the cursor, trailing blanks dropped; a shell's own faded prediction (dim/italic cells) is left out. */
  after: string;
  /** The shell already draws its own prediction after the cursor (PSReadLine, zsh-autosuggestions). */
  shellSuggests: boolean;
}

/**
 * Reads the command line the shell is editing, from the end of the prompt (where OSC 133;B was seen) to the
 * end of its wrapped lines. Columns are cells, so wide characters stay aligned.
 */
export function readPromptInput(term: Terminal, start: IMarker, startX: number): PromptInput | null {
  const buffer = term.buffer.active;
  if (buffer.type !== "normal" || start.isDisposed || start.line < 0) return null;
  const cursorLine = buffer.baseY + buffer.cursorY;
  const cursorX = buffer.cursorX;
  let startLine = cursorLine;
  while (startLine > start.line && buffer.getLine(startLine)?.isWrapped) startLine--;
  if (startLine < start.line || (cursorLine === startLine && cursorX < startX)) return null;

  let before = "";
  for (let y = startLine; y <= cursorLine; y++) {
    const line = buffer.getLine(y);
    if (!line) return null;
    if (y > startLine && !line.isWrapped) return null; // the cursor left the command line
    const from = y === startLine ? startX : 0;
    before += y === cursorLine ? line.translateToString(false, from, cursorX) : line.translateToString(false, from);
  }

  let after = "";
  const cell = buffer.getLine(cursorLine)?.getCell(cursorX);
  const shellPrediction = !!cell && cell.getChars() !== "" && (cell.isDim() !== 0 || cell.isItalic() !== 0);
  if (!shellPrediction) {
    after = buffer.getLine(cursorLine)?.translateToString(true, cursorX) ?? "";
    for (let y = cursorLine + 1; y < buffer.length; y++) {
      const line = buffer.getLine(y);
      if (!line?.isWrapped) break;
      after += line.translateToString(true);
    }
  }
  return { before, after: after.replace(/\s+$/, ""), shellSuggests: shellPrediction };
}
