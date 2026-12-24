import { useEffect, useState } from "react";
import { AudioLines, Check, ChevronDown, Cpu, Download, ExternalLink, Loader2, RefreshCw, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { useVoiceStore } from "../../store/useVoiceStore";
import { isTauriEnvironment, openExternalUrl } from "../../lib/tauriBridge";
import { t } from "../../lib/i18n";
import type { HexAssessment, HexModel } from "../../lib/voiceBridge";
import { Button, IconButton } from "../ui/kit";
import { formatBytes } from "./ui";
import "./hexVoice.css";

/** The native recommendation also resolves Auto when recording: this is not just a UI hint. */
export function HexVoicePanel() {
  const settings = useVoiceStore(s => s.settings);
  const hex = useVoiceStore(s => s.hex);
  const checking = useVoiceStore(s => s.hexChecking);
  const preparing = useVoiceStore(s => s.hexPreparing);
  const deleting = useVoiceStore(s => s.hexDeleting);
  const error = useVoiceStore(s => s.hexError);
  const refresh = useVoiceStore(s => s.refreshHex);
  const prepare = useVoiceStore(s => s.prepareHex);
  const cancel = useVoiceStore(s => s.cancelHex);
  const remove = useVoiceStore(s => s.deleteHex);
  const update = useVoiceStore(s => s.updateSettings);
  const status = useVoiceStore(s => s.status);
  const [showModels, setShowModels] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const native = isTauriEnvironment();
  const locked = checking || !!preparing || !!deleting || status !== "idle";
  const automatic = settings.hex_model === "auto";
  const recommendation = hex?.recommendation;
  const hardware = hex?.hardware;
  const selectedId = automatic ? recommendation?.modelId : settings.hex_model;
  const model = hex?.models.find(m => m.id === selectedId);
  const assessment = recommendation?.assessments.find(m => m.id === selectedId);
  const ready = !!hex?.connected && !!model?.installed && !!model.verified;
  const supported = assessment?.languageSupported ?? false;
  const progress = preparing?.progress;
  const percent = progress?.type === "downloading" && progress.totalBytes
    ? Math.min(100, Math.round(100 * (progress.downloadedBytes ?? 0) / progress.totalBytes)) : null;

  useEffect(() => { void refresh(); }, [refresh, settings.language]);

  const saveModel = async (hex_model: string) => {
    setConfirmDelete(null);
    const failure = await update({ hex_model });
    if (failure) useVoiceStore.getState().notify("error", "hex", failure);
  };

  const deletePrompt = (entry: HexModel) => confirmDelete === entry.id && <div className="hex-voice-delete-confirm" role="group" aria-label={t("Confirmar borrado del modelo")}>
    <strong>{t("Borrar {model}", { model: entry.name })}</strong>
    <p>{t("Se borrará el archivo local compartido con Hex. Puedes instalarlo otra vez cuando lo necesites.")}</p>
    <div className="hex-voice-model-actions">
      <Button size="sm" variant="danger" disabled={locked} onClick={() => { setConfirmDelete(null); void remove(entry.id); }}>{t("Borrar modelo")}</Button>
      <Button size="sm" onClick={() => setConfirmDelete(null)}>{t("Cancelar")}</Button>
    </div>
  </div>;

  const modelRow = (item: HexAssessment) => {
    const entry = hex?.models.find(m => m.id === item.id);
    if (!entry) return null;
    const chosen = entry.id === selectedId;
    return <div className="hex-voice-model-row" key={entry.id} data-selected={chosen} data-compatible={item.languageSupported}>
      <div className="hex-voice-row-main">
        <button type="button" className="hex-voice-row-select" aria-label={t("Usar {model}", { model: entry.name })} aria-pressed={chosen} disabled={locked || !item.languageSupported} onClick={() => void saveModel(entry.id)}>
          <span className="hex-voice-row-title">{entry.name}{chosen && <Check size={13} />}{entry.id === recommendation?.modelId && <span className="hex-voice-recommended">{t("Recomendado")}</span>}</span>
          <span>{t(item.description)}</span>
          <span className="hex-voice-row-meta">{t(item.profile)} · {entry.downloadBytes ? `${t("Disco")}: ${formatBytes(entry.downloadBytes)}` : t("Tamaño no disponible")}{item.estimatedRamBytes ? ` · ${t("RAM estimada")}: ${formatBytes(item.estimatedRamBytes)}` : ""}</span>
        </button>
        <div className="hex-voice-row-actions">
          <span className="hex-voice-install-state">{t(entry.installed ? "Instalado" : "Sin instalar")}</span>
          {entry.installed ? <Button size="sm" variant="ghost" disabled={locked} title={t("Borrar {model}", { model: entry.name })} aria-label={t("Borrar {model}", { model: entry.name })} onClick={() => setConfirmDelete(entry.id)}>
            {deleting === entry.id ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}{t("Borrar")}
          </Button> : <Button size="sm" disabled={locked || !item.languageSupported} aria-label={t("Instalar {model}", { model: entry.name })} onClick={() => void prepare(entry.id)}><Download size={12} />{t("Instalar")}</Button>}
        </div>
      </div>
      {deletePrompt(entry)}
    </div>;
  };

  return <section className="hex-voice" aria-label={t("Dictado con Hex")}>
    <div className="hex-voice-heading">
      <div className="hex-voice-mark"><AudioLines size={18} /></div>
      <div className="hex-voice-title">
        <strong>{t("Dictado con Hex")}</strong>
        <span>{t("Habla y sigue trabajando. El texto aparece donde lo necesitas.")}</span>
      </div>
      <span className="hex-voice-badge" data-ready={ready && supported && !locked} role="status">
        {checking || preparing || deleting ? <Loader2 size={12} className="animate-spin" /> : ready && supported ? <Check size={12} /> : null}
        {t(checking ? "Comprobando…" : deleting ? "Borrando…" : preparing ? "Preparando…" : ready && supported ? "Listo para dictar" : "Configurar")}
      </span>
    </div>

    {hex?.connected && <div className="hex-voice-model">
      <div className="hex-voice-auto" data-active={automatic}>
        <button type="button" className="hex-voice-auto-button" aria-pressed={automatic} disabled={locked} onClick={() => void saveModel("auto")}>
          <Sparkles size={15} /><span><strong>{t("Automático")}</strong><span>{t("Maquina elige según tu equipo y el idioma.")}</span></span>{automatic && <Check size={14} />}
        </button>
      </div>
      <div className="hex-voice-selection" aria-live="polite">
        <div className="hex-voice-selection-title"><strong>{model?.name ?? t("Sin modelo compatible")}</strong><span>{t(assessment?.profile ?? "Sin estimación")}{!automatic ? ` · ${t("Selección manual")}` : ""}</span></div>
        <p>{t(automatic ? recommendation?.reason ?? "Comprobando…" : assessment?.description ?? "El modelo se ejecuta en este equipo.")}</p>
        <div className="hex-voice-row-meta">{assessment?.estimatedRamBytes ? `${t("RAM estimada")}: ${formatBytes(assessment.estimatedRamBytes)}` : t("Consumo sin estimar")}{model?.downloadBytes ? ` · ${t("Disco")}: ${formatBytes(model.downloadBytes)}` : ""}</div>
        {assessment?.fits === false && <p className="hex-voice-warning">{t("Puede ir justo de memoria. Cierra otras aplicaciones o elige una opción más ligera.")}</p>}
        {!!model && !supported && <p className="hex-voice-error" role="alert">{t("Este modelo no admite el idioma elegido. Cambia el idioma o el modelo.")}</p>}
        <div className="hex-voice-model-actions">
          {!ready && !preparing && <Button variant="primary" size="sm" disabled={locked || !model || !supported} onClick={() => void prepare()}><Download size={13} />{t(model?.installed ? "Preparar modelo" : "Instalar modelo")}</Button>}
          {ready && <span className="hex-voice-install-state"><Check size={12} />{t("Instalado")}</span>}
          {ready && !showModels && <Button size="sm" variant="ghost" title={t("Borrar {model}", { model: model.name })} aria-label={t("Borrar {model}", { model: model.name })} disabled={locked} onClick={() => setConfirmDelete(model.id)}><Trash2 size={13} />{t("Borrar")}</Button>}
          {preparing && <Button size="sm" onClick={() => void cancel()}>{t("Cancelar")}</Button>}
          <Button size="sm" variant="ghost" aria-expanded={showModels} onClick={() => { setConfirmDelete(null); setShowModels(!showModels); }}><ChevronDown size={13} className={showModels ? "rotate-180" : ""} />{t(showModels ? "Ocultar modelos" : "Ver modelos")}</Button>
          <IconButton title={t("Comprobar conexión")} aria-label={t("Comprobar conexión")} disabled={locked} onClick={() => void refresh()}><RefreshCw size={13} /></IconButton>
        </div>
        {model && !showModels && deletePrompt(model)}
      </div>

      {hardware && <details className="hex-voice-hardware">
        <summary><Cpu size={13} /><span>{t("Tu equipo")}</span><span>{formatBytes(hardware.memoryBytes)} RAM · {t("{n} núcleos", { n: hardware.physicalCores })}</span><ChevronDown size={12} /></summary>
        <div><p>{hardware.cpu}</p><p>{t("{n} hilos", { n: hardware.logicalCores })} · {hardware.simd}</p>
          {hardware.gpus.map((gpu, i) => <p key={`${gpu.name}-${i}`}>{gpu.name}{gpu.backend ? ` · ${gpu.backend.toUpperCase()} · ${formatBytes(gpu.memoryBytes)}` : ` · ${t("GPU detectada")}`}</p>)}
          <p>{t(hardware.gpus.some(g => g.backend) ? "Dispositivos disponibles en Hex; el motor decide cuál utilizar." : "Hex administra la aceleración disponible.")}</p>
          <p>{t("El consumo es una estimación, no una medición de velocidad.")}</p>
        </div>
      </details>}

      {showModels && <div className="hex-voice-catalog" aria-label={t("Modelos disponibles")}>
        {([ ["suitable", "Para tu equipo"], ["demanding", "Requieren más memoria"], ["unknown", "Sin datos de consumo"], ["other_language", "Otros idiomas"] ] as const).map(([group, label]) => {
          const entries = recommendation?.assessments.filter(a => a.group === group) ?? [];
          if (!entries.length) return null;
          return group === "suitable" ? <div key={group}><h4>{t(label)} <span>{entries.length}</span></h4>{entries.map(modelRow)}</div>
            : <details key={group}><summary>{t(label)} <span>{entries.length}</span></summary>{group === "other_language" && <p className="hex-voice-group-hint">{t("Cambia el idioma hablado para usar estos modelos.")}</p>}{entries.map(modelRow)}</details>;
        })}
      </div>}
    </div>}

    {progress && <div className="hex-voice-progress" aria-live="polite">
      <div className="hex-voice-progress-label"><span>{hex?.models.find(m => m.id === preparing?.model)?.name ?? preparing?.model}</span><span>{t(progress.type === "verifying" ? "Verificando modelo…" : progress.type === "loading" ? "Cargando modelo…" : "Descargando modelo…")}{percent !== null ? ` ${percent}%` : ""}</span></div>
      <div role="progressbar" aria-label={t("Preparando modelo de Hex")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}><span className={percent === null ? "animate-pulse" : ""} style={{ width: `${percent ?? 100}%` }} /></div>
      {!hex?.connected && <Button size="sm" onClick={() => void cancel()}>{t("Cancelar")}</Button>}
    </div>}

    {!checking && !hex?.connected && <div className="hex-voice-setup">
      <p role="status">{t(hex?.error ?? "Comprueba la conexión con Hex para empezar.")}</p>
      <div className="hex-voice-model-actions">
        {native && !hex?.installed && <Button size="sm" variant="primary" onClick={() => void openExternalUrl("https://anoma.ly/hex").catch(e => useVoiceStore.getState().notify("error", "hex", String(e)))}><ExternalLink size={13} />{t("Instalar Hex")}</Button>}
        <Button size="sm" disabled={!native || locked} onClick={() => void refresh()}><RefreshCw size={13} />{t("Comprobar conexión")}</Button>
      </div>
    </div>}
    {error && <p className="hex-voice-error" role="alert">{t(error)}</p>}
    <div className="hex-voice-privacy"><ShieldCheck size={13} /><span>{t("Transcripción local. La primera descarga necesita conexión.")}</span></div>
  </section>;
}
