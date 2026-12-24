import { useEffect } from "react";
import { create } from "zustand";
import { getGitRepoOverview, readTextFile } from "../tauriBridge";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { describeManifests } from "./projectManifests";

/** What can be told about the folder the board is working on, read from the project itself (no model involved) */
export interface ProjectFacts {
  name?: string;
  stack: string[];
  branch?: string;
  /** files changed and not committed yet */
  changed?: number;
  branches?: number;
  lastCommit?: string;
  isRepo: boolean;
}

const attempt = async <T,>(job: () => Promise<T>): Promise<T | null> => {
  try {
    return await job();
  } catch {
    return null;
  }
};

export async function loadProjectFacts(root: string): Promise<ProjectFacts> {
  if (!root) return { stack: [], isRepo: false };
  const sep = root.includes("\\") ? "\\" : "/";
  const [pkg, cargo, tauriCargo, git] = await Promise.all([
    attempt(() => readTextFile(`${root}${sep}package.json`)),
    attempt(() => readTextFile(`${root}${sep}Cargo.toml`)),
    attempt(() => readTextFile(`${root}${sep}src-tauri${sep}Cargo.toml`)),
    attempt(() => getGitRepoOverview(root)),
  ]);
  const { name, stack } = describeManifests(pkg, cargo ?? tauriCargo, root);
  const isRepo = Boolean(git?.is_repo);
  return {
    name,
    stack,
    isRepo,
    branch: isRepo ? git?.branch || undefined : undefined,
    changed: isRepo ? git?.files.length : undefined,
    branches: isRepo ? git?.branches.length : undefined,
    lastCommit: isRepo ? git?.commits[0]?.subject : undefined,
  };
}

const REFRESH_MS = 90_000;
const FRESH_MS = 30_000;

/** One copy for the whole app: the chats and the bot all read it, and it is only fetched when it has gone stale */
const useFactsStore = create<{ root: string; facts: ProjectFacts | null; at: number }>(() => ({ root: "", facts: null, at: 0 }));
let inFlight = "";

function refresh(root: string) {
  const { root: have, at } = useFactsStore.getState();
  if (inFlight === root || (have === root && Date.now() - at < FRESH_MS)) return;
  inFlight = root;
  void loadProjectFacts(root).then((facts) => {
    if (inFlight === root) inFlight = "";
    useFactsStore.setState({ root, facts, at: Date.now() });
  });
}

/** The facts of the active workspace's folder; refreshed now and then, and when the folder changes */
export function useProjectFacts(): ProjectFacts | null {
  const root = useWorkspaceStore((s) => s.getActiveWorkspace().rootPath);
  const facts = useFactsStore((s) => (s.root === root ? s.facts : null));
  useEffect(() => {
    refresh(root);
    const timer = setInterval(() => refresh(root), REFRESH_MS);
    return () => clearInterval(timer);
  }, [root]);
  return facts;
}
