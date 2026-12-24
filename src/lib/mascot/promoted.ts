import { OBA_BOTS } from "./obaBots.ts";
import { useCustomBotsStore } from "../../store/useCustomBotsStore.ts";
import { useMascotStore } from "../../store/useMascotStore.ts";

/**
 * A bot of yours whose silhouette is now part of the library (Godot was the first) is not yours any more: it is
 * dropped, and the Director keeps looking the same by pointing at the bundled one. Only an exact copy is taken over:
 * if you changed its eyes, it is still a bot of your own.
 */
export function adoptPromotedBots(): void {
  const store = useCustomBotsStore.getState();
  for (const bot of [...store.bots]) {
    const builtIn = OBA_BOTS.find(
      (b) => b.def.body.path === bot.path && b.def.eyes.x === bot.eyes.x && b.def.eyes.y === bot.eyes.y && b.def.eyes.spacing === bot.eyes.spacing && b.def.eyes.scale === bot.eyes.scale
    );
    if (!builtIn) continue;
    const mascot = useMascotStore.getState();
    const source = mascot.source;
    // the Director's bot now points at the bundled library silhouette, keeping its colours
    if (source.kind === "oba" && source.id === bot.id) {
      mascot.setSource({ kind: "oba", id: builtIn.id, color: source.color, eyeColor: source.eyeColor });
    }
    store.remove(bot.id);
  }
}
