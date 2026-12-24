import React, { useEffect, useMemo, useRef, useState } from "react";
import { Copy, FolderOpen, Loader2, Trash2, Upload, Wand2 } from "lucide-react";
import { useCustomBotsStore } from "../../store/useCustomBotsStore";
import { useMascotStore, type MascotSource } from "../../store/useMascotStore";
import { customObaBot, defaultObaSource, getObaBot, OBA_BOTS, OBA_DEFAULT_EYES, type ObaBot } from "../../lib/mascot/obaBots";
import { check, MAX_CUSTOM, parseBotJson, START_COLORS, toDefinition, type CustomBot, type Eyes } from "../../lib/mascot/obaCustom";
import { askAgent, botsFolder, DROP_AGENTS, stopWatching, sweep, useWatching, type DropAgent } from "../../lib/mascot/botDrop";
import { extractJson } from "../../lib/mascot/botDropText";
import { createCustomBot, selectCustomBot } from "../../lib/mascot/customBots";
import { isTauriEnvironment, openInExplorer } from "../../lib/tauriBridge";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { OBA_DESIGN_PROMPT } from "../../lib/mascot/obaPrompt";
import { toast } from "../../lib/toast";
import { Section, SliderRow } from "../studio/ui";
import { AvatarImage } from "./AvatarImage";

const button = "flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-200 hover:bg-neutral-900 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40";

/** Whether the active desktop bot is this custom silhouette */
const isCustom = (source: MascotSource, id: string) => source.kind === "oba" && source.id === id;

/** The Open Bot Avatar bots you made, to pick one */
export const MyBotsGrid: React.FC = () => {
  const customs = useCustomBotsStore((s) => s.bots);
  const source = useMascotStore((s) => s.source);
  const bots = useMemo(() => customs.filter((c) => customObaBot(c)), [customs]);
  if (bots.length === 0) return null;
  const card = (on: boolean) => `flex flex-col items-center gap-1 rounded-xl border p-1.5 cursor-pointer ${on ? "border-white bg-neutral-900" : "border-neutral-800 hover:border-neutral-600 hover:bg-neutral-900"}`;
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
      {bots.map((b) => {
        const on = isCustom(source, b.id);
        return (
          <button key={b.id} type="button" aria-label={`Personaje ${b.name}`} aria-pressed={on} onClick={() => selectCustomBot(b)} className={card(on)}>
            <AvatarImage source={{ kind: "oba", id: b.id, color: b.color, eyeColor: OBA_DEFAULT_EYES }} size={68} label={b.name} />
            <span className="w-full truncate text-center text-[11px] text-neutral-300">{b.name}</span>
          </button>
        );
      })}
    </div>
  );
};

interface Draft {
  name: string;
  path: string;
  eyes: Eyes;
}

/** Edits one of your bots. What you type is checked after a short pause, and only a valid bot is saved. */
const Editor: React.FC<{ bot: CustomBot }> = ({ bot }) => {
  const update = useCustomBotsStore((s) => s.update);
  const remove = useCustomBotsStore((s) => s.remove);
  const setSource = useMascotStore((s) => s.setSource);
  const [draft, setDraft] = useState<Draft>({ name: bot.name, path: bot.path, eyes: bot.eyes });
  const [errors, setErrors] = useState<string[]>([]);
  const [sure, setSure] = useState(false);
  const dirty = useRef(false);

  const change = (patch: Partial<Draft>) => {
    dirty.current = true;
    setDraft((d) => ({ ...d, ...patch }));
  };

  useEffect(() => {
    if (!dirty.current) return;
    const timer = setTimeout(() => {
      const r = check(toDefinition({ id: bot.id, ...draft }));
      if (r.ok) {
        setErrors([]);
        update(bot.id, { name: r.def.name, path: r.def.body.path, eyes: r.def.eyes });
      } else setErrors(r.errors);
    }, 140);
    return () => clearTimeout(timer);
    // the bot itself changes when this saves, so it is not a dependency
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  const minSpacing = Math.ceil(7 * draft.eyes.scale * 10) / 10;
  const eye = (patch: Partial<Eyes>) => change({ eyes: { ...draft.eyes, ...patch } });

  return (
    <Section title="Editar mi bot">
      <label className="flex flex-col items-stretch gap-2 px-1 text-xs">
        <span className="w-24 shrink-0 text-neutral-400">Nombre</span>
        <input
          value={draft.name}
          maxLength={40}
          onChange={(e) => change({ name: e.target.value })}
          aria-label="Nombre del bot"
          className="h-9 min-w-0 w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 text-xs text-neutral-100 outline-none focus:border-neutral-500"
        />
      </label>
      <div className="space-y-1 px-1">
        <label className="block text-xs text-neutral-400" htmlFor="custom-bot-path">
          Silueta (trazo SVG en una caja de 0 a 100)
        </label>
        <textarea
          id="custom-bot-path"
          value={draft.path}
          rows={4}
          spellCheck={false}
          onChange={(e) => change({ path: e.target.value })}
          className="w-full resize-y rounded-md border border-neutral-800 bg-neutral-900 p-2 font-mono text-[11px] leading-snug text-neutral-200 outline-none focus:border-neutral-500"
        />
      </div>
      <SliderRow label="Ojos: izquierda ↔ derecha" value={draft.eyes.x} min={10} max={90} step={0.5} onChange={(v) => eye({ x: v })} format={(v) => `${Math.round(v * 10) / 10}`} />
      <SliderRow label="Ojos: arriba ↔ abajo" value={draft.eyes.y} min={10} max={90} step={0.5} onChange={(v) => eye({ y: v })} format={(v) => `${Math.round(v * 10) / 10}`} />
      <SliderRow label="Separación" value={Math.max(minSpacing, draft.eyes.spacing)} min={minSpacing} max={40} step={0.5} onChange={(v) => eye({ spacing: v })} format={(v) => `${Math.round(v * 10) / 10}`} />
      <SliderRow
        label="Tamaño de los ojos"
        value={draft.eyes.scale}
        min={0.6}
        max={1.8}
        step={0.05}
        onChange={(v) => eye({ scale: v, spacing: Math.max(draft.eyes.spacing, Math.ceil(7 * v * 10) / 10) })}
        format={(v) => `${Math.round(v * 100)}%`}
      />
      {errors.length > 0 && (
        <div role="alert" className="space-y-0.5 rounded-md border border-red-900/60 bg-red-950/30 px-2.5 py-2 text-[11px] leading-snug text-red-300">
          <p>No se guardó este cambio, porque el bot no sería válido:</p>
          <ul className="list-disc pl-4 font-mono text-[10px] text-red-300/90">
            {errors.slice(0, 3).map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap gap-1.5 px-1">
        {sure ? (
          <>
            <button
              type="button"
              onClick={() => {
                const now = useMascotStore.getState().source;
                if (isCustom(now, bot.id)) setSource(defaultObaSource());
                remove(bot.id);
              }}
              className="flex h-7 items-center gap-1.5 rounded-md border border-red-800 px-2.5 text-[11px] text-red-300 hover:bg-red-950/40 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" /> Sí, eliminarlo
            </button>
            <button type="button" onClick={() => setSure(false)} className={button}>
              Cancelar
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setSure(true)} className={button}>
            <Trash2 className="h-3.5 w-3.5" /> Eliminar este bot
          </button>
        )}
      </div>
    </Section>
  );
};

/** The "Crear" tab: ask an agent to make an Open Bot Avatar bot, copy/edit one, import JSON, or copy the prompt for any AI */
export const CustomBotsPanel: React.FC = () => {
  const customs = useCustomBotsStore((s) => s.bots);
  const source = useMascotStore((s) => s.source);
  const watching = useWatching();
  const fileRef = useRef<HTMLInputElement>(null);
  const referenceRef = useRef<HTMLInputElement>(null);
  const [wanted, setWanted] = useState("");
  const [reference, setReference] = useState<File | null>(null);
  const [referenceUrl, setReferenceUrl] = useState("");
  const [asking, setAsking] = useState<DropAgent | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const desktop = isTauriEnvironment();

  useEffect(() => {
    if (!reference) { setReferenceUrl(""); return; }
    const url = URL.createObjectURL(reference);
    setReferenceUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [reference]);

  // a bot an agent left while this was closed is taken in as soon as you come back
  useEffect(() => {
    void sweep();
  }, []);

  const current = customs.find((c) => isCustom(source, c.id));
  const full = customs.length >= MAX_CUSTOM;

  const startAgent = async (agent: DropAgent) => {
    if (asking) return;
    setAgentError(null);
    setAsking(agent);
    try {
      await askAgent(agent, wanted, reference ?? undefined);
      toast("Agente abierto en una terminal: cuando guarde el bot, aparece aquí solo", "info", 7000);
    } catch (e) {
      setAgentError(String(e).replace(/^Error:\s*/, ""));
    } finally {
      setAsking(null);
    }
  };

  const openFolder = async () => {
    const dir = await botsFolder();
    if (dir) void openInExplorer(dir);
  };

  const make = (name: string, path: string, eyes: Eyes, color: string): boolean => {
    const r = createCustomBot(name, path, eyes, color);
    if (!r.ok) {
      setImportErrors(r.errors);
      return false;
    }
    return true;
  };

  const fromCurrent = () => {
    setImportErrors([]);
    const base: ObaBot | undefined = getObaBot(source.id) ?? OBA_BOTS.find((b) => b.id === "cloud") ?? OBA_BOTS[0];
    if (!base) return;
    const color = source.color || base.color;
    if (make(`Mi ${base.name}`, base.def.body.path, base.def.eyes, color)) toast("Listo: ahora edítalo aquí abajo", "info");
  };

  const importText = (text: string) => {
    const json = extractJson(text);
    setImportErrors([]);
    const r = parseBotJson(json);
    if (!r.ok) {
      setImportErrors(r.errors);
      return;
    }
    if (make(r.def.name, r.def.body.path, r.def.eyes, START_COLORS[customs.length % START_COLORS.length])) {
      setPasted("");
      toast(`Bot «${r.def.name}» importado`, "info");
    }
  };

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(OBA_DESIGN_PROMPT);
      toast("Prompt copiado. Pégalo en cualquier IA, dile qué objeto quieres y trae aquí el JSON que te devuelva", "info", 7000);
    } catch {
      toast("No se pudo copiar al portapapeles", "error");
    }
  };

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4">
        <Section title="Pídeselo a un agente de IA">
          <label className="flex flex-col items-stretch gap-2 px-1 text-xs">
            <span className="text-neutral-300">¿Qué bot?</span>
            <input
              value={wanted}
              maxLength={200}
              onChange={(e) => setWanted(e.target.value)}
              placeholder="Una llave inglesa, un pulpo, una pizza… (opcional)"
              aria-label="Qué bot quieres"
              className="h-9 min-w-0 w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 text-xs text-neutral-100 placeholder:text-neutral-600 outline-none focus:border-neutral-500"
            />
          </label>
          <div className="px-1 space-y-2">
            <input
              ref={referenceRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size === 0 || file.size > 5 * 1024 * 1024) {
                  setAgentError("Elige una imagen PNG, JPEG o WebP de hasta 5 MB.");
                  return;
                }
                setAgentError(null);
                setReference(file);
              }}
            />
            <button type="button" onClick={() => referenceRef.current?.click()} className={button}>
              <Upload className="h-3.5 w-3.5" /> {reference ? "Cambiar imagen de referencia" : "Agregar imagen de referencia"}
            </button>
            {reference && (
              <div className="flex items-center gap-2 text-xs text-neutral-300">
                {referenceUrl && <img src={referenceUrl} alt="Imagen de referencia" className="h-12 w-12 rounded-md object-cover" />}
                <span className="min-w-0 flex-1 truncate">{reference.name}</span>
                <button type="button" onClick={() => setReference(null)} className="text-neutral-400 hover:text-white">
                  Quitar
                </button>
              </div>
            )}
            <p className="text-[11px] text-neutral-500">Opcional · PNG, JPEG o WebP, hasta 5 MB. El agente usará la imagen como inspiración.</p>
          </div>
          <div className="flex flex-wrap gap-1.5 px-1">
            {DROP_AGENTS.map((id) => {
              const agent = AGENTS.find((a) => a.id === id);
              if (!agent) return null;
              return (
                <button key={id} type="button" disabled={!desktop || full || asking !== null} onClick={() => void startAgent(id)} className={button}>
                  <Logo agent={agent} className="h-3.5 w-3.5" /> {agent.label}
                </button>
              );
            })}
          </div>
          {!desktop && <p className="px-1 text-[11px] text-neutral-500">Esto necesita la app de escritorio.</p>}
          {full && <p className="px-1 text-[11px] text-neutral-500">Ya tienes el máximo de bots propios. Elimina alguno para crear otro.</p>}
          {agentError && (
            <p role="alert" className="mx-1 rounded-md border border-red-900/60 bg-red-950/30 px-2.5 py-2 text-[11px] text-red-300">
              {agentError}
            </p>
          )}
          {watching && (
            <div className="mx-1 flex items-center gap-2 rounded-md border border-neutral-800 bg-neutral-900/60 px-2.5 py-2 text-[11px] text-neutral-300">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-neutral-400" />
              <span className="flex-1">Esperando a que el agente guarde el bot…</span>
              <button type="button" onClick={() => void openFolder()} className="flex items-center gap-1 text-neutral-400 underline hover:text-white cursor-pointer">
                <FolderOpen className="h-3.5 w-3.5" /> Abrir carpeta
              </button>
              <button type="button" onClick={stopWatching} className="text-neutral-500 hover:text-white cursor-pointer">
                Dejar de esperar
              </button>
            </div>
          )}
          <details className="px-1 text-[11px] text-neutral-500">
            <summary className="cursor-pointer text-neutral-400 hover:text-neutral-200">Cómo funciona</summary>
            <p className="mt-2 leading-relaxed">El agente se abre en una terminal y Maquina importa el bot cuando esté listo. Si no está instalado, la terminal lo indicará. Maquina confirma por ti la confianza en la carpeta.</p>
          </details>
        </Section>
      </div>

      <details className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4">
        <summary className="cursor-pointer text-xs font-medium text-neutral-200">O hazlo tú</summary>
        <div className="pt-4">
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1.5 px-1">
              <button type="button" disabled={full} onClick={fromCurrent} className={button}>
                <Wand2 className="h-3.5 w-3.5" /> Copiar el bot actual y editarlo
              </button>
              <button type="button" onClick={() => void copyPrompt()} className={button}>
                <Copy className="h-3.5 w-3.5" /> Copiar prompt para una IA
              </button>
              <button type="button" disabled={full} onClick={() => fileRef.current?.click()} className={button}>
                <Upload className="h-3.5 w-3.5" /> Importar archivo JSON
              </button>
              <input
                ref={fileRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  if (file.size > 100_000) setImportErrors(["that file is too big to be a bot"]);
                  else void file.text().then(importText);
                }}
              />
            </div>

            <div className="space-y-1.5 px-1">
              <textarea
                value={pasted}
                rows={3}
                spellCheck={false}
                placeholder="JSON del bot"
                onChange={(e) => setPasted(e.target.value)}
                aria-label="JSON del bot"
                className="w-full resize-y rounded-md border border-neutral-800 bg-neutral-900 p-2 font-mono text-[11px] leading-snug text-neutral-200 placeholder:text-neutral-600 outline-none focus:border-neutral-500"
              />
              <button type="button" disabled={full || !pasted.trim()} onClick={() => importText(pasted)} className={button}>
                Importar lo pegado
              </button>
            </div>
            {importErrors.length > 0 && (
              <div role="alert" className="mx-1 space-y-0.5 rounded-md border border-red-900/60 bg-red-950/30 px-2.5 py-2 text-[11px] leading-snug text-red-300">
                <p>Ese bot no es válido:</p>
                <ul className="list-disc pl-4 font-mono text-[10px] text-red-300/90">
                  {importErrors.slice(0, 4).map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </details>

      <div className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4">
        <Section title="Mis bots">
          {customs.length === 0 ? <p className="px-1 text-xs leading-relaxed text-neutral-400">Todavía no has creado ninguno.</p> : <MyBotsGrid />}
        </Section>
      </div>
      {current && <Editor key={current.id} bot={current} />}
      {!current && customs.length > 0 && <p className="px-1 text-[11px] leading-snug text-neutral-500">Elige uno de tus bots para editarlo.</p>}
    </div>
  );
};
