import React, { useCallback, useEffect, useRef, useState } from "react";
import { turnByDrag, type MascotState, type Turn } from "../../lib/mascot/characters";
import { createDizzyMeter, endShake, feedShake, VERY_DIZZY } from "../../lib/mascot/dizzy";
import { defaultObaSource, getObaBot, obaStateFor } from "../../lib/mascot/obaBots";
import { ObaAvatar } from "./ObaAvatar";
import { MascotMenu } from "./MascotMenu";
import { useCustomBotsStore } from "../../store/useCustomBotsStore";
import { obaReducedMotion } from "../../lib/mascot/motion";
import { BOT_BASE_SIZE, resolveObaSource, useMascotStore } from "../../store/useMascotStore";
import { useStudioStore } from "../../store/useStudioStore";
import { MascotQuickChat } from "./MascotQuickChat";
import { useMascotChatter } from "./useMascotChatter";
import { useVoiceStore } from "../../store/useVoiceStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useTeamStore } from "../../store/useTeamStore";
import { useActiveBotStore } from "../../store/useActiveBotStore";

/** Width in px of the mascot at scale 1 and 100 % zoom of the board */
const BASE = BOT_BASE_SIZE;
/** Where it appears the first time, and when it is called back, measured from the board's left edge */
const HOME_X = 150;
const HOME_MARGIN = 14;

let greeted = false;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const excerpt = (text: string, max = 150): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

interface Note {
  id: number;
  text: string;
  /** said on its own (a joke, a curiosity…), not something the Director is doing */
  chatter?: boolean;
}

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The part of the screen where the board is drawn */
function boardRect(): Rect {
  const el = document.querySelector<HTMLElement>('[data-board="canvas"]');
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : { left: 0, top: 44, right: window.innerWidth, bottom: window.innerHeight };
}

/**
 * The desktop/board mascot, powered by Open Bot Avatar. It stands ON the board (or follows the view in tiling mode),
 * shows what the active bot is doing via Open Bot Avatar states & moods, and speaks in a bubble.
 */
export const MascotLayer: React.FC = () => {
  const enabled = useMascotStore((s) => s.enabled);
  const scale = useMascotStore((s) => s.scale);
  const depth = useMascotStore((s) => s.depth);
  const bubbleOn = useMascotStore((s) => s.bubble);
  const hideWhileRecording = useMascotStore((s) => s.hideWhileRecording);
  const sleepAfter = useMascotStore((s) => s.sleepAfter);
  const turn = useMascotStore((s) => s.turn);
  const followView = useMascotStore((s) => s.followView);
  const patchPrefs = useMascotStore((s) => s.patchPrefs);
  const source = useMascotStore((s) => s.source);
  const places = useMascotStore((s) => s.places);
  const tilingPos = useMascotStore((s) => s.tilingPos);
  const homeTick = useMascotStore((s) => s.homeTick);
  const setPlace = useMascotStore((s) => s.setPlace);
  const setTilingPos = useMascotStore((s) => s.setTilingPos);
  const recording = useStudioStore((s) => s.phase !== "idle");

  const workspaceId = useWorkspaceStore((s) => s.getActiveWorkspace().id);
  const layoutMode = useWorkspaceStore((s) => s.getActiveWorkspace().layoutMode);
  const viewport = useWorkspaceStore((s) => s.getActiveWorkspace().viewport);

  const quickOpen = useMascotStore((s) => s.quickOpen);
  const setQuick = useMascotStore((s) => s.setQuick);
  const activeBotId = useActiveBotStore((s) => s.id);
  const activeBot = useTeamStore((s) => s.agents.find((a) => a.id === activeBotId));
  const storedProgress = useTeamStore((s) => s.progress[activeBotId]);
  const botProgress = storedProgress ?? [];
  const lastMessage = useTeamStore((s) => s.last[activeBotId]);
  const pendingRequest = useTeamStore((s) => s.requests.find((r) => r.agentId === activeBotId));
  const busy = activeBot?.status === "working" || activeBot?.status === "waiting";
  const voice = useVoiceStore((s) => s.status);

  /** while it is being turned with the right button: where it is turned to right now */
  const [turning, setTurning] = useState<Turn | null>(null);
  // your own bots can change while one of them is active: redraw when they do
  useCustomBotsStore((s) => s.bots);
  const resolved = resolveObaSource(source) ?? defaultObaSource();
  const oba = getObaBot(resolved.id) ?? getObaBot(defaultObaSource().id)!;

  const followCursor = useMascotStore((s) => s.followCursor);
  const motion = useMascotStore((s) => s.motion);
  const heading = turning ?? turn;

  const [win, setWin] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  // shaking it while you carry it makes it dizzy
  const [dizzy] = useState(createDizzyMeter);
  const [gliding, setGliding] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // standing on the board (moves and grows with it) unless tiling mode, or you asked it to follow you around
  const canvas = layoutMode === "canvas" && !followView;
  const zoom = canvas ? viewport.zoom : 1;
  const k = clamp(zoom, 0.4, 2.5);
  const size = BASE * scale * k;
  const rect = boardRect();

  useEffect(() => {
    const onResize = () => setWin({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  /* ---- where it stands: board coordinates in canvas mode, screen coordinates in tiling mode ---- */
  const toWorld = useCallback((sx: number, sy: number) => ({ x: (sx - rect.left - viewport.x) / zoom, y: (sy - rect.top - viewport.y) / zoom }), [rect.left, rect.top, viewport.x, viewport.y, zoom]);
  /** Where its feet should be so it stands near the lower left of what you are looking at */
  const homeFeet = useCallback(() => ({ sx: rect.left + HOME_X, sy: rect.bottom - HOME_MARGIN }), [rect.left, rect.bottom]);

  const savedWorld = places[workspaceId];
  const feet = (() => {
    if (!canvas) return null;
    if (drag) return { sx: drag.x, sy: drag.y };
    if (savedWorld) return { sx: rect.left + viewport.x + savedWorld.x * zoom, sy: rect.top + viewport.y + savedWorld.y * zoom };
    return homeFeet();
  })();
  // its first time on this board: it settles where you are looking
  useEffect(() => {
    if (!canvas || savedWorld) return;
    const h = homeFeet();
    setPlace(workspaceId, toWorld(h.sx, h.sy));
  }, [canvas, savedWorld, workspaceId, homeFeet, toWorld, setPlace]);

  // "bring it here": it walks over to where you are looking
  const lastHome = useRef(homeTick);
  useEffect(() => {
    if (lastHome.current === homeTick) return;
    lastHome.current = homeTick;
    setGliding(true);
    if (canvas) {
      const h = homeFeet();
      setPlace(workspaceId, toWorld(h.sx, h.sy));
    } else {
      setTilingPos(null);
    }
    const t = setTimeout(() => setGliding(false), 700);
    return () => clearTimeout(t);
  }, [homeTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // tiling mode has no moving board: it stands at a fixed place on the screen
  const tilingHome = { x: HOME_X, y: win.h - size - 8 };
  const flat = canvas ? null : drag ? { x: drag.x, y: drag.y } : tilingPos ?? tilingHome;
  const left = canvas ? (feet as { sx: number }).sx - size / 2 : clamp((flat as { x: number }).x, -size * 0.2, win.w - size * 0.7);
  const top = canvas ? (feet as { sy: number }).sy - size : clamp((flat as { y: number }).y, 44, win.h - size * 0.6);

  /* ---- what it feels ---- */
  const pending = pendingRequest;
  const running = botProgress[botProgress.length - 1];
  const reading = running && /leer|read|list|search|buscar|get|find|ls|cat|show|status/i.test(running);
  const mood: MascotState = pending ? "asking" : running ? (reading ? "searching" : "working") : busy ? "thinking" : voice === "recording" ? "listening" : voice === "transcribing" || voice === "loading" ? "thinking" : "idle";
  const status =
    pending
      ? excerpt(pending.question, 90)
      : running
      ? excerpt(running, 90)
      : busy
      ? "Pensando…"
      : voice === "recording"
      ? "Te escucho…"
      : voice === "transcribing"
      ? "Pasando tu voz a texto…"
      : null;

  const [flash, setFlash] = useState<{ state: MascotState; id: number } | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const react = useCallback((state: MascotState, ms: number) => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    const id = Date.now();
    setFlash({ state, id });
    flashTimer.current = setTimeout(() => setFlash((f) => (f && f.id === id ? null : f)), ms);
  }, []);

  // asleep when nobody has done anything for a while; any activity wakes it
  const lastActivity = useRef(Date.now());
  const [asleep, setAsleep] = useState(false);
  const asleepRef = useRef(false);
  asleepRef.current = asleep;
  useEffect(() => {
    const wake = () => {
      lastActivity.current = Date.now();
      if (asleepRef.current) {
        setAsleep(false);
        react("waking", 1700);
      }
    };
    window.addEventListener("pointerdown", wake, { passive: true });
    window.addEventListener("keydown", wake, { passive: true });
    window.addEventListener("pointermove", wake, { passive: true });
    const timer = setInterval(() => {
      if (sleepAfter > 0 && Date.now() - lastActivity.current > sleepAfter * 1000) setAsleep(true);
    }, 4000);
    return () => {
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", wake);
      window.removeEventListener("pointermove", wake);
      clearInterval(timer);
    };
  }, [sleepAfter, react]);
  // work keeps it awake
  useEffect(() => {
    if (mood !== "idle") lastActivity.current = Date.now();
  }, [mood]);

  const say = useCallback((text: string, ms = 6500, chatter = false) => {
    if (noteTimer.current) clearTimeout(noteTimer.current);
    const id = Date.now();
    setNote({ id, text, chatter });
    noteTimer.current = setTimeout(() => setNote((n) => (n && n.id === id ? null : n)), ms);
  }, []);
  useEffect(
    () => () => {
      if (noteTimer.current) clearTimeout(noteTimer.current);
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    []
  );

  // the companion: jokes, curiosities, the project, tips; only when nothing else is going on
  const gate = useRef({ free: false, forced: false });
  gate.current = {
    free: !asleep && mood === "idle" && !quickOpen && !drag && !note,
    forced: !drag && !(hideWhileRecording && recording),
  };
  const companion = useMascotChatter({
    say: (text, ms) => say(text, ms, true),
    react,
    canSpeak: (forced) => (forced ? gate.current.forced : gate.current.free && gate.current.forced),
  });

  // the active bot finished: pleased if it went well, upset if it did not
  const wasBusy = useRef(busy);
  const lastError = useRef<string | null>(null);
  useEffect(() => {
    if (lastMessage?.kind === "error" && lastMessage.id !== lastError.current) {
      lastError.current = lastMessage.id;
      companion.cancel();
      react("failed", 4200);
      say(excerpt(lastMessage.text, 110));
    } else if (wasBusy.current && !busy && lastMessage && lastMessage.kind !== "error") {
      companion.cancel();
      react("done", 3800);
      say(lastMessage.kind === "out" ? excerpt(lastMessage.text) : "¡Listo!");
    }
    wasBusy.current = busy;
  }, [busy, lastMessage, react, say]);

  // first time it appears this session
  useEffect(() => {
    if (!enabled || greeted) return;
    greeted = true;
    const t = setTimeout(() => {
      react("hello", 2400);
      say(`¡Hola! Soy ${activeBot?.name ?? "tu bot"}. Pídeme lo que quieras.`, 5000);
    }, 900);
    return () => clearTimeout(t);
  }, [enabled, activeBot?.name, react, say]);

  const state: MascotState = drag ? "carried" : flash ? flash.state : mood !== "idle" ? mood : asleep ? "sleeping" : "idle";
  const presentation = obaStateFor(state);

  /* ---- poke, double poke, carry ---- */
  const press = useRef<{ x: number; y: number; id: number; moved: boolean; startFeet: { sx: number; sy: number }; at: { x: number; y: number } | null } | null>(null);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // a click opens the little dialog beside the active bot
  const toggleChat = () => {
    const opening = !useMascotStore.getState().quickOpen;
    setQuick(opening);
  };
  // hiding or recording with the dialog open must not leave it for later
  useEffect(() => {
    if (!enabled || (hideWhileRecording && recording)) setQuick(false);
  }, [enabled, hideWhileRecording, recording, setQuick]);
  const current = canvas ? (feet as { sx: number; sy: number }) : { sx: left + size / 2, sy: top + size };

  // right button: turn it in 3D through the engine's view: left-right turns it (yaw), up-down tips it (pitch).
  const spin = useRef<{ id: number; cx: number; cy: number; half: number; x0: number; y0: number; from: Turn; moved: boolean; turn: Turn } | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!enabled) setMenuAnchor(null);
  }, [enabled]);

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button === 2) {
      e.preventDefault();
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // the pointer is already gone
      }
      const r = e.currentTarget.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      spin.current = { id: e.pointerId, cx, cy, half: Math.max(30, r.width / 2), x0: e.clientX, y0: e.clientY, from: turn, moved: false, turn };
      return;
    }
    if (e.button !== 0) return;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // the pointer is already gone
    }
    press.current = { x: e.clientX, y: e.clientY, id: e.pointerId, moved: false, startFeet: current, at: null };
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const sp = spin.current;
    if (sp && sp.id === e.pointerId) {
      if (!sp.moved && Math.hypot(e.clientX - sp.x0, e.clientY - sp.y0) < 8) return;
      sp.moved = true;
      const next = turnByDrag(sp.from, e.clientX - sp.x0, e.clientY - sp.y0);
      sp.turn = next;
      setTurning(next);
      return;
    }
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    if (!p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 5) p.moved = true;
    if (p.moved) {
      const sx = p.startFeet.sx + e.clientX - p.x;
      const sy = p.startFeet.sy + e.clientY - p.y;
      p.at = canvas ? { x: sx, y: sy } : { x: sx - size / 2, y: sy - size };
      feedShake(dizzy, e.clientX, e.clientY, performance.now());
      setDrag(p.at);
    }
  };
  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const sp = spin.current;
    if (sp && sp.id === e.pointerId) {
      spin.current = null;
      setTurning(null);
      if (sp.moved) {
        patchPrefs({ turn: sp.turn });
      } else {
        setMenuAnchor(new DOMRect(sp.cx - sp.half, sp.cy - sp.half, sp.half * 2, sp.half * 2));
      }
      return;
    }
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    press.current = null;
    if (p.moved) {
      const at = p.at;
      setDrag(null);
      endShake(dizzy);
      if (dizzy.level > VERY_DIZZY) say("Todo me da vueltas…", 3000);
      if (at) {
        if (canvas) setPlace(workspaceId, toWorld(at.x, at.y));
        else setTilingPos({ x: at.x, y: at.y });
      }
      return;
    }
    if (clickTimer.current) {
      clearTimeout(clickTimer.current);
      clickTimer.current = null;
      react("giggle", 2600);
      return;
    }
    react("poked", 1000);
    clickTimer.current = setTimeout(() => {
      clickTimer.current = null;
      toggleChat();
    }, 230);
  };
  useEffect(() => () => void (clickTimer.current && clearTimeout(clickTimer.current)), []);

  if (!enabled || (hideWhileRecording && recording)) return null;
  if (left > win.w + 40 || left + size < -40 || top > win.h + 40 || top + size < -40) return null;

  const text = note?.chatter ? note.text : bubbleOn ? note?.text ?? status : null;
  const above = top > 110;

  return (
    <div
      data-native-overlay="clip"
      style={{
        width: size,
        height: size,
        transform: `translate3d(${left}px, ${top}px, 0)`,
        transition: gliding ? "transform 0.6s cubic-bezier(0.2, 0.8, 0.2, 1)" : "none",
      }}
      className="pointer-events-none fixed left-0 top-0 z-[39] select-none"
    >
      {menuAnchor && <MascotMenu anchor={menuAnchor} onClose={() => setMenuAnchor(null)} />}
      <div aria-hidden className="absolute bottom-[2%] left-1/2 h-[7%] w-[56%] -translate-x-1/2 rounded-[50%] bg-black/30 blur-[3px]" />
      <div className="absolute inset-0">
        <ObaAvatar
          definition={oba.def}
          color={resolved.color}
          eyeColor={resolved.eyeColor}
          material={resolved.material}
          state={presentation.state}
          mood={presentation.mood}
          turn={heading}
          depth={depth}
          follow={followCursor}
          holdGaze={turning !== null}
          dizzy={dizzy}
          surprised={drag !== null}
          reducedMotion={obaReducedMotion(motion)}
          size="100%"
          label={`Bot: ${activeBot?.name ?? "sin nombre"}`}
        />
      </div>

      <div
        role="button"
        tabIndex={0}
        aria-label={`${activeBot?.name ?? "Bot"}: hablarle (clic) o moverlo (arrastrar)`}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => { spin.current = null; press.current = null; endShake(dizzy); setTurning(null); setDrag(null); }}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleChat();
          }
        }}
        style={{ left: "16%", right: "16%", top: "18%", bottom: "8%", cursor: turning !== null ? "alias" : drag ? "grabbing" : "grab", touchAction: "none" }}
        className="pointer-events-auto absolute rounded-3xl outline-none focus-visible:ring-2 focus-visible:ring-white/60"
      />

      {quickOpen && <MascotQuickChat side={left + size + 6 + 288 > win.w - 8 && left - 6 - 288 > 8 ? "left" : "right"} />}

      {text && !quickOpen && (
        <div
          key={note?.id ?? text}
          role="status"
          data-native-overlay="clip"
          style={above ? { bottom: "100%", marginBottom: 2 } : { top: "100%", marginTop: 2 }}
          className="surface-enter pointer-events-none absolute left-1/2 w-max max-w-[260px] -translate-x-1/2"
        >
          <div className="relative rounded-xl border border-neutral-800 bg-neutral-950/95 px-3 py-2 text-xs leading-snug text-neutral-100 shadow-2xl backdrop-blur">
            {text}
            <span aria-hidden className={`absolute left-1/2 h-2.5 w-2.5 -translate-x-1/2 rotate-45 border-neutral-800 bg-neutral-950 ${above ? "-bottom-[6px] border-b border-r" : "-top-[6px] border-l border-t"}`} />
          </div>
        </div>
      )}
    </div>
  );
};
