import React, { useEffect, useRef, useState } from "react";
import { AnchoredPopover } from "../../ui/kit";
import { formatBytes } from "../../../lib/systemStatsFormat";

/** Re-renders every `ms`; returns the current time in milliseconds. */
/** Upper-cases only the first letter: "jueves, 5 de noviembre" → "Jueves, 5 de noviembre" (CSS capitalize did every word). */
export const sentenceCase = (text: string): string => (text ? text.charAt(0).toLocaleUpperCase() + text.slice(1) : text);

export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

/** The common frame of the pack's widgets */
export const Shell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = "" }) => (
  <div className={`flex h-full min-h-0 flex-col bg-black text-xs text-white ${className}`} onMouseDown={(e) => e.stopPropagation()}>
    {children}
  </div>
);

export const Tabs: React.FC<{ tabs: { id: string; label: string }[]; value: string; onChange: (id: string) => void }> = ({ tabs, value, onChange }) => (
  <div role="tablist" className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-neutral-900 px-2 py-1.5">
    {tabs.map((t) => (
      <button
        key={t.id}
        type="button"
        role="tab"
        aria-selected={value === t.id}
        onClick={() => onChange(t.id)}
        className={`h-6 shrink-0 rounded-md px-2.5 cursor-pointer ${value === t.id ? "bg-neutral-800 text-white" : "text-neutral-500 hover:text-white"}`}
      >
        {t.label}
      </button>
    ))}
  </div>
);

export const Btn: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "solid" | "ghost" | "danger" }> = ({ tone = "ghost", className = "", ...rest }) => (
  <button
    type="button"
    {...rest}
    className={`h-7 shrink-0 rounded-md px-2.5 text-xs disabled:opacity-40 cursor-pointer disabled:cursor-default ${
      tone === "solid" ? "bg-white font-medium text-black hover:bg-neutral-200" : tone === "danger" ? "border border-red-500/40 text-red-300 hover:bg-red-500/10" : "border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white"
    } ${className}`}
  />
);

export const Field = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className = "", ...rest }, ref) => (
  <input
    ref={ref}
    {...rest}
    className={`h-7 min-w-0 rounded-md border border-neutral-800 bg-neutral-950 px-2 text-xs text-white placeholder:text-neutral-500 focus:border-neutral-500 focus:outline-none ${className}`}
  />
));
Field.displayName = "Field";

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTE_STEPS = Array.from({ length: 12 }, (_, i) => i * 5);

function parseHm(value: string, fallback = "08:00"): [number, number] {
  const src = /^\d{2}:\d{2}$/.test(value) ? value : fallback;
  const [h, m] = src.split(":").map((n) => Number(n) || 0);
  return [Math.min(23, Math.max(0, h)), Math.min(59, Math.max(0, m))];
}

function formatHm(h: number, m: number): string {
  return `${String((h + 24) % 24).padStart(2, "0")}:${String((m + 60) % 60).padStart(2, "0")}`;
}

/** Centres the chosen row of a scroll column without scrolling anything around it. */
function centreActive(col: HTMLDivElement | null) {
  const row = col?.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!col || !row) return;
  col.scrollTop = row.offsetTop - col.clientHeight / 2 + row.clientHeight / 2;
}

const TimeColumn: React.FC<{
  items: number[];
  selected: number | null;
  onPick: (n: number) => void;
  label: string;
  colRef: React.RefObject<HTMLDivElement | null>;
}> = ({ items, selected, onPick, label, colRef }) => (
  <div ref={colRef} role="listbox" aria-label={label} className="relative h-40 overflow-y-auto no-scrollbar py-1">
    {items.map((n) => (
      <button
        key={n}
        type="button"
        role="option"
        aria-selected={n === selected}
        onClick={() => onPick(n)}
        className={`w-full h-7 rounded font-mono text-xs tabular-nums cursor-pointer ${
          n === selected ? "bg-neutral-800 text-white" : "text-neutral-500 hover:bg-neutral-900 hover:text-white"
        }`}
      >
        {String(n).padStart(2, "0")}
      </button>
    ))}
  </div>
);

/** 24-hour time field: a button that opens two scroll columns (hours, minutes). */
export const TimePicker: React.FC<{
  value: string;
  onChange: (hhmm: string) => void;
  optional?: boolean;
  placeholder?: string;
  className?: string;
  "aria-label"?: string;
}> = ({ value, onChange, optional = false, placeholder = "08:00", className = "", "aria-label": ariaLabel = "Seleccionar hora" }) => {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const hoursRef = useRef<HTMLDivElement>(null);
  const minsRef = useRef<HTMLDivElement>(null);

  const hasValue = /^\d{2}:\d{2}$/.test(value);
  const [hh, mm] = parseHm(value, placeholder);
  const minutes = MINUTE_STEPS.includes(mm) ? MINUTE_STEPS : [...MINUTE_STEPS, mm].sort((a, b) => a - b);
  const placeAbove = anchor ? anchor.bottom > window.innerHeight - 260 : false;

  useEffect(() => {
    if (!anchor) return;
    centreActive(hoursRef.current);
    centreActive(minsRef.current);
    // only when the popover opens; picking a value must not jump the list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect());
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            onChange(formatHm(hh, mm + (e.key === "ArrowUp" ? 5 : -5)));
          }
        }}
        className={`h-7 shrink-0 inline-flex items-center rounded-md border border-neutral-800 bg-neutral-950 px-2 font-mono text-xs tabular-nums cursor-pointer hover:border-neutral-600 focus:outline-none focus-visible:border-neutral-500 ${
          hasValue ? "text-white" : "text-neutral-500"
        } ${className}`}
      >
        {hasValue ? value : optional ? "--:--" : placeholder}
      </button>

      {anchor && (
        <AnchoredPopover
          anchor={anchor}
          label={ariaLabel}
          onClose={() => setAnchor(null)}
          width={148}
          ignoreEl={btnRef.current}
          placement={placeAbove ? "above" : "below"}
          zIndex={1350}
        >
          <div className="grid grid-cols-2 gap-1" onMouseDown={(e) => e.stopPropagation()}>
            <TimeColumn items={HOURS} selected={hasValue ? hh : null} onPick={(h) => onChange(formatHm(h, mm))} label="Hora" colRef={hoursRef} />
            <TimeColumn items={minutes} selected={hasValue ? mm : null} onPick={(m) => onChange(formatHm(hh, m))} label="Minutos" colRef={minsRef} />
          </div>
          {optional && (
            <button
              type="button"
              onClick={() => {
                onChange("");
                setAnchor(null);
              }}
              className="w-full h-6 rounded text-[11px] text-neutral-500 hover:bg-neutral-900 hover:text-white cursor-pointer"
            >
              Sin hora
            </button>
          )}
        </AnchoredPopover>
      )}
    </>
  );
};

/** A circular progress ring with content in the middle */
export const Ring: React.FC<{ value: number; size?: number; stroke?: number; tone?: string; children?: React.ReactNode }> = ({ value, size = 96, stroke = 7, tone = "currentColor", children }) => {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.min(1, Math.max(0, value));
  return (
    <div className="relative inline-flex items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="currentColor" strokeOpacity={0.12} strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={tone} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - v)} style={{ transition: "stroke-dashoffset 0.4s ease" }} />
      </svg>
      <div className="absolute inset-0 flex items-center justify-center">{children}</div>
    </div>
  );
};

/** Horizontal bar, 0..1 */
export const Bar: React.FC<{ value: number; tone?: string; height?: number }> = ({ value, tone, height = 6 }) => {
  const v = Math.min(1, Math.max(0, value));
  const color = tone ?? (v > 0.9 ? "#ef4444" : v > 0.7 ? "#f59e0b" : "#e5e5e5");
  return (
    <div className="w-full overflow-hidden rounded-full bg-neutral-800" style={{ height }}>
      <div className="h-full rounded-full" style={{ width: `${v * 100}%`, background: color, transition: "width 0.4s ease" }} />
    </div>
  );
};

/** Tiny line chart of recent values (0..max) */
export const Spark: React.FC<{ values: number[]; max?: number; width?: number; height?: number; tone?: string }> = ({ values, max, width = 160, height = 36, tone = "#e5e5e5" }) => {
  if (values.length < 2) return <svg width={width} height={height} />;
  const top = max ?? Math.max(1, ...values);
  const step = width / (values.length - 1);
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(height - (Math.min(v, top) / top) * (height - 2) - 1).toFixed(1)}`).join(" ");
  return (
    <svg width={width} height={height} className="overflow-visible">
      <polyline points={`0,${height} ${points} ${width},${height}`} fill={tone} fillOpacity={0.1} stroke="none" />
      <polyline points={points} fill="none" stroke={tone} strokeWidth={1.4} strokeLinejoin="round" />
    </svg>
  );
};

export const bytes = formatBytes;

export const copyText = async (text: string): Promise<void> => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // the page may not hold the clipboard: nothing else to try
  }
};

export const Empty: React.FC<{ children: React.ReactNode }> = ({ children }) => <p className="px-3 py-6 text-center text-[11px] leading-relaxed text-neutral-500">{children}</p>;
