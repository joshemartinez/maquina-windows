import type { ChannelMessage, TeamMessage } from "./team";

/** Only live final replies call this; loading chat history never produces audio. */
export function createTeamSoundFeedback(completed: () => void) {
  const seen = new Set<string>();
  const once = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 512) seen.delete(seen.values().next().value!);
    completed();
  };
  return {
    message(m: Pick<TeamMessage, "id" | "agentId" | "kind" | "to" | "thread" | "quiet">) {
      // Channel answers also arrive as private bot messages: the channel event owns their sound.
      if (m.kind !== "out" || m.quiet || m.to !== "user" || m.thread?.startsWith("c-")) return;
      once(`agent:${m.agentId}:${m.id}`);
    },
    channelMessage(m: Pick<ChannelMessage, "id" | "channelId" | "kind" | "author" | "task">) {
      if (m.kind !== "message" || !m.task || m.author === "user" || m.author === "maquina" || m.author.startsWith("routine:")) return;
      once(`channel:${m.channelId}:${m.id}`);
    },
  };
}
