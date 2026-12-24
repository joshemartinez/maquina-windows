import type { Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";
import { IS_LINUX } from "./platform";

// Chromium keeps at most ~16 WebGL contexts alive and silently kills the oldest ones beyond that; terminals past
// this budget keep the DOM renderer (still correct, just slower) instead of making another one flicker.
const MAX_GPU_TERMINALS = 12;
let inUse = 0;

// WebKitGTK under Wayland loses WebGL contexts now and then (driver resets, suspend/resume). Staying on the DOM
// renderer for good is what makes a terminal crawl — its scrollback is thousands of spans WebKitGTK must repaint —
// so on Linux the GPU renderer gets a few retries with growing patience before giving up.
const CONTEXT_LOSS_RETRIES_MS = [1_000, 5_000, 15_000] as const;

/** Shared across retries so releasing the terminal once stops every pending retry with it. */
interface GpuAttachState {
  released: boolean;
}

/**
 * Draws `term` on the GPU. Call after `term.open()`.
 * Returns a function that gives the GPU renderer back, or null when it is unavailable (no WebGL2, budget used up);
 * the terminal then simply stays on the DOM renderer.
 */
export function attachGpuRenderer(term: Terminal): (() => void) | null {
  const state: GpuAttachState = { released: false };
  return attach(term, 0, state);
}

function attach(term: Terminal, attempt: number, state: GpuAttachState): (() => void) | null {
  if (inUse >= MAX_GPU_TERMINALS) return null;

  let addon: WebglAddon;
  try {
    addon = new WebglAddon();
    term.loadAddon(addon);
  } catch {
    return null;
  }

  inUse++;
  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    inUse--;
    try {
      addon.dispose();
    } catch {
      // already disposed together with the terminal
    }
  };
  const release = () => {
    state.released = true;
    detach();
  };
  // the GPU driver reset or the browser reclaimed the context: drop back to the DOM renderer…
  addon.onContextLoss(() => {
    detach();
    // …and on Linux, where that loss is a passing glitch rather than a Chromium context-budget eviction, try the
    // GPU again so the terminal does not stay slow until it is closed.
    if (!IS_LINUX || state.released || attempt >= CONTEXT_LOSS_RETRIES_MS.length) return;
    const retry = () => {
      if (!state.released) attach(term, attempt + 1, state);
    };
    setTimeout(retry, CONTEXT_LOSS_RETRIES_MS[attempt]);
  });
  return release;
}
