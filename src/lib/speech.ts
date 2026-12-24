/** Spoken replies: turns a bot's markdown answer into plain sentences and reads them with the voices of the system. */

// ------------------------------------------------------------------ text

const SENTENCE_END = /[.!?…。！？:;,，；：]$/;

/** Plain sentences for a voice: no code, links, tables or markdown marks. */
export function cleanForSpeech(text: string): string {
  let t = text.replace(/\r\n?/g, "\n");
  t = t.replace(/(^|\n)(```|~~~)[\s\S]*?(\n\2[^\n]*|$)/g, "\n"); // fenced code, also an unclosed one
  t = t.replace(/<[^>\n]+>/g, " "); // html tags
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, " "); // images
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"); // links read as their text
  t = t.replace(/https?:\/\/\S+/g, " "); // bare addresses
  t = t.replace(/`([^`\n]+)`/g, "$1"); // inline code
  const lines = t.split("\n").map((raw) => {
    let line = raw.trim();
    if (!line) return "";
    if (line.startsWith("|")) return ""; // table rows
    if (/^([-*_]\s*){3,}$/.test(line)) return ""; // horizontal rules
    line = line.replace(/^#{1,6}\s+/, "").replace(/^(>\s*)+/, "").replace(/^([-*+]|\d+[.)])\s+/, "").replace(/^\[[ xX]\]\s+/, "");
    line = line.replace(/(\*\*|__|~~)(.+?)\1/g, "$2").replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,!?:;]|$)/g, "$1$2");
    line = line.replace(/[*_~]{2,}/g, "").replace(/(^|\s)@([\p{L}\p{N}_-]+)/gu, "$1$2");
    line = line.replace(/\s+/g, " ").trim();
    if (!line) return "";
    return SENTENCE_END.test(line) ? line : `${line}.`;
  });
  return lines.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

/** Splits a text into parts that a voice reads one after another: a short first part so it starts at once. */
export function splitForSpeech(text: string): string[] {
  const sentences = text.match(/[^.!?…。！？]+[.!?…。！？]+["')\]]*\s*|[^.!?…。！？]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  const parts: string[] = [];
  let current = "";
  let limit = 80;
  const flush = () => {
    if (current.trim()) {
      parts.push(current.trim());
      limit = Math.min(400, Math.max(80, current.length * 3));
    }
    current = "";
  };
  for (const sentence of sentences.flatMap((s) => cutLong(s, 400))) {
    if (!parts.length && !current && sentence.length >= 40) {
      current = sentence;
      flush();
      continue;
    }
    if (current && current.length + 1 + sentence.length > limit) flush();
    current = current ? `${current} ${sentence}` : sentence;
    if (!parts.length && current.length >= 40) flush();
  }
  flush();
  return parts.flatMap((p) => cutLong(p, 1000));
}

/** A sentence longer than `max` is cut at a comma or semicolon past its middle, else at a space, else anywhere. */
function cutLong(sentence: string, max: number): string[] {
  const out: string[] = [];
  let rest = sentence;
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const half = Math.floor(max / 2);
    let at = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "), head.lastIndexOf("、"));
    if (at < half) at = head.lastIndexOf(" ");
    if (at < half) at = max - 1;
    out.push(rest.slice(0, at + 1).trim());
    rest = rest.slice(at + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

const COMMON: Record<string, RegExp> = {
  es: /\b(el|la|los|las|que|de|y|en|un|una|es|por|para|con|no|lo|se|del|al|como|pero|está|son|hay|muy|también)\b/g,
  en: /\b(the|and|is|are|to|of|in|that|it|you|for|with|this|on|was|be|have|not|can|will|what)\b/g,
  pt: /\b(o|os|as|que|de|e|em|um|uma|é|não|para|com|do|da|dos|das|mas|está|são|também|você)\b/g,
  fr: /\b(le|la|les|et|est|des|une|un|que|pour|dans|pas|vous|avec|sur|ce|qui|sont|mais|aussi)\b/g,
  de: /\b(der|die|das|und|ist|nicht|ein|eine|zu|mit|den|von|sie|es|auf|auch|sind|für|dem|ich)\b/g,
  it: /\b(il|lo|gli|che|di|e|è|un|una|per|con|non|del|della|sono|anche|ma|questo|come)\b/g,
  ca: /\b(el|els|les|que|de|i|en|un|una|és|per|amb|no|del|com|però|està|són|també|això)\b/g,
  nl: /\b(de|het|een|en|is|van|dat|niet|op|te|met|voor|zijn|ook|maar|je|wat|er)\b/g,
};
const LETTERS: Record<string, RegExp> = { es: /[ñ¿¡]/g, pt: /[ãõç]/g, fr: /[èêëàùœç]/g, de: /[äöüß]/g, it: /[ìò]/g, ca: /l·l|[òè]/g };

/** The language of a text, by its script first and then by its frequent short words. */
export function detectLanguage(text: string, fallback = "en"): string {
  if (/[぀-ヿ]/.test(text)) return "ja";
  if (/[가-힯]/.test(text)) return "ko";
  if (/[؀-ۿ]/.test(text)) return "ar";
  if (/[Ͱ-Ͽ]/.test(text)) return "el";
  if (/[ऀ-ॿ]/.test(text)) return "hi";
  if (/[Ѐ-ӿ]/.test(text)) return /[їєґі]/i.test(text) ? "uk" : /[ъ]/i.test(text) && !/[ыэё]/i.test(text) ? "bg" : "ru";
  if (/[一-鿿]/.test(text)) return "zh";
  const lower = ` ${text.toLowerCase()} `;
  let best = fallback;
  let bestScore = 1;
  for (const [lang, words] of Object.entries(COMMON)) {
    const score = (lower.match(words)?.length ?? 0) + 2 * (LETTERS[lang] ? lower.match(LETTERS[lang])?.length ?? 0 : 0);
    if (score > bestScore) {
      best = lang;
      bestScore = score;
    }
  }
  return best;
}

export const SPEEDS = [1, 1.25, 1.5, 2, 0.75] as const;
export const nextSpeed = (speed: number) => SPEEDS[(SPEEDS.indexOf(speed as (typeof SPEEDS)[number]) + 1) % SPEEDS.length];
