import type { PersistStorage, StorageValue } from "zustand/middleware";

/**
 * Escritura "leading + trailing" para persistencias que se disparan en ráfagas.
 *
 * La primera escritura tras un periodo de calma es sincrónica (quien guarde una sola vez —un click,
 * un test, el cierre de la app— ve el dato persistido de inmediato). Las escrituras en ráfaga
 * (arrastrar el divisor de paneles, arrastrar un deslizador) se consolidan en una sola escritura
 * diferida, en vez de serializar el estado completo en cada movimiento del puntero.
 *
 * Al descargar, recargar u ocultar la página lo pendiente se escribe en el acto: una ventana que se esconde (a la bandeja,
 * al salir de Maquina) puede no llegar a avisar de que se cierra.
 */
export function createThrottledWriter(write: () => void, ms = 400): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  const flush = () => {
    last = Date.now();
    write();
  };
  // fuera del navegador (tests de Node) no hay ventana que descargar
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden || timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      flush();
    });
  }
  return () => {
    if (Date.now() - last >= ms) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      flush();
      return;
    }
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, ms);
  };
}

/**
 * localStorage for a zustand `persist` store that changes in bursts (a dragged divider, an answer streaming in).
 *
 * `createJSONStorage` turns the whole state into text on every single change, before any throttling can help: with a long
 * conversation open that is megabytes per streamed word. Here a change only keeps a reference to the (immutable) state;
 * `trim` and JSON run when a write is really due.
 */
export function throttledJsonStorage<S>(trim: (state: S) => unknown = (state) => state, ms?: number): PersistStorage<S> {
  const pending = new Map<string, StorageValue<S>>();
  const write = createThrottledWriter(() => {
    for (const [name, value] of pending) {
      try { localStorage.setItem(name, JSON.stringify({ ...value, state: trim(value.state) })); } catch { /* storage full or unavailable: the state lives on in memory */ }
    }
    pending.clear();
  }, ms);
  return {
    getItem: (name) => {
      try { return JSON.parse(localStorage.getItem(name) ?? "null") as StorageValue<S> | null; } catch { return null; }
    },
    setItem: (name, value) => { pending.set(name, value); write(); },
    removeItem: (name) => { pending.delete(name); try { localStorage.removeItem(name); } catch { /* unavailable */ } },
  };
}
