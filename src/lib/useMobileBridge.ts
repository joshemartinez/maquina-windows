import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isTauriEnvironment, killPtySession } from "./tauriBridge";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { useTerminalViewStore } from "../store/useTerminalViewStore";
import { useTerminalAgentStore } from "../store/useTerminalAgentStore";
import { useAgentChatStore } from "../store/useAgentChatStore";
import { useCliToolsStore } from "../store/useCliToolsStore";
import { useTerminalTurnStore, type AgentTurn } from "../store/useTerminalTurnStore";
import { useAgentPilotStore, type TurnResult } from "../store/useAgentPilotStore";
import { useSettingsStore } from "../store/useSettingsStore";
import { layoutBounds } from "./terminalLayout";
import { workspaceKind } from "./workspaceKinds";
import { LAUNCHABLE } from "./agentLaunch";
import { launchTerminalAgent } from "./terminalLaunch";
import { pushAppToast } from "./toast";
import { t } from "./i18n";

/** What the phone asks the desktop to do with its terminal tabs; the desktop already checked the ids exist. */
type MobileTerminalCommand =
  | { op: "new"; space: string; agent?: string | null; worktree?: boolean; pane: string }
  | { op: "close"; tab: string }
  | { op: "closePane"; pane: string }
  | { op: "rename"; tab: string; name: string }
  | { op: "park"; tab: string }
  | { op: "unpark"; tab: string };

/** Agents the phone can start: the launchable ones this computer has (all of them while detection has not run). */
function launchableAgents() {
  const statuses = useCliToolsStore.getState().statuses;
  const detected = Object.keys(statuses).length > 0;
  return Object.entries(LAUNCHABLE)
    .filter(([id]) => !detected || statuses[id]?.installed)
    .map(([id, agent]) => ({ id, label: agent.label }));
}

/** Turns the phone shows under each reply (what the agent changed) and in «Checks»: the newest ones of a pane. */
const TURNS_PER_PANE = 30;
const FILES_PER_TURN = 80;

function paneTurns(turns: AgentTurn[], results: Record<string, TurnResult>, paneId: string) {
  return turns.filter((turn) => turn.paneId === paneId).slice(-TURNS_PER_PANE).map((turn) => {
    const check = results[turn.id]?.check;
    return {
      id: turn.id,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      repo: turn.repo,
      from: turn.from,
      to: turn.to,
      undone: !!turn.undoneAt,
      files: turn.files.slice(0, FILES_PER_TURN).map((file) => ({ path: file.path, status: file.status, added: file.added, removed: file.removed })),
      fileCount: turn.files.length,
      check: check ? {
        status: check.status, command: check.command, code: check.code, at: check.at,
        note: check.note ?? null, excerpt: check.excerpt.slice(-1500),
      } : null,
    };
  });
}

/** The terminal view as the phone sees it: spaces, tabs with their panes, and the agent working in each shell. */
export function mobileTerminalLayout() {
  const { workspaces, activeWorkspaceId } = useWorkspaceStore.getState();
  const { stations, activeByWorkspace } = useTerminalViewStore.getState();
  const agents = useTerminalAgentStore.getState().sessions;
  const turns = useTerminalTurnStore.getState().turns;
  const results = useAgentPilotStore.getState().results;
  const spaces = workspaces.filter((space) => workspaceKind(space) === "terminal");
  return {
    spaces: spaces.map((space) => ({ id: space.id, name: space.name, root: space.rootPath, active: space.id === activeWorkspaceId })),
    tabs: stations.filter((station) => spaces.some((space) => space.id === station.workspaceId)).map((station) => ({
      id: station.id,
      space: station.workspaceId,
      name: station.name,
      icon: station.icon ?? null,
      parked: !!station.parked,
      active: activeByWorkspace[station.workspaceId] === station.id,
      activePane: station.activePaneId,
      panes: layoutBounds(station.layout).panes.map(({ pane }) => {
        const agent = agents[pane.node.id];
        return {
          id: pane.node.id,
          kind: pane.node.type,
          title: pane.node.config.terminalCustomTitle ? pane.node.title : pane.node.type === "terminal" ? station.name : pane.node.title,
          cwd: pane.node.config.cwd ?? station.root ?? "",
          admin: !!pane.node.config.admin,
          agent: agent ? { id: agent.id, name: agent.name, status: agent.status, since: agent.since } : null,
          turns: pane.node.type === "terminal" ? paneTurns(turns, results, pane.node.id) : [],
        };
      }),
    })),
    agents: launchableAgents(),
  };
}

async function closeShells(ids: string[]) {
  const allPanes = useTerminalViewStore.getState().stations.flatMap((station) => layoutBounds(station.layout).panes.map(({ pane }) => pane.node));
  const shells = ids.filter((id) => allPanes.some((node) => node.id === id && node.type === "terminal"));
  const chats = ids.filter((id) => allPanes.some((node) => node.id === id && node.type === "agent-chat"));
  await Promise.allSettled([
    ...shells.map((id) => killPtySession(id)),
    ...chats.map((id) => useAgentChatStore.getState().closeSession(id)),
  ]);
  [...shells, ...chats].forEach((id) => useTerminalAgentStore.getState().end(id));
}

async function runCommand(command: MobileTerminalCommand) {
  const store = useTerminalViewStore.getState();
  switch (command.op) {
    case "new": {
      const space = useWorkspaceStore.getState().workspaces.find((item) => item.id === command.space);
      if (!space) return;
      const agent = command.agent ? LAUNCHABLE[command.agent] : undefined;
      if (agent && command.agent) {
        await launchTerminalAgent({
          workspaceId: space.id, agentId: command.agent, command: agent.command, cwd: space.rootPath, name: agent.label,
          worktree: !!command.worktree, paneId: command.pane, background: true,
        });
      } else {
        store.add(space.id, { shell: useSettingsStore.getState().terminalDefaultShell, cwd: space.rootPath }, { paneId: command.pane, background: true });
      }
      return;
    }
    case "close": {
      const station = store.stations.find((item) => item.id === command.tab);
      if (!station) return;
      await closeShells(layoutBounds(station.layout).panes.map(({ pane }) => pane.node.id));
      useTerminalViewStore.getState().remove(command.tab);
      return;
    }
    case "closePane":
      await closeShells([command.pane]);
      useTerminalViewStore.getState().closePane(command.pane);
      return;
    case "rename":
      store.renameTab(command.tab, command.name);
      return;
    case "park":
      store.park(command.tab);
      return;
    case "unpark":
      store.unpark(command.tab);
      return;
  }
}

/** Keeps the phone side told what the terminal view holds, and carries out the tab actions the phone asks for. */
export function useMobileBridge(): void {
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = "";
    const publish = () => {
      timer = null;
      const layout = mobileTerminalLayout();
      const text = JSON.stringify(layout);
      if (text === last) return;
      last = text;
      void invoke("mobile_publish_terminals", { layout }).catch(() => { last = ""; });
    };
    publish();
    const schedule = () => { if (!timer) timer = setTimeout(publish, 300); };
    const unsubs = [
      useWorkspaceStore.subscribe(schedule),
      useTerminalViewStore.subscribe(schedule),
      useTerminalAgentStore.subscribe(schedule),
      useCliToolsStore.subscribe(schedule),
      useTerminalTurnStore.subscribe(schedule),
      useAgentPilotStore.subscribe(schedule),
    ];
    let off: (() => void) | null = null;
    let disposed = false;
    void listen<MobileTerminalCommand>("mobile-terminal-command", (event) => {
      void runCommand(event.payload).catch((err) =>
        pushAppToast({ title: t("No se pudo completar la acción del iPhone"), body: String(err).replace(/^Error:\s*/, ""), tone: "error" }));
    }).then((fn) => { if (disposed) fn(); else off = fn; });
    return () => {
      disposed = true;
      off?.();
      unsubs.forEach((unsub) => unsub());
      if (timer) clearTimeout(timer);
    };
  }, []);
}
