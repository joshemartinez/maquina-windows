import React, { useMemo, useState } from "react";
import { Check, Copy, LayoutGrid, List, Pencil, Play, Plus, RotateCcw, Search, SquareTerminal, Trash2, X, Zap } from "lucide-react";
import { CommandSnippet, WorkspaceNode } from "../../types/workspace";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import {
  ActionButton,
  Button,
  Divider,
  EmptyHint,
  Field,
  MiniSelect,
  Segmented,
  Select,
  TextInput,
  Toolbar,
  ToolButton,
} from "../ui/kit";

export type MacroPadItem = CommandSnippet;

type LayoutView = "grid" | "list";

const CATEGORIES = [
  { value: "Git", label: "Git" },
  { value: "Node", label: "Node" },
  { value: "Rust", label: "Rust" },
  { value: "Docker", label: "Docker" },
  { value: "Sistema", label: "Sistema" },
  { value: "Custom", label: "Otros" },
];

const DEFAULT_MACROS: MacroPadItem[] = [
  { id: "macro-git-status", title: "Estado", command: "git status -sb", category: "Git" },
  { id: "macro-git-pull", title: "Pull", command: "git pull --rebase", category: "Git" },
  { id: "macro-pnpm-dev", title: "Dev", command: "pnpm dev", category: "Node" },
  { id: "macro-pnpm-build", title: "Build", command: "pnpm build", category: "Node" },
  { id: "macro-pnpm-test", title: "Tests", command: "pnpm test:unit", category: "Node" },
  { id: "macro-cargo-check", title: "Check", command: "cargo check", category: "Rust" },
  { id: "macro-cargo-test", title: "Test", command: "cargo test", category: "Rust" },
  { id: "macro-docker-up", title: "Compose up", command: "docker compose up -d", category: "Docker" },
  { id: "macro-kill-port", title: "Liberar :3000", command: "npx kill-port 3000", category: "Sistema" },
];

function inCategory(macroCat: string, filter: string): boolean {
  if (filter === "all") return true;
  const c = (macroCat || "Custom").toLowerCase();
  const f = filter.toLowerCase();
  if (f === "node") return c.includes("node") || c.includes("web");
  if (f === "rust") return c.includes("rust") || c.includes("cargo");
  return c === f;
}

const categoryLabel = (cat: string) => CATEGORIES.find((c) => c.value === cat)?.label ?? (cat || "Otros");

interface Props {
  node: WorkspaceNode;
}

/** Grid of one-click commands sent to a terminal of the workspace. */
export const MacroPadWidget: React.FC<Props> = ({ node }) => {
  const updateNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);
  const dispatchCommandToTerminal = useWorkspaceStore((s) => s.dispatchCommandToTerminal);
  const addNode = useWorkspaceStore((s) => s.addNode);
  const activeWs = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId) || s.workspaces[0]);

  const [macros, setMacros] = useState<MacroPadItem[]>(() =>
    Array.isArray(node.config.snippets) && node.config.snippets.length > 0 ? node.config.snippets : DEFAULT_MACROS
  );
  const [category, setCategory] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [view, setView] = useState<LayoutView>("grid");
  const [target, setTarget] = useState("active");
  const [firedId, setFiredId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // inline editor
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formTitle, setFormTitle] = useState("");
  const [formCommand, setFormCommand] = useState("");
  const [formCategory, setFormCategory] = useState("Custom");
  const [formNewTerm, setFormNewTerm] = useState(false);

  const terminals = useMemo(() => (activeWs?.nodes || []).filter((n) => n.type === "terminal"), [activeWs?.nodes]);

  const targetOptions = useMemo(
    () => [
      { value: "active", label: "Terminal activa" },
      { value: "new", label: "Terminal nueva" },
      ...terminals.map((t) => ({ value: t.id, label: t.title, group: "Abiertas" })),
    ],
    [terminals]
  );

  const save = (next: MacroPadItem[]) => {
    setMacros(next);
    updateNodeConfig(node.id, { snippets: next });
  };

  const run = (macro: MacroPadItem, forceNew = false) => {
    const cmd = macro.command.trim();
    if (!cmd) return;
    setFiredId(macro.id);
    window.setTimeout(() => setFiredId((cur) => (cur === macro.id ? null : cur)), 700);

    if (forceNew || macro.runInNewTerminal || target === "new") {
      addNode("terminal", {
        title: macro.title,
        config: { shell: "powershell", cwd: activeWs?.rootPath || "", initCommand: cmd },
      });
      return;
    }
    if (target !== "active" && terminals.some((t) => t.id === target)) dispatchCommandToTerminal(cmd, target);
    else dispatchCommandToTerminal(cmd);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setEditingId(null);
  };

  const openCreate = () => {
    setEditingId(null);
    setFormTitle("");
    setFormCommand("");
    setFormCategory(category === "all" ? "Custom" : category);
    setFormNewTerm(false);
    setEditorOpen(true);
  };

  const openEdit = (macro: MacroPadItem, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(macro.id);
    setFormTitle(macro.title);
    setFormCommand(macro.command);
    setFormCategory(macro.category || "Custom");
    setFormNewTerm(Boolean(macro.runInNewTerminal));
    setEditorOpen(true);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const title = formTitle.trim();
    const command = formCommand.trim();
    if (!title || !command) return;
    if (editingId) {
      save(macros.map((m) => (m.id === editingId ? { ...m, title, command, category: formCategory, runInNewTerminal: formNewTerm } : m)));
    } else {
      save([
        ...macros,
        {
          id: `macro-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title,
          command,
          category: formCategory,
          runInNewTerminal: formNewTerm,
        },
      ]);
    }
    closeEditor();
  };

  const remove = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    save(macros.filter((m) => m.id !== id));
    if (editingId === id) closeEditor();
  };

  const copy = (macro: MacroPadItem, e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(macro.command).catch(() => {});
    setCopiedId(macro.id);
    window.setTimeout(() => setCopiedId((cur) => (cur === macro.id ? null : cur)), 1200);
  };

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return macros.filter(
      (m) =>
        inCategory(m.category, category) &&
        (!q || m.title.toLowerCase().includes(q) || m.command.toLowerCase().includes(q))
    );
  }, [macros, category, query]);

  const rowActions = (macro: MacroPadItem) => (
    <>
      <ToolButton onClick={(e) => { e.stopPropagation(); run(macro, true); }} icon={<SquareTerminal className="w-3 h-3" />} title="Ejecutar en una terminal nueva" aria-label="Ejecutar en una terminal nueva" />
      <ToolButton
        onClick={(e) => copy(macro, e)}
        icon={copiedId === macro.id ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
        title="Copiar comando"
        aria-label="Copiar comando"
      />
      <ToolButton onClick={(e) => openEdit(macro, e)} icon={<Pencil className="w-3 h-3" />} title="Editar" aria-label="Editar" />
      <ToolButton onClick={(e) => remove(macro.id, e)} icon={<Trash2 className="w-3 h-3" />} title="Borrar" aria-label="Borrar" className="hover:!text-red-400" />
    </>
  );

  return (
    <div className="flex flex-col h-full w-full bg-black text-white text-xs select-none overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
      <Toolbar>
        <div className="flex items-center gap-1.5 min-w-0">
          <ToolButton active={editorOpen && !editingId} onClick={openCreate} icon={<Plus className="w-3.5 h-3.5" />} title="Nuevo macro">
            Nuevo
          </ToolButton>
          <Divider />
          <MiniSelect
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            options={targetOptions}
            title="Dónde se ejecutan los comandos"
            aria-label="Terminal de destino"
            className="min-w-[120px] max-w-[180px]"
          />
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div className="relative hidden md:flex items-center">
            <Search className="w-3 h-3 text-neutral-500 absolute left-2 pointer-events-none" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar"
              aria-label="Buscar macros"
              className="w-28 h-6 pl-6 pr-5 rounded bg-black border border-neutral-800 text-[11px] text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-600"
            />
            {query && (
              <button type="button" onClick={() => setQuery("")} aria-label="Limpiar búsqueda" className="absolute right-1.5 text-neutral-500 hover:text-white cursor-pointer">
                <X className="w-2.5 h-2.5" />
              </button>
            )}
          </div>
          <Segmented<LayoutView>
            value={view}
            onChange={setView}
            options={[
              { value: "grid", label: <LayoutGrid className="w-3 h-3" />, title: "Cuadrícula" },
              { value: "list", label: <List className="w-3 h-3" />, title: "Lista" },
            ]}
          />
        </div>
      </Toolbar>

      <div className="flex items-center gap-2 px-2 h-8 shrink-0 border-b border-neutral-900 overflow-x-auto no-scrollbar">
        <Segmented
          value={category}
          onChange={setCategory}
          options={[{ value: "all", label: "Todos" }, ...CATEGORIES]}
          className="shrink-0"
        />
        <span className="ml-auto text-[10px] font-mono text-neutral-500 shrink-0">{visible.length}</span>
      </div>

      {editorOpen && (
        <form onSubmit={submit} className="p-3 border-b border-neutral-800 bg-neutral-950 space-y-3 shrink-0">
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px] gap-2.5">
            <Field label="Nombre">
              <TextInput value={formTitle} onChange={(e) => setFormTitle(e.target.value)} placeholder="Desplegar staging" autoFocus />
            </Field>
            <Field label="Categoría">
              <Select
                value={formCategory}
                onChange={(e) => setFormCategory(e.target.value)}
                options={CATEGORIES}
                aria-label="Categoría"
                className="w-full h-8 rounded-md bg-neutral-950 border border-neutral-800 px-2.5 text-xs text-white hover:border-neutral-600"
              />
            </Field>
          </div>
          <Field label="Comando">
            <textarea
              value={formCommand}
              onChange={(e) => setFormCommand(e.target.value)}
              placeholder="pnpm build && pnpm preview"
              rows={2}
              spellCheck={false}
              className="w-full rounded-md bg-black border border-neutral-800 p-2 font-mono text-xs text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-500 resize-none select-text"
            />
          </Field>
          <div className="flex items-center gap-2">
            <button
              type="button"
              role="checkbox"
              aria-checked={formNewTerm}
              onClick={() => setFormNewTerm((v) => !v)}
              className="flex items-center gap-2 text-[11px] text-neutral-400 hover:text-white cursor-pointer"
            >
              <span
                className={`w-3.5 h-3.5 rounded-sm flex items-center justify-center border ${
                  formNewTerm ? "bg-white border-white text-black" : "border-neutral-700"
                }`}
              >
                {formNewTerm && <Check className="w-2.5 h-2.5" strokeWidth={3} />}
              </span>
              Siempre en una terminal nueva
            </button>
            <div className="flex items-center gap-1.5 ml-auto">
              <Button size="sm" variant="ghost" onClick={closeEditor}>
                Cancelar
              </Button>
              <ActionButton type="submit" disabled={!formTitle.trim() || !formCommand.trim()}>
                {editingId ? "Guardar" : "Crear"}
              </ActionButton>
            </div>
          </div>
        </form>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto p-2">
        {visible.length === 0 ? (
          <EmptyHint icon={<Zap className="w-5 h-5" strokeWidth={1.5} />} title={macros.length ? "Nada en esta vista" : "Sin macros"}>
            <span className="flex items-center justify-center gap-1.5 mt-1">
              <Button size="sm" onClick={openCreate}>
                <Plus className="w-3.5 h-3.5" />
                Nuevo macro
              </Button>
              {macros.length === 0 && (
                <Button size="sm" variant="ghost" onClick={() => save(DEFAULT_MACROS)}>
                  <RotateCcw className="w-3.5 h-3.5" />
                  Restaurar
                </Button>
              )}
            </span>
          </EmptyHint>
        ) : view === "grid" ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(132px,1fr))] gap-1.5">
            {visible.map((macro) => {
              const fired = firedId === macro.id;
              return (
                <div
                  key={macro.id}
                  role="button"
                  tabIndex={0}
                  title={macro.command}
                  onClick={() => run(macro)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      run(macro);
                    }
                  }}
                  className={`group relative flex flex-col justify-between gap-3 h-[72px] p-2.5 rounded-md border cursor-pointer outline-none transition-colors focus-visible:border-neutral-500 active:bg-neutral-900 ${
                    fired ? "border-neutral-500 bg-neutral-900" : "border-neutral-800 bg-neutral-950 hover:border-neutral-700"
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0 pr-1">
                    <span className="text-xs font-medium text-neutral-100 truncate">{macro.title}</span>
                    {macro.runInNewTerminal && (
                      <SquareTerminal className="w-3 h-3 text-neutral-500 shrink-0" aria-label="Abre una terminal nueva" />
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="font-mono text-[10px] text-neutral-500 truncate">{macro.command}</span>
                    {fired ? (
                      <Check className="w-3 h-3 text-neutral-300 shrink-0" />
                    ) : (
                      <span className="text-[10px] text-neutral-500 shrink-0">{categoryLabel(macro.category)}</span>
                    )}
                  </div>
                  <div className="absolute top-1 right-1 hidden group-hover:flex items-center rounded bg-neutral-950">
                    {rowActions(macro)}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="divide-y divide-neutral-900">
            {visible.map((macro) => {
              const fired = firedId === macro.id;
              return (
                <div
                  key={macro.id}
                  onClick={() => run(macro)}
                  className="group flex items-center gap-3 h-9 px-2 rounded-md cursor-pointer hover:bg-neutral-950"
                >
                  <span className="w-28 shrink-0 truncate text-xs text-neutral-100">{macro.title}</span>
                  <span className="flex-1 min-w-0 truncate font-mono text-[11px] text-neutral-500">{macro.command}</span>
                  <span className="hidden group-hover:flex items-center shrink-0">{rowActions(macro)}</span>
                  <span className="text-[10px] text-neutral-500 shrink-0 group-hover:hidden">{categoryLabel(macro.category)}</span>
                  <ToolButton
                    onClick={(e) => {
                      e.stopPropagation();
                      run(macro);
                    }}
                    icon={fired ? <Check className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                    title="Ejecutar"
                    aria-label="Ejecutar"
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
