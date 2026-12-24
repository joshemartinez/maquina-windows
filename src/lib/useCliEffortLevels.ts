import { useEffect, useState } from "react";
import { cliEffortLevels, LIVE_EFFORT_CLIS, peekCliEffortLevels } from "./cliEfforts";

/**
 * The reasoning levels `agent` accepts with `model`, "default" first: [] when it takes none, null while they are being
 * read. A null agent (none chosen or installed), or one that cannot report them, gives `fallback`.
 */
export function useCliEffortLevels(agent: string | null, model: string, fallback: string[] = []): string[] | null {
  const live = !!agent && LIVE_EFFORT_CLIS.has(agent);
  const [levels, setLevels] = useState<string[] | null>(() => (live ? peekCliEffortLevels(agent!, model) ?? null : fallback));
  useEffect(() => {
    if (!live) {
      setLevels(fallback);
      return;
    }
    const hit = peekCliEffortLevels(agent!, model);
    setLevels(hit ?? null);
    if (hit) return;
    let alive = true;
    void cliEffortLevels(agent!, model).then((list) => {
      if (alive) setLevels(list);
    });
    return () => {
      alive = false;
    };
    // the fallback is a constant list per agent; listing it would reload on every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, model, live]);
  return levels;
}
