import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Crown, Loader2, Plus, Settings2, Users, X } from "lucide-react";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { DIRECTOR_ID, type TeamAgent } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { AgentEditor } from "./AgentEditor";
import { TeamChat } from "./TeamChat";

const STATUS: Record<TeamAgent["status"], { label: string; dot: string }> = {
  idle: { label: "Libre", dot: "bg-neutral-600" },
  working: { label: "Trabajando", dot: "bg-emerald-400 animate-pulse" },
  waiting: { label: "Te espera", dot: "bg-amber-400" },
};

const cliDef = (cli: string) => AGENTS.find((a) => a.id === cli);

export const StatusBadge: React.FC<{ status: TeamAgent["status"]; queued?: number }> = ({ status, queued }) => (
  <span className="inline-flex items-center gap-1.5 text-[10.5px] text-neutral-500">
    <span className={`h-1.5 w-1.5 rounded-full ${STATUS[status].dot}`} />
    {STATUS[status].label}
    {queued ? ` · ${queued} en cola` : ""}
  </span>
);

const DirectorIntro: React.FC = () => (
  <div className="space-y-2 pt-2 text-xs leading-relaxed text-neutral-400">
    <p>El Director recibe tus encargos, los reparte entre los agentes del equipo según su perfil y te devuelve el resultado combinado.</p>
    <p className="text-neutral-500">Crea agentes con «Nuevo agente» y describe bien su rol: es lo que el Director lee para decidir a quién encargar cada parte.</p>
  </div>
);

/** The persistent agent team: each agent with its own profile, memory and conversation, and the Director coordinating them. */
export const TeamPanel: React.FC = () => {
  const open = useTeamStore((s) => s.open);
  const setOpen = useTeamStore((s) => s.setOpen);
  const agents = useTeamStore((s) => s.agents);
  const requests = useTeamStore((s) => s.requests);
  const selected = useTeamStore((s) => s.selected);
  const select = useTeamStore((s) => s.select);
  const ready = useTeamStore((s) => s.ready);
  const error = useTeamStore((s) => s.error);
  /** "chat", "edit" (the selected agent) or "new" */
  const [mode, setMode] = useState<"chat" | "edit" | "new">("chat");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target instanceof HTMLElement && e.target.closest("[role=listbox]"))) {
        e.stopPropagation();
        if (mode !== "chat") setMode("chat");
        else setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, mode, setOpen]);

  if (!open) return null;
  const agent = agents.find((a) => a.id === selected);
  const pendingOf = (id: string) => requests.filter((r) => r.agentId === id).length;

  return createPortal(
    <div onMouseDown={() => setOpen(false)} style={{ zIndex: 1050 }} className="scrim-enter fixed inset-0 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Equipo de agentes"
        onMouseDown={(e) => e.stopPropagation()}
        className="surface-enter flex h-[min(760px,calc(100vh-48px))] w-full max-w-5xl overflow-hidden rounded-xl border border-neutral-800 bg-neutral-950 text-white shadow-2xl"
      >
        <aside className="flex w-60 shrink-0 flex-col border-r border-neutral-800">
          <div className="flex h-11 items-center gap-2 border-b border-neutral-800 px-3">
            <Users className="h-3.5 w-3.5 text-neutral-400" />
            <span className="text-[13px] font-medium">Equipo</span>
          </div>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
            {!ready && !error && (
              <p className="flex items-center gap-2 px-2 py-2 text-[11px] text-neutral-500">
                <Loader2 className="h-3 w-3 animate-spin" /> Cargando…
              </p>
            )}
            {agents.map((a) => {
              const pending = pendingOf(a.id);
              const def = cliDef(a.cli);
              return (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => {
                    select(a.id);
                    setMode("chat");
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left cursor-pointer ${a.id === selected && mode !== "new" ? "bg-neutral-800" : "hover:bg-neutral-900"}`}
                >
                  <span className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-neutral-900 text-neutral-300">
                    {a.id === DIRECTOR_ID ? <Crown className="h-3.5 w-3.5" /> : def ? <Logo agent={def} className="h-3.5 w-3.5" /> : null}
                    {pending > 0 && <span className="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-amber-400 px-0.5 text-[9px] font-semibold text-black">{pending}</span>}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs text-white">{a.name}</span>
                    <StatusBadge status={a.status} queued={a.queued} />
                  </span>
                </button>
              );
            })}
          </div>
          <div className="border-t border-neutral-800 p-1.5">
            <button
              type="button"
              onClick={() => setMode("new")}
              className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 text-xs cursor-pointer ${mode === "new" ? "bg-neutral-800 text-white" : "text-neutral-300 hover:bg-neutral-900"}`}
            >
              <Plus className="h-3.5 w-3.5" /> Nuevo agente
            </button>
          </div>
        </aside>

        <section className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-11 shrink-0 items-center gap-3 border-b border-neutral-800 px-4">
            {mode === "new" ? (
              <span className="text-[13px] font-medium">Nuevo agente</span>
            ) : agent ? (
              <>
                <span className="min-w-0 truncate text-[13px] font-medium">{agent.name}</span>
                {agent.title && <span className="min-w-0 truncate text-[11px] text-neutral-500">{agent.title}</span>}
                <StatusBadge status={agent.status} queued={agent.queued} />
              </>
            ) : null}
            <span className="flex-1" />
            {agent && mode !== "new" && (
              <button
                type="button"
                onClick={() => setMode(mode === "edit" ? "chat" : "edit")}
                aria-pressed={mode === "edit"}
                className={`flex h-7 items-center gap-1.5 rounded-md px-2 text-[11px] cursor-pointer ${mode === "edit" ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"}`}
              >
                <Settings2 className="h-3.5 w-3.5" /> Perfil
              </button>
            )}
            <button type="button" onClick={() => setOpen(false)} title="Cerrar (Esc)" aria-label="Cerrar" className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer">
              <X className="h-3.5 w-3.5" />
            </button>
          </header>

          {error && <p className="border-b border-red-500/20 bg-red-500/5 px-4 py-2 text-[11px] text-red-300">{error}</p>}

          {mode === "new" ? (
            <AgentEditor
              key="new"
              agent={null}
              onDone={(id) => {
                if (id) select(id);
                setMode("chat");
              }}
            />
          ) : agent && mode === "edit" ? (
            <AgentEditor key={agent.id} agent={agent} onDone={() => setMode("chat")} />
          ) : agent ? (
            <TeamChat key={agent.id} agentId={agent.id} autoFocus intro={agent.id === DIRECTOR_ID ? <DirectorIntro /> : <p className="pt-2 text-xs text-neutral-500">{`Escribe a ${agent.name} directamente, o deja que el Director le encargue trabajo.`}</p>} />
          ) : null}
        </section>
      </div>
    </div>,
    document.body
  );
};
