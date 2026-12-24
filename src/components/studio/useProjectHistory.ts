import { useCallback, useEffect, useRef, useState } from "react";
import type { Project } from "../../lib/studio/types";

interface History {
  present: Project;
  past: Project[];
  future: Project[];
}

const LIMIT = 100;
const COALESCE_MS = 700;

/**
 * The project being edited, with undo and redo. Changes that come in a stream (dragging a slider or a block of the
 * timeline) pass the same `key` and end up as one step.
 */
export function useProjectHistory(initial: Project, onChange: (p: Project) => void) {
  const [h, setH] = useState<History>({ present: initial, past: [], future: [] });
  const last = useRef<{ key: string; at: number } | null>(null);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;

  const update = useCallback((mutate: (draft: Project) => Project, key?: string) => {
    setH((cur) => {
      const next = mutate(cur.present);
      if (next === cur.present) return cur;
      const now = Date.now();
      const joins = key && last.current && last.current.key === key && now - last.current.at < COALESCE_MS;
      last.current = key ? { key, at: now } : null;
      return { present: next, past: joins ? cur.past : [...cur.past, cur.present].slice(-LIMIT), future: [] };
    });
  }, []);

  /** A change that is not an editing step (for example fixing the duration once the video has loaded) */
  const silent = useCallback((mutate: (draft: Project) => Project) => {
    setH((cur) => {
      const next = mutate(cur.present);
      return next === cur.present ? cur : { ...cur, present: next };
    });
  }, []);

  const undo = useCallback(() => {
    last.current = null;
    setH((cur) => (cur.past.length ? { present: cur.past[cur.past.length - 1], past: cur.past.slice(0, -1), future: [cur.present, ...cur.future] } : cur));
  }, []);

  const redo = useCallback(() => {
    last.current = null;
    setH((cur) => (cur.future.length ? { present: cur.future[0], past: [...cur.past, cur.present], future: cur.future.slice(1) } : cur));
  }, []);

  // saved a moment after the last change
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const id = setTimeout(() => changeRef.current(h.present), 800);
    return () => clearTimeout(id);
  }, [h.present]);

  return { project: h.present, update, silent, undo, redo, canUndo: h.past.length > 0, canRedo: h.future.length > 0 };
}
