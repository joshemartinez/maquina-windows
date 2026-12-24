import { create } from "zustand";
import {
  memoryAgentStart,
  memoryAgentStop,
  memoryClean,
  memoryClearHistory,
  memoryCloseOthers,
  memoryDiagnosis,
  memoryEnableCompression,
  memoryForgetLearned,
  memoryIgnoreLeak,
  memoryStartupList,
  memoryStartupSet,
  memoryStatus,
  memoryTrimProcess,
  processKill,
} from "../lib/tauriBridge";
import { errorText, type CleanLevel, type MemCleanRecord, type MemDiagnosis, type MemStartupEntry, type MemStatus } from "../lib/memoryCleaner";
import { formatBytes } from "../lib/systemStatsFormat";
import { pushAppToast } from "../lib/toast";
import { t } from "../lib/i18n";

/**
 * «Liberar memoria» in the window: the last status read from the backend and the actions of the panel, the button's
 * right-click menu and the settings. The panel polls `refresh` while it is open; nothing polls when it is closed.
 */
interface MemoryCleanerState {
  status: MemStatus | null;
  error: string | null;
  /** the level being cleaned right now, from this window */
  running: CleanLevel | null;
  elevating: boolean;
  /** the user said no to UAC in this session: do not ask again by itself */
  declinedAdmin: boolean;
  refresh: () => Promise<void>;
  clean: (level: CleanLevel, options?: { toast?: boolean }) => Promise<MemCleanRecord | null>;
  elevate: () => Promise<boolean>;
  dropAdmin: () => Promise<void>;
  trim: (pid: number, name: string) => Promise<void>;
  kill: (pid: number, name: string) => Promise<void>;
  ignore: (name: string) => Promise<void>;
  clearHistory: () => Promise<void>;
  /** closes ISLC, Mem Reduct and the like; asks for administrator rights once if they run elevated */
  closeOthers: () => Promise<void>;
  /** a record arrived from the backend (a cleaning finished, or its measurement did) */
  receive: (record: MemCleanRecord) => void;
  /** trims every process of an app that leaks */
  trimAll: (pids: number[], name: string) => Promise<void>;
  /** closes every process of an app that leaks */
  killAll: (pids: number[], name: string) => Promise<void>;
  diagnosis: MemDiagnosis | null;
  diagnosing: boolean;
  diagnose: () => Promise<void>;
  startup: MemStartupEntry[] | null;
  loadStartup: () => Promise<void>;
  /** ids being switched right now */
  switching: string[];
  /** a startup program on or off; asks for administrator rights once for the ones of every user */
  setStartup: (id: string, enabled: boolean) => Promise<void>;
  enableCompression: () => Promise<void>;
  forgetLearned: (name: string | null) => Promise<void>;
}

const hasAdmin = (s: MemStatus | null) => !!s && (s.admin.elevated || s.admin.agent);

export function cleanedToast(record: MemCleanRecord) {
  if (record.level === "cache") {
    const moved = record.toFree ?? 0;
    pushAppToast({
      title: moved > 0 ? t("Caché vaciada: {size} pasan a libre", { size: formatBytes(moved) }) : t("No había caché que vaciar"),
      body: t("Liberar memoria"),
      tone: moved > 0 ? "done" : "info",
      dedupeKey: "memory-cleaner",
    });
    return;
  }
  const freed = record.freed;
  pushAppToast({
    title: freed > 0 ? t("Memoria liberada: {size}", { size: formatBytes(freed) }) : t("No había memoria que liberar"),
    body: t("Liberar memoria"),
    tone: freed > 0 ? "done" : "info",
    dedupeKey: "memory-cleaner",
  });
}

export const useMemoryCleanerStore = create<MemoryCleanerState>((set, get) => ({
  status: null,
  diagnosis: null,
  diagnosing: false,
  startup: null,
  switching: [],
  error: null,
  running: null,
  elevating: false,
  declinedAdmin: false,

  refresh: async () => {
    try {
      const status = await memoryStatus();
      set({ status, error: null });
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  clean: async (level, options) => {
    if (get().running) return null;
    // «a fondo» (page combining, the file cache) and «vaciar caché» need administrator rights: ask once, then go on
    if ((level === "deep" || level === "cache") && !hasAdmin(get().status) && !get().declinedAdmin) await get().elevate();
    set({ running: level, error: null });
    try {
      const record = await memoryClean(level);
      get().receive(record);
      if (options?.toast) cleanedToast(record);
      void get().refresh();
      return record;
    } catch (e) {
      set({ error: errorText(e) });
      return null;
    } finally {
      set({ running: null });
    }
  },

  elevate: async () => {
    if (get().elevating) return false;
    set({ elevating: true, error: null });
    try {
      const admin = await memoryAgentStart();
      set((s) => ({ status: s.status ? { ...s.status, admin } : s.status, declinedAdmin: false }));
      return admin.agent || admin.elevated;
    } catch (e) {
      const text = String(e);
      set({ error: errorText(e), declinedAdmin: text.includes("uac_cancelled") || get().declinedAdmin });
      return false;
    } finally {
      set({ elevating: false });
    }
  },

  dropAdmin: async () => {
    try {
      const admin = await memoryAgentStop();
      set((s) => ({ status: s.status ? { ...s.status, admin } : s.status }));
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  trim: async (pid, name) => {
    try {
      const bytes = await memoryTrimProcess(pid);
      pushAppToast({ title: t("{name} devolvió {size}", { name, size: formatBytes(bytes) }), body: t("Liberar memoria"), tone: "done", dedupeKey: "memory-cleaner" });
      void get().refresh();
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  kill: async (pid, name) => {
    try {
      await processKill(pid);
      pushAppToast({ title: t("{name} cerrado", { name }), body: t("Liberar memoria"), tone: "done", dedupeKey: "memory-cleaner" });
      set((s) => ({ status: s.status ? { ...s.status, leaks: s.status.leaks.filter((l) => l.pid !== pid) } : s.status }));
      void get().refresh();
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  ignore: async (name) => {
    set((s) => ({ status: s.status ? { ...s.status, leaks: s.status.leaks.filter((l) => l.name !== name) } : s.status }));
    try {
      await memoryIgnoreLeak(name);
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  clearHistory: async () => {
    set((s) => ({ status: s.status ? { ...s.status, history: [] } : s.status }));
    try {
      await memoryClearHistory();
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  closeOthers: async () => {
    set({ error: null });
    try {
      let report = await memoryCloseOthers();
      if (report.needsAdmin.length > 0 && !hasAdmin(get().status) && !get().declinedAdmin && (await get().elevate())) {
        const again = await memoryCloseOthers();
        report = { closed: [...new Set([...report.closed, ...again.closed])].sort(), needsAdmin: again.needsAdmin };
      }
      if (report.closed.length > 0) {
        pushAppToast({ title: t("Cerrado: {names}", { names: report.closed.join(", ") }), body: t("Si vuelve a abrirse con Windows, quítalo del inicio."), tone: "done", dedupeKey: "memory-cleaner" });
      }
      if (report.needsAdmin.length > 0) {
        set({ error: t("{names} corre como administrador: activa los permisos para cerrarlo", { names: report.needsAdmin.join(", ") }) });
      }
      set((s) => ({ status: s.status ? { ...s.status, otherCleaners: s.status.otherCleaners.filter((n) => !report.closed.includes(n)) } : s.status }));
      void get().refresh();
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  trimAll: async (pids, name) => {
    let total = 0;
    for (const pid of pids) {
      try {
        total += await memoryTrimProcess(pid);
      } catch {
        // a process that closed meanwhile is not an error
      }
    }
    pushAppToast({ title: t("{name} devolvió {size}", { name, size: formatBytes(total) }), body: t("Liberar memoria"), tone: "done", dedupeKey: "memory-cleaner" });
    void get().refresh();
  },

  killAll: async (pids, name) => {
    let closed = 0;
    for (const pid of pids) {
      try {
        await processKill(pid);
        closed++;
      } catch {
        // already gone
      }
    }
    if (closed === 0) {
      set({ error: errorText("denied") });
      return;
    }
    pushAppToast({ title: t("{name} cerrado", { name }), body: t("Liberar memoria"), tone: "done", dedupeKey: "memory-cleaner" });
    set((s) => ({ status: s.status ? { ...s.status, leaks: s.status.leaks.filter((l) => l.name !== name) } : s.status }));
    void get().refresh();
  },

  diagnose: async () => {
    if (get().diagnosing) return;
    set({ diagnosing: true });
    try {
      const diagnosis = await memoryDiagnosis();
      set({ diagnosis });
    } catch (e) {
      set({ error: errorText(e) });
    } finally {
      set({ diagnosing: false });
    }
  },

  loadStartup: async () => {
    try {
      const startup = await memoryStartupList();
      set({ startup });
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  setStartup: async (id, enabled) => {
    if (get().switching.includes(id)) return;
    set((s) => ({ switching: [...s.switching, id], error: null }));
    const apply = () => set((s) => ({ startup: s.startup?.map((e) => (e.id === id ? { ...e, enabled } : e)) ?? null }));
    try {
      try {
        await memoryStartupSet(id, enabled);
      } catch (e) {
        if (String(e).includes("needs_admin") && !get().declinedAdmin && (await get().elevate())) await memoryStartupSet(id, enabled);
        else throw e;
      }
      apply();
      void get().diagnose();
    } catch (e) {
      set({ error: errorText(e) });
    } finally {
      set((s) => ({ switching: s.switching.filter((x) => x !== id) }));
    }
  },

  enableCompression: async () => {
    set({ error: null });
    try {
      if (!hasAdmin(get().status) && !(await get().elevate())) {
        set({ error: errorText("needs_admin") });
        return;
      }
      await memoryEnableCompression();
      pushAppToast({ title: t("Compresión de memoria activada"), body: t("Se aplica al reiniciar el equipo."), tone: "done", dedupeKey: "memory-cleaner" });
      set((s) => ({ diagnosis: s.diagnosis ? { ...s.diagnosis, checks: s.diagnosis.checks.filter((c) => c.id !== "compression_off") } : s.diagnosis }));
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  forgetLearned: async (name) => {
    set((s) => ({ status: s.status ? { ...s.status, learned: name ? (s.status.learned ?? []).filter((n) => n !== name) : [] } : s.status }));
    try {
      await memoryForgetLearned(name);
    } catch (e) {
      set({ error: errorText(e) });
    }
  },

  receive: (record) =>
    set((s) => {
      if (!s.status) return s;
      const others = s.status.history.filter((r) => r.id !== record.id);
      const history = [record, ...others].sort((a, b) => b.id - a.id).slice(0, 30);
      return { status: { ...s.status, history } };
    }),
}));
