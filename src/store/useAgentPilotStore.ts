import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { DEFAULT_CHECK, type CheckSettings, type LoopState } from "../lib/agentPilot/checks";
import type { ReviewComment } from "../lib/agentPilot/review";
import type { Budget, LedgerEntry } from "../lib/agentPilot/usage";
import type { OsNotifyMode } from "../lib/agentPilot/osNotify";
import type { EnvVar } from "../lib/agentPilot/env";

/** What Maquina does by itself when an agent in a terminal finishes a turn. */
export interface PanePilot {
  /** Run the project's check and send failures back to the agent */
  verify: boolean;
  /** Ask another agent to review what changed */
  review: boolean;
  /** "auto" (another installed agent), an agent id, or "terminal" (the terminal AI settings) */
  reviewer: string;
  /** Send the review's comments to the author without asking */
  autoSendReview: boolean;
}

export const DEFAULT_PANE_PILOT: PanePilot = { verify: false, review: false, reviewer: "auto", autoSendReview: false };

export interface CheckResult {
  status: "running" | "passed" | "failed" | "error" | "skipped";
  command: string;
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  excerpt: string;
  /** Which fix in a row this failure asked for (1…max) */
  attempt?: number;
  sentFix?: boolean;
  gaveUp?: boolean;
  /** Why it was skipped or could not run */
  note?: string;
  at: number;
}

export interface ReviewResult {
  status: "running" | "done" | "error" | "skipped";
  reviewer: string;
  verdict?: "ok" | "cambios";
  summary?: string;
  comments?: ReviewComment[];
  /** Which answered (model or CLI), as the AI helper reports it */
  source?: string;
  error?: string;
  /** The comments went to the author */
  sent?: boolean;
  at: number;
}

export interface TurnResult {
  check?: CheckResult;
  review?: ReviewResult;
}

const MAX_RESULTS = 200;
const MAX_LEDGER = 3000;

/** The folder a check is configured for, written the same way however the path was typed. */
export const repoKey = (path: string) => path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

interface State {
  panes: Record<string, PanePilot>;
  checks: Record<string, CheckSettings>;
  results: Record<string, TurnResult>;
  ledger: LedgerEntry[];
  budgets: Record<string, Budget>;
  /** `${workspaceId}:${day}:${level}` already announced */
  budgetNoticed: Record<string, true>;
  osNotify: OsNotifyMode;
  env: Record<string, EnvVar[]>;
  /** Not kept across restarts: the fixing loop of each terminal */
  loop: Record<string, LoopState>;
  /** Not kept: reviews sent automatically in a row, per terminal */
  reviewRounds: Record<string, number>;

  pane: (paneId: string) => PanePilot;
  setPane: (paneId: string, patch: Partial<PanePilot>) => void;
  check: (repo: string) => CheckSettings;
  setCheck: (repo: string, patch: Partial<CheckSettings>) => void;
  setResult: (turnId: string, patch: Partial<TurnResult>) => void;
  patchCheck: (turnId: string, patch: Partial<CheckResult>) => void;
  patchReview: (turnId: string, patch: Partial<ReviewResult>) => void;
  addLedger: (entry: LedgerEntry) => void;
  setBudget: (workspaceId: string, budget: Budget | null) => void;
  markBudgetNoticed: (key: string) => void;
  setOsNotify: (mode: OsNotifyMode) => void;
  setEnv: (workspaceId: string, vars: EnvVar[]) => void;
  setLoop: (paneId: string, state: LoopState) => void;
  setReviewRounds: (paneId: string, rounds: number) => void;
  forgetPane: (paneId: string) => void;
}

const trimResults = (results: Record<string, TurnResult>) => {
  const ids = Object.keys(results);
  if (ids.length <= MAX_RESULTS) return results;
  const at = (r: TurnResult) => Math.max(r.check?.at ?? 0, r.review?.at ?? 0);
  const keep = ids.sort((a, b) => at(results[b]) - at(results[a])).slice(0, MAX_RESULTS);
  return Object.fromEntries(keep.map((id) => [id, results[id]]));
};

export const useAgentPilotStore = create<State>()(persist((set, get) => ({
  panes: {},
  checks: {},
  results: {},
  ledger: [],
  budgets: {},
  budgetNoticed: {},
  osNotify: "minimized",
  env: {},
  loop: {},
  reviewRounds: {},

  pane: (paneId) => get().panes[paneId] ?? DEFAULT_PANE_PILOT,
  setPane: (paneId, patch) => set((s) => ({ panes: { ...s.panes, [paneId]: { ...(s.panes[paneId] ?? DEFAULT_PANE_PILOT), ...patch } } })),
  check: (repo) => get().checks[repoKey(repo)] ?? DEFAULT_CHECK,
  setCheck: (repo, patch) => set((s) => {
    const key = repoKey(repo);
    return { checks: { ...s.checks, [key]: { ...(s.checks[key] ?? DEFAULT_CHECK), ...patch } } };
  }),
  setResult: (turnId, patch) => set((s) => ({ results: trimResults({ ...s.results, [turnId]: { ...s.results[turnId], ...patch } }) })),
  patchCheck: (turnId, patch) => set((s) => {
    const current = s.results[turnId]?.check;
    if (!current) return s;
    return { results: { ...s.results, [turnId]: { ...s.results[turnId], check: { ...current, ...patch } } } };
  }),
  patchReview: (turnId, patch) => set((s) => {
    const current = s.results[turnId]?.review;
    if (!current) return s;
    return { results: { ...s.results, [turnId]: { ...s.results[turnId], review: { ...current, ...patch } } } };
  }),
  addLedger: (entry) => set((s) => ({ ledger: [...s.ledger.filter((e) => e.id !== entry.id), entry].slice(-MAX_LEDGER) })),
  setBudget: (workspaceId, budget) => set((s) => {
    const budgets = { ...s.budgets };
    if (budget) budgets[workspaceId] = budget;
    else delete budgets[workspaceId];
    return { budgets };
  }),
  markBudgetNoticed: (key) => set((s) => {
    // only today's notices matter; older ones are dropped as new ones arrive
    const today = key.split(":")[1];
    const kept = Object.fromEntries(Object.entries(s.budgetNoticed).filter(([k]) => k.split(":")[1] === today));
    return { budgetNoticed: { ...kept, [key]: true } };
  }),
  setOsNotify: (osNotify) => set({ osNotify }),
  setEnv: (workspaceId, vars) => set((s) => ({ env: { ...s.env, [workspaceId]: vars } })),
  setLoop: (paneId, state) => set((s) => ({ loop: { ...s.loop, [paneId]: state } })),
  setReviewRounds: (paneId, rounds) => set((s) => ({ reviewRounds: { ...s.reviewRounds, [paneId]: rounds } })),
  forgetPane: (paneId) => set((s) => {
    if (!s.panes[paneId] && !s.loop[paneId]) return s;
    const panes = { ...s.panes };
    const loop = { ...s.loop };
    delete panes[paneId];
    delete loop[paneId];
    return { panes, loop };
  }),
}), {
  name: "maquina.agent.pilot.v1",
  version: 1,
  storage: createJSONStorage(() => localStorage),
  partialize: (s) => ({ panes: s.panes, checks: s.checks, results: s.results, ledger: s.ledger, budgets: s.budgets, budgetNoticed: s.budgetNoticed, osNotify: s.osNotify, env: s.env }),
  // a check or review still "running" when the app closed will never finish: say so instead of spinning forever
  merge: (persisted, current) => {
    const saved = (persisted ?? {}) as Partial<State>;
    const results: Record<string, TurnResult> = {};
    for (const [id, r] of Object.entries(saved.results ?? {})) {
      results[id] = {
        check: r.check?.status === "running" ? { ...r.check, status: "error", note: "Interrumpida al cerrar Maquina" } : r.check,
        review: r.review?.status === "running" ? { ...r.review, status: "error", error: "Interrumpida al cerrar Maquina" } : r.review,
      };
    }
    return { ...current, ...saved, results, loop: {}, reviewRounds: {} };
  },
}));

/** Stable empty values for selectors (zustand must not get a new array or object on every call). */
export const NO_ENV: EnvVar[] = [];
