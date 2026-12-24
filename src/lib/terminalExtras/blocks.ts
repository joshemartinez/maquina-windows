/**
 * Command blocks: every command typed at a prompt, with where its prompt and output sit in the terminal buffer, how
 * long it ran and how it ended. Built from the shell's OSC 133 marks (A prompt starts, B prompt ends, C command
 * starts, D;code command ended) plus the Enter key, so PowerShell (which sends no C) works too.
 * Free of React and Tauri so it can be tested with a fake terminal.
 */

export interface MarkerLike { readonly line: number; readonly isDisposed: boolean; dispose(): void }

export interface BufferLineLike { translateToString(trimRight?: boolean, start?: number, end?: number): string; isWrapped?: boolean }

export interface TermLike {
  buffer: { active: { type: string; baseY: number; cursorY: number; cursorX: number; viewportY: number; length: number; getLine(y: number): BufferLineLike | undefined } };
  rows: number;
  registerMarker(offset?: number): MarkerLike | undefined;
}

export type BlockState = "prompt" | "running" | "done";

export interface CommandBlock {
  id: number;
  state: BlockState;
  command: string;
  cwd: string;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  /** Text of the output (up to 64 KB), once the command ended */
  output: string;
  prompt: MarkerLike;
  /** Where the command line starts (OSC 133;B) and its column */
  input?: MarkerLike;
  inputX: number;
  /** First line after the command line */
  outputStart?: MarkerLike;
  /** The line where the next prompt began (the output ends just above it) */
  end?: MarkerLike;
}

const MAX_BLOCKS = 300;
const MAX_OUTPUT = 65_536;

export class BlockTracker {
  blocks: CommandBlock[] = [];
  private seq = 0;
  private listeners = new Set<() => void>();

  private term: TermLike;
  private cwd: () => string;
  private now: () => number;

  constructor(term: TermLike, cwd: () => string, now: () => number = Date.now) {
    this.term = term;
    this.cwd = cwd;
    this.now = now;
  }

  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private changed() { for (const listener of this.listeners) listener(); }

  /** The block whose prompt is the one being typed at, if any */
  get current(): CommandBlock | undefined {
    const last = this.blocks[this.blocks.length - 1];
    return last && last.state !== "done" ? last : undefined;
  }

  private cursorLine() { const b = this.term.buffer.active; return b.baseY + b.cursorY; }

  private newPrompt() {
    const marker = this.term.registerMarker(0);
    if (!marker) return;
    // a prompt nobody typed at (Ctrl+C, an empty Enter) leaves no block behind
    const open = this.current;
    if (open && open.state === "prompt") this.drop(open);
    this.blocks.push({ id: ++this.seq, state: "prompt", command: "", cwd: this.cwd(), startedAt: null, finishedAt: null, exitCode: null, output: "", prompt: marker, inputX: 0 });
    while (this.blocks.length > MAX_BLOCKS) this.drop(this.blocks[0]);
    this.changed();
  }

  private drop(block: CommandBlock) {
    block.prompt.dispose(); block.input?.dispose(); block.outputStart?.dispose(); block.end?.dispose();
    this.blocks = this.blocks.filter((b) => b !== block);
  }

  /** OSC 133 data (A, B, C, D;code). Never claims the sequence: other handlers keep working. */
  osc(data: string): void {
    if (this.term.buffer.active.type !== "normal") return;
    const [kind, code] = data.split(";");
    if (kind === "A") this.newPrompt();
    else if (kind === "B") {
      if (!this.current) this.newPrompt();
      const block = this.current;
      if (block && block.state === "prompt") {
        block.input?.dispose();
        block.input = this.term.registerMarker(0);
        block.inputX = this.term.buffer.active.cursorX;
        block.cwd = this.cwd();
      }
    } else if (kind === "C") {
      const block = this.current;
      if (block && block.state === "prompt" && block.command) this.start(block, block.command);
    } else if (kind === "D") {
      const block = this.current;
      if (!block || block.state !== "running") return;
      const exit = code !== undefined && /^-?\d+$/.test(code) ? Number(code) : null;
      this.finish(block, exit);
    }
  }

  /** Enter at a prompt: `command` is what was on the command line. */
  enter(command: string): void {
    const block = this.current;
    if (!block || block.state !== "prompt") return;
    if (!command.trim()) return;
    block.command = command.trim();
    this.start(block, block.command);
  }

  private start(block: CommandBlock, command: string) {
    if (block.state === "running") return;
    block.state = "running";
    block.command = command;
    block.startedAt = this.now();
    block.outputStart = this.term.registerMarker(1);
    this.changed();
  }

  private finish(block: CommandBlock, exitCode: number | null) {
    block.state = "done";
    block.exitCode = exitCode;
    block.finishedAt = this.now();
    const b = this.term.buffer.active;
    // the shell is about to print the next prompt: on a fresh line the output ended on the line above
    block.end = this.term.registerMarker(b.cursorX === 0 ? 0 : 1);
    block.output = this.readOutput(block);
    this.changed();
  }

  /** Lines of a block's output as text. */
  readOutput(block: CommandBlock): string {
    const from = block.outputStart && !block.outputStart.isDisposed ? block.outputStart.line : -1;
    if (from < 0) return block.output;
    const to = block.end && !block.end.isDisposed ? block.end.line - 1 : this.cursorLine();
    const lines: string[] = [];
    let size = 0;
    for (let y = from; y <= to; y++) {
      const line = this.term.buffer.active.getLine(y);
      if (!line) break;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text; else lines.push(text);
      size += text.length;
      if (size > MAX_OUTPUT) break;
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.join("\n").slice(-MAX_OUTPUT);
  }

  /** Blocks still in the buffer (markers trimmed with old history disappear), oldest first. */
  live(): CommandBlock[] {
    const gone = this.blocks.filter((b) => b.prompt.isDisposed || b.prompt.line < 0);
    for (const block of gone) this.drop(block);
    return this.blocks;
  }

  /** The finished block before (-1) or after (+1) the given buffer line, for Ctrl+↑/↓. */
  neighbour(line: number, direction: -1 | 1): CommandBlock | undefined {
    const list = this.live().filter((b) => b.state !== "prompt");
    if (direction < 0) return [...list].reverse().find((b) => b.prompt.line < line);
    return list.find((b) => b.prompt.line > line);
  }

  dispose() { for (const block of [...this.blocks]) this.drop(block); this.listeners.clear(); }
}

/** "1,2 s", "3 min 4 s", "1 h 2 min" */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1).replace(".", ",") : Math.round(s)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${Math.round(s % 60)} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
