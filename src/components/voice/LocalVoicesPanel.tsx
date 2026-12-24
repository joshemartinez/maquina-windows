import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Download, Gauge, Loader2, Play, Square, Trash2 } from "lucide-react";
import { localVoices, ownReplyVoice, type LocalVoiceCatalog, type ReplyVoice, type VoiceDownload } from "../../lib/localVoices";
import { speak, stopSpeaking, useSpeechStore } from "../../lib/speechReader";
import { useVoiceStore } from "../../store/useVoiceStore";
import { Meter, SelectBox, SettingRow } from "./ui";

const SAMPLES: Record<string, string> = {
  es: "Mañana, Inés revisará 12 archivos de la API en Ciudad de México.",
  en: "Tomorrow, Ana will review twelve files before the meeting.",
  zh: "你好，明天上午我们一起检查十二份文件。",
};
const SAMPLE_AGENT = "__local-voice-preview__";
const shortLanguages = new Intl.DisplayNames(["es"], { type: "language" });
const formatMemory = (bytes: number) => bytes >= 1024 ** 3
  ? `${(bytes / 1024 ** 3).toLocaleString("es", { maximumFractionDigits: 1 })} GB`
  : `${Math.round(bytes / 1024 ** 2)} MB`;
const action = "flex min-h-7 items-center gap-1 rounded-lg border border-neutral-800 px-2 py-1 text-[11px] text-neutral-300 hover:border-neutral-500 hover:text-white disabled:opacity-40";
type VoiceSort = "recommended" | "speed" | "accuracy" | "size";

function useLocalCatalog(language: string, enabled = true) {
  const [catalog, setCatalog] = useState<LocalVoiceCatalog | null>(null);
  const [error, setError] = useState("");
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const key = ++request.current;
    try {
      const result = await localVoices.status(language);
      if (key === request.current) { setCatalog(result); setError(""); }
    } catch (cause) {
      if (key === request.current) setError(String(cause));
    }
  }, [language]);
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const subscription = localVoices.onChange(() => void refresh()).catch(() => undefined);
    return () => {
      request.current++;
      void subscription.then(unlisten => unlisten?.());
    };
  }, [enabled, refresh]);
  return { catalog, error, refresh };
}

export function LocalVoicesPanel() {
  const settings = useVoiceStore(state => state.settings);
  const save = useVoiceStore(state => state.updateSettings);
  const [filter, setFilter] = useState(settings.language !== "auto" ? settings.language : "es");
  const [sort, setSort] = useState<VoiceSort>("recommended");
  const { catalog, error: loadError, refresh } = useLocalCatalog(filter);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<{ id: string; kind: "install" | "remove" | "benchmark" } | null>(null);
  const [download, setDownload] = useState<VoiceDownload | null>(null);
  const [pendingSave, setPendingSave] = useState(false);
  const [speakers, setSpeakers] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<string | null>(null);
  const previewSeq = useRef(0);
  const models = catalog?.models ?? [];
  const installed = models.filter(model => model.installed);
  const displayed = sort === "recommended" ? models : [...models].sort((a, b) =>
    Number(b.compatible) - Number(a.compatible)
    || (sort === "size" ? a.bytes - b.bytes : b[sort] - a[sort]));
  const defaultSpeakers = settings.reply_model === "auto"
    ? [...new Set(installed.flatMap(model => model.speakers))]
    : models.find(model => model.id === settings.reply_model)?.speakers ?? [];

  useEffect(() => {
    const subscription = localVoices.onDownload(setDownload).catch(() => undefined);
    return () => {
      previewSeq.current++;
      stopSpeaking(SAMPLE_AGENT);
      void subscription.then(unlisten => unlisten?.());
    };
  }, []);

  const doOperation = async (id: string, kind: NonNullable<typeof busy>["kind"]) => {
    setBusy({ id, kind });
    setError("");
    setDownload(null);
    if (preview) {
      ++previewSeq.current;
      stopSpeaking(SAMPLE_AGENT);
      setPreview(null);
    }
    try { await localVoices[kind](id); }
    catch (cause) { setError(String(cause)); }
    finally {
      await refresh();
      setBusy(null);
      setDownload(null);
    }
  };

  const choose = async (voice: ReplyVoice) => {
    setPendingSave(true);
    setError("");
    try { setError(await save({ reply_model: voice.model, reply_speaker: voice.speaker }) ?? ""); }
    finally { setPendingSave(false); }
  };

  const play = async (model: string, speaker: string, language: string) => {
    const seq = ++previewSeq.current;
    stopSpeaking(SAMPLE_AGENT);
    if (preview === model) { setPreview(null); return; }
    setError("");
    setPreview(model);
    const success = await speak(SAMPLE_AGENT, SAMPLES[language], { language, voice: { model, speaker }, preview: true });
    if (seq !== previewSeq.current) return;
    if (!success) setError(useSpeechStore.getState().error ?? "No se pudo reproducir la muestra.");
    setPreview(null);
  };

  const languages = [...new Set([filter, "es", ...models.flatMap(model => model.languages)])]
    .sort((a, b) => (shortLanguages.of(a) ?? a).localeCompare(shortLanguages.of(b) ?? b, "es"));
  return <div className="my-3 space-y-3 rounded-xl border border-[var(--border)] p-3" aria-label="Modelos de voz local">
    <SettingRow title="Motor de las respuestas" description="Los modelos descargados convierten las respuestas en audio en este equipo.">
      <SelectBox aria-label="Motor de las respuestas" value={settings.reply_model} disabled={pendingSave}
        onChange={event => void choose({ model: event.target.value, speaker: "" })}>
        <option value="system">Voces de Windows</option>
        <option value="auto" disabled={!installed.length && settings.reply_model !== "auto"}>Automático · modelos descargados</option>
        {installed.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
        {settings.reply_model !== "system" && settings.reply_model !== "auto" && !installed.some(model => model.id === settings.reply_model) &&
          <option value={settings.reply_model}>{models.find(model => model.id === settings.reply_model)?.name ?? settings.reply_model} · falta descargar</option>}
      </SelectBox>
    </SettingRow>
    {settings.reply_model !== "system" && installed.length > 0 && <SettingRow title="Voz local predeterminada">
      <SelectBox aria-label="Voz local predeterminada" value={settings.reply_speaker} disabled={pendingSave}
        onChange={event => void choose({ model: settings.reply_model, speaker: event.target.value })}>
        <option value="">Predeterminada del modelo</option>
        {settings.reply_speaker && !defaultSpeakers.includes(settings.reply_speaker) && <option value={settings.reply_speaker}>{settings.reply_speaker} · no disponible</option>}
        {defaultSpeakers.map(id => <option key={id}>{id}</option>)}
      </SelectBox>
    </SettingRow>}
    {catalog && <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold">Modelos de voz local</h3>
        <div className="flex flex-wrap gap-2">
          <SelectBox value={filter} aria-label="Idioma para recomendar modelos" disabled={!!busy} onChange={event => setFilter(event.target.value)}>
            {languages.map(code => <option key={code} value={code}>{shortLanguages.of(code) ?? code}</option>)}
          </SelectBox>
          <SelectBox value={sort} aria-label="Ordenar modelos de voz" onChange={event => setSort(event.target.value as VoiceSort)}>
            <option value="recommended">Para tu equipo</option>
            <option value="speed">Más rápidos</option>
            <option value="accuracy">Más precisos</option>
            <option value="size">Menor descarga</option>
          </SelectBox>
        </div>
      </div>
      <p className="text-[11px] text-[var(--muted-foreground)]">{catalog.reason}</p>
      <p className="text-[11px] text-[var(--muted-foreground)]">Barras estimadas de 1 a 5. Precisión indica qué tan fielmente el modelo lee el texto y pronuncia las palabras.</p>
      <div className="space-y-2">
        {displayed.map(model => {
          const active = busy?.id === model.id;
          const selected = settings.reply_model === model.id;
          const chosen = speakers[model.id] ?? (selected && settings.reply_speaker ? settings.reply_speaker : model.speakers[0]);
          const previewLanguage = model.languages.includes(filter) && SAMPLES[filter] ? filter : model.sampleLanguage;
          const percentage = download?.id === model.id ? Math.floor(100 * download.received / download.total) : 0;
          return <div key={model.id} className="space-y-2 rounded-lg border border-[var(--border)] p-2.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <strong>{model.name}</strong>
              {catalog.recommended === model.id && <span className="rounded-full bg-[var(--tint-soft)] px-2 py-0.5 text-[10px] text-[var(--tint)]">Recomendado para tu equipo</span>}
              {!model.compatible && <span className="text-[10px] text-[var(--muted-foreground)]">Otros idiomas</span>}
            </div>
            <div className="text-[11px] text-[var(--muted-foreground)]">
              {formatMemory(model.bytes)} de descarga · {model.languages.length === 1 ? shortLanguages.of(model.languages[0]) : `${model.languages.length} idiomas`} · {model.speakers.length} voces
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Meter value={model.speed} label="Velocidad" />
              <Meter value={model.accuracy} label="Precisión" />
              <span className="text-[11px] text-[var(--muted-foreground)]">RAM estimada: {formatMemory(model.estimatedRamBytes)}</span>
            </div>
            <details className="text-[11px] text-[var(--muted-foreground)]">
              <summary className="cursor-pointer">Idiomas disponibles</summary>
              <p className="mt-1">{model.languages.map(code => shortLanguages.of(code) ?? code).join(", ")}</p>
            </details>
            {model.benchmark && <p className="text-[11px] text-[var(--muted-foreground)]">
              Medido en tu equipo ({shortLanguages.of(model.sampleLanguage)}): {model.benchmark.firstAudioMs} ms hasta el primer fragmento · {(1 / model.benchmark.realtimeFactor).toFixed(1)}× tiempo real{model.benchmark.memoryBytes > 0 ? ` · ~${formatMemory(model.benchmark.memoryBytes)} de RAM` : ""}
            </p>}
            <div className="flex flex-wrap items-center gap-1.5">
              {model.installed ? <>
                <SelectBox aria-label={`Voz de ${model.name}`} value={chosen} onChange={event => setSpeakers({ ...speakers, [model.id]: event.target.value })}>
                  {model.speakers.map(id => <option key={id}>{id}</option>)}
                </SelectBox>
                <button type="button" className={action} aria-label={`Escuchar ${model.name}`} title={`Muestra en ${shortLanguages.of(previewLanguage)}`} disabled={!!busy} onClick={() => void play(model.id, chosen, previewLanguage)}>
                  {preview === model.id ? <><Square size={12} /> Detener</> : <><Play size={12} /> Escuchar</>}
                </button>
                <button type="button" className={action} aria-label={`Usar ${model.name}`} aria-pressed={selected && chosen === settings.reply_speaker}
                  disabled={pendingSave || !!busy} onClick={() => void choose({ model: model.id, speaker: chosen })}>
                  {selected && chosen === settings.reply_speaker ? <><Check size={12} /> En uso</> : "Usar"}
                </button>
                <button type="button" className={action} aria-label={`Medir ${model.name}`} disabled={!!busy} onClick={() => void doOperation(model.id, "benchmark")}>
                  {active && busy.kind === "benchmark" ? <Loader2 size={12} className="animate-spin" /> : <Gauge size={12} />} Medir
                </button>
                <button type="button" className={action} aria-label={`Borrar ${model.name}`} disabled={!!busy} onClick={() => void doOperation(model.id, "remove")}>
                  <Trash2 size={12} /> Borrar
                </button>
              </> : <button type="button" className={action} aria-label={`Descargar ${model.name}`} disabled={!!busy} onClick={() => void doOperation(model.id, "install")}>
                {active ? <><Loader2 size={12} className="animate-spin" /> {percentage >= 100 ? "Instalando…" : `Descargando… ${percentage}%`}</> : <><Download size={12} /> Descargar</>}
              </button>}
            </div>
          </div>;
        })}
      </div>
      <details className="text-[11px] text-[var(--muted-foreground)]">
        <summary className="cursor-pointer">Tu equipo · {formatMemory(catalog.hardware.memoryBytes)} de RAM · {catalog.hardware.physicalCores} núcleos</summary>
        <p className="mt-1">{catalog.hardware.cpu} · {catalog.hardware.simd}</p>
        {catalog.hardware.gpus.map((gpu, index) => <p key={index}>{gpu.name}</p>)}
        <p>Los modelos de este catálogo usan la CPU.</p>
      </details>
    </>}
    {(error || loadError) && <p role="alert" className="text-xs text-red-400">{error || loadError}</p>}
  </div>;
}

export function BotReplyVoice({ id, enabled }: { id: string; enabled: boolean }) {
  const choice = useVoiceStore(state => ownReplyVoice(state.settings, id));
  const save = useVoiceStore(state => state.setBotReplyVoice);
  const { catalog } = useLocalCatalog("es", enabled);
  const options = catalog?.models.filter(model => model.installed) ?? [];
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const value = choice ? `${choice.model}/${choice.speaker}` : "";
  const isVisible = !choice || choice.model === "system"
    || options.some(model => model.id === choice.model && model.speakers.includes(choice.speaker));
  const change = async (value: string) => {
    const [model, speaker] = value.split("/");
    setSaving(true);
    setError(await save(id, model ? { model, speaker } : null) ?? "");
    setSaving(false);
  };
  return <label className="mx-auto mt-3 flex max-w-full flex-col gap-1 text-xs text-neutral-400">
    Voz del bot
    <SelectBox value={value} aria-label="Voz del bot" disabled={saving} onChange={event => void change(event.target.value)}
      options={[
        { value: "", label: "Usar la voz predeterminada" },
        { value: "system/", label: "Voces de Windows" },
        ...(!isVisible ? [{ value, label: `Voz local no disponible · ${choice?.speaker}` }] : []),
        ...options.flatMap(model => model.speakers.map(speaker => ({
          value: `${model.id}/${speaker}`, label: `${model.name} · ${speaker}`, group: model.name,
        }))),
      ]} />
    {error && <span role="alert" className="text-red-400">{error}</span>}
  </label>;
}
