/**
 * Spoken commands. Only a transcript that starts with the wake word ("Máquina, …") is treated as a command;
 * everything else stays plain dictation, so nobody types "abre una terminal" into a shell by accident.
 * Pure on purpose: no store access here, the caller runs the result.
 */

export type VoiceWidget = "terminal" | "files" | "browser" | "git" | "ai-agent" | "flowchart" | "notes";

export type VoiceCommand =
  | { kind: "open"; widget: VoiceWidget; count: number; command?: string; title?: string }
  | { kind: "run"; command: string }
  | { kind: "layout"; mode: "canvas" | "tiling" }
  | { kind: "arrange" }
  | { kind: "fit" };

const strip = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

const WAKE = /^(?:oye |hey |ok )?maquina[\s,:.;!¡-]+/;

const NUMBER_WORDS: Record<string, number> = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, "1": 1, "2": 2, "3": 3, "4": 4 };

const AGENTS: { re: RegExp; command: string; title: string }[] = [
  { re: /\bclaude\b/, command: "claude", title: "Claude" },
  { re: /\bcodex\b/, command: "codex", title: "Codex" },
  { re: /\b(open ?code)\b/, command: "opencode", title: "OpenCode" },
  { re: /\b(antigravity|agy|anti ?gravity)\b/, command: "agy", title: "Antigravity" },
  { re: /\bgrok\b/, command: "grok", title: "Grok" },
  { re: /\bpi\b/, command: "pi", title: "Pi" },
];

const WIDGETS: { re: RegExp; widget: VoiceWidget }[] = [
  { re: /\bterminal(?:es)?\b/, widget: "terminal" },
  { re: /\b(navegador|browser|pagina web)\b/, widget: "browser" },
  { re: /\b(archivos|explorador)\b/, widget: "files" },
  { re: /\bgit\b/, widget: "git" },
  { re: /\bdiagrama\b/, widget: "flowchart" },
  { re: /\bnotas?\b/, widget: "notes" },
  { re: /\bagente\b/, widget: "ai-agent" },
];

/** Things people say instead of typing the command. */
const SPOKEN_COMMANDS: { re: RegExp; command: string }[] = [
  { re: /\b(los |las )?(tests?|pruebas)\b/, command: "npm test" },
  { re: /\binstal\w* (las )?dependencias\b/, command: "npm install" },
  { re: /\b(el )?estado de git\b|\bgit status\b/, command: "git status" },
  { re: /\b(el )?servidor( de desarrollo)?\b|\bmodo dev\b/, command: "npm run dev" },
  { re: /\b(el )?build\b|\bcompil\w+\b/, command: "npm run build" },
];

function countBefore(text: string, index: number): number {
  const before = text.slice(0, index).trim().split(/\s+/).slice(-2);
  for (const word of before.reverse()) {
    if (word in NUMBER_WORDS) return NUMBER_WORDS[word];
  }
  return 1;
}

function resolveCommand(normalizedRest: string, originalRest: string): string | undefined {
  const verb = /\b(ejecuta|ejecutar|corre|correr|escribe|lanza|y corre)\b\s*(.*)$/.exec(normalizedRest);
  if (!verb) return undefined;
  const spoken = verb[2].trim();
  if (!spoken) return undefined;
  for (const s of SPOKEN_COMMANDS) if (s.re.test(spoken)) return s.command;
  // not a known phrase: take the words as typed (lowercase, no final full stop)
  const offset = originalRest.length - (normalizedRest.length - (verb.index + verb[0].length - spoken.length));
  const literal = originalRest.slice(Math.max(0, offset)).trim().replace(/[.。]+$/, "");
  return literal || undefined;
}

/** Returns the command a transcript asks for, or `null` when it is ordinary dictation. */
export function parseVoiceCommand(transcript: string): VoiceCommand | null {
  const original = transcript.trim();
  const normalized = strip(original);
  const wake = WAKE.exec(normalized);
  if (!wake) return null;
  const n = normalized.slice(wake[0].length).replace(/[.,;!?¡¿]+/g, " ").replace(/\s+/g, " ").trim();
  const originalRest = original.slice(wake[0].length).trim();
  if (!n) return null;

  if (/\b(modo )?(mosaico|tiling)\b/.test(n)) return { kind: "layout", mode: "tiling" };
  if (/\b(modo )?(pizarron|canvas|lienzo)\b/.test(n)) return { kind: "layout", mode: "canvas" };
  if (/\bordena\w*\b/.test(n)) return { kind: "arrange" };
  if (/\bencuadra\w*\b/.test(n)) return { kind: "fit" };

  const launch = /\b(lanza|lanzar|abre|abrir|inicia|iniciar|arranca|arrancar)\b/.test(n);
  if (launch) {
    for (const a of AGENTS) {
      const m = a.re.exec(n);
      if (m) return { kind: "open", widget: "terminal", count: Math.min(4, countBefore(n, m.index)), command: a.command, title: a.title };
    }
  }

  const create = /\b(abre|abrir|nuevo|nueva|nuevos|nuevas|crea|crear|anade|anadir|agrega)\b/.test(n);
  if (create) {
    for (const w of WIDGETS) {
      const m = w.re.exec(n);
      if (!m) continue;
      const count = Math.min(4, countBefore(n, m.index));
      if (w.widget === "terminal") {
        const command = resolveCommand(n, originalRest.replace(/[.,;!?¡¿]+/g, " ").replace(/\s+/g, " "));
        return { kind: "open", widget: "terminal", count, ...(command ? { command } : {}) };
      }
      return { kind: "open", widget: w.widget, count: 1 };
    }
  }

  const run = resolveCommand(n, originalRest.replace(/[.,;!?¡¿]+/g, " ").replace(/\s+/g, " "));
  if (run && /\b(ejecuta|ejecutar|corre|correr|escribe)\b/.test(n)) return { kind: "run", command: run };
  return null;
}

export function describeVoiceCommand(c: VoiceCommand): string {
  switch (c.kind) {
    case "open": {
      const what = c.command ? `${c.count > 1 ? `${c.count} × ` : ""}${c.title ?? "terminal"}: ${c.command}` : c.widget;
      return `Abriendo ${what}`;
    }
    case "run":
      return `Ejecutando: ${c.command}`;
    case "layout":
      return c.mode === "tiling" ? "Modo mosaico" : "Modo pizarrón";
    case "arrange":
      return "Ordenando ventanas";
    case "fit":
      return "Encuadrando todo";
  }
}
