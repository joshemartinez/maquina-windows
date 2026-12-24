/**
 * Small helpers about terminal output: watched patterns, recordings in the open asciicast v2 format, and finding
 * JSON in what a command printed.
 */

// ---------- watchers ----------

export interface Watcher { id: string; paneId: string; text: string; regex: boolean; once: boolean; createdAt: number }

export function watcherMatcher(watcher: Pick<Watcher, "text" | "regex">): ((line: string) => boolean) | null {
  if (!watcher.text) return null;
  if (!watcher.regex) { const needle = watcher.text.toLowerCase(); return (line) => line.toLowerCase().includes(needle); }
  try { const re = new RegExp(watcher.text, "i"); return (line) => re.test(line); } catch { return null; }
}

// ---------- recordings (asciicast v2) ----------

export interface Recording { width: number; height: number; startedAt: number; title: string; frames: [number, string][] }

export function toAsciicast(recording: Recording): string {
  const header = { version: 2, width: recording.width, height: recording.height, timestamp: Math.round(recording.startedAt / 1000), title: recording.title, env: { TERM: "xterm-256color" } };
  return [JSON.stringify(header), ...recording.frames.map(([time, data]) => JSON.stringify([Number(time.toFixed(4)), "o", data]))].join("\n") + "\n";
}

export function fromAsciicast(text: string): Recording {
  const [first, ...rest] = text.split(/\r?\n/).filter((line) => line.trim());
  const header = JSON.parse(first ?? "{}");
  if (header.version !== 2) throw new Error("Grabación no válida: se esperaba asciicast v2");
  const frames: [number, string][] = [];
  for (const line of rest) {
    try {
      const [time, kind, data] = JSON.parse(line);
      if (kind === "o" && typeof time === "number" && typeof data === "string") frames.push([time, data]);
    } catch { /* skip a damaged line */ }
  }
  return { width: header.width ?? 80, height: header.height ?? 24, startedAt: (header.timestamp ?? 0) * 1000, title: header.title ?? "", frames };
}

/** Frames merged so that pauses longer than `maxIdle` seconds are shortened (playback without dead time). */
export function compressIdle(frames: [number, string][], maxIdle = 2): [number, string][] {
  let shift = 0, previous = 0;
  return frames.map(([time, data]) => {
    const gap = time - previous;
    if (gap > maxIdle) shift += gap - maxIdle;
    previous = time;
    return [time - shift, data];
  });
}

// ---------- JSON ----------

/** The JSON value a command printed (all of it, or the biggest {…}/[…] block), or undefined. */
export function findJson(output: string): unknown {
  const text = output.trim();
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { /* not all of it */ }
  // JSON lines: one object per line
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length > 1 && lines.every((l) => /^\s*[{[]/.test(l))) {
    try { return lines.map((l) => JSON.parse(l)); } catch { /* not JSON lines */ }
  }
  const start = text.search(/[{[]/);
  if (start < 0) return undefined;
  const open = text[start], close = open === "{" ? "}" : "]";
  const end = text.lastIndexOf(close);
  if (end <= start) return undefined;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return undefined; }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78]/g;
export const stripAnsi = (text: string) => text.replace(ANSI, "");
