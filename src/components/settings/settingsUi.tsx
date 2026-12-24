import React, { useRef } from "react";
import { useSlidingThumb } from "../ui/kit";

/** Flat building blocks for the settings window: a titled group of rows, label on the left, control on the right. */

export const settingId = (label: string) =>
  `setting-${label.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

export const Group: React.FC<{
  title: string;
  description?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, description, actions, children }) => (
  <section id={settingId(title)} className="settings-group space-y-2 rounded-xl">
    <div className="flex items-end justify-between gap-3 px-1">
      <div className="min-w-0">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        {description && <p className="text-xs mt-0.5" style={{ color: "var(--muted-foreground)" }}>{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-1.5 shrink-0">{actions}</div>}
    </div>
    <div className="settings-card rounded-xl divide-y" style={{ borderColor: "var(--border)" }}>
      {children}
    </div>
  </section>
);

/** One setting. `stacked` puts the control under the label (wide inputs, grids). */
export const Row: React.FC<{
  label: string;
  hint?: React.ReactNode;
  icon?: React.ReactNode;
  stacked?: boolean;
  children?: React.ReactNode;
}> = ({ label, hint, icon, stacked, children }) => (
  <div
    id={settingId(label)}
    className={`settings-row px-4 py-3 text-xs ${stacked ? "space-y-2.5" : "flex items-center justify-between gap-4"}`}
    style={{ borderColor: "var(--border)" }}
  >
    <div className="min-w-0">
      <div className="flex items-center gap-2">{icon}{label}</div>
      {hint && <div className="text-[11px] mt-0.5 leading-relaxed" style={{ color: "var(--muted-foreground)" }}>{hint}</div>}
    </div>
    {children !== undefined && <div className={stacked ? "" : "flex items-center gap-2 shrink-0"}>{children}</div>}
  </div>
);

/** Free content inside a group (lists, previews) with the same padding as a row. */
export const Block: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = "" }) => (
  <div className={`px-4 py-3 text-xs ${className}`} style={{ borderColor: "var(--border)" }}>{children}</div>
);

export const Toggle: React.FC<{ checked: boolean; onChange: (next: boolean) => void; label?: string; disabled?: boolean }> = ({ checked, onChange, label, disabled }) => {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      data-no-press=""
      className="ios-switch shrink-0 disabled:opacity-40"
    >
      <span className="ios-switch-knob" />
    </button>
  );
};

/** Range with its value shown on the right. */
export const Slider: React.FC<{
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  format: (value: number) => string;
  label: string;
}> = ({ value, min, max, step, onChange, format, label }) => {
  return (
    <div className="flex items-center gap-3 w-56">
      <input type="range" aria-label={label} min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="flex-1 accent-current cursor-pointer" />
      <span className="w-12 text-right font-mono tabular-nums" style={{ color: "var(--muted-foreground)" }}>{format(value)}</span>
    </div>
  );
};

/** Choice buttons for 2–4 options. */
export function Choice<T extends string | number>({ value, onChange, options }: {
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: React.ReactNode; noI18n?: boolean }[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const thumb = useSlidingThumb(ref, `${value}|${options.map((o) => o.value).join(",")}`);
  return (
    <div ref={ref} className="seg">
      <span className="seg-thumb" style={thumb} aria-hidden="true" />
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={String(o.value)}
            type="button"
            data-no-i18n={o.noI18n ? "" : undefined}
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className="h-6 px-3 text-[11px] font-medium cursor-pointer flex items-center gap-1.5"
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export const inputStyle: React.CSSProperties = { backgroundColor: "color-mix(in srgb, var(--foreground) 6%, transparent)", borderColor: "transparent" };
export const inputClass = "settings-input h-7 px-2.5 rounded-lg border text-[11px] focus:outline-none";
export const smallButtonClass = "btn-soft h-7 px-3 rounded-full !border-transparent text-[11px] font-medium cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-40";
