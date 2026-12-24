/**
 * Agent turns in the terminal: a snapshot of the files when an agent starts working and another when it stops, so the
 * terminal can show what each turn changed and undo it. Kept free of stores and Tauri so it can be tested; the app
 * wires the real snapshot commands in `useTerminalTurnTracker`.
 */

export type TurnStatus = "idle" | "working" | "done" | "blocked";

export interface TurnSnapshot { hash: string }
export interface TurnFile { path: string; status: string; added: number | null; removed: number | null }

/** Turns shown in the project panel, including agents from earlier terminal tabs. */
const normalizedRepo = (path: string) => path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
export function turnsForProject<T extends { paneId: string; repo: string }>(turns: T[], paneIds: string[], repo?: string): T[] {
  if (!repo) return turns.filter((turn) => paneIds.includes(turn.paneId));
  const root = normalizedRepo(repo);
  return turns.filter((turn) => {
    const folder = normalizedRepo(turn.repo);
    return folder === root || folder.startsWith(`${root}/`);
  });
}

export interface TurnRecord {
  id: string;
  paneId: string;
  agentId: string;
  agentName: string;
  repo: string;
  from: string;
  to: string;
  startedAt: number;
  endedAt: number;
  files: TurnFile[];
}

export interface TurnTrackerDeps {
  /** Folder the pane works in, or "" when unknown */
  cwdOf: (paneId: string) => string;
  snapshot: (repo: string, label: string) => Promise<TurnSnapshot>;
  stat: (repo: string, from: string, to: string) => Promise<TurnFile[]>;
  record: (turn: TurnRecord) => void;
  /** Called every few turns of a repository so old snapshots do not pile up */
  prune?: (repo: string) => void;
  now?: () => number;
  /** A snapshot slower than this turns tracking off for that folder (huge repositories, thousands of new files) */
  slowMs?: number;
}

/** What a status change means for a turn: a turn starts when the agent starts working and ends when it is done or
 * idle again. Waiting for the user ("blocked") keeps the turn open: approving a command continues the same turn. */
export function turnEvent(next: TurnStatus | undefined, open: boolean): "begin" | "finish" | null {
  if (next === "working" && !open) return "begin";
  if (open && (next === undefined || next === "done" || next === "idle")) return "finish";
  return null;
}

interface Open {
  agentId: string;
  agentName: string;
  repo: string;
  startedAt: number;
  start: Promise<TurnSnapshot | null>;
}

export interface TurnTracker {
  /** A changed .gitignore or repaired repository can clear the backoff immediately. */
  retry: (repo: string) => void;
  /** Feed every status change of every pane (undefined when the agent left the pane). */
  update: (paneId: string, agent: { id: string; name: string } | undefined, status: TurnStatus | undefined) => void;
  /** Panes with a turn in progress */
  openPanes: () => string[];
  /** Resolves when every snapshot started so far has finished (tests). */
  settle: () => Promise<void>;
}

export function createTurnTracker(deps: TurnTrackerDeps): TurnTracker {
  const now = deps.now ?? Date.now;
  const slowMs = deps.slowMs ?? 8000;
  const open = new Map<string, Open>();
  /** Folders that are not repositories (or too slow to snapshot), until this time */
  const skip = new Map<string, number>();
  const turnsPerRepo = new Map<string, number>();
  const work = new Set<Promise<unknown>>();
  let seq = 0;

  const track = <T>(promise: Promise<T>) => {
    work.add(promise);
    void promise.finally(() => work.delete(promise)).catch(() => {});
    return promise;
  };

  const timedSnapshot = async (repo: string, label: string): Promise<TurnSnapshot | null> => {
    const started = now();
    try {
      const snap = await deps.snapshot(repo, label);
      if (now() - started > slowMs) skip.set(repo, now() + 60_000);
      return snap;
    } catch {
      // not a repository, or git is missing: try again in a while, not on every turn
      skip.set(repo, now() + 10 * 60_000);
      return null;
    }
  };

  const begin = (paneId: string, agent: { id: string; name: string }) => {
    const repo = deps.cwdOf(paneId).trim();
    if (!repo || (skip.get(repo) ?? 0) > now()) return;
    const start: Promise<TurnSnapshot | null> = track(timedSnapshot(repo, `turno · ${agent.name} · inicio`).then((snapshot) => {
      // A failed baseline must not leave a working pane stuck with an unusable open turn.
      if (!snapshot && open.get(paneId)?.start === start) open.delete(paneId);
      return snapshot;
    }));
    open.set(paneId, {
      agentId: agent.id,
      agentName: agent.name,
      repo,
      startedAt: now(),
      start,
    });
  };

  const finish = (paneId: string) => {
    const turn = open.get(paneId);
    if (!turn) return;
    open.delete(paneId);
    void track((async () => {
      const start = await turn.start;
      if (!start) return;
      const end = await timedSnapshot(turn.repo, `turno · ${turn.agentName} · fin`);
      if (!end) return;
      // every turn leaves two snapshots, also the ones that changed nothing
      const count = (turnsPerRepo.get(turn.repo) ?? 0) + 1;
      turnsPerRepo.set(turn.repo, count);
      if (count % 10 === 0) deps.prune?.(turn.repo);
      const files = await deps.stat(turn.repo, start.hash, end.hash).catch(() => [] as TurnFile[]);
      if (!files.length) return;
      deps.record({
        id: `turn-${now()}-${++seq}`,
        paneId,
        agentId: turn.agentId,
        agentName: turn.agentName,
        repo: turn.repo,
        from: start.hash,
        to: end.hash,
        startedAt: turn.startedAt,
        endedAt: now(),
        files,
      });
    })());
  };

  return {
    retry(repo) {
      const root = normalizedRepo(repo);
      for (const folder of skip.keys()) {
        const clean = normalizedRepo(folder);
        if (clean === root || clean.startsWith(`${root}/`)) skip.delete(folder);
      }
    },
    update(paneId, agent, status) {
      const event = turnEvent(agent ? status : undefined, open.has(paneId));
      if (event === "begin" && agent) begin(paneId, agent);
      else if (event === "finish") finish(paneId);
    },
    openPanes: () => [...open.keys()],
    async settle() {
      while (work.size) await Promise.allSettled([...work]);
    },
  };
}
