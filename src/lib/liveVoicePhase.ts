/** How the live voice pane follows the turns of OpenAI's realtime v3 events, and the Interrupt button. */

export type ConversationPhase = "starting" | "listening" | "thinking" | "speaking";
export type ConversationKind = "live" | "transcribed";

/** Live voice when the setting is on and Codex is not known to lack a ChatGPT sign-in; otherwise transcribed. */
export function chooseKind(liveSetting: boolean, status: { ready: boolean } | null): ConversationKind {
  return liveSetting && (status === null || status.ready) ? "live" : "transcribed";
}

/** A plain sentence for a microphone that would not open. */
export function micError(e: unknown): string {
  const name = (e as { name?: string })?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") return "El acceso al micrófono está bloqueado. Permítelo en la configuración de privacidad del sistema.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No hay ningún micrófono disponible.";
  return "No se pudo abrir el micrófono.";
}

export interface LivePhaseState {
  phase: ConversationPhase;
  /** the assistant turn being spoken now */
  reply: string | null;
  /** an assistant turn kept silent after Interrupt */
  silenced: string | null;
  /** Interrupt while thinking: silence the next assistant turn */
  silenceNext: boolean;
  /** the output audio is muted */
  outputMuted: boolean;
  /** clear the caption of this role */
  clear: "user" | "assistant" | null;
}

export const initialLivePhase = (): LivePhaseState => ({ phase: "starting", reply: null, silenced: null, silenceNext: false, outputMuted: false, clear: null });

export type LiveTurnEvent =
  | { type: "turn.created" | "turn.done"; turn: { id: string; role: "user" | "assistant" } }
  | { type: "interrupt" }
  | { type: "connected" };

export function liveTurn(s: LivePhaseState, e: LiveTurnEvent): LivePhaseState {
  const next = { ...s, clear: null };
  switch (e.type) {
    case "connected":
      return { ...next, phase: "listening" };
    case "interrupt":
      if (s.phase === "speaking" && s.reply) return { ...next, silenced: s.reply, outputMuted: true, phase: "listening" };
      if (s.phase === "thinking") return { ...next, silenceNext: true, phase: "listening" };
      return next;
    case "turn.created":
      if (e.turn.role === "user") {
        // the next reply answers this new turn, so a pending silence no longer applies
        return { ...next, phase: "listening", clear: "user", silenceNext: false, outputMuted: !!s.silenced };
      }
      if (s.silenceNext) return { ...next, reply: e.turn.id, silenced: e.turn.id, silenceNext: false, outputMuted: true };
      // a new reply replaces whatever was being silenced: the voice speaks one turn at a time
      return { ...next, reply: e.turn.id, phase: "speaking", clear: "assistant", silenced: null, outputMuted: false };
    case "turn.done":
      if (e.turn.role === "user") return s.phase === "speaking" ? next : { ...next, phase: "thinking" };
      if (s.silenced === e.turn.id) return { ...next, silenced: null, outputMuted: false, reply: s.reply === e.turn.id ? null : s.reply };
      return { ...next, reply: s.reply === e.turn.id ? null : s.reply, phase: s.phase === "speaking" ? "listening" : s.phase };
  }
}
