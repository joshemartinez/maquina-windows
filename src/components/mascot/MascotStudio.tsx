import React, { useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Copy, Download, LocateFixed, MessageCircle, RotateCcw, Smile, Upload } from "lucide-react";
import { DEFAULT_DEPTH, type AvatarMood, type AvatarState } from "open-bot-avatar";
import { resolveObaSource, useMascotStore } from "../../store/useMascotStore";
import { defaultObaSource, getObaBot, OBA_BOTS, OBA_DEFAULT_EYES, OBA_STATES, OBA_STATE_LABEL, type ObaBot } from "../../lib/mascot/obaBots";
import { OBA_GROUPS } from "../../lib/mascot/obaGroups";
import { parseBotJson, START_COLORS } from "../../lib/mascot/obaCustom";
import { createCustomBot } from "../../lib/mascot/customBots";
import { ObaAvatar } from "./ObaAvatar";
import { AvatarImage } from "./AvatarImage";
import { MOTIONS, MOTION_LABEL, obaReducedMotion } from "../../lib/mascot/motion";
import { CustomBotsPanel, MyBotsGrid } from "./CustomBotsPanel";
import { useCustomBotsStore } from "../../store/useCustomBotsStore";
import { CHATTER_KINDS, type ChatterKind, type ChatterRate } from "../../lib/mascot/chatter";
import { toast } from "../../lib/toast";
import { Modal } from "../ui/kit";
import { BODY_COLORS, ColorRow, Chips, EYE_COLORS, MaterialChips } from "./controls";
import { Section, SliderRow, Switch } from "../studio/ui";

const TABS = ["Personajes", "Crear", "Ojos y color", "Compañero", "Pizarrón"] as const;
type Tab = (typeof TABS)[number];

const KIND_LABEL: Record<ChatterKind, { label: string; hint: string }> = {
  joke: { label: "Chistes", hint: "De programadores, de bugs y de IA" },
  fact: { label: "Datos curiosos", hint: "De tecnología, historia y ciencia" },
  project: { label: "Sobre mi proyecto", hint: "La carpeta, la rama, lo que falta por commitear, las tecnologías…" },
  tip: { label: "Consejos de Maquina", hint: "Atajos y funciones que quizá no conoces" },
  care: { label: "Ánimo y descansos", hint: "Buenos días, beber agua, descansar si llevas mucho" },
};
const RATE_LABEL: Record<ChatterRate, { label: string; hint: string }> = {
  often: { label: "Mucho", hint: "cada 1 o 2 minutos" },
  normal: { label: "A ratos", hint: "cada 2 a 4 minutos" },
  rare: { label: "Poco", hint: "cada 7 a 12 minutos" },
};

export const MascotStudio: React.FC = () => {
  const open = useMascotStore((s) => s.studioOpen);
  const setStudio = useMascotStore((s) => s.setStudio);
  const source = useMascotStore((s) => s.source);
  const setSource = useMascotStore((s) => s.setSource);
  const callHome = useMascotStore((s) => s.callHome);
  const prefs = useMascotStore(
    useShallow((s) => ({
      enabled: s.enabled,
      scale: s.scale,
      depth: s.depth,
      sleepAfter: s.sleepAfter,
      turn: s.turn,
      followCursor: s.followCursor,
      followView: s.followView,
      bubble: s.bubble,
      hideWhileRecording: s.hideWhileRecording,
      motion: s.motion,
      chatter: s.chatter,
      chatterRate: s.chatterRate,
      chatterKinds: s.chatterKinds,
      patchPrefs: s.patchPrefs,
      speakNow: s.speakNow,
    }))
  );
  const [tab, setTab] = useState<Tab>("Personajes");
  const [previewState, setPreviewState] = useState<AvatarState>("idle");
  const [previewMood, setPreviewMood] = useState<AvatarMood>("neutral");
  const customBots = useCustomBotsStore((s) => s.bots);
  const fileRef = useRef<HTMLInputElement>(null);

  const groupedCards = useMemo(() => {
    const byId = new Map(OBA_BOTS.map((b) => [b.id, b]));
    const groups: { title: string; bots: ObaBot[] }[] = [];
    const seen = new Set<string>();
    for (const g of OBA_GROUPS) {
      const bots = g.ids.flatMap((id) => (byId.has(id) ? (seen.add(id), [byId.get(id)!]) : []));
      if (bots.length) groups.push({ title: g.title, bots });
    }
    const rest = [...byId.values()].filter((b) => !seen.has(b.id));
    if (rest.length) groups.push({ title: "Otros", bots: rest });
    return groups;
  }, []);

  const resolved = resolveObaSource(source) ?? defaultObaSource();
  const oba = getObaBot(resolved.id) ?? getObaBot(defaultObaSource().id)!;

  if (!open) return null;

  const fileText = JSON.stringify(oba.def, null, 2);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(fileText);
      toast("Personaje copiado: es una definición de Open Bot Avatar", "info");
    } catch {
      toast("No se pudo copiar al portapapeles", "error");
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([fileText], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(oba.id || "bot").replace(/[^\w-]+/g, "-").toLowerCase() || "bot"}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const parsed = parseBotJson(await file.text());
    if (!parsed.ok) {
      toast(`Ese archivo no es un bot válido: ${parsed.errors[0] ?? ""}`, "error", 6000);
      return;
    }
    const created = createCustomBot(
      parsed.def.name,
      parsed.def.body.path,
      parsed.def.eyes,
      START_COLORS[customBots.length % START_COLORS.length]
    );
    if (created.ok) toast(`Bot «${created.bot.name}» cargado`, "info");
    else toast(`No se pudo cargar: ${created.errors[0] ?? ""}`, "error", 6000);
  };

  const obaGrid = (bots: ObaBot[]) => (
    <>
      {bots.map((b) => {
        const on = resolved.id === b.id;
        return (
          <button
            key={b.id}
            type="button"
            aria-label={`Personaje ${b.name}`}
            aria-pressed={on}
            onClick={() => {
              setSource({ kind: "oba", id: b.id, color: b.color, eyeColor: b.eyeLook?.color ?? OBA_DEFAULT_EYES, material: resolved.material });
              setPreviewState("idle");
              setPreviewMood("neutral");
            }}
            className={`flex flex-col items-center gap-1 rounded-xl border p-1.5 cursor-pointer ${on ? "border-white bg-neutral-900" : "border-neutral-800 hover:border-neutral-600 hover:bg-neutral-900"}`}
          >
            <AvatarImage source={{ kind: "oba", id: b.id, color: b.color, eyeColor: b.eyeLook?.color ?? OBA_DEFAULT_EYES }} size={68} label={b.name} />
            <span className="w-full truncate text-center text-[11px] text-neutral-300">{b.name}</span>
          </button>
        );
      })}
    </>
  );

  return (
    <Modal title="Bot del Director" width="max-w-6xl" onClose={() => setStudio(false)}>
      <div className="grid gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
        <div className="space-y-3">
          <div
            className="relative flex h-[230px] items-center justify-center overflow-hidden rounded-xl border border-neutral-800"
            style={{ backgroundImage: "radial-gradient(circle at 50% 45%, rgba(255,255,255,0.06), transparent 65%), radial-gradient(rgba(255,255,255,0.07) 1px, transparent 1px)", backgroundSize: "auto, 16px 16px" }}
          >
            <div style={{ width: 220, height: 220 }}>
              <ObaAvatar
                definition={oba.def}
                color={resolved.color}
                eyeColor={resolved.eyeColor}
                material={resolved.material}
                state={previewState}
                mood={previewState === "done" ? "happy" : previewMood}
                turn={prefs.turn}
                depth={prefs.depth}
                follow={prefs.followCursor}
                reducedMotion={obaReducedMotion(prefs.motion)}
                size="100%"
                label="Vista previa del bot"
              />
            </div>
          </div>
          <div className="space-y-2">
            <p className="px-1 text-[11px] text-neutral-500">Cómo se ve el bot cuando está…</p>
            <div className="flex flex-wrap gap-1">
              {OBA_STATES.map((st) => (
                <button
                  key={st}
                  type="button"
                  aria-pressed={previewState === st}
                  onClick={() => setPreviewState(st)}
                  className={`h-6 rounded-full border px-2 text-[11px] cursor-pointer ${previewState === st ? "border-white bg-white text-black" : "border-neutral-800 text-neutral-400 hover:border-neutral-600 hover:text-white"}`}
                >
                  {OBA_STATE_LABEL[st]}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={previewMood === "happy"}
                onClick={() => setPreviewMood((m) => (m === "happy" ? "neutral" : "happy"))}
                className={`inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] cursor-pointer ${previewMood === "happy" ? "border-white bg-white text-black" : "border-neutral-800 text-neutral-400 hover:border-neutral-600 hover:text-white"}`}
              >
                <Smile className="h-3 w-3" /> Contento
              </button>
            </div>
          </div>
        </div>

        <div className="grid min-w-0 gap-4 sm:grid-cols-[150px_minmax(0,1fr)]">
          <div role="tablist" aria-orientation="vertical" className="flex flex-wrap content-start gap-1 sm:flex-col sm:border-r sm:border-neutral-800 sm:pr-3">
            {TABS.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                onClick={() => setTab(t)}
                className={`min-h-9 rounded-lg px-3 text-left text-xs font-medium cursor-pointer ${tab === t ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"}`}
              >
                {t}
              </button>
            ))}
          </div>

          <div className="max-h-[520px] min-w-0 space-y-5 overflow-y-auto pr-2">
            <h2 className="border-b border-neutral-800 pb-3 text-base font-semibold text-neutral-100">{tab}</h2>
            {tab === "Personajes" && (
              <>
                {groupedCards.map((g) => (
                  <Section key={g.title} title={g.title}>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                      {obaGrid(g.bots)}
                    </div>
                  </Section>
                ))}
                {customBots.length > 0 && (
                  <Section title="Mis bots">
                    <MyBotsGrid />
                  </Section>
                )}
                <Section title="Archivo">
                  <p className="px-1 text-[11px] leading-snug text-neutral-500">Se guardan como definiciones JSON de <span className="font-mono">open-bot-avatar</span>: puedes exportar el tuyo o cargar otro aquí.</p>
                  <div className="flex flex-wrap gap-1.5 px-1">
                    <button type="button" onClick={() => void copy()} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-200 hover:bg-neutral-900 cursor-pointer">
                      <Copy className="h-3.5 w-3.5" /> Copiar
                    </button>
                    <button type="button" onClick={download} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-200 hover:bg-neutral-900 cursor-pointer">
                      <Download className="h-3.5 w-3.5" /> Guardar archivo
                    </button>
                    <button type="button" onClick={() => fileRef.current?.click()} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-200 hover:bg-neutral-900 cursor-pointer">
                      <Upload className="h-3.5 w-3.5" /> Cargar archivo
                    </button>
                    <input
                      ref={fileRef}
                      type="file"
                      accept=".json,application/json"
                      className="hidden"
                      onChange={(e) => {
                        void onFile(e.target.files?.[0]);
                        e.target.value = "";
                      }}
                    />
                  </div>
                </Section>
              </>
            )}

            {tab === "Crear" && <CustomBotsPanel />}

            {tab === "Ojos y color" && (
              <>
                <div className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4 space-y-4">
                  <Section title="Colores">
                    <ColorRow label="Cuerpo" value={resolved.color} onChange={(c) => setSource({ ...resolved, color: c })} palette={BODY_COLORS} />
                    <ColorRow label="Ojos" value={resolved.eyeColor} onChange={(c) => setSource({ ...resolved, eyeColor: c })} palette={EYE_COLORS} />
                    <div className="space-y-1.5 px-1">
                      <div className="text-xs text-neutral-200">Material</div>
                      <MaterialChips value={resolved.material} onChange={(m) => setSource({ ...resolved, material: m })} />
                    </div>
                    <SliderRow label="Volumen 3D" value={prefs.depth} min={0} max={14} step={0.5} onChange={(v) => prefs.patchPrefs({ depth: v })} format={(v) => (v === 0 ? "Plano" : `${Math.round(v * 10) / 10}`)} />
                    <div className="flex flex-wrap gap-1.5 px-1">
                      <button
                        type="button"
                        onClick={() => {
                          setSource({ ...resolved, color: oba.color, eyeColor: oba.eyeLook?.color ?? OBA_DEFAULT_EYES });
                          prefs.patchPrefs({ depth: DEFAULT_DEPTH });
                        }}
                        className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11px] text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer"
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> Colores de la galería
                      </button>
                    </div>
                  </Section>
                </div>
              </>
            )}

            {tab === "Compañero" && (
              <div className="space-y-4">
                <div className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4">
                  <Section title="Que se sienta como un compañero">
                    <Switch checked={prefs.chatter} onChange={(v) => prefs.patchPrefs({ chatter: v })} label="Que hable cuando no le hablo" hint="Chistes, datos curiosos, cosas de tu proyecto y consejos. Salen de una lista, sin gastar tokens y sin internet." />
                    <div className="space-y-1.5 px-1">
                      <div className="text-[11px] text-neutral-400">Cada cuánto</div>
                      <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Cada cuánto habla">
                        {(Object.keys(RATE_LABEL) as ChatterRate[]).map((r) => (
                          <button
                            key={r}
                            type="button"
                            role="radio"
                            aria-checked={prefs.chatterRate === r}
                            disabled={!prefs.chatter}
                            onClick={() => prefs.patchPrefs({ chatterRate: r })}
                            className={`flex flex-col items-center rounded-md border px-2 py-1.5 text-xs cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                              prefs.chatterRate === r ? "border-neutral-500 bg-neutral-800 text-white" : "border-neutral-800 text-neutral-300 hover:border-neutral-600 hover:bg-neutral-900"
                            }`}
                          >
                            <span>{RATE_LABEL[r].label}</span>
                            <span className="text-[10px] text-neutral-500">{RATE_LABEL[r].hint}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </Section>
                </div>
                <div className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4">
                  <Section title="De qué habla">
                    {CHATTER_KINDS.map((k) => (
                      <Switch key={k} checked={prefs.chatterKinds[k]} onChange={(v) => prefs.patchPrefs({ chatterKinds: { ...prefs.chatterKinds, [k]: v } })} label={KIND_LABEL[k].label} hint={KIND_LABEL[k].hint} />
                    ))}
                  </Section>
                  <div className="px-1">
                    <button type="button" onClick={() => prefs.speakNow()} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-200 hover:bg-neutral-900 cursor-pointer">
                      <MessageCircle className="h-3.5 w-3.5" /> Cuéntame algo ahora
                    </button>
                  </div>
                  <details className="px-1 text-[11px] text-neutral-500"><summary className="cursor-pointer text-neutral-400">Cómo funciona</summary><p className="mt-2 leading-relaxed">Solo habla cuando estás tranquilo: no te interrumpe si estás escribiendo, si el Director está trabajando, si hay un chat abierto o si estás grabando la pantalla. Lo que dice sobre tu proyecto lo lee de la carpeta del espacio de trabajo (package.json, Cargo.toml y git), nada sale de tu equipo.</p></details>
                </div>
              </div>
            )}

            {tab === "Pizarrón" && (
              <div className="space-y-4">
                <div className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4">
                  <Section title="En el pizarrón">
                    <Switch checked={prefs.enabled} onChange={(v) => prefs.patchPrefs({ enabled: v })} label="Mostrar el bot" />
                    <SliderRow label="Tamaño" value={prefs.scale} min={0.5} max={2.6} step={0.05} onChange={(v) => prefs.patchPrefs({ scale: v })} format={(v) => `${Math.round(v * 100)}%`} />
                    <SliderRow label="Se duerme tras" value={prefs.sleepAfter} min={0} max={900} step={15} onChange={(v) => prefs.patchPrefs({ sleepAfter: v })} format={(v) => (v === 0 ? "nunca" : v >= 60 ? `${Math.round(v / 60)} min` : `${v} s`)} />
                  </Section>
                </div>
                <div className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4 space-y-4">
                  <Section title="Giro en 3D">
                    <SliderRow label="Inclinar (X)" value={prefs.turn.x} min={-80} max={80} step={1} onChange={(v) => prefs.patchPrefs({ turn: { ...prefs.turn, x: v } })} format={(v) => `${Math.round(v)}°`} />
                    <SliderRow label="Girar (Y)" value={prefs.turn.y} min={-180} max={180} step={1} onChange={(v) => prefs.patchPrefs({ turn: { ...prefs.turn, y: v } })} format={(v) => `${Math.round(v)}°`} />
                    <div className="px-1">
                      <button type="button" onClick={() => prefs.patchPrefs({ turn: { x: 0, y: 0 } })} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11px] text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer">
                        <RotateCcw className="h-3.5 w-3.5" /> Enderezarlo
                      </button>
                    </div>
                  </Section>
                  <Switch checked={prefs.followCursor} onChange={(v) => prefs.patchPrefs({ followCursor: v })} label="Seguir el cursor" hint="Gira el cuerpo y mira hacia donde está el cursor (lo hace el motor Open Bot Avatar)" />
                  <div className="space-y-1.5 px-1">
                    <div className="text-xs text-neutral-200">Movimiento</div>
                    <Chips value={prefs.motion} onChange={(v) => prefs.patchPrefs({ motion: v })} options={MOTIONS.map((m) => ({ value: m, label: MOTION_LABEL[m] }))} />
                  </div>
                </div>
                <div className="rounded-xl border border-neutral-800 bg-neutral-900/30 p-4 space-y-3">
                  <Switch checked={prefs.followView} onChange={(v) => prefs.patchPrefs({ followView: v })} label="Seguirme por el pizarrón" hint="Se queda siempre en el mismo sitio de la pantalla, aunque muevas o hagas zoom al pizarrón" />
                  <Switch checked={prefs.bubble} onChange={(v) => prefs.patchPrefs({ bubble: v })} label="Globo con lo que hace el Director" hint="Pensando, ejecutando, preguntando, listo…" />
                  <Switch checked={prefs.hideWhileRecording} onChange={(v) => prefs.patchPrefs({ hideWhileRecording: v })} label="Apartarse al grabar la pantalla" hint="Para que no salga en el video" />
                  <div className="px-1">
                    <button type="button" onClick={callHome} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-200 hover:bg-neutral-900 cursor-pointer">
                      <LocateFixed className="h-3.5 w-3.5" /> Traerlo a donde estoy mirando
                    </button>
                  </div>
                  <details className="px-1 text-[11px] text-neutral-500"><summary className="cursor-pointer text-neutral-400">Cómo funciona</summary><p className="mt-2 leading-relaxed">Normalmente el bot vive en el pizarrón: si mueves el pizarrón o le haces zoom, se mueve y crece con él, y puede quedarse lejos (activa «Seguirme por el pizarrón» para que te acompañe y se vea siempre). Arrástralo para cambiarlo de sitio. Clic derecho y arrastra para girarlo: a los lados lo gira y arriba o abajo lo inclina; un clic derecho sin arrastrar abre su menú, que también lo endereza. Un clic abre un cuadro para escribirle al Director (la conversación completa está en el botón «Director»); dos clics lo ponen contento. Si lo ocultas: Ctrl+Shift+M, la paleta (Ctrl+K) o el botón de la carita junto a «Director»; con clic derecho en ese botón se abren estos ajustes.</p></details>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
};
