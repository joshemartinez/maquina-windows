import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { isTauriEnvironment, quotaOpenrouter, type OpenRouterQuota } from "../lib/tauriBridge";
import type { UsageWindowsData } from "../lib/usageAnalytics";

interface OpenRouterState {
  keySuffix: string;
  data: OpenRouterQuota | null;
  loading: boolean;
  error: string | null;
  at: number | null;
}

interface UsageLiveState {
  windows: UsageWindowsData[];
  loading: boolean;
  error: string | null;
  lastUpdatedAt: number | null;
  openrouter: OpenRouterState;
  refreshWindows: (force?: boolean) => Promise<UsageWindowsData[]>;
  refreshOpenRouter: (apiKey: string, force?: boolean) => Promise<void>;
}

const OPENROUTER_TTL_MS = 5 * 60_000;
let inFlightWindows: Promise<UsageWindowsData[]> | null = null;
let inFlightOpenRouter: Promise<void> | null = null;

/**
 * Shared live quota cache read by both the compact `UsageRings` widget and the full AI Usage panel,
 * so opening the full card shows live quota data immediately and manual refreshes update the rings too.
 */
export const useUsageLiveStore = create<UsageLiveState>((set, get) => ({
  windows: [],
  loading: false,
  error: null,
  lastUpdatedAt: null,
  openrouter: { keySuffix: "", data: null, loading: false, error: null, at: null },

  refreshWindows: async (force = false) => {
    if (!isTauriEnvironment()) return get().windows;
    if (inFlightWindows && !force) return inFlightWindows;
    if (inFlightWindows) return inFlightWindows;

    set({ loading: true, error: null });
    const req = invoke<UsageWindowsData[]>("usage_windows")
      .then((result) => {
        const rows = Array.isArray(result) ? result : [];
        set({ windows: rows, loading: false, error: null, lastUpdatedAt: Date.now() });
        return rows;
      })
      .catch((err) => {
        set({ loading: false, error: String(err).replace(/^Error:\s*/, "") });
        return get().windows;
      })
      .finally(() => {
        inFlightWindows = null;
      });
    inFlightWindows = req;
    return req;
  },

  refreshOpenRouter: async (apiKey: string, force = false) => {
    const trimmed = apiKey.trim();
    if (!trimmed || !isTauriEnvironment()) {
      set({
        openrouter: { keySuffix: "", data: null, loading: false, error: null, at: null },
      });
      return;
    }
    const suffix = trimmed.slice(-6);
    const cur = get().openrouter;
    if (
      !force &&
      cur.keySuffix === suffix &&
      cur.at &&
      Date.now() - cur.at < OPENROUTER_TTL_MS &&
      (cur.data || cur.error)
    ) {
      return;
    }
    if (inFlightOpenRouter) return inFlightOpenRouter;

    set((s) => ({
      openrouter: { ...s.openrouter, keySuffix: suffix, loading: true, error: null },
    }));

    const req = quotaOpenrouter(trimmed)
      .then((data) => {
        set({
          openrouter: { keySuffix: suffix, data, loading: false, error: null, at: Date.now() },
        });
      })
      .catch((err) => {
        set({
          openrouter: {
            keySuffix: suffix,
            data: null,
            loading: false,
            error: String(err).replace(/^Error:\s*/, ""),
            at: Date.now(),
          },
        });
      })
      .finally(() => {
        inFlightOpenRouter = null;
      });
    inFlightOpenRouter = req;
    return req;
  },
}));
