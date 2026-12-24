import React, { useEffect, useState } from "react";
import { Mic, MicOff, Square, X, Settings2 } from "lucide-react";
import { BotAvatar } from "../mascot/BotAvatar";
import { useVoiceStore } from "../../store/useVoiceStore";
import type { TeamAgent } from "../../lib/team";
import { useVoiceConversation, startConversation, endConversation, toggleConversationMute, interruptConversation, liveVoiceReady, refreshLiveStatus, type ConversationPhase } from "../../lib/voiceConversation";
import { nextSpeed } from "../../lib/speech";
import { BotReplyVoice } from "../voice/LocalVoicesPanel";

const PHASE: Record<ConversationPhase, string> = { starting: "Preparando…", listening: "Te escucho", thinking: "Pensando…", speaking: "Hablando…" };

/**
 * A voice conversation with the bot. With "Voz en directo" on (and a ChatGPT sign-in in Codex) it is OpenAI live voice;
 * otherwise each turn is transcribed on this computer and the selected voice reads the answer.
 */
export function BotVoicePane({ agent, active, onEnd }: { agent: TeamAgent; thread: string; active: boolean; onEnd: () => void }) {
  const c = useVoiceConversation();
  const speed = useVoiceStore((s) => s.settings.reply_speed);
  const updateSettings = useVoiceStore((s) => s.updateSettings);
  const mine = c.agentId === agent.id;

  // the conversation starts when its tab first shows and lives as long as the tab (see voiceConversation.ts)
  useEffect(() => {
    if (active && !mine) void startConversation({ id: agent.id, name: agent.name });
  }, [active, mine, agent.id, agent.name]);

  const phase = mine ? c.phase : "starting";
  const muted = mine && c.muted;
  const level = mine ? c.levels[c.levels.length - 1] ?? 0 : 0;
  const caption = !mine ? "" : c.error ?? (phase === "speaking" ? c.said : c.heard || (phase === "listening" && !muted ? "Habla cuando quieras." : ""));
  const label = muted && phase === "listening" ? "Micrófono silenciado" : PHASE[phase];
  const live = mine && c.kind === "live";
  const btn = "flex h-11 w-11 items-center justify-center rounded-full bg-neutral-800 text-white hover:bg-neutral-700 disabled:opacity-30 cursor-pointer";
  const openSettings = () => useVoiceStore.getState().openModal("conversation");
  const [ready, setReady] = useState(liveVoiceReady);
  useEffect(() => void refreshLiveStatus().then((st) => setReady(st?.ready ?? null)), []);
  // the same choice as Ajustes → Voz → Conversación; the conversation starts again in the other mode
  const chooseMode = async (wantLive: boolean) => {
    if (mine && (c.kind === "live") === wantLive) return;
    await updateSettings({ live_voice: wantLive });
    endConversation();
  };
  return <div className="flex min-h-0 flex-1 flex-col p-5" data-voice-kind={mine ? c.kind ?? "" : ""} data-voice-phase={phase}>
    <div role="radiogroup" aria-label="Modo de la conversación de voz" className="mx-auto mb-3 inline-flex rounded-full bg-neutral-900 p-0.5 text-[11px]">
      {([[false, "Respuestas habladas"], [true, "Voz en directo"]] as const).map(([value, text]) => {
        const on = mine ? (c.kind === "live") === value : false;
        const blocked = value && ready === false;
        return <button key={text} type="button" role="radio" aria-checked={on} disabled={blocked}
          title={blocked ? "Entra en Codex con tu cuenta de ChatGPT para hablar con tus bots en directo." : value ? "OpenAI live voice con tu sesión de Codex" : "Transcripción en este equipo y voz seleccionada"}
          onClick={() => void chooseMode(value)}
          className={`h-6 rounded-full px-3 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${on ? "bg-neutral-700 text-white" : "text-neutral-400 hover:text-white"}`}>{text}</button>;
      })}
    </div>
    <p role="status" className="flex items-center justify-center gap-1.5 text-center text-xs text-neutral-500">
      {label}
    </p>
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-5 overflow-auto py-5">
      <div style={{ transform: `scale(${1 + level * (phase === "speaking" ? 0.14 : 0.06)})`, transition: "transform 80ms linear" }}>
        <BotAvatar source={agent.avatar} size={128} label={agent.name} agentId={agent.id} status={phase === "thinking" ? "working" : "idle"} />
      </div>
      <h2 className="text-lg font-medium text-white">{agent.name}</h2>
      <div className="flex h-7 items-center gap-[3px]" aria-hidden>
        {(mine ? c.levels : Array.from({ length: 40 }, () => 0)).map((l, i) => <span key={i} className="w-[3px] rounded-full bg-[var(--tint)]" style={{ height: 3 + l * 24, opacity: 0.35 + l * 0.65 }} />)}
      </div>
      <p role={mine && c.error ? "alert" : undefined} className={`max-w-sm whitespace-pre-wrap text-center text-[13px] leading-relaxed ${mine && c.error ? "text-red-400" : "text-neutral-400"}`}>{caption}</p>
    </div>
    <div className="flex shrink-0 items-center justify-center gap-3">
      {!live && <button type="button" aria-label="Velocidad de voz" title="Velocidad de las respuestas habladas" onClick={() => void updateSettings({ reply_speed: nextSpeed(speed) })} className={`${btn} text-xs font-medium`}>{speed}×</button>}
      <button type="button" aria-label={muted ? "Activar micrófono" : "Silenciar micrófono"} aria-pressed={muted} disabled={!mine} onClick={toggleConversationMute} className={`${btn} ${muted ? "!bg-red-950 text-red-300" : ""}`}>{muted ? <MicOff className="h-5 w-5" /> : <Mic className="h-5 w-5" />}</button>
      <button type="button" aria-label="Interrumpir respuesta de voz" title="Interrumpir: deja de hablar y vuelve a escucharte (el bot sigue trabajando)" disabled={!mine || (phase !== "thinking" && phase !== "speaking")} onClick={interruptConversation} className={btn}><Square className="h-4 w-4" /></button>
      <button type="button" aria-label="Terminar conversación de voz" onClick={onEnd} className={`${btn} !bg-red-950 text-red-300`}><X className="h-5 w-5" /></button>
    </div>
    {!live && <BotReplyVoice id={agent.id} enabled={active} />}
    <button type="button" onClick={openSettings} className="mt-4 flex items-center justify-center gap-1.5 text-xs text-neutral-500 hover:text-white cursor-pointer"><Settings2 className="h-3.5 w-3.5" />Ajustes de voz</button>
  </div>;
}
