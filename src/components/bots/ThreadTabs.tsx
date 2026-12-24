import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlarmClock, Archive, ArchiveRestore, ChevronDown, GitBranch, MessageSquare, Pencil, Plus, Trash2, X } from "lucide-react";
import { DockPopupMenu, type DockMenuItem } from "../dock/Dock";
import { team, type TeamThread } from "../../lib/team";
import { openTabs, threadUnread, useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");

/** "new" is the draft tab: a thread that starts with its first message */
export const DRAFT = "new";

const StatusDot: React.FC<{ t: TeamThread }> = ({ t }) => {
  if (t.status === "waiting") return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" title="Te espera" />;
  if (t.status === "running") return <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" title="Trabajando" />;
  if (t.status === "queued") return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-neutral-500" title="En cola" />;
  if (t.error) return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-400" title="Falló" />;
  if (threadUnread(t)) return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tint)]" title="Respuesta sin leer" />;
  return null;
};

/** Renames a thread in place */
const RenameInput: React.FC<{ t: TeamThread; onDone: () => void }> = ({ t, onDone }) => {
  const [title, setTitle] = useState(t.title);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.select(), []);
  const commit = () => {
    const v = title.trim();
    if (v && v !== t.title) void team.threadAction(t.agentId, t.id, "rename", v).catch((e) => toast(errText(e), "error"));
    onDone();
  };
  return (
    <input
      ref={ref}
      value={title}
      maxLength={80}
      onChange={(e) => setTitle(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") onDone();
        e.stopPropagation();
      }}
      aria-label="Nombre del hilo"
      className="h-6 w-36 rounded border border-neutral-600 bg-black px-1.5 text-[12px] text-white focus:outline-none"
    />
  );
};

/** The menu of one thread: rename, archive or restore, delete */
export function threadMenuRows(t: TeamThread, onRename: () => void): DockMenuItem[] {
  const act = (action: "archive" | "restore" | "delete") => () =>
    void team
      .threadAction(t.agentId, t.id, action)
      .then(() => action === "delete" && toast(`Hilo «${t.title}» borrado`))
      .catch((e) => toast(errText(e), "error"));
  return [
    { label: "Renombrar", icon: <Pencil className="h-3.5 w-3.5" />, onClick: onRename },
    t.archived
      ? { label: "Restaurar", icon: <ArchiveRestore className="h-3.5 w-3.5" />, onClick: act("restore") }
      : { label: "Archivar", icon: <Archive className="h-3.5 w-3.5" />, onClick: act("archive"), disabled: t.status !== "idle" },
    { separator: true },
    { label: "Borrar el hilo", icon: <Trash2 className="h-3.5 w-3.5" />, onClick: act("delete"), disabled: t.status === "running" },
  ];
}

/**
 * The threads of an agent above its chat: its own chat, one tab for each open side thread, "+" for a new one and a
 * menu with every thread (the archived ones in their own group).
 */
export const ThreadTabs: React.FC<{ agentId: string }> = ({ agentId }) => {
  const tabIds = useTeamStore((s) => s.tabs[agentId]);
  const threads = useTeamStore((s) => s.threads[agentId]);
  const all = useMemo(() => threads ?? [], [threads]);
  const tabs = useMemo(() => openTabs({ tabs: { [agentId]: tabIds as string[] }, threads: { [agentId]: all } }, agentId), [tabIds, all, agentId]);
  const active = useTeamStore((s) => s.activeThread[agentId] ?? "");
  const mainBusy = useTeamStore((s) => s.agents.find((a) => a.id === agentId)?.running.includes("") ?? false);
  const openThread = useTeamStore((s) => s.openThread);
  const closeTab = useTeamStore((s) => s.closeTab);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ rows: DockMenuItem[]; anchor: DOMRect } | null>(null);
  const allRef = useRef<HTMLButtonElement>(null);

  const tabCls = (on: boolean) =>
    `group flex h-7 max-w-[200px] shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] cursor-pointer ${on ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"}`;

  const listRows = (): DockMenuItem[] => {
    const open = all.filter((t) => !t.archived).sort((a, b) => b.updatedAt - a.updatedAt);
    const archived = all.filter((t) => t.archived).sort((a, b) => b.updatedAt - a.updatedAt);
    const row = (t: TeamThread): DockMenuItem => ({
      label: t.title,
      icon: t.branch ? <GitBranch className="h-3.5 w-3.5" /> : <MessageSquare className="h-3.5 w-3.5" />,
      checked: active === t.id,
      onClick: () => openThread(agentId, t.id),
    });
    const rows: DockMenuItem[] = [{ label: "Chat principal", checked: active === "", onClick: () => openThread(agentId, "") }];
    if (open.length) rows.push({ separator: true }, ...open.map(row));
    if (archived.length) rows.push({ separator: true }, { label: `Archivados (${archived.length})`, items: archived.map(row) });
    return rows;
  };

  return (
    <div className="flex min-w-0 items-center gap-1 overflow-x-auto px-3 py-1.5 [scrollbar-width:none]" role="tablist" aria-label="Hilos">
      <button type="button" role="tab" aria-selected={active === ""} onClick={() => openThread(agentId, "")} className={tabCls(active === "")}>
        {mainBusy && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" />}
        <span className="truncate">Chat</span>
      </button>
      {tabs.map((t) =>
        renaming === t.id ? (
          <RenameInput key={t.id} t={t} onDone={() => setRenaming(null)} />
        ) : (
          <div
            key={t.id}
            role="tab"
            tabIndex={0}
            aria-selected={active === t.id}
            title={t.error ? `${t.title}\n${t.error}` : t.title}
            onClick={() => openThread(agentId, t.id)}
            onDoubleClick={() => setRenaming(t.id)}
            onKeyDown={(e) => e.key === "Enter" && openThread(agentId, t.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ rows: threadMenuRows(t, () => setRenaming(t.id)), anchor: (e.currentTarget as HTMLElement).getBoundingClientRect() });
            }}
            className={tabCls(active === t.id)}
          >
            {t.branch && <GitBranch className="h-3 w-3 shrink-0 text-neutral-500" />}
            {t.routineId && <AlarmClock className="h-3 w-3 shrink-0 text-neutral-500" />}
            <StatusDot t={t} />
            <span className="truncate">{t.title}</span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                closeTab(agentId, t.id);
              }}
              aria-label={`Cerrar la pestaña ${t.title}`}
              title="Cerrar la pestaña (el hilo sigue en la lista)"
              className="-mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-neutral-500 opacity-0 hover:bg-neutral-700 hover:text-white group-hover:opacity-100 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ),
      )}
      {active === DRAFT && (
        <span role="tab" aria-selected className={tabCls(true)}>
          <span className="truncate">Hilo nuevo</span>
        </span>
      )}
      <button type="button" onClick={() => openThread(agentId, DRAFT)} aria-label="Hilo nuevo" title="Hilo nuevo: trabaja aparte, en paralelo al chat" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer">
        <Plus className="h-3.5 w-3.5" />
      </button>
      {all.length > 0 && (
        <button
          ref={allRef}
          type="button"
          onClick={() => setMenu({ rows: listRows(), anchor: allRef.current!.getBoundingClientRect() })}
          aria-label="Todos los hilos"
          title="Todos los hilos"
          className="flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer"
        >
          {all.filter((t) => !t.archived).length}
          <ChevronDown className="h-3 w-3" />
        </button>
      )}
      {menu && <DockPopupMenu rows={menu.rows} anchor={menu.anchor} onClose={() => setMenu(null)} />}
    </div>
  );
};
