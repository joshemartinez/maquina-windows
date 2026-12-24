/** Plain text of a terminal for an AI prompt: no escape sequences, no runs of blank lines, only the recent tail. */
import { IS_LINUX } from "./platform.ts";

// CSI (colors, cursor moves), OSC (titles, shell integration; ended by BEL or ST), other two-byte escapes,
// and the control characters left over (BEL, backspace...). \r\n becomes \n; a lone \r keeps the last redraw.
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
const ESC2 = /\x1b[@-Z\\-_]/g;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripTerminalControl(raw: string): string {
  return raw
    .replace(OSC, "")
    .replace(CSI, "")
    .replace(ESC2, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      return parts[parts.length - 1];
    })
    .join("\n")
    .replace(CONTROL, "");
}

/** Lines already rendered by the terminal (or raw output), trimmed to the last `maxChars`, blank runs collapsed. */
export function terminalTextForAi(lines: string[], maxChars = 4000): string {
  const tidy = lines.map((l) => l.replace(/\s+$/, ""));
  while (tidy.length && !tidy[tidy.length - 1]) tidy.pop();
  while (tidy.length && !tidy[0]) tidy.shift();
  const collapsed: string[] = [];
  for (const line of tidy) {
    if (!line && !collapsed[collapsed.length - 1]) continue;
    collapsed.push(line);
  }
  let text = collapsed.join("\n");
  if (text.length > maxChars) {
    text = text.slice(-maxChars);
    const nl = text.indexOf("\n");
    if (nl >= 0 && nl < 200) text = text.slice(nl + 1);
  }
  return text;
}

/** Shells whose line editor is readline-like (Ctrl+E Ctrl+U clears the line, Ctrl+L clears the screen). */
export function isPosixShell(shell: string): boolean {
  // On Linux every shell the app can open is the user's own POSIX $SHELL (the Windows names it
  // asks for are mapped to it by the backend), so the quick-command keys are always readline's.
  if (IS_LINUX) return true;
  // zsh, fish and plain sh answer to the same control keys as bash.
  return /^(git-bash|bash|wsl|ssh|zsh|fish|sh|ksh|dash)/i.test(shell);
}

/** Keys that empty what the user has typed at the prompt, so a quick command does not get glued to it. */
export function clearLineKeys(shell: string): string {
  // PowerShell (PSReadLine, Windows mode) and cmd.exe both drop the current input on Escape
  return isPosixShell(shell) ? "\x05\x15" : "\x1b";
}
