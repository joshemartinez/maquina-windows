/** Pure helpers of the vault panel (tested in Node: scripts/userVault.test.ts). */

import type { UserVaultItem } from "./userVault";

/** Lowercase text to search an item by. */
export const searchText = (item: UserVaultItem) => `${item.name} ${item.url} ${item.username} ${item.envName}`.toLowerCase();

/** "https://www.github.com/login" → "github.com" (for the subtitle); anything else as it is. */
export function siteOf(url: string): string {
  const raw = url.trim();
  if (!raw) return "";
  try { return new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./, ""); } catch { return raw; }
}

/** A URL a browser can open, or null for text that is not one. */
export function openableUrl(url: string): string | null {
  const raw = url.trim();
  if (!raw || /\s/.test(raw)) return null;
  const full = /^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`;
  try { const u = new URL(full); return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null; } catch { return null; }
}

/** An environment variable name suggested from a service name: "OpenAI" → "OPENAI_API_KEY". */
export function suggestEnvName(name: string): string {
  const base = name.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!base) return "";
  const named = /^\d/.test(base) ? `_${base}` : base;
  return /(_KEY|_TOKEN|_SECRET)$/.test(named) ? named : `${named}_API_KEY`;
}

/** "123456" → "123 456", as authenticator apps show it. */
export const formatCode = (code: string) => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

/** A strong password: 20 characters from letters, digits and symbols, from the system's secure random source. */
export function generatePassword(length = 20): string {
  const sets = ["abcdefghijkmnopqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "!@#$%*-_=+?"];
  const all = sets.join("");
  const random = new Uint32Array(length + sets.length);
  crypto.getRandomValues(random);
  const chars = sets.map((set, i) => set[random[i] % set.length]);
  for (let i = sets.length; i < length; i++) chars.push(all[random[i] % all.length]);
  // shuffle so the guaranteed characters are not always first
  for (let i = chars.length - 1; i > 0; i--) { const j = random[(i + sets.length) % random.length] % (i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join("");
}
