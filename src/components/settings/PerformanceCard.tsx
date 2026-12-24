import React, { useEffect, useState } from "react";
import { appResourceUsage, type AppResourceUsage, type ResourceGroup } from "../../lib/tauriBridge";
import { useViewStore } from "../../store/useViewStore";
import { t } from "../../lib/i18n";

type PageStats = { heap?: number; elements: number; terminals: number; visibleTerminals: number; webgl: number };

/** What the WebView itself holds: JS memory, page size and live terminals. */
function pageStats(): PageStats {
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  const terminals = Array.from(document.querySelectorAll<HTMLElement>(".xterm"));
  return {
    heap: memory?.usedJSHeapSize,
    elements: document.getElementsByTagName("*").length,
    terminals: terminals.length,
    visibleTerminals: terminals.filter((el) => el.checkVisibility()).length,
    webgl: terminals.filter((el) => el.querySelector("canvas")).length,
  };
}

const formatBytes = (bytes?: number) =>
  bytes === undefined ? "—" : bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;

const Row: React.FC<{ label: string; hint: string; group?: ResourceGroup }> = ({ label, hint, group }) => (
  <tr className="border-t" style={{ borderColor: "var(--border)" }}>
    <td className="py-1.5 pr-2">
      {label}
      <span className="block text-[11px]" style={{ color: "var(--muted-foreground)" }}>{hint}</span>
    </td>
    <td className="py-1.5 text-right tabular-nums">{group ? `${group.cpu.toFixed(1)} %` : "—"}</td>
    <td className="py-1.5 text-right tabular-nums">{formatBytes(group?.memory)}</td>
    <td className="py-1.5 text-right tabular-nums">{group?.processes ?? "—"}</td>
  </tr>
);

/** Live CPU and memory of the app by owner. Polls only while it is on screen. */
export const PerformanceCard: React.FC = () => {
  const view = useViewStore((s) => s.view);
  const [usage, setUsage] = useState<AppResourceUsage | null>(null);
  const [page, setPage] = useState<PageStats>(pageStats);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const refresh = () => {
      setPage(pageStats());
      appResourceUsage()
        .then((value) => { if (alive) { setUsage(value); setError(""); } })
        .catch((err) => { if (alive) setError(String(err)); });
    };
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const total = usage && [usage.ui, usage.spaces, usage.terminal].reduce((sum, g) => ({ cpu: sum.cpu + g.cpu, memory: sum.memory + g.memory, processes: sum.processes + g.processes }), { cpu: 0, memory: 0, processes: 0 });
  const modeLabel = view === "terminal" ? t("Terminal") : view === "bots" ? t("Bots") : t("Espacios");

  return (
    <div className="space-y-3 text-xs">
      <p style={{ color: "var(--muted-foreground)" }}>
        {t("Modo actual: {mode}. Cambia de modo y vuelve aquí para comparar.", { mode: modeLabel })}
      </p>
      {!usage && !error && <p style={{ color: "var(--muted-foreground)" }}>{t("La medición de procesos solo está disponible en la app de escritorio.")}</p>}
      {error && <p role="alert" style={{ color: "var(--destructive)" }}>{error}</p>}
      <table className="w-full">
        <thead>
          <tr style={{ color: "var(--muted-foreground)" }}>
            <th className="text-left font-normal pb-1">{t("Grupo")}</th>
            <th className="text-right font-normal pb-1">CPU</th>
            <th className="text-right font-normal pb-1">RAM</th>
            <th className="text-right font-normal pb-1">{t("Procesos")}</th>
          </tr>
        </thead>
        <tbody>
          <Row label={t("Interfaz")} hint={t("Ventana de Maquina y WebView2")} group={usage?.ui} />
          <Row label={t("Procesos de Espacios")} hint={t("Terminales del pizarrón, agentes y herramientas")} group={usage?.spaces} />
          <Row label={t("Procesos de Terminal")} hint={t("Sesiones del modo Terminal en segundo plano")} group={usage?.terminal} />
          <Row label={t("Total")} hint={t("CPU en % de todo el equipo")} group={total ?? undefined} />
        </tbody>
      </table>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1 tabular-nums">
        <span style={{ color: "var(--muted-foreground)" }}>{t("Memoria JS de la interfaz")}</span><span className="text-right">{formatBytes(page.heap)}</span>
        <span style={{ color: "var(--muted-foreground)" }}>{t("Elementos en la página")}</span><span className="text-right">{page.elements.toLocaleString()}</span>
        <span style={{ color: "var(--muted-foreground)" }}>{t("Terminales abiertas (visibles)")}</span><span className="text-right">{page.terminals} ({page.visibleTerminals})</span>
        <span style={{ color: "var(--muted-foreground)" }}>{t("Terminales con WebGL")}</span><span className="text-right">{page.webgl}</span>
      </div>
    </div>
  );
};
