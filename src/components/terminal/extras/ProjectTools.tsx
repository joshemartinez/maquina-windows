import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { BookMarked, LayoutGrid, ListChecks, Play, Plus, SquareArrowOutUpRight, Trash2, X, Save } from "lucide-react";
import { t } from "../../../lib/i18n";
import { listDirectory, readTextFile } from "../../../lib/tauriBridge";
import { TASK_FILES, fillRecipe, recipeFields, type ProjectTask, type Recipe } from "../../../lib/terminalExtras/project";
import { extrasFor } from "../../../lib/terminalExtras/controller";
import { layoutBounds } from "../../../lib/terminalLayout";
import { useSettingsStore } from "../../../store/useSettingsStore";
import { useTerminalViewStore } from "../../../store/useTerminalViewStore";
import { useTerminalPrefsStore, type SavedLayout } from "../../../store/useTerminalExtrasStore";
import type { Workstation } from "../../../lib/terminalWorkspaces";
import "./projectTools.css";

type Tab = "tasks" | "recipes" | "layouts";

/** What this project knows how to run, saved commands with blanks, and saved arrangements of terminals. */
export function ProjectTools({ workspaceId, station, cwd, onClose, initialTab = "tasks" }: { workspaceId: string; station: Workstation | undefined; cwd: string; onClose: () => void; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  const activePane = station?.activePaneId;
  const runHere = (command: string) => { const extras = activePane ? extrasFor(activePane) : undefined; if (extras) { extras.run(command); onClose(); } };
  const runInTab = (command: string, name: string) => {
    useTerminalViewStore.getState().add(workspaceId, { cwd, shell: useSettingsStore.getState().terminalDefaultShell, initCommand: command }, { name });
    onClose();
  };
  return createPortal(<div className="pt-scrim" onMouseDown={onClose}>
    <div className="pt" role="dialog" aria-label={t("Proyecto")} onMouseDown={(e) => e.stopPropagation()}>
      <header className="pt-head">
        <div className="pt-seg" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "tasks"} onClick={() => setTab("tasks")}><ListChecks size={14} />{t("Tareas")}</button>
          <button type="button" role="tab" aria-selected={tab === "recipes"} onClick={() => setTab("recipes")}><BookMarked size={14} />{t("Recetas")}</button>
          <button type="button" role="tab" aria-selected={tab === "layouts"} onClick={() => setTab("layouts")}><LayoutGrid size={14} />{t("Diseños")}</button>
        </div>
        <span className="pt-path" title={cwd}>{cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd}</span>
        <button type="button" className="pt-icon" aria-label={t("Cerrar")} onClick={onClose}><X size={15} /></button>
      </header>
      <div className="pt-body">
        {tab === "tasks" && <Tasks cwd={cwd} canRunHere={!!activePane && !!extrasFor(activePane)} onHere={runHere} onTab={runInTab} />}
        {tab === "recipes" && <Recipes cwd={cwd} canRunHere={!!activePane && !!extrasFor(activePane)} onHere={runHere} onTab={runInTab} />}
        {tab === "layouts" && <Layouts workspaceId={workspaceId} station={station} onDone={onClose} />}
      </div>
    </div>
  </div>, document.body);
}

function Tasks({ cwd, canRunHere, onHere, onTab }: { cwd: string; canRunHere: boolean; onHere: (c: string) => void; onTab: (c: string, name: string) => void }) {
  const [tasks, setTasks] = useState<ProjectTask[] | null>(null);
  const [filter, setFilter] = useState("");
  useEffect(() => {
    let alive = true;
    (async () => {
      const sep = cwd.includes("\\") ? "\\" : "/";
      const files = (await listDirectory(cwd).catch(() => [])).map((e) => e.name);
      const found: ProjectTask[] = [];
      for (const source of TASK_FILES) {
        const first = source.file.split("/")[0];
        if (!files.includes(first)) continue;
        const text = await readTextFile(`${cwd.replace(/[\\/]+$/, "")}${sep}${source.file.split("/").join(sep)}`).catch(() => "");
        if (text) found.push(...source.parse(text, files));
      }
      if (alive) setTasks(found);
    })();
    return () => { alive = false; };
  }, [cwd]);
  const shown = useMemo(() => (tasks ?? []).filter((task) => !filter || `${task.label} ${task.command}`.toLowerCase().includes(filter.toLowerCase())), [tasks, filter]);
  const groups = useMemo(() => {
    const map = new Map<string, ProjectTask[]>();
    for (const task of shown) map.set(task.source, [...(map.get(task.source) ?? []), task]);
    return [...map];
  }, [shown]);
  if (tasks === null) return <p className="pt-muted">{t("Buscando tareas del proyecto…")}</p>;
  if (!tasks.length) return <p className="pt-muted">{t("No se encontraron package.json, Cargo.toml, Makefile, justfile, pyproject.toml, composer.json ni deno.json en esta carpeta.")}</p>;
  return <>
    <input className="pt-filter" autoFocus value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("Filtrar tareas")} />
    {groups.map(([source, list]) => <section key={source} className="pt-group">
      <h4>{source}</h4>
      {list.map((task) => <div key={task.id} className="pt-row">
        <span className="pt-row-main"><b>{task.label}</b><code>{task.detail ?? task.command}</code></span>
        <button type="button" disabled={!canRunHere} onClick={() => onHere(task.command)} title={t("Ejecutar en la terminal activa")}><Play size={13} />{t("Aquí")}</button>
        <button type="button" onClick={() => onTab(task.command, task.label)} title={t("Ejecutar en una pestaña nueva")}><SquareArrowOutUpRight size={13} />{t("Pestaña")}</button>
      </div>)}
    </section>)}
  </>;
}

function Recipes({ cwd, canRunHere, onHere, onTab }: { cwd: string; canRunHere: boolean; onHere: (c: string) => void; onTab: (c: string, name: string) => void }) {
  const recipes = useTerminalPrefsStore((s) => s.recipes);
  const [editing, setEditing] = useState<Recipe | null>(null);
  const [filling, setFilling] = useState<{ recipe: Recipe; values: Record<string, string>; target: "here" | "tab" } | null>(null);
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const list = recipes.filter((r) => !r.folder || norm(r.folder) === norm(cwd)).sort((a, b) => a.name.localeCompare(b.name));
  const start = (recipe: Recipe, target: "here" | "tab") => {
    const fields = recipeFields(recipe.command);
    if (!fields.length) { target === "here" ? onHere(recipe.command) : onTab(recipe.command, recipe.name); return; }
    setFilling({ recipe, target, values: Object.fromEntries(fields.map((f) => [f.name, f.fallback])) });
  };
  if (editing) return <RecipeForm recipe={editing} cwd={cwd} onDone={() => setEditing(null)} />;
  if (filling) {
    const fields = recipeFields(filling.recipe.command);
    const preview = fillRecipe(filling.recipe.command, filling.values);
    return <form className="pt-form" onSubmit={(e) => { e.preventDefault(); filling.target === "here" ? onHere(preview) : onTab(preview, filling.recipe.name); }}>
      <h4>{filling.recipe.name}</h4>
      {fields.map((field, i) => <label key={field.name}>{field.name}
        <input autoFocus={i === 0} value={filling.values[field.name] ?? ""} onChange={(e) => setFilling({ ...filling, values: { ...filling.values, [field.name]: e.target.value } })} />
      </label>)}
      <code className="pt-preview">{preview}</code>
      <div className="pt-actions"><button type="button" onClick={() => setFilling(null)}>{t("Volver")}</button><button type="submit" className="is-primary"><Play size={13} />{t("Ejecutar")}</button></div>
    </form>;
  }
  return <>
    <button type="button" className="pt-new" onClick={() => setEditing({ id: `r-${Date.now()}`, name: "", command: "", createdAt: Date.now() })}><Plus size={14} />{t("Nueva receta")}</button>
    {!list.length && <p className="pt-muted">{t("Guarda aquí los comandos que repites. Usa {campo} o {campo:valor} para los huecos que rellenarás al usarla.")}</p>}
    {list.map((recipe) => <div key={recipe.id} className="pt-row">
      <span className="pt-row-main" onDoubleClick={() => setEditing(recipe)}><b>{recipe.name}</b><code>{recipe.command}</code></span>
      <button type="button" disabled={!canRunHere} onClick={() => start(recipe, "here")}><Play size={13} />{t("Aquí")}</button>
      <button type="button" onClick={() => start(recipe, "tab")}><SquareArrowOutUpRight size={13} />{t("Pestaña")}</button>
      <button type="button" aria-label={t("Eliminar")} onClick={() => useTerminalPrefsStore.getState().removeRecipe(recipe.id)}><Trash2 size={13} /></button>
    </div>)}
  </>;
}

function RecipeForm({ recipe, cwd, onDone }: { recipe: Recipe; cwd: string; onDone: () => void }) {
  const [name, setName] = useState(recipe.name);
  const [command, setCommand] = useState(recipe.command);
  const [here, setHere] = useState(!!recipe.folder);
  const fields = recipeFields(command);
  return <form className="pt-form" onSubmit={(e) => {
    e.preventDefault();
    if (!name.trim() || !command.trim()) return;
    useTerminalPrefsStore.getState().saveRecipe({ ...recipe, name: name.trim(), command: command.trim(), folder: here ? cwd : undefined });
    onDone();
  }}>
    <label>{t("Nombre")}<input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Desplegar a staging")} /></label>
    <label>{t("Comando")}<textarea rows={3} value={command} onChange={(e) => setCommand(e.target.value)} placeholder="kubectl -n {entorno:staging} rollout restart deploy/{servicio}" spellCheck={false} /></label>
    {fields.length > 0 && <p className="pt-muted">{t("Huecos: {list}", { list: fields.map((f) => f.fallback ? `${f.name} (${f.fallback})` : f.name).join(", ") })}</p>}
    <label className="pt-check"><input type="checkbox" checked={here} onChange={(e) => setHere(e.target.checked)} />{t("Solo para esta carpeta")}</label>
    <div className="pt-actions"><button type="button" onClick={onDone}>{t("Cancelar")}</button><button type="submit" className="is-primary"><Save size={13} />{t("Guardar")}</button></div>
  </form>;
}

function Layouts({ workspaceId, station, onDone }: { workspaceId: string; station: Workstation | undefined; onDone: () => void }) {
  const allLayouts = useTerminalPrefsStore((s) => s.layouts);
  const layouts = allLayouts.filter((l) => l.workspaceId === workspaceId);
  const panes = station ? layoutBounds(station.layout).panes.filter(({ pane }) => pane.node.type === "terminal") : [];
  const guess: SavedLayout["arrangement"] = panes.length > 3 ? "grid" : station?.layout.kind === "split" && station.layout.direction === "vertical" ? "column" : "row";
  const [name, setName] = useState(station?.name ?? "");
  const [arrangement, setArrangement] = useState<SavedLayout["arrangement"]>(guess);
  const save = () => {
    if (!station || !panes.length || !name.trim()) return;
    useTerminalPrefsStore.getState().saveLayout({
      id: `l-${Date.now()}`, name: name.trim(), workspaceId, arrangement, createdAt: Date.now(),
      panes: panes.map(({ pane }) => ({ cwd: pane.node.config.cwd, shell: pane.node.config.shell, initCommand: pane.node.config.initCommand, name: pane.node.config.terminalCustomTitle ? pane.node.title : undefined })),
    });
  };
  return <>
    {station && panes.length > 0 && <form className="pt-form is-inline" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Nombre del diseño")} />
      <select value={arrangement} onChange={(e) => setArrangement(e.target.value as SavedLayout["arrangement"])}>
        <option value="row">{t("Lado a lado")}</option>
        <option value="column">{t("Uno encima de otro")}</option>
        <option value="grid">{t("Cuadrícula")}</option>
      </select>
      <button type="submit" className="is-primary" disabled={!name.trim()}><Save size={13} />{t("Guardar esta pestaña ({n} paneles)", { n: panes.length })}</button>
    </form>}
    {!layouts.length && <p className="pt-muted">{t("Guarda una pestaña con sus paneles, carpetas y comandos de inicio (servidor + agente + logs) y ábrela con un clic.")}</p>}
    {layouts.map((layout) => <div key={layout.id} className="pt-row">
      <span className="pt-row-main"><b>{layout.name}</b><code>{layout.panes.map((p) => p.initCommand || p.cwd?.split(/[\\/]/).pop() || "shell").join("  |  ")}</code></span>
      <button type="button" onClick={() => { useTerminalViewStore.getState().addPreset(workspaceId, layout.name, layout.panes.map((p) => ({ config: { cwd: p.cwd, shell: p.shell, initCommand: p.initCommand }, title: p.name })), layout.arrangement); onDone(); }}><Play size={13} />{t("Abrir")}</button>
      <button type="button" aria-label={t("Eliminar")} onClick={() => useTerminalPrefsStore.getState().removeLayout(layout.id)}><Trash2 size={13} /></button>
    </div>)}
  </>;
}
