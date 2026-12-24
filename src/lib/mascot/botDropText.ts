import { OBA_DESIGN_PROMPT } from "./obaPrompt.ts";

/**
 * Pure parts of "ask an agent to make my bot": what the agent is told, how its answer is read back, and which files in
 * the bots folder are ready to be picked up. The folder work itself is in botDrop.ts.
 */

/** Where the files that were taken in go, inside the bots folder */
export const DONE_DIR = "importados";
/** The file with the design rules the agent reads */
export const PROMPT_FILE = "PROMPT.md";

/** The instructions the agent reads from PROMPT.md: where to put the result, how it finds out if it worked, and the repo's design prompt */
export function promptFile(): string {
  return `# Crear un bot para Maquina

Estás en la carpeta donde Maquina recoge bots nuevos. Tu tarea es diseñar UN bot según lo que pida el usuario.

## Dónde guardar el resultado

- Guarda el resultado como un archivo \`<id>.json\` en ESTA carpeta (la carpeta actual), con el mismo \`id\` que pongas dentro del JSON.
- El archivo debe contener SOLO el JSON del bot: una línea, sin texto extra y sin bloque de código. Las instrucciones de más abajo dicen "responde solo con el JSON": en este caso el JSON va dentro del archivo, no en tu respuesta.
- No toques ningún otro archivo, ni dentro ni fuera de esta carpeta.

## Cómo saber si salió bien

Maquina vigila esta carpeta y valida el JSON solo, unos segundos después de que lo guardes. Para comprobarlo usa tus herramientas de leer y listar archivos (no ejecutes comandos de shell, ni \`sleep\`: pedirían permiso). Si todavía no cambió nada, vuelve a mirar un poco después, hasta unas 6 veces; si la carpeta sigue igual después de esas comprobaciones, díselo al usuario y detente. Lista la carpeta:

- Si \`<id>.json\` desapareció y está en \`${DONE_DIR}/\`, Maquina lo aceptó: ya está listo y el usuario lo está viendo. Díselo.
- Si aparece \`<id>.json.error.txt\`, no era válido: léelo, corrige el JSON (normalmente hay que mover los ojos, agrandar la parte de la cara o meter la silueta en la zona segura de 8 a 92), guárdalo otra vez con el mismo nombre y vuelve a comprobar. Repite hasta que se acepte; si tras varios intentos no lo logras, enséñale al usuario el último \`.error.txt\` y detente.

## Reglas de diseño

Las reglas completas de diseño son el documento en inglés que va a continuación; aplícalo al pie de la letra, incluida su lista final de comprobación.

${OBA_DESIGN_PROMPT}
`;
}

/** The first message to the agent: short and with no quotes, so it travels safely on a command line */
export function agentTask(wanted: string, reference?: string): string {
  const what = wanted.replace(/["'`\\\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  return `Lee el archivo ${PROMPT_FILE} de esta carpeta y sigue sus instrucciones al pie de la letra. ${reference ? `Examina la imagen ${reference} con tu herramienta de visión y úsala como referencia visual para diseñar el bot. ` : ""}${what ? `El bot que quiero: ${what}.` : reference ? "Diseña el bot inspirado en la imagen." : "Pregúntame qué bot quiero y luego diséñalo."}`;
}

/** The JSON an agent left in a file, even if it wrapped it in a code block or added a sentence around it */
export function extractJson(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced ? fenced[1] : text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  return start >= 0 && end > start ? body.slice(start, end + 1) : body;
}

/** What goes in the .error.txt next to a file that was not accepted */
export function errorText(file: string, errors: string[]): string {
  return `Maquina no pudo agregar ${file} como bot, por esto:\n\n${errors.map((e) => `- ${e}`).join("\n")}\n\nCorrige el JSON y guárdalo otra vez con el mismo nombre: Maquina lo volverá a revisar solo.\n`;
}

export interface DirEntry {
  name: string;
  is_dir: boolean;
  /** seconds since 1970 */
  modified: number;
}

/**
 * The .json files in the bots folder that are ready to be looked at: not changed in the last `settle` seconds (the
 * agent may still be writing) and not already looked at in their current version.
 */
export function readyFiles(entries: DirEntry[], seen: ReadonlyMap<string, number>, nowSec: number, settle = 2): DirEntry[] {
  return entries.filter((e) => !e.is_dir && /\.json$/i.test(e.name) && nowSec - e.modified >= settle && seen.get(e.name) !== e.modified);
}
