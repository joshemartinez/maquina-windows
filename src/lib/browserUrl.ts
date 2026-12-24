/** Address-bar logic for the embedded browser: what you typed -> the page to load. */

export type SearchEngineId = "google" | "duckduckgo" | "brave" | "bing";

export interface SearchEngine {
  id: SearchEngineId;
  label: string;
  homeUrl: string;
  buildUrl: (query: string) => string;
}

export const SEARCH_ENGINES: SearchEngine[] = [
  {
    id: "google",
    label: "Google",
    homeUrl: "https://www.google.com",
    buildUrl: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  },
  {
    id: "duckduckgo",
    label: "DuckDuckGo",
    homeUrl: "https://duckduckgo.com",
    buildUrl: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
  },
  {
    id: "brave",
    label: "Brave",
    homeUrl: "https://search.brave.com",
    buildUrl: (q) => `https://search.brave.com/search?q=${encodeURIComponent(q)}`,
  },
  {
    id: "bing",
    label: "Bing",
    homeUrl: "https://www.bing.com",
    buildUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  },
];

/** Engines saved by older versions (YouTube, GitHub) fall back to the first one. */
export function engineById(id: string | undefined): SearchEngine {
  return SEARCH_ENGINES.find((e) => e.id === id) ?? SEARCH_ENGINES[0];
}

// file extensions that look like "domain.tld" but are almost always a file or a search term
const NOT_TLDS = new Set([
  "txt", "md", "js", "ts", "tsx", "jsx", "json", "py", "rs", "go", "java", "c", "cpp", "h", "cs", "rb", "php", "sh",
  "ps1", "bat", "cmd", "exe", "dll", "zip", "rar", "7z", "gz", "tar", "pdf", "doc", "docx", "xls", "xlsx", "ppt",
  "pptx", "png", "jpg", "jpeg", "gif", "svg", "webp", "mp3", "mp4", "mkv", "avi", "log", "ini", "yml", "yaml", "toml",
  "lock", "css", "scss", "html", "htm", "xml", "csv", "sql", "db", "bak", "tmp", "env", "gitignore",
]);

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isIPv4(host: string): boolean {
  const m = IPV4.exec(host);
  return !!m && m.slice(1).every((part) => Number(part) <= 255);
}

/** Splits "host:port/path?query#hash" into its pieces (no scheme). */
function splitAuthority(input: string): { host: string; port: string; rest: string } | null {
  const m = /^(\[[0-9a-f:]+\]|[^\s/?#:]+)(?::(\d{1,5}))?([/?#].*)?$/i.exec(input);
  if (!m) return null;
  return { host: m[1], port: m[2] ?? "", rest: m[3] ?? "" };
}

function isValidHttpUrl(text: string): boolean {
  try {
    const u = new URL(text);
    return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname;
  } catch {
    return false;
  }
}

/**
 * Turns whatever was typed into a page or a search:
 * - "" or "about:blank"  -> "" (blank tab)
 * - full http(s) address -> as typed
 * - localhost, 127.0.0.1, IPs, ":3000", "mi-pc:8080" -> http://
 * - "example.com/path"   -> https://
 * - anything else        -> a search in the chosen engine
 * Other schemes (javascript:, data:, file:...) are searched, never loaded.
 */
export function resolveOmniboxInput(rawInput: string, engineId: string | undefined): string {
  const typed = rawInput.trim();
  if (!typed || typed.toLowerCase() === "about:blank") return "";

  const search = () => engineById(engineId).buildUrl(typed);

  // :3000 shortcut for localhost
  if (/^:\d{2,5}(\/.*)?$/.test(typed)) return `http://localhost${typed}`;

  if (/^https?:\/\//i.test(typed)) return isValidHttpUrl(typed) ? typed : search();

  // any other explicit scheme (not host:port) is a search, never a navigation
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(typed) && !/^[a-z0-9.-]+:\d/i.test(typed)) return search();

  if (/\s/.test(typed)) return search();

  const parts = splitAuthority(typed);
  if (!parts) return search();
  const { host, port } = parts;
  const lowerHost = host.toLowerCase();

  const isLocalName = lowerHost === "localhost" || lowerHost.endsWith(".localhost") || lowerHost.endsWith(".local");
  if (isLocalName || isIPv4(host) || /^\[[0-9a-f:]+\]$/i.test(host)) {
    return isValidHttpUrl(`http://${typed}`) ? `http://${typed}` : search();
  }

  // intranet-style names and dev servers: "mi-servidor:8080"
  if (port && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/i.test(host)) {
    return isValidHttpUrl(`http://${typed}`) ? `http://${typed}` : search();
  }

  // domain.tld with a real-looking TLD
  const labels = lowerHost.split(".");
  if (labels.length >= 2 && labels.every((l) => /^[a-z0-9-]+$/.test(l) && !l.startsWith("-") && !l.endsWith("-"))) {
    const tld = labels[labels.length - 1];
    const looksLikeTld = /^(?:[a-z]{2,24}|xn--[a-z0-9]+)$/.test(tld);
    const hasPath = parts.rest.length > 0;
    if (looksLikeTld && (!NOT_TLDS.has(tld) || hasPath)) {
      return isValidHttpUrl(`https://${typed}`) ? `https://${typed}` : search();
    }
  }

  return search();
}

export interface AddressInfo {
  /** "secure" (https), "insecure" (http on a public host), "local" (this machine / private network) or "none" */
  kind: "secure" | "insecure" | "local" | "none";
  host: string;
}

export function describeAddress(url: string): AddressInfo {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const local =
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host === "::1" ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (u.protocol === "https:") return { kind: "secure", host };
    if (u.protocol === "http:") return { kind: local ? "local" : "insecure", host };
  } catch {
    // not an address
  }
  return { kind: "none", host: "" };
}
