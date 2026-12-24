import { useRef, useState, type FormEvent } from "react";
import { ArrowRight, BookmarkPlus, Check, ChevronRight, Layers, Paperclip, Pencil, Plus, Terminal, Trash2 } from "lucide-react";
import { t } from "../../lib/i18n";
import { resyncPtySession } from "../../lib/tauriBridge";
import { DIRECTOR_CONTEXT_LIMIT, canAttachWorkspaceWidget, noteDirectorSource, terminalDirectorSource, type DirectorSource } from "../../lib/workspaceDirector";
import { linkedCanvasWorkspace } from "../../lib/workspaceProjectLink";
import { workspaceViewNodes } from "../../lib/workspaceViews";
import { useOrchestratorStore } from "../../store/useOrchestratorStore";
import { readWorkspaceDiff, useWorkspaceDirectorStore } from "../../store/useWorkspaceDirectorStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useViewStore, type AppView } from "../../store/useViewStore";
import type { Workspace, WorkspaceNode, WorkspaceSavedView } from "../../types/workspace";
import { AnchoredPopover, Button, TextInput } from "../ui/kit";

type Panel = "menu" | "view" | "template" | "context";
const row = "flex min-h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-[var(--foreground)] hover:bg-[var(--tint-soft)] focus-visible:outline focus-visible:outline-[var(--tint)] cursor-pointer";
const muted = "text-[11px] leading-relaxed text-[var(--muted-foreground)]";

async function readWidget(node: WorkspaceNode): Promise<DirectorSource | undefined> {
  if (node.type === "notes") return noteDirectorSource(node);
  if (node.type === "git") return readWorkspaceDiff(node.id);
  const buffer = useWorkspaceStore.getState().terminalBuffers[node.id] ?? "";
  const live = await resyncPtySession(node.id, Number.MAX_SAFE_INTEGER)
    .then((tail) => tail?.end ? resyncPtySession(node.id, Math.max(0, tail.end - 8_192)) : null)
    .catch(() => null);
  return terminalDirectorSource(node, live?.data || buffer);
}

export function WorkspaceActions({ workspace, view, detached, buttonClass }: {
  workspace: Workspace;
  view: AppView;
  detached: boolean;
  buttonClass: string;
}) {
  const workspaces = useWorkspaceStore((state) => state.workspaces);
  const detachedIds = useWorkspaceStore((state) => state.detachedWorkspaceIds);
  const activeNode = useWorkspaceStore((state) => state.activeNodeId);
  const templates = useWorkspaceStore((state) => state.templates);
  const availableViews = useViewStore((state) => state.availableViews);
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [panel, setPanel] = useState<Panel>("menu");
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const views = workspace.savedViews ?? [];
  const activeView = views.find((item) => item.id === workspace.activeViewId);
  const linked = view === "terminal" && linkedCanvasWorkspace(workspace, workspaces, detachedIds);

  function close() {
    request.current++;
    setAnchor(null);
    setLoading(false);
  }

  function show(next: Panel) {
    setPanel(next);
    setError("");
  }

  function editView(saved?: WorkspaceSavedView) {
    setEditing(saved?.id);
    setName(saved?.name ?? "");
    setSelected(saved?.nodeIds ?? workspaceViewNodes(workspace).filter((node) => !node.minimized).map((node) => node.id));
    show("view");
  }

  function toggleNode(id: string) {
    setSelected((ids) => ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const state = useWorkspaceStore.getState();
    if (panel === "context") {
      if (!selected.length || loading) return;
      const revision = ++request.current;
      setLoading(true);
      setError("");
      const nodes = workspaceViewNodes(state.getActiveWorkspace()).filter((node) => selected.includes(node.id) && canAttachWorkspaceWidget(node));
      const results = await Promise.allSettled(nodes.map(readWidget));
      if (request.current !== revision || useWorkspaceStore.getState().activeWorkspaceId !== workspace.id) return;
      setLoading(false);
      const sources = results.flatMap((result) => result.status === "fulfilled" && result.value ? [result.value] : []);
      const missing = nodes.filter((_node, index) => {
        const result = results[index];
        return result.status === "rejected" || !result.value;
      });
      if (missing.length || nodes.length !== selected.length) {
        setError(missing.length ? t("Sin contenido disponible en {name}. Abre el diff, la nota o la terminal, o desmarca esa ventana.", { name: missing.map((node) => node.title).join(", ") }) : t("Cambió la vista. Vuelve a seleccionar las ventanas."));
        return;
      }
      useWorkspaceDirectorStore.getState().setContext({ workspaceId: workspace.id, sources });
      useOrchestratorStore.getState().setOpen(true);
      close();
      return;
    }
    if (!name.trim()) return;
    try {
      if (panel === "view") state.saveView(name, selected, editing);
      if (panel === "template") state.saveTemplate(workspace.id, name);
      close();
    } catch {
      setError(t("No se pudo guardar la plantilla."));
    }
  }

  if (view === "terminal") return !detached && availableViews.includes("workspace") && (linked || workspace.rootPath) ? (
    <button type="button" className={buttonClass} title={t("Abrir proyecto en Espacios")} aria-label={t("Abrir proyecto en Espacios")}
      onClick={() => linked ? useWorkspaceStore.getState().setActiveWorkspace(linked.id) : useWorkspaceStore.getState().openProjectSpaces(workspace.id)}>
      <Layers size={15} />
    </button>
  ) : null;

  const contextNodes = workspaceViewNodes(workspace).filter((node) => !node.minimized && canAttachWorkspaceWidget(node));
  const choices = panel === "view" ? workspace.nodes : contextNodes;
  const title = panel === "view" ? t(editing ? "Editar vista" : "Guardar vista")
    : panel === "template" ? t("Guardar como plantilla")
    : panel === "context" ? t("Contexto para el Director") : t("Vistas del espacio");

  return <>
    <button ref={trigger} type="button" className={`${buttonClass} !w-auto gap-1.5 px-2`}
      title={t("Vistas del espacio")} aria-label={t("Vistas del espacio")} aria-haspopup="dialog" aria-expanded={!!anchor}
      onClick={(event) => {
        if (anchor) { close(); return; }
        show("menu");
        setAnchor(event.currentTarget.getBoundingClientRect());
      }}>
      <Layers size={15} />
      <span className="hidden max-w-28 truncate text-xs xl:inline">{activeView?.name ?? t("Vistas")}</span>
    </button>
    {!detached && availableViews.includes("terminal") && workspace.rootPath && (
      <button type="button" className={buttonClass} title={t("Abrir proyecto en Terminal")} aria-label={t("Abrir proyecto en Terminal")}
        onClick={() => useWorkspaceStore.getState().openProjectTerminal(workspace.id)}>
        <Terminal size={15} />
      </button>
    )}
    {anchor && <AnchoredPopover anchor={anchor} ignoreEl={trigger.current} width={312} label={title} onClose={close}
      onSubmit={panel === "menu" ? undefined : submit}>
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-[var(--foreground)]">{title}</h2>
        {panel !== "menu" && <Button type="button" size="sm" variant="ghost" onClick={() => {
          request.current++;
          setLoading(false);
          show("menu");
        }}>{t("Atrás")}</Button>}
      </div>
      {panel === "menu" ? <>
        <div className="max-h-48 space-y-0.5 overflow-y-auto" aria-label={t("Vistas guardadas")}>
          <button type="button" className={row} aria-pressed={!activeView}
            onClick={() => { useWorkspaceStore.getState().selectView(); close(); }}>
            <Layers size={14} /><span className="flex-1">{t("Todas las ventanas")}</span>{!activeView && <Check size={13} />}
          </button>
          {views.map((item) => <div className="flex items-center gap-0.5" key={item.id}>
            <button type="button" className={row} aria-pressed={item.id === activeView?.id}
              onClick={() => { useWorkspaceStore.getState().selectView(item.id); close(); }}>
              <span className="flex-1 truncate">{item.name}</span>{item.id === activeView?.id && <Check size={13} />}
            </button>
            <button type="button" className={`${buttonClass} shrink-0`} aria-label={t("Editar vista {name}", { name: item.name })}
              title={t("Editar vista")} onClick={() => editView(item)}><Pencil size={13} /></button>
          </div>)}
          <button type="button" className={row} onClick={() => editView()}><Plus size={14} />{t("Guardar vista")}</button>
        </div>
        <div className="space-y-0.5 border-t border-[var(--border)] pt-2">
          <button type="button" className={row} onClick={() => { setName(workspace.name); show("template"); }}>
            <BookmarkPlus size={14} /><span className="flex-1">{t("Guardar como plantilla")}</span><ChevronRight size={12} />
          </button>
          <button type="button" className={row} onClick={() => {
            setSelected(contextNodes.some((node) => node.id === activeNode) && activeNode ? [activeNode] : []);
            show("context");
          }}><Paperclip size={14} /><span className="flex-1">{t("Contexto para el Director")}</span><ChevronRight size={12} /></button>
        </div>
      </> : <>
        {panel !== "context" && <TextInput key={panel} autoFocus aria-label={t("Nombre")} value={name} maxLength={80}
          onChange={(event) => setName(event.target.value)} />}
        {panel === "template" ? <>
          <p className={muted}>{t("Guarda la distribución, las vistas y los tipos de ventana para usarlos con otra carpeta.")}</p>
          {!!templates.length && <div className="max-h-36 overflow-y-auto border-t border-[var(--border)] pt-1">
            <p className={muted}>{t("Mis plantillas")}</p>
            {templates.map((item) => <div className="flex items-center gap-2" key={item.id}>
              <span className="flex-1 truncate text-xs">{item.name}</span>
              <button type="button" className={buttonClass} aria-label={t("Eliminar plantilla {name}", { name: item.name })}
                onClick={() => {
                  try { useWorkspaceStore.getState().removeTemplate(item.id); setError(""); }
                  catch { setError(t("No se pudo eliminar la plantilla.")); }
                }}><Trash2 size={13} /></button>
            </div>)}
          </div>}
        </> : <>
          <p className={muted}>
            {t(panel === "view" ? "Elige las ventanas que se verán en esta vista." : "Elige notas abiertas, diffs de Git y salidas recientes de terminal. Se adjuntarán al próximo mensaje que envíes.")}
          </p>
          <div className="max-h-44 space-y-0.5 overflow-y-auto">
            {choices.map((node) => (
              <label className={row} key={node.id}>
                <input type="checkbox" checked={selected.includes(node.id)} className="accent-[var(--tint)]"
                  disabled={loading || (panel === "context" && selected.length >= DIRECTOR_CONTEXT_LIMIT && !selected.includes(node.id))}
                  onChange={() => toggleNode(node.id)} />
                <span className="truncate">{node.title}</span>
              </label>
            ))}
            {!choices.length && <p className={muted}>{t("No hay ventanas disponibles en esta vista.")}</p>}
          </div>
        </>}
        {error && <p role="alert" className="text-xs text-[var(--destructive)]">{error}</p>}
        <div className="flex items-center justify-end gap-2">
          {panel === "view" && editing && <Button type="button" size="sm" variant="ghost" className="mr-auto"
            onClick={() => { useWorkspaceStore.getState().removeView(editing); close(); }}><Trash2 size={13} />{t("Eliminar vista")}</Button>}
          <Button size="sm" type="submit" variant="primary" disabled={panel === "context" ? loading || !selected.length : !name.trim()}>
            {t(panel === "context" ? loading ? "Leyendo ventanas…" : "Adjuntar al Director" : "Guardar")}
            {panel === "context" && !loading && <ArrowRight size={13} />}
          </Button>
        </div>
      </>}
    </AnchoredPopover>}
  </>;
}
