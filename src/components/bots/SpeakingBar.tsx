import React, { useEffect, useState } from "react";
import { Square } from "lucide-react";
import { BotAvatar } from "../mascot/BotAvatar";
import type { TeamAgent } from "../../lib/team";
import { stopSpeaking, useSpeechStore } from "../../lib/speechReader";

/** Above the message box while the bot's answer is read aloud: what it is saying now, and Stop. */
export function SpeakingBar({ agent }: { agent: TeamAgent }) {
  const reading = useSpeechStore((s) => s.reading);
  const level = useSpeechStore((s) => s.level);
  const [levels, setLevels] = useState<number[]>(() => Array.from({ length: 24 }, () => 0));
  useEffect(() => setLevels((l) => [...l.slice(1), level]), [level]);
  if (!reading || reading.agentId !== agent.id) return null;
  return (
    <div role="status" aria-live="polite" className="mb-1.5 flex items-center gap-2 rounded-xl border border-neutral-800 bg-neutral-900/80 px-2 py-1.5">
      <BotAvatar source={agent.avatar} size={22} label={agent.name} agentId={agent.id} status="idle" />
      <div className="flex h-4 shrink-0 items-center gap-[2px]" aria-hidden>
        {levels.map((l, i) => <span key={i} className="w-[2px] rounded-full bg-[var(--tint)]" style={{ height: 2 + l * 13 }} />)}
      </div>
      <span className="min-w-0 flex-1 truncate text-[12px] text-neutral-300">{reading.caption}</span>
      <button type="button" onClick={() => stopSpeaking(agent.id)} aria-label="Dejar de leer" title="Dejar de leer" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-neutral-400 hover:bg-neutral-800 hover:text-white cursor-pointer">
        <Square className="h-3 w-3 fill-current" />
      </button>
    </div>
  );
}
