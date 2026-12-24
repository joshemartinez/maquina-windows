import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileText, FolderOpen, LayoutTemplate, Loader2, Maximize2, Paperclip, X } from "lucide-react";
import { team, type Attachment } from "../../lib/team";
import { openInExplorer } from "../../lib/tauriBridge";
import { toast } from "../../lib/toast";
import { botViewUrl } from "../../lib/widgetHost";
import { isMarketQuote } from "../../lib/marketQuote";
import { MarketQuoteCard } from "./MarketQuoteCard";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const MAX_FILE = 25 * 1024 * 1024;
const MAX_FILES = 10;

export const sizeLabel = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.ceil(n / 1024))} KB`);

/** thumbnails already loaded, by path */
const previews = new Map<string, string>();

const Thumb: React.FC<{ a: Attachment }> = ({ a }) => {
  const [src, setSrc] = useState<string | null>(previews.get(a.path) ?? null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (src || failed) return;
    let alive = true;
    team
      .filePreview(a.path)
      .then((url) => {
        previews.set(a.path, url);
        if (alive) setSrc(url);
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [a.path, src, failed]);
  if (failed) return <FileChip a={a} />;
  return (
    <button type="button" onClick={() => void openInExplorer(a.path).catch((e) => toast(errText(e), "error"))} title={`${a.name} · ${sizeLabel(a.size)}`} className="block overflow-hidden rounded-lg border border-neutral-800 cursor-pointer">
      {src ? <img src={src} alt={a.name} className="max-h-48 max-w-[260px] object-contain" /> : <span className="flex h-20 w-28 items-center justify-center"><Loader2 className="h-4 w-4 animate-spin text-neutral-500" /></span>}
    </button>
  );
};

const FileChip: React.FC<{ a: Attachment }> = ({ a }) => (
  <button
    type="button"
    onClick={() => void openInExplorer(a.path).catch((e) => toast(errText(e), "error"))}
    title={a.path}
    className="flex max-w-[260px] items-center gap-2 rounded-lg border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-left hover:border-neutral-600 cursor-pointer"
  >
    <FileText className="h-4 w-4 shrink-0 text-neutral-500" />
    <span className="min-w-0">
      <span className="block truncate text-[12px] text-neutral-200">{a.name}</span>
      <span className="block text-[10.5px] text-neutral-500">{sizeLabel(a.size)}</span>
    </span>
  </button>
);

const VIEW_MIN = 80;
const VIEW_MAX = 560;

/**
 * A page a bot shows in the chat. It runs in an opaque-origin sandbox with no network (the protocol's policy enforces
 * that), and only tells the chat its height.
 */
const BotView: React.FC<{ a: Attachment }> = ({ a }) => {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(180);
  const [big, setBig] = useState(false);
  const title = a.name.replace(/\.html?$/i, "");
  const src = botViewUrl(a.path);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const h = (e.data as { maquinaView?: unknown } | null)?.maquinaView;
      if (typeof h === "number" && Number.isFinite(h)) setHeight(Math.min(VIEW_MAX, Math.max(VIEW_MIN, Math.round(h))));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (!big) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setBig(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [big]);

  const iconBtn = "rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer";
  return (
    <div className="w-full max-w-[720px] overflow-hidden rounded-lg border border-neutral-800 bg-neutral-950">
      <div className="flex items-center gap-2 border-b border-neutral-800 px-2.5 py-1 text-[11px] text-neutral-400">
        <LayoutTemplate className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <button type="button" onClick={() => setBig(true)} aria-label="Ampliar" title="Ampliar" className={iconBtn}>
          <Maximize2 className="h-3 w-3" />
        </button>
        <button type="button" onClick={() => void openInExplorer(a.path).catch((e) => toast(errText(e), "error"))} aria-label="Mostrar en la carpeta" title="Mostrar en la carpeta" className={iconBtn}>
          <FolderOpen className="h-3 w-3" />
        </button>
      </div>
      <iframe ref={frame} src={src} sandbox="allow-scripts" referrerPolicy="no-referrer" title={title} style={{ height }} className="block w-full border-0 bg-white" />
      {big &&
        createPortal(
          <div className="fixed inset-0 z-[300] flex flex-col gap-2 bg-black/80 p-6" onClick={() => setBig(false)}>
            <div className="flex items-center gap-2 text-[12px] text-neutral-300" onClick={(e) => e.stopPropagation()}>
              <LayoutTemplate className="h-4 w-4 text-neutral-500" />
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <button type="button" onClick={() => setBig(false)} aria-label="Cerrar" title="Cerrar" className={iconBtn}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <iframe src={src} sandbox="allow-scripts" referrerPolicy="no-referrer" title={title} className="w-full flex-1 rounded-lg border-0 bg-white" onClick={(e) => e.stopPropagation()} />
          </div>,
          document.body,
        )}
    </div>
  );
};

/** The files of a message: pages the bot shows, then images as thumbnails and the rest as chips; a click opens them. */
export const AttachmentList: React.FC<{ items?: Attachment[]; align?: "start" | "end" }> = ({ items, align = "start" }) => {
  if (!items?.length) return null;
  const quotes = items.filter((a) => isMarketQuote(a.marketQuote));
  const views = items.filter((a) => a.view && !a.marketQuote);
  const files = items.filter((a) => !a.view && !isMarketQuote(a.marketQuote));
  return (
    <>
      {quotes.map(a => <MarketQuoteCard key={a.path} quote={a.marketQuote!} />)}
      {views.map((a) => (
        <BotView key={a.path} a={a} />
      ))}
      {files.length > 0 && (
        <div className={`flex max-w-[85%] flex-wrap gap-1.5 ${align === "end" ? "justify-end self-end" : ""}`}>
          {files.map((a) => (a.mime.startsWith("image/") ? <Thumb key={a.path} a={a} /> : <FileChip key={a.path} a={a} />))}
        </div>
      )}
    </>
  );
};

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error("No se pudo leer el archivo"));
    r.readAsDataURL(file);
  });
}

/** Files picked for the next message: kept as File objects until the message is sent, then uploaded. */
export function usePendingFiles(ownerKind: "agent" | "channel", owner: string) {
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);

  const add = useCallback((list: FileList | File[] | null) => {
    if (!list) return;
    const picked = [...list];
    const big = picked.filter((f) => f.size > MAX_FILE);
    if (big.length) toast(`${big.map((f) => f.name).join(", ")}: más de 25 MB`, "error");
    setFiles((cur) => {
      const next = [...cur, ...picked.filter((f) => f.size <= MAX_FILE)];
      if (next.length > MAX_FILES) toast(`Como mucho ${MAX_FILES} archivos por mensaje`, "error");
      return next.slice(0, MAX_FILES);
    });
  }, []);

  const remove = (i: number) => setFiles((cur) => cur.filter((_, j) => j !== i));

  /** uploads every pending file; the list empties only when all made it */
  const uploadAll = async (): Promise<Attachment[]> => {
    if (!files.length) return [];
    setUploading(true);
    try {
      const out: Attachment[] = [];
      for (const f of files) out.push(await team.upload(ownerKind, owner, f.name, await readBase64(f)));
      setFiles([]);
      return out;
    } finally {
      setUploading(false);
    }
  };

  /** handlers for the chat area: drop files on it, or paste images */
  const dropProps = {
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer.types.includes("Files")) e.preventDefault();
    },
    onDrop: (e: React.DragEvent) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      add(e.dataTransfer.files);
    },
    onPaste: (e: React.ClipboardEvent) => {
      if (e.clipboardData.files.length) {
        e.preventDefault();
        add(e.clipboardData.files);
      }
    },
  };

  return { files, add, remove, uploadAll, uploading, dropProps };
}

/** The files waiting for the next message, above the message box */
export const PendingFiles: React.FC<{ files: File[]; onRemove: (i: number) => void; uploading: boolean }> = ({ files, onRemove, uploading }) =>
  files.length ? (
    <div className="mb-1 flex flex-wrap gap-1.5">
      {files.map((f, i) => (
        <span key={`${f.name}-${i}`} className="flex items-center gap-1.5 rounded-lg bg-neutral-900 px-2 py-1 text-[11px] text-neutral-300">
          {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Paperclip className="h-3 w-3 text-neutral-500" />}
          <span className="max-w-[160px] truncate">{f.name}</span>
          <span className="text-neutral-500">{sizeLabel(f.size)}</span>
          {!uploading && (
            <button type="button" onClick={() => onRemove(i)} aria-label={`Quitar ${f.name}`} className="text-neutral-500 hover:text-white cursor-pointer">
              <X className="h-3 w-3" />
            </button>
          )}
        </span>
      ))}
    </div>
  ) : null;
