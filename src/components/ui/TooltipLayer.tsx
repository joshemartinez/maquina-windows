import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLanguage } from "../../lib/i18n";
import { splitShortcut } from "../../lib/tooltipText";

/**
 * The tooltips of the whole app. Every element that has a `title` gets this one, drawn like the rest of the interface,
 * instead of the system's grey box: while the pointer is over an element its title is taken off (so the system does
 * not draw its own) and put back when the pointer leaves. Nothing has to change where the titles are written.
 * An element (or a part of the page) can opt out with `data-no-tooltip`.
 */

/** Wait before the first tooltip; moving to a neighbour shows its tooltip right away */
const SHOW_MS = 380;
const CHAIN_MS = 450;
const GAP = 8;
const MARGIN = 8;
const SKIP = ".xterm, [data-no-tooltip]";

interface Shown {
  text: string;
  rect: DOMRect;
}

const saved = new WeakMap<Element, string>();

export const TooltipLayer: React.FC = () => {
  const [shown, setShown] = useState<Shown | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number; caret: number; above: boolean } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const lang = useLanguage((s) => s.lang);

  const active = useRef<Element | null>(null);
  const timer = useRef(0);
  const lastHidden = useRef(0);
  const visible = useRef(false);
  const watcher = useRef<MutationObserver | null>(null);

  useEffect(() => {
    const textOf = (el: Element) => el.getAttribute("title") ?? saved.get(el) ?? "";

    const restore = (el: Element) => {
      const text = saved.get(el);
      el.removeAttribute("data-has-tip");
      if (text !== undefined) {
        saved.delete(el);
        // React may have written a newer title meanwhile: that one wins
        if (!el.hasAttribute("title")) el.setAttribute("title", text);
      }
    };

    const hide = () => {
      window.clearTimeout(timer.current);
      watcher.current?.disconnect();
      const el = active.current;
      active.current = null;
      if (el) restore(el);
      if (visible.current) lastHidden.current = Date.now();
      visible.current = false;
      setShown(null);
      setPlace(null);
    };

    const reveal = (el: Element) => {
      const text = textOf(el).trim();
      if (!text || !el.isConnected) return;
      visible.current = true;
      setShown({ text, rect: el.getBoundingClientRect() });
    };

    const strip = (el: Element) => {
      const title = el.getAttribute("title");
      if (title !== null) {
        saved.set(el, title);
        el.removeAttribute("title");
      }
      el.setAttribute("data-has-tip", "");
    };

    const onOver = (e: Event) => {
      const target = e.target as Element | null;
      if (!target || !(target instanceof Element)) return;
      const el = target.closest("[title], [data-has-tip]");
      if (el === active.current) return;
      if (active.current) hide();
      if (!el || el.closest(SKIP) || !textOf(el).trim()) return;
      active.current = el;
      strip(el);
      // a title that React rewrites while the pointer is on it (a toggle button) must not bring the system tooltip back
      watcher.current ??= new MutationObserver(() => {
        const cur = active.current;
        if (!cur) return;
        const fresh = cur.getAttribute("title");
        if (fresh !== null) {
          saved.set(cur, fresh);
          cur.removeAttribute("title");
          if (visible.current) reveal(cur);
        }
      });
      watcher.current.observe(el, { attributes: true, attributeFilter: ["title"] });
      const quick = Date.now() - lastHidden.current < CHAIN_MS;
      window.clearTimeout(timer.current);
      if (quick) reveal(el);
      else timer.current = window.setTimeout(() => active.current === el && reveal(el), SHOW_MS);
    };

    const onOut = (e: Event) => {
      const el = active.current;
      if (!el) return;
      const to = (e as PointerEvent).relatedTarget as Node | null;
      if (to && el.contains(to)) return;
      hide();
    };

    // anything that starts a gesture puts the tooltip away
    const events: [string, EventListener, boolean?][] = [
      ["pointerover", onOver, true],
      ["pointerout", onOut, true],
      ["pointerdown", hide, true],
      ["keydown", hide, true],
      ["wheel", hide, true],
      ["scroll", hide, true],
      ["contextmenu", hide, true],
      ["dragstart", hide, true],
      ["blur", hide],
    ];
    for (const [name, fn, capture] of events) window.addEventListener(name, fn, capture ? { capture: true, passive: true } : undefined);
    document.addEventListener("visibilitychange", hide);
    return () => {
      hide();
      for (const [name, fn, capture] of events) window.removeEventListener(name, fn, capture ? { capture: true } : undefined);
      document.removeEventListener("visibilitychange", hide);
      watcher.current?.disconnect();
    };
  }, []);

  // changing the language with a tooltip open would show it in the old one
  useEffect(() => {
    window.dispatchEvent(new Event("blur"));
  }, [lang]);

  // place it once its size is known: under the control, or over it when there is no room; never off the screen
  useLayoutEffect(() => {
    if (!shown || !boxRef.current) return;
    const box = boxRef.current.getBoundingClientRect();
    const { rect } = shown;
    const above = rect.bottom + GAP + box.height > window.innerHeight - MARGIN && rect.top - GAP - box.height > MARGIN;
    const top = above ? rect.top - GAP - box.height : rect.bottom + GAP;
    const centre = rect.left + rect.width / 2;
    const left = Math.max(MARGIN, Math.min(centre - box.width / 2, window.innerWidth - box.width - MARGIN));
    const caret = Math.max(10, Math.min(centre - left - 4, box.width - 18));
    setPlace({ left, top, caret, above });
  }, [shown]);

  if (!shown) return null;
  const { text, keys } = splitShortcut(shown.text);

  return createPortal(
    <div
      ref={boxRef}
      role="tooltip"
      data-no-i18n
      style={{ left: place?.left ?? 0, top: place?.top ?? 0, visibility: place ? "visible" : "hidden" }}
      className="tooltip-enter menu-glass pointer-events-none fixed z-[2000] flex max-w-[300px] items-center gap-2 rounded-lg border border-neutral-800 px-2.5 py-1.5 text-[11px] font-medium leading-snug text-neutral-200 shadow-2xl select-none"
    >
      <span
        aria-hidden
        style={{ left: place?.caret ?? 0 }}
        className={`absolute h-2 w-2 rotate-45 bg-neutral-950 border-neutral-800 ${place?.above ? "-bottom-[4px] border-b border-r" : "-top-[4px] border-l border-t"}`}
      />
      <span className="relative whitespace-pre-line break-words">{text}</span>
      {keys && <span className="kbd relative shrink-0 !h-4 !min-w-0 !px-1 text-[10px]">{keys}</span>}
    </div>,
    document.body
  );
};
