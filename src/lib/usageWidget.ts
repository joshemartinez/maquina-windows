export const USAGE_WIDGET_SOURCES = [
  { source: "claude-code", id: "claude", name: "Claude Code" },
  { source: "codex", id: "codex", name: "Codex" },
  { source: "opencode", id: "opencode", name: "OpenCode" },
  { source: "antigravity", id: "antigravity", name: "Antigravity" },
  { source: "mistral", id: "mistral", name: "Mistral Vibe" },
] as const;
export type UsageWidgetSource = typeof USAGE_WIDGET_SOURCES[number]["source"];

/** Missing preferences keep the existing widget; [] explicitly hides all rings. */
export function usageWidgetSourcesOf(value: unknown): UsageWidgetSource[] {
  return USAGE_WIDGET_SOURCES.map(item => item.source).filter(source => !Array.isArray(value) || value.includes(source));
}
