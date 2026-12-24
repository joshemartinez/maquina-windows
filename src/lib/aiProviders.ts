import type { ProviderCredentials } from "../store/useSettingsStore";
import { BUILTIN_PROVIDERS, catalogProvider, chatUrl, type ProviderConnection, type ProviderId } from "./providerCatalog.ts";
export type { ProviderId } from "./providerCatalog";

export const PROVIDER_LABEL: Record<string, string> = Object.fromEntries(BUILTIN_PROVIDERS.map(item => [item.id, item.name]));
export const PROVIDER_IDS = BUILTIN_PROVIDERS.map(item => item.id);
export const KEY_PROVIDERS = BUILTIN_PROVIDERS.filter(provider => provider.keyEnv.length > 0 && !["ollama", "lmstudio"].includes(provider.id)).map(provider => provider.id);
export const MODEL_FIELD: Record<string, keyof ProviderCredentials> = {
  ollama: "ollamaModel", lmstudio: "lmstudioModel", openrouter: "openrouterModel", anthropic: "anthropicModel",
  openai: "openaiModel", opencode: "opencodeModel", gemini: "geminiModel", deepseek: "deepseekModel",
};
const KEY_FIELD = { openrouter: "openrouterKey", anthropic: "anthropicKey", openai: "openaiKey", opencode: "opencodeKey", gemini: "geminiKey", deepseek: "deepseekKey" } as const;

export function allProviders(p: ProviderCredentials) { return [...BUILTIN_PROVIDERS, ...(p.customProviders ?? [])]; }
export function providerIds(p: ProviderCredentials) { return allProviders(p).map(item => item.id); }
export function providerLabel(id: string, p: ProviderCredentials) { return catalogProvider(id, p.customProviders)?.name ?? id; }

/** Legacy fields remain the source of existing keys/models. New providers use connections. */
export function providerCredentials(provider: ProviderId, p: ProviderCredentials): ProviderConnection {
  const definition = catalogProvider(provider, p.customProviders);
  const saved = p.connections?.[provider];
  const modelField = MODEL_FIELD[provider];
  const keyField = KEY_FIELD[provider as keyof typeof KEY_FIELD];
  const model = modelField ? String(p[modelField] ?? "") : saved?.model ?? "";
  const base = saved?.endpoint || (provider === "ollama" ? p.ollamaEndpoint : provider === "lmstudio" ? p.lmstudioEndpoint : provider.startsWith("custom-provider-") ? definition?.baseUrl : "") || "";
  return {
    apiKey: keyField ? p[keyField] : saved?.apiKey ?? "",
    model,
    endpoint: base ? chatUrl(base, saved?.protocol ?? definition?.protocol ?? "chat-completions", model) : "",
    ...(saved?.protocol ? { protocol: saved.protocol } : provider.startsWith("custom-provider-") && definition ? { protocol: definition.protocol } : {}),
  };
}

export function providerPatch(provider: string, patch: Partial<ProviderConnection>, p: ProviderCredentials): Partial<ProviderCredentials> {
  const result: Partial<ProviderCredentials> = {};
  const modelField = MODEL_FIELD[provider], keyField = KEY_FIELD[provider as keyof typeof KEY_FIELD];
  if (patch.model !== undefined && modelField) Object.assign(result, { [modelField]: patch.model });
  if (patch.apiKey !== undefined && keyField) Object.assign(result, { [keyField]: patch.apiKey });
  if (provider === "ollama" && patch.endpoint !== undefined) result.ollamaEndpoint = patch.endpoint;
  if (provider === "lmstudio" && patch.endpoint !== undefined) result.lmstudioEndpoint = patch.endpoint;
  // Keep the configured base/template. Resolving it here would pin Bedrock or
  // Gemini endpoints to the previous model when only its key/model changes.
  const endpoint = p.connections?.[provider]?.endpoint ?? (provider === "ollama" ? p.ollamaEndpoint : provider === "lmstudio" ? p.lmstudioEndpoint : "");
  result.connections = { ...p.connections, [provider]: { ...providerCredentials(provider, p), endpoint, ...patch } };
  return result;
}

/** Empty endpoints retain native routing for the existing providers (OpenCode mixes protocols). */
export function defaultChatEndpoint(provider: ProviderId, p: ProviderCredentials): string {
  const creds = providerCredentials(provider, p), definition = catalogProvider(provider, p.customProviders);
  if (creds.endpoint) return chatUrl(creds.endpoint, creds.protocol ?? definition?.protocol ?? "chat-completions", creds.model);
  if (["opencode", "gemini", "deepseek", "openai", "anthropic", "openrouter"].includes(provider)) return "";
  return definition?.baseUrl ? chatUrl(definition.baseUrl, definition.protocol, creds.model) : "";
}

export function defaultChatConfig(p: ProviderCredentials): { apiProvider: ProviderId; apiEndpoint: string; apiModel: string } {
  const apiProvider = p.defaultProvider || "ollama";
  return { apiProvider, apiEndpoint: defaultChatEndpoint(apiProvider, p), apiModel: providerCredentials(apiProvider, p).model };
}
