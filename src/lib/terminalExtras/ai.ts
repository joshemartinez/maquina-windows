import { useSettingsStore } from "../../store/useSettingsStore";
import { useLanguage } from "../i18n";
import { askTerminalAi, cleanReply } from "../workbench/aiText";
import { buildExplainPrompts, buildNaturalCommandPrompts } from "./aiSettings";

/** The terminal's AI help: why a command failed and how to fix it, and a command from a sentence. */

export interface ShellContext { shell: string; cwd: string }

/** Reads a reply that should be JSON, tolerating fences and text around it. */
export function parseReply(text: string): { explanation: string; command: string } {
  const clean = cleanReply(text);
  const start = clean.indexOf("{"), end = clean.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const json = JSON.parse(clean.slice(start, end + 1));
      return { explanation: String(json.explicacion ?? json.explanation ?? "").trim(), command: String(json.comando ?? json.command ?? "").trim() };
    } catch { /* fall through */ }
  }
  const fence = /```[\w-]*\n([\s\S]*?)```/.exec(text);
  return { explanation: clean.replace(/```[\s\S]*?```/g, "").trim(), command: fence ? fence[1].trim() : "" };
}

export async function explainFailure(
  command: string,
  output: string,
  exitCode: number | null,
  ctx: ShellContext
): Promise<{ explanation: string; command: string; source: string }> {
  const settings = useSettingsStore.getState().terminalAi;
  const uiLang = useLanguage.getState().lang;
  const { system, prompt } = buildExplainPrompts(command, output, exitCode, ctx, settings, uiLang);
  const answer = await askTerminalAi(system, prompt, settings);
  return { ...parseReply(answer.text), source: answer.source };
}

export async function commandFromSentence(
  request: string,
  ctx: ShellContext
): Promise<{ command: string; note: string; source: string }> {
  const settings = useSettingsStore.getState().terminalAi;
  const uiLang = useLanguage.getState().lang;
  const { system, prompt } = buildNaturalCommandPrompts(request, ctx, settings, uiLang);
  const answer = await askTerminalAi(system, prompt, settings);
  const reply = parseReply(answer.text);
  return { command: reply.command, note: reply.explanation, source: answer.source };
}
