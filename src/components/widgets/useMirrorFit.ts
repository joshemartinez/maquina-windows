import { useEffect, useRef, type RefObject } from "react";
import { fitSize, MIRROR_INSET, readBars, settleAspect, type AspectBounds } from "../../lib/mirrorFit";
import { mirrorMeasure } from "../../lib/screenMirrorApi";
import { useResizeHold } from "../../lib/resizeHold";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import type { WorkspaceNode } from "../../types/workspace";

const MEASURE_MS = 1500;

/**
 * Gives a mirror widget the shape of the phone it shows. The video window draws black bars around a picture of
 * another shape; their size tells the phone's proportion (see mirrorFit.ts). When the user resizes the widget the
 * other side follows; when the phone turns, the widget turns with it.
 */
export function useMirrorFit(node: WorkspaceNode, container: RefObject<HTMLDivElement | null>, active: boolean, zoom: number) {
  const nodeRef = useRef(node);
  nodeRef.current = node;

  useEffect(() => {
    if (!active) return;
    const bounds: { portrait: AspectBounds; landscape: AspectBounds } = { portrait: {}, landscape: {} };
    let fitted: { w: number; h: number } | null = null;
    let busy = false;
    let disposed = false;

    const tick = async () => {
      const current = nodeRef.current;
      const element = container.current;
      const root = element?.closest<HTMLElement>("[data-tiling-node-id]");
      const state = useWorkspaceStore.getState();
      const space = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
      if (busy || !element || !root || useResizeHold.getState().resizing || space?.layoutMode === "tiling" ||
          current.maximized || current.minimized || current.pinned) return;
      const rect = element.getBoundingClientRect();
      const innerW = rect.width - MIRROR_INSET * 2, innerH = rect.height - MIRROR_INSET * 2;
      if (innerW < 40 || innerH < 40) return;
      busy = true;
      let box: [number, number, number, number] | null = null;
      try {
        box = await mirrorMeasure((rect.left + MIRROR_INSET) * zoom, (rect.top + MIRROR_INSET) * zoom, innerW * zoom, innerH * zoom);
      } catch { /* the next tick tries again */ }
      busy = false;
      if (disposed || !box || useResizeHold.getState().resizing) return;
      // the widget moved or changed while measuring: this picture no longer describes it
      const now = element.getBoundingClientRect();
      if (Math.abs(now.left - rect.left) > 1 || Math.abs(now.top - rect.top) > 1 ||
          Math.abs(now.width - rect.width) > 1 || Math.abs(now.height - rect.height) > 1) return;

      const reading = readBars(rect.width, rect.height, box.map((v) => v / zoom));
      if (!reading) return;
      const aspect = settleAspect(bounds[reading.aspect < 1 ? "portrait" : "landscape"], reading);
      const latest = nodeRef.current;
      if (Math.abs(aspect / (rect.width / rect.height) - 1) < 0.02) {
        fitted = { w: latest.width, h: latest.height };
        return;
      }
      const scale = root.getBoundingClientRect().width / latest.width;
      if (!(scale > 0)) return;
      const size = fitSize({ aspect, nodeW: latest.width, nodeH: latest.height, bodyW: rect.width / scale, bodyH: rect.height / scale, fitted });
      if (size.width === latest.width && size.height === latest.height) return;
      fitted = { w: size.width, h: size.height };
      useWorkspaceStore.getState().updateNode(latest.id, size);
    };

    void tick();
    const timer = window.setInterval(() => void tick(), MEASURE_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [active, container, zoom]);
}
