/** Turns the parts ([Spanish, English, Chinese] rows) into one catalog for a language (1 = English, 2 = Chinese) */
export function build(parts: [string, string, string][][], column: 1 | 2): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of parts) {
    for (const row of part) {
      const key = row[0].replace(/\s+/g, " ").trim();
      if (key) out[key] = row[column];
    }
  }
  return out;
}
