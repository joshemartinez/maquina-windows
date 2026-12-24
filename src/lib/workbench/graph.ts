/**
 * Lanes for the history graph: commits come newest first (topological order); each row says in which lane its dot
 * sits and which lines cross its top half (from the row above into the dot or straight through) and its bottom half
 * (from the dot to its parents, or straight through).
 */

export interface GraphInput { hash: string; parents: string[] }

export interface Segment { from: number; to: number; lane: number }

export interface GraphRow {
  lane: number;
  /** lines from the top edge (lane `from`) to the middle (lane `to`) */
  top: Segment[];
  /** lines from the middle (lane `from`) to the bottom edge (lane `to`) */
  bottom: Segment[];
  /** lanes in use on this row, to size it */
  width: number;
}

export function graphRows(commits: GraphInput[]): GraphRow[] {
  const lanes: (string | null)[] = [];
  const free = () => { const i = lanes.indexOf(null); return i >= 0 ? i : lanes.length; };
  return commits.map((commit) => {
    const before = lanes.slice();
    let lane = lanes.indexOf(commit.hash);
    if (lane < 0) { lane = free(); lanes[lane] = commit.hash; }
    const top: Segment[] = [];
    before.forEach((expected, index) => {
      if (expected === null) return;
      top.push(expected === commit.hash ? { from: index, to: lane, lane: index } : { from: index, to: index, lane: index });
    });
    for (let i = 0; i < lanes.length; i++) if (lanes[i] === commit.hash) lanes[i] = null;
    const bottom: Segment[] = [];
    const [first, ...others] = commit.parents;
    let bent = -1;
    if (first !== undefined) {
      const existing = lanes.indexOf(first);
      if (existing > lane) {
        // the parent already waits further right: bring that lane into ours, so main lines stay on the left
        lanes[existing] = null;
        lanes[lane] = first;
        bent = existing;
        bottom.push({ from: lane, to: lane, lane }, { from: existing, to: lane, lane });
      } else if (existing >= 0) bottom.push({ from: lane, to: existing, lane: existing });
      else { lanes[lane] = first; bottom.push({ from: lane, to: lane, lane }); }
    }
    for (const parent of others) {
      let target = lanes.indexOf(parent);
      if (target < 0) { target = free(); lanes[target] = parent; }
      bottom.push({ from: lane, to: target, lane: target });
    }
    // lanes that only pass by this row
    lanes.forEach((expected, index) => {
      if (expected === null || index === lane || index === bent) return;
      if (before[index] !== null && before[index] !== undefined && before[index] !== commit.hash) bottom.push({ from: index, to: index, lane: index });
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    const width = Math.max(lane + 1, ...top.map((s) => Math.max(s.from, s.to) + 1), ...bottom.map((s) => Math.max(s.from, s.to) + 1));
    return { lane, top, bottom, width };
  });
}
