/**
 * Tokens spent by the built-in AI chat (API mode), added up per day and model. Only totals are kept (never the
 * conversations), so this stays tiny in localStorage.
 */

export interface ChatUsageRow {
  day: string;
  provider: string;
  model: string;
  input: number;
  output: number;
  calls: number;
}

const KEY = "maquina_chat_usage_v1";
const KEEP_DAYS = 400;

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function loadChatUsage(): ChatUsageRow[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function recordChatUsage(provider: string, model: string, input: number | null, output: number | null): void {
  if (!input && !output) return; // the provider did not report usage: nothing honest to add
  try {
    const rows = loadChatUsage();
    const day = today();
    const row = rows.find((r) => r.day === day && r.provider === provider && r.model === model);
    if (row) {
      row.input += input ?? 0;
      row.output += output ?? 0;
      row.calls += 1;
    } else {
      rows.push({ day, provider, model, input: input ?? 0, output: output ?? 0, calls: 1 });
    }
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
    localStorage.setItem(KEY, JSON.stringify(rows.filter((r) => new Date(r.day).getTime() >= cutoff)));
  } catch {
    // statistics must never break a chat
  }
}
