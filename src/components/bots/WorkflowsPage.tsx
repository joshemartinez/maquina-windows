import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ArrowRight, Check, GitBranch, History, Loader2, Plus, Save, Trash2, X } from "lucide-react";
import { DockPopupMenu } from "../dock/Dock";
import { Field, Select, TextInput } from "../ui/kit";
import { CopyButton } from "../ui/CopyButton";
import { AttachmentList } from "./Attachments";
import { useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";
import { workflows, type Workflow, type WorkflowNode, type WorkflowEdge, type WorkflowRun } from "../../lib/workflows";
import type { RoutineSchedule } from "../../lib/team";
import { currentLocale, t } from "../../lib/i18n";

const inputCls = "h-8 w-full rounded-md border border-neutral-800 bg-neutral-950 px-2 text-xs text-white focus:border-neutral-500 focus:outline-none";
const areaCls = "min-h-20 w-full resize-y rounded-md border border-neutral-800 bg-neutral-950 px-2 py-2 text-xs text-white focus:border-neutral-500 focus:outline-none";
const buttonCls = "flex h-8 items-center justify-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-xs text-neutral-300 hover:bg-neutral-800 disabled:opacity-40 cursor-pointer disabled:cursor-default";
const KIND: Record<WorkflowNode["kind"], string> = { bot: "Paso de bot", model: "Paso de modelo", condition: "Condición", approval: "Aprobación", output: "Salida" };
const STATE: Record<string, string> = { pending: "Pendiente", running: "En marcha", waiting: "Te espera", succeeded: "Completada", skipped: "Saltada", failed: "Falló", cancelled: "Cancelada", timed_out: "Tiempo agotado", interrupted: "Interrumpida" };
const BRANCH = { always: "Siempre", true: "Verdadero", false: "Falso" };
const errorText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const active = (run: WorkflowRun) => run.status === "running" || run.status === "waiting";
const newNode = (kind: WorkflowNode["kind"], n: number, agentId: string): WorkflowNode => ({ id: `paso_${crypto.randomUUID().slice(0, 8)}`, label: KIND[kind], kind, agentId, text: "{{entrada}}", model: "", provider: "", condition: { op: "contains", value: "", path: "" }, x: 40 + (n % 4) * 235, y: 40 + Math.floor(n / 4) * 130 });
const newWorkflow = (agentId: string): Workflow => {
  const first = { ...newNode("bot", 0, agentId), id: "bot" };
  const end = { ...newNode("output", 1, agentId), id: "resultado", text: "{{bot.salida}}" };
  return { id: "", name: "Nuevo workflow", draft: { nodes: [first, end], edges: [{ from: first.id, to: end.id, branch: "always" }], maxSeconds: 1800 }, published: null, revision: 0, schedule: { kind: "manual" }, paused: true, webhook: null, nextRun: null };
};

const ScheduleFields: React.FC<{ value: RoutineSchedule; onChange: (s: RoutineSchedule) => void }> = ({ value, onChange }) => (
  <div className="space-y-2">
    <Select className={inputCls} aria-label="Horario" value={value.kind} onChange={(e) => {
      const k = e.target.value;
      onChange(k === "interval" ? { kind: k, minutes: 60 } : k === "daily" ? { kind: k, time: "09:00", days: [] } : k === "cron" ? { kind: k, expr: "0 9 * * 1-5" } : k === "once" ? { kind: k, at: Date.now() + 3600000 } : { kind: "manual" });
    }}>
      <option value="manual">Manual</option><option value="interval">Cada…</option><option value="daily">Diario</option><option value="cron">Cron</option><option value="once">Una vez</option>
    </Select>
    {value.kind === "interval" && <Field label="Intervalo en minutos"><input className={inputCls} type="number" min={5} max={525600} value={value.minutes} onChange={(e) => onChange({ ...value, minutes: Number(e.target.value) })} /></Field>}
    {value.kind === "daily" && <Field label="Hora local"><input className={inputCls} type="time" value={value.time} onChange={(e) => onChange({ ...value, time: e.target.value })} /></Field>}
    {value.kind === "cron" && <Field label="Expresión cron"><input className={inputCls} value={value.expr} onChange={(e) => onChange({ ...value, expr: e.target.value })} /></Field>}
    {value.kind === "once" && <Field label="Fecha y hora"><input className={inputCls} type="datetime-local" value={new Date(value.at - new Date(value.at).getTimezoneOffset() * 60000).toISOString().slice(0, 16)} onChange={(e) => { const at = new Date(e.target.value).getTime(); if (Number.isFinite(at)) onChange({ ...value, at }); }} /></Field>}
  </div>
);

/** Graph authoring, publication and execution history. Backend owns execution and validation. */
export const WorkflowsPage: React.FC = () => {
  const agents = useTeamStore((s) => s.agents);
  const openThread = useTeamStore((s) => s.openThread);
  const [items, setItems] = useState<Workflow[]>([]);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [form, setForm] = useState<Workflow | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [view, setView] = useState<"editor" | "history">("editor");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [input, setInput] = useState("");
  const [edge, setEdge] = useState<WorkflowEdge>({ from: "", to: "", branch: "always" });
  const [menu, setMenu] = useState<{ id: string; anchor: DOMRect } | null>(null);
  const [versionsAt, setVersionsAt] = useState<DOMRect | null>(null);
  const [askDelete, setAskDelete] = useState(false);
  const alive = useRef(true);
  const refreshSequence = useRef(0);
  const drag = useRef<{ id: string; x: number; y: number; clientX: number; clientY: number } | null>(null);
  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    try {
      const [list, history] = await Promise.all([workflows.list(), workflows.runs()]);
      if (alive.current && sequence === refreshSequence.current) { setItems(list); setRuns(history); setError(null); }
    } catch (e) { if (alive.current && sequence === refreshSequence.current) setError(errorText(e)); }
    finally { if (alive.current && sequence === refreshSequence.current) setLoading(false); }
  }, []);
  useEffect(() => {
    alive.current = true;
    void refresh();
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen("team-workflows-changed", () => void refresh()).then((off) => { if (disposed) off(); else { unlisten = off; void refresh(); } }).catch((e) => { if (!disposed) setError(errorText(e)); });
    return () => { disposed = true; alive.current = false; unlisten?.(); };
  }, [refresh]);

  const update = (patch: Partial<Workflow>) => { setForm((f) => f && ({ ...f, ...patch })); setDirty(true); };
  const changeNode = (id: string, patch: Partial<WorkflowNode>) => {
    setForm((f) => f && ({ ...f, draft: { ...f.draft, nodes: f.draft.nodes.map((n) => n.id === id ? { ...n, ...patch } : n) } }));
    setDirty(true);
  };
  const removeNode = (id: string) => {
    setForm((f) => f && ({ ...f, draft: { ...f.draft, nodes: f.draft.nodes.filter((n) => n.id !== id), edges: f.draft.edges.filter((e) => e.from !== id && e.to !== id) } }));
    setSelected(null); setDirty(true);
  };
  const choose = (w: Workflow) => { setForm(structuredClone(w)); setSelected(w.draft.nodes[0]?.id ?? null); setRunId(null); setDirty(false); setAskDelete(false); };
  const action = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await fn(); await refresh(); }
    catch (e) { setError(errorText(e)); toast(errorText(e), "error"); }
    finally { setBusy(false); }
  };
  const save = (publish: boolean) => void action(async () => {
    if (!form) return;
    let saved = await workflows.save(form);
    setForm(saved); setDirty(false);
    // A rejected publication still saved this draft: retain its ID so retrying cannot create duplicates.
    if (publish) { saved = await workflows.publish(saved.id); setForm(saved); }
    toast(publish ? "Workflow publicado" : "Borrador guardado");
  });
  const node = form?.draft.nodes.find((n) => n.id === selected);
  const readOnly = !!form?.id && !loading && !items.some((w) => w.id === form.id);
  const history = useMemo(() => runs.filter((r) => r.workflowId === form?.id).sort((a, b) => b.startedAt - a.startedAt), [runs, form?.id]);
  const run = history.find((r) => r.id === runId) ?? history[0];
  const canvasWidth = Math.max(1000, ...(form?.draft.nodes.map((n) => n.x + 240) ?? []));
  const canvasHeight = Math.max(440, ...(form?.draft.nodes.map((n) => n.y + 130) ?? []));

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-neutral-800 px-4">
        <GitBranch className="h-4 w-4 text-neutral-400" /><h1 className="flex-1 text-[13px] font-medium">Workflows</h1>
        <button type="button" disabled={busy} className={buttonCls} onClick={() => { if (dirty) { setError("Guarda el borrador antes de cambiar de workflow."); return; } const w = newWorkflow(agents[0]?.id ?? "director"); choose(w); setDirty(true); setView("editor"); }}><Plus className="h-3.5 w-3.5" />Nuevo workflow</button>
      </header>
      {error && <div role="alert" className="flex items-center gap-3 border-b border-red-900/40 bg-red-950/20 px-4 py-2 text-xs text-red-300"><span className="flex-1">{error}</span><button type="button" className={buttonCls} onClick={() => void refresh()}>Reintentar</button></div>}
      <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
        <aside className="flex max-h-36 shrink-0 gap-1 overflow-auto border-b border-neutral-800 p-2 xl:max-h-none xl:w-44 xl:flex-col xl:border-r xl:border-b-0">
          {loading && <span className="flex items-center gap-2 p-2 text-xs text-neutral-500"><Loader2 className="h-3 w-3 animate-spin" />Cargando…</span>}
          {!loading && !items.length && <p className="p-2 text-xs leading-relaxed text-neutral-500">Crea tu primer workflow para conectar pasos.</p>}
          {items.map((w) => <button key={w.id} type="button" disabled={busy} onClick={() => { if (dirty) { setError("Guarda el borrador antes de cambiar de workflow."); return; } choose(w); }} className={`min-w-36 rounded-lg px-2.5 py-2 text-left hover:bg-neutral-900 ${form?.id === w.id ? "bg-neutral-900" : ""}`}><span className="block truncate text-xs text-neutral-200">{w.name}</span><span className="text-[10px] text-neutral-500">{w.published ? `Publicación ${w.revision}` : "Sin publicar"}</span></button>)}
        </aside>
        {!form ? <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-sm text-neutral-500"><GitBranch className="mb-2 h-8 w-8 opacity-40" /><p>Diseña pasos, publica y revisa cada ejecución.</p><p className="max-w-sm text-xs">Los bots trabajan en sus propios hilos. Las aprobaciones te esperan aquí.</p></div> : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-neutral-800 px-3 py-2">
              <TextInput aria-label="Nombre del workflow" disabled={busy || readOnly} className="h-8 min-w-36 flex-1" value={form.name} onChange={(e) => update({ name: e.target.value })} />
              <span className="text-[10px] text-neutral-500">{dirty ? "Cambios sin guardar" : form.published ? `Publicación ${form.revision}` : "Sin publicar"}</span>
              {dirty && <button type="button" disabled={busy} className={buttonCls} onClick={() => { const saved = items.find((w) => w.id === form.id); if (saved) choose(saved); else { setForm(null); setDirty(false); } }}>Descartar cambios</button>}
              <button type="button" disabled={busy || readOnly} className={buttonCls} onClick={() => save(false)}><Save className="h-3 w-3" />Guardar borrador</button>
              <button type="button" disabled={busy || readOnly} className={`${buttonCls} border-[var(--tint)]/40 text-[var(--tint)]`} onClick={() => save(true)}><Check className="h-3 w-3" />Publicar</button>
              <button type="button" disabled={busy || readOnly || !form.versions?.length} className={buttonCls} aria-label="Versiones publicadas" title="Versiones publicadas" onClick={(e) => setVersionsAt(e.currentTarget.getBoundingClientRect())}><History className="h-3 w-3" /></button>
              <button type="button" disabled={busy || readOnly || !form.id} className={buttonCls} aria-label="Borrar workflow" onClick={() => setAskDelete(!askDelete)}><Trash2 className="h-3 w-3" /></button>
            </div>
            {askDelete && <div className="flex flex-wrap items-center gap-2 border-b border-red-900/40 px-3 py-2 text-xs text-red-300"><span className="flex-1">¿Borrar este workflow? El historial se conserva.</span><button type="button" disabled={busy} className={buttonCls} onClick={() => void action(async () => { await workflows.remove(form.id); setForm(null); setAskDelete(false); })}>Borrar workflow</button><button type="button" className={buttonCls} onClick={() => setAskDelete(false)}>Cancelar</button></div>}
            <div className="flex shrink-0 items-center gap-4 border-b border-neutral-800 px-4 py-2 text-xs"><button type="button" className={view === "editor" ? "text-white" : "text-neutral-500"} disabled={readOnly} onClick={() => setView("editor")}>Editor</button><button type="button" className={view === "history" ? "text-white" : "text-neutral-500"} onClick={() => setView("history")}>Ejecuciones</button><span className="ml-auto text-[10px] text-neutral-500">{`${form.draft.nodes.length}/64 pasos`}</span></div>
            {view === "editor" && !readOnly ? <div className="flex min-h-0 flex-1 flex-col 2xl:flex-row">
              <div className="flex min-h-64 min-w-0 flex-1 flex-col">
                <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-neutral-800 p-2">{(Object.keys(KIND) as WorkflowNode["kind"][]).map((kind) => <button key={kind} type="button" disabled={busy || form.draft.nodes.length >= 64} className={buttonCls} onClick={() => { const n = newNode(kind, form.draft.nodes.length, agents[0]?.id ?? "director"); update({ draft: { ...form.draft, nodes: [...form.draft.nodes, n] } }); setSelected(n.id); }}><Plus className="h-3 w-3" />{KIND[kind]}</button>)}</div>
                <div className="min-h-64 flex-1 overflow-auto bg-neutral-950/50">
                  <div className="relative" style={{ width: canvasWidth, height: canvasHeight, backgroundImage: "radial-gradient(#333 1px, transparent 1px)", backgroundSize: "20px 20px" }}>
                    <svg width={canvasWidth} height={canvasHeight} className="pointer-events-none absolute inset-0" aria-hidden="true">
                      <defs><marker id="workflow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#737373" /></marker></defs>
                      {form.draft.edges.map((e, i) => { const a = form.draft.nodes.find((n) => n.id === e.from); const b = form.draft.nodes.find((n) => n.id === e.to); if (!a || !b) return null; return <g key={i}><path d={`M ${a.x + 180} ${a.y + 36} C ${a.x + 220} ${a.y + 36}, ${b.x - 40} ${b.y + 36}, ${b.x} ${b.y + 36}`} fill="none" stroke={e.branch === "true" ? "#34d399" : e.branch === "false" ? "#f59e0b" : "#737373"} strokeWidth="1.5" markerEnd="url(#workflow-arrow)" /><text x={(a.x + 180 + b.x) / 2} y={(a.y + b.y) / 2 + 27} fill="#a3a3a3" fontSize="10">{e.branch !== "always" ? BRANCH[e.branch] : ""}</text></g>; })}
                    </svg>
                    {form.draft.nodes.map((n) => <button key={n.id} type="button" disabled={busy} aria-pressed={selected === n.id} onClick={() => setSelected(n.id)} onContextMenu={(e) => { e.preventDefault(); setMenu({ id: n.id, anchor: e.currentTarget.getBoundingClientRect() }); }} onPointerDown={(e) => { if (e.button !== 0 || busy) return; setSelected(n.id); drag.current = { id: n.id, x: n.x, y: n.y, clientX: e.clientX, clientY: e.clientY }; e.currentTarget.setPointerCapture(e.pointerId); }} onPointerMove={(e) => { const d = drag.current; if (d?.id === n.id) changeNode(n.id, { x: Math.min(5000, Math.max(0, d.x + e.clientX - d.clientX)), y: Math.min(5000, Math.max(0, d.y + e.clientY - d.clientY)) }); }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onKeyDown={(e) => { const delta: Record<string, [number, number]> = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] }; const v = delta[e.key]; if (v) { e.preventDefault(); changeNode(n.id, { x: Math.min(5000, Math.max(0, n.x + v[0])), y: Math.min(5000, Math.max(0, n.y + v[1])) }); } }} className={`absolute flex h-[72px] w-[180px] touch-none flex-col justify-center rounded-lg border bg-neutral-900 px-3 text-left shadow-md focus:outline-none focus:ring-1 focus:ring-[var(--tint)] ${selected === n.id ? "border-[var(--tint)]" : "border-neutral-700"}`} style={{ left: n.x, top: n.y }}><span className="mb-1 text-[10px] text-neutral-500">{KIND[n.kind]}</span><span className="w-full truncate text-xs text-neutral-100">{n.label}</span></button>)}
                  </div>
                </div>
                <p className="shrink-0 border-t border-neutral-800 px-3 py-2 text-[10px] text-neutral-500">Arrastra los pasos o usa las flechas del teclado. Las conexiones se editan en el panel.</p>
              </div>
              <fieldset disabled={busy || readOnly} className="max-h-[55vh] w-full shrink-0 space-y-4 overflow-y-auto border-t border-neutral-800 p-3 2xl:max-h-none 2xl:w-72 2xl:border-t-0 2xl:border-l">
                {node && <div className="space-y-3"><div className="flex items-center justify-between"><h2 className="text-xs font-medium">Configurar paso</h2><button type="button" className={buttonCls} aria-label="Borrar paso" onClick={() => removeNode(node.id)}><Trash2 className="h-3 w-3" /></button></div>
                  <Field label="Nombre del paso"><TextInput className={inputCls} value={node.label} onChange={(e) => changeNode(node.id, { label: e.target.value })} /></Field>
                  <Field label="Referencia del paso"><code className="block overflow-x-auto rounded bg-neutral-950 p-2 text-[10px] text-neutral-400">{`{{${node.id}.salida}}`}</code></Field>
                  {(node.kind === "bot" || node.kind === "model") && <Field label="Bot"><Select className={inputCls} value={node.agentId} onChange={(e) => changeNode(node.id, { agentId: e.target.value })}>{!agents.some((a) => a.id === node.agentId) && <option value={node.agentId}>{node.agentId}</option>}{agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>}
                  {node.kind === "model" && <><Field label="Proveedor del modelo"><Select className={inputCls} value={node.provider} onChange={(e) => changeNode(node.id, { provider: e.target.value })}><option value="">Usar el motor del bot</option>{["anthropic", "openai", "gemini", "opencode", "deepseek"].map((p) => <option key={p} value={p}>{p}</option>)}</Select></Field><Field label="Modelo"><TextInput className={inputCls} value={node.model} onChange={(e) => changeNode(node.id, { model: e.target.value })} /></Field></>}
                  <Field label={node.kind === "approval" ? "Pregunta de aprobación" : "Texto o plantilla"}><textarea className={areaCls} value={node.text} maxLength={60000} onChange={(e) => changeNode(node.id, { text: e.target.value })} /></Field>
                  <p className="text-[10px] leading-relaxed text-neutral-500">{"Usa {{entrada}} o {{paso.salida}} para insertar datos de pasos anteriores."}</p>
                  {node.kind === "condition" && <><Field label="Operador"><Select className={inputCls} value={node.condition.op} onChange={(e) => changeNode(node.id, { condition: { ...node.condition, op: e.target.value as WorkflowNode["condition"]["op"] } })}><option value="contains">Contiene</option><option value="regex">Regex</option><option value="json_eq">Campo JSON igual a</option></Select></Field>{node.condition.op === "json_eq" && <Field label="Ruta del campo JSON"><TextInput className={inputCls} value={node.condition.path} placeholder="/estado" onChange={(e) => changeNode(node.id, { condition: { ...node.condition, path: e.target.value } })} /></Field>}<Field label="Valor de comparación"><TextInput className={inputCls} value={node.condition.value} onChange={(e) => changeNode(node.id, { condition: { ...node.condition, value: e.target.value } })} /></Field><p className="text-[10px] text-neutral-500">Las condiciones comparan datos; nunca ejecutan código.</p></>}
                </div>}
                <div className="space-y-2 border-t border-neutral-800 pt-3"><h2 className="text-xs font-medium">Conexiones</h2>
                  {form.draft.edges.map((e, i) => <div className="flex items-center gap-1 text-[10px] text-neutral-400" key={`${e.from}-${e.to}-${i}`}><span className="min-w-0 flex-1 truncate">{form.draft.nodes.find((n) => n.id === e.from)?.label} → {form.draft.nodes.find((n) => n.id === e.to)?.label}</span><span>{BRANCH[e.branch]}</span><button type="button" aria-label="Borrar conexión" onClick={() => update({ draft: { ...form.draft, edges: form.draft.edges.filter((_, j) => j !== i) } })}><X className="h-3 w-3" /></button></div>)}
                  <Select className={inputCls} aria-label="Paso de origen" value={edge.from} onChange={(e) => setEdge({ ...edge, from: e.target.value, branch: "always" })}><option value="">Paso de origen</option>{form.draft.nodes.map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</Select>
                  <Select className={inputCls} aria-label="Paso de destino" value={edge.to} onChange={(e) => setEdge({ ...edge, to: e.target.value })}><option value="">Paso de destino</option>{form.draft.nodes.filter((n) => n.id !== edge.from).map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</Select>
                  <Select className={inputCls} aria-label="Rama de la conexión" value={edge.branch} onChange={(e) => setEdge({ ...edge, branch: e.target.value as WorkflowEdge["branch"] })}><option value="always">Siempre</option>{form.draft.nodes.find((n) => n.id === edge.from)?.kind === "condition" && <><option value="true">Verdadero</option><option value="false">Falso</option></>}</Select>
                  <button type="button" disabled={!edge.from || !edge.to || edge.from === edge.to || form.draft.edges.some((e) => e.from === edge.from && e.to === edge.to && e.branch === edge.branch)} className={`${buttonCls} w-full`} onClick={() => { update({ draft: { ...form.draft, edges: [...form.draft.edges, { ...edge }] } }); setEdge({ from: "", to: "", branch: "always" }); }}><ArrowRight className="h-3 w-3" />Conectar pasos</button>
                </div>
                <div className="space-y-3 border-t border-neutral-800 pt-3"><h2 className="text-xs font-medium">Disparadores y límites</h2><Field label="Tiempo máximo en segundos"><input className={inputCls} type="number" min={1} max={86400} value={form.draft.maxSeconds} onChange={(e) => update({ draft: { ...form.draft, maxSeconds: Number(e.target.value) } })} /></Field><Field label="Horario"><ScheduleFields value={form.schedule} onChange={(schedule) => update({ schedule })} /></Field><label className="flex items-center gap-2 text-xs text-neutral-400"><input type="checkbox" checked={form.paused} onChange={(e) => update({ paused: e.target.checked })} />Disparadores en pausa</label><label className="flex items-center gap-2 text-xs text-neutral-400"><input type="checkbox" checked={!!form.webhook} onChange={(e) => update({ webhook: e.target.checked ? "new" : null })} />Activar webhook</label>{form.webhookUrl && <div className="flex items-center gap-1"><code className="min-w-0 flex-1 overflow-x-auto text-[10px] text-neutral-500">{form.webhookUrl}</code><CopyButton text={form.webhookUrl} /></div>}{form.nextRun && <p className="text-[10px] text-neutral-500">{`Próxima ejecución: ${new Date(form.nextRun).toLocaleString()}`}</p>}</div>
              </fieldset>
            </div> : <div className="flex min-h-0 flex-1 flex-col overflow-auto">
              <div className="space-y-2 border-b border-neutral-800 p-3"><Field label="Entrada de la ejecución"><textarea className={areaCls} value={input} maxLength={60000} onChange={(e) => setInput(e.target.value)} /></Field><div className="flex items-center gap-3"><button type="button" disabled={busy || readOnly || !form.published || dirty} className={buttonCls} onClick={() => void action(async () => { const r = await workflows.run(form.id, input); setRunId(r.id); })}><ArrowRight className="h-3 w-3" />Ejecutar publicación</button><span className="text-[10px] text-neutral-500">Publica los cambios antes de ejecutarlos.</span></div></div>
              {!history.length && <p className="p-5 text-center text-xs text-neutral-500">Todavía no hay ejecuciones.</p>}
              <div className="flex flex-col gap-3 p-3 lg:flex-row"><div className="space-y-1 lg:w-48 lg:shrink-0">{history.map((r) => <button key={r.id} type="button" onClick={() => setRunId(r.id)} className={`block w-full rounded-lg border p-2 text-left ${run?.id === r.id ? "border-neutral-600 bg-neutral-900" : "border-transparent hover:bg-neutral-900"}`}><span className="block text-xs text-neutral-200">{STATE[r.status]}</span><span className="text-[10px] text-neutral-500">{new Date(r.startedAt).toLocaleString()} · {`Publicación ${r.revision}`}</span></button>)}</div>
                {run && <div className="min-w-0 flex-1 space-y-3"><div className="flex items-center justify-between"><span className="text-xs text-neutral-400">{STATE[run.status]}</span>{active(run) && <button type="button" disabled={busy} className={buttonCls} onClick={() => void action(() => workflows.cancel(run.id))}>Detener ejecución</button>}</div>{run.error && <p role="alert" className="text-xs text-red-300">{run.error}</p>}<details className="text-xs text-neutral-500"><summary className="cursor-pointer">Entrada</summary><pre className="mt-2 whitespace-pre-wrap break-words">{run.input}</pre></details>
                  {run.graph.nodes.map((n) => { const s = run.steps[n.id]; if (!s) return null; return <section key={n.id} className={`space-y-2 rounded-lg border p-3 ${s.status === "waiting" ? "border-amber-700 bg-amber-950/10" : "border-neutral-800"}`}><div className="flex items-center justify-between gap-2"><h3 className="text-xs font-medium">{n.label}</h3><span className="text-[10px] text-neutral-500">{STATE[s.status]}</span></div>{s.status === "waiting" && n.kind === "approval" && <><p className="whitespace-pre-wrap break-words text-xs text-amber-200">{s.output || n.text}</p><div className="flex gap-2"><button type="button" disabled={busy || !active(run)} className={`${buttonCls} border-emerald-800 text-emerald-300`} onClick={() => void action(() => workflows.approve(run.id, n.id, true))}>Aprobar</button><button type="button" disabled={busy || !active(run)} className={buttonCls} onClick={() => void action(() => workflows.approve(run.id, n.id, false))}>Rechazar</button></div></>}{s.error && <p className="text-xs text-red-300">{s.error}</p>}{s.output && s.status !== "waiting" && <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-neutral-300">{s.output}</pre>}<AttachmentList items={s.attachments} />{s.thread && s.agentId && <button type="button" className="text-[11px] text-[var(--tint)] hover:brightness-110" onClick={() => openThread(s.agentId, s.thread)}>Abrir hilo del bot</button>}</section>; })}
                </div>}
              </div>
            </div>}
          </div>
        )}
      </div>
      {versionsAt && form && <DockPopupMenu anchor={versionsAt} onClose={() => setVersionsAt(null)} label="Versiones publicadas" rows={[...(form.versions ?? [])].reverse().map((v) => ({
        label: `${t("Publicación {n}", { n: v.revision })}${v.revision === form.revision ? ` · ${t("actual")}` : ""}${v.publishedAt ? ` · ${new Date(v.publishedAt).toLocaleString(currentLocale(), { dateStyle: "short", timeStyle: "short" })}` : ""}`,
        disabled: busy,
        onClick: () => {
          // restoring replaces the draft: unsaved edits would be lost without a word
          if (dirty) { setError("Guarda o descarta los cambios antes de restaurar una versión."); return; }
          void action(async () => { const w = await workflows.restore(form.id, v.revision); setForm(structuredClone(w)); setSelected(w.draft.nodes[0]?.id ?? null); toast(t("Publicación {n} restaurada como borrador. Publícala para usarla.", { n: v.revision })); });
        },
      }))} />}
      {menu && <DockPopupMenu anchor={menu.anchor} onClose={() => setMenu(null)} label="Paso del workflow" rows={[{ label: "Configurar paso", onClick: () => setSelected(menu.id) }, { label: "Borrar paso", icon: <Trash2 className="h-3 w-3" />, disabled: busy, onClick: () => removeNode(menu.id) }]} />}
    </div>
  );
};
