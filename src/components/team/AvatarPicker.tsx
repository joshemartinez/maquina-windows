import React, { useMemo } from "react";
import { Monitor } from "lucide-react";
import { AvatarImage } from "../mascot/AvatarImage";
import { allObaBots, OBA_BOTS, OBA_DEFAULT_EYES, type ObaBot } from "../../lib/mascot/obaBots";
import { OBA_GROUPS } from "../../lib/mascot/obaGroups";
import { useCustomBotsStore } from "../../store/useCustomBotsStore";
import { resolveObaSource, useMascotStore, type MascotSource } from "../../store/useMascotStore";

interface Choice {
  key: string;
  name: string;
  source: MascotSource;
}

/** Same avatar? (a library bot recoloured is still the same one) */
export function sameAvatar(a: MascotSource | null | undefined, b: MascotSource | null | undefined): boolean {
  const ra = resolveObaSource(a);
  const rb = resolveObaSource(b);
  return Boolean(ra && rb && ra.id === rb.id);
}

/** Every Open Bot Avatar Maquina can draw, to give one to a bot. */
export const AvatarPicker: React.FC<{ value: MascotSource | null; onChange: (s: MascotSource | null) => void }> = ({ value, onChange }) => {
  const customs = useCustomBotsStore((s) => s.bots);
  const desk = useMascotStore((s) => s.source);

  // the library comes in the same categories as the bot studio (Agentes, Animales, Comida…); custom bots go last
  const groups = useMemo<{ title?: string; items: Choice[] }[]>(() => {
    const toChoice = (b: ObaBot): Choice => ({ key: b.id, name: b.name, source: { kind: "oba", id: b.id, color: b.color, eyeColor: b.eyeLook?.color ?? OBA_DEFAULT_EYES } });
    const all = allObaBots(customs);
    const byId = new Map(all.map((b) => [b.id, b]));
    const seen = new Set<string>();
    const out: { title?: string; items: Choice[] }[] = [];
    for (const g of OBA_GROUPS) {
      const items = g.ids.flatMap((id) => (byId.has(id) ? (seen.add(id), [toChoice(byId.get(id)!)]) : []));
      if (items.length) out.push({ title: g.title, items });
    }
    const builtIn = new Set(OBA_BOTS.map((b) => b.id));
    const others = all.filter((b) => !seen.has(b.id) && builtIn.has(b.id));
    if (others.length) out.push({ title: "Otros", items: others.map(toChoice) });
    const yours = all.filter((b) => !seen.has(b.id) && !builtIn.has(b.id));
    if (yours.length) out.push({ title: "Tuyos", items: yours.map(toChoice) });
    return out;
  }, [customs]);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => onChange(structuredClone(desk))}
          title="El que tiene ahora el bot del escritorio"
          className="flex h-6 items-center gap-1.5 rounded px-2 text-[11px] text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer"
        >
          <Monitor className="h-3 w-3" /> Usar el del escritorio
        </button>
        {value && (
          <button type="button" onClick={() => onChange(null)} className="h-6 rounded px-2 text-[11px] text-neutral-500 hover:bg-neutral-900 hover:text-white cursor-pointer">
            Quitar
          </button>
        )}
      </div>
      {groups.length === 0 ? (
        <p className="text-[11px] text-neutral-500">Aún no has creado avatares. Créalos en Personalizar el bot.</p>
      ) : (
        <div className="space-y-3">
          {groups.map((g, gi) => (
            <section key={g.title ?? gi}>
              {g.title && <h4 className="px-1 pb-1.5 text-[12px] font-semibold text-neutral-400">{g.title}</h4>}
              <div className="grid grid-cols-[repeat(auto-fill,minmax(52px,1fr))] gap-1">
                {g.items.map((c) => {
                  const on = sameAvatar(value, c.source);
                  return (
                    <button
                      key={c.key}
                      type="button"
                      title={c.name}
                      aria-pressed={on}
                      onClick={() => onChange(value?.material ? { ...c.source, material: value.material } : c.source)}
                      className={`flex h-[52px] items-center justify-center rounded-lg cursor-pointer ${on ? "ring-2 ring-[var(--tint)]" : "hover:bg-neutral-900"}`}
                    >
                      <AvatarImage source={c.source} size={40} label={c.name} />
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
};
