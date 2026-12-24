import type { CSSProperties, SVGProps } from "react";
import tuxSvg from "../../assets/mascots/tux.svg";

/**
 * «Linux AppImage»: Tux, el arte real de Icons8, como máscara sobre `backgroundColor:
 * currentColor`. Un `<img>` con el SVG no hereda el color de la página (currentColor se
 * resuelve dentro de su propio documento y queda negro); con la máscara el icono sigue
 * el tema como el resto de las marcas monocromas, incluidos los estados de texto atenuados.
 * El viewBox es cuadrado (50x50) y la máscara usa `contain`, así que no se deforma.
 */
export function TuxIcon({ strokeWidth: _, className, style }: { className?: string; strokeWidth?: number | string; style?: CSSProperties }) {
  const mask: CSSProperties = {
    backgroundColor: "currentColor",
    maskImage: `url("${tuxSvg}")`,
    WebkitMaskImage: `url("${tuxSvg}")`,
    maskSize: "contain",
    WebkitMaskSize: "contain",
    maskRepeat: "no-repeat",
    WebkitMaskRepeat: "no-repeat",
    maskPosition: "center",
    WebkitMaskPosition: "center",
  };
  return <span aria-hidden className={className} style={{ ...mask, ...style }} />;
}
