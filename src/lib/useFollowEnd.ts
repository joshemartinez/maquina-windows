import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** how close to the end still counts as being at the end */
const AT_END = 72;
/** how far from it before a way back is offered */
const FAR = 140;
/** a smooth scroll that never says it ended (older engines) */
const GLIDE_LIMIT = 900;

/** What a scroll means: being at the very end follows it, going up lets go at once (or an answer being written would
 *  keep pulling back whoever tries to leave), coming down near the end follows again, and anything else (the content
 *  growing, or messages getting their real height as they come into view) changes nothing. */
export function followsAfterScroll(following: boolean, before: number, top: number, left: number): boolean {
  if (left <= 1) return true;
  if (top < before - 1) return false;
  return following || (top > before && left < AT_END);
}

/**
 * Keeps a conversation at its end while it grows, until the user scrolls up. Messages out of sight only have an
 * estimated height (`content-visibility`), so the end moves as they are drawn: it is followed by size, not by message.
 */
export function useFollowEnd(boxRef: RefObject<HTMLElement | null>, { paused = false, ready = true }: { paused?: boolean; ready?: boolean } = {}) {
  const following = useRef(true);
  const before = useRef(0);
  const gliding = useRef(0);
  /** the next scroll event is of its own making: asking for the size again would lay the page out twice per frame */
  const own = useRef(false);
  const held = useRef(paused);
  held.current = paused;
  const [away, setAway] = useState(false);

  const toEnd = useCallback((smooth = false) => {
    const box = boxRef.current;
    if (!box) return;
    following.current = true;
    setAway(false);
    window.clearTimeout(gliding.current);
    gliding.current = 0;
    if (smooth && box.scrollHeight - box.scrollTop - box.clientHeight > 1) {
      // the glide is left to finish; what grew meanwhile is caught up with when it ends
      gliding.current = window.setTimeout(() => { gliding.current = 0; if (following.current && !held.current) box.scrollTop = box.scrollHeight; }, GLIDE_LIMIT);
      box.scrollTo({ top: box.scrollHeight, behavior: "smooth" });
    } else box.scrollTop = box.scrollHeight;
  }, [boxRef]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    before.current = box.scrollTop;
    const settle = () => {
      if (!following.current) { if (box.clientHeight) setAway(box.scrollHeight - box.scrollTop - box.clientHeight > FAR); return; }
      if (held.current || gliding.current) return;
      const top = box.scrollTop;
      box.scrollTop = box.scrollHeight;
      before.current = box.scrollTop;
      if (before.current !== top) own.current = true;
    };
    const onScroll = () => {
      if (own.current) { own.current = false; return; }
      if (!box.clientHeight) return; // its tab is hidden
      const top = box.scrollTop, left = box.scrollHeight - top - box.clientHeight;
      following.current = followsAfterScroll(following.current, before.current, top, left);
      before.current = top;
      if (!following.current) { window.clearTimeout(gliding.current); gliding.current = 0; }
      setAway(!following.current && left > FAR);
    };
    const onEnd = () => { if (!gliding.current) return; window.clearTimeout(gliding.current); gliding.current = 0; settle(); };
    const grown = new ResizeObserver(settle);
    grown.observe(box);
    if (box.firstElementChild) grown.observe(box.firstElementChild);
    box.addEventListener("scroll", onScroll, { passive: true });
    box.addEventListener("scrollend", onEnd);
    return () => {
      window.clearTimeout(gliding.current);
      gliding.current = 0;
      grown.disconnect();
      box.removeEventListener("scroll", onScroll);
      box.removeEventListener("scrollend", onEnd);
    };
  }, [boxRef, ready]);

  return { toEnd, away, following };
}
