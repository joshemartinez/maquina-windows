function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export interface SpellcheckResult {
  word: string;
  misspelled: boolean;
  suggestions: string[];
  language: string | null;
}

export type WordTarget =
  | {
      kind: "contenteditable";
      word: string;
      editableRoot: HTMLElement;
      range: Range;
    }
  | {
      kind: "input";
      word: string;
      editableRoot: HTMLInputElement | HTMLTextAreaElement;
      start: number;
      end: number;
    };

export interface WordBounds {
  start: number;
  end: number;
  word: string;
}

const LETTER_RE = /[\p{L}\p{M}]/u;
const JOINER_RE = /['’-]/;
const CODE_ADJACENT_RE = /[\d_@]/;
const NON_SPELLCHECK_INPUT_TYPES = new Set([
  "password",
  "email",
  "url",
  "number",
  "tel",
  "date",
  "datetime-local",
  "month",
  "time",
  "week",
  "color",
  "range",
  "file",
  "checkbox",
  "radio",
  "hidden",
  "submit",
  "button",
  "reset",
]);

function isWordLetter(ch: string | undefined): boolean {
  return Boolean(ch && LETTER_RE.test(ch));
}

function isInternalJoiner(text: string, index: number): boolean {
  const ch = text[index];
  if (!ch || !JOINER_RE.test(ch)) return false;
  return isWordLetter(text[index - 1]) && isWordLetter(text[index + 1]);
}

function isUrlOrEmailToken(token: string): boolean {
  return /^(https?:\/\/|www\.|mailto:)/i.test(token) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(token);
}

/**
 * Finds the natural-language word containing `offset` inside `text`.
 * Supports Unicode letters/accents and internal hyphens/apostrophes while skipping numbers,
 * code identifiers (`foo_bar`, `v2`), URLs, and emails.
 */
export function findWordBoundsInText(text: string, rawOffset: number): WordBounds | null {
  if (!text) return null;
  const clamped = Math.max(0, Math.min(rawOffset, text.length));

  let anchor = -1;
  if (clamped < text.length && isWordLetter(text[clamped])) {
    anchor = clamped;
  } else if (clamped > 0 && isWordLetter(text[clamped - 1])) {
    anchor = clamped - 1;
  } else if (clamped < text.length && isInternalJoiner(text, clamped)) {
    anchor = clamped;
  }
  if (anchor < 0) return null;

  let start = anchor;
  while (start > 0 && (isWordLetter(text[start - 1]) || isInternalJoiner(text, start - 1))) {
    start--;
  }

  let end = anchor + 1;
  while (end < text.length && (isWordLetter(text[end]) || isInternalJoiner(text, end))) {
    end++;
  }

  // Trim any trailing/leading joiner that wasn't flanked after expansion
  while (start < end && !isWordLetter(text[start])) start++;
  while (end > start && !isWordLetter(text[end - 1])) end--;

  const word = text.slice(start, end);
  if (word.length < 2 || word.length > 128) return null;

  // Skip tokens attached to digits, underscores, or email addresses (e.g. `foo_bar`, `v2`, `user@host`)
  if ((start > 0 && CODE_ADJACENT_RE.test(text[start - 1])) || (end < text.length && CODE_ADJACENT_RE.test(text[end]))) {
    return null;
  }

  // Check the surrounding whitespace-delimited token for URLs/emails
  let tokStart = start;
  while (tokStart > 0 && !/\s/.test(text[tokStart - 1])) tokStart--;
  let tokEnd = end;
  while (tokEnd < text.length && !/\s/.test(text[tokEnd])) tokEnd++;
  const surrounding = text.slice(tokStart, tokEnd);
  if (isUrlOrEmailToken(surrounding)) return null;

  return { start, end, word };
}

/** Finds the outermost editable root (`input`, `textarea`, or top-level `contenteditable` element). */
export function findEditableRoot(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el;
  if (!el.isContentEditable) return null;
  let cur: HTMLElement = el;
  while (cur.parentElement && cur.parentElement.isContentEditable) {
    cur = cur.parentElement;
  }
  return cur;
}

/** Whether spelling suggestions should be offered for a right-click on `el`. */
export function isSpellcheckableElement(el: HTMLElement | null): boolean {
  const root = findEditableRoot(el);
  if (!root || !el) return false;

  if (root instanceof HTMLInputElement) {
    if (root.readOnly || root.disabled) return false;
    const type = (root.type || "text").toLowerCase();
    if (NON_SPELLCHECK_INPUT_TYPES.has(type)) return false;
  } else if (root instanceof HTMLTextAreaElement) {
    if (root.readOnly || root.disabled) return false;
  } else {
    if (el.closest('[contenteditable="false"]')) return false;
    if (el.closest("code, pre, [data-note-codeblock]")) return false;
  }

  // Respect explicit spellcheck="false" on the target or any ancestor up to the editable root
  let cur: HTMLElement | null = el;
  while (cur) {
    const attr = cur.getAttribute("spellcheck");
    if (attr === "false") return false;
    if (attr === "true" || attr === "") return true;
    if (cur === root) break;
    cur = cur.parentElement;
  }

  return root.spellcheck !== false;
}

function caretFromPoint(x: number, y: number): { node: Node; offset: number } | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (px: number, py: number) => Range | null;
    caretPositionFromPoint?: (px: number, py: number) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(x, y);
    if (range) return { node: range.startContainer, offset: range.startOffset };
  }
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos) return { node: pos.offsetNode, offset: pos.offset };
  }
  return null;
}

function pointNearRects(rects: DOMRectList, x: number, y: number, tolerance = 8): boolean {
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (
      r.width > 0 &&
      r.height > 0 &&
      x >= r.left - tolerance &&
      x <= r.right + tolerance &&
      y >= r.top - tolerance &&
      y <= r.bottom + tolerance
    ) {
      return true;
    }
  }
  return false;
}

function resolveTextNodeAtCaret(node: Node, offset: number): { textNode: Text; offset: number } | null {
  if (node.nodeType === Node.TEXT_NODE) {
    return { textNode: node as Text, offset };
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node as Element;
    const at = el.childNodes[offset];
    if (at && at.nodeType === Node.TEXT_NODE) {
      return { textNode: at as Text, offset: 0 };
    }
    const prev = offset > 0 ? el.childNodes[offset - 1] : null;
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      const text = prev as Text;
      return { textNode: text, offset: text.data.length };
    }
  }
  return null;
}

/**
 * Extracts the exact word and DOM/input range under a right-click inside an editable element.
 * Returns `null` when the click is on whitespace, inside code, or over a multi-word selection.
 */
export function extractWordAtContextClick(
  el: HTMLElement | null,
  clientX: number,
  clientY: number
): WordTarget | null {
  if (!el || !isSpellcheckableElement(el)) return null;
  const editableRoot = findEditableRoot(el);
  if (!editableRoot) return null;

  if (editableRoot instanceof HTMLInputElement || editableRoot instanceof HTMLTextAreaElement) {
    const start = editableRoot.selectionStart ?? 0;
    const end = editableRoot.selectionEnd ?? 0;
    if (start !== end) {
      const selected = editableRoot.value.slice(start, end);
      const trimmed = selected.trim();
      if (!trimmed || /\s/.test(trimmed)) return null;
      const lead = selected.length - selected.trimStart().length;
      const bounds = findWordBoundsInText(editableRoot.value, start + lead);
      if (!bounds || bounds.word !== trimmed) return null;
      return { kind: "input", word: bounds.word, editableRoot, start: bounds.start, end: bounds.end };
    }
    if (document.activeElement !== editableRoot) return null;
    const bounds = findWordBoundsInText(editableRoot.value, start);
    if (!bounds) return null;
    return { kind: "input", word: bounds.word, editableRoot, start: bounds.start, end: bounds.end };
  }

  // contentEditable: skip spellcheck if the user selected a multi-word phrase
  const sel = window.getSelection();
  const selText = sel?.toString().trim() ?? "";
  if (selText && /\s/.test(selText)) return null;

  const caret = caretFromPoint(clientX, clientY);
  if (!caret) return null;

  const resolved = resolveTextNodeAtCaret(caret.node, caret.offset);
  if (!resolved) return null;

  const { textNode, offset } = resolved;
  if (!editableRoot.contains(textNode)) return null;
  const parentEl = textNode.parentElement;
  if (!parentEl || !isSpellcheckableElement(parentEl)) return null;

  const bounds = findWordBoundsInText(textNode.data, offset);
  if (!bounds) return null;

  const range = document.createRange();
  range.setStart(textNode, bounds.start);
  range.setEnd(textNode, bounds.end);

  // Guard against right-clicking in blank margin space where caretRangeFromPoint clamps to EOL
  const rects = range.getClientRects();
  if (rects.length > 0 && !pointNearRects(rects, clientX, clientY, 8)) {
    return null;
  }

  return { kind: "contenteditable", word: bounds.word, editableRoot, range };
}

/** Sets a controlled React `<input>` or `<textarea>` value via its native prototype setter. */
export function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
  caretPos?: number
): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, nextValue);
  else el.value = nextValue;
  if (typeof caretPos === "number") {
    el.setSelectionRange(caretPos, caretPos);
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Replaces the target word with `replacement` while preserving undo history (`Ctrl+Z`)
 * and firing `input` so controlled editors (including `NotesSnippetsWidget`) sync immediately.
 */
export function replaceWordTarget(target: WordTarget, replacement: string): boolean {
  if (target.kind === "input") {
    const el = target.editableRoot;
    if (!el.isConnected) return false;
    el.focus({ preventScroll: true });
    el.setSelectionRange(target.start, target.end);
    let ok = false;
    try {
      ok = document.execCommand("insertText", false, replacement);
    } catch {
      ok = false;
    }
    if (!ok) {
      const nextValue = el.value.slice(0, target.start) + replacement + el.value.slice(target.end);
      setNativeInputValue(el, nextValue, target.start + replacement.length);
    }
    return true;
  }

  const { editableRoot, range } = target;
  if (!editableRoot.isConnected || !range.startContainer.isConnected || !editableRoot.contains(range.startContainer)) {
    return false;
  }
  editableRoot.focus({ preventScroll: true });
  const sel = window.getSelection();
  if (!sel) return false;
  sel.removeAllRanges();
  sel.addRange(range);

  let ok = false;
  try {
    ok = document.execCommand("insertText", false, replacement);
  } catch {
    ok = false;
  }
  if (!ok) {
    range.deleteContents();
    const textNode = document.createTextNode(replacement);
    range.insertNode(textNode);
    const after = document.createRange();
    after.setStartAfter(textNode);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
    editableRoot.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return true;
}

/** Forces the webview to re-evaluate red spellcheck underlines after adding a word to the dictionary. */
export function refreshElementSpellcheck(el: HTMLElement): void {
  if (!el.isConnected) return;
  const scrollContainer = el.parentElement;
  const prevScrollTop = scrollContainer?.scrollTop ?? 0;

  el.spellcheck = false;
  // Force style/layout flush so Chromium drops cached spelling markers
  void el.offsetWidth;

  window.requestAnimationFrame(() => {
    if (!el.isConnected) return;
    el.spellcheck = true;
    el.focus({ preventScroll: true });
    if (scrollContainer) scrollContainer.scrollTop = prevScrollTop;
  });
}

/** Collects ordered BCP-47 language hints from the element, document, and browser. */
export function collectSpellcheckLanguages(el: HTMLElement | null): string[] {
  const raw: string[] = [];
  const elLang = el?.closest("[lang]")?.getAttribute("lang")?.trim();
  if (elLang) raw.push(elLang);
  const docLang = typeof document !== "undefined" ? document.documentElement?.lang?.trim() : "";
  if (docLang) raw.push(docLang);
  if (typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages)) raw.push(...navigator.languages);
    else if (navigator.language) raw.push(navigator.language);
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of raw) {
    const clean = tag.trim();
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

export async function checkWordSpelling(
  word: string,
  languages: string[]
): Promise<SpellcheckResult | null> {
  if (!word || !isTauriRuntime()) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<SpellcheckResult>("spellcheck_word", { word, languages });
  } catch {
    return null;
  }
}

export async function addWordToDictionary(
  word: string,
  language: string | null,
  languages: string[]
): Promise<boolean> {
  if (!word || !isTauriRuntime()) return false;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("spellcheck_add_word", { word, language, languages });
    return true;
  } catch {
    return false;
  }
}
