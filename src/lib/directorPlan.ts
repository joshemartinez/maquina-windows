/** Splits a model's answer into the tasks a director hands out. Models rarely obey "only JSON" to the letter. */

export const PLAN_SYSTEM_PROMPT =
  "Eres el director técnico de un equipo de agentes de código. Divides un objetivo de ingeniería de software en tareas " +
  "independientes que distintos agentes harán EN PARALELO, cada uno en su propia rama de git y sin editar los mismos " +
  "archivos. Cada tarea debe ser una instrucción completa y autosuficiente (el agente no ve las demás), concreta y " +
  "verificable, escrita en el idioma del objetivo. Responde ÚNICAMENTE con un array JSON de strings, sin texto alrededor.";

export function planPrompt(goal: string, count: number, project: string): string {
  return `Proyecto: ${project}\nObjetivo: ${goal.trim()}\nNúmero de tareas: ${count}`;
}

export function parsePlan(reply: string, count: number): string[] {
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  let tasks: string[] = [];

  // 1. a JSON array anywhere in the reply (possibly inside a ``` fence)
  const open = reply.indexOf("[");
  const close = reply.lastIndexOf("]");
  if (open >= 0 && close > open) {
    try {
      const parsed: unknown = JSON.parse(reply.slice(open, close + 1));
      if (Array.isArray(parsed)) {
        tasks = parsed
          .map((t) => (typeof t === "string" ? t : t && typeof t === "object" ? String((t as Record<string, unknown>).task ?? (t as Record<string, unknown>).tarea ?? "") : ""))
          .map(clean)
          .filter(Boolean);
      }
    } catch {
      // fall through to the list formats
    }
  }

  // 2. a numbered or bulleted list
  if (!tasks.length) {
    tasks = reply
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^(\d+[.)]|[-*•])\s+/.test(l))
      .map((l) => clean(l.replace(/^(\d+[.)]|[-*•])\s+/, "")))
      .filter(Boolean);
  }
  return tasks.slice(0, count);
}
