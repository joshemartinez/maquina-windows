// Núcleo del catálogo sin las listas completas de modelos: el frontend solo usa el primero como
// placeholder de Ajustes (las listas completas viven en el binario de Rust y en las llamadas en
// vivo a /models de cada proveedor). Así ~500 KB de nombres de modelos no entran al bundle.
import snapshot from "../data/provider-core.json" with { type: "json" };

export type ProviderId = string;
export type ApiProtocol = "chat-completions" | "messages" | "responses" | "generate-content" | "cohere" | "bedrock" | "vertex" | "azure" | "opencode" | "compatible-endpoint";
export interface ProviderDefinition {
  id: string; name: string; protocol: ApiProtocol; baseUrl: string; docsUrl: string;
  keyEnv: string[]; icon: string; models: { id: string; name: string }[]; logoSource?: string;
}
export interface ProviderConnection { apiKey: string; model: string; endpoint: string; protocol?: ApiProtocol }
export const BUILTIN_PROVIDERS = snapshot as ProviderDefinition[];
const byId = new Map(BUILTIN_PROVIDERS.map(provider => [provider.id, provider]));
export const API_PROTOCOLS: ApiProtocol[] = ["chat-completions", "messages", "responses", "generate-content", "cohere", "bedrock", "vertex", "azure", "opencode", "compatible-endpoint"];
export function catalogProvider(id: string, custom: ProviderDefinition[] = []) { return byId.get(id) ?? custom.find(item => item.id === id); }

export function chatUrl(base: string, protocol: ApiProtocol, model = ""): string {
  const url = base.trim().replace(/\/+$/, "");
  if (!url) return "";
  if (url.includes("{model}")) return url.replaceAll("{model}", encodeURIComponent(model));
  const [, rawPath, suffix = ""] = url.match(/^([^?#]*)([?#].*)?$/)!;
  const path = rawPath.replace(/\/+$/, "");
  if (/\/(chat\/completions|messages|responses|converse)$/.test(path) || /:generateContent$/.test(path)) return url;
  if (protocol === "cohere" && /\/chat$/.test(path)) return url;
  const append = (tail: string) => `${path}${tail}${suffix}`;
  switch (protocol) {
    case "messages": return append("/messages");
    case "responses": return append("/responses");
    case "generate-content": case "vertex": return append(`/models/${encodeURIComponent(model)}:generateContent`);
    case "bedrock": return append(`/model/${encodeURIComponent(model)}/converse`);
    case "cohere": return append("/chat");
    default: return append("/chat/completions");
  }
}

export function validProviderEndpoint(raw: string): boolean {
  try { const url = new URL(raw.replaceAll("{model}", "model")); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
}

export function normalizeConnections(value: unknown): Record<string, ProviderConnection> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([id, input]) => {
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(id) || !input || typeof input !== "object") return [];
    const row = input as Partial<ProviderConnection>;
    return [[id, { apiKey: typeof row.apiKey === "string" ? row.apiKey : "", model: typeof row.model === "string" ? row.model : "",
      endpoint: typeof row.endpoint === "string" ? row.endpoint : "", ...(API_PROTOCOLS.includes(row.protocol!) ? { protocol: row.protocol } : {}) }]];
  }));
}

export function normalizeCustomProviders(value: unknown): ProviderDefinition[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((row: Partial<ProviderDefinition>) => {
    if (!row || typeof row.id !== "string" || !/^custom-provider-[a-z0-9-]+$/.test(row.id) || seen.has(row.id) || typeof row.name !== "string" || !row.name.trim()) return [];
    seen.add(row.id);
    return [{ id: row.id, name: row.name.slice(0, 100), protocol: API_PROTOCOLS.includes(row.protocol!) ? row.protocol! : "chat-completions",
      baseUrl: typeof row.baseUrl === "string" ? row.baseUrl : "", docsUrl: "", keyEnv: ["API_KEY"],
      icon: typeof row.icon === "string" && row.icon.startsWith("data:image/svg+xml;") && row.icon.length < 200000 ? row.icon : "", models: [] }];
  });
}
