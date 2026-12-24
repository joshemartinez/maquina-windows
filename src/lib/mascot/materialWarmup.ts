import { useEffect, useSyncExternalStore } from "react";
import type { BotMaterial } from "./materials";

/**
 * The fur and glass materials link a WebGL program the first time they draw, and the engine waits for the
 * link on the main thread: with Direct3D (Chromium and WebView2 on Windows) glass took ~20 s and fur ~0.4 s,
 * and the whole app froze meanwhile. Here the very same shaders are compiled first in a context of our own,
 * in parallel (KHR_parallel_shader_compile), without waiting on the main thread. Once they are compiled the
 * browser keeps the program in its cache, and the engine's own link takes milliseconds.
 *
 * Until then a bot with that material is drawn flat, so the app never stops.
 */

type Phase = "warming" | "ready";
const phase = new Map<BotMaterial, Phase>([["flat", "ready"]]);
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((fn) => fn());

/** The engine's own shader sources (deep files, outside the package's exports, so imported by path) */
const sources: Record<Exclude<BotMaterial, "flat">, () => Promise<{ vertexShader: string; fragmentShader: string }>> = {
  fluffy: () => import("../../../node_modules/open-bot-avatar/dist/dom/fluffy/shaders.js"),
  glass: () => import("../../../node_modules/open-bot-avatar/dist/dom/glass/shaders.js"),
};

const done = (material: BotMaterial) => {
  phase.set(material, "ready");
  changed();
};

async function compile(material: Exclude<BotMaterial, "flat">) {
  const gl = typeof document === "undefined" ? null : document.createElement("canvas").getContext("webgl2");
  const parallel = gl?.getExtension("KHR_parallel_shader_compile");
  // without WebGL2 the engine draws flat anyway; without parallel compiling there is nothing to gain by waiting
  if (!gl || !parallel) return done(material);
  let program: WebGLProgram | null = null;
  try {
    const { vertexShader, fragmentShader } = await sources[material]();
    program = gl.createProgram();
    for (const [kind, source] of [[gl.VERTEX_SHADER, vertexShader], [gl.FRAGMENT_SHADER, fragmentShader]] as const) {
      const shader = gl.createShader(kind)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
  } catch {
    return done(material);
  }
  // asking COMPLETION_STATUS never waits; LINK_STATUS is asked only once it is done, so it does not either
  const poll = () => {
    if (gl.isContextLost() || gl.getProgramParameter(program!, parallel.COMPLETION_STATUS_KHR)) {
      if (!gl.isContextLost()) gl.getProgramParameter(program!, gl.LINK_STATUS);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      done(material);
    } else {
      window.setTimeout(poll, 100);
    }
  };
  poll();
}

/** Starts compiling a material's shaders in the background (once). */
export function warmMaterial(material: BotMaterial | undefined) {
  if (!material || material === "flat" || phase.has(material)) return;
  phase.set(material, "warming");
  void compile(material);
}

/** Compiles every material ahead, e.g. while a material picker is on screen. */
export function warmAllMaterials() {
  warmMaterial("fluffy");
  warmMaterial("glass");
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** True once `material` can be handed to the engine without freezing the app; flat is always ready. */
export function useMaterialReady(material: BotMaterial | undefined): boolean {
  const ready = useSyncExternalStore(subscribe, () => !material || phase.get(material) === "ready");
  useEffect(() => warmMaterial(material), [material]);
  return ready;
}

/** Warms every material while the component that calls it is mounted (a material picker). */
export function useWarmMaterials() {
  useEffect(() => warmAllMaterials(), []);
}
