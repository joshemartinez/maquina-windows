import { create } from "zustand";

/** A shell command that ran for a long time and just ended (seen through the shell's OSC 133 marks). */
export interface FinishedCommand {
  id: string;
  paneId: string;
  /** the command line when Maquina knows it (typed in its command box), otherwise "" */
  command: string;
  durationMs: number;
  exitCode: number | null;
  at: number;
}

/** Commands shorter than this end without a notice. */
export const LONG_COMMAND_MS = 60_000;

let seq = 0;

interface TerminalCommandsState {
  last: FinishedCommand | null;
  /** panes running a shell command right now (between OSC 133;C and 133;D), with when it started */
  running: Record<string, number>;
  started: (paneId: string) => void;
  stopped: (paneId: string) => void;
  finished: (c: Omit<FinishedCommand, "id" | "at">) => void;
}

export const useTerminalCommandsStore = create<TerminalCommandsState>((set, get) => ({
  last: null,
  running: {},
  started: (paneId) => set({ running: { ...get().running, [paneId]: Date.now() } }),
  stopped: (paneId) => {
    if (!(paneId in get().running)) return;
    const { [paneId]: _gone, ...rest } = get().running;
    set({ running: rest });
  },
  finished: (c) => {
    get().stopped(c.paneId);
    if (c.durationMs < LONG_COMMAND_MS) return;
    set({ last: { ...c, id: `cmd-${++seq}-${Date.now()}`, at: Date.now() } });
  },
}));
