import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauriEnvironment } from "./tauriBridge";
import { useTerminalViewStore } from "../store/useTerminalViewStore";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { useSettingsStore } from "../store/useSettingsStore";
import { migrateTerminalWorkspaces } from "./terminalWorkspaces.ts";
import { buildSharedTabs, foreignTabs, type SharedTabsDoc } from "./terminalTabsShared.ts";

const POLL_MS = 1200;

function appTheme(): { id: string; mode: "light" | "dark" } {
  const settings = useSettingsStore.getState();
  return { id: settings.themeId, mode: settings.getResolvedMode() === "light" ? "light" : "dark" };
}
const WRITE_DELAY_MS = 400;

/** Mounted once in App. */
export function useTerminalTabsSync() {
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let lastSeen = "";
    let rev = 0;
    let applying = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const read = () => invoke<string | null>("terminal_tabs_read").catch(() => null);
    const write = () => {
      timer = undefined;
      const { stations, activeByWorkspace } = useTerminalViewStore.getState();
      const { workspaces, activeWorkspaceId } = useWorkspaceStore.getState();
      rev += 1;
      const text = JSON.stringify(buildSharedTabs({ stations, activeByWorkspace }, workspaces, activeWorkspaceId, rev, appTheme()), null, 2);
      lastSeen = text;
      void invoke("terminal_tabs_write", { text }).catch(() => {});
    };
    const schedule = () => {
      if (applying || stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(write, WRITE_DELAY_MS);
    };
    const apply = (doc: SharedTabsDoc, text: string) => {
      lastSeen = text;
      rev = Math.max(rev, doc.rev || 0);
      // spaces created or renamed in t3r exist in the app too
      if (Array.isArray(doc.workspaces) && doc.workspaces.length) useWorkspaceStore.getState().adoptWorkspaces(doc.workspaces);
      const data = migrateTerminalWorkspaces(doc);
      applying = true;
      try {
        useTerminalViewStore.setState({ stations: data.stations, activeByWorkspace: { ...useTerminalViewStore.getState().activeByWorkspace, ...data.activeByWorkspace } });
      } finally {
        applying = false;
      }
    };
    const poll = async () => {
      const text = await read();
      if (stopped || !text) return;
      try {
        rev = Math.max(rev, (JSON.parse(text) as SharedTabsDoc).rev || 0);
      } catch { /* a half-written file is read again next time */ }
      const doc = foreignTabs(text, lastSeen);
      if (doc) apply(doc, text);
    };

    // first look: take what t3r left, then publish this app's tabs
    void (async () => {
      const text = await read();
      if (stopped) return;
      const doc = foreignTabs(text, "");
      if (doc && text) apply(doc, text);
      else if (text) {
        try { rev = (JSON.parse(text) as SharedTabsDoc).rev || 0; } catch { /* rewritten below */ }
      }
      write();
    })();

    const offTerminals = useTerminalViewStore.subscribe((s, prev) => {
      if (s.stations !== prev.stations || s.activeByWorkspace !== prev.activeByWorkspace) schedule();
    });
    const offTheme = useSettingsStore.subscribe((s, prev) => {
      if (s.themeId !== prev.themeId || s.themePref !== prev.themePref) schedule();
    });
    const offSpaces = useWorkspaceStore.subscribe((s, prev) => {
      if (s.activeWorkspaceId !== prev.activeWorkspaceId || s.workspaces.length !== prev.workspaces.length || s.workspaces.some((w, i) => w.name !== prev.workspaces[i]?.name)) schedule();
    });
    const interval = setInterval(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      offTerminals();
      offSpaces();
      offTheme();
      clearInterval(interval);
      if (timer) { clearTimeout(timer); write(); }
    };
  }, []);
}
