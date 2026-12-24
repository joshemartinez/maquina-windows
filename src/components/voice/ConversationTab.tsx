import React, { useEffect, useState } from "react";
import { Loader2, Play, RefreshCw, Square } from "lucide-react";
import { useVoiceStore } from "../../store/useVoiceStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { LIVE_VOICES, voiceLabel, type LiveVoiceStatus } from "../../lib/liveVoiceBridge";
import { refreshLiveStatus } from "../../lib/voiceConversation";
import { speak, stopSpeaking, systemVoices, useSpeechStore, type SystemVoice } from "../../lib/speechReader";
import { launchTerminals } from "../../lib/launchAgents";
import { SelectBox, SettingRow, Switch } from "./ui";
import { LocalVoicesPanel } from "./LocalVoicesPanel";

const SAMPLE = "Hola, así sonarán las respuestas de tus bots.";
const SAMPLE_AGENT = "__voice-sample__";

const heading = (text: string) => <div className="pt-5 pb-1 text-[10px] uppercase tracking-wider text-neutral-500 font-semibold first:pt-0">{text}</div>;

/** Voice conversations with the bots: replies read aloud, and OpenAI live voice through Codex. */
export const ConversationTab: React.FC = () => {
  const s = useVoiceStore((st) => st.settings);
  const update = useVoiceStore((st) => st.updateSettings);
  const [voices, setVoices] = useState<SystemVoice[]>([]);
  const [status, setStatus] = useState<LiveVoiceStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const sampling = useSpeechStore((st) => st.reading?.agentId === SAMPLE_AGENT);

  useEffect(() => {
    void systemVoices().then(({ voices: list }) => setVoices([...list].sort((a, b) => a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name)))).catch(() => setVoices([]));
    void refreshLiveStatus(true).then((st) => {
      setStatus(st);
      setChecking(false);
    });
    return () => stopSpeaking(SAMPLE_AGENT);
  }, []);

  const recheck = () => {
    setChecking(true);
    void refreshLiveStatus(true).then((st) => {
      setStatus(st);
      setChecking(false);
    });
  };
  const connect = () => {
    useSettingsStore.getState().closeSettings();
    void launchTerminals({ title: "Codex: iniciar sesión", slug: "codex-login", command: "codex login", count: 1, isolate: false });
  };
  const listen = () => {
    if (sampling) return stopSpeaking(SAMPLE_AGENT);
    void speak(SAMPLE_AGENT, SAMPLE, { language: "es", voice: { model: "system", speaker: "" } });
  };
  const ready = status?.ready ?? false;
  const signInText = !status
    ? "No se pudo comprobar Codex."
    : !status.installed
    ? "Codex no está instalado. Instálalo (npm i -g @openai/codex) y entra con tu cuenta de ChatGPT."
    : status.account === "apiKey"
    ? "Codex usa una clave de API. La voz en directo necesita que entres en Codex con tu cuenta de ChatGPT."
    : "Entra en Codex con tu cuenta de ChatGPT para hablar con tus bots en directo.";

  return (
    <div>
      <div className="pb-3 space-y-1 text-[11px] leading-snug text-neutral-500 max-w-xl">
        <p>Para hablar con un bot, abre Voz en su panel lateral o pulsa el botón de voz con la caja de mensaje vacía.</p>
        <p>El dictado escribe en la caja de mensaje; las respuestas habladas y la voz en directo contestan con voz.</p>
      </div>

      {heading("Respuestas habladas")}
      <SettingRow title="Leer las respuestas en voz alta" description="Cuando dictas un mensaje a un bot, su respuesta se lee en voz alta. Dictar de nuevo o enviar otro mensaje la detiene.">
        <Switch checked={s.read_replies} onChange={(read_replies) => void update({ read_replies })} label="Leer las respuestas en voz alta" />
      </SettingRow>
      <LocalVoicesPanel />
      <SettingRow title="Voz de Windows" description="También se usa cuando la voz local seleccionada no está disponible.">
        <div className="flex items-center gap-2">
          <SelectBox value={s.reply_voice} onChange={(e) => void update({ reply_voice: String(e.target.value) })} className="w-56" aria-label="Voz de las respuestas">
            <option value="">Automática (según el idioma)</option>
            {voices.map((v) => <option key={v.id} value={v.id}>{`${v.name} · ${v.lang}`}</option>)}
          </SelectBox>
          <button type="button" onClick={listen} className="flex h-7 items-center gap-1 rounded-lg border border-neutral-800 px-2 text-[11px] text-neutral-300 hover:border-neutral-500 hover:text-white cursor-pointer">
            {sampling ? <Square className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            {sampling ? "Detener" : "Escuchar"}
          </button>
        </div>
      </SettingRow>
      <SettingRow title="Velocidad" description="También se cambia con el botón de velocidad del panel de voz.">
        <SelectBox value={String(s.reply_speed)} onChange={(e) => void update({ reply_speed: Number(e.target.value) })} className="w-24" aria-label="Velocidad de las respuestas">
          {[0.75, 1, 1.25, 1.5, 2].map((v) => <option key={v} value={String(v)}>{`${v}×`}</option>)}
        </SelectBox>
      </SettingRow>

      {heading("Voz en directo")}
      {checking && !status ? (
        <div className="flex items-center gap-2 py-3 text-[11px] text-neutral-500"><Loader2 className="h-3.5 w-3.5 animate-spin" />Comprobando Codex…</div>
      ) : !ready && !s.live_voice ? (
        <SettingRow title="Voz en directo de Codex" description={signInText}>
          <div className="flex items-center gap-2">
            <button type="button" onClick={recheck} title="Comprobar de nuevo" aria-label="Comprobar de nuevo" className="flex h-7 w-7 items-center justify-center rounded-lg border border-neutral-800 text-neutral-400 hover:text-white cursor-pointer">
              <RefreshCw className={`h-3.5 w-3.5 ${checking ? "animate-spin" : ""}`} />
            </button>
            {status?.installed && <button type="button" onClick={connect} className="h-7 rounded-lg bg-white px-3 text-[11px] font-medium text-black hover:bg-neutral-200 cursor-pointer">Conectar</button>}
          </div>
        </SettingRow>
      ) : (
        <>
          <SettingRow
            title="Voz en directo de Codex"
            description="Las conversaciones de voz con cualquier bot usan la voz en directo de OpenAI con tu sesión de Codex. Tu voz, tus peticiones y las respuestas del bot van a OpenAI."
          >
            <Switch checked={s.live_voice} onChange={(live_voice) => void update({ live_voice })} label="Voz en directo de Codex" />
          </SettingRow>
          {s.live_voice && !ready && <p role="alert" className="pb-2 text-[11px] text-amber-400">{signInText}</p>}
          <SettingRow title="Voz" description="Automática deja que OpenAI elija.">
            <SelectBox value={s.live_voice_name} disabled={!s.live_voice} onChange={(e) => void update({ live_voice_name: String(e.target.value) })} className="w-40" aria-label="Voz en directo">
              <option value="">Automática</option>
              {(status?.voices.length ? status.voices : [...LIVE_VOICES]).map((v) => <option key={v} value={v}>{voiceLabel(v)}</option>)}
            </SelectBox>
          </SettingRow>
        </>
      )}
    </div>
  );
};
