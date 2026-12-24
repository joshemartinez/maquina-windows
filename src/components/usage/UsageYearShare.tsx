import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Download, Loader2, X } from "lucide-react";
import { t, useLanguage } from "../../lib/i18n";
import { compact } from "../../lib/pricing";
import { localDayKey, sourceDisplayName } from "../../lib/usageAnalytics";
import { loadUsageActivity, loadUsageRows } from "../../lib/usageHistory";
import { summarizePeriod } from "../../lib/usageWeekly";
import { cliMonoMarkSvg } from "../ui/CliToolIcon";
import type { UsageActivity, UsageRow } from "../../lib/tauriBridge";
import { formatDay, levelOf, levelThresholds, SOURCE_MARK } from "./UsageCharts";

const YEAR_DAYS = 365;
const W = 1200;
const H = 630;
const LOCALES = { es: "es-ES", en: "en-US", zh: "zh-CN" } as const;

/** The image is always dark: one look wherever it is shared. Same greens as the heatmap's dark theme. */
const INK = "#f4f4f5";
const MUTED = "#a1a1aa";
const FAINT = "#71717a";
const HEAT = ["rgba(255,255,255,0.07)", "rgba(47,191,113,0.30)", "rgba(47,191,113,0.52)", "rgba(47,191,113,0.76)", "#2fbf71"];
/** the series colours of usageCharts.css (dark), for the tool's logo */
const TOOL_INK: Record<string, string> = {
  "claude-code": "#d95926",
  codex: "#199e70",
  opencode: "#9085e9",
  antigravity: "#3987e5",
  mistral: "#c98500",
};

interface YearData {
  from: string;
  to: string;
  byDay: Map<string, number>;
  tokens: number;
  activeDays: number;
  longest: number;
  hours: number;
  topTool: string | null;
  topProject: string | null;
  bestDay: { day: string; tokens: number } | null;
}

function buildYear(rows: UsageRow[], activity: UsageActivity[]): YearData {
  const to = localDayKey(new Date());
  const from = localDayKey(new Date(Date.now() - (YEAR_DAYS - 1) * 86_400_000));
  const byDay = new Map<string, number>();
  for (const r of rows) {
    if (r.day < from) continue;
    byDay.set(r.day, (byDay.get(r.day) ?? 0) + r.input + r.output + r.cache_write);
  }
  // longest run of days with usage
  let longest = 0;
  let run = 0;
  for (let i = YEAR_DAYS - 1; i >= 0; i -= 1) {
    const key = localDayKey(new Date(Date.now() - i * 86_400_000));
    run = (byDay.get(key) ?? 0) > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  const summary = summarizePeriod(activity, from, to);
  const best = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    from,
    to,
    byDay,
    tokens: [...byDay.values()].reduce((a, b) => a + b, 0),
    activeDays: [...byDay.values()].filter((v) => v > 0).length,
    longest,
    hours: summary.hours,
    topTool: summary.topTool?.source ?? null,
    topProject: summary.topProject?.name ?? null,
    bestDay: best ? { day: best[0], tokens: best[1] } : null,
  };
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Cut a text with "…" so it fits `max` pixels */
function fit(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > max) s = s.slice(0, -1);
  return `${s}…`;
}

async function loadSvg(svg: string): Promise<HTMLImageElement | null> {
  const withNs = /xmlns=/.test(svg) ? svg : svg.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(withNs)}`;
  try {
    await img.decode();
    return img;
  } catch {
    return null;
  }
}

async function drawYear(canvas: HTMLCanvasElement, data: YearData, opts: { showProject: boolean; locale: string; weekStartsOn: number }) {
  const scale = 2;
  canvas.width = W * scale;
  canvas.height = H * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  const font = getComputedStyle(document.body).fontFamily || "system-ui, sans-serif";

  // background with a soft green glow
  roundRect(ctx, 0, 0, W, H, 28);
  ctx.save();
  ctx.clip();
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#111614");
  bg.addColorStop(1, "#0b0c0f");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W * 0.88, -40, 0, W * 0.88, -40, 520);
  glow.addColorStop(0, "rgba(47,191,113,0.22)");
  glow.addColorStop(1, "rgba(47,191,113,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // title
  const pad = 64;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = INK;
  ctx.font = `700 44px ${font}`;
  ctx.fillText(t("Mi año con la IA"), pad, 92);
  const month = (day: string) => {
    const [y, m] = day.split("-").map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString(opts.locale, { month: "short", year: "numeric" });
  };
  ctx.fillStyle = MUTED;
  ctx.font = `400 20px ${font}`;
  ctx.fillText(`${month(data.from)} – ${month(data.to)}`, pad, 126);

  // the year in squares: one column per week, one row per weekday
  const [fy, fm, fd] = data.from.split("-").map(Number);
  const cursor = new Date(fy, fm - 1, fd, 12);
  cursor.setDate(cursor.getDate() - ((cursor.getDay() - opts.weekStartsOn + 7) % 7));
  const weeks: string[][] = [];
  while (localDayKey(cursor) <= data.to) {
    const week: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      week.push(localDayKey(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }
    weeks.push(week);
  }
  const step = (W - pad * 2) / weeks.length;
  const cell = Math.floor(step - 4);
  const top = 178;
  const thresholds = levelThresholds([...data.byDay.values()]);
  ctx.font = `500 13px ${font}`;
  ctx.fillStyle = FAINT;
  let lastMonth = -1;
  let lastLabelX = -100;
  weeks.forEach((week, col) => {
    const [y, m] = week[0].split("-").map(Number);
    const x = pad + col * step;
    if (m !== lastMonth && x - lastLabelX > 44 && (col > 0 || week[0].endsWith("-01"))) {
      const label = new Date(y, m - 1, 1).toLocaleDateString(opts.locale, { month: "short" });
      ctx.fillText(label.charAt(0).toUpperCase() + label.slice(1), x, top - 12);
      lastLabelX = x;
    }
    lastMonth = m;
    week.forEach((day, row) => {
      if (day < data.from || day > data.to) return;
      ctx.fillStyle = HEAT[levelOf(data.byDay.get(day) ?? 0, thresholds)];
      roundRect(ctx, x, top + row * step, cell, cell, 4);
      ctx.fill();
    });
    ctx.fillStyle = FAINT;
  });

  // six figures in two rows
  const tiles: { label: string; value: string; tool?: string }[] = [
    { label: t("Tokens"), value: compact(data.tokens) },
    { label: t("Días con IA"), value: `${data.activeDays}` },
    { label: t("Horas con IA"), value: `${data.hours} h` },
    { label: t("Racha más larga"), value: t(data.longest === 1 ? "{n} día" : "{n} días", { n: data.longest }) },
    { label: t("Herramienta favorita"), value: data.topTool ? sourceDisplayName(data.topTool) : "—", tool: data.topTool ?? undefined },
    opts.showProject
      ? { label: t("Proyecto estrella"), value: data.topProject ?? "—" }
      : { label: t("Día récord"), value: data.bestDay ? `${compact(data.bestDay.tokens)} · ${formatDay(data.bestDay.day)}` : "—" },
  ];
  const gap = 16;
  const tileW = (W - pad * 2 - gap * 2) / 3;
  const tileH = 96;
  const tilesTop = top + 7 * step + 34;
  for (let i = 0; i < tiles.length; i += 1) {
    const tile = tiles[i];
    const x = pad + (i % 3) * (tileW + gap);
    const y = tilesTop + Math.floor(i / 3) * (tileH + gap);
    roundRect(ctx, x, y, tileW, tileH, 16);
    ctx.fillStyle = "rgba(255,255,255,0.045)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = MUTED;
    ctx.font = `500 15px ${font}`;
    ctx.fillText(tile.label, x + 20, y + 32);
    let textX = x + 20;
    if (tile.tool) {
      const id = SOURCE_MARK[tile.tool];
      const svg = id ? cliMonoMarkSvg(id, TOOL_INK[tile.tool] ?? INK, 64) : undefined;
      const img = svg ? await loadSvg(svg) : null;
      if (img) {
        ctx.drawImage(img, x + 20, y + 50, 28, 28);
        textX += 38;
      }
    }
    ctx.fillStyle = INK;
    ctx.font = `650 30px ${font}`;
    ctx.fillText(fit(ctx, tile.value, x + tileW - 20 - textX), textX, y + 76);
  }

  ctx.fillStyle = FAINT;
  ctx.font = `500 14px ${font}`;
  ctx.textAlign = "right";
  ctx.fillText(t("Hecho con Maquina"), W - pad, H - 26);
  ctx.textAlign = "left";
  ctx.restore();
}

/** A shareable picture of the last twelve months with AI: the map of squares and six figures. */
export const UsageYearShare: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const lang = useLanguage((s) => s.lang);
  const locale = LOCALES[lang as keyof typeof LOCALES] ?? "es-ES";
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [data, setData] = useState<YearData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showProject, setShowProject] = useState(true);
  const [done, setDone] = useState<"copied" | "saved" | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all([loadUsageRows(YEAR_DAYS), loadUsageActivity(YEAR_DAYS)])
      .then(([rows, activity]) => alive && setData(buildYear(rows, activity)))
      .catch((err) => alive && setError(String(err).replace(/^Error:\s*/, "")));
    return () => {
      alive = false;
    };
  }, []);

  const weekStartsOn = lang === "en" ? 0 : 1;
  const opts = useMemo(() => ({ showProject, locale, weekStartsOn }), [showProject, locale, weekStartsOn]);
  useEffect(() => {
    if (data && canvasRef.current) void drawYear(canvasRef.current, data, opts);
  }, [data, opts]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const blob = useCallback(
    () => new Promise<Blob | null>((resolve) => (canvasRef.current ? canvasRef.current.toBlob(resolve, "image/png") : resolve(null))),
    []
  );

  const flash = (what: "copied" | "saved") => {
    setDone(what);
    window.setTimeout(() => setDone(null), 1800);
  };

  const copy = async () => {
    const png = await blob();
    if (!png) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      flash("copied");
    } catch (err) {
      setError(String(err));
    }
  };

  const save = async () => {
    const png = await blob();
    if (!png) return;
    const url = URL.createObjectURL(png);
    const a = document.createElement("a");
    a.href = url;
    a.download = `maquina-ia-${data?.to ?? localDayKey(new Date())}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    flash("saved");
  };

  const btn = "h-8 inline-flex items-center gap-1.5 rounded-full px-3.5 text-xs font-medium cursor-pointer disabled:opacity-50 disabled:cursor-default";

  return createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center p-6"
      style={{ zIndex: 1090, background: "rgb(0 0 0 / 0.55)" }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      role="dialog"
      aria-modal="true"
      aria-label={t("Imagen de tu año")}
    >
      <div
        className="sheet-enter w-full max-w-[780px] rounded-2xl border p-4 space-y-3 shadow-2xl"
        style={{ background: "var(--background)", color: "var(--foreground)", borderColor: "var(--border)" }}
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-[15px] font-semibold">{t("Imagen de tu año")}</p>
            <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
              {t("Los últimos 12 meses con la IA, listos para compartir.")}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("Cerrar")}
            className="h-7 w-7 rounded-full flex items-center justify-center bg-[var(--secondary)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="relative overflow-hidden rounded-xl" style={{ aspectRatio: `${W} / ${H}`, background: "#0b0c0f" }}>
          <canvas ref={canvasRef} className="h-full w-full" style={{ visibility: data ? "visible" : "hidden" }} />
          {!data && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs" style={{ color: error ? "var(--destructive)" : MUTED }}>
              {error ? error : <Loader2 className="h-5 w-5 animate-spin" />}
              {!error && <span>{t("Leyendo el último año…")}</span>}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="inline-flex items-center gap-2 text-xs cursor-pointer select-none">
            <input type="checkbox" checked={showProject} onChange={(e) => setShowProject(e.target.checked)} className="accent-[var(--tint,#2fbf71)]" />
            {t("Mostrar el proyecto estrella")}
          </label>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void copy()} disabled={!data} className={`${btn} btn-soft`}>
              {done === "copied" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {done === "copied" ? t("Copiada") : t("Copiar imagen")}
            </button>
            <button type="button" onClick={() => void save()} disabled={!data} className={`${btn} menu-row-active`}>
              {done === "saved" ? <Check className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
              {done === "saved" ? t("Guardada en Descargas") : t("Guardar PNG")}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
