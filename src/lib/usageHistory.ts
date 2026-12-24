import { usageActivity, usageScan, type UsageActivity, type UsageRow } from "./tauriBridge";
import { localDayKey } from "./usageAnalytics";

/**
 * Reading months of agent logs takes seconds, and several places want them (Uso diario, the weekly card, the mini
 * map of a ring). One shared copy per kind: a wider window that is still fresh answers a narrower request.
 */
const FRESH_MS = 5 * 60_000;

interface Entry<T> {
  days: number;
  at: number;
  data: Promise<T[]>;
}

const rowsCache: Entry<UsageRow>[] = [];
const activityCache: Entry<UsageActivity>[] = [];

const sinceKey = (days: number) => localDayKey(new Date(Date.now() - (days - 1) * 86_400_000));

function cached<T extends { day: string }>(store: Entry<T>[], days: number, force: boolean, read: (days: number) => Promise<T[]>): Promise<T[]> {
  const now = Date.now();
  for (let i = store.length - 1; i >= 0; i -= 1) if (now - store[i].at >= FRESH_MS) store.splice(i, 1);
  if (force) store.length = 0;
  const hit = store.filter((e) => e.days >= days).sort((a, b) => a.days - b.days)[0];
  if (hit) {
    if (hit.days === days) return hit.data;
    const since = sinceKey(days);
    return hit.data.then((all) => all.filter((r) => r.day >= since));
  }
  const entry: Entry<T> = { days, at: now, data: read(days) };
  // a failed read is not remembered
  entry.data.catch(() => {
    const i = store.indexOf(entry);
    if (i >= 0) store.splice(i, 1);
  });
  store.push(entry);
  return entry.data;
}

/** Per-day usage of the last `days` days (`usage_scan`) */
export const loadUsageRows = (days: number, force = false) => cached(rowsCache, days, force, usageScan);

/** Per-hour activity by tool and folder of the last `days` days (`usage_activity`) */
export const loadUsageActivity = (days: number, force = false) => cached(activityCache, days, force, usageActivity);
