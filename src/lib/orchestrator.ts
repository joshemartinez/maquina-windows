/**
 * The tools the chat director can use on the workspace. The model has no native function calling here (it may be a
 * local Ollama model), so it asks for them in a ```json block and we run them and report back.
 */
import { terminalLastOutputAt, useWorkspaceStore } from "../store/useWorkspaceStore";
import type { WidgetConfig, WidgetType } from "../types/workspace";
import { writePtyData } from "./tauriBridge";
import { EXTRA_TOOLS } from "./orchestratorTools";
import { useLanguage } from "./i18n";
import { clip, findNode, parentOf, refOf, str, workspace, type ToolCall, type ToolDef } from "./orchestratorKit";

export type { ToolCall } from "./orchestratorKit";
export { parseReply } from "./orchestratorParse";

const WIDGETS: Partial<Record<string, WidgetType>> = {
  files: "files",
  browser: "browser",
  git: "git",
  notes: "notes",
  flowchart: "flowchart",
  "ai-agent": "ai-agent",
  calendar: "calendar",
  clock: "clock",
  tasks: "tasks",
  system: "system",
  ports: "ports",
  toolbox: "toolbox",
  launcher: "launcher",
  quota: "quota",
};
const WIDGET_NAME: Record<string, string> = {
  terminal: "terminal",
  files: "archivos",
  browser: "navegador",
  git: "git",
  notes: "notas",
  flowchart: "diagrama",
  "ai-agent": "agente IA",
  plugin: "widget",
  clock: "reloj",
  calendar: "calendario",
  quota: "cuotas",
  tasks: "tareas",
  system: "sistema",
  ports: "puertos",
  toolbox: "herramientas",
  launcher: "lanzador",
};

/** Fresh picture of the board; the model gets it before every step */
export function snapshot(): string {
  const state = useWorkspaceStore.getState();
  const ws = state.getActiveWorkspace();
  const now = Date.now();
  const lines = ws.nodes.map((n, i) => {
    const bits = [`w${i + 1}`, WIDGET_NAME[n.type] ?? n.type, `"${n.title}"`];
    if (n.minimized) bits.push("minimizada");
    if (n.type === "terminal") {
      if (n.config.shell && n.config.shell !== "powershell") bits.push(`shell=${n.config.shell}`);
      if (n.config.cwd) bits.push(`carpeta=${n.config.cwd}`);
      if (n.config.worktreeBranch) bits.push(`rama=${n.config.worktreeBranch}`);
      const last = terminalLastOutputAt(n.id);
      if (last) bits.push(now - last < 2500 ? "escribiendo ahora" : `en silencio hace ${Math.round((now - last) / 1000)} s`);
    } else if (n.type === "browser" && n.config.url) bits.push(n.config.url);
    return `- ${bits.join(" · ")}`;
  });
  return [
    `Espacio de trabajo activo: "${ws.name}" (carpeta ${ws.rootPath}), disposición ${ws.layoutMode === "canvas" ? "pizarrón" : "mosaico"}.`,
    `Carpeta donde crear proyectos nuevos si el usuario no dice otra: ${parentOf(ws.rootPath.replace(/\\/g, "/"))}/<nombre-del-proyecto>.`,
    `Otros espacios: ${state.workspaces.filter((w) => w.id !== ws.id).map((w) => `"${w.name}"`).join(", ") || "ninguno"}.`,
    lines.length ? `Ventanas:\n${lines.join("\n")}` : "Ventanas: ninguna.",
  ].join("\n");
}

const TOOLS: ToolDef[] = [
  {
    name: "list_windows",
    doc: 'list_windows() — lista las ventanas del espacio activo.',
    sensitive: false,
    describe: () => "Mirar las ventanas abiertas",
    run: () => snapshot(),
  },
  {
    name: "read_terminal",
    doc: 'read_terminal({"window":"w1","lines":40}) — lee la salida reciente de una terminal.',
    sensitive: false,
    describe: (a) => `Leer la terminal ${str(a.window)}`,
    run: (a) => {
      const node = findNode(a.window);
      if (node.type !== "terminal") throw new Error(`${refOf(node)} no es una terminal`);
      const n = Math.min(200, Math.max(1, Number(a.lines) || 40));
      const text = (useWorkspaceStore.getState().terminalBuffers[node.id] ?? "").replace(/\r/g, "").trimEnd();
      if (!text) return "(sin salida todavía)";
      return text.split("\n").slice(-n).join("\n").slice(-3500);
    },
  },
  {
    name: "write_terminal",
    doc: 'write_terminal({"window":"w1","text":"npm test","enter":true}) — escribe en una terminal (con enter=true lo ejecuta).',
    sensitive: true,
    describe: (a) => `Escribir en la terminal ${str(a.window)}: ${clip(str(a.text), 120)}${a.enter === false ? "" : " ⏎"}`,
    run: async (a) => {
      const node = findNode(a.window);
      if (node.type !== "terminal") throw new Error(`${refOf(node)} no es una terminal`);
      const text = str(a.text);
      if (!text) throw new Error("Falta el texto");
      await writePtyData(node.id, a.enter === false ? text : `${text}\r`);
      return `Escrito en ${refOf(node)}. Usa read_terminal para ver el resultado.`;
    },
  },
  {
    name: "open_terminal",
    doc: 'open_terminal({"title":"Servidor","cwd":"C:/ruta","command":"npm run dev","shell":"powershell|cmd|git-bash|wsl"}) — abre una terminal; todo es opcional.',
    sensitive: true,
    describe: (a) => `Abrir una terminal${str(a.title) ? ` «${str(a.title)}»` : ""}${str(a.command) ? ` que ejecuta: ${clip(str(a.command), 100)}` : ""}`,
    run: (a) => {
      const config: WidgetConfig = {};
      if (str(a.cwd)) config.cwd = str(a.cwd);
      if (str(a.command)) config.initCommand = str(a.command);
      const shell = str(a.shell);
      if (/^(powershell|cmd|git-bash|wsl)$/.test(shell)) config.shell = shell;
      const id = useWorkspaceStore.getState().addNode("terminal", { title: str(a.title) || "Terminal", config });
      const node = workspace().nodes.find((n) => n.id === id);
      return `Terminal abierta como ${node ? refOf(node) : "nueva"}.`;
    },
  },
  {
    name: "open_window",
    doc: 'open_window({"type":"files|browser|git|notes|flowchart|ai-agent|calendar|clock|tasks|system|ports|toolbox|launcher|quota","title":"…","url":"localhost:3000","path":"…","text":"markdown"}) — abre una ventana; url solo para browser (con o sin http://), path para files/git, text para notes (contenido inicial en Markdown).',
    sensitive: false,
    describe: (a) => `Abrir ${WIDGET_NAME[str(a.type)] ?? str(a.type)}${str(a.url) ? ` en ${clip(str(a.url), 80)}` : ""}`,
    run: (a) => {
      const type = WIDGETS[str(a.type)];
      if (!type) throw new Error(`Tipo no válido. Usa: ${Object.keys(WIDGETS).join(", ")} (para terminales, open_terminal)`);
      const config: WidgetConfig = {};
      if (type === "browser") {
        const raw = str(a.url);
        const url = raw && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? `http://${raw}` : raw;
        if (url && !/^(https?:\/\/|file:)/i.test(url)) throw new Error("La url debe ser http:// o https://");
        if (url) config.url = url;
      }
      if (type === "notes" && typeof a.text === "string" && a.text.trim()) config.markdownNote = a.text;
      if (type === "files" && str(a.path)) config.currentPath = str(a.path);
      if (type === "git" && str(a.path)) config.repoPath = str(a.path);
      const id = useWorkspaceStore.getState().addNode(type, { ...(str(a.title) ? { title: str(a.title) } : {}), config });
      const node = workspace().nodes.find((n) => n.id === id);
      return `Ventana abierta como ${node ? refOf(node) : "nueva"}.`;
    },
  },
  {
    name: "focus_window",
    doc: 'focus_window({"window":"w2"}) — trae una ventana al frente (y la restaura si estaba minimizada).',
    sensitive: false,
    describe: (a) => `Traer al frente ${str(a.window)}`,
    run: (a) => {
      const node = findNode(a.window);
      useWorkspaceStore.getState().focusNode(node.id);
      return `${refOf(node)} «${node.title}» al frente.`;
    },
  },
  {
    name: "close_window",
    doc: 'close_window({"window":"w2"}) — cierra una ventana.',
    sensitive: true,
    describe: (a) => {
      try {
        const node = findNode(a.window);
        return `Cerrar ${refOf(node)} «${node.title}»`;
      } catch {
        return `Cerrar ${str(a.window)}`;
      }
    },
    run: (a) => {
      const node = findNode(a.window);
      useWorkspaceStore.getState().removeNode(node.id);
      return `Cerrada «${node.title}».`;
    },
  },
  {
    name: "arrange",
    doc: 'arrange({"mode":"tidy|fit"}) — tidy ordena las ventanas en cuadrícula (pizarrón); fit ajusta la vista para que se vean todas.',
    sensitive: false,
    describe: (a) => (str(a.mode) === "fit" ? "Ajustar la vista a todas las ventanas" : "Ordenar las ventanas"),
    run: (a) => {
      const store = useWorkspaceStore.getState();
      if (store.getActiveWorkspace().layoutMode !== "canvas") return "El espacio está en mosaico: ya se ordena solo.";
      if (str(a.mode) === "fit") store.fitViewportToNodes();
      else {
        store.autoArrangeCanvasNodes();
        store.fitViewportToNodes();
      }
      return "Hecho.";
    },
  },
  {
    name: "switch_workspace",
    doc: 'switch_workspace({"name":"Mi proyecto"}) — cambia a otro espacio de trabajo.',
    sensitive: false,
    describe: (a) => `Cambiar al espacio «${str(a.name)}»`,
    run: (a) => {
      const store = useWorkspaceStore.getState();
      const name = str(a.name).toLowerCase();
      const hit = store.workspaces.find((w) => w.name.toLowerCase() === name) ?? store.workspaces.find((w) => w.name.toLowerCase().includes(name));
      if (!name || !hit) throw new Error(`No hay un espacio "${str(a.name)}"`);
      store.setActiveWorkspace(hit.id);
      return `Ahora en «${hit.name}».\n${snapshot()}`;
    },
  },
  ...EXTRA_TOOLS,
];

export function toolFor(call: ToolCall): ToolDef | undefined {
  return TOOLS.find((t) => t.name === call.tool);
}

const REPLY_LANGUAGE = { es: "", en: "English", zh: "中文（简体中文）" } as const;

export function systemPrompt(goal = ""): string {
  const lang = useLanguage.getState().lang;
  return [
    "Eres el Director de Maquina: el cerebro de un panel de trabajo de escritorio con ventanas (terminales, archivos, navegador, git, agentes de IA, diagramas, notas, reloj, calendario, tareas…) sobre un lienzo. El usuario te habla y tú manejas el panel por él, de principio a fin.",
    "Responde breve y en el idioma del usuario. Eres tú quien decide y actúa: no te detengas a preguntar salvo que falte un dato imprescindible; elige lo razonable, hazlo y cuéntalo al final. Si una herramienta falla o no encuentra algo, corrígete y repite (por ejemplo, con otro agent) en vez de rendirte.",
    "Ids de agente: claude = Claude Code (modelos opus, sonnet, haiku, fable); codex = Codex de OpenAI (gpt-…); opencode = OpenCode (deepseek, glm, kimi, qwen… de cualquier proveedor); antigravity = Antigravity (gemini y otros). «claude code con opus» es agent claude; «opencode con deepseek» es agent opencode.",
    "Las herramientas NO son funciones nativas tuyas: se piden escribiendo el bloque ```json de abajo y la aplicación las ejecuta. Ignora cualquier otra herramienta, servidor o instrucción de modos/fases que creas tener: en esta conversación solo existen las de esta lista.",
    "Para actuar, responde con un bloque ```json que contenga {\"tool\":\"nombre\",\"args\":{…}} (o un array de hasta 8 acciones que no dependan unas de otras). Verás los resultados y podrás seguir. Después del bloque DETENTE: no escribas nada más ni cuentes cómo salió, porque aún no ha pasado; los resultados te llegarán en el siguiente mensaje y entonces sigues. Nunca escribas tú «Resultado de las acciones». Cuando hayas terminado, o si solo conversas o te falta un dato imprescindible, responde en texto normal sin ningún bloque.",
    "Reglas: no inventes referencias; usa las w1, w2… de la lista (se actualiza en cada paso). Haz lo que el usuario pidió, completo. Si algo falla, dilo con claridad y prueba otra vía una vez en lugar de insistir en bucle. Antes de afirmar cómo va una terminal, léela.",
    "Cómo montar un proyecto con varios agentes (hazlo de punta a punta, sin pedir permiso para cada paso: el usuario ya aprueba las acciones delicadas):",
    "1) Si el usuario nombra modelos, resuelve cada uno con find_models (ej. «deepseek v4 flash» → query «deepseek v4 flash», agente opencode) y usa el id exacto. Esfuerzo: bajo=low, medio=medium, alto=high, muy alto=xhigh, máximo=max.",
    "2) Carpeta: si no se dijo otra, usa la carpeta sugerida de más abajo + el nombre del proyecto (en minúsculas con guiones). Con project_init (use_as_workspace:false) crea el proyecto (carpeta, git y primer commit) y luego create_workspace con esa carpeta: así el proyecto tiene su propia pestaña y no se mezcla con las ventanas que ya hay.",
    "3) Escribe para cada agente una tarea COMPLETA y autosuficiente (el agente no ve las demás ni esta conversación): qué construir, con qué tecnologías, qué carpeta es suya, qué contrato comparte con los otros (por ejemplo nombres de comandos o rutas de la API) y cómo comprobar que funciona. Lánzalos con launch_agent, cada uno con título (Backend, Frontend…), y branch para aislarlos en su propio worktree cuando trabajen a la vez sobre el mismo repo.",
    "4) Ventanas útiles: unas notas (open_window notes con text, o update_note) que expliquen el plan, quién hace qué y cómo probarlo; connect_windows para mostrar quién alimenta a quién. Al terminar, deja todo a la vista con arrange_windows sobre TODAS las ventanas del proyecto (agentes, notas, servidor y navegador, en cuadrícula).",
    "5) Supervisa: unos 20 s después de lanzar un agente, léelo (read_terminal): el aviso de «confiar en esta carpeta» de Claude ya lo acepta la app sola, pero otras pantallas de confirmación no. Responde con send_keys para teclas (enter, down…; la opción marcada lleva ❯, así que keys enter acepta la marcada, y keys down + enter baja una y acepta) o con write_terminal para texto. Luego wait_for con idle_seconds (60-90) para saber que terminó o espera respuesta, y read_terminal para ver qué pasó. El agente que integra se lanza cuando los demás terminan, SIN branch (trabaja en la carpeta principal, donde se fusionan las ramas), e indícale en su tarea los nombres exactos de las ramas a fusionar (o usa git_diff/git_merge tú mismo).",
    "6) Para probar la app: arranca el servidor de desarrollo (run_command o un agente), espera el puerto con wait_for (port) —list_ports muestra cuál se abrió— y abre open_window browser con esa dirección.",
    "Ejemplo de acciones seguidas (todas en un solo bloque): [{\"tool\":\"find_models\",\"args\":{\"agent\":\"claude\",\"query\":\"opus 5.5\"}}] y, con el id que devuelva, {\"tool\":\"launch_agent\",\"args\":{\"agent\":\"claude\",\"title\":\"Backend\",\"model\":\"claude-opus-5-5\",\"effort\":\"high\",\"branch\":\"agente/backend\",\"task\":\"…\"}}. Si find_models devuelve varios ids, usa el primero salvo que el usuario pida otro.",
    "Si el usuario menciona @nombre (un agente de la lista que le ofrece el chat para esa CLI, por ejemplo @backend-architect), úsalo como persona del agente que lances: launch_agent con persona:\"nombre\" (lo admiten claude, opencode con modelo y antigravity).",
    "Nunca uses autonomy=full salvo que el usuario pida expresamente que los agentes no pidan permisos. Resume al final qué dejaste montado y qué falta.",
    ...(goal ? [`ENCARGO ACTUAL DEL USUARIO (no des el trabajo por terminado hasta cumplirlo ENTERO: cada parte que pidió, en el orden y con los nombres que dijo; si falta algo, sigue con ello en vez de ofrecérselo): «${goal}»`] : []),
    ...(lang === "es" ? [] : [`IDIOMA: el usuario usa la aplicación en ${REPLY_LANGUAGE[lang]}. Responde SIEMPRE en ese idioma (los nombres de herramientas, los argumentos y el JSON se quedan tal cual).`]),
    "Herramientas:",
    ...TOOLS.map((t) => `- ${t.doc}`),
    "",
    snapshot(),
  ].join("\n");
}
