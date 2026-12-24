import React from "react";
import { useSnapStore } from "../../lib/snap";
import type { CanvasViewport } from "../../types/workspace";

const COLOR = "#ff3d8b";

/** The short guide lines that show up while a window is moved or resized next to others. */
export const SnapGuides: React.FC<{ viewport: CanvasViewport }> = ({ viewport }) => {
  const guides = useSnapStore((s) => s.guides);
  if (!guides.length) return null;
  const line = 1 / viewport.zoom;
  const dot = 5 / viewport.zoom;
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute left-0 top-0"
      style={{ transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`, transformOrigin: "0 0", zIndex: 900 }}
    >
      {guides.map((g, i) => {
        const vertical = g.axis === "x";
        const style: React.CSSProperties = vertical
          ? { left: g.pos - line / 2, top: g.from, width: line, height: g.to - g.from }
          : { top: g.pos - line / 2, left: g.from, height: line, width: g.to - g.from };
        return (
          <React.Fragment key={`${g.axis}-${Math.round(g.pos)}-${i}`}>
            <div className="absolute" style={{ ...style, background: COLOR, boxShadow: `0 0 ${4 / viewport.zoom}px ${COLOR}` }} />
            {[g.from, g.to].map((end) => (
              <div
                key={end}
                className="absolute rounded-full"
                style={
                  vertical
                    ? { left: g.pos - dot / 2, top: end - dot / 2, width: dot, height: dot, background: COLOR }
                    : { top: g.pos - dot / 2, left: end - dot / 2, width: dot, height: dot, background: COLOR }
                }
              />
            ))}
          </React.Fragment>
        );
      })}
    </div>
  );
};
