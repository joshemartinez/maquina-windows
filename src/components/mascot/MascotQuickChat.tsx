import React, { useEffect, useRef, useState } from "react";
import { Check, Loader2, MessageSquare, Send, Square, X } from "lucide-react";
import { CopyButton } from "../ui/CopyButton";
import { useMascotStore } from "../../store/useMascotStore";
import { useActiveBotStore } from "../../store/useActiveBotStore";
import { useTeamStore } from "../../store/useTeamStore";
import { team } from "../../lib/team";

const QUICK_WIDTH = 288;

/**
 * The little dialog beside the desktop bot. It talks to the currently active bot's persistent team conversation.
 */
export const MascotQuickChat: React.FC<{ side: "right" | "left" }> = ({ side }) => {
  const activeId = useActiveBotStore((s) => s.id);
  const agents = useTeamStore((s) => s.agents);
  const messages = useTeamStore((s) => s.messages[activeId]);
  const latest = useTeamStore((s) => s.last[activeId]);
  const allRequests = useTeamStore((s) => s.requests);
  const requests = allRequests.filter((r) => r.agentId === activeId);
  const load = useTeamStore((s) => s.load);
  const send = useTeamStore((s) => s.send);
  const select = useTeamStore((s) => s.select);
  const openTeam = useTeamStore((s) => s.setOpen);
  const setQuick = useMascotStore((s) => s.setQuick);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    if (!messages) void load(activeId);
  }, [activeId, load, messages]);

  const agent = agents.find((a) => a.id === activeId);
  const busy = agent?.status === "working" || agent?.status === "waiting";
  const last = messages?.[messages.length - 1] ?? latest;
  const pending = requests[0];

  // the newest words stay in view
  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [last?.id, last?.text.length ?? 0, pending?.id, busy]);

  const submit = () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    void send(activeId, text);
  };
  const openAll = () => {
    setQuick(false);
    select(activeId);
    openTeam(true, activeId);
  };

  return (
    <div
      role="dialog"
      aria-label={`Hablar con ${agent?.name ?? "el bot"}`}
      data-native-overlay="clip"
      style={{ width: QUICK_WIDTH, bottom: "6%", ...(side === "right" ? { left: "100%", marginLeft: 6 } : { right: "100%", marginRight: 6 }) }}
      className="surface-enter pointer-events-auto absolute flex flex-col overflow-hidden rounded-xl border border-neutral-800 bg-neutral-950/95 text-xs text-neutral-100 shadow-2xl backdrop-blur"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          setQuick(false);
        }
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <span
        aria-hidden
        className={`absolute bottom-6 h-2.5 w-2.5 rotate-45 border-neutral-800 bg-neutral-950 ${
          side === "right" ? "-left-[5px] border-b border-l" : "-right-[5px] border-r border-t"
        }`}
      />
      <div className="flex h-8 items-center justify-between border-b border-neutral-800 pl-3 pr-1">
        <span className="text-[11px] font-medium text-neutral-300">{agent?.name ?? "Bot"}</span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={openAll}
            title="Ver la conversación completa"
            aria-label="Ver la conversación completa"
            className="flex h-6 w-6 items-center justify-center rounded text-neutral-400 hover:bg-neutral-800 hover:text-white cursor-pointer"
          >
            <MessageSquare className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setQuick(false)}
            title="Cerrar (Esc)"
            aria-label="Cerrar"
            className="flex h-6 w-6 items-center justify-center rounded text-neutral-400 hover:bg-neutral-800 hover:text-white cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div ref={bodyRef} className="max-h-40 min-h-[44px] space-y-1.5 overflow-y-auto px-3 py-2 select-text">
        {!last && !busy && <p className="text-neutral-500">Dime qué quieres. Este mensaje usa el perfil, el modelo y la conexión de {agent?.name ?? "este bot"}.</p>}
        {last && (
          <div className="flex items-start gap-1">
            <p className={`min-w-0 flex-1 cursor-text select-text whitespace-pre-wrap break-words leading-snug ${last.kind === "error" ? "text-red-400" : last.kind === "in" && last.from === "user" ? "text-neutral-500" : ""}`}>
              {last.kind === "in" && last.from === "user" ? `Tú: ${last.text}` : last.text}
            </p>
            <CopyButton text={last.text} label="Copiar el mensaje" />
          </div>
        )}
        {busy && !pending && (
          <p className="flex items-center gap-1.5 text-neutral-400">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" /> Pensando…
          </p>
        )}
        {pending && (
          <div className="space-y-1.5 rounded-md border border-amber-400/30 bg-amber-400/5 p-2">
            <p className="leading-snug text-amber-100">{pending.question}</p>
            <div className="flex gap-1">
              <button type="button" onClick={() => void team.answer(pending.id, { allow: true })} className="flex h-6 items-center gap-1 rounded bg-white px-2 text-[11px] font-medium text-black hover:bg-neutral-200 cursor-pointer">
                <Check className="h-3 w-3" /> Sí
              </button>
              <button type="button" onClick={() => void team.answer(pending.id, { allow: false })} className="flex h-6 items-center rounded border border-neutral-700 px-2 text-[11px] text-neutral-300 hover:bg-neutral-800 cursor-pointer">
                No
              </button>
            </div>
          </div>
        )}
      </div>

      <form
        className="flex items-center gap-1 border-t border-neutral-800 p-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={`Escríbele a ${agent?.name ?? "tu bot"}…`}
          aria-label={`Mensaje para ${agent?.name ?? "el bot"}`}
          spellCheck={false}
          autoComplete="off"
          className="h-7 min-w-0 flex-1 rounded-md border border-neutral-800 bg-black px-2 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-600 focus:outline-none select-text"
        />
        {busy ? (
          <button type="button" onClick={() => void team.stop(activeId)} title="Parar" aria-label="Parar" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-neutral-800 text-white hover:bg-neutral-700 cursor-pointer">
            <Square className="h-3 w-3 fill-current" />
          </button>
        ) : (
          <button type="submit" disabled={!draft.trim()} title="Enviar (Enter)" aria-label="Enviar" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-white text-black hover:bg-neutral-200 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer">
            <Send className="h-3.5 w-3.5" />
          </button>
        )}
      </form>
    </div>
  );
};
