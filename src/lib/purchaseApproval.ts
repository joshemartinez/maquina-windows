import type { TeamRequest } from "./team";

export interface PurchasePreview {
  title: string;
  kind: "product" | "service" | "order";
  phase: "purchase" | "checkout" | "card";
  imageUrl: string | null;
  pageUrl: string | null;
  merchant: string;
  total: string | null;
  price: string | null;
  currency: string | null;
  quantity: number | null;
  billing: "monthly" | "annual" | null;
  action: string | null;
  details: string | null;
  card: string | null;
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, limit = 240) => typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : null;

export function purchaseImageUrl(value: unknown): string | null {
  const raw = text(value, 512_001);
  if (!raw || raw.length > 512_000) return null;
  if (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(raw)) return raw;
  try { const url = new URL(raw); return url.protocol === "https:" && !url.username && !url.password && raw.length <= 4096 ? url.href : null; } catch { return null; }
}

export function purchasePreview(req: TeamRequest): PurchasePreview {
  const input = record(req.input), value = record(input.purchase);
  const proposed = text(input.texto, 60_000) ?? text(input.valor, 60_000) ?? text(input.tecla);
  const action = [text(input["acción"]), text(input.elemento), proposed ? `“${proposed}”` : null].filter(Boolean).join(" · ") || null;
  let pageUrl: string | null = null, merchant = "Comercio sin identificar";
  try {
    const url = new URL(String(value.pageUrl ?? input["página"] ?? input.sitio ?? ""));
    if (url.protocol === "https:" && !url.username && !url.password) { pageUrl = url.href; merchant = url.hostname; }
  } catch { /* Legacy or incomplete requests still let the user cancel safely. */ }
  return {
    title: text(value.title) ?? "Pedido en el comercio",
    kind: value.kind === "product" || value.kind === "service" ? value.kind : "order",
    phase: req.tool === "maquina_vault" ? "card" : input.phase === "purchase" ? "purchase" : "checkout",
    imageUrl: purchaseImageUrl(value.imageUrl), pageUrl, merchant,
    total: text(value.total, 100), price: text(value.price, 80), currency: text(value.currency, 3),
    quantity: typeof value.quantity === "number" && Number.isInteger(value.quantity) && value.quantity > 0 ? value.quantity : null,
    billing: value.billing === "monthly" || value.billing === "annual" ? value.billing : null,
    action, details: text(input.pedido_visible, 60_000),
    card: text(input["últimos_dígitos"], 4),
  };
}

export function purchasePrice(preview: PurchasePreview, locale: string): string | null {
  if (preview.total) return preview.total;
  if (!preview.price) return null;
  const raw = preview.price;
  if (preview.currency && /^[A-Z]{3}$/.test(preview.currency) && /^\d+(\.\d+)?$/.test(raw) && raw.replace(".", "").length <= 15) {
    try {
      const base = new Intl.NumberFormat(locale, { style: "currency", currency: preview.currency });
      const digits = Math.max(base.resolvedOptions().maximumFractionDigits ?? 2, raw.split(".")[1]?.length ?? 0);
      return new Intl.NumberFormat(locale, { style: "currency", currency: preview.currency, maximumFractionDigits: Math.min(20, digits) }).format(Number(raw));
    } catch { /* Preserve the observed amount if the currency is unknown. */ }
  }
  return [raw, preview.currency].filter(Boolean).join(" ");
}
