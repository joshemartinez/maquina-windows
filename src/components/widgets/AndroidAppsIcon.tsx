import type { CSSProperties } from "react";
import androidSvg from "../../assets/mascots/android.svg";

/**
 * «Android APK»: el arte real del robot de Android (IconPark, vía SVG Repo), pintado como máscara
 * sobre `backgroundColor: currentColor`. Un `<img>` con el SVG no hereda el color de la página
 * (currentColor se resuelve dentro de su propio documento); con la máscara el icono sigue el tema
 * como el resto de las marcas monocromas. El viewBox es cuadrado (24x24) y la máscara usa
 * `contain`, así que no se deforma.
 */
export function AndroidAppsIcon({ strokeWidth: _, className, style }: { className?: string; strokeWidth?: number | string; style?: CSSProperties }) {
  const mask: CSSProperties = {
    backgroundColor: "currentColor",
    maskImage: `url("${androidSvg}")`,
    WebkitMaskImage: `url("${androidSvg}")`,
    maskSize: "contain",
    WebkitMaskSize: "contain",
    maskRepeat: "no-repeat",
    WebkitMaskRepeat: "no-repeat",
    maskPosition: "center",
    WebkitMaskPosition: "center",
  };
  return <span aria-hidden className={className} style={{ ...mask, ...style }} />;
}
