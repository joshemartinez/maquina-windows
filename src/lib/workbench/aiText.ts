import { KEY_PROVIDERS, defaultChatConfig, defaultChatEndpoint, providerCredentials, providerLabel } from "../aiProviders";
import { aiChatCompletion, aiCliAgents, aiCliChat } from "../tauriBridge";
import { cliEffortLevels } from "../cliEfforts";
import {
  CLI_LABELS,
  CLI_PRIORITY,
  DEFAULT_TERMINAL_AI_SETTINGS,
  effortFor,
  resolveCliAgent,
  type SupportedTerminalCli,
  type TerminalAiSettings,
} from "../terminalExtras/aiSettings";
import { useSettingsStore } from "../../store/useSettingsStore";

export interface AiAnswer {
  text: string;
  source: string;
}

type AiPolicy = Pick<
  TerminalAiSettings,
  "mode" | "cliAgent" | "cliModel" | "cliEffort" | "apiProvider" | "apiModel" | "fallbackToCli"
>;

async function runAiWithPolicy(system: string, prompt: string, opts: AiPolicy): Promise<AiAnswer> {
  const providers = useSettingsStore.getState().providers;
  let apiError: unknown;
  let missingApiReason = "";

  if (opts.mode !== "cli") {
    const fallbackCfg = defaultChatConfig(providers);
    const apiProvider = opts.apiProvider || fallbackCfg.apiProvider;
    const credentials = providerCredentials(apiProvider, providers);
    const apiModel = opts.apiModel.trim() || credentials.model;
    const apiEndpoint = credentials.endpoint || defaultChatEndpoint(apiProvider, providers);
    const needsKey = KEY_PROVIDERS.includes(apiProvider) && !credentials.apiKey;
    const apiUsable = !!apiModel && !needsKey;
    const label = providerLabel(apiProvider, providers);

    if (apiUsable) {
      try {
        const text = await aiChatCompletion({
          provider: apiProvider,
          protocol: credentials.protocol,
          endpoint: apiEndpoint,
          apiKey: credentials.apiKey,
          model: apiModel,
          messages: [{ role: "system", content: system }, { role: "user", content: prompt }],
        });
        return { text, source: `${label} · ${apiModel}` };
      } catch (error) {
        apiError = error;
      }
    } else {
      missingApiReason = needsKey
        ? `Falta la clave de API de ${label} en Ajustes → IA.`
        : `Falta elegir un modelo para ${label} en Ajustes.`;
    }

    if (opts.mode === "api" && !opts.fallbackToCli) {
      throw apiError ?? new Error(missingApiReason || `No se pudo usar ${label}.`);
    }
  }

  const agents = await aiCliAgents().catch(() => []);
  const agent = resolveCliAgent(opts.cliAgent, agents);
  if (agent) {
    const cliModel = opts.cliModel.trim() || "default";
    // a level this CLI/model lacks (chosen for another one) becomes the nearest one it has
    const effort = effortFor(await cliEffortLevels(agent.id, cliModel), opts.cliEffort);
    const text = await aiCliChat({
      agent: agent.id,
      model: cliModel,
      effort,
      system,
      prompt,
      requestId: `ai-${Date.now()}`,
    });
    return { text, source: cliModel !== "default" ? `${agent.name} · ${cliModel}` : agent.name };
  }

  if (opts.mode === "cli") {
    const wanted = opts.cliAgent === "auto"
      ? CLI_PRIORITY.map((id) => CLI_LABELS[id]).join(", ")
      : CLI_LABELS[opts.cliAgent as SupportedTerminalCli] ?? opts.cliAgent;
    throw new Error(`La CLI requerida (${wanted}) no está instalada o no está en el PATH.`);
  }

  throw apiError ?? new Error("Configura un proveedor de IA en Ajustes o instala Claude Code o Codex para escribir el mensaje.");
}

/**
 * Short texts written by a model for git: commit messages, pull request descriptions. Uses the API provider chosen
 * in Ajustes when it can answer, else an installed agent CLI (Claude Code, Codex…) with its own subscription.
 */
export async function ask(system: string, prompt: string): Promise<string> {
  const answer = await runAiWithPolicy(system, prompt, DEFAULT_TERMINAL_AI_SETTINGS);
  return answer.text;
}

/** Answers a terminal AI request honoring the dedicated Terminal AI preferences, returning both text and responder label. */
export async function askTerminalAi(system: string, prompt: string, settings: TerminalAiSettings): Promise<AiAnswer> {
  return runAiWithPolicy(system, prompt, settings);
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (recortado)` : text);

/** Removes fences and quotes a model sometimes wraps its answer in. */
export function cleanReply(text: string): string {
  return text.trim().replace(/^```[\w-]*\n?/, "").replace(/\n?```$/, "").replace(/^["'`]|["'`]$/g, "").trim();
}

export async function commitMessageFor(diff: string, recentSubjects: string[]): Promise<string> {
  const system = "Escribes mensajes de commit de git. Responde solo con el mensaje, sin comillas ni explicaciones.";
  const prompt = [
    "Escribe el mensaje de commit para estos cambios preparados.",
    "Formato: una primera línea de menos de 72 caracteres, en imperativo; si hace falta, una línea en blanco y 1-4 viñetas con lo importante.",
    recentSubjects.length ? `Sigue el estilo y el idioma de los commits recientes del repositorio:\n${recentSubjects.slice(0, 8).map((s) => `- ${s}`).join("\n")}` : "Usa Conventional Commits (feat:, fix:, refactor:…).",
    "Diff:",
    clip(diff, 14000),
  ].join("\n\n");
  return cleanReply(await ask(system, prompt));
}

export async function pullRequestFor(log: string, diffStat: string): Promise<{ title: string; body: string }> {
  const system = "Escribes descripciones de pull requests. Responde con el título en la primera línea y la descripción en Markdown después de una línea en blanco.";
  const prompt = `Commits de la rama:\n${clip(log, 6000)}\n\nArchivos cambiados:\n${clip(diffStat, 4000)}\n\nEscribe un título claro y una descripción con: qué cambia, por qué y cómo probarlo.`;
  const reply = cleanReply(await ask(system, prompt));
  const [title, ...rest] = reply.split("\n");
  return { title: title.replace(/^#+\s*/, "").trim(), body: rest.join("\n").trim() };
}

export async function turnMessageFor(agentName: string, files: string[], diff: string): Promise<string> {
  const system = "Escribes mensajes de commit de git. Responde solo con el mensaje de una línea.";
  const prompt = `Un agente (${agentName}) hizo estos cambios en ${files.length} archivos. Escribe un mensaje de commit de una línea (menos de 72 caracteres, imperativo).\n\n${clip(diff, 8000)}`;
  return cleanReply(await ask(system, prompt)).split("\n")[0];
}
