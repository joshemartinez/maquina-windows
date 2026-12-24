/**
 * File references in terminal output (`src/app.ts:12:5`, `main.rs(40,2)`, `File "x.py", line 8`, `C:\a\b.cs:3`), so a
 * Ctrl+click opens the file at that line. Only candidates: the terminal checks that the file exists before
 * treating one as a link.
 */

export interface FileLink {
  /** [start, end) in the text, in UTF-16 units */
  start: number;
  end: number;
  path: string;
  line?: number;
  column?: number;
}

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;
// drive, ./, ../ or / roots, then folders, then a name with an extension that starts with a letter
const PATH = String.raw`(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|[\\/])?(?:[\w@.+\-]+[\\/])*(?:[\w@+\-][\w@.+\-]*\.[A-Za-z][A-Za-z0-9]{0,11}|\.[A-Za-z][\w.\-]*)`;
const LINK_RE = new RegExp(String.raw`(${PATH})(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\)|",? line (\d+))?`, "g");

export function findFileLinks(text: string): FileLink[] {
  const urls: [number, number][] = [];
  for (const m of text.matchAll(URL_RE)) urls.push([m.index!, m.index! + m[0].length]);
  const links: FileLink[] = [];
  for (const m of text.matchAll(LINK_RE)) {
    const start = m.index!;
    const path = m[1];
    if (urls.some(([a, b]) => start < b && start + m[0].length > a)) continue;
    // a word glued to the path is not a path: "v1.2.3", "abc.def@x"
    const before = text[start - 1];
    if (before && /[\w@]/.test(before)) continue;
    const name = path.split(/[\\/]/).pop() ?? path;
    const stem = name.replace(/\.[^.]+$/, "");
    if (!/[A-Za-z]/.test(stem) && !name.startsWith(".")) continue;
    // "e.g", "i.e": a letter, a dot and a letter, with no folder
    if (path === name && /^[A-Za-z]\.[A-Za-z]$/.test(name)) continue;
    const line = Number(m[2] ?? m[4] ?? m[6]) || undefined;
    const column = Number(m[3] ?? m[5]) || undefined;
    let end = start + m[0].length;
    // `File "x.py", line 8`: the link is the path only, without the closing quote
    if (m[6]) end = start + path.length;
    links.push({ start, end, path, line, column });
  }
  return links;
}
