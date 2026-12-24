import { DONE_NOTICE_GAP_MS, playNotificationSound, requestAttentionOnce } from "./notify";
import { notifyOs } from "./agentPilot/osNotifyRuntime";
import { useTerminalAgentStore } from "../store/useTerminalAgentStore";
import { useTerminalViewStore, activeTerminal } from "../store/useTerminalViewStore";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import { useSettingsStore } from "../store/useSettingsStore";
import { useViewStore } from "../store/useViewStore";

/** When each IDE chat last announced a finished turn: a burst of short turns brings one notice, not many. */
const lastDoneNotice = new Map<string, number>();

const inBackground = () => typeof document === "undefined" || document.hidden || !document.hasFocus();

/** The user is looking at this chat: Maquina is in front, on Terminal, in the chat's space, tab and pane. */
export function isLookingAtPane(paneId: string): boolean {
  if (inBackground() || useViewStore.getState().view !== "terminal") return false;
  const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
  const station = activeTerminal(useTerminalViewStore.getState(), workspaceId);
  return station?.activePaneId === paneId;
}

const clip = (text: string, max = 160) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Announces an IDE chat the way a terminal agent is announced: sound, in-app card, Windows notification and the
 * taskbar flash when the user is elsewhere (another space, tab, pane or app). Turns the agent starts on its own
 * (a background build that finished) are announced too.
 */
export function announceIdeChat(paneId: string, kind: "done" | "blocked", detail: { workedMs?: number; text?: string; prevStatus?: string }): void {
  const session = useTerminalAgentStore.getState().sessions[paneId];
  if (!session) return;
  const settings = useSettingsStore.getState();
  const soundOn = settings.agentNotificationSound;
  const noticesOn = settings.notifyTerminals && settings.agentNotifications;
  const looking = isLookingAtPane(paneId);
  const body = clip(detail.text || "") || session.name;

  if (kind === "blocked") {
    if (detail.prevStatus === "blocked") return;
    if (soundOn) playNotificationSound("blocked");
    if (looking) return;
    const title = `${session.name} te necesita`;
    useTerminalAgentStore.getState().pushToast({ paneId, agentId: session.id, agentName: session.name, status: "blocked", title, body });
    void notifyOs(title, body);
    if (inBackground()) requestAttentionOnce();
    return;
  }

  if (looking) {
    // seen as it happens: no card, and the tab does not stay marked as unseen
    useTerminalAgentStore.getState().setStatus(paneId, "idle");
    if ((detail.workedMs ?? 0) >= 8000 && soundOn) playNotificationSound("done");
    return;
  }
  const now = Date.now();
  if (now - (lastDoneNotice.get(paneId) ?? 0) < DONE_NOTICE_GAP_MS) return;
  lastDoneNotice.set(paneId, now);
  if (soundOn) playNotificationSound("done");
  if (!noticesOn) return;
  const title = `${session.name} terminó`;
  useTerminalAgentStore.getState().pushToast({ paneId, agentId: session.id, agentName: session.name, status: "done", title, body });
  void notifyOs(title, body);
  if (inBackground()) requestAttentionOnce();
}

/** Forgets when each chat was last announced (tests start every check from a clean slate). */
export function forgetIdeChatNotices(): void {
  lastDoneNotice.clear();
}
