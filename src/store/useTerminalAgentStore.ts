import { create } from "zustand";
import { identifyTerminalAgent, type TerminalAgentProgram } from "../lib/terminalAgent.ts";
import { pushAppToast, useToasts, TOAST_DURATION_MS } from "../lib/toast.ts";

export type TerminalAgentStatus = "idle" | "working" | "done" | "blocked";

export const AGENT_STATUS_RANK: Record<TerminalAgentStatus, number> = {
  blocked: 4,
  done: 3,
  working: 2,
  idle: 1,
};

export interface TerminalAgentToast {
  id: string;
  paneId: string;
  agentId: string;
  agentName: string;
  status: "done" | "blocked";
  title: string;
  body?: string;
  createdAt: number;
}

export interface TerminalAgentSession extends TerminalAgentProgram {
  since: number;
  status: TerminalAgentStatus;
}

export function rollupAgentStatus(
  paneIds: string[],
  sessions: Record<string, TerminalAgentSession>
): TerminalAgentStatus | undefined {
  let best: TerminalAgentStatus | undefined;
  let bestRank = 0;
  for (const id of paneIds) {
    const st = sessions[id]?.status;
    const rank = st ? AGENT_STATUS_RANK[st] : 0;
    if (rank > bestRank) {
      bestRank = rank;
      best = st;
    }
  }
  return best;
}

interface State {
  sessions: Record<string, TerminalAgentSession>;
  toasts: TerminalAgentToast[];
  observe: (paneId: string, value: string, title?: boolean) => void;
  setStatus: (paneId: string, status: TerminalAgentStatus) => void;
  markSeen: (paneId: string) => void;
  pushToast: (toast: Omit<TerminalAgentToast, "id" | "createdAt">) => void;
  dismissToast: (id: string) => void;
  end: (paneId: string) => void;
}

let toastSeq = 0;

/** Tracks live CLI agents per terminal pane along with their attention status (idle, working, done, blocked). */
export const useTerminalAgentStore = create<State>((set) => ({
  sessions: {},
  toasts: [],
  observe: (paneId, value, title = false) => {
    const program = identifyTerminalAgent(value, title);
    if (!program) return;
    set((state) => {
      const prev = state.sessions[paneId];
      if (prev?.id === program.id) return state;
      if (prev) useToasts.getState().dismissByPane(paneId);
      return {
        sessions: {
          ...state.sessions,
          [paneId]: {
            ...program,
            since: Date.now(),
            status: "idle",
          },
        },
        ...(prev ? { toasts: state.toasts.filter((t) => t.paneId !== paneId) } : {}),
      };
    });
  },
  setStatus: (paneId, status) =>
    set((state) => {
      const current = state.sessions[paneId];
      if (!current || current.status === status) return state;
      // Looking at a "done" agent turns it into "idle" without resetting its activity timer.
      const prevNorm = current.status === "done" ? "idle" : current.status;
      const nextNorm = status === "done" ? "idle" : status;
      const since = prevNorm === nextNorm ? current.since : Date.now();
      return {
        sessions: {
          ...state.sessions,
          [paneId]: { ...current, status, since },
        },
      };
    }),
  markSeen: (paneId) => {
    useToasts.getState().dismissByPane(paneId);
    set((state) => {
      const current = state.sessions[paneId];
      if (!current || current.status !== "done") {
        if (!state.toasts.some((t) => t.paneId === paneId)) return state;
        return { toasts: state.toasts.filter((t) => t.paneId !== paneId) };
      }
      return {
        sessions: {
          ...state.sessions,
          [paneId]: { ...current, status: "idle" },
        },
        toasts: state.toasts.filter((t) => t.paneId !== paneId),
      };
    });
  },
  pushToast: (toast) => {
    const id = `agent-toast-${++toastSeq}-${Date.now()}`;
    const entry: TerminalAgentToast = { ...toast, id, createdAt: Date.now() };
    set((state) => ({
      toasts: [...state.toasts.filter((t) => t.paneId !== toast.paneId), entry].slice(-4),
    }));
    pushAppToast({
      title: toast.title,
      body: toast.body,
      tone: toast.status,
      agentId: toast.agentId,
      paneId: toast.paneId,
      dedupeKey: `pane:${toast.paneId}`,
    });
    setTimeout(() => {
      useTerminalAgentStore.getState().dismissToast(id);
    }, TOAST_DURATION_MS);
  },
  dismissToast: (id) =>
    set((state) => {
      if (!state.toasts.some((t) => t.id === id)) return state;
      return { toasts: state.toasts.filter((t) => t.id !== id) };
    }),
  end: (paneId) => {
    useToasts.getState().dismissByPane(paneId);
    set((state) => {
      if (!state.sessions[paneId] && !state.toasts.some((t) => t.paneId === paneId)) return state;
      const sessions = { ...state.sessions };
      delete sessions[paneId];
      return {
        sessions,
        toasts: state.toasts.filter((t) => t.paneId !== paneId),
      };
    });
  },
}));
