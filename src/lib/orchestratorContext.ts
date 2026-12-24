/** Decides how much of a long conversation goes back to the model at each step. Pure, so it is tested on its own. */

export interface Msg {
  role: "user" | "assistant";
  content: string;
}

const NL = String.fromCharCode(10);

export const isResult = (m: Msg) => m.role === "user" && m.content.startsWith("Resultado de las acciones:");

/** Keeps the start and the end of a long text, which is where the useful part of terminal output and replies is */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  return `${text.slice(0, head)}${NL}… (recortado) …${NL}${text.slice(text.length - (max - head))}`;
}

/**
 * The newest turns stay whole; older replies and results shrink; and if it is still too long the oldest of those go.
 * What the user wrote is never dropped: in a long job it is the only thing that says what to do.
 */
export function compactContext(history: Msg[], budget: number, keepWhole = 6, spread = 1): Msg[] {
  const n = history.length;
  const msgs = history.map((m, i) => {
    if (i >= n - keepWhole) return m;
    // with a bigger memory the older turns are shortened less
    if (m.role === "user" && !isResult(m)) return { ...m, content: clipMiddle(m.content, 3000 * spread) };
    return { ...m, content: clipMiddle(m.content, (m.role === "assistant" ? 700 : 500) * spread) };
  });
  const size = () => msgs.reduce((s, m) => s + m.content.length + 24, 0);
  while (size() > budget) {
    const at = msgs.findIndex((m, i) => i < msgs.length - keepWhole && (m.role === "assistant" || isResult(m)));
    if (at < 0) break;
    msgs.splice(at, 1);
  }
  const first = msgs.findIndex((m) => m.role === "user");
  return first > 0 ? msgs.slice(first) : msgs;
}

export interface ContextUsage {
  /** about how many tokens travel to the model at the next step (about 4 characters each) */
  tokens: number;
  /** about how many tokens it may take before it has to leave things out */
  limit: number;
  /** 0-100: how full that is */
  percent: number;
  /** older replies and results are already shortened or left out to fit */
  trimmed: boolean;
}

const CHARS_PER_TOKEN = 4;

/**
 * How full the model's context is: the instructions plus what compactContext keeps of the conversation, against
 * the instructions plus the budget. `instructionChars` is the length of the system prompt.
 */
export function contextUsage(history: Msg[], budget: number, instructionChars = 0, spread = 1, keepWhole = 6): ContextUsage {
  const raw = history.reduce((s, m) => s + m.content.length + 24, 0);
  const kept = compactContext(history, budget, keepWhole, spread).reduce((s, m) => s + m.content.length + 24, 0);
  const sent = instructionChars + kept;
  const cap = instructionChars + budget;
  return {
    tokens: Math.round(sent / CHARS_PER_TOKEN),
    limit: Math.round(cap / CHARS_PER_TOKEN),
    percent: Math.min(100, Math.round((sent / cap) * 100)),
    trimmed: raw > kept,
  };
}

export type MemoryLevel = "normal" | "wide" | "huge" | "max";

export interface MemorySize {
  label: string;
  /** characters of conversation sent per step: through an agent CLI / through an API */
  cli: number;
  api: number;
  /** how much less the older turns are shortened */
  spread: number;
  /** how many of the newest turns always go whole */
  whole: number;
  hint: string;
}

/**
 * How much of the conversation travels to the model at each step. It is NOT the model's own window: every step sends
 * it all again, so a bigger memory spends more of the subscription or the API quota; "normal" is the thrifty default.
 */
export const MEMORY: Record<MemoryLevel, MemorySize> = {
  normal: { label: "Normal", cli: 20_000, api: 36_000, spread: 1, whole: 6, hint: "unos 5.000 tokens de conversación por paso: lo más barato" },
  wide: { label: "Amplia", cli: 120_000, api: 160_000, spread: 6, whole: 14, hint: "unos 30.000 tokens: conversaciones largas" },
  huge: { label: "Muy amplia", cli: 480_000, api: 600_000, spread: 24, whole: 30, hint: "unos 120.000 tokens: trabajos grandes" },
  max: { label: "Máxima", cli: 1_600_000, api: 2_000_000, spread: 80, whole: 60, hint: "unos 400.000 tokens: para modelos de 1M de contexto; gasta mucha cuota" },
};

export const isMemoryLevel = (v: unknown): v is MemoryLevel => typeof v === "string" && v in MEMORY;
