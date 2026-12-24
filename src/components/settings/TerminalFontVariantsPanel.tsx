import React, { useState } from "react";
import { ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import { useSettingsStore } from "../../store/useSettingsStore";
import {
  TERMINAL_FONT_VARIANT_SPECS,
  countActiveFontFeatureOverrides,
  detectTerminalFontKey,
  isFontFeatureEnabled,
  resetFontFeatures,
  toggleFontFeature,
  type FontFeatureOption,
  type TerminalFontVariantKey,
} from "../../lib/terminalFontVariants";
import { Row, Toggle, smallButtonClass } from "./settingsUi";

const BASE_FONT_CSS: Record<TerminalFontVariantKey, string> = {
  OpenMono: '"OpenMono", monospace',
  "OpenMono Nerd": '"OpenMono Nerd", monospace',
  "OpenMono Kinky": '"OpenMono Kinky", monospace',
  "Obel Mono": '"Obel Mono", monospace',
};

const VariantCard: React.FC<{
  fontKey: TerminalFontVariantKey;
  option: FontFeatureOption;
  checked: boolean;
  onChange: (next: boolean) => void;
}> = ({ fontKey, option, checked, onChange }) => {
  const baseFont = BASE_FONT_CSS[fontKey];
  const isSingleGlyph = option.sample.length <= 2;
  const activeFeature = `"${option.tag}" 1`;
  const offFeature = option.defaultOn ? `"${option.tag}" 0` : "normal";

  return (
    <div
      className="flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-lg border transition-colors"
      style={{
        borderColor: checked
          ? "color-mix(in srgb, var(--foreground) 22%, transparent)"
          : "color-mix(in srgb, var(--foreground) 8%, transparent)",
        backgroundColor: checked
          ? "color-mix(in srgb, var(--foreground) 7%, transparent)"
          : "color-mix(in srgb, var(--foreground) 2.5%, transparent)",
      }}
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <span
          data-no-i18n=""
          aria-hidden="true"
          className="inline-flex items-center justify-center gap-1 min-w-[44px] h-7 px-1.5 rounded-md text-[13px] leading-none shrink-0 select-none"
          style={{
            fontFamily: baseFont,
            backgroundColor: "color-mix(in srgb, var(--foreground) 6%, transparent)",
          }}
        >
          {isSingleGlyph ? (
            <>
              <span
                style={{
                  fontFeatureSettings: offFeature,
                  color: "var(--muted-foreground)",
                }}
              >
                {option.sample}
              </span>
              <span
                className="text-[10px] opacity-40"
                style={{ fontFamily: "var(--font-sans)" }}
              >
                →
              </span>
              <span
                style={{
                  fontFeatureSettings: activeFeature,
                  color: "var(--foreground)",
                }}
              >
                {option.sample}
              </span>
            </>
          ) : (
            <span
              className="text-[11px] whitespace-nowrap"
              style={{
                fontFeatureSettings: checked ? activeFeature : offFeature,
                color: checked ? "var(--foreground)" : "var(--muted-foreground)",
              }}
            >
              {option.sample}
            </span>
          )}
        </span>

        <div className="min-w-0">
          <div className="text-xs font-medium truncate">{option.label}</div>
          {option.hint && (
            <div
              className="text-[10.5px] leading-tight truncate mt-0.5"
              style={{ color: "var(--muted-foreground)" }}
            >
              {option.hint}
            </div>
          )}
        </div>
      </div>

      <Toggle checked={checked} onChange={onChange} label={`${option.label} (${fontKey})`} />
    </div>
  );
};

export const TerminalFontVariantsPanel: React.FC = () => {
  const fontFamily = useSettingsStore((s) => s.terminalFontFamily);
  const features = useSettingsStore((s) => s.terminalFontFeatures);
  const updatePreferences = useSettingsStore((s) => s.updatePreferences);
  const [showCyrillic, setShowCyrillic] = useState(false);

  const fontKey = detectTerminalFontKey(fontFamily);
  if (!fontKey) return null;

  const spec = TERMINAL_FONT_VARIANT_SPECS[fontKey];
  const activeCount = countActiveFontFeatureOverrides(fontKey, features);
  const mainOptions = spec.options.filter((o) => o.group !== "cyrillic");
  const cyrillicOptions = spec.options.filter((o) => o.group === "cyrillic");
  const cyrillicExpanded =
    showCyrillic || cyrillicOptions.some((o) => isFontFeatureEnabled(fontKey, o.tag, features));

  const handleToggle = (tag: string, next: boolean) => {
    updatePreferences({
      terminalFontFeatures: toggleFontFeature(fontKey, tag, next, features),
    });
  };

  const handleReset = () => {
    updatePreferences({
      terminalFontFeatures: resetFontFeatures(fontKey, features),
    });
  };

  return (
    <Row
      label="Variantes de caracteres"
      stacked
      hint={
        spec.note ??
        "Personaliza cómo se dibujan letras, números y símbolos en esta fuente. Se aplica al instante en la terminal."
      }
    >
      <div className="space-y-2.5">
        {activeCount > 0 && (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleReset}
              className={smallButtonClass}
              style={{ color: "var(--muted-foreground)" }}
            >
              <RotateCcw size={12} />
              Restablecer variantes
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {mainOptions.map((option) => (
            <VariantCard
              key={option.tag}
              fontKey={fontKey}
              option={option}
              checked={isFontFeatureEnabled(fontKey, option.tag, features)}
              onChange={(next) => handleToggle(option.tag, next)}
            />
          ))}
        </div>

        {cyrillicOptions.length > 0 && (
          <div className="pt-0.5">
            <button
              type="button"
              onClick={() => setShowCyrillic((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] cursor-pointer hover:underline"
              style={{ color: "var(--muted-foreground)" }}
              aria-expanded={cyrillicExpanded}
            >
              {cyrillicExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>Variantes cirílicas</span>
            </button>
            {cyrillicExpanded && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
                {cyrillicOptions.map((option) => (
                  <VariantCard
                    key={option.tag}
                    fontKey={fontKey}
                    option={option}
                    checked={isFontFeatureEnabled(fontKey, option.tag, features)}
                    onChange={(next) => handleToggle(option.tag, next)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Row>
  );
};
