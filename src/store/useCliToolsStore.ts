import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { CLI_CATALOG, type CliAction, type CliManager, type CliOperationResult, type CliToolDefinition, type CliToolStatus } from "../lib/cliTools";
import { isTauriEnvironment } from "../lib/tauriBridge";
import { useSettingsStore } from "./useSettingsStore";

interface State {
  statuses: Record<string, CliToolStatus>; detecting: boolean; busy: { id: string; action: CliAction } | null;
  error: string; results: Record<string, CliOperationResult | { output: string; success: false }>;
  detect: () => Promise<void>;
  manage: (tool: CliToolDefinition, action: CliAction, manager?: CliManager) => Promise<void>;
}
let detecting: Promise<void> | undefined;
export const useCliToolsStore = create<State>((set, get) => ({
  statuses: {}, detecting: false, busy: null, error: "", results: {},
  detect: () => {
    if (detecting) return detecting;
    set({ detecting: true, error: "" });
    detecting = Promise.resolve().then(async () => {
      try {
        const custom = useSettingsStore.getState().customCliTools;
        const statuses = isTauriEnvironment() ? await invoke<CliToolStatus[]>("cli_tools_detect", { custom }) : [...CLI_CATALOG, ...custom].map(tool => ({ id: tool.id, installed: false, path: "", version: "", manager: null, package: null, availableManagers: [], note: "La detección y la instalación requieren la app de escritorio." }));
        set({ statuses: Object.fromEntries(statuses.map(status => [status.id, status])) });
      } catch (error) { set({ error: String(error) }); }
      finally { set({ detecting: false }); detecting = undefined; }
    });
    return detecting;
  },
  manage: async (tool, action, manager) => {
    if (get().busy || !isTauriEnvironment()) return;
    set({ busy: { id: tool.id, action }, error: "" });
    try {
      const result = await invoke<CliOperationResult>("cli_tool_manage", { id: tool.id, action, manager, custom: tool.id.startsWith("custom-cli-") ? tool : null });
      set(state => ({ results: { ...state.results, [tool.id]: result } }));
    } catch (error) { set(state => ({ results: { ...state.results, [tool.id]: { output: String(error), success: false } } })); }
    finally { await get().detect(); set({ busy: null }); }
  },
}));
