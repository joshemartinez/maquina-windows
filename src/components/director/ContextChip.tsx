import React, { useEffect, useRef, useState } from "react";
import { Check, FolderGit2, GitBranch } from "lucide-react";
import { useOrchestratorStore } from "../../store/useOrchestratorStore";
import { useProjectFacts } from "../../lib/mascot/projectFacts";
import { MEMORY, type MemoryLevel } from "../../lib/orchestratorContext";
import { AnchoredPopover } from "../ui/kit";

const tokensText = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M` : n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n));
const LEVELS = Object.keys(MEMORY) as MemoryLevel[];

/**
 * The Director's context: how much of the conversation goes to the model at each step, and the project it is working
 * on. The size is the app's own limit (it sends the conversation again at every step, which spends quota), not the
 * model's window: a click opens the choice of how much memory to give it. `compact` is the small version for the bot's
 * little dialog (only the meter).
 */
export const ContextChip: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const usage = useOrchestratorStore((s) => s.usage);
  const memory = useOrchestratorStore((s) => s.memory);
  const setMemory = useOrchestratorStore((s) => s.setMemory);
  const refresh = useOrchestratorStore((s) => s.refreshUsage);
  const facts = useProjectFacts();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // the first measure needs the instructions, which are only built when someone looks
  useEffect(() => refresh(), [refresh]);

  const tone = usage.percent >= 85 ? "bg-red-400" : usage.percent >= 60 ? "bg-amber-400" : "bg-neutral-400";
  const used = tokensText(usage.tokens);
  const limit = tokensText(usage.limit);
  const label = MEMORY[memory].label;
  const hint = usage.trimmed
    ? `Contexto del Director: unos ${used} de ${limit} tokens. Es lo que se envía al modelo en cada paso (memoria «${label}»), no la ventana del propio modelo. Ya se ha resumido lo más antiguo. Clic para ampliarla.`
    : `Contexto del Director: unos ${used} de ${limit} tokens. Es lo que se envía al modelo en cada paso (memoria «${label}»), no la ventana del propio modelo. Clic para ampliarla.`;

  const meter = (
    <button
      ref={buttonRef}
      type="button"
      onClick={() => setAnchor(anchor ? null : buttonRef.current?.getBoundingClientRect() ?? null)}
      title={hint}
      aria-label={hint}
      aria-haspopup="dialog"
      className="flex shrink-0 items-center gap-1.5 rounded px-1 tabular-nums text-neutral-500 hover:bg-neutral-900 hover:text-neutral-200 cursor-pointer"
    >
      <span aria-hidden className="relative h-1 w-9 overflow-hidden rounded-full bg-neutral-800">
        <span className={`absolute inset-y-0 left-0 rounded-full ${tone}`} style={{ width: `${Math.max(3, usage.percent)}%` }} />
      </span>
      <span>{`Contexto ${usage.percent}%`}</span>
    </button>
  );

  const popover = anchor && (
    <AnchoredPopover anchor={anchor} label="Memoria del Director" width={292} placement="above" ignoreEl={buttonRef.current} onClose={() => setAnchor(null)}>
      <div className="-m-1.5 space-y-1" role="radiogroup" aria-label="Memoria del Director">
        <p className="px-2 pt-1 text-[11px] leading-snug text-neutral-400">
          Cuánta conversación recibe el modelo en cada paso. No es el límite del modelo (el tuyo puede tener 1M de contexto): se envía entera en cada paso, así que más memoria gasta más cuota.
        </p>
        {LEVELS.map((level) => (
          <button
            key={level}
            type="button"
            role="radio"
            aria-checked={memory === level}
            onClick={() => {
              setMemory(level);
              setAnchor(null);
            }}
            className={`flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left cursor-pointer hover:bg-neutral-900 ${memory === level ? "bg-neutral-900" : ""}`}
          >
            <Check className={`mt-0.5 h-3 w-3 shrink-0 ${memory === level ? "text-white" : "text-transparent"}`} />
            <span className="min-w-0">
              <span className="block text-xs text-neutral-100">{MEMORY[level].label}</span>
              <span className="block text-[10px] leading-snug text-neutral-500">{MEMORY[level].hint}</span>
            </span>
          </button>
        ))}
      </div>
    </AnchoredPopover>
  );

  if (compact)
    return (
      <div className="flex items-center text-[10px]">
        {meter}
        {popover}
      </div>
    );

  return (
    <div className="flex items-center justify-between gap-3 text-[10px] text-neutral-500">
      <span className="flex min-w-0 items-center gap-1.5">
        <FolderGit2 className="h-3 w-3 shrink-0" />
        <span className="truncate text-neutral-400" title={facts?.name ?? ""}>
          {facts?.name ?? "Sin carpeta"}
        </span>
        {facts?.branch && (
          <>
            <GitBranch className="ml-1 h-3 w-3 shrink-0" />
            <span className="truncate">{facts.branch}</span>
          </>
        )}
        {facts?.changed ? <span className="shrink-0 text-amber-300/80">{`${facts.changed} sin commit`}</span> : null}
      </span>
      {meter}
      {popover}
    </div>
  );
};
