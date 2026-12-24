/**
 * What each agent turn cost (tokens, and money when the model has a known price) and the daily budget of a space.
 * Pure, tested in Node.
 */

import { costOf, type Price } from "../pricing.ts";

/** Tokens of one model in one turn, as the backend reads them from the agent's own logs. */
export interface UsageSlice {
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  messages: number;
}

/** One finished agent turn in the ledger. */
export interface LedgerEntry {
  id: string;
  paneId: string;
  workspaceId: string;
  agentId: string;
  agentName: string;
  startedAt: number;
  endedAt: number;
  tokens: number;
  /** null when no model of the turn has a known price */
  cost: number | null;
  models: string[];
}

export interface Budget {
  /** Dollars per day for the agents of this space (0 or missing = no limit) */
  dailyUsd?: number;
  /** Tokens per day (0 or missing = no limit) */
  dailyTokens?: number;
  /** Over the budget, Maquina stops sending fixes, reviews and queued tasks by itself */
  pauseAutomation: boolean;
}

export const totalTokens = (rows: UsageSlice[]) => rows.reduce((sum, r) => sum + r.input + r.output + r.cache_read + r.cache_write, 0);

/** Cost of a turn, or null when none of its models has a price. Models without a price add nothing. */
export function turnCost(rows: UsageSlice[], priceFor: (model: string) => Price | null): number | null {
  let known = false;
  let sum = 0;
  for (const row of rows) {
    const price = priceFor(row.model);
    if (!price) continue;
    known = true;
    sum += costOf({ input: row.input, output: row.output, cacheRead: row.cache_read, cacheWrite: row.cache_write }, price);
  }
  return known ? sum : null;
}

/** Local calendar day of a moment: "2026-11-20". */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface Spend { tokens: number; cost: number; turns: number; priced: boolean }

/** What the agents of a space (or of every space with `workspaceId` empty) spent on one day. */
export function spendOn(ledger: LedgerEntry[], day: string, workspaceId = ""): Spend {
  const out: Spend = { tokens: 0, cost: 0, turns: 0, priced: false };
  for (const entry of ledger) {
    if (workspaceId && entry.workspaceId !== workspaceId) continue;
    if (dayKey(entry.endedAt) !== day) continue;
    out.tokens += entry.tokens;
    out.turns += 1;
    if (entry.cost !== null) { out.cost += entry.cost; out.priced = true; }
  }
  return out;
}

/** Totals grouped by a key (agent, terminal…), biggest first. */
export function groupSpend(ledger: LedgerEntry[], key: (e: LedgerEntry) => string): { key: string; tokens: number; cost: number; turns: number }[] {
  const map = new Map<string, { key: string; tokens: number; cost: number; turns: number }>();
  for (const e of ledger) {
    const k = key(e);
    const row = map.get(k) ?? { key: k, tokens: 0, cost: 0, turns: 0 };
    row.tokens += e.tokens;
    row.cost += e.cost ?? 0;
    row.turns += 1;
    map.set(k, row);
  }
  return [...map.values()].sort((a, b) => b.tokens - a.tokens);
}

export type BudgetLevel = "none" | "ok" | "warn" | "over";

/** How a day's spending compares with the budget: "warn" from 80 %, "over" from 100 %. The tighter limit decides. */
export function budgetLevel(spend: Spend, budget: Budget | undefined): { level: BudgetLevel; ratio: number } {
  const ratios: number[] = [];
  if (budget?.dailyUsd && budget.dailyUsd > 0 && spend.priced) ratios.push(spend.cost / budget.dailyUsd);
  if (budget?.dailyTokens && budget.dailyTokens > 0) ratios.push(spend.tokens / budget.dailyTokens);
  if (!ratios.length) return { level: budget && (budget.dailyUsd || budget.dailyTokens) ? "ok" : "none", ratio: 0 };
  const ratio = Math.max(...ratios);
  return { level: ratio >= 1 ? "over" : ratio >= 0.8 ? "warn" : "ok", ratio };
}
