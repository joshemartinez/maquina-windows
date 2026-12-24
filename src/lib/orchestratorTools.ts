/**
 * The director's heavy tools: starting agent CLIs with a model, effort and task, preparing projects, notes, files, git,
 * waiting for things to happen and laying windows out. They are what lets one request build a whole working board.
 */
import { terminalLastOutputAt, useWorkspaceStore } from "../store/useWorkspaceStore";
import type { WorkspaceNode } from "../types/workspace";
import {
  aiCliAgents,
  aiCliModels,
  createFsItem,
  getGitRepoOverview,
  writePtyData,
  gitBranchDiff,
  gitCommitChanges,
  gitInitRepo,
  gitMergeBranch,
  gitStageAll,
  gitWorktreeAdd,
  listDirectory,
  portsList,
  readTextFile,
  writeTextFile,
} from "./tauriBridge";
import { typeTaskWhenReady } from "./launchAgents";
import { AUTONOMY_LABEL, LAUNCHABLE, buildAgentCommand, keySequence, layoutBoxes, matchModels, normalizeAutonomy, normalizeEffort, slugify, trustAnswer } from "./agentLaunch";
import { clip, findNode, joinPath, refOf, resolvePath, sleep, str, workspace, type ToolCtx, type ToolDef } from "./orchestratorKit";

const store = () => useWorkspaceStore.getState();

/** Creates a folder (and its parents); an existing one is fine */
async function ensureDir(path: string): Promise<void> {
  try {
    await createFsItem(path, true);
  } catch (e) {
    if (!/ya existe|already exists/i.test(String(e))) throw e;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await readTextFile(path);
    return true;
  } catch {
    return false;
  }
}

function tailOf(node: WorkspaceNode, lines = 25): string {
  const text = (store().terminalBuffers[node.id] ?? "").replace(/\r/g, "").trimEnd();
  return text ? text.split("\n").slice(-lines).join("\n").slice(-2500) : "(sin salida)";
}

interface WaitOptions {
  node?: WorkspaceNode;
  text?: string;
  idleSeconds?: number;
  port?: number;
  timeoutSeconds: number;
}

/** Polls until the terminal prints a text, goes quiet, or a port starts listening (any of them), or time runs out. */
async function waitUntil(o: WaitOptions, ctx: ToolCtx): Promise<{ met: boolean; why: string }> {
  const started = Date.now();
  const text = o.text?.toLowerCase();
  while (Date.now() - started < o.timeoutSeconds * 1000) {
    if (!ctx.alive()) return { met: false, why: "Cancelado por el usuario" };
    if (o.port) {
      const hit = (await portsList().catch(() => [])).find((p) => p.port === o.port);
      if (hit) return { met: true, why: `El puerto ${o.port} ya escucha (${hit.name || `pid ${hit.pid}`})` };
    }
    if (o.node) {
      const buffer = store().terminalBuffers[o.node.id] ?? "";
      if (text && buffer.toLowerCase().includes(text)) return { met: true, why: `Apareció «${o.text}» en ${refOf(o.node)}` };
      if (o.idleSeconds) {
        const last = terminalLastOutputAt(o.node.id);
        const quiet = last ? (Date.now() - last) / 1000 : 0;
        if (last && quiet >= o.idleSeconds && Date.now() - started >= o.idleSeconds * 1000) {
          return { met: true, why: `${refOf(o.node)} lleva ${Math.round(quiet)} s sin escribir nada (terminó o espera una respuesta)` };
        }
      }
    }
    await sleep(1000);
  }
  return { met: false, why: `Pasaron ${o.timeoutSeconds} s sin que ocurriera` };
}

const autonomyOf = (a: Record<string, unknown>) => normalizeAutonomy(str(a.autonomy));

/**
 * A new agent in a new folder starts by asking whether to trust it, with "No" highlighted. The user already approved
 * launching it there, so this watches the terminal for a while and answers that one question (and nothing else).
 */
function answerTrustPrompt(id: string): void {
  const started = Date.now();
  const timer = setInterval(() => {
    const screen = store().terminalBuffers[id] ?? "";
    const keys = Date.now() - started > 45_000 ? null : trustAnswer(screen);
    if (Date.now() - started > 45_000 || !workspace().nodes.some((n) => n.id === id)) {
      clearInterval(timer);
      return;
    }
    if (!keys) return;
    clearInterval(timer);
    // one key at a time: the agent redraws between them
    keys.forEach((k, i) => setTimeout(() => void writePtyData(id, keySequence([k])).catch(() => {}), i * 400));
  }, 700);
}

export const EXTRA_TOOLS: ToolDef[] = [
  {
    name: "find_models",
    doc: 'find_models({"agent":"claude|codex|opencode|antigravity","query":"deepseek v4 flash"}) — busca el id exacto de un modelo de esa CLI. Úsala SIEMPRE antes de lanzar un agente con modelo.',
    sensitive: false,
    describe: (a) => `Buscar el modelo «${str(a.query)}» de ${str(a.agent)}`,
    run: async (a) => {
      const agent = str(a.agent);
      if (!LAUNCHABLE[agent] || !["claude", "codex", "opencode", "antigravity"].includes(agent)) throw new Error("agent debe ser claude, codex, opencode o antigravity");
      const installed = (await aiCliAgents()).find((x) => x.id === agent);
      if (installed && !installed.installed) throw new Error(`${LAUNCHABLE[agent].label} no está instalado`);
      const models = (await aiCliModels(agent)).filter((m) => m.id !== "default");
      const found = matchModels(models, str(a.query), 12);
      if (!found.length) {
        // a model asked of the wrong agent ("opus" under codex) is the most common slip: look in the others before giving up
        const elsewhere: string[] = [];
        for (const other of ["claude", "codex", "opencode", "antigravity"].filter((x) => x !== agent)) {
          const there = await aiCliModels(other).catch(() => []);
          const hits = matchModels(there.filter((m) => m.id !== "default"), str(a.query), 5);
          if (hits.length) elsewhere.push(`- con agent «${other}»: ${hits.map((m) => m.id).join(", ")}`);
        }
        return elsewhere.length
          ? `Ningún modelo de ${agent} coincide con «${str(a.query)}», pero sí existe en otro agente. Usa ese agent:${String.fromCharCode(10)}${elsewhere.join(String.fromCharCode(10))}`
          : `Ningún modelo de ningún agente coincide con «${str(a.query)}». Prueba con menos palabras.`;
      }
      return `Modelos de ${agent} que coinciden (usa el id tal cual):\n${found.map((m) => `- ${m.id}${m.name && m.name !== m.id ? ` — ${m.name}` : ""}`).join("\n")}`;
    },
  },
  {
    name: "launch_agent",
    doc:
      'launch_agent({"agent":"claude|codex|opencode|antigravity|grok|pi","title":"Backend","task":"instrucciones completas…","model":"id exacto","effort":"low|medium|high|xhigh|max|ultra (no todos los modelos los tienen)","persona":"nombre-de-un-agente-de-la-CLI","autonomy":"ask|edits|full","folder":"ruta","branch":"agente/backend"}) — abre una terminal con nombre y arranca ese agente con su modelo, esfuerzo y tarea. branch lo aísla en su propio worktree (la carpeta debe ser un repo con commits). autonomy: edits = edita sin preguntar (por defecto), full = sin pedir permisos. Devuelve la ventana, la carpeta y la rama.',
    sensitive: true,
    describe: (a) => {
      const agent = LAUNCHABLE[str(a.agent)]?.label ?? str(a.agent);
      const bits = [`Lanzar ${agent} «${str(a.title) || "Agente"}»`];
      if (str(a.model)) bits.push(`con ${str(a.model)}`);
      if (str(a.effort)) bits.push(`esfuerzo ${str(a.effort)}`);
      if (str(a.persona)) bits.push(`como agente @${str(a.persona).replace(/^@/, "")}`);
      if (str(a.branch)) bits.push(`en la rama ${str(a.branch)}`);
      return `${bits.join(" ")} — ${AUTONOMY_LABEL[autonomyOf(a)]}`;
    },
    run: async (a) => {
      const agent = str(a.agent);
      const task = typeof a.task === "string" ? a.task.trim() : "";
      if (!task) throw new Error("Falta la tarea (task)");
      const title = str(a.title) || LAUNCHABLE[agent]?.label || "Agente";
      let cwd = str(a.folder) ? resolvePath(str(a.folder)) : workspace().rootPath.replace(/\\/g, "/");
      const branch = str(a.branch);
      if (branch) cwd = (await gitWorktreeAdd(cwd, branch)).replace(/\\/g, "/");

      // the task goes to a file the agent reads: no quoting problems, no length limit, and the plan stays on disk
      const slug = slugify(title);
      const dir = joinPath(cwd, ".maquina");
      await ensureDir(dir);
      if (!(await exists(joinPath(dir, ".gitignore")))) await writeTextFile(joinPath(dir, ".gitignore"), "*\n");
      await writeTextFile(
        joinPath(dir, `${slug}.md`),
        `# Tarea: ${title}\n\nTe ha lanzado el Director de Maquina.\nCarpeta de trabajo: ${cwd}${branch ? `\nRama: ${branch}` : ""}\n\n${task}\n\n---\nTrabaja solo dentro de tu carpeta. Haz commits pequeños en tu rama cuando algo funcione. Al terminar, deja en la terminal un resumen breve de lo que hiciste y lo que queda pendiente.\n`
      );

      // plain ASCII on purpose: it is typed into a terminal, where accents can be mangled
      const prompt = `Tu tarea esta en el archivo .maquina/${slug}.md de tu carpeta de trabajo. Leelo entero y cumple todo lo que pide.`;
      const built = buildAgentCommand({ agent, model: str(a.model), effort: str(a.effort), autonomy: autonomyOf(a), persona: str(a.persona), prompt });
      const id = store().addNode("terminal", { title, config: { shell: "powershell", cwd, initCommand: built.command, ...(branch ? { worktreeBranch: branch } : {}) } });
      if (built.typeLater) typeTaskWhenReady(id, built.typeLater);
      answerTrustPrompt(id);
      const node = workspace().nodes.find((n) => n.id === id);
      return [
        `Agente «${title}» lanzado como ${node ? refOf(node) : "una ventana nueva"} (${LAUNCHABLE[agent].label}${str(a.model) ? `, ${str(a.model)}` : ""}${normalizeEffort(str(a.effort)) ? `, esfuerzo ${normalizeEffort(str(a.effort))}` : ""}).`,
        `Carpeta: ${cwd}${branch ? ` · rama ${branch}` : ""}. Su tarea está en ${joinPath(cwd, ".maquina", `${slug}.md`)}.`,
        ...built.notes,
      ].join("\n");
    },
  },
  {
    name: "send_keys",
    doc: 'send_keys({"window":"w2","keys":["down","enter"]}) — pulsa teclas en una terminal: enter, esc, tab, space, up, down, left, right, backspace, ctrl+c, ctrl+d o un carácter suelto (y, n, 1…). Para contestar las pantallas de confirmación de un agente (la opción marcada lleva ❯): ["enter"] acepta la marcada, ["down","enter"] baja una y acepta.',
    sensitive: true,
    describe: (a) => `Pulsar ${(Array.isArray(a.keys) ? a.keys : []).map(str).join(" + ") || "teclas"} en ${str(a.window)}`,
    run: async (a) => {
      const node = findNode(a.window);
      if (node.type !== "terminal") throw new Error(`${refOf(node)} no es una terminal`);
      const keys = (Array.isArray(a.keys) ? a.keys : []).map(str).filter(Boolean);
      if (!keys.length) throw new Error("Faltan las teclas (keys)");
      // one at a time, so a program that redraws between key presses does not lose any
      for (const k of keys) {
        await writePtyData(node.id, keySequence([k]));
        await sleep(250);
      }
      return `Pulsado ${keys.join(" + ")} en ${refOf(node)}. Usa read_terminal para ver el resultado.`;
    },
  },
  {
    name: "wait_for",
    doc: 'wait_for({"window":"w2","idle_seconds":60,"text":"Local:","port":5173,"timeout_seconds":300}) — espera (sin gastar pasos) a que una terminal imprima un texto, se quede quieta N segundos (un agente que terminó o espera respuesta) o un puerto empiece a escuchar. Máx. 900 s.',
    sensitive: false,
    describe: (a) => {
      const what = [str(a.text) && `«${str(a.text)}»`, a.idle_seconds && `${str(a.idle_seconds)} s de silencio`, a.port && `el puerto ${str(a.port)}`].filter(Boolean).join(" o ");
      return `Esperar ${what || "…"}${str(a.window) ? ` en ${str(a.window)}` : ""}`;
    },
    run: async (a, ctx) => {
      const node = str(a.window) ? findNode(a.window) : undefined;
      const idle = Number(a.idle_seconds) || 0;
      const port = Number(a.port) || 0;
      const text = str(a.text);
      if (!idle && !port && !text) throw new Error("Indica qué esperar: text, idle_seconds o port");
      if ((idle || text) && !node) throw new Error("Para esperar un texto o silencio hace falta window");
      const timeout = Math.min(900, Math.max(5, Number(a.timeout_seconds) || 120));
      const r = await waitUntil({ node, text, idleSeconds: idle, port, timeoutSeconds: timeout }, ctx);
      return `${r.met ? "Listo" : "No se cumplió"}: ${r.why}.${node ? `\nÚltimas líneas de ${refOf(node)}:\n${tailOf(node, 12)}` : ""}`;
    },
  },
  {
    name: "list_ports",
    doc: 'list_ports() — puertos TCP en escucha en este equipo (sin los del sistema) y qué programa los usa. Sirve para saber en qué puerto quedó el servidor de desarrollo.',
    sensitive: false,
    describe: () => "Ver qué puertos están en uso",
    run: async () => {
      const rows = (await portsList()).filter((p) => p.port >= 1024 && !["system", "svchost.exe", "lsass.exe", "services.exe", "wininit.exe", "spoolsv.exe", "vmms.exe"].includes(p.name.toLowerCase()));
      return rows.length ? rows.slice(0, 40).map((p) => `- ${p.port} · ${p.name || "?"} (pid ${p.pid})`).join("\n") : "No hay nada escuchando en puertos de usuario.";
    },
  },
  {
    name: "run_command",
    doc: 'run_command({"command":"npm install","folder":"ruta","title":"Instalar","timeout_seconds":120}) — abre una terminal, ejecuta un comando, espera a que termine (silencio de 4 s) y devuelve su salida. Para instalar, compilar o probar.',
    sensitive: true,
    describe: (a) => `Ejecutar en una terminal: ${clip(str(a.command), 120)}${str(a.folder) ? ` (en ${str(a.folder)})` : ""}`,
    run: async (a, ctx) => {
      const command = str(a.command);
      if (!command) throw new Error("Falta el comando");
      const cwd = str(a.folder) ? resolvePath(str(a.folder)) : workspace().rootPath;
      const id = store().addNode("terminal", { title: str(a.title) || clip(command, 28), config: { shell: "powershell", cwd, initCommand: command } });
      const node = workspace().nodes.find((n) => n.id === id) as WorkspaceNode;
      const timeout = Math.min(900, Math.max(10, Number(a.timeout_seconds) || 120));
      const r = await waitUntil({ node, idleSeconds: 4, timeoutSeconds: timeout }, ctx);
      return `${r.met ? "Terminó (o quedó esperando)" : "Sigue en marcha"}: ${r.why}. Ventana ${refOf(node)}.\nSalida:\n${tailOf(node, 40)}`;
    },
  },
  {
    name: "project_init",
    doc: 'project_init({"path":"D:/proyectos/mi-app","name":"Mi app","description":"…","use_as_workspace":true}) — crea la carpeta del proyecto con README, .gitignore, git y un primer commit (hace falta para los worktrees de los agentes) y la fija como carpeta del espacio de trabajo.',
    sensitive: true,
    describe: (a) => `Crear el proyecto «${str(a.name) || str(a.path)}» en ${str(a.path)} (carpeta, README, git y primer commit)`,
    run: async (a) => {
      const path = resolvePath(str(a.path));
      const name = str(a.name) || path.split("/").pop() || "proyecto";
      await ensureDir(path);
      if (!(await exists(joinPath(path, "README.md")))) await writeTextFile(joinPath(path, "README.md"), `# ${name}\n\n${str(a.description) || "Proyecto creado desde Maquina."}\n`);
      if (!(await exists(joinPath(path, ".gitignore")))) await writeTextFile(joinPath(path, ".gitignore"), "node_modules/\ndist/\ntarget/\n.env\n.maquina/\n");
      const overview = await getGitRepoOverview(path).catch(() => null);
      if (!overview?.is_repo) await gitInitRepo(path);
      let committed = "sin cambios nuevos que guardar";
      try {
        await gitStageAll(path);
        await gitCommitChanges(path, "Proyecto inicial");
        committed = "primer commit hecho";
      } catch (e) {
        const msg = String(e);
        if (!/nothing to commit|nada para|no hay nada/i.test(msg)) committed = `el commit falló: ${msg.replace(/^Error:\s*/, "")}`;
      }
      if (a.use_as_workspace !== false) store().updateWorkspaceRootPath(path);
      return `Proyecto «${name}» listo en ${path}: ${committed}.${a.use_as_workspace !== false ? " Es ahora la carpeta del espacio de trabajo." : ""}`;
    },
  },
  {
    name: "create_workspace",
    doc: 'create_workspace({"name":"Control de gastos","folder":"D:/proyectos/mi-app"}) — crea una pestaña (espacio de trabajo) nueva con esa carpeta y pasa a ella, vacía (sin ventanas). Úsala al empezar un proyecto, para no mezclarlo con las ventanas que ya hay abiertas.',
    sensitive: false,
    describe: (a) => `Crear el espacio de trabajo «${str(a.name) || "Proyecto"}»`,
    run: (a) => {
      const name = str(a.name) || "Proyecto";
      const folder = str(a.folder) ? resolvePath(str(a.folder)) : workspace().rootPath;
      const before = new Set(store().workspaces.map((w) => w.id));
      store().createWorkspace(name, folder);
      const made = store().workspaces.find((w) => !before.has(w.id));
      if (!made) throw new Error("No se pudo crear el espacio de trabajo");
      store().setActiveWorkspace(made.id);
      // it comes with one empty terminal: the director opens exactly what the project needs, so the board starts clean
      made.nodes.forEach((n) => store().removeNode(n.id));
      return `Espacio «${name}» creado y activo (carpeta ${folder}), sin ventanas.`;
    },
  },
  {
    name: "list_dir",
    doc: 'list_dir({"path":"ruta"}) — lista una carpeta (relativa a la del espacio de trabajo, o absoluta).',
    sensitive: false,
    describe: (a) => `Ver la carpeta ${str(a.path) || "del proyecto"}`,
    run: async (a) => {
      const entries = await listDirectory(str(a.path) ? resolvePath(str(a.path)) : workspace().rootPath);
      return entries.length ? entries.slice(0, 80).map((e) => `${e.is_dir ? "[DIR]" : "·"} ${e.name}`).join("\n") : "(vacía)";
    },
  },
  {
    name: "read_file",
    doc: 'read_file({"path":"ruta"}) — lee un archivo de texto (hasta 6000 caracteres).',
    sensitive: false,
    describe: (a) => `Leer ${str(a.path)}`,
    run: async (a) => {
      const text = await readTextFile(resolvePath(str(a.path)));
      return text.length > 6000 ? `${text.slice(0, 6000)}\n… (${text.length - 6000} caracteres más)` : text || "(vacío)";
    },
  },
  {
    name: "write_file",
    doc: 'write_file({"path":"ruta","content":"texto","append":false}) — escribe (o añade a) un archivo de texto; crea las carpetas que falten.',
    sensitive: true,
    describe: (a) => `${a.append ? "Añadir a" : "Escribir"} el archivo ${str(a.path)} (${typeof a.content === "string" ? a.content.length : 0} caracteres)`,
    run: async (a) => {
      const path = resolvePath(str(a.path));
      const content = typeof a.content === "string" ? a.content : "";
      const parent = path.split("/").slice(0, -1).join("/");
      if (parent) await ensureDir(parent);
      const previous = a.append ? await readTextFile(path).catch(() => "") : "";
      await writeTextFile(path, previous + content);
      return `Guardado ${path} (${(previous + content).length} caracteres).`;
    },
  },
  {
    name: "update_note",
    doc: 'update_note({"window":"w5","text":"# Título\\ncontenido en Markdown","append":false}) — escribe en una ventana de notas (o añade al final). Para crear una con contenido: open_window con type notes y text.',
    sensitive: false,
    describe: (a) => `${a.append ? "Añadir a" : "Escribir en"} las notas ${str(a.window)}`,
    run: (a) => {
      const node = findNode(a.window);
      if (node.type !== "notes") throw new Error(`${refOf(node)} no es una ventana de notas`);
      const text = typeof a.text === "string" ? a.text : "";
      const old = node.config.markdownNote ?? "";
      store().updateNodeConfig(node.id, { markdownNote: a.append && old ? `${old}\n\n${text}` : text });
      store().focusNode(node.id);
      return `Notas ${refOf(node)} actualizadas.`;
    },
  },
  {
    name: "set_window",
    doc: 'set_window({"window":"w3","title":"Backend","x":0,"y":0,"width":600,"height":420,"minimized":false,"maximized":false}) — renombra, mueve, redimensiona, minimiza o maximiza una ventana (todo opcional).',
    sensitive: false,
    describe: (a) => `Ajustar la ventana ${str(a.window)}${str(a.title) ? ` → «${str(a.title)}»` : ""}`,
    run: (a) => {
      const node = findNode(a.window);
      const patch: Partial<WorkspaceNode> = {};
      if (str(a.title)) patch.title = str(a.title);
      for (const k of ["x", "y", "width", "height"] as const) {
        const v = Number(a[k]);
        if (a[k] !== undefined && Number.isFinite(v)) patch[k] = Math.round(k === "width" ? Math.max(360, v) : k === "height" ? Math.max(240, v) : v);
      }
      if (typeof a.minimized === "boolean") patch.minimized = a.minimized;
      if (typeof a.maximized === "boolean") patch.maximized = a.maximized;
      store().updateNode(node.id, patch);
      return `${refOf(node)} ajustada.`;
    },
  },
  {
    name: "arrange_windows",
    doc: 'arrange_windows({"windows":["w1","w2","w3"],"layout":"row|column|grid"}) — coloca esas ventanas en fila, columna o cuadrícula llenando lo que se ve del pizarrón, sin solaparse.',
    sensitive: false,
    describe: (a) => `Colocar ${Array.isArray(a.windows) ? a.windows.length : 0} ventanas en ${str(a.layout) || "cuadrícula"}`,
    run: (a) => {
      const refs = Array.isArray(a.windows) ? a.windows : [];
      if (!refs.length) throw new Error("Faltan las ventanas (windows)");
      const nodes = refs.map((r) => findNode(r));
      const layout = (["row", "column", "grid"].includes(str(a.layout)) ? str(a.layout) : "grid") as "row" | "column" | "grid";
      const vp = workspace().viewport;
      const zoom = vp.zoom || 1;
      // what is on screen, in board units, leaving room for the top bar and the dock
      const area = { x: -vp.x / zoom + 24, y: -vp.y / zoom + 64, width: window.innerWidth / zoom - 48, height: (window.innerHeight - 64 - 96) / zoom };
      layoutBoxes(nodes.length, area, layout, 16).forEach((box, i) => store().updateNode(nodes[i].id, { ...box, minimized: false, maximized: false }));
      return `${nodes.length} ventanas colocadas en ${layout}.`;
    },
  },
  {
    name: "connect_windows",
    doc: 'connect_windows({"from":"w1","to":"w2","label":"entrega"}) — dibuja una conexión entre dos ventanas (para mostrar quién alimenta a quién).',
    sensitive: false,
    describe: (a) => `Conectar ${str(a.from)} → ${str(a.to)}`,
    run: (a) => {
      const from = findNode(a.from);
      const to = findNode(a.to);
      store().addConnection(from.id, to.id, str(a.label) || undefined);
      return `Conectadas ${refOf(from)} → ${refOf(to)}.`;
    },
  },
  {
    name: "git_status",
    doc: 'git_status({"path":"ruta"}) — rama actual y archivos cambiados de un repositorio (por defecto el del espacio de trabajo).',
    sensitive: false,
    describe: (a) => `Ver el estado de git${str(a.path) ? ` de ${str(a.path)}` : ""}`,
    run: async (a) => {
      const path = str(a.path) ? resolvePath(str(a.path)) : workspace().rootPath;
      const o = await getGitRepoOverview(path);
      if (!o.is_repo) return `${path} no es un repositorio git.`;
      return `Rama ${o.branch}. ${o.files.length ? `${o.files.length} archivos cambiados:\n${o.files.slice(0, 40).map((f) => `- ${f.path}`).join("\n")}` : "Sin cambios."}`;
    },
  },
  {
    name: "git_diff",
    doc: 'git_diff({"branch":"agente/backend","path":"ruta"}) — lo que una rama añade respecto a la actual (recortado).',
    sensitive: false,
    describe: (a) => `Ver los cambios de la rama ${str(a.branch)}`,
    run: async (a) => {
      const diff = await gitBranchDiff(str(a.path) ? resolvePath(str(a.path)) : workspace().rootPath, str(a.branch));
      return diff.trim() ? clip(diff, 4000) : "La rama no añade nada respecto a la actual.";
    },
  },
  {
    name: "git_commit",
    doc: 'git_commit({"message":"…","path":"ruta"}) — añade todos los cambios y hace commit.',
    sensitive: true,
    describe: (a) => `Hacer commit: «${clip(str(a.message), 80)}»${str(a.path) ? ` en ${str(a.path)}` : ""}`,
    run: async (a) => {
      const path = str(a.path) ? resolvePath(str(a.path)) : workspace().rootPath;
      await gitStageAll(path);
      return clip((await gitCommitChanges(path, str(a.message))).trim() || "Commit hecho.", 600);
    },
  },
  {
    name: "git_merge",
    doc: 'git_merge({"branch":"agente/backend","path":"ruta"}) — fusiona esa rama en la actual. Si hay conflictos se deshace y te lo dice.',
    sensitive: true,
    describe: (a) => `Fusionar la rama ${str(a.branch)} en la actual${str(a.path) ? ` (${str(a.path)})` : ""}`,
    run: async (a) => clip((await gitMergeBranch(str(a.path) ? resolvePath(str(a.path)) : workspace().rootPath, str(a.branch))).trim() || `Fusionada ${str(a.branch)}.`, 800),
  },
];
