import type { IBuffer, Terminal } from "@xterm/xterm";

type CellPosition = { x: number; y: number; width: number };
export type TerminalMatch = { segments: { x: number; y: number; width: number }[] };

/** Search rendered cells, joining wrapped lines and retaining wide/combined cell coordinates. */
export function findTerminalMatches(buffer: Pick<IBuffer, "length" | "getLine">, query: string): TerminalMatch[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const matches: TerminalMatch[] = [];
  let text = "", startRow = 0;
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const wrapped = !!buffer.getLine(y + 1)?.isWrapped;
    text += line.translateToString(!wrapped);
    if (wrapped) continue;
    pattern.lastIndex = 0;
    const foundMatches = [...text.matchAll(pattern)];
    const positions: CellPosition[] = [];
    if (foundMatches.length) for (let row = startRow; row <= y; row++) {
      const matchLine = buffer.getLine(row)!;
      for (let x = 0; x < matchLine.length; x++) {
        const cell = matchLine.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        const chars = cell.getChars() || " ";
        for (let i = 0; i < chars.length; i++) positions.push({ x, y: row, width: cell.getWidth() });
      }
    }
    for (const found of foundMatches) {
      const cells = positions.slice(found.index!, found.index! + found[0].length);
      const segments: TerminalMatch["segments"] = [];
      for (const cell of cells) {
        const last = segments[segments.length - 1];
        if (last?.y === cell.y) last.width = cell.x + cell.width - last.x;
        else segments.push({ ...cell });
      }
      if (segments.length) matches.push({ segments });
    }
    text = ""; startRow = y + 1;
  }
  return matches;
}

/** DOM overlays also work in the alternate buffer, where xterm cannot register decoration markers. */
export class TerminalOutputSearch {
  private query = "";
  private matches: TerminalMatch[] = [];
  private index = -1;
  private layer: HTMLDivElement;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** How long the last full rescan took: live refreshes are spaced by it so a long history cannot hog the UI. */
  private cost = 0;
  private subscriptions: { dispose(): void }[];
  private term: Terminal;
  private report: (index: number, count: number) => void;

  constructor(term: Terminal, report: (index: number, count: number) => void) {
    this.term = term;
    this.report = report;
    this.layer = document.createElement("div");
    this.layer.className = "terminal-search-highlights";
    this.layer.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:7;overflow:hidden";
    this.layer.setAttribute("aria-hidden", "true");
    term.element?.querySelector(".xterm-screen")?.append(this.layer);
    const schedule = () => {
      if (!this.query || this.timer) return;
      this.timer = setTimeout(() => { this.timer = undefined; this.refresh(); }, Math.min(5000, Math.max(100, this.cost * 10)));
    };
    this.subscriptions = [term.onWriteParsed(schedule), term.onResize(schedule), term.onScroll(() => this.paint()), term.buffer.onBufferChange(schedule)];
  }

  search(query: string, previous = false, incremental = false) {
    const changed = query !== this.query;
    this.query = query;
    this.matches = findTerminalMatches(this.term.buffer.active, query);
    if (!query || !this.matches.length) this.index = -1;
    else if (changed || this.index < 0) this.index = previous ? this.matches.length - 1 : 0;
    else if (!incremental) this.index = (this.index + (previous ? -1 : 1) + this.matches.length) % this.matches.length;
    else this.index = Math.min(this.index, this.matches.length - 1);
    this.select(true);
  }

  private refresh() {
    const started = performance.now();
    this.matches = findTerminalMatches(this.term.buffer.active, this.query);
    this.cost = performance.now() - started;
    this.index = this.matches.length ? Math.max(0, Math.min(this.index, this.matches.length - 1)) : -1;
    this.select(false);
  }

  private select(scroll: boolean) {
    const match = this.matches[this.index];
    if (match) {
      const first = match.segments[0], last = match.segments[match.segments.length - 1];
      this.term.select(first.x, first.y, (last.y - first.y) * this.term.cols + last.x + last.width - first.x);
      const viewport = this.term.buffer.active.viewportY;
      if (scroll && (first.y < viewport || first.y >= viewport + this.term.rows)) this.term.scrollToLine(Math.max(0, first.y - Math.floor(this.term.rows / 2)));
    } else this.term.clearSelection();
    this.paint();
    this.report(this.index, this.matches.length);
  }

  private paint() {
    const viewport = this.term.buffer.active.viewportY;
    const fragment = document.createDocumentFragment();
    this.matches.forEach((match, index) => {
      for (const segment of match.segments) {
        const row = segment.y - viewport;
        if (row < 0 || row >= this.term.rows) continue;
        const mark = document.createElement("div");
        mark.className = index === this.index ? "terminal-search-hit is-active" : "terminal-search-hit";
        mark.style.cssText = `position:absolute;left:${segment.x / this.term.cols * 100}%;top:${row / this.term.rows * 100}%;width:${segment.width / this.term.cols * 100}%;height:${100 / this.term.rows}%;box-sizing:border-box;background:color-mix(in srgb,var(--foreground) 20%,transparent);outline:1px solid var(--muted-foreground);outline-offset:-1px`;
        if (index === this.index) { mark.style.background = "color-mix(in srgb,var(--foreground) 38%,transparent)"; mark.style.outlineColor = "var(--foreground)"; }
        fragment.append(mark);
      }
    });
    this.layer.replaceChildren(fragment);
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.layer.remove();
  }
}
