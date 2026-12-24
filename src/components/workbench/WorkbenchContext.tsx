import { createContext, useContext } from "react";
import type { StatusEx } from "../../lib/workbench/api";
import type { FileActivity } from "../../lib/workbench/activity";

export interface AgentPane { paneId: string; agentId: string; name: string; status: string; cwd: string }

export interface WorkbenchApi {
  id: string;
  /** the project folder shown in the tree */
  root: string;
  setRoot: (path: string) => void;
  /** the active terminal pane's folder (git runs there, so a worktree shows its own branch) */
  cwd: string;
  git: StatusEx | null;
  refreshGit: () => void;
  open: (path: string, opts?: { line?: number; column?: number; preview?: boolean }) => void;
  /** Text into a terminal pane (the active one by default), without pressing Enter */
  insertText: (text: string, paneId?: string) => void;
  /** The agents running in this tab's panes */
  agentPanes: () => AgentPane[];
  /** Text to an agent: the one given, the active pane's, or the only one there is (asks when several) */
  sendToAgent: (text: string, paneId?: string) => void;
  /** Subscribes to file changes under the project (relative paths); returns an unsubscribe function */
  onFsChange: (listener: (paths: string[], overflow: boolean) => void) => () => void;
  /** Files agents changed recently (relative to `root`) */
  activity: Map<string, FileActivity>;
  /** git letter of each changed file, relative to `root` */
  gitLetters: Map<string, string>;
  /** Shows a short message at the bottom of the panel */
  notify: (text: string, tone?: "info" | "error" | "done") => void;
}

export const WorkbenchContext = createContext<WorkbenchApi | null>(null);

export function useWorkbench(): WorkbenchApi {
  const api = useContext(WorkbenchContext);
  if (!api) throw new Error("useWorkbench outside the project panel");
  return api;
}
