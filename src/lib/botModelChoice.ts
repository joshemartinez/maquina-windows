import type { TeamProfile } from "./team";

export type BotModelChoice = Pick<TeamProfile, "connection" | "cli" | "provider" | "model" | "effort" | "endpoint">;

/** Only runtime fields belong to this menu; never overwrite an edited profile. */
export function botModelPatch(choice: BotModelChoice): BotModelChoice {
  const { connection, cli, provider, model, effort, endpoint } = choice;
  return { connection, cli, provider, model: model || "default", effort: connection === "api" ? "default" : effort, endpoint };
}

/** Model capabilities take precedence over the driver's fallback effort levels. */
export function modelEffort(levels: readonly string[], current: string, preferred = "default"): string {
  return levels.includes(current) ? current : levels.includes(preferred) ? preferred : levels[0] ?? "default";
}
