export const WORKSPACE_ICON_COLORS = ["#22a99a", "#e3814f", "#5b8def", "#8b7cf6", "#3fae6a", "#d9649a"];

/** Undefined keeps the original automatic colour; null explicitly removes it. */
export function normalizeWorkspaceIconColor(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || !/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value.trim())) return undefined;
  const hex = value.trim().slice(1).toLowerCase();
  return "#" + (hex.length === 3 ? [...hex].map(char => char + char).join("") : hex);
}

export function workspaceIconColor(id: string, saved?: string | null): string | null {
  const color = normalizeWorkspaceIconColor(saved);
  if (color !== undefined) return color;
  const hash = [...id].reduce((value, char) => (value * 31 + char.charCodeAt(0)) >>> 0, 0);
  return WORKSPACE_ICON_COLORS[hash % WORKSPACE_ICON_COLORS.length];
}

/** Arbitrary light colours need dark ink, including white and yellow. */
export function workspaceIconForeground(color: string | null): string {
  if (!color) return "var(--foreground)";
  const luminance = [1, 3, 5].map(offset => {
    const channel = parseInt(color.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  return luminance > 0.179 ? "#000000" : "#ffffff";
}
