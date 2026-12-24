/**
 * Every command run in any terminal, with its folder, result, duration and time: what Ctrl+R searches. Kept across
 * restarts in the browser storage (the newest 4 000).
 */

export interface HistoryEntry { command: string; cwd: string; exitCode: number | null; durationMs: number | null; at: number; shell: string }

const KEY = "maquina.terminal.history.full.v1";
const MAX = 4000;
let cache: HistoryEntry[] | null = null;

export function loadHistory(): HistoryEntry[] {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) || "[]");
    cache = Array.isArray(parsed) ? parsed.filter((e) => e && typeof e.command === "string") : [];
  } catch { cache = []; }
  return cache;
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify(loadHistory())); } catch { /* storage full */ } }, 500);
}

export function addHistory(entry: HistoryEntry): void {
  const command = entry.command.trim();
  if (!command || command.length > 4000) return;
  const list = loadHistory();
  list.push({ ...entry, command });
  if (list.length > MAX) list.splice(0, list.length - MAX);
  save();
}

/** For tests */
export function resetHistory(entries: HistoryEntry[] = []): void { cache = entries; }

export interface HistoryMatch { entry: HistoryEntry; runs: number; positions: number[] }

/** Letters of the query in order inside the command; earlier and consecutive matches score higher. */
function score(query: string, command: string): { score: number; positions: number[] } | null {
  if (!query) return { score: 0, positions: [] };
  const q = query.toLowerCase(), c = command.toLowerCase();
  const direct = c.indexOf(q);
  if (direct >= 0) return { score: 1000 - direct, positions: Array.from({ length: q.length }, (_, i) => direct + i) };
  const positions: number[] = [];
  let at = 0, total = 0;
  for (const ch of q) {
    if (ch === " ") continue;
    const found = c.indexOf(ch, at);
    if (found < 0) return null;
    total += positions.length && found === positions[positions.length - 1] + 1 ? 8 : 1;
    positions.push(found);
    at = found + 1;
  }
  return { score: total, positions };
}

/**
 * Commands matching the query, one row per distinct command (its latest run), most relevant first: a match in
 * the current folder and a recent run rank higher.
 */
export function searchHistory(query: string, opts: { cwd?: string; onlyHere?: boolean; failedOnly?: boolean; limit?: number } = {}): HistoryMatch[] {
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const here = opts.cwd ? norm(opts.cwd) : "";
  const byCommand = new Map<string, HistoryMatch & { rank: number }>();
  const list = loadHistory();
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (opts.onlyHere && here && norm(entry.cwd) !== here) continue;
    if (opts.failedOnly && (entry.exitCode === 0 || entry.exitCode === null)) continue;
    const seen = byCommand.get(entry.command);
    if (seen) { seen.runs++; continue; }
    const s = score(query.trim(), entry.command);
    if (!s) continue;
    const recency = i / Math.max(1, list.length);
    const rank = s.score + recency * 40 + (here && norm(entry.cwd) === here ? 60 : 0);
    byCommand.set(entry.command, { entry, runs: 1, positions: s.positions, rank });
  }
  return [...byCommand.values()].sort((a, b) => b.rank - a.rank).slice(0, opts.limit ?? 200).map(({ rank, ...rest }) => { void rank; return rest; });
}
