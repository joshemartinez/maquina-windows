import { useEffect, useMemo, useState } from "react";
import { aiCliCatalog, type CliCatalog, type CliCatalogEntry } from "../../lib/tauriBridge";

const TTL = 10 * 60 * 1000;
const cache = new Map<string, { at: number; catalog: CliCatalog }>();
const inflight = new Map<string, Promise<CliCatalog>>();

export type Trigger = "/" | "@" | "$";

export interface MenuToken {
  trigger: Trigger;
  query: string;
  /** Where the trigger character sits in the text */
  start: number;
}

/** The `/`, `@` or `$` word the caret is in the middle of (it must start a word), if any. */
export function tokenAt(text: string, caret: number): MenuToken | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)([/@$])([^\s]*)$/.exec(before);
  if (!m) return null;
  return { trigger: m[2] as Trigger, query: m[3], start: before.length - m[3].length - 1 };
}

/** What an agent CLI offers behind `/`, `@` and `$`, read once and kept for a while. */
function useCliCatalog(agent: string, enabled: boolean) {
  const [catalog, setCatalog] = useState<CliCatalog | null>(() => cache.get(agent)?.catalog ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const hit = cache.get(agent);
    setCatalog(hit?.catalog ?? null);
    setError(null);
    if (hit && Date.now() - hit.at < TTL) return;
    let alive = true;
    setLoading(true);
    const request = inflight.get(agent) ?? aiCliCatalog(agent);
    inflight.set(agent, request);
    request
      .then((c) => {
        cache.set(agent, { at: Date.now(), catalog: c });
        if (alive) setCatalog(c);
      })
      .catch((e) => alive && setError(String(e).replace(/^Error:\s*/, "")))
      .finally(() => {
        inflight.delete(agent);
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [agent, enabled]);

  return { catalog, loading, error };
}

/** State of the suggestion list shown while the user types `/`, `@` or `$` in CLI mode. */
export function useCliMenu(agent: string, enabled: boolean, draft: string, caret: number) {
  const { catalog, loading, error } = useCliCatalog(agent, enabled);
  const token = enabled ? tokenAt(draft, caret) : null;
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  const query = token?.query ?? "";
  const trigger = token?.trigger;
  const items = useMemo<CliCatalogEntry[]>(() => {
    if (!catalog || !trigger) return [];
    const q = query.toLowerCase();
    const all = catalog.entries.filter((e) => e.trigger === trigger);
    if (!q) return all;
    const starts = all.filter((e) => e.name.toLowerCase().startsWith(q));
    const rest = all.filter((e) => !e.name.toLowerCase().startsWith(q) && (e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q)));
    return [...starts, ...rest];
  }, [catalog, trigger, query]);

  useEffect(() => {
    setIndex(0);
  }, [trigger, query, agent]);

  // a new character brings the list back after Esc
  useEffect(() => {
    setDismissed(false);
  }, [draft]);

  const open = !!token && !dismissed;
  return { open, token, items, index, setIndex, loading, error, note: catalog?.note ?? "", dismiss: () => setDismissed(true), total: catalog?.entries.filter((e) => e.trigger === trigger).length ?? 0 };
}
