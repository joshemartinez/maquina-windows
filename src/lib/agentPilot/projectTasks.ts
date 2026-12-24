import { listDirectory, readTextFile } from "../tauriBridge";
import { TASK_FILES, type ProjectTask } from "../terminalExtras/project";

const cache = new Map<string, { at: number; tasks: Promise<ProjectTask[]> }>();

/** The tasks a project folder knows how to run (package.json scripts, Cargo…), read once a minute at most. */
export function loadProjectTasks(cwd: string): Promise<ProjectTask[]> {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < 60_000) return hit.tasks;
  const tasks = (async () => {
    if (!cwd) return [];
    const sep = cwd.includes("\\") ? "\\" : "/";
    const files = (await listDirectory(cwd).catch(() => [])).map((e) => e.name);
    const found: ProjectTask[] = [];
    for (const source of TASK_FILES) {
      if (!files.includes(source.file.split("/")[0])) continue;
      const text = await readTextFile(`${cwd.replace(/[\\/]+$/, "")}${sep}${source.file.split("/").join(sep)}`).catch(() => "");
      if (text) found.push(...source.parse(text, files));
    }
    return found;
  })();
  cache.set(cwd, { at: Date.now(), tasks });
  return tasks;
}
