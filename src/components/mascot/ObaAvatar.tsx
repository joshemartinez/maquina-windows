import piCodingAgent from "../../assets/avatars/pi-coding-agent.svg";
import React, { useEffect, useRef } from "react";
import { mountAvatar, prefersReducedMotion, type AvatarMaterial, type AvatarOptions, type MountedAvatar } from "open-bot-avatar/dom";
import { avatarFrame, type AvatarMood, type AvatarState } from "open-bot-avatar";
import { fluffy } from "open-bot-avatar/materials/fluffy";
import { glass } from "open-bot-avatar/materials/glass";
import type { BotMaterial } from "../../lib/mascot/materials";
import { useMaterialReady } from "../../lib/mascot/materialWarmup";
import type { ObaDefinition } from "../../lib/mascot/obaBots";
import type { Turn } from "../../lib/mascot/characters";
import { dizzyPose, drainDizzy, MATERIAL_SURPRISE_STEP_COUNT, stepBoost, SURPRISE_STEP_COUNT, surpriseAt, surpriseSteps, type DizzyMeter } from "../../lib/mascot/dizzy";
import { engineState } from "../../lib/mascot/obaBots";

const rad = (deg: number) => (deg * Math.PI) / 180;

/** The engine's own material for a stored name (the same object every time, as the engine asks) */
const engineMaterial = (m: BotMaterial | undefined): AvatarMaterial => (m === "fluffy" ? fluffy : m === "glass" ? glass : "flat");

interface Props {
  definition: ObaDefinition;
  color: string;
  eyeColor: string;
  /** The body's finish: flat (default), fur or glass; fur and glass need WebGL2 and draw flat without it */
  material?: BotMaterial;
  /** Open Bot Avatar agent state: idle, thinking, working, waiting, blocked or done */
  state?: AvatarState;
  /** Open Bot Avatar mood: neutral or happy (shapes eyes on any state; hops in idle) */
  mood?: AvatarMood;
  /** Extra turn in degrees on top of the engine's resting view: y turns left/right (yaw), x tips (pitch) */
  turn?: Pick<Turn, "x" | "y">;
  /** Eyes look and body turns toward the pointer */
  follow?: boolean;
  /** Hold the current gaze while dragging to rotate */
  holdGaze?: boolean;
  /** Volume/extrusion amount 0..14 (6 = natural depth, 0 = flat) */
  depth?: number;
  /** true or false to force less or full motion; "system" follows the computer's setting */
  reducedMotion?: boolean | "system";
  /** One static SVG, no animation */
  still?: boolean;
  /** Shaking it makes it dizzy: while this meter is above 0 its big eyes roll round and its body sways (engine options only) */
  dizzy?: DizzyMeter;
  /** Being carried (with `dizzy`): its eyes grow much bigger and shrink back slowly once let go (the definition's own eye scale, checked by the engine) */
  surprised?: boolean;
  label: string;
  /** px, or "100%" to fill the parent */
  size: number | "100%";
}

/**
 * An Open Bot Avatar character (`open-bot-avatar` v0.3+), drawn and animated entirely by the engine: its eyes, its
 * resting view, its states, moods, gaze and motion. Maquina only passes options through.
 */
// Keep the supplied Pi Coding Agent brand mark identical in every state.
export const ObaAvatar: React.FC<Props> = (props) => {
  if (props.definition.id === "pi-coding-agent") {
    return <img src={piCodingAgent} alt={props.label} draggable={false} style={{ width: props.size, height: props.size }} />;
  }
  return <AnimatedObaAvatar {...props} />;
};

const AnimatedObaAvatar: React.FC<Props> = ({
  definition,
  color,
  eyeColor,
  material,
  state = "idle",
  mood = "neutral",
  turn,
  follow = false,
  holdGaze = false,
  depth,
  reducedMotion = "system",
  still = false,
  dizzy,
  surprised = false,
  label,
  size,
}) => {
  const host = useRef<HTMLDivElement>(null);
  const mounted = useRef<MountedAvatar | null>(null);
  // fur and glass are handed to the engine once their shaders are compiled in the background (flat until then),
  // so the engine's first link never freezes the app
  const materialReady = useMaterialReady(material);
  const finish = materialReady ? material : undefined;
  // how many eye sizes it passes through when carried: many for a flat body, fewer when each one rebuilds a material
  const eyeSteps = finish ? MATERIAL_SURPRISE_STEP_COUNT : SURPRISE_STEP_COUNT;
  const eyeStepsRef = useRef(eyeSteps);
  eyeStepsRef.current = eyeSteps;

  // the bigger-eyed sizes are built once, one per idle moment, for bots that can be carried, so grabbing one or
  // letting it go does not stutter
  useEffect(() => {
    if (!dizzy || still) return;
    const all = surpriseSteps(definition, eyeSteps);
    let i = 0;
    let handle = 0;
    const later = (fn: () => void) => (window.requestIdleCallback ? window.requestIdleCallback(fn, { timeout: 3000 }) : window.setTimeout(fn, 200));
    const run = () => {
      try {
        avatarFrame(all[i], { depth });
      } catch {
        // that size is drawn when it is first needed
      }
      if (++i < all.length) handle = later(run);
    };
    handle = later(run);
    return () => (window.cancelIdleCallback ? window.cancelIdleCallback(handle) : window.clearTimeout(handle));
  }, [dizzy, still, definition, depth, eyeSteps]);

  /** 0 its own eyes .. 1 the biggest; eased by the loop below */
  const boost = useRef(0);
  const surprisedRef = useRef(surprised);
  surprisedRef.current = surprised;
  const ownDef = useRef(definition);
  ownDef.current = definition;
  const shown = dizzy && !still ? surpriseAt(definition, boost.current, eyeSteps) : definition;

  const yaw = turn?.y ? rad(turn.y) : 0;
  const pitch = turn?.x ? rad(turn.x) : 0;
  const options: AvatarOptions = {
    definition: shown,
    color,
    eyeColor,
    material: engineMaterial(finish),
    state: engineState(state),
    mood,
    view: { yaw, pitch },
    lookAt: null,
    followPointer: follow,
    holdGaze,
    depth,
    reducedMotion,
    still,
    label,
  };
  const optsRef = useRef(options);
  optsRef.current = options;

  useEffect(() => {
    if (!host.current) return;
    mounted.current = mountAvatar(host.current, optsRef.current);
    return () => {
      mounted.current?.destroy();
      mounted.current = null;
    };
  }, []);

  useEffect(() => {
    mounted.current?.update(optsRef.current);
  }, [shown, color, eyeColor, finish, state, mood, yaw, pitch, depth, follow, holdGaze, reducedMotion, still, label]);

  // carried or dizzy: one loop only while something moves, driving the engine directly (no React render per frame).
  // The eyes grow when it is grabbed and shrink back slowly; while dizzy they roll round and the body sways.
  const wakeRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!dizzy || still) return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = 0;
      const avatar = mounted.current;
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
      last = now;
      const base = optsRef.current;
      const reduced = base.reducedMotion === "system" ? prefersReducedMotion() : base.reducedMotion === true;
      const level = reduced ? (dizzy.level = 0) : drainDizzy(dizzy, dt);
      const target = surprisedRef.current || level > 0 ? 1 : 0;
      boost.current = reduced ? target : stepBoost(boost.current, target, dt);
      if (!avatar) return;
      const definition = surpriseAt(ownDef.current, boost.current, eyeStepsRef.current);
      if (level > 0) {
        const pose = dizzyPose(level, now / 1000);
        avatar.update({
          definition,
          lookAt: pose.lookAt,
          view: { yaw: (base.view?.yaw ?? 0) + rad(pose.yaw), pitch: (base.view?.pitch ?? 0) + rad(pose.pitch) },
        });
      } else {
        avatar.update({ ...base, definition });
      }
      if (level > 0 || boost.current !== target) raf = requestAnimationFrame(tick);
      else last = 0;
    };
    const wake = () => {
      if (!raf) raf = requestAnimationFrame(tick);
    };
    wakeRef.current = wake;
    dizzy.onWake = wake;
    wake();
    return () => {
      if (dizzy.onWake === wake) dizzy.onWake = null;
      wakeRef.current = () => {};
      cancelAnimationFrame(raf);
    };
  }, [dizzy, still]);
  // grabbed or let go: the loop eases the eyes to their new size
  useEffect(() => {
    wakeRef.current();
  }, [surprised]);

  const dim = size === "100%" ? { width: "100%", height: "100%" } : { width: size, height: size };
  return <div ref={host} style={dim} />;
};
