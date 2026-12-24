import { Terminal, type ITerminalOptions } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { ImageAddon } from "@xterm/addon-image";
import { installTerminalWheelCoordinates } from "./terminalWheelCoordinates";
import { installXtermFileLinks, type OpenFileLink } from "./workbench/terminalFileLinks";

export interface TerminalRuntime {
  term: Terminal;
  fit: { fit(): void };
  search: { findNext(query: string, options?: { incremental?: boolean }): boolean; findPrevious(query: string, options?: { incremental?: boolean }): boolean; clearDecorations(): void };
  serialize: { serialize(): string };
  open(parent: HTMLElement): void;
  /** File references in the output (src/a.ts:12) open with Ctrl+click; returns the function that removes it */
  installFileLinks(cwd: () => string, open: OpenFileLink): () => void;
  dispose(): void;
}

export function createTerminalRuntime(options: ITerminalOptions, openUrl: (uri: string) => void): TerminalRuntime {
  // OSC 8 hyperlinks (a link whose text is not the address, as agents print them) go the same way as plain URLs;
  // without this xterm asks with a confirm() and calls window.open
  // Image viewers (yazi, chafa…) size pictures from the cell and window sizes in pixels (CSI 16t / 14t);
  // xterm only answers those reports when asked to. They are read-only reports, nothing moves the window.
  const windowOptions = { getCellSizePixels: true, getWinSizePixels: true, getWinSizeChars: true, ...options.windowOptions };
  const term = new Terminal({ ...options, windowOptions, linkHandler: { activate: (_event, uri) => openUrl(uri) } });
  const fit = new FitAddon(), search = new SearchAddon(), serialize = new SerializeAddon();
  term.loadAddon(fit); term.loadAddon(search); term.loadAddon(serialize);
  term.loadAddon(new WebLinksAddon((_event, uri) => openUrl(uri)));
  term.loadAddon(new Unicode11Addon()); term.unicode.activeVersion = "11";
  term.loadAddon(new ImageAddon({ kittySupport: true, sixelSupport: true, iipSupport: true, storageLimit: 64 }));
  let removeWheelCoordinates: (() => void) | undefined;
  return { term, fit, search, serialize,
    open(parent) { term.open(parent); removeWheelCoordinates = installTerminalWheelCoordinates(term.element!); },
    installFileLinks: (cwd, open) => installXtermFileLinks(term, cwd, open),
    dispose() { removeWheelCoordinates?.(); term.dispose(); },
  };
}
