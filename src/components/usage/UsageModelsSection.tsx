import React, { useMemo, useState } from "react";
import { Pencil, RotateCcw, Search, X } from "lucide-react";
import { Group, Block, Choice, inputClass, inputStyle, smallButtonClass } from "../settings/settingsUi";
import { compact, money, priceFor, setPrice, type Price } from "../../lib/pricing";
import { t } from "../../lib/i18n";
import { SourceMark } from "./UsageCharts";
import {
  sourceColor,
  sourceDisplayName,
  type ModelSummary,
  type UsageAnalyticsResult,
} from "../../lib/usageAnalytics";

interface Props {
  analytics: UsageAnalyticsResult;
  loading: boolean;
  onPricesChanged: () => void;
}

type SortKey = "tokens" | "cost" | "output" | "messages";

const InlinePriceEditor: React.FC<{ model: string; onDone: () => void }> = ({ model, onDone }) => {
  const current = priceFor(model);
  const [v, setV] = useState({
    input: String(current?.input ?? ""),
    output: String(current?.output ?? ""),
    cacheRead: String(current?.cacheRead ?? ""),
    cacheWrite: String(current?.cacheWrite ?? ""),
  });

  const field = (k: keyof typeof v, label: string) => (
    <label className="flex flex-col gap-1 text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
      {label}
      <input
        value={v[k]}
        inputMode="decimal"
        placeholder="0"
        onChange={(e) => setV({ ...v, [k]: e.target.value })}
        style={inputStyle}
        className={`${inputClass} w-24 font-mono tabular-nums`}
      />
    </label>
  );

  return (
    <form
      className="flex flex-wrap items-end gap-2.5 border-t px-4 py-3"
      style={{ borderColor: "var(--border)", background: "color-mix(in srgb, var(--foreground) 3%, transparent)" }}
      onSubmit={(e) => {
        e.preventDefault();
        const num = (s: string) => {
          const parsed = Number(s.replace(",", "."));
          return Number.isFinite(parsed) && s.trim() !== "" ? Math.max(0, parsed) : 0;
        };
        const price: Price = {
          input: num(v.input),
          output: num(v.output),
          cacheRead: num(v.cacheRead),
          cacheWrite: num(v.cacheWrite),
        };
        setPrice(model, price.input || price.output || price.cacheRead || price.cacheWrite ? price : null);
        onDone();
      }}
    >
      {field("input", t("Entrada $/M"))}
      {field("output", t("Salida $/M"))}
      {field("cacheRead", t("Caché lect. $/M"))}
      {field("cacheWrite", t("Caché escr. $/M"))}
      <div className="flex items-center gap-1.5 ml-auto">
        <button type="submit" className="btn-tint h-7 px-3 rounded-full text-[11px] font-medium cursor-pointer">
          {t("Guardar")}
        </button>
        <button
          type="button"
          onClick={() => {
            setPrice(model, null);
            onDone();
          }}
          className={smallButtonClass}
          title={t("Volver al precio predeterminado")}
        >
          <RotateCcw className="w-3 h-3" />
          {t("Restablecer")}
        </button>
        <button type="button" onClick={onDone} className={smallButtonClass}>
          {t("Cancelar")}
        </button>
      </div>
    </form>
  );
};

export const UsageModelsSection: React.FC<Props> = ({ analytics, loading, onPricesChanged }) => {
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<SortKey>("tokens");
  const [editing, setEditing] = useState<string | null>(null);

  const sources = useMemo(() => [...new Set(analytics.byModel.map((m) => m.source))].sort(), [analytics.byModel]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = analytics.byModel.filter((m) => {
      if (sourceFilter !== "all" && m.source !== sourceFilter) return false;
      if (!q) return true;
      return m.model.toLowerCase().includes(q) || sourceDisplayName(m.source).toLowerCase().includes(q);
    });
    return [...list].sort((a, b) => {
      if (sortBy === "cost") return (b.effectiveCost ?? -1) - (a.effectiveCost ?? -1);
      if (sortBy === "output") return b.output - a.output;
      if (sortBy === "messages") return b.messages - a.messages;
      return b.total - a.total;
    });
  }, [analytics.byModel, query, sourceFilter, sortBy]);

  const maxTokens = Math.max(1, ...filtered.map((m) => m.total));

  const renderCostBadge = (m: ModelSummary) => {
    if (m.effectiveCost === null) {
      return (
        <span
          className="rounded-full px-2 py-0.5 text-[10.5px]"
          style={{ background: "var(--secondary)", color: "var(--muted-foreground)" }}
        >
          {t("sin precio")}
        </span>
      );
    }
    return (
      <span className="font-mono text-xs font-semibold tabular-nums inline-flex items-center gap-1.5">
        {money(m.effectiveCost)}
        {m.knownCost !== null && (
          <span
            className="rounded-full px-1.5 py-0.5 text-[9.5px] font-sans font-medium"
            style={{
              background: "color-mix(in srgb, var(--terminal-ansi-green, #22c55e) 15%, transparent)",
              color: "var(--terminal-ansi-green, #22c55e)",
            }}
          >
            {t("real")}
          </span>
        )}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Summary cards */}
      <div className="grid grid-cols-3 gap-2.5">
        <div className="settings-card rounded-xl px-3.5 py-3">
          <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>{t("Coste total del periodo")}</p>
          <p className="font-mono text-lg font-semibold tabular-nums mt-0.5">
            {analytics.totals.cost > 0 ? money(analytics.totals.cost) : "—"}
          </p>
        </div>
        <div className="settings-card rounded-xl px-3.5 py-3">
          <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>{t("Modelos usados")}</p>
          <p className="font-mono text-lg font-semibold tabular-nums mt-0.5">{analytics.byModel.length}</p>
        </div>
        <div className="settings-card rounded-xl px-3.5 py-3">
          <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>{t("Sin tarifa configurada")}</p>
          <p className="font-mono text-lg font-semibold tabular-nums mt-0.5">{analytics.totals.unpricedModels.length}</p>
        </div>
      </div>

      {/* Filter & sort controls */}
      <div className="flex flex-wrap items-center gap-2">
        <label
          className="flex items-center gap-2 h-8 px-2.5 rounded-lg flex-1 min-w-[180px]"
          style={{ backgroundColor: "color-mix(in srgb, var(--foreground) 6%, transparent)" }}
        >
          <Search className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--muted-foreground)" }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("Filtrar por modelo o herramienta…")}
            aria-label={t("Filtrar por modelo o herramienta…")}
            className="flex-1 min-w-0 bg-transparent text-xs focus:outline-none"
          />
          {query && (
            <button type="button" onClick={() => setQuery("")} className="cursor-pointer" style={{ color: "var(--muted-foreground)" }}>
              <X className="w-3 h-3" />
            </button>
          )}
        </label>

        <Choice<SortKey>
          value={sortBy}
          onChange={setSortBy}
          options={[
            { value: "tokens", label: t("Tokens") },
            { value: "cost", label: t("Coste") },
            { value: "output", label: t("Salida") },
            { value: "messages", label: t("Mensajes") },
          ]}
        />
      </div>

      {sources.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSourceFilter("all")}
            className={`h-6 px-2.5 rounded-full text-[11px] font-medium cursor-pointer ${
              sourceFilter === "all" ? "menu-row-active" : "btn-soft"
            }`}
          >
            {t("Todas")}
          </button>
          {sources.map((src) => (
            <button
              key={src}
              type="button"
              onClick={() => setSourceFilter(src)}
              className={`h-6 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer ${
                sourceFilter === src ? "menu-row-active" : "btn-soft"
              }`}
            >
              <SourceMark source={src} />
              {sourceDisplayName(src)}
            </button>
          ))}
        </div>
      )}

      {/* Models list */}
      <Group
        title={t("Por agente y modelo")}
        description={t("Pulsa el lápiz en cualquier modelo para ajustar su precio por millón de tokens.")}
      >
        {filtered.length === 0 ? (
          <Block>
            <p className="py-6 text-center text-xs" style={{ color: "var(--muted-foreground)" }}>
              {loading
                ? t("Leyendo registros…")
                : analytics.byModel.length === 0
                  ? t("Sin consumo en este periodo. Se leen los registros de Claude Code (~/.claude), Codex (~/.codex) y OpenCode, y el chat IA con API de Maquina.")
                  : t("Ningún modelo coincide con tu filtro.")}
            </p>
          </Block>
        ) : (
          filtered.map((m) => (
            <div key={m.key} style={{ borderColor: "var(--border)" }}>
              <div className="px-4 py-3 space-y-2">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <SourceMark source={m.source} />
                      <span className="text-xs font-medium shrink-0">{sourceDisplayName(m.source)}</span>
                      <span className="font-mono text-xs truncate" style={{ color: "var(--muted-foreground)" }}>
                        · {m.model}
                      </span>
                    </div>
                    <p className="mt-1 font-mono text-[11px] tabular-nums" style={{ color: "var(--muted-foreground)" }}>
                      {`${compact(m.input)} ${t("entrada")} · ${compact(m.output)} ${t("salida")}${m.cacheRead ? ` · ${compact(m.cacheRead)} ${t("caché")}` : ""}${m.cacheWrite ? ` · ${compact(m.cacheWrite)} ${t("caché escr.")}` : ""} · ${m.messages.toLocaleString()} ${t("mensajes")}`}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {renderCostBadge(m)}
                    <button
                      type="button"
                      onClick={() => setEditing(editing === m.key ? null : m.key)}
                      title={t("Fijar el precio por millón de tokens de este modelo")}
                      aria-label={t("Fijar el precio por millón de tokens de este modelo")}
                      className="h-7 w-7 rounded-lg inline-flex items-center justify-center hover:bg-[var(--secondary)] cursor-pointer"
                      style={{ color: editing === m.key ? "var(--tint)" : "var(--muted-foreground)" }}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                <div className="h-1.5 w-full rounded-full overflow-hidden" style={{ background: "var(--secondary)" }}>
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.max(2, (m.total / maxTokens) * 100)}%`,
                      background: sourceColor(m.source),
                    }}
                  />
                </div>
              </div>
              {editing === m.key && (
                <InlinePriceEditor
                  model={m.model}
                  onDone={() => {
                    setEditing(null);
                    onPricesChanged();
                  }}
                />
              )}
            </div>
          ))
        )}
      </Group>

      <p className="text-[11px] leading-relaxed px-1" style={{ color: "var(--muted-foreground)" }}>
        {t("Los tokens vienen tal cual de los registros que guardan los propios agentes; OpenCode informa además su coste real. Para los demás, el coste es una estimación con los precios por millón de tokens que tú pongas (los modelos nuevos no traen precio de fábrica); una suscripción como Claude Max no cobra por token. OpenCode anota su consumo del periodo entero en el día de hoy.")}
      </p>
    </div>
  );
};
