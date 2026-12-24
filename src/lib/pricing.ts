/**
 * Price per million tokens, in USD. Providers change prices (and new models arrive) all the time, so nothing here is
 * authoritative: the user's own prices always win, and a model with no price simply shows no cost instead of a guess.
 */

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const KEY = "maquina_prices_v1";

/** Published list prices of older, well known models; matched by substring of the model id. */
const DEFAULTS: { match: RegExp; price: Price }[] = [
  { match: /opus-4-5/, price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } },
  { match: /opus-4/, price: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 } },
  { match: /sonnet-4|sonnet-3-7|sonnet-3-5/, price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { match: /haiku-4-5/, price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } },
  { match: /haiku-3-5/, price: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 } },
  { match: /gpt-4o-mini/, price: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 } },
  { match: /gpt-4o/, price: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 } },
  { match: /gpt-4\.1/, price: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } },
];

function loadOverrides(): Record<string, Price> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export function priceFor(model: string): Price | null {
  const mine = loadOverrides()[model];
  if (mine) return mine;
  // local models (Ollama, LM Studio) cost nothing per token
  return DEFAULTS.find((d) => d.match.test(model))?.price ?? null;
}

export function setPrice(model: string, price: Price | null): void {
  try {
    const all = loadOverrides();
    if (price) all[model] = price;
    else delete all[model];
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // ignore
  }
}

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function costOf(t: Tokens, p: Price): number {
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite) / 1_000_000;
}

export function compact(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)} B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)} M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)} k`;
  return String(n);
}

export function money(usd: number): string {
  return usd >= 100 ? `$${usd.toFixed(0)}` : usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`;
}
