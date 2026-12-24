import type { CSSProperties } from "react";
import "./halo.css";

/**
 * The ring that breathes, pings or swells round a mark of `size` px, `grow` px out of it. Goes inside the mark (which
 * must be positioned), before what it holds. `under` px of it stay below an opaque mark, so no gap shows between them.
 */
export function Halo({ kind, size, grow, under = 0, color, time }: { kind: "breathe" | "ping" | "swell"; size: number; grow: number; under?: number; color?: string; time?: string }) {
  const wide = size + grow * 2;
  return <i aria-hidden="true" className={`halo is-${kind}`} style={{
    "--halo-wide": `${wide}px`, "--halo-hole": `${size / 2 - under}px`, "--halo-rest": size / wide,
    ...(color ? { "--halo-color": color } : {}), ...(time ? { "--halo-time": time } : {}),
  } as CSSProperties} />;
}
