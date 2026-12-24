import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauriEnvironment, mcpSetAgents, mcpSetEnabled, mcpSetTerminalTitles, remoteSetEnabled, remoteSetSnapshot } from "./tauriBridge";
import { useSettingsStore } from "../store/useSettingsStore";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { useTerminalViewStore } from "../store/useTerminalViewStore";
import { useTerminalAgentStore } from "../store/useTerminalAgentStore";
import { layoutBounds } from "./terminalLayout";
import { workspaceKind } from "./workspaceKinds";
import { buildAgentCommand, LAUNCHABLE, normalizeAutonomy } from "./agentLaunch";
import { launchTerminalAgent } from "./terminalLaunch";
import { pushAppToast } from "./toast";
import { t } from "./i18n";

interface McpAction {
  action: "open_url" | "new_terminal" | "start_agent";
  url?: string;
  title?: string | null;
  cwd?: string | null;
  command?: string | null;
  id?: string;
  agent?: string;
  task?: string;
  autonomy?: string;
  worktree?: boolean;
}

/** Terminal-view panes as the MCP tools see them: their names, and the coding agents in them with their status. */
function terminalViewSnapshot() {
  const spaces = useWorkspaceStore.getState().workspaces;
  const sessions = useTerminalAgentStore.getState().sessions;
  const titles: Record<string, string> = {};
  const agents: { id: string; agent: string; name: string; status: string; space: string; cwd: string; title: string }[] = [];
  for (const station of useTerminalViewStore.getState().stations) {
    const space = spaces.find((item) => item.id === station.workspaceId);
    for (const { pane } of layoutBounds(station.layout).panes) {
      if (pane.node.type !== "terminal") continue;
      const title = pane.node.config.terminalCustomTitle ? pane.node.title : station.name;
      titles[pane.node.id] = `${title} (${space?.name ?? "Terminal"})`;
      const session = sessions[pane.node.id];
      if (session) agents.push({ id: pane.node.id, agent: session.id, name: session.name, status: session.status, space: space?.name ?? "", cwd: pane.node.config.cwd ?? station.root ?? space?.rootPath ?? "", title });
    }
  }
  return { titles, agents };
}

/** An agent asked to start another one: a new tab in the active terminal space (or the first one), without taking
 * the user's view away from what they are doing. */
async function startAgentFromMcp(a: McpAction) {
  const agent = a.agent ?? "";
  const known = LAUNCHABLE[agent];
  if (!known || !a.task || !a.id) return;
  const ws = useWorkspaceStore.getState();
  const space = ws.workspaces.find((item) => item.id === ws.activeWorkspaceId && workspaceKind(item) === "terminal")
    ?? ws.workspaces.find((item) => workspaceKind(item) === "terminal");
  if (!space) {
    pushAppToast({ title: t("Un agente quiso abrir otro agente"), body: t("Crea un espacio de terminal para que pueda hacerlo."), tone: "error" });
    return;
  }
  const built = buildAgentCommand({ agent, prompt: a.task, autonomy: normalizeAutonomy(a.autonomy ?? undefined) });
  try {
    await launchTerminalAgent({
      workspaceId: space.id,
      agentId: agent,
      command: built.command,
      cwd: a.cwd || space.rootPath,
      name: a.title || known.label,
      worktree: !!a.worktree,
      paneId: a.id,
      background: true,
    });
    if (built.typeLater) {
      // agents that cannot take the task on the command line get it typed once they are up
      const id = a.id;
      const text = built.typeLater;
      setTimeout(() => useWorkspaceStore.getState().insertTextToTerminal(`${text}\r`, id), 6000);
    }
    pushAppToast({ title: t("{agent} empezó una tarea", { agent: known.label }), body: a.task.slice(0, 160), tone: "info", paneId: a.id });
  } catch (err) {
    pushAppToast({ title: t("No se pudo abrir el agente"), body: String(err).replace(/^Error:\s*/, ""), tone: "error" });
  }
}

/** Keeps the MCP server in sync with the setting, tells it how terminals are named, and runs the UI actions agents ask for. */
export function useMcpBridge(): void {
  const enabled = useSettingsStore((s) => s.mcpEnabled);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    void mcpSetEnabled(enabled).catch(() => {});
  }, [enabled]);

  useEffect(() => {
    if (!isTauriEnvironment() || !enabled) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const publish = () => {
      timer = null;
      const { titles, agents } = terminalViewSnapshot();
      for (const ws of useWorkspaceStore.getState().workspaces) {
        for (const n of ws.nodes) if (n.type === "terminal") titles[n.id] = `${n.title} (${ws.name})`;
      }
      void mcpSetTerminalTitles(titles).catch(() => {});
      void mcpSetAgents(agents).catch(() => {});
    };
    publish();
    const schedule = () => { if (!timer) timer = setTimeout(publish, 400); };
    const unsubs = [useWorkspaceStore.subscribe(schedule), useTerminalViewStore.subscribe(schedule), useTerminalAgentStore.subscribe(schedule)];
    return () => {
      unsubs.forEach((unsub) => unsub());
      if (timer) clearTimeout(timer);
    };
  }, [enabled]);

  // The shared-canvas / phone server: start or stop it with the setting, and keep it told what is on screen
  const remoteEnabled = useSettingsStore((s) => s.remoteEnabled);
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    void remoteSetEnabled(remoteEnabled).catch(() => {});
  }, [remoteEnabled]);

  useEffect(() => {
    if (!isTauriEnvironment() || !remoteEnabled) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const publish = () => {
      timer = null;
      const ws = useWorkspaceStore.getState().getActiveWorkspace();
      void remoteSetSnapshot({
        workspace: ws.name,
        nodes: ws.nodes
          .filter((n) => !n.minimized)
          .map((n) => ({ id: n.id, type: n.type, title: n.title, x: n.x, y: n.y, w: n.width, h: n.height })),
      }).catch(() => {});
    };
    publish();
    const unsub = useWorkspaceStore.subscribe(() => {
      if (!timer) timer = setTimeout(publish, 400);
    });
    return () => {
      unsub();
      if (timer) clearTimeout(timer);
    };
  }, [remoteEnabled]);

  useEffect(() => {
    if (!isTauriEnvironment() || !enabled) return;
    let off: (() => void) | null = null;
    let disposed = false;
    void listen<McpAction>("mcp-action", (event) => {
      const a = event.payload;
      const store = useWorkspaceStore.getState();
      if (a.action === "open_url" && a.url) {
        store.addNode("browser", { title: "Navegador", config: { url: a.url } });
      } else if (a.action === "start_agent") {
        void startAgentFromMcp(a);
      } else if (a.action === "new_terminal") {
        store.addNode("terminal", {
          title: a.title || "Terminal (agente)",
          config: {
            ...(a.cwd ? { cwd: a.cwd } : {}),
            ...(a.command ? { initCommand: a.command } : {}),
          },
        });
      }
    }).then((fn) => {
      if (disposed) fn();
      else off = fn;
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, [enabled]);
}
