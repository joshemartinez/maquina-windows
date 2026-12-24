/**
 * The black-screen recovery's rules, kept free of imports so `node --test` loads them as they are
 * (scripts/uiHealth.test.ts). Used by src/lib/uiHealth.ts and AppErrorBoundary.
 */

/** What the main window's heartbeat tells the native watchdog about the page. */
export type PageHealth = { visible: boolean; painted: boolean; framed: boolean };

/** What the beat reports, from what was seen since the previous one. */
export function pageHealth(visibleNow: boolean, hiddenSinceLastBeat: boolean, rootChildren: number, frameSeen: boolean): PageHealth {
  const visible = visibleNow && !hiddenSinceLastBeat;
  return { visible, painted: rootChildren > 0, framed: frameSeen || !visible };
}

/** Remounts allowed within RETRY_WINDOW_MS before the recovery panel is shown instead. */
export const MAX_RETRIES = 3;
export const RETRY_WINDOW_MS = 60_000;

/** Whether the interface may be drawn again after a crash, given when the crashes happened (the last one included). */
export function mayRetry(crashes: number[], now: number): boolean {
  return crashes.filter((at) => now - at < RETRY_WINDOW_MS).length <= MAX_RETRIES;
}
