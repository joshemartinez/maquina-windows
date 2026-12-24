import React from "react";
import { ChevronRight, Download, File, FileCheck2, FileX2, FolderOpen, Pause, Play, RotateCw, ShieldAlert, Trash2, X } from "lucide-react";
import { browserDownloadAction, openFileExternal, revealBrowserDownload } from "../../lib/tauriBridge";
import { formatBytes, formatEta, isActive, useBrowserDownloads, type BrowserDownload } from "../../store/useBrowserDownloadsStore";
import { ToolButton } from "../ui/kit";

/** The downloads of every browser, at the foot of the side bar: progress, pause, cancel, open and show in folder. */

/** "4,4/10,5 MB": the unit once when both share it, so it fits the narrow bar */
const sizeOf = (d: BrowserDownload): string => {
  if (d.total <= 0) return formatBytes(d.received);
  const got = formatBytes(d.received);
  const of = formatBytes(d.total);
  const unit = of.split(" ")[1];
  return got.endsWith(` ${unit}`) ? `${got.slice(0, -unit.length - 1)}/${of}` : `${got}/${of}`;
};

const etaOf = (d: BrowserDownload): string =>
  d.state === "progress" && d.total > 0 && d.speed > 0 ? formatEta((d.total - d.received) / d.speed) : "";

const speedOf = (d: BrowserDownload): string => (d.state === "progress" && d.speed > 0 ? `${formatBytes(d.speed)}/s` : "");

/** what fits on the right of the status line: the time left, or the speed while it is unknown */
const asideOf = (d: BrowserDownload): string => (etaOf(d) ? `quedan ${etaOf(d)}` : speedOf(d));

const statusOf = (d: BrowserDownload): string => {
  const size = sizeOf(d);
  switch (d.state) {
    case "progress":
      return size;
    case "paused":
      return `En pausa · ${size}`;
    case "confirm":
      return "Sin confirmar";
    case "done":
      return d.missing ? "El archivo se movió o se borró" : `${formatBytes(d.total > 0 ? d.total : d.received)} · Completada`;
    case "cancelled":
      return "Cancelada";
    default:
      return d.canResume ? `Interrumpida · ${size}` : "No se pudo descargar";
  }
};

export const DownloadsTray: React.FC = () => {
  const items = useBrowserDownloads((s) => s.items);
  const open = useBrowserDownloads((s) => s.open);
  const { setOpen, remove, markMissing, clearFinished } = useBrowserDownloads.getState();
  const active = items.filter(isActive);
  const finished = items.length - active.length;

  // the whole tray folded: one bar for everything still running
  const sum = active.reduce((acc, d) => (d.total > 0 ? { got: acc.got + d.received, of: acc.of + d.total } : acc), { got: 0, of: 0 });
  const overall = sum.of > 0 ? Math.min(100, (sum.got / sum.of) * 100) : null;

  const act = (d: BrowserDownload, action: "pause" | "resume" | "cancel" | "review") => void browserDownloadAction(d.id, action).catch(() => {});
  const openFile = (d: BrowserDownload) => void openFileExternal(d.path).catch(() => markMissing(d.key));
  const reveal = (d?: BrowserDownload) => void revealBrowserDownload(d?.path).catch(() => {});

  const rowAction = (icon: React.ReactNode, label: string, run: () => void) => (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        run();
      }}
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer"
    >
      {icon}
    </button>
  );

  const row = (d: BrowserDownload) => {
    const running = isActive(d);
    const done = d.state === "done";
    const held = d.state === "confirm";
    const percent = d.total > 0 ? Math.min(100, (d.received / d.total) * 100) : null;
    const icon = done ? (
      <FileCheck2 className={`h-3.5 w-3.5 shrink-0 ${d.missing ? "text-neutral-600" : "text-emerald-400"}`} />
    ) : held ? (
      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-400" />
    ) : d.state === "cancelled" || d.state === "failed" ? (
      <FileX2 className="h-3.5 w-3.5 shrink-0 text-neutral-600" />
    ) : (
      <File className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
    );
    return (
      <div
        key={d.key}
        role={(done && !d.missing) || held ? "button" : undefined}
        onClick={done && !d.missing ? () => openFile(d) : held ? () => act(d, "review") : undefined}
        title={[d.fileName, d.path || d.url, [speedOf(d), etaOf(d) && `quedan ${etaOf(d)}`].filter(Boolean).join(" · "), done && !d.missing && "Clic para abrir", held && "El navegador la retiene hasta que elijas «Conservar» o «Eliminar» en su aviso. Clic para verlo."].filter(Boolean).join("\n")}
        className={`group rounded-md px-1.5 py-1 ${(done && !d.missing) || held ? "cursor-pointer hover:bg-neutral-900" : ""}`}
      >
        <div className="flex items-center gap-1.5">
          {icon}
          <span className={`min-w-0 flex-1 truncate text-[11px] ${done || running ? "text-neutral-200" : "text-neutral-500 line-through decoration-neutral-700"}`}>{d.fileName}</span>
          <div className={`flex shrink-0 items-center ${running ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}`}>
            {d.state === "progress" && rowAction(<Pause className="h-3 w-3" />, "Pausar", () => act(d, "pause"))}
            {(d.state === "paused" || (d.state === "failed" && d.canResume)) &&
              rowAction(d.state === "paused" ? <Play className="h-3 w-3" /> : <RotateCw className="h-3 w-3" />, "Reanudar", () => act(d, "resume"))}
            {done && !d.missing && rowAction(<FolderOpen className="h-3 w-3" />, "Mostrar en la carpeta", () => reveal(d))}
            {running
              ? rowAction(<X className="h-3 w-3" />, "Cancelar la descarga", () => act(d, "cancel"))
              : rowAction(<X className="h-3 w-3" />, "Quitar de la lista", () => remove(d.key))}
          </div>
        </div>
        {running && (
          <div className="ml-5 mt-1 h-1 overflow-hidden rounded-full bg-neutral-800" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent === null ? undefined : Math.round(percent)} aria-label={`Progreso de ${d.fileName}`}>
            <div
              className={`h-full rounded-full ${d.state === "paused" ? "bg-neutral-500" : held ? "bg-amber-400" : "bg-[var(--tint)]"} ${percent === null ? "w-1/3 animate-pulse" : "transition-[width] duration-300"}`}
              style={percent === null ? undefined : { width: `${percent}%` }}
            />
          </div>
        )}
        <div className={`ml-5 mt-0.5 flex gap-1 text-[10px] tabular-nums ${done && !d.missing ? "text-emerald-400" : held ? "text-amber-300" : "text-neutral-500"}`}>
          <span className="min-w-0 flex-1 truncate">{statusOf(d)}</span>
          {held ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                act(d, "review");
              }}
              className="shrink-0 rounded px-1 font-medium text-amber-200 underline-offset-2 hover:underline cursor-pointer"
            >
              Revisar
            </button>
          ) : (
            asideOf(d) && <span className="shrink-0">{asideOf(d)}</span>
          )}
        </div>
      </div>
    );
  };

  return (
    <section aria-label="Descargas" className="shrink-0 border-t border-neutral-800">
      <div className="flex h-8 items-center gap-0.5 pl-1.5 pr-1">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          title={open ? "Plegar las descargas" : "Ver las descargas"}
          className="flex h-6 min-w-0 flex-1 items-center gap-1 rounded-md px-1 text-[10px] uppercase tracking-wide text-neutral-500 hover:text-neutral-200 cursor-pointer"
        >
          <ChevronRight className={`h-3 w-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
          <Download className="h-3 w-3 shrink-0" />
          <span className="truncate">Descargas</span>
          {active.length > 0 && <span className="ml-0.5 normal-case tabular-nums text-[var(--tint)]">{active.length}</span>}
        </button>
        {finished > 0 && <ToolButton onClick={clearFinished} icon={<Trash2 className="h-3.5 w-3.5" />} title="Borrar de la lista las terminadas" className="!h-6 !w-6" />}
        <ToolButton onClick={() => reveal()} icon={<FolderOpen className="h-3.5 w-3.5" />} title="Abrir la carpeta de descargas" className="!h-6 !w-6" />
      </div>
      {!open && active.length > 0 && (
        <div className="mx-2.5 mb-2 h-1 overflow-hidden rounded-full bg-neutral-800" aria-hidden="true">
          <div className={`h-full rounded-full bg-[var(--tint)] ${overall === null ? "w-1/3 animate-pulse" : ""}`} style={overall === null ? undefined : { width: `${overall}%` }} />
        </div>
      )}
      {open && (
        <div className="max-h-56 space-y-0.5 overflow-y-auto px-1.5 pb-2">
          {items.length === 0 ? (
            <p className="px-1.5 py-1 text-[11px] leading-relaxed text-neutral-600">Lo que descargues en el navegador aparecerá aquí.</p>
          ) : (
            items.map(row)
          )}
        </div>
      )}
    </section>
  );
};
