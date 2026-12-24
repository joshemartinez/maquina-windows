import React, { useEffect, useMemo, useState } from "react";
import { GitFork, Loader2, Sparkles, Workflow } from "lucide-react";
import { Modal, Select } from "../ui/kit";
import { useUiStore } from "../../store/useUiStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { aiChatCompletion } from "../../lib/tauriBridge";
import { launchTerminals, typeTaskWhenReady } from "../../lib/launchAgents";
import { parsePlan, planPrompt, PLAN_SYSTEM_PROMPT } from "../../lib/directorPlan";
import { toast } from "../../lib/toast";
import { AGENTS, Logo, SHORT_LABEL } from "../layout/AgentLauncher";
import { KEY_PROVIDERS, providerIds, providerLabel, providerCredentials, type ProviderId } from "../../lib/aiProviders";
import { providerName } from "../ui/ProviderIcon";

const WORKERS = AGENTS.filter((a) => a.id !== "shell");

/**
 * The director: you state one big goal, a model splits it into independent tasks, and each task goes to its own agent
 * running in its own git worktree. Review and merge happen afterwards in Git → Ramas.
 */
export const DirectorPanel: React.FC = () => {
  const open = useUiStore((s) => s.directorOpen);
  const setPanel = useUiStore((s) => s.setPanel);
  const providers = useSettingsStore((s) => s.providers);
  const rootPath = useWorkspaceStore((s) => s.getActiveWorkspace().rootPath);

  const [goal, setGoal] = useState("");
  const [agentId, setAgentId] = useState("claude");
  const [count, setCount] = useState(3);
  const [isolate, setIsolate] = useState(true);
  const [tasks, setTasks] = useState<string[]>(["", "", ""]);
  const [provider, setProvider] = useState<ProviderId>(providers.defaultProvider);
  const [planning, setPlanning] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agent = WORKERS.find((a) => a.id === agentId) ?? WORKERS[0];

  // keep one task box per agent
  useEffect(() => {
    setTasks((prev) => Array.from({ length: count }, (_, i) => prev[i] ?? ""));
  }, [count]);

  const credentials = useMemo(() => providerCredentials(provider, providers), [provider, providers]);

  if (!open) return null;

  const needsKey = KEY_PROVIDERS.includes(provider);
  const canPlan = goal.trim().length > 5 && !planning && (!needsKey || !!credentials.apiKey);
  const filled = tasks.filter((t) => t.trim()).length;

  const plan = async () => {
    setPlanning(true);
    setError(null);
    try {
      const reply = await aiChatCompletion({
        provider,
        protocol: credentials.protocol,
        endpoint: credentials.endpoint,
        apiKey: credentials.apiKey,
        model: credentials.model,
        messages: [
          { role: "system", content: PLAN_SYSTEM_PROMPT },
          { role: "user", content: planPrompt(goal, count, rootPath) },
        ],
      });
      const parsed = parsePlan(reply, count);
      if (!parsed.length) throw new Error("El modelo no devolvió tareas que se puedan leer. Prueba de nuevo o escríbelas tú.");
      setTasks(Array.from({ length: count }, (_, i) => parsed[i] ?? ""));
    } catch (e) {
      setError(String(e).replace(/^Error:\s*/, ""));
    } finally {
      setPlanning(false);
    }
  };

  const launch = async () => {
    const todo = tasks.map((t) => t.trim()).filter(Boolean);
    if (!todo.length) return;
    setLaunching(true);
    setError(null);
    try {
      const { typeLater } = await launchTerminals({
        title: SHORT_LABEL[agent.id] ?? agent.label,
        slug: agent.id,
        command: agent.command,
        count: todo.length,
        isolate,
        tasks: todo,
        shell: "powershell",
        withTask: agent.withTask,
      });
      typeLater.forEach(({ id, task }) => typeTaskWhenReady(id, task));
      toast(
        `${todo.length} ${todo.length === 1 ? "agente trabajando" : "agentes trabajando"}${isolate ? ". Revisa y fusiona en Git → Ramas" : ""}`,
        "info",
        5000
      );
      setPanel("director", false);
    } catch (e) {
      setError(String(e).replace(/^Error:\s*/, ""));
    } finally {
      setLaunching(false);
    }
  };

  return (
    <Modal
      title={
        <>
          <Workflow className="h-3.5 w-3.5 text-neutral-400" /> Director
        </>
      }
      width="max-w-2xl"
      onClose={() => setPanel("director", false)}
      footer={
        <>
          <button type="button" onClick={() => setPanel("director", false)} className="h-8 rounded-md border border-neutral-800 px-3 text-xs text-neutral-300 hover:bg-neutral-900 cursor-pointer">
            Cancelar
          </button>
          <button
            type="button"
            disabled={!filled || launching}
            onClick={() => void launch()}
            className="flex h-8 items-center gap-2 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 disabled:opacity-50 cursor-pointer"
          >
            {launching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Logo agent={agent} className="h-3.5 w-3.5" />}
            {launching ? "Preparando…" : `Repartir entre ${filled || count} ${(filled || count) === 1 ? "agente" : "agentes"}`}
          </button>
        </>
      }
    >
      <div className="space-y-1.5">
        <p className="text-[11px] text-neutral-500">Objetivo</p>
        <textarea
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          rows={3}
          placeholder="Ej.: añadir autenticación con Google, con pruebas y documentación"
          className="w-full resize-none rounded-lg border border-neutral-800 bg-neutral-950 px-3 py-2 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
        />
      </div>

      <div className="grid grid-cols-3 gap-3">
        <div className="space-y-1.5">
          <p className="text-[11px] text-neutral-500">Agente que trabaja</p>
          <Select value={agentId} onChange={(e) => setAgentId(e.target.value)} aria-label="Agente">
            {WORKERS.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </Select>
        </div>
        <div className="space-y-1.5">
          <p className="text-[11px] text-neutral-500">Cuántos</p>
          <div className="inline-flex w-full rounded-lg border border-neutral-800 bg-neutral-950 p-0.5">
            {[1, 2, 3, 4].map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => setCount(n)}
                className={`h-7 flex-1 rounded-md text-xs cursor-pointer ${count === n ? "bg-neutral-700 text-white" : "text-neutral-500 hover:text-white"}`}
              >
                {n}
              </button>
            ))}
          </div>
        </div>
        <div className="space-y-1.5">
          <p className="text-[11px] text-neutral-500">Planificar con</p>
          <Select value={provider} onChange={(e) => setProvider(e.target.value as ProviderId)} aria-label="Proveedor de IA">
            {providerIds(providers).map((p) => (
              <option key={p} value={p}>
                {providerName(p, providerLabel(p, providers))}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-[11px] text-neutral-500">Tareas (una por agente; edítalas a tu gusto)</p>
          <button
            type="button"
            disabled={!canPlan}
            onClick={() => void plan()}
            title={needsKey && !credentials.apiKey ? "Falta la clave de este proveedor en Ajustes" : "Que la IA reparta el objetivo en tareas"}
            className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-200 hover:bg-neutral-900 disabled:opacity-40 cursor-pointer"
          >
            {planning ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
            {planning ? "Planificando…" : "Planificar con IA"}
          </button>
        </div>
        {tasks.map((t, i) => (
          <div key={i} className="flex items-start gap-2">
            <span className="mt-2 w-5 shrink-0 text-right font-mono text-[11px] text-neutral-600">{i + 1}</span>
            <textarea
              value={t}
              onChange={(e) => setTasks((prev) => prev.map((x, j) => (j === i ? e.target.value : x)))}
              rows={2}
              placeholder={`Tarea del agente ${i + 1}`}
              className="min-w-0 flex-1 resize-none rounded-lg border border-neutral-800 bg-neutral-950 px-3 py-2 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
            />
          </div>
        ))}
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={isolate}
        onClick={() => setIsolate((v) => !v)}
        className="flex w-full items-center gap-2.5 rounded-lg border border-neutral-800 px-3 py-2 text-left cursor-pointer hover:bg-neutral-900"
      >
        <GitFork className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
        <span className="flex-1">
          <span className="block text-xs text-neutral-200">Cada agente en su propio worktree</span>
          <span className="block text-[11px] text-neutral-500">{`Ramas agente/${agent.id}-N; luego las revisas y fusionas en Git → Ramas`}</span>
        </span>
<span aria-hidden data-on={isolate} className="ios-switch ios-switch--sm"><span className="ios-switch-knob" /></span>
      </button>

      {!agent.withTask && (
        <p className="text-[11px] leading-relaxed text-neutral-500">{`${agent.label} no acepta la tarea como argumento: Maquina la escribirá cuando el agente termine de arrancar. Si ves que no entra, pégala a mano.`}</p>
      )}
      {error && <p className="text-xs leading-relaxed text-red-400 break-words">{error}</p>}
    </Modal>
  );
};
