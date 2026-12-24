/** Where dictated text goes when a chat box asks for it (the bots chat), ahead of the terminal / AI agent routing. */
type Sink = {
  field: () => HTMLTextAreaElement | null;
  deliver: (text: string, submit: boolean, focusedField?: HTMLTextAreaElement) => void;
};
import type { VoiceTranscript } from "./voiceBridge";
let conversation: ((transcript: VoiceTranscript) => void) | null = null;
/** A voice conversation owns transcription ahead of dictation and spoken workspace commands. */
export function claimVoiceConversation(sink: (transcript: VoiceTranscript) => void): () => void {
  if (conversation) throw new Error("Ya hay una conversación de voz activa");
  conversation = sink;
  return () => { if (conversation === sink) conversation = null; };
}
export function deliverVoiceConversation(transcript: VoiceTranscript): boolean {
  if (!conversation) return false;
  conversation(transcript);
  return true;
}

let current: Sink | null = null;

export function setVoiceSink(sink: Sink | null) {
  current = sink;
}

export function getVoiceSink(): Sink | null {
  return current;
}

/**
 * The dynamic island's dictation: the next transcript goes back to the island (to copy it or send it to a bot)
 * instead of the terminal or the AI agent. It comes first, ahead of the chat box and spoken commands.
 */
let islandClaim: ((text: string) => void) | null = null;
export function claimIslandDictation(sink: ((text: string) => void) | null) {
  islandClaim = sink;
}
export function takeIslandDictation(): ((text: string) => void) | null {
  const sink = islandClaim;
  islandClaim = null;
  return sink;
}
export const islandDictationClaimed = () => islandClaim !== null;
