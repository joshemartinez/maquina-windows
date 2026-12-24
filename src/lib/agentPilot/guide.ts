/**
 * «¿Qué puedo hacer aquí?»: the terminal's tools that make sense right now, depending on what the focused pane is
 * doing (a shell at its prompt, an agent working, an agent waiting for you…). Pure, tested in Node.
 */

import type { ShortcutId } from "../shortcuts";

export type GuideContext = "shell" | "agent-working" | "agent-blocked" | "agent-idle";

export interface GuideItem {
  /** What the UI runs when the item is chosen */
  action: string;
  title: string;
  detail: string;
  shortcut?: ShortcutId;
  /** Typed at the prompt instead of a shortcut ("# …") */
  hint?: string;
  contexts: GuideContext[] | "all";
}

const AGENT: GuideContext[] = ["agent-working", "agent-blocked", "agent-idle"];

export const GUIDE_ITEMS: GuideItem[] = [
  { action: "approve", title: "Aprobar lo que pide", detail: "Responde «sí» a la pregunta que el agente tiene en pantalla.", contexts: ["agent-blocked"] },
  { action: "next-attention", title: "Ir al siguiente agente que te necesita", detail: "Salta entre los agentes que esperan una respuesta.", shortcut: "terminalNextAttention", contexts: "all" },
  { action: "pilot", title: "Comprobar y revisar al terminar cada turno", detail: "Ejecuta los tests del proyecto, le devuelve los fallos y pide a otro agente que revise el cambio.", contexts: AGENT },
  { action: "handoff", title: "Pasar la tarea a otro agente", detail: "Si se quedó sin cuota o atascado, otro agente sigue con todo el contexto.", contexts: AGENT },
  { action: "queue", title: "Dejarle tareas en cola", detail: "Se las envía una a una cuando termina lo que está haciendo.", contexts: AGENT },
  { action: "changes", title: "Ver y deshacer lo que cambió", detail: "Cada turno guarda una copia: puedes rechazar un trozo o el turno entero.", contexts: AGENT },
  { action: "agent-center", title: "Centro de agentes", detail: "Todos los agentes, su consumo, carreras entre agentes y presupuesto diario.", shortcut: "terminalAgentCenter", contexts: "all" },
  { action: "history", title: "Buscar en todo lo que has ejecutado", detail: "Cualquier comando de cualquier terminal, con su carpeta y si falló.", shortcut: "terminalHistorySearch", contexts: ["shell"] },
  { action: "complete", title: "Sugerencias para lo que escribes", detail: "Ramas, scripts, carpetas y opciones según el comando.", shortcut: "terminalComplete", contexts: ["shell"] },
  { action: "sentence", title: "Escribir un comando con palabras", detail: "Empieza la línea con # y describe lo que quieres hacer.", hint: "# …", contexts: ["shell"] },
  { action: "prev-command", title: "Saltar entre comandos y su salida", detail: "Cada comando es un bloque: cópialo, vuelve a lanzarlo o pide que te expliquen un fallo.", shortcut: "terminalPrevCommand", contexts: ["shell"] },
  { action: "project-tools", title: "Tareas y recetas del proyecto", detail: "Los scripts del proyecto, comandos guardados con huecos y diseños de paneles.", shortcut: "terminalProjectTools", contexts: "all" },
  { action: "env", title: "Variables de entorno del espacio", detail: "Claves y ajustes que reciben todas las terminales nuevas; los secretos quedan en Windows.", contexts: "all" },
  { action: "ports", title: "Servidores de esta terminal", detail: "Los puertos que abrió lo que ejecutaste aquí: ábrelos o ciérralos desde la cabecera del panel.", contexts: ["shell", "agent-idle", "agent-working"] },
  { action: "search", title: "Buscar en la salida", detail: "Busca texto en todo lo que imprimió este panel.", shortcut: "terminalSearch", contexts: "all" },
  { action: "split", title: "Dividir el panel", detail: "Otra terminal, un navegador o notas al lado.", shortcut: "terminalSplitRight", contexts: "all" },
];

export function guideFor(context: GuideContext): GuideItem[] {
  const fits = GUIDE_ITEMS.filter((item) => item.contexts === "all" || item.contexts.includes(context));
  // what only applies here first, then the general ones
  return [...fits.filter((i) => i.contexts !== "all"), ...fits.filter((i) => i.contexts === "all")];
}

export function guideContext(agentStatus: string | undefined): GuideContext {
  if (agentStatus === "blocked") return "agent-blocked";
  if (agentStatus === "working") return "agent-working";
  if (agentStatus) return "agent-idle";
  return "shell";
}
