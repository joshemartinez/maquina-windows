import type { AgentChatEnvelope } from "./agentChatBridge";

/** Two pieces of the same text (or of the same command's output) as one, or null when they are not */
export function joinPieces(a: AgentChatEnvelope, b: AgentChatEnvelope): AgentChatEnvelope | null {
  if (a.paneId !== b.paneId || a.runId !== b.runId) return null;
  const x = a.event, y = b.event;
  if ((x.type === "textDelta" && y.type === "textDelta") || (x.type === "thinkingDelta" && y.type === "thinkingDelta")) {
    return x.turnId === y.turnId && x.itemId === y.itemId ? { ...b, event: { ...y, text: x.text + y.text } } : null;
  }
  if (x.type === "toolDelta" && y.type === "toolDelta" && x.turnId === y.turnId && x.callId === y.callId) {
    return { ...b, event: { ...y, title: y.title ?? x.title, outputDelta: (x.outputDelta ?? "") + (y.outputDelta ?? "") } };
  }
  return null;
}

/** Holds the pieces of an answer until the next frame and applies them together. Any other event applies at once,
 *  after the pieces that came before it. */
export function perFrame(apply: (envelope: AgentChatEnvelope) => void): (envelope: AgentChatEnvelope) => void {
  let held: AgentChatEnvelope[] = [];
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (frame) cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = 0;
    timer = undefined;
    const pieces = held;
    held = [];
    for (const piece of pieces) apply(piece);
  };
  return (envelope) => {
    const type = envelope.event.type;
    if (type !== "textDelta" && type !== "thinkingDelta" && type !== "toolDelta") {
      if (held.length) flush();
      apply(envelope);
      return;
    }
    const last = held[held.length - 1];
    const joined = last ? joinPieces(last, envelope) : null;
    if (joined) held[held.length - 1] = joined;
    else held.push(envelope);
    if (timer !== undefined) return;
    if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(flush);
    // a hidden window draws no frames
    timer = setTimeout(flush, 50);
  };
}
