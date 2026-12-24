import React, { useCallback, useEffect, useRef, useState } from "react";
import { AnchoredPopover } from "./kit";
import { hexToHsv, hsvToHex, type Hsv } from "../../lib/colorHsv";

/**
 * The app's own colour picker, in the look of the rest of the UI, instead of the system's. A small swatch opens a popover
 * with the saturation/brightness square, the hue bar and a hex box.
 *
 * Dragging is cheap on purpose: the picker moves its own thumbs immediately, but tells the owner at most every
 * `EVERY_MS` while the pointer moves (and always the final colour on release). Owners that rebuild or validate
 * something on each change (a character, a theme) no longer run it once per pixel of the drag.
 */

const EVERY_MS = 70;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Drag on a box: calls `at` with the pointer's place inside it (0..1 on each axis) */
function useDrag(at: (x: number, y: number, done: boolean) => void) {
  const atRef = useRef(at);
  atRef.current = at;
  return {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const el = e.currentTarget;
      el.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent, done: boolean) => {
        const r = el.getBoundingClientRect();
        atRef.current(clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1), done);
      };
      move(e.nativeEvent, false);
      const onMove = (ev: PointerEvent) => move(ev, false);
      const onUp = (ev: PointerEvent) => {
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onUp);
        el.removeEventListener("pointercancel", onUp);
        move(ev, true);
      };
      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onUp);
      el.addEventListener("pointercancel", onUp);
    },
  };
}

const ColorPanel: React.FC<{ value: string; onChange: (hex: string) => void }> = ({ value, onChange }) => {
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(value) ?? { h: 0, s: 0, v: 0 });
  const [text, setText] = useState(value.slice(0, 7).toLowerCase());
  const hsvRef = useRef(hsv);
  hsvRef.current = hsv;
  const sent = useRef(value.slice(0, 7).toLowerCase());
  const last = useRef(0);
  const timer = useRef(0);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;

  const send = useCallback((hex: string, now: boolean) => {
    window.clearTimeout(timer.current);
    timer.current = 0;
    const emit = () => {
      timer.current = 0;
      last.current = performance.now();
      if (sent.current !== hex) {
        sent.current = hex;
        changeRef.current(hex);
      }
    };
    const wait = EVERY_MS - (performance.now() - last.current);
    if (now || wait <= 0) emit();
    else timer.current = window.setTimeout(emit, wait);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  // the owner changed the colour from outside (a preset, a reset): follow it
  useEffect(() => {
    const incoming = value.slice(0, 7).toLowerCase();
    if (incoming === sent.current) return;
    sent.current = incoming;
    const next = hexToHsv(incoming);
    if (next) setHsv(next);
    setText(incoming);
  }, [value]);

  const set = (next: Hsv, done: boolean) => {
    setHsv(next);
    const hex = hsvToHex(next);
    setText(hex);
    send(hex, done);
  };

  const square = useDrag((x, y, done) => set({ ...hsvRef.current, s: x, v: 1 - y }, done));
  const hue = useDrag((x, _y, done) => set({ ...hsvRef.current, h: x * 360 }, done));

  const key = (axis: "s" | "v" | "h") => (e: React.KeyboardEvent) => {
    const big = e.shiftKey ? 0.1 : 0.02;
    const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const cur = hsvRef.current;
    // up/down move brightness on the square, left/right saturation
    const horizontal = e.key === "ArrowRight" || e.key === "ArrowLeft";
    if (axis === "h") set({ ...cur, h: (cur.h + d * big * 360 + 360) % 360 }, true);
    else if (horizontal) set({ ...cur, s: clamp(cur.s + d * big, 0, 1) }, true);
    else set({ ...cur, v: clamp(cur.v + d * big, 0, 1) }, true);
  };

  const hex = hsvToHex(hsv);
  return (
    <div className="space-y-2.5">
      <div
        {...square}
        role="slider"
        tabIndex={0}
        aria-label="Saturación y brillo"
        aria-valuetext={hex}
        aria-valuenow={Math.round(hsv.s * 100)}
        onKeyDown={key("s")}
        style={{ backgroundColor: `hsl(${hsv.h}, 100%, 50%)`, backgroundImage: "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)", touchAction: "none" }}
        className="relative h-32 w-full cursor-crosshair rounded-lg border border-neutral-800 outline-none focus-visible:ring-2 focus-visible:ring-white/60"
      >
        <span
          aria-hidden
          style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: hex }}
          className="pointer-events-none absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.5)]"
        />
      </div>
      <div
        {...hue}
        role="slider"
        tabIndex={0}
        aria-label="Tono"
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsv.h)}
        onKeyDown={key("h")}
        style={{ backgroundImage: "linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)", touchAction: "none" }}
        className="relative h-3 w-full cursor-pointer rounded-full border border-neutral-800 outline-none focus-visible:ring-2 focus-visible:ring-white/60"
      >
        <span
          aria-hidden
          style={{ left: `${(hsv.h / 360) * 100}%`, background: `hsl(${hsv.h}, 100%, 50%)` }}
          className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.5)]"
        />
      </div>
      <div className="flex items-center gap-2">
        <span aria-hidden style={{ background: hex }} className="h-7 w-7 shrink-0 rounded-md border border-neutral-800" />
        <input
          value={text}
          spellCheck={false}
          aria-label="Color en hexadecimal"
          maxLength={7}
          onChange={(e) => {
            const t = e.target.value;
            setText(t);
            if (/^#?[0-9a-f]{6}$/i.test(t.trim())) {
              const next = hexToHsv(t);
              if (next) {
                setHsv(next);
                send(hsvToHex(next), true);
              }
            }
          }}
          onBlur={() => setText(hex)}
          className="h-7 min-w-0 flex-1 rounded-md border border-neutral-800 bg-neutral-900 px-2 font-mono text-xs uppercase text-neutral-100 outline-none focus:border-neutral-500"
        />
      </div>
    </div>
  );
};

/**
 * A colour swatch that opens the picker. `className` styles the swatch itself (size, border); the colour is its
 * background. `onChange` gets `#rrggbb`.
 */
export const ColorField: React.FC<{ value: string; onChange: (hex: string) => void; label: string; className?: string }> = ({ value, onChange, label, className }) => {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const shown = /^#[0-9a-f]{6}/i.test(value) ? value.slice(0, 7) : "#000000";
  const lowOnScreen = anchor ? anchor.bottom > window.innerHeight - 290 : false;
  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        onClick={(e) => {
          e.preventDefault();
          setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect());
        }}
        style={{ background: shown }}
        className={className ?? "h-7 w-10 cursor-pointer rounded border border-neutral-800"}
      />
      {anchor && (
        <AnchoredPopover anchor={anchor} label={label} onClose={() => setAnchor(null)} width={232} ignoreEl={btn.current} placement={lowOnScreen ? "above" : "below"} zIndex={1300}>
          <ColorPanel value={shown} onChange={onChange} />
        </AnchoredPopover>
      )}
    </>
  );
};
