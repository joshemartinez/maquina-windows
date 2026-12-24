/**
 * Keeps the moving icons on the GPU at every screen scale.
 *
 * Chromium hands an animation that moves an SVG, or a piece of one, over to the GPU only when the SVG is drawn at a zoom
 * of exactly 1. At 125 % or 150 % (the usual setting of many screens) it is not: every step of every small icon then
 * redraws on the main thread, on every frame of the screen, for as long as an agent works. An SVG sized by its container
 * and drawn with `zoom: var(--svg-zoom)`, the inverse of the page's own zoom, looks the same to the last pixel and is
 * back at 1 (see clawdSprite.css and cliAgentMotion.css).
 */
const float = new Float32Array(1);
const bits = new Int32Array(float.buffer);
const step = (value: number, by: number) => { float[0] = value; bits[0] += by; return float[0]; };

/** The zoom that brings `screen` x `app` back to 1. The engine multiplies in single precision, so the nearest inverse
 * can miss by the last bit: its neighbours are tried too. */
export function inverseZoom(screen: number, app: number): number {
  const page = Math.fround(Math.fround(screen) * Math.fround(app));
  if (!(page > 0) || !Number.isFinite(page)) return 1;
  const nearest = Math.fround(1 / page);
  for (const by of [0, 1, -1]) {
    const zoom = step(nearest, by);
    if (Math.fround(page * zoom) === 1) return zoom;
  }
  return nearest;
}

let appZoom = 1;
const apply = () => document.documentElement.style.setProperty("--svg-zoom", String(inverseZoom(window.devicePixelRatio || 1, appZoom)));

/** The interface zoom of Maquina's own settings (`--app-zoom`) changed. */
export function setAppZoom(zoom: number): void {
  appZoom = zoom > 0 ? zoom : 1;
  apply();
}

/** Follows the screen: another monitor, or another scale in the system's settings. */
export function trackScreenScale(): void {
  apply();
  window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener("change", trackScreenScale, { once: true });
}
