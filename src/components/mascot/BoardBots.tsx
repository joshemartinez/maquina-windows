import React, { useRef, useState } from "react";
import { ObaAvatar } from "./ObaAvatar";
import type { MascotState } from "../../lib/mascot/characters";
import { defaultObaSource, getObaBot, obaStateFor } from "../../lib/mascot/obaBots";
import { obaReducedMotion } from "../../lib/mascot/motion";
import { createDizzyMeter, endShake, feedShake } from "../../lib/mascot/dizzy";
import { useCustomBotsStore } from "../../store/useCustomBotsStore";
import { BOT_BASE_SIZE, resolveObaSource, useMascotStore, type ExtraBot } from "../../store/useMascotStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useTeamStore } from "../../store/useTeamStore";
import { useActiveBotStore } from "../../store/useActiveBotStore";
import { usePreviewing } from "../../store/useBotAnimStore";
import { useStudioStore } from "../../store/useStudioStore";
import { boardRect, screenToBoard } from "../../lib/mascot/boardBots";
import { DockPopupMenu, type DockMenuItem } from "../dock/Dock";
import { DOCK_STYLE } from "../layout/BottomDock";
import type { TeamAgent } from "../../lib/team";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** What a bot of the team is doing -> how it looks */
const moodOf = (agent: TeamAgent): MascotState => (agent.status === "working" ? "working" : agent.status === "waiting" ? "asking" : "idle");

/** One more bot of the team standing on the board: drag it around, click it to talk to it (it becomes the Director's bot) */
const BoardBot: React.FC<{ agent: TeamAgent; slot: ExtraBot; workspaceId: string; size: number; feet: { sx: number; sy: number } }> = ({ agent, slot, workspaceId, size, feet }) => {
  const previewing = usePreviewing(agent.id);
  const state: MascotState = previewing ? "working" : moodOf(agent);
  const depth = useMascotStore((s) => s.depth);
  const followCursor = useMascotStore((s) => s.followCursor);
  const motion = useMascotStore((s) => s.motion);
  useCustomBotsStore((s) => s.bots);
  const resolved = resolveObaSource(agent.avatar) ?? defaultObaSource();
  const oba = getObaBot(resolved.id) ?? getObaBot(defaultObaSource().id)!;
  const presentation = obaStateFor(state);
  const [drag, setDrag] = useState<{ sx: number; sy: number } | null>(null);
  // shaking it while you carry it makes it dizzy
  const [dizzy] = useState(createDizzyMeter);
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const press = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);

  const talk = () => {
    const prev = useActiveBotStore.getState().id;
    const known = useTeamStore.getState().agents.some((a) => a.id === prev);
    useMascotStore.getState().swapExtra(workspaceId, agent.id, known ? prev : null);
    useActiveBotStore.getState().activate(agent);
    useMascotStore.getState().setQuick(true);
  };

  const at = drag ?? feet;
  const left = at.sx - size / 2;
  const top = at.sy - size;
  const rows: DockMenuItem[] = [
    { label: `Hablar con ${agent.name}`, onClick: talk },
    { separator: true },
    { label: "Quitar del pizarrón", onClick: () => useMascotStore.getState().removeExtra(workspaceId, agent.id) },
  ];

  return (
    <div data-native-overlay="clip" style={{ width: size, height: size, transform: `translate3d(${left}px, ${top}px, 0)` }} className="pointer-events-none fixed left-0 top-0 z-[38] select-none">
      {menu && <DockPopupMenu rows={rows} label={agent.name} anchor={menu} onClose={() => setMenu(null)} style={DOCK_STYLE} />}
      <div aria-hidden className="absolute bottom-[2%] left-1/2 h-[7%] w-[56%] -translate-x-1/2 rounded-[50%] bg-black/30 blur-[3px]" />
      <div className="absolute inset-0">
        <ObaAvatar
          definition={oba.def}
          color={resolved.color}
          eyeColor={resolved.eyeColor}
          material={resolved.material}
          state={presentation.state}
          mood={presentation.mood}
          depth={depth}
          follow={followCursor}
          reducedMotion={obaReducedMotion(motion)}
          size="100%"
          label={agent.name}
          dizzy={dizzy}
          surprised={drag !== null}
        />
      </div>
      <div
        role="button"
        tabIndex={0}
        aria-label={`${agent.name}: hablarle (clic) o moverlo (arrastrar)`}
        title={agent.name}
        onPointerDown={(e) => {
          if (e.button === 2) return;
          if (e.button !== 0) return;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // the pointer is already gone
          }
          press.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
        }}
        onPointerMove={(e) => {
          const p = press.current;
          if (!p || p.id !== e.pointerId) return;
          if (!p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 5) p.moved = true;
          if (p.moved) {
            feedShake(dizzy, e.clientX, e.clientY, performance.now());
            setDrag({ sx: feet.sx + e.clientX - p.x, sy: feet.sy + e.clientY - p.y });
          }
        }}
        onPointerUp={(e) => {
          const p = press.current;
          if (!p || p.id !== e.pointerId) return;
          press.current = null;
          endShake(dizzy);
          if (p.moved) {
            const end = { sx: feet.sx + e.clientX - p.x, sy: feet.sy + e.clientY - p.y };
            setDrag(null);
            useMascotStore.getState().moveExtra(workspaceId, slot.agentId, screenToBoard(end.sx, end.sy));
          } else talk();
        }}
        onPointerCancel={() => {
          press.current = null;
          endShake(dizzy);
          setDrag(null);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          setMenu(new DOMRect(r.left, r.top, r.width, r.height));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            talk();
          }
        }}
        style={{ left: "16%", right: "16%", top: "18%", bottom: "8%", cursor: drag ? "grabbing" : "grab", touchAction: "none" }}
        className="pointer-events-auto absolute rounded-3xl outline-none focus-visible:ring-2 focus-visible:ring-white/60"
      />
    </div>
  );
};

/** The extra bots of the active board (only on the board: tiling mode has no place for them) */
export const BoardBots: React.FC = () => {
  const enabled = useMascotStore((s) => s.enabled);
  const scale = useMascotStore((s) => s.scale);
  const hideWhileRecording = useMascotStore((s) => s.hideWhileRecording);
  const recording = useStudioStore((s) => s.phase !== "idle");
  const workspaceId = useWorkspaceStore((s) => s.getActiveWorkspace().id);
  const layoutMode = useWorkspaceStore((s) => s.getActiveWorkspace().layoutMode);
  const viewport = useWorkspaceStore((s) => s.getActiveWorkspace().viewport);
  const extras = useMascotStore((s) => s.extras[workspaceId]);
  const agents = useTeamStore((s) => s.agents);
  const activeId = useActiveBotStore((s) => s.id);

  if (!enabled || (hideWhileRecording && recording) || layoutMode !== "canvas" || !extras?.length) return null;
  const rect = boardRect();
  const size = BOT_BASE_SIZE * scale * clamp(viewport.zoom, 0.4, 2.5);
  return (
    <>
      {extras.map((slot) => {
        const agent = agents.find((a) => a.id === slot.agentId);
        // a bot that is the Director's one now, or that no longer exists, is not drawn twice
        if (!agent || agent.id === activeId) return null;
        const feet = { sx: rect.left + viewport.x + slot.x * viewport.zoom, sy: rect.top + viewport.y + slot.y * viewport.zoom };
        if (feet.sx < -size || feet.sx > window.innerWidth + size || feet.sy < -size || feet.sy > window.innerHeight + size * 2) return null;
        return <BoardBot key={slot.agentId} agent={agent} slot={slot} workspaceId={workspaceId} size={size} feet={feet} />;
      })}
    </>
  );
};
