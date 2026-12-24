import { NotebookPen, Paperclip, X } from "lucide-react";
import { useState } from "react";
import { t } from "../../lib/i18n";
import { toast } from "../../lib/toast";
import type { DirectorWorkspaceContext } from "../../lib/workspaceDirector";
import { useWorkspaceDirectorStore } from "../../store/useWorkspaceDirectorStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";

export function DirectorContextChips({ context }: { context: DirectorWorkspaceContext }) {
  return (
    <div className="mb-2 flex flex-wrap gap-1.5" aria-label={t("Contexto adjunto")}>
      {context.sources.map((source, index) => (
        <span key={index} className="flex max-w-full items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--tint-soft)] px-1.5 py-0.5 text-[11px] text-[var(--foreground)]">
          <Paperclip size={11} className="shrink-0" />
          <span className="truncate" title={source.title}>{source.title}</span>
          <button type="button" className="grid h-5 w-5 shrink-0 place-items-center rounded hover:bg-[var(--muted)] cursor-pointer"
            aria-label={t("Quitar {name} del contexto", { name: source.title })}
            onClick={() => {
              const store = useWorkspaceDirectorStore.getState();
              if (store.context !== context) return;
              const sources = context.sources.filter((_item, offset) => index !== offset);
              store.setContext(sources.length ? { ...context, sources } : null);
            }}>
            <X size={11} />
          </button>
        </span>
      ))}
    </div>
  );
}

export function SaveDirectorResponse({ workspaceId, text }: { workspaceId: string; text: string }) {
  const workspace = useWorkspaceStore((state) => state.workspaces.find((item) => item.id === workspaceId));
  const [saved, setSaved] = useState(false);
  if (!workspace) return null;
  return (
    <button type="button" disabled={saved} className="flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-[var(--muted-foreground)] hover:bg-[var(--tint-soft)] hover:text-[var(--foreground)] enabled:cursor-pointer"
      onClick={() => {
        const state = useWorkspaceStore.getState();
        const id = state.saveNoteInWorkspace(workspaceId, text, t("Respuesta del Director"));
        if (!id) return;
        if (state.activeWorkspaceId === workspaceId) useWorkspaceStore.getState().focusAndFrameNode(id);
        setSaved(true);
        toast(t("Nota guardada en {name}", { name: workspace.name }), "done");
      }}>
      <NotebookPen size={12} />{t(saved ? "Guardada en el espacio" : "Guardar en el espacio")}
    </button>
  );
}
