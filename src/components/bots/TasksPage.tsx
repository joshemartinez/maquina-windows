import React, { useMemo, useState } from "react";
import { Archive, ArchiveRestore, GitBranch, ListTodo, MessageSquare } from "lucide-react";
import { BotAvatar } from "../mascot/BotAvatar";
import { BotChat } from "./BotChat";
import { team, type TeamThread } from "../../lib/team";
import { threadUnread, useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");

const SECTIONS: { id: string; label: string; test: (t: TeamThread) => boolean }[] = [
  { id: "needs", label: "Te necesitan", test: (t) => !t.archived && t.status === "waiting" },
  { id: "running", label: "En curso", test: (t) => !t.archived && t.status === "running" },
  { id: "queued", label: "En cola", test: (t) => !t.archived && t.status === "queued" },
  { id: "open", label: "Abiertos", test: (t) => !t.archived && t.status === "idle" },
  { id: "archived", label: "Archivados", test: (t) => t.archived },
];

function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return "ahora";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  return new Date(at).toLocaleDateString("es", { day: "numeric", month: "short" });
}

/** Every side thread of every bot, by what needs attention; one opens beside the list. */
export const TasksPage: React.FC = () => {
  const threads = useTeamStore((s) => s.threads);
  const agents = useTeamStore((s) => s.agents);
  const openThread = useTeamStore((s) => s.openThread);
  const [open, setOpen] = useState<{ agentId: string; id: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const all = useMemo(() => Object.values(threads).flat().sort((a, b) => b.updatedAt - a.updatedAt), [threads]);
  const current = open ? all.find((t) => t.agentId === open.agentId && t.id === open.id) : undefined;
  const agentOf = (id: string) => agents.find((a) => a.id === id);

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-[340px] shrink-0 flex-col border-r border-neutral-800">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-neutral-800 px-4">
          <ListTodo className="h-4 w-4 text-neutral-400" />
          <span className="text-[13px] font-medium">Tareas</span>
          <span className="text-[12px] text-neutral-500">{all.filter((t) => !t.archived).length}</span>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {all.length === 0 && (
            <div className="space-y-2 px-3 py-10 text-center text-[12px] text-neutral-500">
              <p className="text-[13px] text-neutral-300">Sin tareas todavía</p>
              <p>Abre un hilo nuevo con «+» en el chat de un bot, o deja que un bot empiece uno con start_task. Aquí verás todos, de todos los bots.</p>
            </div>
          )}
          {SECTIONS.map((sec) => {
            const list = all.filter(sec.test);
            if (!list.length) return null;
            if (sec.id === "archived" && !showArchived) {
              return (
                <button key={sec.id} type="button" onClick={() => setShowArchived(true)} className="mt-3 flex h-7 w-full items-center gap-2 rounded-md px-2.5 text-[12px] text-neutral-500 hover:bg-neutral-900 hover:text-white cursor-pointer">
                  <Archive className="h-3.5 w-3.5" /> {`Archivados (${list.length})`}
                </button>
              );
            }
            return (
              <section key={sec.id} className="pt-3">
                <p className="px-2.5 pb-1 text-[11px] font-medium uppercase tracking-wide text-neutral-500">{`${sec.label} · ${list.length}`}</p>
                <div className="space-y-0.5">
                  {list.map((t) => {
                    const a = agentOf(t.agentId);
                    const on = open?.agentId === t.agentId && open.id === t.id;
                    return (
                      <button
                        key={`${t.agentId}/${t.id}`}
                        type="button"
                        onClick={() => {
                          setOpen({ agentId: t.agentId, id: t.id });
                          if (threadUnread(t)) void team.threadAction(t.agentId, t.id, "read").catch(() => {});
                        }}
                        className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left cursor-pointer ${on ? "bg-neutral-900" : "hover:bg-neutral-900/60"}`}
                      >
                        <BotAvatar source={a?.avatar ?? null} size={26} label={a?.name ?? t.agentId} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            {t.branch && <GitBranch className="h-3 w-3 shrink-0 text-neutral-500" />}
                            <span className="min-w-0 flex-1 truncate text-[12.5px] text-white">{t.title}</span>
                            {threadUnread(t) && t.status === "idle" && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tint)]" />}
                            <span className="shrink-0 text-[10.5px] text-neutral-500">{ago(t.updatedAt)}</span>
                          </span>
                          <span className="block truncate text-[11px] text-neutral-500">
                            {`${a?.name ?? t.agentId}${t.startedBy !== "user" ? " · lo empezó el bot" : ""}${t.error ? " · falló" : ""}${t.queued ? ` · ${t.queued} en cola` : ""}`}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {current ? (
          <>
            <header className="flex h-12 shrink-0 items-center gap-2 border-b border-neutral-800 px-4">
              <BotAvatar source={agentOf(current.agentId)?.avatar ?? null} size={22} label={agentOf(current.agentId)?.name ?? ""} />
              <span className="min-w-0 truncate text-[13px] font-medium">{current.title}</span>
              <span className="truncate text-[12px] text-neutral-500">{agentOf(current.agentId)?.name}</span>
              <span className="flex-1" />
              <button type="button" onClick={() => openThread(current.agentId, current.id)} className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer">
                <MessageSquare className="h-3.5 w-3.5" /> Abrir en el chat
              </button>
              <button
                type="button"
                onClick={() => void team.threadAction(current.agentId, current.id, current.archived ? "restore" : "archive").catch((e) => toast(errText(e), "error"))}
                disabled={!current.archived && current.status !== "idle"}
                className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-neutral-300 hover:bg-neutral-900 hover:text-white disabled:opacity-40 cursor-pointer"
              >
                {current.archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
                {current.archived ? "Restaurar" : "Archivar"}
              </button>
            </header>
            <BotChat key={`${current.agentId}/${current.id}`} agentId={current.agentId} thread={current.id} />
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-[12px] text-neutral-500">Elige una tarea para verla aquí</div>
        )}
      </div>
    </div>
  );
};
