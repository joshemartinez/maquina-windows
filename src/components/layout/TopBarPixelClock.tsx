import React, { useEffect, useMemo, useRef, useState } from "react";
import { currentLocale, t, useLanguage } from "../../lib/i18n";
import { useSettingsStore } from "../../store/useSettingsStore";
import {
  buildPixelClockGrid,
  formatPixelClockDate,
  formatPixelClockTime,
  loadPixelClockPrefs,
  savePixelClockPrefs,
  type PixelClockPrefs,
} from "../../lib/pixelClock";
import { AnchoredPopover } from "../ui/kit";
import "./topBarPixelClock.css";

function PixelClockMatrix({ time, colonLit }: { time: string; colonLit: boolean }) {
  const grid = useMemo(() => buildPixelClockGrid(time), [time]);
  return (
    <svg
      viewBox={`0 0 ${grid.width} ${grid.height}`}
      className="topbar-pixel-clock-svg"
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      {grid.cells.map((cell) => {
        const cls =
          cell.kind === "colon" && cell.lit
            ? `topbar-pixel-colon ${colonLit ? "is-lit" : "is-dim"}`
            : cell.lit
              ? "topbar-pixel-dot-on"
              : "topbar-pixel-dot-off";
        return (
          <rect
            key={`${cell.x}-${cell.y}`}
            x={cell.x + 0.09}
            y={cell.y + 0.09}
            width={0.82}
            height={0.82}
            rx={0.08}
            className={cls}
          />
        );
      })}
    </svg>
  );
}

/** Retro dot-matrix digital clock placed at the far left of the TopBar. */
export const TopBarPixelClock: React.FC = () => {
  useLanguage((s) => s.lang);
  const enabled = useSettingsStore((s) => s.showPixelClockWidget);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [prefs, setPrefs] = useState<PixelClockPrefs>(() => loadPixelClockPrefs());
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!enabled) {
      setAnchor(null);
      return;
    }
    // the colon beats every half second and nothing here changes faster: the same half second draws nothing
    const beat = () => setNowMs(Math.floor(Date.now() / 500) * 500);
    beat();
    const id = window.setInterval(beat, 250);
    return () => window.clearInterval(id);
  }, [enabled]);

  if (!enabled) return null;

  const updatePrefs = (patch: Partial<PixelClockPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      savePixelClockPrefs(next);
      return next;
    });
  };

  const date = new Date(nowMs);
  const { time, period, ariaTime } = formatPixelClockTime(date, prefs);
  const fullDate = formatPixelClockDate(date, currentLocale());
  const colonLit = Math.floor(nowMs / 500) % 2 === 0;

  return (
    <div data-no-drag="true" className="shrink-0">
      <button
        ref={triggerRef}
        type="button"
        className={`topbar-pixel-clock${anchor ? " is-open" : ""}`}
        aria-label={t("Reloj digital: {time}", { time: ariaTime })}
        title={`${ariaTime} · ${fullDate}`}
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        onClick={() => setAnchor((prev) => (prev ? null : triggerRef.current?.getBoundingClientRect() ?? null))}
      >
        <PixelClockMatrix time={time} colonLit={colonLit} />
        {period && <span className="topbar-pixel-period">{period}</span>}
      </button>

      {anchor && (
        <AnchoredPopover
          anchor={anchor}
          label={t("Reloj digital")}
          width={Math.min(280, window.innerWidth - 16)}
          ignoreEl={triggerRef.current}
          onClose={() => {
            setAnchor(null);
            triggerRef.current?.focus({ preventScroll: true });
          }}
        >
          <div className="topbar-pixel-popover">
            <div className="topbar-pixel-popover-screen">
              <PixelClockMatrix time={time} colonLit={colonLit} />
              {period && <span className="topbar-pixel-period">{period}</span>}
            </div>
            <p className="topbar-pixel-popover-date">{fullDate}</p>
            <div className="topbar-pixel-popover-options">
              <button
                type="button"
                aria-pressed={prefs.use12h}
                className={`topbar-pixel-toggle${prefs.use12h ? " is-active" : ""}`}
                onClick={() => updatePrefs({ use12h: !prefs.use12h })}
              >
                {prefs.use12h ? "12 h (AM/PM)" : "24 h"}
              </button>
              <button
                type="button"
                aria-pressed={prefs.showSeconds}
                className={`topbar-pixel-toggle${prefs.showSeconds ? " is-active" : ""}`}
                onClick={() => updatePrefs({ showSeconds: !prefs.showSeconds })}
              >
                {prefs.showSeconds ? t("Con segundos") : t("Sin segundos")}
              </button>
            </div>
          </div>
        </AnchoredPopover>
      )}
    </div>
  );
};
