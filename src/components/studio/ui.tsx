import React from "react";

/** Small controls shared by the recording popover and the editor's panels. */

export function formatTime(seconds: number, decimals = 0): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  const whole = Math.floor(rest);
  const base = `${m}:${String(whole).padStart(2, "0")}`;
  return decimals > 0 ? `${base}.${String(Math.floor((rest - whole) * 10 ** decimals)).padStart(decimals, "0")}` : base;
}

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export const Switch: React.FC<{
  checked: boolean;
  onChange: (v: boolean) => void;
  label: React.ReactNode;
  hint?: React.ReactNode;
  disabled?: boolean;
  icon?: React.ReactNode;
}> = ({ checked, onChange, label, hint, disabled, icon }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left cursor-pointer hover:bg-neutral-900 disabled:opacity-40 disabled:cursor-not-allowed"
  >
    {icon && <span className="shrink-0 text-neutral-400">{icon}</span>}
    <span className="flex-1 min-w-0">
      <span className="block text-xs text-neutral-200">{label}</span>
      {hint && <span className="block text-[11px] text-neutral-500 leading-snug">{hint}</span>}
    </span>
<span aria-hidden data-on={checked} className="ios-switch ios-switch--sm shrink-0"><span className="ios-switch-knob" /></span>
  </button>
);

export const SliderRow: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}> = ({ label, value, min, max, step = 0.01, onChange, format }) => (
  <label className="flex items-center gap-3 px-1 text-xs">
    <span className="w-24 shrink-0 text-neutral-400">{label}</span>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      className="studio-range flex-1 min-w-0"
      aria-label={label}
    />
    <span className="w-12 shrink-0 text-right tabular-nums text-neutral-300">{format ? format(value) : value.toFixed(2)}</span>
  </label>
);

export const Section: React.FC<{ title: string; children: React.ReactNode; aside?: React.ReactNode }> = ({ title, children, aside }) => (
  <section className="space-y-2">
    <div className="flex items-center justify-between px-1">
      <h4 className="text-[11px] uppercase tracking-wider text-neutral-500">{title}</h4>
      {aside}
    </div>
    {children}
  </section>
);

export const Swatch: React.FC<{ colors: string[]; angle?: number; active: boolean; onClick: () => void; title: string; kind?: string }> = ({ colors, angle = 135, active, onClick, title }) => (
  <button
    type="button"
    title={title}
    aria-label={title}
    aria-pressed={active}
    onClick={onClick}
    style={{ background: colors.length > 1 ? `linear-gradient(${angle + 90}deg, ${colors.join(",")})` : colors[0] }}
    className={`h-8 rounded-md cursor-pointer border ${active ? "border-white ring-1 ring-white/60" : "border-neutral-800 hover:border-neutral-500"}`}
  />
);
