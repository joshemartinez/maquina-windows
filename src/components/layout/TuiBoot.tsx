import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getVersion } from "@tauri-apps/api/app";
import { version as previewVersion } from "../../../package.json";
import { t } from "../../lib/i18n";
import { isTauriEnvironment, systemStats } from "../../lib/tauriBridge";
import { useViewStore } from "../../store/useViewStore";

// The mark from public/logo.png, sampled on a grid of 47 × 27 character cells.
const LOGO = [
  "      0000000000000         0000000000000",
  "     00000000000000         00000000000000",
  "   0000000000000000         0000000000000000",
  " 000000000000000000         000000000000000000",
  "0000000000000000000         0000000000000000000",
  "000000000000000000           000000000000000000",
  "000000000000000000           000000000000000000",
  "0000000000000                     0000000000000",
  "000000000000                       000000000000",
  "00000000000                         00000000000",
  "00000000000                         00000000000",
  "000000000000                       000000000000",
  "0000000000000                     0000000000000",
  "0000000000000                     0000000000000",
  "0000000000000                     0000000000000",
  "000000000000                       000000000000",
  "00000000000                         00000000000",
  "00000000000                         00000000000",
  "000000000000                       000000000000",
  "0000000000000                     0000000000000",
  "000000000000000                 000000000000000",
  "000000000000000000           000000000000000000",
  "0000000000000000000         0000000000000000000",
  " 000000000000000000         000000000000000000",
  "   0000000000000000         0000000000000000",
  "     00000000000000         00000000000000",
  "      0000000000000         0000000000000",
];

const START_SPLIT = 4400;
const SHOW_LOGO = 5100;
const START_LOG = 5700;
const FADE_START = 9700;
const DURATION = 10000;
const FADE_DURATION = 260;
const LOAD_STEPS = [605, 735, 825, 995, 1125, 1350, 1470, 1610, 1790, 1950, 2080, 2265, 2430, 2570, 2665, 2780, 2855, 3030, 3150, 3300];

function drawLogo(elapsed: number): string {
  const line = Math.floor(elapsed / 20);
  return LOGO.map((text, index) => {
    if (index < line) return text;
    if (index > line || elapsed < 0) return "";
    return text.slice(0, Math.ceil((elapsed % 20) * text.length / 20)) + "█";
  }).join("\n");
}

export function TuiBoot() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [finished, setFinished] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [skipped, setSkipped] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [version, setVersion] = useState(previewVersion);
  const [cpu, setCpu] = useState(navigator.hardwareConcurrency || null);
  const views = useViewStore((s) => s.availableViews);

  useLayoutEffect(() => {
    const panel = dialog.current;
    if (finished || !panel) return;
    panel.showModal();
    const skipOnKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      setSkipped(true);
    };
    window.addEventListener("keydown", skipOnKey, true);
    window.dispatchEvent(new Event("maquina:overlay-layout"));
    return () => {
      window.removeEventListener("keydown", skipOnKey, true);
      if (panel.open) panel.close();
      window.dispatchEvent(new Event("maquina:overlay-layout"));
    };
  }, [finished]);

  useEffect(() => {
    if (finished || !isTauriEnvironment()) return;
    let active = true;
    void getVersion().then((value) => {
      if (active) setVersion(value);
    }).catch(() => {});
    void systemStats().then((stats) => {
      if (active && stats.cores.length) setCpu(stats.cores.length);
    }).catch(() => {});
    return () => { active = false; };
  }, [finished]);

  useEffect(() => {
    if (finished) return;
    if (skipped) {
      const finish = window.setTimeout(() => setFinished(true), FADE_DURATION);
      return () => window.clearTimeout(finish);
    }
    const start = performance.now();
    const tick = window.setInterval(() => setElapsed(performance.now() - start), 30);
    const finish = window.setTimeout(() => setFinished(true), DURATION);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(finish);
    };
  }, [finished, skipped]);

  if (finished) return null;

  const phase = elapsed < 4200 ? "load"
    : elapsed < START_SPLIT ? "line"
      : elapsed < SHOW_LOGO ? "split" : "terminal";
  const fading = skipped || elapsed >= FADE_START;
  const progress = LOAD_STEPS.filter((step) => elapsed >= step).length;
  const status = progress < 4 ? t("Inicializando Maquina")
    : progress < 8 ? t("Leyendo preferencias")
      : progress < 12 ? t("Preparando el espacio de trabajo")
        : progress < 16 ? t("Montando la interfaz")
          : progress < 20 ? t("Cargando TUI") : t("Listo");
  const lines: [number, string][] = [
    [0, "MAQUINA / TUI  v" + version],
    [140, ""],
    [220, t("Maquina kernel iniciando")],
    [430, cpu ? t("CPU: {n} procesadores lógicos", { n: cpu }) : t("CPU: información no disponible")],
    [650, t("Preferencias de interfaz") + "  [ OK ]"],
    [890, t("Fuente Departure Mono")],
    [1120, t("Restaurando espacio de trabajo")],
    [1370, t("Terminal") + "  " + (views.includes("terminal") ? "[ OK ]" : t("[ OMITIDA ]"))],
    [1610, t("Espacios") + "  " + (views.includes("workspace") ? "[ OK ]" : t("[ OMITIDA ]"))],
    [1850, t("Bots") + "  " + (views.includes("bots") ? "[ OK ]" : t("[ OMITIDA ]"))],
    [2150, ""],
    [2310, t("Tema de interfaz") + "  TUI"],
    [2590, t("Sesión de Maquina preparada")],
    [3000, ""],
    [3240, t("Abriendo Maquina")],
  ];
  const log = lines
    .filter(([time]) => elapsed >= START_LOG + time)
    .map(([time, line]) => {
      const stamp = "[" + (time / 1000).toFixed(3).padStart(7) + "] ";
      const text = time && line ? stamp + line : line;
      return text.slice(0, Math.floor((elapsed - START_LOG - time) / 3) + 1);
    }).join("\n");

  return createPortal(
    <dialog
      ref={dialog}
      className="tui-boot"
      data-phase={phase}
      data-fading={fading ? "" : undefined}
      data-native-overlay="cover"
      data-no-i18n=""
      aria-label={t("Arranque visual de Maquina")}
      onClick={() => setSkipped(true)}
      onCancel={(event) => { event.preventDefault(); setSkipped(true); }}
    >
      {phase === "load" && (
        <div className="tui-boot-loader">
          <div>{status}<span className="tui-cursor" aria-hidden="true">_</span></div>
          <div className="tui-boot-bar" role="progressbar" aria-label={status} aria-valuenow={progress * 5}>
            {LOAD_STEPS.map((step, index) => <span key={step} data-filled={index < progress ? "" : undefined} />)}
          </div>
          <div className="tui-boot-percent">{t("{n}% completado", { n: progress * 5 })}</div>
          <div className="tui-boot-brand">MAQUINA / TUI v{version}<br />MAQUINA {new Date().getFullYear()}</div>
        </div>
      )}
      {phase === "line" && <div className="tui-boot-line" />}
      {(phase === "split" || phase === "terminal") && (
        <>
          <div className="tui-boot-terminal" aria-hidden="true">
            <pre className="tui-boot-logo">{drawLogo(elapsed - SHOW_LOGO)}</pre>
            <pre className="tui-boot-log">{log}<span className="tui-cursor">_</span></pre>
          </div>
          <div className="tui-boot-footer">
            <button type="button">{t("Saltar")}</button>
            <span>{t("Clic o cualquier tecla")}</span>
          </div>
          {phase === "split" && <><div className="tui-boot-line" data-side="left" /><div className="tui-boot-line" data-side="right" /></>}
        </>
      )}
    </dialog>,
    document.body,
  );
}
