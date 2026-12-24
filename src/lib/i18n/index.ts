import { create } from "zustand";
import en from "./en.ts";
import zh from "./zh.ts";

/**
 * Languages of the interface. The text of the app is written in Spanish in the code; the other languages are catalogs
 * that map each Spanish text to its translation. A catalog key may hold `{name}` placeholders, which match any text
 * (so "Cambios {n}" covers "Cambios 12") and are carried over into the translation.
 */
export type Lang = "es" | "en" | "zh";

export const LANGUAGES: { id: Lang; native: string; spanish: string }[] = [
  { id: "es", native: "Español", spanish: "Español" },
  { id: "en", native: "English", spanish: "Inglés" },
  { id: "zh", native: "中文（简体）", spanish: "Chino (simplificado)" },
];

const KEY = "maquina.language.v1";

function initial(): Lang {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === "es" || stored === "en" || stored === "zh") return stored;
  } catch {
    // storage blocked: Spanish
  }
  return "es";
}

interface LangState {
  lang: Lang;
  setLang: (lang: Lang) => void;
}

function createLanguageStore() {
  return create<LangState>((set) => ({
    lang: initial(),
    setLang: (lang) => {
      try {
        localStorage.setItem(KEY, lang);
      } catch {
        // not remembered
      }
      set({ lang });
    },
  }));
}

// One store for the whole page, even if the development server happens to load this file twice (hot reload stamps)
const shared = globalThis as unknown as { __maquinaLanguage?: ReturnType<typeof createLanguageStore> };
export const useLanguage = (shared.__maquinaLanguage ??= createLanguageStore());

/* ---------- looking a text up ---------- */

const CATALOGS: Record<Exclude<Lang, "es">, Record<string, string>> = { en, zh };

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Pattern {
  re: RegExp;
  names: string[];
  value: string;
}

/** Compiled `{name}` entries of each catalog, the most specific (longest) first */
const PATTERNS: Record<Exclude<Lang, "es">, Pattern[]> = { en: compile(en), zh: compile(zh) };

function compile(catalog: Record<string, string>): Pattern[] {
  const out: Pattern[] = [];
  for (const [key, value] of Object.entries(catalog)) {
    if (!/\{\w+\}/.test(key)) continue;
    const names: string[] = [];
    const source = key
      .split(/(\{\w+\})/)
      .map((part) => {
        const m = /^\{(\w+)\}$/.exec(part);
        if (!m) return escapeRe(part);
        names.push(m[1]);
        return "(.+?)";
      })
      .join("");
    out.push({ re: new RegExp(`^${source}$`), names, value });
  }
  return out.sort((a, b) => b.re.source.length - a.re.source.length);
}

/** The translation of a Spanish text, or null when there is none (or the language is Spanish) */
export function translate(spanish: string, lang: Lang): string | null {
  if (lang === "es") return null;
  const text = collapse(spanish);
  if (!text) return null;
  const exact = CATALOGS[lang][text];
  if (exact !== undefined) return exact;
  for (const p of PATTERNS[lang]) {
    const m = p.re.exec(text);
    if (!m) continue;
    const vars: Record<string, string> = {};
    p.names.forEach((name, i) => {
      // a captured piece may itself be a known text ("{state}" = "activado")
      vars[name] = translate(m[i + 1], lang) ?? m[i + 1];
    });
    return p.value.replace(/\{(\w+)\}/g, (_all, name: string) => vars[name] ?? "");
  }
  return null;
}

/**
 * Text for code that builds strings itself (a notification, a title): the Spanish text, with `{name}` values filled in,
 * in the language chosen now. Texts shown on screen need nothing: the page translates them as they appear.
 */
export function t(spanish: string, vars: Record<string, string | number> = {}): string {
  const lang = useLanguage.getState().lang;
  const base = lang === "es" ? spanish : (CATALOGS[lang][collapse(spanish)] ?? translate(spanish, lang) ?? spanish);
  return base.replace(/\{(\w+)\}/g, (all, name: string) => (name in vars ? String(vars[name]) : all));
}

/** Locale for dates and numbers in the chosen language */
export function currentLocale(): string {
  const lang = useLanguage.getState().lang;
  return lang === "zh" ? "zh-CN" : lang === "en" ? "en-US" : "es-ES";
}
