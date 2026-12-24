import type { ModelInfo } from "./tauriBridge";

/** Where a model list comes from: an agent CLI or an API provider */
export type ModelSource = string;

export interface GroupedModel {
  model: ModelInfo;
  /** Heading the model sits under; none = shown loose at the top */
  group?: string;
}

/** Lists this short are shown flat: headings would only get in the way */
const FLAT_BELOW = 9;
const CLAUDE_FAMILIES = ["fable", "opus", "sonnet", "haiku"];
/** Families first, in this order; the rest follow as they come */
const FIRST = ["Fable", "Opus", "Sonnet", "Haiku"];
const OTHERS = "Otros";

const BRAND: Record<string, string> = {
  gpt: "GPT",
  glm: "GLM",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  kimi: "Kimi",
  qwen: "Qwen",
  gemini: "Gemini",
  grok: "Grok",
  mistral: "Mistral",
  nemotron: "Nemotron",
  mimo: "MiMo",
  llama: "Llama",
  claude: "Claude",
};

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function claudeFamily(id: string): string | null {
  const lower = id.toLowerCase();
  if (CLAUDE_FAMILIES.includes(lower)) return lower;
  if (!lower.includes("claude")) return null;
  return CLAUDE_FAMILIES.find((f) => lower.includes(f)) ?? null;
}

function groupOf(m: ModelInfo, source: ModelSource): string | undefined {
  const id = m.id;
  if (id === "default") return undefined;

  const family = claudeFamily(id);
  if (family) return source === "claude" || source === "anthropic" ? cap(family) : `Claude ${cap(family)}`;

  if (source === "openrouter" || source === "opencode") {
    // "vendor/model" ids: the vendor is the family
    if (id.includes("/")) return cap(id.split("/")[0]);
  }
  if (source === "ollama" || source === "lmstudio") return id.split(":")[0];
  if (source === "openai") {
    const gpt = /^gpt-(\d+)/.exec(id);
    if (gpt) return `GPT-${gpt[1]}`;
    if (/^o\d/.test(id)) return "Razonamiento (o)";
    if (id.startsWith("chatgpt")) return "ChatGPT";
    return OTHERS;
  }
  const first = id.split(/[-_/]/)[0].toLowerCase();
  return BRAND[first] ?? cap(first);
}

/** Numbers in an id (dates left out), to put the newest version first */
function version(id: string): number[] {
  return (id.match(/\d+(?:\.\d+)*/g) ?? [])
    .flatMap((n) => n.split(".").map(Number))
    .filter((n) => n < 10_000_000);
}

/** Newest first; ids without any number (the "opus", "sonnet"… aliases) lead */
function newestFirst(a: ModelInfo, b: ModelInfo): number {
  const va = version(a.id);
  const vb = version(b.id);
  if (!va.length !== !vb.length) return va.length ? 1 : -1;
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? -1) - (va[i] ?? -1);
    if (d) return d;
  }
  return a.id.localeCompare(b.id);
}

/**
 * Puts a long list of models under headings by family (Opus, Sonnet… / GPT-5… / the vendor), newest first inside
 * each. Short lists stay flat and in the order they came.
 */
export function groupModels(models: ModelInfo[], source: ModelSource): GroupedModel[] {
  if (models.length < FLAT_BELOW) return models.map((model) => ({ model }));

  const buckets = new Map<string, ModelInfo[]>();
  const loose: ModelInfo[] = [];
  for (const m of models) {
    const g = groupOf(m, source);
    if (!g) loose.push(m);
    else buckets.set(g, [...(buckets.get(g) ?? []), m]);
  }
  // a heading for a single model is just noise
  for (const [g, list] of [...buckets]) {
    if (list.length < 2 && !FIRST.includes(g) && !g.startsWith("Claude ")) {
      buckets.delete(g);
      buckets.set(OTHERS, [...(buckets.get(OTHERS) ?? []), ...list]);
    }
  }

  const names = [...buckets.keys()].sort((a, b) => {
    const rank = (g: string) => {
      const i = FIRST.findIndex((f) => g === f || g === `Claude ${f}`);
      return g === OTHERS ? 1000 : i < 0 ? 100 : i;
    };
    return rank(a) - rank(b);
  });

  const out: GroupedModel[] = loose.map((model) => ({ model }));
  for (const g of names) {
    const list = [...(buckets.get(g) ?? [])].sort(newestFirst);
    const label = `${g} (${list.length})`;
    for (const model of list) out.push({ model, group: label });
  }
  return out;
}
