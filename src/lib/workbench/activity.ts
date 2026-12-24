/**
 * Which agent is changing which file: while agents work in terminals, the files that change under their folder are
 * theirs. Pure, so it can be tested; the panel feeds it the watcher's changes and the terminals' agents.
 */

export interface WorkingAgent { paneId: string; agentId: string; name: string; cwd: string }

export interface FileActivity { path: string; agents: { paneId: string; agentId: string; name: string }[]; at: number }

const norm = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** `root` + `rel` is inside the agent's folder, or the agent works inside the project. */
function owns(agentCwd: string, root: string, rel: string): boolean {
  const cwd = norm(agentCwd);
  if (!cwd) return false;
  const full = `${norm(root)}/${rel.toLowerCase()}`;
  return full === cwd || full.startsWith(`${cwd}/`);
}

export function attributeChanges(root: string, paths: string[], agents: WorkingAgent[], now: number): FileActivity[] {
  if (!agents.length) return [];
  const out: FileActivity[] = [];
  for (const path of paths) {
    const by = agents.filter((agent) => owns(agent.cwd, root, path)).map(({ paneId, agentId, name }) => ({ paneId, agentId, name }));
    if (by.length) out.push({ path, agents: by, at: now });
  }
  return out;
}

/** Folders that contain an active file, so a collapsed folder can show that something moves inside. */
export function activeFolders(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return out;
}
