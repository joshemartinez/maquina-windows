/**
 * The reasoning levels each agent CLI accepts, asked to the CLI itself (ai_cli_efforts): Claude Code's help, Codex's
 * per-model catalog (some models have "max" or "ultra"), OpenCode's model variants. Cached for the session, so the
 * terminal's AI Doctor, the Director and the bots all read the same list.
 */
import { aiCliEfforts } from "./tauriBridge";

export { effortFor } from "./terminalExtras/aiSettings";

/** CLIs that report their own levels; any other one keeps the fixed list in directorOptions (usually none) */
export const LIVE_EFFORT_CLIS: ReadonlySet<string> = new Set(["claude", "codex", "opencode", "antigravity", "mistral", "pi"]);

const known = new Map<string, string[]>();
const pending = new Map<string, Promise<string[]>>();

/** OpenCode keeps the effort as a variant of the model ("provider/model#high"); the levels belong to the base model */
const baseModel = (model: string) => (model || "").split("#")[0].trim() || "default";
const keyOf = (agent: string, model: string) => `${agent}|${baseModel(model)}`;

/** The levels already read for this CLI and model, "default" first; undefined while they have not been read yet. */
export function peekCliEffortLevels(agent: string, model: string): string[] | undefined {
  return known.get(keyOf(agent, model));
}

/** The levels this CLI accepts with this model, "default" first; [] when it takes none (or cannot be asked). */
export function cliEffortLevels(agent: string, model: string): Promise<string[]> {
  const key = keyOf(agent, model);
  const hit = known.get(key);
  if (hit) return Promise.resolve(hit);
  let job = pending.get(key);
  if (!job) {
    job = aiCliEfforts(agent, baseModel(model))
      .then((list) => {
        const levels = list.length ? ["default", ...list.filter((e) => e !== "default")] : [];
        known.set(key, levels);
        return levels;
      })
      // not cached: the next look asks again
      .catch(() => [] as string[])
      .finally(() => pending.delete(key));
    pending.set(key, job);
  }
  return job;
}
