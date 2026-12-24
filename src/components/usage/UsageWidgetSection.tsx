import React, { useState } from "react";
import { Check, Copy, Download, ExternalLink, RotateCcw } from "lucide-react";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { QuotaRing } from "../bots/UsageRings";
import { Group, Row, Block, Toggle, smallButtonClass } from "../settings/settingsUi";
import { USAGE_WIDGET_SOURCES, type UsageWidgetSource } from "../../lib/usageWidget";
import { useSettingsStore } from "../../store/useSettingsStore";
import {
  buildUsageCsv,
  buildUsageMarkdownSummary,
  type QuotaOverviewSummary,
  type UsageAnalyticsResult,
} from "../../lib/usageAnalytics";
import { t } from "../../lib/i18n";

interface Props {
  quotas: QuotaOverviewSummary;
  analytics: UsageAnalyticsResult;
  onResetWindowBounds: () => void;
}

function downloadFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const UsageWidgetSection: React.FC<Props> = ({ quotas, analytics, onResetWindowBounds }) => {
  const showWidget = useSettingsStore((s) => s.showAiUsageWidget);
  const visibleSources = useSettingsStore((s) => s.usageWidgetSources);
  const updatePreferences = useSettingsStore((s) => s.updatePreferences);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const [copied, setCopied] = useState(false);

  const toggleSource = (source: UsageWidgetSource, checked: boolean) => {
    const current = useSettingsStore.getState().usageWidgetSources;
    const next = checked ? [...current, source] : current.filter((item) => item !== source);
    updatePreferences({
      usageWidgetSources: USAGE_WIDGET_SOURCES.map((item) => item.source).filter((item) => next.includes(item)),
    });
  };

  const setAll = (allOn: boolean) => {
    updatePreferences({
      usageWidgetSources: allOn ? USAGE_WIDGET_SOURCES.map((item) => item.source) : [],
    });
  };

  const copySummary = async () => {
    try {
      await navigator.clipboard.writeText(buildUsageMarkdownSummary(quotas, analytics));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  const exportCsv = () => {
    const stamp = new Date().toISOString().slice(0, 10);
    downloadFile(`maquina-uso-ia-${stamp}.csv`, buildUsageCsv(analytics), "text/csv;charset=utf-8");
  };

  const exportJson = () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const payload = JSON.stringify({ generatedAt: new Date().toISOString(), quotas, analytics }, null, 2);
    downloadFile(`maquina-uso-ia-${stamp}.json`, payload, "application/json;charset=utf-8");
  };

  return (
    <div className="space-y-6">
      {/* Live preview of the ring widget */}
      <Group
        title={t("Vista previa del widget")}
        description={t("Así se ven los anillos en la barra de Terminal, Espacios y Bots. Clic izquierdo abre el resumen rápido; clic derecho abre este panel.")}
      >
        <Block>
          <div
            className="rounded-xl border px-4 py-3 flex items-center justify-between gap-3"
            style={{ borderColor: "var(--border)", background: "color-mix(in srgb, var(--foreground) 3%, transparent)" }}
          >
            <div className="flex items-center gap-2 flex-wrap">
              {!showWidget ? (
                <span className="text-xs" style={{ color: "var(--muted-foreground)" }}>
                  {t("El widget está desactivado.")}
                </span>
              ) : visibleSources.length === 0 ? (
                <span className="text-xs" style={{ color: "var(--muted-foreground)" }}>
                  {t("Todos los servicios están ocultos (solo se muestra el botón de configurar).")}
                </span>
              ) : (
                quotas.services
                  .filter((svc) => visibleSources.includes(svc.source))
                  .map((svc) => {
                    const agent = AGENTS.find((a) => a.id === svc.id);
                    return (
                      <div key={svc.source} className="inline-flex items-center gap-1.5" title={svc.name}>
                        <QuotaRing session={svc.session} weekly={svc.weekly} size={36}>
                          {agent && <Logo agent={agent} className="h-3.5 w-3.5" mono />}
                        </QuotaRing>
                      </div>
                    );
                  })
              )}
            </div>
            <span className="text-[10.5px] shrink-0" style={{ color: "var(--muted-foreground)" }}>
              {t("{n} de {total} activos", { n: showWidget ? visibleSources.length : 0, total: USAGE_WIDGET_SOURCES.length })}
            </span>
          </div>
        </Block>
      </Group>

      {/* Master toggle + per-service visibility */}
      <Group
        title={t("Widget de uso de IA")}
        description={t("Elige qué servicios aparecen en Terminal, Espacios y Bots.")}
        actions={
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => setAll(true)} className={smallButtonClass}>
              {t("Mostrar todos")}
            </button>
            <button type="button" onClick={() => setAll(false)} className={smallButtonClass}>
              {t("Ocultar todos")}
            </button>
          </div>
        }
      >
        <Row
          label={t("Mostrar widget de uso de IA")}
          hint={t("Muestra la cuota de uso de tus herramientas de IA.")}
        >
          <Toggle
            label={t("Mostrar widget de uso de IA")}
            checked={showWidget}
            onChange={(checked) => updatePreferences({ showAiUsageWidget: checked })}
          />
        </Row>
        {USAGE_WIDGET_SOURCES.map((item) => {
          const agent = AGENTS.find((a) => a.id === item.id);
          const svc = quotas.services.find((s) => s.source === item.source);
          const hint =
            svc?.highestPct != null
              ? t("Cuota activa detectada ({n} %)", { n: Math.round(svc.highestPct) })
              : t("Sin cuota activa en este momento");
          return (
            <Row
              key={item.source}
              icon={agent ? <Logo agent={agent} className="h-4 w-4 shrink-0" mono /> : undefined}
              label={item.name}
              hint={hint}
            >
              <Toggle
                label={item.name}
                disabled={!showWidget}
                checked={visibleSources.includes(item.source)}
                onChange={(checked) => toggleSource(item.source, checked)}
              />
            </Row>
          );
        })}
      </Group>

      {/* Data, Export & Shortcuts */}
      <Group title={t("Datos y accesos directos")}>
        <Row
          label={t("Resumen para compartir")}
          hint={t("Copia un informe limpio en Markdown con cuotas activas, tokens y top modelos.")}
        >
          <button type="button" onClick={() => void copySummary()} className={smallButtonClass}>
            {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
            {copied ? t("Copiado") : t("Copiar resumen")}
          </button>
        </Row>
        <Row
          label={t("Exportar consumo del periodo")}
          hint={t("Descarga el desglose de modelos y tokens en CSV o JSON.")}
        >
          <button type="button" onClick={exportCsv} className={smallButtonClass}>
            <Download className="w-3 h-3" />
            CSV
          </button>
          <button type="button" onClick={exportJson} className={smallButtonClass}>
            <Download className="w-3 h-3" />
            JSON
          </button>
        </Row>
        <Row
          label={t("Proveedores, claves y herramientas CLI")}
          hint={t("Configura claves de API (OpenRouter, OpenAI, Anthropic…) e instala CLIs.")}
        >
          <button type="button" onClick={() => openSettings("agents")} className={smallButtonClass}>
            {t("Abrir Ajustes → IA")}
            <ExternalLink className="w-3 h-3" />
          </button>
        </Row>
        <Row
          label={t("Posición y tamaño de esta ventana")}
          hint={t("Devuelve la tarjeta de Uso de IA a su tamaño y posición centrada.")}
        >
          <button type="button" onClick={onResetWindowBounds} className={smallButtonClass}>
            <RotateCcw className="w-3 h-3" />
            {t("Restablecer")}
          </button>
        </Row>
      </Group>
    </div>
  );
};
