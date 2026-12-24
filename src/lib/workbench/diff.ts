/**
 * Unified diffs as git prints them: parsed into files and hunks so the interface can show line numbers and act on
 * one hunk (or a few lines of it) at a time, and turned back into small patches for `git apply`.
 */

export type DiffLineKind = "context" | "add" | "del" | "note";

export interface DiffLine {
  kind: DiffLineKind;
  /** The text without its leading +, - or space */
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** What follows the second @@ (usually the enclosing function) */
  section: string;
  lines: DiffLine[];
}

export interface FileDiff {
  oldPath: string;
  newPath: string;
  /** Path to show: the new one, or the old one when the file was deleted */
  path: string;
  /** diff --git, index, mode and ---/+++ lines, as they came */
  header: string[];
  hunks: Hunk[];
  binary: boolean;
  isNew: boolean;
  isDeleted: boolean;
  added: number;
  removed: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

const stripPrefix = (path: string) => path.replace(/^"|"$/g, "").replace(/^[ab]\//, "");

export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let hunk: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  const startFile = (line?: string) => {
    file = { oldPath: "", newPath: "", path: "", header: line ? [line] : [], hunks: [], binary: false, isNew: false, isDeleted: false, added: 0, removed: 0 };
    files.push(file);
    hunk = null;
    if (line) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (match) { file.oldPath = match[1]; file.newPath = match[2]; file.path = match[2]; }
    }
  };
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("diff --git ") || raw.startsWith("diff --cc ")) { startFile(raw); continue; }
    if (!file) {
      if (raw.startsWith("--- ")) startFile();
      else continue;
    }
    const current = file as unknown as FileDiff;
    const match = HUNK_RE.exec(raw);
    if (match) {
      hunk = {
        header: raw,
        oldStart: Number(match[1]), oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]), newLines: match[4] === undefined ? 1 : Number(match[4]),
        section: match[5] ?? "", lines: [],
      };
      oldNo = hunk.oldStart;
      newNo = hunk.newStart;
      current.hunks.push(hunk);
      continue;
    }
    if (raw.startsWith("@@")) {
      // a hunk header git did not write (the untracked-file preview): every line after it is new
      hunk = { header: raw, oldStart: 0, oldLines: 0, newStart: 1, newLines: 0, section: "", lines: [] };
      oldNo = 0; newNo = 1;
      current.hunks.push(hunk);
      continue;
    }
    const activeHunk = hunk as Hunk | null;
    if (!activeHunk) {
      if (raw.startsWith("--- ")) { current.oldPath = raw.slice(4) === "/dev/null" ? "" : stripPrefix(raw.slice(4)); if (raw.slice(4) === "/dev/null") current.isNew = true; }
      else if (raw.startsWith("+++ ")) { current.newPath = raw.slice(4) === "/dev/null" ? "" : stripPrefix(raw.slice(4)); if (raw.slice(4) === "/dev/null") current.isDeleted = true; }
      else if (raw.startsWith("new file mode")) current.isNew = true;
      else if (raw.startsWith("deleted file mode")) current.isDeleted = true;
      else if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) current.binary = true;
      current.header.push(raw);
      current.path = current.newPath || current.oldPath || current.path;
      continue;
    }
    if (raw.startsWith("+")) { activeHunk.lines.push({ kind: "add", text: raw.slice(1), newNo: newNo++ }); current.added++; }
    else if (raw.startsWith("-")) { activeHunk.lines.push({ kind: "del", text: raw.slice(1), oldNo: oldNo++ }); current.removed++; }
    else if (raw.startsWith("\\")) activeHunk.lines.push({ kind: "note", text: raw });
    else if (raw.startsWith(" ") || raw === "") {
      // the last empty string after the final newline is not a line of the file
      if (raw === "" && activeHunk.lines.length >= activeHunk.oldLines + activeHunk.newLines) continue;
      activeHunk.lines.push({ kind: "context", text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  for (const f of files) f.path = f.newPath || f.oldPath || f.path;
  return files;
}

function patchHeader(file: FileDiff): string[] {
  const header = file.header.filter((line) => !line.startsWith("index ") && !line.startsWith("similarity") && !line.startsWith("rename "));
  if (!header.some((line) => line.startsWith("--- "))) header.push(`--- ${file.isNew ? "/dev/null" : `a/${file.oldPath || file.path}`}`);
  if (!header.some((line) => line.startsWith("+++ "))) header.push(`+++ ${file.isDeleted ? "/dev/null" : `b/${file.newPath || file.path}`}`);
  if (!header[0]?.startsWith("diff --git")) header.unshift(`diff --git a/${file.oldPath || file.path} b/${file.newPath || file.path}`);
  return header;
}

function hunkText(hunk: Hunk, lines: DiffLine[]): string {
  let oldCount = 0, newCount = 0;
  for (const line of lines) {
    if (line.kind === "context") { oldCount++; newCount++; }
    else if (line.kind === "del") oldCount++;
    else if (line.kind === "add") newCount++;
  }
  const head = `@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@${hunk.section ? ` ${hunk.section}` : ""}`;
  const body = lines.map((line) => line.kind === "note" ? line.text : `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.text}`);
  return [head, ...body].join("\n");
}

/** A patch with only this hunk, for `git apply` (to stage, unstage, discard or take back that part). */
export function hunkPatch(file: FileDiff, hunk: Hunk): string {
  return `${patchHeader(file).join("\n")}\n${hunkText(hunk, hunk.lines)}\n`;
}

/**
 * A patch with only some lines of a hunk (indexes into `hunk.lines`). `reverse` is for a patch that will be applied
 * with --reverse (unstaging or discarding): the lines left out must then stay as they are on the "new" side.
 */
export function linesPatch(file: FileDiff, hunk: Hunk, picked: Set<number>, reverse = false): string | null {
  const lines: DiffLine[] = [];
  let changes = 0;
  hunk.lines.forEach((line, index) => {
    if (line.kind === "context" || line.kind === "note") { lines.push(line); return; }
    if (picked.has(index)) { lines.push(line); changes++; return; }
    // a line not picked: forward, an addition is dropped and a deletion stays as context; reversed, the opposite
    if (!reverse && line.kind === "del") lines.push({ ...line, kind: "context" });
    if (reverse && line.kind === "add") lines.push({ ...line, kind: "context" });
  });
  if (!changes) return null;
  return `${patchHeader(file).join("\n")}\n${hunkText(hunk, lines)}\n`;
}

/** Line numbers (in the new file) that a diff adds or changes, and where lines were removed. For gutters. */
export function changedLines(file: FileDiff): { added: Set<number>; modified: Set<number>; deletedAfter: Set<number> } {
  const added = new Set<number>(), modified = new Set<number>(), deletedAfter = new Set<number>();
  for (const hunk of file.hunks) {
    let pendingDeletes = 0;
    let lastNew = hunk.newStart - 1;
    for (const line of hunk.lines) {
      if (line.kind === "del") { pendingDeletes++; continue; }
      if (line.kind === "add") {
        if (pendingDeletes > 0) { modified.add(line.newNo!); pendingDeletes--; }
        else added.add(line.newNo!);
        lastNew = line.newNo!;
        continue;
      }
      if (line.kind === "context") {
        if (pendingDeletes > 0) deletedAfter.add(lastNew);
        pendingDeletes = 0;
        lastNew = line.newNo!;
      }
    }
    if (pendingDeletes > 0) deletedAfter.add(lastNew);
  }
  return { added, modified, deletedAfter };
}
