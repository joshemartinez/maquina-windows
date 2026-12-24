import { validateAvatar, type AvatarDefinition } from "open-bot-avatar";

/** What you can make yourself: Open Bot Avatar definitions, checked by the package's own validation before they are kept */

export const MAX_CUSTOM = 40;
/** A definition is a few hundred bytes; anything bigger than this is not one */
export const MAX_JSON_BYTES = 100_000;

export interface Eyes {
  x: number;
  y: number;
  spacing: number;
  scale: number;
}

export interface CustomBot {
  id: string;
  name: string;
  /** the silhouette, as the validation normalised it */
  path: string;
  eyes: Eyes;
  /** the colour it starts with */
  color: string;
}

export type Checked = { ok: true; def: AvatarDefinition } | { ok: false; errors: string[] };

export const toDefinition = (b: { id: string; name: string; path: string; eyes: Eyes }): unknown => ({ version: 1, id: b.id, name: b.name, body: { path: b.path }, eyes: { ...b.eyes } });

/** The package's validation: either the normalised definition or what is wrong with it */
export function check(input: unknown): Checked {
  const r = validateAvatar(input);
  return r.ok ? { ok: true, def: r.value } : { ok: false, errors: r.errors };
}

/** JSON text (a file or something pasted) -> a valid definition, or why not */
export function parseBotJson(text: string): Checked {
  if (text.length > MAX_JSON_BYTES) return { ok: false, errors: ["that text is too big to be a bot"] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["that is not valid JSON"] };
  }
  return check(raw);
}

export const slugify = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28)
    .replace(/-+$/g, "");

/** An id for a bot of yours, "mi-<name>", that nothing in `taken` uses (so it never clashes with the library's) */
export function uniqueId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const root = `mi-${slugify(name) || "bot"}`;
  let id = root;
  for (let n = 2; used.has(id); n++) id = `${root}-${n}`;
  return id;
}

/** The colours new bots take turns to start with */
export const START_COLORS = ["#ff6a1a", "#1f7cf2", "#8b5cf6", "#1fbf68", "#f2384b", "#14b3a5", "#ec4899", "#f8a01c"];

const hex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

/** A saved bot read back from storage: kept only if it still passes validation (the id and colour are its own) */
export function readSaved(raw: unknown): CustomBot | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const eyes = o.eyes as Record<string, unknown> | undefined;
  if (!eyes || typeof o.id !== "string" || typeof o.name !== "string" || typeof o.path !== "string") return null;
  const r = check(toDefinition({ id: o.id, name: o.name, path: o.path, eyes: { x: Number(eyes.x), y: Number(eyes.y), spacing: Number(eyes.spacing), scale: Number(eyes.scale) } }));
  if (!r.ok || !o.id.startsWith("mi-")) return null;
  return { id: r.def.id, name: r.def.name, path: r.def.body.path, eyes: { ...r.def.eyes }, color: hex(o.color) ? o.color.toLowerCase() : START_COLORS[0] };
}
