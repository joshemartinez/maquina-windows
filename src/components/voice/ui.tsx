import React from "react";
import { Select, SelectProps } from "../ui/kit";

/** Small form primitives shared by the voice menu and the voice settings window. */

export const Switch: React.FC<{
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
}> = ({ checked, onChange, disabled, label }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    data-no-press=""
    className="ios-switch shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
  >
    <span className="ios-switch-knob" />
  </button>
);

export function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string; hint?: string }[];
  onChange: (next: T) => void;
}) {
  return (
    <div className="inline-flex p-0.5 rounded-lg bg-black border border-neutral-800">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          title={opt.hint}
          onClick={() => onChange(opt.value)}
          className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition cursor-pointer ${
            value === opt.value
              ? "bg-neutral-900 text-white font-semibold"
              : "text-neutral-400 hover:text-white"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export const SelectBox: React.FC<SelectProps> = ({ className = "", ...rest }) => (
  <Select
    className={`bg-black text-white border border-neutral-800 hover:border-neutral-500 focus-visible:border-white rounded-lg px-2 py-1 text-[11px] max-w-full ${className}`}
    {...rest}
  />
);

export const SettingRow: React.FC<{
  title: string;
  description?: string;
  children: React.ReactNode;
  stacked?: boolean;
}> = ({ title, description, children, stacked }) => (
  <div
    className={`py-3 border-b border-neutral-900 last:border-b-0 ${
      stacked ? "space-y-2" : "flex items-center justify-between gap-4"
    }`}
  >
    <div className="min-w-0">
      <div className="text-xs font-medium text-white">{title}</div>
      {description && (
        <div className="text-[11px] text-neutral-500 mt-0.5 leading-snug max-w-md">
          {description}
        </div>
      )}
    </div>
    <div className={stacked ? "" : "shrink-0"}>{children}</div>
  </div>
);

export const Slider: React.FC<{
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}> = ({ value, min, max, step, onChange, format }) => (
  <div className="flex items-center gap-2">
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      className="w-32 accent-white cursor-pointer"
    />
    <span className="w-10 text-right font-mono text-[11px] text-neutral-400">
      {format ? format(value) : value}
    </span>
  </div>
);

export const Kbd: React.FC<{ combo: string }> = ({ combo }) => (
  <span className="inline-flex items-center gap-1">
    {combo
      .split("+")
      .filter(Boolean)
      .map((part, i) => (
        <kbd
          key={`${part}-${i}`}
          className="px-1.5 py-0.5 rounded-md bg-neutral-900 border border-neutral-800 text-[10px] font-mono text-white"
        >
          {part}
        </kbd>
      ))}
  </span>
);

/** Five-step bar used to rate model speed / accuracy. */
export const Meter: React.FC<{ value: number; label: string }> = ({
  value,
  label,
}) => (
  <div className="flex items-center gap-1.5" title={`${label}: ${value}/5`}>
    <span className="text-[10px] text-neutral-500 w-14">{label}</span>
    <div className="flex gap-0.5">
      {[1, 2, 3, 4, 5].map((i) => (
        <span
          key={i}
          className={`w-3 h-1.5 rounded-sm ${
            i <= value ? "bg-white" : "bg-neutral-800"
          }`}
        />
      ))}
    </div>
  </div>
);

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${Math.max(0, Math.round(bytes / 1024))} KB`;
}
