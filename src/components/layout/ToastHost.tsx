import React from "react";
import { AlertCircle, Bell, CheckCircle2, Terminal, X } from "lucide-react";
import { useToasts, type Toast } from "../../lib/toast";
import "../../lib/notify";
import { CLI_CATALOG, type CliToolDefinition } from "../../lib/cliTools";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useTerminalAgentStore } from "../../store/useTerminalAgentStore";
import { useTerminalViewStore, paneIds } from "../../store/useTerminalViewStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useViewStore } from "../../store/useViewStore";
import { useTeamStore } from "../../store/useTeamStore";
import { revealTerminalPane } from "../../lib/terminalFocus";
import { identifyTerminalAgent } from "../../lib/terminalAgent";
import { BotAvatar } from "../mascot/BotAvatar";
import { CliAgentIcon, hasCliAgentMark, isClaudeCode } from "../ui/CliToolIcon";
import { t } from "../../lib/i18n";
import "./toastHost.css";

function findCliTool(
  rawKey?: string,
  paneId?: string,
  title?: string,
  sessions?: Record<string, { id: string }>,
  allTools: CliToolDefinition[] = CLI_CATALOG
): CliToolDefinition | undefined {
  const sessionKey = paneId && sessions ? sessions[paneId]?.id : undefined;
  const key = (rawKey || sessionKey || "").toLowerCase().trim();

  if (key) {
    const exact = allTools.find(
      (entry) =>
        entry.command.toLowerCase() === key ||
        entry.id.toLowerCase() === key ||
        entry.name.toLowerCase() === key
    );
    if (exact) return exact;

    const prog = identifyTerminalAgent(key);
    if (prog) {
      const fromProg = allTools.find(
        (entry) =>
          entry.command.toLowerCase() === prog.id.toLowerCase() ||
          entry.id.toLowerCase() === prog.id.toLowerCase() ||
          entry.name.toLowerCase() === prog.name.toLowerCase()
      );
      if (fromProg) return fromProg;
    }
  }

  if (title) {
    const prog = identifyTerminalAgent(title, true);
    if (prog) {
      const fromProg = allTools.find(
        (entry) =>
          entry.command.toLowerCase() === prog.id.toLowerCase() ||
          entry.id.toLowerCase() === prog.id.toLowerCase() ||
          entry.name.toLowerCase() === prog.name.toLowerCase()
      );
      if (fromProg) return fromProg;
    }
    const lowerTitle = title.toLowerCase();
    const fromTitle = allTools.find(
      (entry) =>
        lowerTitle.includes(entry.name.toLowerCase()) ||
        lowerTitle.includes(entry.command.toLowerCase())
    );
    if (fromTitle) return fromTitle;
  }

  return undefined;
}

export function focusTerminalPane(paneId: string) {
  const viewState = useViewStore.getState();
  if (viewState.view !== "terminal") {
    viewState.setView("terminal");
  }
  useTerminalAgentStore.getState().markSeen(paneId);
  const termState = useTerminalViewStore.getState();
  const targetStation = termState.stations.find((st) => paneIds(st.layout).includes(paneId));
  if (targetStation) {
    const wsState = useWorkspaceStore.getState();
    if (targetStation.workspaceId && targetStation.workspaceId !== wsState.activeWorkspaceId) {
      wsState.setActiveWorkspace(targetStation.workspaceId);
    }
    termState.select(targetStation.id);
    if (targetStation.maximizedPaneId && targetStation.maximizedPaneId !== paneId) {
      termState.maximize(targetStation.id, targetStation.maximizedPaneId);
    }
    termState.focus(targetStation.id, paneId);
  } else {
    // Workspace canvas terminal widget
    const wsState = useWorkspaceStore.getState();
    const ownerWs = wsState.workspaces.find((w) => w.nodes.some((n) => n.id === paneId));
    if (ownerWs) {
      if (ownerWs.id !== wsState.activeWorkspaceId) wsState.setActiveWorkspace(ownerWs.id);
      if (viewState.view !== "workspace") viewState.setView("workspace");
    }
  }
  requestAnimationFrame(() =>
    document
      .querySelector<HTMLElement>(`[data-terminal-pane="${CSS.escape(paneId)}"] .xterm-helper-textarea`)
      ?.focus({ preventScroll: true })
  );
}

/** Shared destination for floating notices and saved inbox entries. */
export function openNotification(item: Toast): void {
  useToasts.getState().markRead(item.id);
  useToasts.getState().dismiss(item.id);
  if (item.onClick) { item.onClick(); return; }
  if (item.paneId && !item.botId) {
    revealTerminalPane(item.paneId);
    return;
  }
  const agents = useTeamStore.getState().agents;
  const bot = agents.find((agent) => agent.id === item.botId || agent.id === item.agentId)
    || agents.find((agent) => agent.name.toLowerCase() === item.title.toLowerCase());
  if (bot || item.botId) {
    useViewStore.getState().setView("bots");
    useTeamStore.getState().select(bot?.id || item.botId!);
  } else if (item.paneId) {
    revealTerminalPane(item.paneId);
  }
}

export const NotificationIcon: React.FC<{ item: Toast }> = ({ item }) => {
  const customCliTools = useSettingsStore((s) => s.customCliTools);
  const teamAgents = useTeamStore((s) => s.agents);
  const sessions = useTerminalAgentStore((s) => s.sessions);
  const allTools = [...CLI_CATALOG, ...customCliTools];
  const bot =
    (item.botId ? teamAgents.find((a) => a.id === item.botId) : undefined) ||
    (item.agentId ? teamAgents.find((a) => a.id === item.agentId) : undefined) ||
    teamAgents.find((a) => a.name.toLowerCase() === item.title.toLowerCase());

  const isBot = Boolean(bot || item.botId || item.avatar !== undefined);
  const tool = !isBot
    ? findCliTool(item.agentId, item.paneId, item.title, sessions, allTools)
    : undefined;
  const resolvedCliId = tool?.id ?? (!isBot ? item.agentId : undefined);
  const hasBrandMark = Boolean(resolvedCliId && hasCliAgentMark(resolvedCliId));
  const cliIcon = tool?.icon || item.icon;
  const isClawdIcon = Boolean(resolvedCliId && (isClaudeCode(resolvedCliId) || resolvedCliId === "clawd"));

  const effectiveBotId = bot?.id || item.botId;

  return (
    <span className={`terminal-agent-toast-icon is-${item.tone} ${isBot ? "has-avatar" : "is-cli"}`}>
      {isBot ? (
        <BotAvatar
          source={item.avatar !== undefined ? item.avatar : bot?.avatar}
          size={30}
          label={bot?.name || item.title}
          agentId={effectiveBotId}
          status={item.tone === "blocked" ? "waiting" : undefined}
          className="terminal-agent-toast-bot-avatar"
        />
      ) : hasBrandMark || cliIcon ? (
        <CliAgentIcon
          id={resolvedCliId ?? ""}
          icon={cliIcon}
          className={isClawdIcon ? "h-[26px] w-[26px]" : "h-[22px] w-[22px]"}
        />
      ) : item.paneId ? (
        <Terminal size={18} />
      ) : item.tone === "error" || item.tone === "blocked" ? (
        <AlertCircle size={18} />
      ) : item.tone === "done" ? (
        <CheckCircle2 size={18} />
      ) : (
        <Bell size={18} />
      )}
      {isBot ? (
        <span className={`terminal-agent-toast-dot is-${item.tone}`} />
      ) : item.tone === "blocked" ? (
        <span className="terminal-agent-toast-dot is-blocked" />
      ) : null}
    </span>
  );
};

export const ToastHost: React.FC = () => {
  const toasts = useToasts((s) => s.toasts);
  const dismiss = useToasts((s) => s.dismiss);
  if (!toasts.length) return null;

  return (
    <div
      aria-live="polite"
      role="region"
      aria-label={t("Notificaciones")}
      className="terminal-agent-toasts is-global"
    >
      {toasts.map((item) => {
        return (
          <div
            key={item.id}
            role="status"
            className={`terminal-agent-toast menu-panel is-${item.tone}`}
          >
            <button type="button" className="terminal-agent-toast-open" onClick={() => openNotification(item)}>
              <NotificationIcon item={item} />
              <span className="terminal-agent-toast-text">
                <span className="terminal-agent-toast-title">{item.title}</span>
                {item.body && <span className="terminal-agent-toast-body">{item.body}</span>}
              </span>
            </button>
            <button
              type="button"
              className="terminal-agent-toast-close"
              aria-label={t("Cerrar notificación")}
              onClick={(event) => {
                event.stopPropagation();
                if (item.paneId) useTerminalAgentStore.getState().markSeen(item.paneId);
                useToasts.getState().markRead(item.id);
                dismiss(item.id);
              }}
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
