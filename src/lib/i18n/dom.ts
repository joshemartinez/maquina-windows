import { translate, useLanguage, type Lang } from "./index.ts";

/**
 * Puts the page in the chosen language. The app's text is written in Spanish; this walks the page, replaces every text
 * (and the title, placeholder, aria-label and alt of every element) that has a translation, and keeps watching so that
 * whatever React draws later is translated too. The Spanish original of each piece is remembered, so changing the
 * language again (or going back to Spanish) always starts from the original, never from a translation.
 */

const ATTRS = ["title", "placeholder", "aria-label", "alt"] as const;

/** Parts of the page whose text is data (a terminal, an editor, what you type), not interface */
const SKIP = ".xterm, textarea, [contenteditable='true'], [data-no-i18n], script, style";
/** Where not even the tooltips and placeholders are touched */
const ATTR_SKIP = ".xterm, [data-no-i18n]";

interface Piece {
  /** the Spanish text as the app wrote it */
  original: string;
  /** what this piece holds now, so a change made by someone else can be told from ours */
  shown: string;
}

const texts = new WeakMap<Text, Piece>();
const attrs = new WeakMap<Element, Map<string, Piece>>();

let lang: Lang = "es";
let observer: MutationObserver | null = null;

const skipped = (node: Node): boolean => {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return !el || el.closest(SKIP) !== null;
};

/** Keeps the spaces at both ends of the original (JSX often leaves one) */
function withSpaces(original: string, translated: string): string {
  const lead = /^\s*/.exec(original)?.[0] ?? "";
  const trail = /\s*$/.exec(original)?.[0] ?? "";
  return `${lead}${translated}${trail}`;
}

function doText(node: Text) {
  if (skipped(node)) return;
  const now = node.nodeValue ?? "";
  let rec = texts.get(node);
  // the text changed behind our back (React wrote a new one): that is the new original
  if (rec && now !== rec.shown) rec = undefined;
  const original = rec ? rec.original : now;
  if (!original.trim()) return;
  const tr = lang === "es" ? null : translate(original, lang);
  const next = tr === null ? original : withSpaces(original, tr);
  if (next !== now) node.nodeValue = next;
  if (next !== original || rec) texts.set(node, { original, shown: next });
  else texts.delete(node);
}

function doAttr(el: Element, name: string) {
  if (el.closest(ATTR_SKIP)) return;
  const now = el.getAttribute(name);
  if (now === null) return;
  let map = attrs.get(el);
  let rec = map?.get(name);
  if (rec && now !== rec.shown) rec = undefined;
  const original = rec ? rec.original : now;
  if (!original.trim()) return;
  const tr = lang === "es" ? null : translate(original, lang);
  const next = tr === null ? original : tr;
  if (next !== now) el.setAttribute(name, next);
  if (next !== original || rec) {
    if (!map) attrs.set(el, (map = new Map()));
    map.set(name, { original, shown: next });
  } else map?.delete(name);
}

function walk(root: Node) {
  if (root.nodeType === Node.TEXT_NODE) {
    doText(root as Text);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
  const base = root.nodeType === Node.DOCUMENT_NODE ? (root as Document).documentElement : (root as Element);
  // a terminal draws a lot and none of it is interface
  if (base.closest(ATTR_SKIP)) return;
  const selector = ATTRS.map((a) => `[${a}]`).join(",");
  if (base.matches(selector)) for (const a of ATTRS) doAttr(base, a);
  base.querySelectorAll(selector).forEach((el) => {
    for (const a of ATTRS) doAttr(el, a);
  });
  const walker = document.createTreeWalker(base, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => ((n as Text).nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const batch: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) batch.push(n as Text);
  batch.forEach(doText);
}

function observe() {
  observer?.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
}

/** Starts translating the page; call once, before React draws */
let started = false;
export function startDomTranslation() {
  if (started) return;
  started = true;
  observer = new MutationObserver((mutations) => {
    // text drawn for the first time must not show in Spanish even for one frame: do it right now, not on the next frame
    observer?.disconnect();
    try {
      for (const m of mutations) {
        if (m.type === "childList") m.addedNodes.forEach((n) => walk(n));
        else if (m.type === "characterData") doText(m.target as Text);
        else if (m.type === "attributes" && m.attributeName) doAttr(m.target as Element, m.attributeName);
      }
    } finally {
      observe();
    }
  });
  lang = useLanguage.getState().lang;
  document.documentElement.lang = lang === "zh" ? "zh-CN" : lang;
  // Spanish is the language the app itself is written in: there is nothing to translate, and watching every
  // mutation of the whole page (the terminal redraws constantly) would only burn CPU on every frame.
  if (lang === "es") {
    useLanguage.subscribe(syncLanguage);
    return;
  }
  observe();
  walk(document);
  useLanguage.subscribe(syncLanguage);
}

/** Reacts to the language changing: walks the whole page from the Spanish originals and, while the language is
 *  Spanish, stops watching mutations (nothing to translate until it changes again). */
function syncLanguage(state: { lang: Lang }) {
  if (state.lang === lang) return;
  lang = state.lang;
  document.documentElement.lang = lang === "zh" ? "zh-CN" : lang;
  // everything on screen again, from its Spanish original
  observer?.disconnect();
  try {
    walk(document);
  } finally {
    if (lang !== "es") observe();
  }
}
