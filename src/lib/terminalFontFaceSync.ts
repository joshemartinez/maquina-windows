import openMonoRegular from "../assets/fonts/openmono/OpenMono-Regular.woff2?url";
import openMonoItalic from "../assets/fonts/openmono/OpenMono-Italic.woff2?url";
import openMonoMedium from "../assets/fonts/openmono/OpenMono-Medium.woff2?url";
import openMonoSemiBold from "../assets/fonts/openmono/OpenMono-SemiBold.woff2?url";
import openMonoBold from "../assets/fonts/openmono/OpenMono-Bold.woff2?url";
import openMonoBoldItalic from "../assets/fonts/openmono/OpenMono-BoldItalic.woff2?url";

import openMonoNerdRegular from "../assets/fonts/openmono-nerd/OpenMonoNerd-Regular.woff2?url";
import openMonoNerdItalic from "../assets/fonts/openmono-nerd/OpenMonoNerd-Italic.woff2?url";
import openMonoNerdBold from "../assets/fonts/openmono-nerd/OpenMonoNerd-Bold.woff2?url";
import openMonoNerdBoldItalic from "../assets/fonts/openmono-nerd/OpenMonoNerd-BoldItalic.woff2?url";

import openMonoKinkyRegular from "../assets/fonts/openmono-kinky/OpenMonoKinky-Regular.woff2?url";
import openMonoKinkyItalic from "../assets/fonts/openmono-kinky/OpenMonoKinky-Italic.woff2?url";
import openMonoKinkyMedium from "../assets/fonts/openmono-kinky/OpenMonoKinky-Medium.woff2?url";
import openMonoKinkySemiBold from "../assets/fonts/openmono-kinky/OpenMonoKinky-SemiBold.woff2?url";
import openMonoKinkyBold from "../assets/fonts/openmono-kinky/OpenMonoKinky-Bold.woff2?url";
import openMonoKinkyBoldItalic from "../assets/fonts/openmono-kinky/OpenMonoKinky-BoldItalic.woff2?url";

import obelMonoRegular from "../assets/fonts/obel-mono/ObelMono.ttf?url";

import { useSettingsStore } from "../store/useSettingsStore";
import {
  buildEffectiveFontFamily,
  type EffectiveTerminalFont,
  type TerminalFontFeaturesMap,
  type TerminalFontVariantKey,
} from "./terminalFontVariants";

interface FontFaceSource {
  url: string;
  format: "woff2" | "truetype";
  weight: string;
  style: "normal" | "italic";
  stretch?: string;
}

const FONT_FACE_SOURCES: Record<TerminalFontVariantKey, FontFaceSource[]> = {
  OpenMono: [
    { url: openMonoRegular, format: "woff2", weight: "400", style: "normal", stretch: "100%" },
    { url: openMonoItalic, format: "woff2", weight: "400", style: "italic", stretch: "100%" },
    { url: openMonoMedium, format: "woff2", weight: "500", style: "normal", stretch: "100%" },
    { url: openMonoSemiBold, format: "woff2", weight: "600", style: "normal", stretch: "100%" },
    { url: openMonoBold, format: "woff2", weight: "700", style: "normal", stretch: "100%" },
    { url: openMonoBoldItalic, format: "woff2", weight: "700", style: "italic", stretch: "100%" },
  ],
  "OpenMono Nerd": [
    { url: openMonoNerdRegular, format: "woff2", weight: "400", style: "normal", stretch: "100%" },
    { url: openMonoNerdItalic, format: "woff2", weight: "400", style: "italic", stretch: "100%" },
    { url: openMonoNerdBold, format: "woff2", weight: "700", style: "normal", stretch: "100%" },
    { url: openMonoNerdBoldItalic, format: "woff2", weight: "700", style: "italic", stretch: "100%" },
  ],
  "OpenMono Kinky": [
    { url: openMonoKinkyRegular, format: "woff2", weight: "400", style: "normal", stretch: "100%" },
    { url: openMonoKinkyItalic, format: "woff2", weight: "400", style: "italic", stretch: "100%" },
    { url: openMonoKinkyMedium, format: "woff2", weight: "500", style: "normal", stretch: "100%" },
    { url: openMonoKinkySemiBold, format: "woff2", weight: "600", style: "normal", stretch: "100%" },
    { url: openMonoKinkyBold, format: "woff2", weight: "700", style: "normal", stretch: "100%" },
    { url: openMonoKinkyBoldItalic, format: "woff2", weight: "700", style: "italic", stretch: "100%" },
  ],
  "Obel Mono": [
    { url: obelMonoRegular, format: "truetype", weight: "100 900", style: "normal" },
  ],
};

const STYLE_ELEMENT_ID = "maquina-terminal-font-variants";
const registeredAliases = new Set<string>();

function getStyleElement(): HTMLStyleElement | null {
  if (typeof document === "undefined") return null;
  let el = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ELEMENT_ID;
    document.head.appendChild(el);
  }
  return el;
}

/**
 * Registers `@font-face` rules with `font-feature-settings` baked directly into the face descriptor.
 * Baking features into `@font-face` makes OpenType alternates work everywhere—including xterm.js
 * WebGL/Canvas offscreen texture atlases, DOM renderer, and CodeMirror.
 */
export function ensureVariantFontFace(
  fontKey: TerminalFontVariantKey,
  alias: string,
  featureSettings: string
): void {
  if (typeof document === "undefined") return;
  const el = getStyleElement();
  if (!el) return;
  if (registeredAliases.has(alias) && el.textContent?.includes(`"${alias}"`)) return;

  const faces = FONT_FACE_SOURCES[fontKey];
  if (!faces?.length) return;

  const css = faces
    .map((face) => {
      const stretch = face.stretch ? `\n  font-stretch: ${face.stretch};` : "";
      return (
        `@font-face {\n` +
        `  font-family: "${alias}";\n` +
        `  src: url("${face.url}") format("${face.format}");\n` +
        `  font-weight: ${face.weight};${stretch}\n` +
        `  font-style: ${face.style};\n` +
        `  font-display: swap;\n` +
        `  font-feature-settings: ${featureSettings};\n` +
        `}`
      );
    })
    .join("\n");

  el.appendChild(document.createTextNode(`${css}\n`));
  registeredAliases.add(alias);
}

/** Resolves the effective CSS `font-family` and ensures its dynamic `@font-face` is registered. */
export function resolveEffectiveTerminalFont(
  fontFamily: string,
  featuresMap: TerminalFontFeaturesMap | undefined
): EffectiveTerminalFont {
  const resolved = buildEffectiveFontFamily(fontFamily, featuresMap);
  if (resolved.fontKey && resolved.alias && resolved.featureSettings) {
    ensureVariantFontFace(resolved.fontKey, resolved.alias, resolved.featureSettings);
  }
  return resolved;
}

/** React hook returning the effective terminal `font-family` (including active OpenType variants). */
export function useEffectiveTerminalFontFamily(): string {
  const fontFamily = useSettingsStore((s) => s.terminalFontFamily);
  const features = useSettingsStore((s) => s.terminalFontFeatures);
  return resolveEffectiveTerminalFont(fontFamily, features).effectiveFontFamily;
}
