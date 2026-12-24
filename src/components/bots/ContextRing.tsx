import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquarePlus, Shrink } from "lucide-react";
import { team, type TeamAgent } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";
import { Modal } from "../ui/kit";
import { BotAvatar } from "../mascot/BotAvatar";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const tokens = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, "")}K` : String(n);

type Level = "quiet" | "normal" | "warning" | "danger";
const levelOf = (pct: number): Level => (pct >= 90 ? "danger" : pct >= 70 ? "warning" : pct >= 50 ? "normal" : "quiet");

/**
 * How full the context of the open conversation is: a small ring left of the microphone, with no number. Clicking it
 * opens a card with the percentage, a bar, the tokens, and two actions: compact now and start a new chat (which asks
 * first). Before a turn of the current session has been measured, a plain «new chat» button stands in its place.
 */
export const ContextRing: React.FC<{ agentId: string; thread: string; agent?: TeamAgent; working?: boolean; canCompact?: boolean }> = ({
  agentId,
  thread,
  agent,
  working = false,
  canCompact = true,
}) => {
  // raw state as the refresh signal: both change after every turn
  const agents = useTeamStore((s) => s.agents);
  const threads = useTeamStore((s) => s.threads);
  const [use, setUse] = useState<{ tokens: number; window: number } | null>(null);
  const [open, setOpen] = useState<DOMRect | null>(null);
  const [closing, setClosing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    team
      .contextUse()
      .then((all) => alive && setUse(all[`${agentId}/${thread || "main"}`] ?? null))
      .catch(() => alive && setUse(null));
    return () => {
      alive = false;
    };
  }, [agentId, thread, agents, threads]);

  const close = () => {
    if (!open || closing) return;
    setClosing(true);
    window.setTimeout(() => {
      setOpen(null);
      setClosing(false);
    }, 150);
  };

  // outside click and Escape close the card
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      const target = e.target as Node;
      if (cardRef.current?.contains(target) || btnRef.current?.contains(target)) return;
      close();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, closing]);

  const compact = async () => {
    setBusy(true);
    setError(null);
    try {
      await team.compact(agentId, thread);
      close();
      toast("Contexto compactado: la próxima respuesta empieza de cero leyendo lo reciente");
    } catch (e) {
      setError(errText(e) || "No se pudo compactar el contexto. Inténtalo de nuevo.");
    } finally {
      setBusy(false);
    }
  };

  const startNew = async () => {
    setBusy(true);
    setError(null);
    try {
      await team.newSession(agentId, thread);
      setConfirm(false);
      setUse(null);
      toast("Nuevo chat iniciado");
    } catch (e) {
      setError(errText(e) || "No se pudo iniciar un nuevo chat.");
    } finally {
      setBusy(false);
    }
  };

  const dialog = confirm && (
    <Modal title="" onClose={() => setConfirm(false)} width="max-w-sm">
      <div className="flex flex-col items-center gap-3 text-center">
        {agent && <BotAvatar source={agent.avatar} size={44} label={agent.name} />}
        <h3 className="text-[15px] font-semibold text-white">{`¿Iniciar un nuevo chat con ${agent?.name ?? "este bot"}?`}</h3>
        <p className="text-[12.5px] leading-relaxed text-neutral-400">
          El bot olvida este chat. Los mensajes siguen visibles. Las instrucciones, el modelo, las herramientas, los recuerdos y su carpeta no cambian.
        </p>
        {error && <p role="alert" className="text-[12px] text-red-400">{error}</p>}
        <div className="mt-1 flex w-full gap-2">
          <button type="button" autoFocus onClick={() => setConfirm(false)} className="btn-soft h-9 flex-1 rounded-full text-[13px] font-medium cursor-pointer">
            Cancelar
          </button>
          <button type="button" disabled={busy} onClick={() => void startNew()} className="btn-tint h-9 flex-1 rounded-full text-[13px] font-medium disabled:opacity-50 cursor-pointer">
            Iniciar nuevo chat
          </button>
        </div>
      </div>
    </Modal>
  );

  // nothing measured yet: a plain «new chat» button in the same place
  if (!use) {
    return (
      <>
        <button
          type="button"
          onClick={() => {
            setError(null);
            setConfirm(true);
          }}
          aria-label="Nuevo chat"
          title="Nuevo chat"
          className="ctx-ring-btn"
        >
          <MessageSquarePlus className="h-4 w-4" />
        </button>
        {dialog}
      </>
    );
  }

  const share = use.window ? Math.min(1, use.tokens / use.window) : 0;
  const pct = Math.round(share * 100);
  const level = levelOf(pct);
  const size = 16;
  const r = 6.65;
  const c = 2 * Math.PI * r;
  const label = `Contexto lleno al ${pct}%`;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={!!open}
        onClick={(e) => {
          if (open) return close();
          setError(null);
          setOpen(e.currentTarget.getBoundingClientRect());
        }}
        className="ctx-ring-btn"
      >
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" className="ctx-ring-track" strokeWidth={2} />
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            className={`ctx-ring-arc is-${level}`}
            strokeWidth={2}
            strokeLinecap={share * c < 2 ? "butt" : "round"}
            strokeDasharray={c}
            strokeDashoffset={c * (1 - share)}
          />
        </svg>
      </button>

      {open &&
        createPortal(
          <div
            ref={cardRef}
            role="dialog"
            aria-label="Contexto"
            className={`ctx-card ${closing ? "is-closing" : ""}`}
            style={{ right: window.innerWidth - open.right, bottom: window.innerHeight - open.top + 8 }}
          >
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-[14px] font-semibold text-white">Contexto</span>
              <span className={`ctx-pct tabular-nums is-${level}`}>{`Lleno al ${pct}%`}</span>
            </div>
            <div className="ctx-bar" aria-hidden>
              <span className={`ctx-bar-used is-${level}`} style={{ width: `max(4px, ${share * 100}%)` }} />
              <span className="ctx-bar-free" />
            </div>
            <p className="-mt-2 text-[12px] leading-4 text-neutral-500 tabular-nums">{`${tokens(use.tokens)} de ${tokens(use.window)} tokens`}</p>
            {error && <p role="alert" className="text-[12px] leading-4 text-red-400">{error}</p>}
            <div className="ctx-actions">
              {canCompact && (
                <button type="button" disabled={busy || working} title={working ? "Espera a que termine el turno activo antes de compactar el contexto." : undefined} onClick={() => void compact()} className="ctx-action">
                  <Shrink className="h-4 w-4" /> Compactar ahora
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  close();
                  setError(null);
                  setConfirm(true);
                }}
                className="ctx-action"
              >
                <MessageSquarePlus className="h-4 w-4" /> Nuevo chat
              </button>
            </div>
          </div>,
          document.body
        )}
      {dialog}
    </>
  );
};
