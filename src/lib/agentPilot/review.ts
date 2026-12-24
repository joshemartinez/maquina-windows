/**
 * A second agent reviews what the first one changed in a turn: the prompt it gets, how its answer is read, and the
 * message that carries its comments back to the author. Pure, tested in Node.
 */

export type Severity = "alta" | "media" | "baja";

export interface ReviewComment {
  file: string;
  line: number | null;
  severity: Severity;
  text: string;
}

export interface ReviewVerdict {
  /** "ok": nothing that needs changing; "cambios": at least one comment worth acting on */
  verdict: "ok" | "cambios";
  summary: string;
  comments: ReviewComment[];
}

/** Agents that can review (they answer one-off questions from the command line), in the order they are tried. */
export const REVIEWERS = ["claude", "codex", "opencode", "antigravity", "mistral", "pi"] as const;
export const REVIEWER_LABEL: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  mistral: "Mistral Vibe",
  pi: "Pi",
  terminal: "IA de la terminal",
};

/** The reviewer for an author: the one asked for if it is installed, else the first installed agent that is not the
 * author (a second opinion), else the author itself, else none. `terminal` means the terminal AI settings decide. */
export function pickReviewer(author: string, installed: string[], preferred = "auto"): string | null {
  if (preferred === "terminal") return "terminal";
  const authorId = author === "agy" ? "antigravity" : author === "vibe" ? "mistral" : author;
  if (preferred !== "auto" && installed.includes(preferred)) return preferred;
  const other = REVIEWERS.find((id) => id !== authorId && installed.includes(id));
  if (other) return other;
  return installed.includes(authorId) ? authorId : null;
}

/** The diffs of the files of a turn joined into one text no longer than `maxChars`; big files are cut, not dropped. */
export function clipDiffs(diffs: { path: string; text: string }[], maxChars = 60_000): { text: string; cut: boolean } {
  if (!diffs.length) return { text: "", cut: false };
  const share = Math.max(1500, Math.floor(maxChars / diffs.length));
  let cut = false;
  const parts: string[] = [];
  let used = 0;
  for (const diff of diffs) {
    let text = diff.text.trim();
    if (!text) continue;
    if (text.length > share) {
      text = `${text.slice(0, share)}\n… (diff de ${diff.path} recortado)`;
      cut = true;
    }
    if (used + text.length > maxChars) {
      parts.push(`… (${diffs.length - parts.length} archivos más sin mostrar)`);
      cut = true;
      break;
    }
    parts.push(text);
    used += text.length;
  }
  return { text: parts.join("\n\n"), cut };
}

export function reviewPrompts(input: { author: string; diff: string; files: string[]; cut: boolean; language: "es" | "en" | "zh" }): { system: string; prompt: string } {
  const lang = input.language === "en" ? "English" : input.language === "zh" ? "简体中文" : "español";
  const system = [
    "Eres un revisor de código exigente pero práctico. Revisas el cambio que otro agente de programación acaba de hacer.",
    "Busca solo lo que importa: errores de lógica, casos que se rompen, problemas de seguridad, datos que se pierden, código muerto o duplicado que el cambio introduce, y tests que faltan para lo que cambió.",
    "No comentes estilo, nombres ni formato salvo que causen un error. No inventes problemas: si el cambio está bien, dilo.",
    `Responde SOLO con JSON, sin texto alrededor, en ${lang}:`,
    '{"veredicto":"ok"|"cambios","resumen":"una o dos frases","comentarios":[{"archivo":"ruta","linea":número o null,"gravedad":"alta"|"media"|"baja","texto":"qué está mal y cómo arreglarlo"}]}',
    "Como mucho 8 comentarios, los más importantes primero. «cambios» solo si hay al menos un comentario de gravedad alta o media.",
  ].join("\n");
  const prompt = [
    `Cambio hecho por ${input.author} en ${input.files.length} archivo(s): ${input.files.slice(0, 20).join(", ")}${input.files.length > 20 ? "…" : ""}.`,
    input.cut ? "El diff es largo y está recortado; no comentes lo que no ves." : "",
    "Diff:",
    input.diff,
  ].filter(Boolean).join("\n\n");
  return { system, prompt };
}

const SEVERITIES: Record<string, Severity> = {
  alta: "alta", high: "alta", critical: "alta", crítica: "alta", critica: "alta", grave: "alta", 高: "alta",
  media: "media", medium: "media", moderate: "media", 中: "media",
  baja: "baja", low: "baja", minor: "baja", nit: "baja", 低: "baja",
};

function asComment(raw: unknown): ReviewComment | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const text = String(r.texto ?? r.text ?? r.comment ?? r.mensaje ?? "").trim();
  if (!text) return null;
  const lineRaw = r.linea ?? r.línea ?? r.line;
  const line = typeof lineRaw === "number" && Number.isFinite(lineRaw) && lineRaw > 0 ? Math.round(lineRaw) : typeof lineRaw === "string" && /^\d+$/.test(lineRaw) ? Number(lineRaw) : null;
  const severity = SEVERITIES[String(r.gravedad ?? r.severity ?? r.prioridad ?? "media").toLowerCase().trim()] ?? "media";
  return { file: String(r.archivo ?? r.file ?? r.path ?? "").trim(), line, severity, text };
}

/** Reads a reviewer's answer. Fences and text around the JSON are tolerated; an answer that is not JSON at all becomes
 * a summary without comments, so nothing is lost. */
export function parseReview(text: string): ReviewVerdict {
  const clean = text.trim().replace(/^```[\w-]*\s*/, "").replace(/\s*```$/, "");
  const start = clean.indexOf("{"), end = clean.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const json = JSON.parse(clean.slice(start, end + 1)) as Record<string, unknown>;
      const list = Array.isArray(json.comentarios) ? json.comentarios : Array.isArray(json.comments) ? json.comments : [];
      const comments = list.map(asComment).filter((c): c is ReviewComment => !!c).slice(0, 12);
      const order: Record<Severity, number> = { alta: 0, media: 1, baja: 2 };
      comments.sort((a, b) => order[a.severity] - order[b.severity]);
      // the comments decide, not the word: "ok" with a serious comment still needs changes, and the other way round
      const verdict: ReviewVerdict["verdict"] = comments.some((c) => c.severity !== "baja") ? "cambios" : "ok";
      return { verdict, summary: String(json.resumen ?? json.summary ?? "").trim(), comments };
    } catch { /* not JSON: keep the words */ }
  }
  return { verdict: "ok", summary: clean.slice(0, 600), comments: [] };
}

/** What the author gets: the comments worth acting on, as one message. */
export function reviewMessage(reviewer: string, review: ReviewVerdict, includeMinor = false): string {
  const chosen = review.comments.filter((c) => includeMinor || c.severity !== "baja");
  const lines = chosen.map((c, i) => `${i + 1}. [${c.severity}] ${c.file}${c.line ? `:${c.line}` : ""} — ${c.text}`);
  return [
    `${reviewer} revisó tu último cambio${review.summary ? `: ${review.summary}` : "."}`,
    lines.length ? `Atiende estos comentarios (si alguno es incorrecto, explica por qué y no lo cambies):\n${lines.join("\n")}` : "",
  ].filter(Boolean).join("\n");
}
