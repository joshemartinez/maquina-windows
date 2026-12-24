import { listen } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "./tauriBridge";
import { team, type TeamMessage } from "./team";

export interface BotAnswer {
  ok: boolean;
  text: string;
  messageId: string | null;
}

/** The answer that is the reply to a message (the turn's last message), or an error for a turn that failed. */
export function answerOf(sentId: string, m: TeamMessage): BotAnswer | null {
  if (m.replyTo !== sentId) return null;
  if (m.kind === "out") return { ok: true, text: m.text.trim() || "Terminé sin decir nada.", messageId: m.id };
  if (m.kind === "error") return { ok: false, text: m.text.trim() || "No pude terminar.", messageId: m.id };
  return null;
}

/**
 * Waits for the bot's answer to a message it was sent. It also ends when the message is no longer queued or worked
 * on and no answer came (it was cancelled or the turn was stopped).
 */
export function waitForReply(agentId: string, sentId: string, opts: { signal?: AbortSignal; thread?: string } = {}): Promise<BotAnswer> {
  if (!isTauriEnvironment()) return Promise.resolve({ ok: false, text: "Solo en la app de escritorio.", messageId: null });
  return new Promise((resolve) => {
    let finished = false;
    let started = false;
    let idleSince = 0;
    const offs: (() => void)[] = [];
    const done = (answer: BotAnswer) => {
      if (finished) return;
      finished = true;
      offs.forEach((off) => off());
      clearInterval(timer);
      resolve(answer);
    };
    void listen<TeamMessage>("team-message", (e) => {
      const answer = answerOf(sentId, e.payload);
      if (answer) done(answer);
    }).then((off) => (finished ? off() : offs.push(off)));
    // a message that left the queue without an answer (cancelled, deleted, stopped) gets none
    const check = async () => {
      try {
        const [agents, queue] = await Promise.all([team.list(), team.queue(agentId)]);
        const agent = agents.find((a) => a.id === agentId);
        if (!agent) return done({ ok: false, text: "El bot ya no existe.", messageId: null });
        const queued = queue.some((m) => m.id === sentId);
        const busy = agent.running.includes(opts.thread ?? "");
        if (queued || busy) {
          started = true;
          idleSince = 0;
          return;
        }
        if (!idleSince) idleSince = Date.now();
        // the answer is logged just before the turn is marked idle: give its event time to arrive
        if (Date.now() - idleSince > (started ? 6000 : 15000)) done({ ok: false, text: "El bot terminó sin responder.", messageId: null });
      } catch {
        /* try again on the next tick */
      }
    };
    const timer = setInterval(() => void check(), 2000);
    opts.signal?.addEventListener("abort", () => done({ ok: false, text: "Cancelado.", messageId: null }), { once: true });
  });
}
