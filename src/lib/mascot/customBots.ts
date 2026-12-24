import { useCustomBotsStore } from "../../store/useCustomBotsStore";
import { useMascotStore } from "../../store/useMascotStore";
import { OBA_BOTS, OBA_DEFAULT_EYES } from "./obaBots";
import { check, MAX_CUSTOM, toDefinition, uniqueId, type CustomBot, type Eyes } from "./obaCustom";

export type Created = { ok: true; bot: CustomBot } | { ok: false; errors: string[] };

/** Makes one of your Open Bot Avatar silhouettes the Director's bot */
export const selectCustomBot = (c: CustomBot) =>
  useMascotStore.getState().setSource({ kind: "oba", id: c.id, color: c.color, eyeColor: OBA_DEFAULT_EYES });

/** Saves a new bot of yours (checked again here) and, unless told otherwise, makes it the Director's */
export function createCustomBot(name: string, path: string, eyes: Eyes, color: string, select = true): Created {
  const store = useCustomBotsStore.getState();
  if (store.bots.length >= MAX_CUSTOM) return { ok: false, errors: ["you already have the maximum number of bots of your own: delete one to create another"] };
  const id = uniqueId(name, [...OBA_BOTS.map((b) => b.id), ...store.bots.map((b) => b.id)]);
  const r = check(toDefinition({ id, name, path, eyes }));
  if (!r.ok) return { ok: false, errors: r.errors };
  const bot: CustomBot = { id, name: r.def.name, path: r.def.body.path, eyes: r.def.eyes, color };
  if (!store.add(bot)) return { ok: false, errors: ["it could not be saved"] };
  if (select) selectCustomBot(bot);
  return { ok: true, bot };
}
