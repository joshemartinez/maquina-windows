import React, { useEffect, useRef, useState } from "react";
import { History, MessageSquarePlus, Pencil, Trash2, X } from "lucide-react";
import { useOrchestratorStore, type Conversation } from "../../store/useOrchestratorStore";
import { currentLocale, useLanguage } from "../../lib/i18n";

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "ahora";
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  if (s < 86400 * 30) return `hace ${Math.round(s / 86400)} d`;
  return new Date(ms).toLocaleDateString(currentLocale(), { day: "numeric", month: "short" });
}

/** A title that turns into a text box: Enter keeps the new name, Esc leaves it as it was. */
const EditableTitle: React.FC<{ value: string; editing: boolean; onCommit: (title: string) => void; onCancel: () => void; className?: string }> = ({ value, editing, onCommit, onCancel, className = "" }) => {
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) {
      setDraft(value);
      requestAnimationFrame(() => {
        ref.current?.focus();
        ref.current?.select();
      });
    }
  }, [editing, value]);
  if (!editing) return <span className={`min-w-0 truncate ${className}`}>{value}</span>;
  return (
    <input
      ref={ref}
      value={draft}
      maxLength={80}
      aria-label="Nombre de la conversación"
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") onCommit(draft);
        if (e.key === "Escape") onCancel();
      }}
      onBlur={() => onCommit(draft)}
      className={`min-w-0 flex-1 rounded border border-neutral-600 bg-neutral-900 px-1.5 py-0.5 text-xs text-white focus:outline-none ${className}`}
    />
  );
};

/** Under the chat header: the conversation's name (click to rename), a new-conversation button and the list of saved ones. */
export const ConversationBar: React.FC = () => {
  // dates and names are drawn in the language of the interface: draw again when it changes
  useLanguage((st) => st.lang);
  const conversations = useOrchestratorStore((s) => s.conversations);
  const activeId = useOrchestratorStore((s) => s.activeId);
  const open = useOrchestratorStore((s) => s.openConversation);
  const rename = useOrchestratorStore((s) => s.renameConversation);
  const remove = useOrchestratorStore((s) => s.deleteConversation);
  const fresh = useOrchestratorStore((s) => s.newConversation);
  const items = useOrchestratorStore((s) => s.items);

  const [listOpen, setListOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const active = conversations.find((c) => c.id === activeId);

  const commit = (id: string, title: string) => {
    setRenamingId(null);
    rename(id, title);
  };

  // a plain function, not a component: a component defined here would be rebuilt on every render and drop the typing focus
  const renderRow = (c: Conversation) => (
    <div key={c.id} className={`group flex items-center gap-2 rounded-md px-2 py-1.5 ${c.id === activeId ? "bg-neutral-900" : "hover:bg-neutral-900/70"}`}>
      {renamingId === c.id ? (
        <EditableTitle value={c.title} editing onCommit={(t) => commit(c.id, t)} onCancel={() => setRenamingId(null)} />
      ) : (
        <button
          type="button"
          onClick={() => {
            open(c.id);
            setListOpen(false);
          }}
          className="min-w-0 flex-1 cursor-pointer text-left"
        >
          <span className="block truncate text-xs">{c.title}</span>
          <span className="block text-[10px] text-neutral-600">
            {ago(c.updatedAt)} · {c.items.filter((i) => i.kind === "user").length} {c.items.filter((i) => i.kind === "user").length === 1 ? "mensaje" : "mensajes"}
          </span>
        </button>
      )}
      {confirmId === c.id ? (
        <span className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={() => { setConfirmId(null); remove(c.id); }} className="h-6 rounded-md border border-red-500/40 px-2 text-[11px] text-red-300 hover:bg-red-500/10 cursor-pointer">
            Borrar
          </button>
          <button type="button" aria-label="Cancelar" onClick={() => setConfirmId(null)} className="flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:text-white cursor-pointer">
            <X className="h-3.5 w-3.5" />
          </button>
        </span>
      ) : (
        renamingId !== c.id && (
          <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            <button type="button" title="Cambiar el nombre" aria-label={`Cambiar el nombre de ${c.title}`} onClick={() => setRenamingId(c.id)} className="flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer">
              <Pencil className="h-3 w-3" />
            </button>
            <button type="button" title="Borrar la conversación" aria-label={`Borrar ${c.title}`} onClick={() => setConfirmId(c.id)} className="flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-800 hover:text-red-400 cursor-pointer">
              <Trash2 className="h-3 w-3" />
            </button>
          </span>
        )
      )}
    </div>
  );

  return (
    <div className="relative flex shrink-0 items-center gap-1 border-b border-neutral-900 px-2.5 py-1.5">
      <button
        type="button"
        onClick={() => setListOpen((v) => !v)}
        aria-pressed={listOpen}
        title={`Conversaciones guardadas (${conversations.length})`}
        aria-label="Conversaciones guardadas"
        className={`flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] cursor-pointer ${listOpen ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"}`}
      >
        <History className="h-3.5 w-3.5" />
        {conversations.length > 0 && <span className="font-mono tabular-nums">{conversations.length}</span>}
      </button>

      <div className="flex min-w-0 flex-1 items-center gap-1 text-xs">
        {active ? (
          <>
            <EditableTitle value={active.title} editing={renamingId === active.id} onCommit={(t) => commit(active.id, t)} onCancel={() => setRenamingId(null)} />
            {renamingId !== active.id && (
              <button type="button" title="Cambiar el nombre" aria-label="Cambiar el nombre de la conversación" onClick={() => setRenamingId(active.id)} className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-neutral-600 hover:text-white cursor-pointer">
                <Pencil className="h-3 w-3" />
              </button>
            )}
          </>
        ) : (
          <span className="truncate text-neutral-600">Conversación nueva</span>
        )}
      </div>

      <button
        type="button"
        onClick={() => {
          fresh();
          setListOpen(false);
        }}
        disabled={!activeId && !items.length}
        title="Empezar una conversación nueva (la actual queda guardada)"
        aria-label="Nueva conversación"
        className="flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-neutral-400 hover:bg-neutral-900 hover:text-white disabled:opacity-30 cursor-pointer"
      >
        <MessageSquarePlus className="h-3.5 w-3.5" />
        Nueva
      </button>

      {listOpen && (
        <div role="listbox" aria-label="Conversaciones guardadas" onMouseDown={(e) => e.stopPropagation()} className="absolute inset-x-2 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-lg border border-neutral-700 bg-neutral-950 p-1 shadow-2xl">
          {conversations.length === 0 && <p className="px-3 py-3 text-center text-[11px] text-neutral-600">Todavía no hay conversaciones guardadas.</p>}
          {conversations.map(renderRow)}
        </div>
      )}
    </div>
  );
};
