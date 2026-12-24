/**
 * The pure part of the bot model picker: how a provider's list is named, grouped, sorted, folded and searched.
 * The picker component only draws what this returns.
 */

export interface PickerModelIn {
  id: string;
  name: string;
}

export interface PickerRow {
  id: string;
  /** What the row shows */
  name: string;
  /** Heading the row sits under ("" = no heading) */
  group: string;
  free: boolean;
}

export interface PickerGroup {
  name: string;
  rows: PickerRow[];
}

export interface PickerList {
  main: PickerGroup[];
  older: PickerGroup[];
  /** How many rows are in the older fold */
  olderCount: number;
}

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
  openai: "OpenAI",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  github: "GitHub",
  xai: "xAI",
  "x-ai": "xAI",
  llama: "Llama",
  mimo: "MiMo",
  nemotron: "Nemotron",
  claude: "Claude",
  ai: "AI",
};

const word = (w: string) => BRAND[w.toLowerCase()] ?? (/^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w);

/** A readable name for an id the provider gives no name for: "deepseek-v4-1-flash" -> "DeepSeek V4.1 Flash" */
export function prettyModelName(id: string): string {
  if (!id || id === "default") return "Predeterminado";
  const tail = id.includes("/") ? id.split("/").pop() || id : id;
  return tail
    // short version parts joined by a dash are a dotted version: opus-5-5 -> opus 5.5, v4-1 -> v4.1
    .replace(/(^|[-_ ])(v?\d{1,2})-(\d{1,2})(?=$|[-_ ])/gi, "$1$2.$3")
    .split(/[-_ ]+/)
    .filter(Boolean)
    .map(word)
    .join(" ");
}

/** Leading spaces, colons and dashes go; nothing left falls back to the id */
function cleanName(name: string, id: string): string {
  const n = name.replace(/^[\s:–—-]+/, "").trim();
  return n || id;
}

const titleCase = (s: string) => s.split(/[-_ ]+/).filter(Boolean).map(word).join(" ");

/**
 * Turns a provider's list into rows. `source` decides grouping: OpenCode ids are "service/model" (the service is the
 * heading); OpenRouter is grouped by lab ("Lab: Model" names lose the prefix). Everything else is flat.
 */
export function pickerRows(models: PickerModelIn[], source: string): PickerRow[] {
  const rows: PickerRow[] = [];
  for (const m of models) {
    if (!m.id || m.id === "default") continue;
    let name = m.name && m.name !== m.id ? cleanName(m.name, m.id) : "";
    let group = "";
    if ((source === "opencode" || source === "openrouter") && m.id.includes("/")) {
      const [head, ...rest] = m.id.split("/");
      group = titleCase(head);
      if (source === "openrouter" && name.includes(": ")) {
        const [lab, ...model] = name.split(": ");
        group = lab.trim() || group;
        name = model.join(": ").trim();
      }
      if (!name || name === m.id) name = prettyModelName(rest.join("/"));
    }
    if (!name) name = prettyModelName(m.id);
    const free = /:free$/i.test(m.id) || (source === "opencode" && /(^|[-/])free($|[-/])/i.test(m.id));
    rows.push({ id: m.id, name, group, free });
  }
  return rows;
}

/** The first number sequence of a name, as numbers: "GPT-5.5 mini" -> [5, 5] */
function versionOf(name: string): number[] | null {
  const m = name.match(/\d+(?:\.\d+)*/);
  return m ? m[0].split(".").map(Number) : null;
}

function compareVersions(a: number[] | null, b: number[] | null): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (b[i] ?? 0) - (a[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** The family a model belongs to: its name without the version and any date ("Claude Opus 5.5" -> "claude opus") */
export function familyOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(19|20)\d{2}-?\d{2}-?\d{2}\b/g, " ")
    .replace(/\d+(?:\.\d+)*/, " ")
    .replace(/\b(\d{4,}|latest|preview|exp)\b/g, " ")
    .replace(/[^a-z]+/g, " ")
    .trim();
}

/** Newest version first; no version last; ties keep the provider's order. Free rows first, groups with free first. */
function sortGroup(rows: PickerRow[]): PickerRow[] {
  return rows
    .map((r, i) => ({ r, i, v: versionOf(r.name) }))
    .sort((a, b) => Number(b.r.free) - Number(a.r.free) || compareVersions(a.v, b.v) || a.i - b.i)
    .map((x) => x.r);
}

function grouped(rows: PickerRow[]): PickerGroup[] {
  const order: string[] = [];
  const by = new Map<string, PickerRow[]>();
  for (const r of rows) {
    if (!by.has(r.group)) {
      by.set(r.group, []);
      order.push(r.group);
    }
    by.get(r.group)!.push(r);
  }
  const groups = order.map((name) => ({ name, rows: sortGroup(by.get(name)!) }));
  // groups holding a free model come first; otherwise the provider's order stays
  return groups
    .map((g, i) => ({ g, i, free: g.rows.some((r) => r.free) }))
    .sort((a, b) => Number(b.free) - Number(a.free) || a.i - b.i)
    .map((x) => x.g);
}

const matches = (r: PickerRow, q: string) => `${r.group} ${r.name} ${r.id}`.toLowerCase().includes(q);

/**
 * Splits rows into the main list and the "older models" fold: a model with a newer sibling in the same family (and
 * group) is older. The selected model is never folded. While searching nothing is folded.
 */
export function pickerList(rows: PickerRow[], selected: string, query: string): PickerList {
  const q = query.trim().toLowerCase();
  if (q) {
    return { main: grouped(rows.filter((r) => matches(r, q))), older: [], olderCount: 0 };
  }
  const newest = new Map<string, number[] | null>();
  for (const r of rows) {
    const key = `${r.group}|${familyOf(r.name)}`;
    const v = versionOf(r.name);
    const seen = newest.get(key);
    if (!newest.has(key) || compareVersions(v, seen ?? null) < 0) newest.set(key, v);
  }
  const main: PickerRow[] = [];
  const older: PickerRow[] = [];
  for (const r of rows) {
    const top = newest.get(`${r.group}|${familyOf(r.name)}`) ?? null;
    const isOlder = r.id !== selected && !r.free && compareVersions(versionOf(r.name), top) > 0;
    (isOlder ? older : main).push(r);
  }
  // a fold only makes sense with something on both sides
  if (!main.length || !older.length) return { main: grouped(rows), older: [], olderCount: 0 };
  return { main: grouped(main), older: grouped(older), olderCount: older.length };
}
