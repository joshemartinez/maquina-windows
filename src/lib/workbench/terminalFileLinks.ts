import type { Terminal } from "@xterm/xterm";
import { findFileLinks } from "./fileLinks";
import { pathsExist } from "./api";
import { getMediaStreamUrl, readTextFile } from "../tauriBridge";

/** Asks the terminal view to open a file in its project panel (at a line). */
export function requestOpenFile(path: string, line?: number, column?: number, paneId?: string): void {
  window.dispatchEvent(new CustomEvent("maquina-workbench-open", { detail: { path, line, column, paneId } }));
}

export type OpenFileLink = (path: string, line?: number, column?: number) => void;

/** xterm: file references in the output are underlined on hover and open with Ctrl+click (only files that exist). */
export function installXtermFileLinks(term: Terminal, cwd: () => string, open: OpenFileLink): () => void {
  const disposable = term.registerLinkProvider({
    provideLinks(y, callback) {
      const text = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
      const found = findFileLinks(text);
      if (!found.length) { callback(undefined); return; }
      pathsExist(cwd(), found.map((f) => f.path)).then((resolved) => {
        const links = found.flatMap((f, i) => {
          const full = resolved[i];
          if (!full) return [];
          return [{
            range: { start: { x: f.start + 1, y }, end: { x: f.end, y } },
            text: text.slice(f.start, f.end),
            decorations: { underline: true, pointerCursor: true },
            activate: (event: MouseEvent) => { if (event.ctrlKey || event.metaKey) open(full, f.line, f.column); },
            hover: (event: MouseEvent) => showPreview(full, f.line, event),
            leave: hidePreview,
          }];
        });
        callback(links.length ? links : undefined);
      }).catch(() => callback(undefined));
    },
  });
  return () => disposable.dispose();
}

// ---------- preview on hover ----------

let preview: HTMLDivElement | null = null;
let previewTimer: ReturnType<typeof setTimeout> | undefined;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

/** A small card with the first lines of the file (or the picture) under the pointer, after a short pause. */
function showPreview(path: string, line: number | undefined, event: MouseEvent) {
  hidePreview();
  const x = event.clientX, y = event.clientY;
  previewTimer = setTimeout(async () => {
    const card = document.createElement("div");
    card.className = "tx-link-preview";
    const head = document.createElement("div");
    head.className = "tx-link-preview-head";
    head.textContent = `${path.split(/[\\/]/).pop()}${line ? `:${line}` : ""} · Ctrl+clic`;
    card.append(head);
    try {
      if (IMAGE.test(path)) {
        const img = document.createElement("img");
        img.src = await getMediaStreamUrl(path);
        card.append(img);
      } else {
        const text = await readTextFile(path);
        const lines = text.split(/\r?\n/);
        const from = Math.max(0, (line ?? 1) - 4);
        const pre = document.createElement("pre");
        pre.textContent = lines.slice(from, from + 12).map((l, i) => `${String(from + i + 1).padStart(4)}  ${l}`).join("\n");
        card.append(pre);
      }
    } catch { return; }
    preview = card;
    document.body.append(card);
    const rect = card.getBoundingClientRect();
    card.style.left = `${Math.min(x + 12, window.innerWidth - rect.width - 8)}px`;
    card.style.top = `${y + 18 + rect.height > window.innerHeight ? y - rect.height - 10 : y + 18}px`;
  }, 450);
}

function hidePreview() {
  clearTimeout(previewTimer);
  preview?.remove();
  preview = null;
}
