import React, { useMemo, useState } from "react";
import { Group, Block, Choice } from "../settings/settingsUi";
import { compact, money } from "../../lib/pricing";
import { t } from "../../lib/i18n";
import {
  analyzeUsageRows,
  sourceColor,
  sourceDisplayName,
  type RawChatUsageRow,
  type RawUsageRow,
} from "../../lib/usageAnalytics";
import { priceFor } from "../../lib/pricing";
import { DailyStackedChart, SegmentedBar, SourceMark, formatDay, formatMetric, type DailyMetric } from "./UsageCharts";

interface Props {
  agentRows: RawUsageRow[];
  chatRows: RawChatUsageRow[];
  days: number;
  priceVersion: number;
}

type ChartMetric = DailyMetric;

export const UsageActivitySection: React.FC<Props> = ({ agentRows, chatRows, days, priceVersion }) => {
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [metric, setMetric] = useState<ChartMetric>("tokens");
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const availableSources = useMemo(() => {
    const set = new Set<string>();
    for (const r of agentRows) set.add(r.source);
    if (chatRows.length > 0) set.add("chat-api");
    return [...set].sort();
  }, [agentRows, chatRows]);

  const filteredAnalytics = useMemo(() => {
    void priceVersion;
    const aRows = sourceFilter === "all" ? agentRows : agentRows.filter((r) => r.source === sourceFilter);
    const cRows = sourceFilter === "all" || sourceFilter === "chat-api" ? chatRows : [];
    return analyzeUsageRows(aRows, cRows, days, priceFor);
  }, [agentRows, chatRows, days, sourceFilter, priceVersion]);

  const { totals, dailySeries } = filteredAnalytics;
  const valueOf = (d: (typeof dailySeries)[number]) =>
    metric === "cost" ? d.cost : metric === "messages" ? d.messages : d.total;
  const peakOf = dailySeries.reduce<(typeof dailySeries)[number] | null>((best, d) => (valueOf(d) > (best ? valueOf(best) : 0) ? d : best), null);
  const activeDays = dailySeries.filter((d) => valueOf(d) > 0);
  const avgOf = activeDays.length ? activeDays.reduce((a, d) => a + valueOf(d), 0) / activeDays.length : 0;

  const inspected =
    dailySeries.find((d) => d.day === selectedDay) ??
    [...dailySeries].reverse().find((d) => valueOf(d) > 0) ??
    dailySeries[dailySeries.length - 1];

  const nonZeroDays = [...dailySeries].filter((d) => d.total > 0 || d.messages > 0).reverse();

  // what the models processed, split by kind of token (block order = legend order)
  const kinds = [
    { key: "cache-read", label: t("Caché leída"), value: totals.cacheRead, color: "var(--usage-kind-cache-read)" },
    { key: "input", label: t("Entrada nueva"), value: totals.input, color: "var(--usage-kind-input)" },
    { key: "cache-write", label: t("Caché escrita"), value: totals.cacheWrite, color: "var(--usage-kind-cache-write)" },
    { key: "output", label: t("Salida (generado)"), value: totals.output, color: "var(--usage-kind-output)", ink: "var(--usage-kind-output-ink)" },
  ];

  return (
    <div className="space-y-6">
      {/* Filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSourceFilter("all")}
            className={`h-7 px-3 rounded-full text-[11px] font-medium cursor-pointer transition-colors ${
              sourceFilter === "all" ? "menu-row-active" : "btn-soft"
            }`}
          >
            {t("Todas")}
          </button>
          {availableSources.map((src) => (
            <button
              key={src}
              type="button"
              onClick={() => setSourceFilter(src)}
              className={`h-7 px-3 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                sourceFilter === src ? "menu-row-active" : "btn-soft"
              }`}
            >
              <SourceMark source={src} />
              {sourceDisplayName(src)}
            </button>
          ))}
        </div>

        <Choice<ChartMetric>
          value={metric}
          onChange={setMetric}
          options={[
            { value: "tokens", label: t("Tokens") },
            { value: "cost", label: t("Coste") },
            { value: "messages", label: t("Mensajes") },
          ]}
        />
      </div>

      {/* Main daily bar chart */}
      <Group
        title={t("Evolución diaria")}
        description={
          peakOf
            ? t("Pico: {day} ({value}) · Media de los días activos: {avg}", {
                day: formatDay(peakOf.day),
                value: formatMetric(metric, valueOf(peakOf)),
                avg: formatMetric(metric, avgOf),
              })
            : t("Actividad día a día en el periodo seleccionado.")
        }
      >
        <Block className="space-y-4">
          {nonZeroDays.length === 0 ? (
            <p className="py-8 text-center text-xs" style={{ color: "var(--muted-foreground)" }}>
              {t("Sin actividad para este filtro en el periodo seleccionado.")}
            </p>
          ) : (
            <>
              <DailyStackedChart series={dailySeries} metric={metric} height={190} selectedDay={inspected?.day ?? null} onSelect={setSelectedDay} />

              {inspected && (
                <div
                  className="rounded-xl border px-3.5 py-2.5 grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs"
                  style={{ borderColor: "var(--border)", background: "color-mix(in srgb, var(--foreground) 3%, transparent)" }}
                >
                  <div>
                    <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Día")}</p>
                    <p className="font-semibold tabular-nums">{formatDay(inspected.day)}</p>
                  </div>
                  <div>
                    <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Entrada nueva")}</p>
                    <p className="font-mono tabular-nums">{compact(inspected.input)}</p>
                  </div>
                  <div>
                    <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Salida")}</p>
                    <p className="font-mono tabular-nums">{compact(inspected.output)}</p>
                  </div>
                  <div>
                    <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Caché leída")}</p>
                    <p className="font-mono tabular-nums">{compact(inspected.cacheRead)}</p>
                  </div>
                  <div>
                    <p className="text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>{t("Coste / Mensajes")}</p>
                    <p className="font-mono tabular-nums">
                      {inspected.cost > 0 ? money(inspected.cost) : "—"} · {inspected.messages}
                    </p>
                  </div>
                </div>
              )}
            </>
          )}
        </Block>
      </Group>

      {/* Cache Efficiency Card */}
      <Group
        title={t("Composición de tokens y caché")}
        description={t("Cuánta información se reutilizó desde caché frente a tokens nuevos y generados.")}
      >
        <Block className="space-y-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium">{t("Aprovechamiento de caché")}</span>
            <span className="text-sm font-semibold tabular-nums">
              {`${Math.round(totals.cacheHitRatio * 100)} %`}
            </span>
          </div>
          <SegmentedBar parts={kinds} format={(n) => `${compact(n)} tokens`} ariaLabel={t("Composición de tokens y caché")} />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            {kinds.map((item) => (
              <div key={item.label} className="rounded-lg border px-2.5 py-2" style={{ borderColor: "var(--border)" }}>
                <p className="flex items-center gap-1.5 text-[10.5px]" style={{ color: "var(--muted-foreground)" }}>
                  <span className="h-2 w-2 rounded-[2px] shrink-0" style={{ background: item.color }} />
                  <span className="truncate">{item.label}</span>
                </p>
                <p className="font-mono font-semibold tabular-nums mt-0.5">{compact(item.value)}</p>
              </div>
            ))}
          </div>
        </Block>
      </Group>

      {/* Daily breakdown table */}
      {nonZeroDays.length > 0 && (
        <Group title={t("Desglose por día")}>
          <Block className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                  <th className="text-left font-normal pb-2 pr-3">{t("Fecha")}</th>
                  <th className="text-right font-normal pb-2 px-2">{t("Entrada")}</th>
                  <th className="text-right font-normal pb-2 px-2">{t("Salida")}</th>
                  <th className="text-right font-normal pb-2 px-2">{t("Caché")}</th>
                  <th className="text-right font-normal pb-2 px-2">{t("Mensajes")}</th>
                  <th className="text-right font-normal pb-2 pl-2">{t("Coste")}</th>
                </tr>
              </thead>
              <tbody>
                {nonZeroDays.map((d) => (
                  <tr
                    key={d.day}
                    className="border-t font-mono tabular-nums"
                    style={{ borderColor: "var(--border)" }}
                  >
                    <td className="py-2 pr-3">{d.day}</td>
                    <td className="py-2 px-2 text-right">{compact(d.input)}</td>
                    <td className="py-2 px-2 text-right">{compact(d.output)}</td>
                    <td className="py-2 px-2 text-right" style={{ color: "var(--muted-foreground)" }}>{compact(d.cacheRead)}</td>
                    <td className="py-2 px-2 text-right" style={{ color: "var(--muted-foreground)" }}>{d.messages.toLocaleString()}</td>
                    <td className="py-2 pl-2 text-right font-medium">{d.cost > 0 ? money(d.cost) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Block>
        </Group>
      )}
    </div>
  );
};
