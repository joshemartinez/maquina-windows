import type { TeamMessage } from "./team";
import { waitForReply } from "./botReply";
import { speak } from "./speechReader";

let pending: AbortController | null = null;

/**
 * "Leer las respuestas en voz alta": after a dictated message, its answer is read aloud when it arrives. A newer
 * dictated message replaces the wait (its own answer is the one that matters).
 */
export function readReplyAloud(agentId: string, sent: TeamMessage) {
  pending?.abort();
  const abort = new AbortController();
  pending = abort;
  void waitForReply(agentId, sent.id, { signal: abort.signal, thread: sent.thread ?? "" }).then((answer) => {
    if (pending === abort) pending = null;
    if (!abort.signal.aborted && answer.ok) void speak(agentId, answer.text, { messageId: answer.messageId });
  });
}

/** Typing and sending a message by hand stops waiting to read the previous answer. */
export function cancelReplyAloud() {
  pending?.abort();
  pending = null;
}
