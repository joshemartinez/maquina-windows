export interface QuotaLimitValue {
  used_percent: number;
  window_minutes: number;
  /** ms since the epoch, when the CLI said it; null when it did not say */
  resets_at?: number | null;
}

export interface QuotaSnapshot {
  primary: QuotaLimitValue | null;
  secondary: QuotaLimitValue | null;
  limits_at: number | null;
}

const STALE_MS = 5 * 60 * 60 * 1000;

export function quotaRings(snapshot: QuotaSnapshot, now = Date.now()): { session: number | null; weekly: number | null } {
  if (!snapshot.limits_at || now - snapshot.limits_at >= STALE_MS) return { session: null, weekly: null };
  // a window that already ended has renewed, and any use since would have brought a newer report: it reads as empty
  const value = (limit: QuotaLimitValue | null) => {
    if (!limit) return null;
    if (limit.resets_at != null && limit.resets_at <= now) return 0;
    return Math.min(1, Math.max(0, limit.used_percent / 100));
  };
  return { session: value(snapshot.primary), weekly: value(snapshot.secondary) };
}
