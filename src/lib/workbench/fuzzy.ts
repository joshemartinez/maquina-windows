/**
 * "Go to file": a query matches a path when its letters appear in order. Matches in the file name, at the start of
 * a word and in a row rank higher, and shorter paths win ties.
 */

export interface FuzzyMatch { path: string; score: number; positions: number[] }

const isBoundary = (text: string, index: number) => index === 0 || /[\\/_\-. ]/.test(text[index - 1]) || (text[index - 1] === text[index - 1].toLowerCase() && text[index] !== text[index].toLowerCase());

export function fuzzyMatch(query: string, path: string): FuzzyMatch | null {
  const q = query.replace(/\s+/g, "").toLowerCase();
  if (!q) return { path, score: 0, positions: [] };
  const lower = path.toLowerCase();
  const nameStart = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  // an exact piece of the name is the best match there is
  const direct = lower.indexOf(q, nameStart);
  if (direct >= 0) {
    const positions = Array.from({ length: q.length }, (_, i) => direct + i);
    return { path, score: 1000 + (direct === nameStart ? 200 : 0) - path.length, positions };
  }
  // greedy from the end, so letters land in the file name when they can
  const positions: number[] = [];
  let at = lower.length - 1;
  for (let i = q.length - 1; i >= 0; i--) {
    while (at >= 0 && lower[at] !== q[i]) at--;
    if (at < 0) return null;
    positions.unshift(at);
    at--;
  }
  let score = 0;
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    score += 10;
    if (p >= nameStart) score += 15;
    if (isBoundary(path, p)) score += 12;
    if (i > 0 && positions[i - 1] === p - 1) score += 18;
  }
  return { path, score: score - path.length * 0.5, positions };
}

export function rankFiles(query: string, files: string[], limit = 60): FuzzyMatch[] {
  const out: FuzzyMatch[] = [];
  for (const file of files) {
    const match = fuzzyMatch(query, file);
    if (match) out.push(match);
  }
  out.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return out.slice(0, limit);
}
