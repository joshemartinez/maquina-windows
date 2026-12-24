import { useEffect } from "react";
import { avatarFrame } from "open-bot-avatar";
import { getObaBot } from "./obaBots";
import { resolveObaSource } from "../../store/useMascotStore";

/**
 * The avatar library works out a bot's volume the first time it animates (90–145 ms on the main thread), then keeps it
 * in a cache keyed by the bot's shape and depth — never its colours. Paid on the first hover or when a chat opens, that
 * was a visible hitch. Here the team's bots are worked out ahead, one per idle moment, so the first animation is
 * instant. Nothing on screen changes: the same call the live avatar makes, its markup thrown away.
 */

/** Same depth the live avatar uses when none is given (the library's DEFAULT_DEPTH) */
const DEPTH = 6;
/** Let the app settle after launch before doing any of this */
const START_DELAY_MS = 4000;
/**
 * Only work while the person is not using the app: each bot holds the main thread ~0.1 s, so it waits for this long
 * without pointer or keyboard input (idle callbacks alone are not enough: a live avatar keeps every frame busy).
 */
const QUIET_MS = 1500;
/** The library keeps 64 bots; staying well under it never pushes out one already on screen */
const MAX_BOTS = 40;

const warmed = new Set<string>();
const queue: string[] = [];
let scheduled = false;
let started = false;
let lastInput = 0;
const noteInput = () => {
  lastInput = performance.now();
};

const idle: (cb: (d: IdleDeadline) => void) => void =
  typeof window !== "undefined" && "requestIdleCallback" in window
    ? (cb) => window.requestIdleCallback(cb, { timeout: 10000 })
    : (cb) => window.setTimeout(() => cb({ didTimeout: true, timeRemaining: () => 50 } as IdleDeadline), 200);

function pump() {
  if (scheduled || !started || !queue.length) return;
  scheduled = true;
  idle(() => {
    scheduled = false;
    // in use, or the window is hidden (nothing would show the bots): look again in a moment
    const quietFor = performance.now() - lastInput;
    if (quietFor < QUIET_MS || document.hidden) {
      scheduled = true;
      window.setTimeout(() => {
        scheduled = false;
        pump();
      }, Math.max(250, QUIET_MS - quietFor));
      return;
    }
    const id = queue.shift();
    const bot = id ? getObaBot(id) : undefined;
    if (bot && bot.id !== "pi-coding-agent") {
      try {
        avatarFrame(bot.def, { depth: DEPTH });
      } catch {
        // an invalid bot fails the same way when it is shown; nothing to keep
      }
    }
    pump();
  });
}

/** Queues library bots to be worked out ahead; ids already done or waiting are skipped. */
export function prewarmObaBots(ids: Iterable<string>) {
  for (const id of ids) {
    if (warmed.size >= MAX_BOTS) break;
    if (warmed.has(id)) continue;
    warmed.add(id);
    queue.push(id);
  }
  pump();
}

/**
 * Runs the queue in this window: notes the person's input (work waits for quiet) and starts after `delayMs`.
 * Each window (the app, the dock) has its own library cache, so each runs its own. Mount once per window.
 */
export function usePrewarmRunner(delayMs = START_DELAY_MS) {
  useEffect(() => {
    const events = ["pointermove", "pointerdown", "keydown", "wheel"] as const;
    for (const e of events) window.addEventListener(e, noteInput, { passive: true, capture: true });
    const t = started
      ? undefined
      : window.setTimeout(() => {
          started = true;
          pump();
        }, delayMs);
    return () => {
      window.clearTimeout(t);
      for (const e of events) window.removeEventListener(e, noteInput, { capture: true });
    };
  }, [delayMs]);
}

/** Library bot ids among some avatar sources */
export const obaIds = (sources: Iterable<unknown>): string[] =>
  [...sources].flatMap((s) => {
    const resolved = resolveObaSource(s);
    return resolved ? [resolved.id] : [];
  });
