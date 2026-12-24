import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { team } from "../lib/team";
import { isTauriEnvironment } from "../lib/tauriBridge";
import { readMarketplaceCatalog, readSkillPackage, type MarketplaceCatalog, type MarketplaceEntry, type InstallReceipt } from "../lib/marketplace";
import { installAgent, installSkill, installPlugin, uninstallEntry, type MarketplaceBackend } from "../lib/marketplaceInstall";
import { useTeamStore } from "./useTeamStore";

export type MarketplaceTab = "discover" | "agent" | "skill" | "plugin" | "installed";
const KEY = "maquina_marketplace_v1";
function readReceipts(): InstallReceipt[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(value) ? value.filter(r => typeof r?.entryId === "string" && typeof r.agentId === "string" && typeof r.version === "string" && Array.isArray(r.packages) && Array.isArray(r.servers) && Array.isArray(r.routineIds)) : [];
  } catch { return []; }
}
export const marketplaceBackend: MarketplaceBackend = {
  ...team,
  package: (id, name, files) => invoke<void>("team_marketplace_package", { id, package: name, files }),
  loadPackage: readSkillPackage,
  readReceipts: () => useMarketplaceStore.getState().receipts,
  writeReceipts: receipts => { localStorage.setItem(KEY, JSON.stringify(receipts)); useMarketplaceStore.setState({ receipts }); },
};
interface MarketplaceState {
  open: boolean; tab: MarketplaceTab; selected: string | null; targetAgent: string;
  catalog: MarketplaceCatalog | null; receipts: InstallReceipt[]; loading: boolean; busy: string | null; error: string | null;
  show: (tab?: MarketplaceTab, targetAgent?: string) => void;
  close: () => void;
  load: () => Promise<void>;
  install: (entry: MarketplaceEntry, options: { agentId?: string; cli?: string; name?: string; credentials?: Record<string, string> }) => Promise<InstallReceipt>;
  uninstall: (entry: MarketplaceEntry, agentId: string) => Promise<void>;
  probe: (entry: MarketplaceEntry, agentId: string) => Promise<number>;
}
export const useMarketplaceStore = create<MarketplaceState>((set, get) => ({
  open: false, tab: "discover", selected: null, targetAgent: "", catalog: null, receipts: readReceipts(), loading: false, busy: null, error: null,
  show: (tab = "discover", targetAgent = "") => { set({ open: true, tab, targetAgent, selected: null, error: null }); void get().load(); },
  close: () => set({ open: false }),
  load: async () => {
    if (get().loading) return;
    const cached = get().catalog?.id === "maquina-marketplace" ? get().catalog : null;
    set({ loading: true, error: null, catalog: cached });
    try {
      // El catálogo viaja con la propia app (lo construye scripts/buildMarketplaceCatalog.mjs) y no
      // cambia mientras el proceso vive: volver a descargar 1.2 MB en cada apertura era desperdicio.
      // La conciliación de recibos con los agentes instalados sí se repite: esa es data viva.
      const catalog = cached ?? (await readMarketplaceCatalog());
      set({ catalog });
      if (isTauriEnvironment()) {
        const agents = await team.list();
        const receipts = get().receipts.filter(r => agents.some(a => a.id === r.agentId));
        const ids = [...new Set(receipts.map(r => r.agentId))];
        const extensions = new Map(await Promise.all(ids.map(async id => [id, await team.extensions(id)] as const)));
        marketplaceBackend.writeReceipts(receipts.filter(r => {
          const entry = catalog.entries.find(e => e.id === r.entryId);
          if (entry?.kind === "skill") return extensions.get(r.agentId)?.skills.some(s => s.name === entry.slug);
          if (entry?.kind === "plugin") return r.servers.some(name => extensions.get(r.agentId)?.servers.some(s => s.name === name));
          return true;
        }));
        await useTeamStore.getState().refresh();
      }
    } catch (e) { set({ error: String(e).replace(/^Error:\s*/, "") }); }
    finally { set({ loading: false }); }
  },
  install: async (entry, options) => {
    if (get().busy) throw new Error("Espera a que termine la operación actual");
    if (!isTauriEnvironment()) throw new Error("La instalación está disponible en la aplicación de escritorio");
    const catalog = get().catalog; if (!catalog) throw new Error("El catálogo no está disponible");
    set({ busy: entry.id, error: null });
    try {
      const result = entry.kind === "agent" ? await installAgent(marketplaceBackend, catalog, entry, { cli: options.cli || "claude", name: options.name })
        : entry.kind === "skill" ? await installSkill(marketplaceBackend, entry, options.agentId || "")
        : await installPlugin(marketplaceBackend, entry, options.agentId || "", options.credentials || {});
      await useTeamStore.getState().refresh();
      await useTeamStore.getState().refreshRoutines();
      return result;
    } finally { set({ busy: null }); }
  },
  uninstall: async (entry, agentId) => {
    if (get().busy) throw new Error("Espera a que termine la operación actual");
    const catalog = get().catalog; if (!catalog) return;
    set({ busy: entry.id, error: null });
    try { await uninstallEntry(marketplaceBackend, catalog, entry, agentId); await useTeamStore.getState().refresh(); await useTeamStore.getState().refreshRoutines(); }
    finally { set({ busy: null }); }
  },
  probe: async (entry, agentId) => {
    if (get().busy) throw new Error("Espera a que termine la operación actual");
    const receipt = get().receipts.find(r => r.entryId === entry.id && r.agentId === agentId);
    if (!receipt) throw new Error("Instala primero esta integración");
    set({ busy: entry.id, error: null });
    try {
      let count = 0;
      for (const name of receipt.servers) count += await invoke<number>("team_marketplace_probe", { id: agentId, name });
      marketplaceBackend.writeReceipts(get().receipts.map(r => r === receipt ? { ...r, connection: "verified", toolCount: count } : r));
      return count;
    } finally { set({ busy: null }); }
  },
}));
