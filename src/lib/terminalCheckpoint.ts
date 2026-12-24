/** A replay checkpoint belongs to one process, not just a reusable pane id. */
import type { ShellIntegrationState } from "./terminalShellIntegration";

export interface TerminalCheckpoint {
  id: string;
  generation: string;
  shell: string;
  offset: number;
  cols: number;
  rows: number;
  viewport: number;
  ansi: string;
  savedAt: number;
  integration?: ShellIntegrationState;
}

/** Slice by UTF-8 bytes, rejecting offsets inside a character. */
export function replayAfter(text: string, end: number, offset: number): string | null {
  const bytes = new TextEncoder().encode(text);
  const start = end - bytes.length;
  if (!Number.isSafeInteger(offset) || offset < start || offset > end) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(offset - start)); }
  catch { return null; }
}

/** Snapshot only at VT ground state; xterm serialization does not retain partial escape sequences. */
export class TerminalBoundary {
  private state: "ground" | "escape" | "csi" | "string" | "stringEscape" = "ground";
  get safe() { return this.state === "ground"; }
  feed(text: string) {
    for (const ch of text) {
      if (ch === "\x18" || ch === "\x1a") { this.state = "ground"; continue; }
      switch (this.state) {
        case "ground": if (ch === "\x1b") this.state = "escape"; break;
        case "escape":
          if (ch === "[") this.state = "csi";
          else if ("]PX^_".includes(ch)) this.state = "string";
          else if (ch >= "0" && ch <= "~") this.state = "ground";
          break;
        case "csi": if (ch >= "@" && ch <= "~") this.state = "ground"; else if (ch === "\x1b") this.state = "escape"; break;
        case "string": if (ch === "\x07") this.state = "ground"; else if (ch === "\x1b") this.state = "stringEscape"; break;
        case "stringEscape": this.state = ch === "\\" ? "ground" : ch === "\x1b" ? "stringEscape" : "string"; break;
      }
    }
  }
}
