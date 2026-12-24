/**
 * Merge conflicts inside a file: the blocks between `<<<<<<<` and `>>>>>>>` (with an optional `|||||||` base), and
 * how to keep one side, the other, or both.
 */

export interface ConflictBlock {
  /** 0-based line indexes of the markers */
  start: number;
  base?: number;
  separator: number;
  end: number;
  oursLabel: string;
  theirsLabel: string;
  ours: string[];
  theirs: string[];
  baseLines?: string[];
}

export type ConflictChoice = "ours" | "theirs" | "both" | "none";

const splitLines = (text: string) => text.split(/\r?\n/);

export function findConflicts(text: string): ConflictBlock[] {
  const lines = splitLines(text);
  const blocks: ConflictBlock[] = [];
  let open: Partial<ConflictBlock> | null = null;
  lines.forEach((line, index) => {
    if (line.startsWith("<<<<<<<") && (line.length === 7 || line[7] === " ")) {
      open = { start: index, oursLabel: line.slice(8).trim() };
    } else if (open && line.startsWith("|||||||") && open.base === undefined && open.separator === undefined) {
      open.base = index;
    } else if (open && line === "=======" && open.separator === undefined) {
      open.separator = index;
    } else if (open && open.separator !== undefined && line.startsWith(">>>>>>>") && (line.length === 7 || line[7] === " ")) {
      const start = open.start!, separator = open.separator, base = open.base;
      blocks.push({
        start, base, separator, end: index,
        oursLabel: open.oursLabel ?? "", theirsLabel: line.slice(8).trim(),
        ours: lines.slice(start + 1, base ?? separator),
        baseLines: base !== undefined ? lines.slice(base + 1, separator) : undefined,
        theirs: lines.slice(separator + 1, index),
      });
      open = null;
    }
  });
  return blocks;
}

/** The text with one block replaced by the chosen side(s); keeps the file's line endings. */
export function resolveConflict(text: string, block: ConflictBlock, choice: ConflictChoice): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = splitLines(text);
  const kept = choice === "ours" ? block.ours : choice === "theirs" ? block.theirs : choice === "both" ? [...block.ours, ...block.theirs] : [];
  lines.splice(block.start, block.end - block.start + 1, ...kept);
  return lines.join(eol);
}
