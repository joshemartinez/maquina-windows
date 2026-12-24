/** "Atrás (Alt+←)" → the text and the key combination, so the keys can be drawn as a keycap */
export function splitShortcut(raw: string): { text: string; keys: string | null } {
  const m = /^([\s\S]*\S)\s+\(([^()]{1,28})\)$/.exec(raw);
  if (m && /^(?:Ctrl|Alt|Mayús|Shift|Cmd|Win|Esc|Enter|Intro|Tab|Supr|F\d{1,2})(?![A-Za-zÀ-ÿ])/i.test(m[2])) return { text: m[1], keys: m[2] };
  return { text: raw, keys: null };
}
