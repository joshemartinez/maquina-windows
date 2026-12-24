import { useEffect } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useTerminalAgentStore } from "../store/useTerminalAgentStore";
import { useTerminalTurnStore } from "../store/useTerminalTurnStore";
import { useTerminalViewStore } from "../store/useTerminalViewStore";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { layoutBounds } from "./terminalLayout";
import { createTurnTracker } from "./terminalTurns";
import { gitSnapshotCreate, gitSnapshotPruneTurns, gitSnapshotStat, isTauriEnvironment } from "./tauriBridge";
import type { FsChange } from "./workbench/api";

/** The folder a terminal pane works in: its own (followed with `cd`), else its tab's, else its space's. */
export function terminalPaneCwd(paneId: string): string {
  const { stations } = useTerminalViewStore.getState();
  for (const station of stations) {
    const found = layoutBounds(station.layout).panes.find(({ pane }) => pane.node.id === paneId)?.pane;
    if (found) {
      return found.node.config.cwd
        || station.root
        || useWorkspaceStore.getState().workspaces.find((space) => space.id === station.workspaceId)?.rootPath
        || "";
    }
  }
  return "";
}

/** Snapshots the files whenever a terminal agent starts and stops working, and records what each turn changed. */
export function useTerminalTurnTracker(): void {
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const tracker = createTurnTracker({
      cwdOf: terminalPaneCwd,
      snapshot: (repo, label) => gitSnapshotCreate(repo, label),
      stat: (repo, from, to) => gitSnapshotStat(repo, from, to),
      record: (turn) => useTerminalTurnStore.getState().record(turn),
      prune: (repo) => { void gitSnapshotPruneTurns(repo, 200).catch(() => {}); },
    });
    const seen = new Map<string, string | undefined>();
    const sync = (sessions: ReturnType<typeof useTerminalAgentStore.getState>["sessions"], retry = false) => {
      for (const [paneId, session] of Object.entries(sessions)) {
        if (!retry && seen.get(paneId) === session.status) continue;
        seen.set(paneId, session.status);
        tracker.update(paneId, { id: session.id, name: session.name }, session.status);
      }
      for (const paneId of [...seen.keys()]) {
        if (sessions[paneId]) continue;
        seen.delete(paneId);
        tracker.update(paneId, undefined, undefined);
      }
    };
    sync(useTerminalAgentStore.getState().sessions);
    const unsubscribe = useTerminalAgentStore.subscribe((state, prev) => { if (state.sessions !== prev.sessions) sync(state.sessions); });
    // Retry paused working agents as well: their status may never change during a long Codex turn.
    const timer = setInterval(() => sync(useTerminalAgentStore.getState().sessions, true), 30_000);
    let stopped = false;
    let unlisten: UnlistenFn | undefined;
    void listen<FsChange>("workbench-fs", ({ payload }) => {
      if (!payload.paths.some((path) => /(^|\/)\.gitignore$/.test(path))) return;
      tracker.retry(payload.root);
      sync(useTerminalAgentStore.getState().sessions, true);
    }).then((stop) => { if (stopped) stop(); else unlisten = stop; }).catch(() => {});
    return () => { stopped = true; clearInterval(timer); unsubscribe(); unlisten?.(); };
  }, []);
}
