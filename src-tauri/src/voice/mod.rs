//! Voice dictation: global push-to-talk / toggle shortcut, microphone capture, local Whisper transcription,
//! downloadable models and a transcript history. Everything runs on-device; audio never leaves the machine.
//!
//! The frontend only sends intents (`voice_start`, `voice_stop`...) and listens to events:
//! `voice-state`, `voice-level`, `voice-transcript`, `voice-error` and `voice-download-progress`.

pub mod capture;
pub mod catalog;
pub mod dsp;
pub mod engine;
pub mod hex;
pub mod models;
pub mod onnx;
pub mod recommendation;
pub mod settings;
pub mod tts;
pub mod tts_local;

use parking_lot::Mutex;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use whisper_rs::{WhisperContext, WhisperContextParameters};

use settings::{HistoryEntry, VoiceSettings};

/// Recordings shorter than this are treated as an accidental key press and dropped.
const MIN_RECORDING: Duration = Duration::from_millis(300);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Status {
    Idle,
    Recording,
    Loading,
    Transcribing,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Idle => "idle",
            Status::Recording => "recording",
            Status::Loading => "loading",
            Status::Transcribing => "transcribing",
        }
    }
}

struct Session {
    status: Status,
    id: u64,
    started: Option<Instant>,
    settings: Option<VoiceSettings>,
}

/// What is resident in memory: either engine behind one handle.
#[derive(Clone)]
enum Recognizer {
    Whisper(Arc<WhisperContext>),
    Onnx(Arc<onnx::OnnxModel>),
}

struct LoadedModel {
    /// model id plus anything baked in at load time (e.g. the language of SenseVoice)
    key: String,
    recognizer: Recognizer,
    last_used: Instant,
}

enum Action {
    Start,
    Stop { only_id: Option<u64>, discard: bool },
    Toggle,
}

#[derive(Serialize, Clone)]
struct TranscriptEvent {
    id: String,
    text: String,
    no_speech: bool,
    truncated: bool,
    audio_seconds: f32,
    elapsed_ms: u64,
    model: String,
    language: String,
}

#[derive(Serialize, Clone)]
struct ErrorEvent {
    code: String,
    message: String,
}

/// The dictation shortcut currently registered, so a change unregisters only that one.
static VOICE_SHORTCUT: parking_lot::Mutex<Option<Shortcut>> = parking_lot::Mutex::new(None);

pub struct VoiceManager {
    app: AppHandle,
    dir: PathBuf,
    settings: Mutex<VoiceSettings>,
    /// Serialises settings updates (read-merge-validate-apply-save must not interleave)
    update_lock: Mutex<()>,
    session: Mutex<Session>,
    recorder: capture::Recorder,
    engine: Mutex<Option<LoadedModel>>,
    hex: hex::HexEngine,
    hex_busy: AtomicBool,
    history: Mutex<Vec<HistoryEntry>>,
    downloads: models::DownloadRegistry,
    abort_transcription: Arc<AtomicBool>,
    next_id: AtomicU64,
    actions: Mutex<Sender<Action>>,
}

impl VoiceManager {
    pub fn init(app: &AppHandle) -> Result<Arc<Self>, String> {
        let base = app
            .path()
            .app_local_data_dir()
            .map_err(|e| format!("No se pudo resolver la carpeta de datos: {e}"))?
            .join("voice");
        std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        models::models_dir(&base);

        let (tx, rx) = mpsc::channel::<Action>();
        let manager = Arc::new(Self {
            app: app.clone(),
            settings: Mutex::new(settings::load_settings(&base)),
            update_lock: Mutex::new(()),
            history: Mutex::new(settings::load_history(&base)),
            dir: base,
            session: Mutex::new(Session {
                status: Status::Idle,
                id: 0,
                started: None,
                settings: None,
            }),
            recorder: capture::Recorder::spawn(),
            engine: Mutex::new(None),
            hex: hex::HexEngine::default(),
            hex_busy: AtomicBool::new(false),
            downloads: models::DownloadRegistry::default(),
            abort_transcription: Arc::new(AtomicBool::new(false)),
            next_id: AtomicU64::new(1),
            actions: Mutex::new(tx),
        });

        // Every start/stop request (shortcut, button, timer) is handled in order on one thread so a quick
        // tap can never see its "stop" overtake its "start".
        let worker = manager.clone();
        thread::Builder::new()
            .name("voice-actions".into())
            .spawn(move || {
                while let Ok(action) = rx.recv() {
                    match action {
                        Action::Start => worker.start(),
                        Action::Stop { only_id, discard } => worker.stop(only_id, discard),
                        Action::Toggle => {
                            let recording = worker.session.lock().status == Status::Recording;
                            if recording {
                                worker.stop(None, false)
                            } else {
                                worker.start()
                            }
                        }
                    }
                }
            })
            .map_err(|e| e.to_string())?;

        let janitor = manager.clone();
        thread::Builder::new()
            .name("voice-janitor".into())
            .spawn(move || loop {
                thread::sleep(Duration::from_secs(15));
                janitor.unload_if_idle();
                tts_local::unload_if_idle(Duration::from_secs(5 * 60));
            })
            .map_err(|e| e.to_string())?;

        let initial = manager.settings.lock().clone();
        if let Err(e) = manager.apply_shortcut(&initial) {
            // e.g. the combination is taken by another app: the button still works
            manager.emit_error("shortcut", &e);
        }
        Ok(manager)
    }

    pub fn current_settings(&self) -> VoiceSettings {
        self.settings.lock().clone()
    }

    fn models_dir(&self) -> PathBuf {
        models::models_dir(&self.dir)
    }

    fn dispatch(&self, action: Action) {
        let _ = self.actions.lock().send(action);
    }

    fn emit_state(&self, status: Status) {
        let _ = self.app.emit("voice-state", serde_json::json!({ "status": status.as_str() }));
    }

    fn emit_error(&self, code: &str, message: &str) {
        let _ = self.app.emit(
            "voice-error",
            ErrorEvent {
                code: code.to_string(),
                message: message.to_string(),
            },
        );
    }

    fn set_status(&self, status: Status) {
        self.session.lock().status = status;
        self.emit_state(status);
    }

    // ---------------------------------------------------------------- shortcut

    pub fn apply_shortcut(self: &Arc<Self>, settings: &VoiceSettings) -> Result<(), String> {
        let registry = self.app.global_shortcut();
        // only its own shortcut: the dynamic island registers another one
        let old = VOICE_SHORTCUT.lock().take();
        if let Some(old) = old {
            let _ = registry.unregister(old);
        }
        if !settings.shortcut_enabled || settings.shortcut.trim().is_empty() {
            return Ok(());
        }
        let shortcut: Shortcut = settings
            .shortcut
            .parse()
            .map_err(|e| format!("Atajo inválido '{}': {e}", settings.shortcut))?;

        let manager = self.clone();
        registry
            .on_shortcut(shortcut, move |_app, _shortcut, event| {
                let hold = manager.settings.lock().mode == "hold";
                match (hold, event.state()) {
                    (true, ShortcutState::Pressed) => manager.dispatch(Action::Start),
                    (true, ShortcutState::Released) => manager.dispatch(Action::Stop {
                        only_id: None,
                        discard: false,
                    }),
                    (false, ShortcutState::Pressed) => manager.dispatch(Action::Toggle),
                    (false, ShortcutState::Released) => {}
                }
            })
            .map_err(|e| format!("No se pudo registrar el atajo '{}': {e}", settings.shortcut))?;
        *VOICE_SHORTCUT.lock() = Some(shortcut);
        Ok(())
    }

    // ---------------------------------------------------------------- recording

    fn start(self: &Arc<Self>) {
        let mut settings = self.settings.lock().clone();
        {
            let mut session = self.session.lock();
            if session.status != Status::Idle {
                return;
            }
            if self.hex_busy.load(Ordering::SeqCst) {
                self.emit_error("hex", "Espera a que termine la instalación o el borrado del modelo.");
                return;
            }
            // Reserve the session while checking Hex, before a concurrent model mutation can begin.
            if settings.engine == "hex" { session.status = Status::Loading; }
        }
        self.abort_transcription.store(false, Ordering::SeqCst);
        if settings.engine == "hex" {
            self.set_status(Status::Loading);
            let result = self.hex.ready_model(&settings.hex_model, &settings.language).map(|model| settings.hex_model = model);
            if let Err(error) = result {
                if !self.abort_transcription.load(Ordering::SeqCst) { self.emit_error("hex", &error); }
                self.set_status(Status::Idle);
                return;
            }
            if self.abort_transcription.load(Ordering::SeqCst) {
                self.set_status(Status::Idle);
                return;
            }
        } else if !models::is_downloaded(&self.models_dir(), &settings.model) {
            self.emit_error(
                "no_model",
                "No hay ningún modelo de voz descargado. Descarga uno en Ajustes de voz → Modelos.",
            );
            return;
        }

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let app = self.app.clone();
        let on_level: capture::LevelCallback = Arc::new(move |rms| {
            // perceptual-ish curve so quiet speech still moves the meter
            let level = (rms * 7.0).min(1.0).powf(0.6);
            let _ = app.emit("voice-level", level);
        });

        if let Err(e) = self
            .recorder
            .start(&settings.microphone, settings.max_recording_seconds, on_level)
        {
            self.emit_error("microphone", &e);
            self.set_status(Status::Idle);
            return;
        }

        {
            let mut session = self.session.lock();
            session.status = Status::Recording;
            session.id = id;
            session.started = Some(Instant::now());
            session.settings = Some(settings.clone());
        }
        self.emit_state(Status::Recording);

        // Safety net: a forgotten toggle must not record forever
        let manager = self.clone();
        let limit = Duration::from_secs(settings.max_recording_seconds as u64 + 1);
        thread::spawn(move || {
            thread::sleep(limit);
            manager.dispatch(Action::Stop {
                only_id: Some(id),
                discard: false,
            });
        });
    }

    fn stop(self: &Arc<Self>, only_id: Option<u64>, discard: bool) {
        let (started, settings) = {
            let mut session = self.session.lock();
            if session.status != Status::Recording {
                return;
            }
            if only_id.map(|id| id != session.id).unwrap_or(false) {
                return;
            }
            session.status = if discard { Status::Idle } else { Status::Transcribing };
            (session.started.take(), session.settings.take().unwrap_or_default())
        };
        self.emit_state(if discard { Status::Idle } else { Status::Transcribing });

        let captured = self.recorder.stop();
        let long_enough = started.map(|s| s.elapsed() >= MIN_RECORDING).unwrap_or(false);
        let captured = match captured {
            Some(c) if !discard && long_enough => c,
            _ => {
                if !discard {
                    self.set_status(Status::Idle);
                }
                return;
            }
        };

        let manager = self.clone();
        thread::Builder::new()
            .name("voice-transcribe".into())
            .spawn(move || manager.run_pipeline(captured, settings))
            .ok();
    }

    // ---------------------------------------------------------------- transcription

    fn run_pipeline(self: &Arc<Self>, captured: capture::Captured, settings: VoiceSettings) {
        let began = Instant::now();

        let truncated = captured.truncated;
        let audio = dsp::resample(&captured.samples, captured.sample_rate, dsp::WHISPER_RATE);
        let audio_seconds = audio.len() as f32 / dsp::WHISPER_RATE as f32;

        let prepared = if settings.vad_enabled {
            dsp::trim_to_speech(&audio, dsp::WHISPER_RATE, settings.vad_sensitivity)
        } else if audio.len() >= dsp::WHISPER_RATE as usize / 4 {
            Some(audio)
        } else {
            None
        };

        let outcome = match prepared {
            Some(mut samples) => {
                // whisper.cpp refuses clips shorter than one second
                let min_len = dsp::WHISPER_RATE as usize + dsp::WHISPER_RATE as usize / 10;
                if samples.len() < min_len {
                    samples.resize(min_len, 0.0);
                }
                self.transcribe(&settings, &samples)
            }
            None => Ok((String::new(), settings.language.clone())),
        };

        let cancelled = self.abort_transcription.load(Ordering::SeqCst);
        match outcome {
            Ok((text, language)) if !cancelled => {
                let elapsed_ms = began.elapsed().as_millis() as u64;
                let id = format!("t-{}-{}", chrono::Utc::now().timestamp_millis(), self.next_id.fetch_add(1, Ordering::SeqCst));
                let no_speech = text.is_empty();
                if !no_speech && settings.history_enabled {
                    self.push_history(
                        &settings,
                        HistoryEntry {
                            id: id.clone(),
                            text: text.clone(),
                            at: chrono::Utc::now().timestamp_millis(),
                            audio_seconds,
                            elapsed_ms,
                            model: settings.active_model(),
                            language: language.clone(),
                        },
                    );
                }
                let _ = self.app.emit(
                    "voice-transcript",
                    TranscriptEvent {
                        id,
                        text,
                        no_speech,
                        truncated,
                        audio_seconds,
                        elapsed_ms,
                        model: settings.active_model(),
                        language,
                    },
                );
            }
            Ok(_) => {}
            Err(e) if !cancelled => self.emit_error("transcription", &e),
            Err(_) => {},
        }
        self.set_status(Status::Idle);
    }

    /// `quiet`: a voice conversation transcribes its own clips without moving the dictation state shown on screen.
    fn load_model(&self, settings: &VoiceSettings, quiet: bool) -> Result<Recognizer, String> {
        let entry = catalog::find(&settings.model);
        let key = match entry {
            Some(e) => format!("{}|{}", settings.model, onnx::language_key(e, settings)),
            None => settings.model.clone(),
        };

        let mut engine = self.engine.lock();
        if let Some(loaded) = engine.as_mut() {
            if loaded.key == key {
                loaded.last_used = Instant::now();
                return Ok(loaded.recognizer.clone());
            }
        }
        *engine = None; // free the previous model before loading the next one

        if !quiet {
            self.set_status(Status::Loading);
        }
        let path = models::model_path(&self.models_dir(), &settings.model)
            .filter(|p| p.exists())
            .ok_or_else(|| format!("El modelo '{}' no está descargado", settings.model))?;

        let recognizer = match entry.map(|e| e.kind) {
            Some(kind) if kind != catalog::Kind::Whisper => {
                let entry = entry.expect("kind came from the entry");
                Recognizer::Onnx(Arc::new(onnx::load(&path, entry, settings)?))
            }
            _ => Recognizer::Whisper(Arc::new(
                WhisperContext::new_with_params(
                    path.to_str().ok_or("Ruta de modelo no válida")?,
                    WhisperContextParameters::default(),
                )
                .map_err(|e| format!("No se pudo cargar el modelo '{}': {e}", settings.model))?,
            )),
        };
        *engine = Some(LoadedModel {
            key,
            recognizer: recognizer.clone(),
            last_used: Instant::now(),
        });
        Ok(recognizer)
    }

    fn transcribe(&self, settings: &VoiceSettings, audio: &[f32]) -> Result<(String, String), String> {
        self.transcribe_with(settings, audio, false)
    }

    fn transcribe_with(&self, settings: &VoiceSettings, audio: &[f32], quiet: bool) -> Result<(String, String), String> {
        if settings.engine == "hex" {
            let independent = AtomicBool::new(false);
            let cancelled = if quiet { &independent } else { self.abort_transcription.as_ref() };
            let (text, language) = self.hex.transcribe(&settings.hex_model, &settings.language, audio, cancelled)?;
            return Ok((dsp::apply_dictionary(&text, &settings.dictionary), language));
        }
        let recognizer = self.load_model(settings, quiet)?;
        if !quiet {
            self.set_status(Status::Transcribing);
        }

        match recognizer {
            Recognizer::Whisper(ctx) => {
                // translation only exists in Whisper; other engines just transcribe
                engine::decode(&ctx, settings, audio, self.abort_transcription.clone())
            }
            Recognizer::Onnx(model) => {
                let raw = model.decode(audio)?;
                let cleaned = dsp::clean_transcript(&raw);
                let text = dsp::apply_dictionary(&cleaned, &settings.dictionary);
                let language = catalog::find(&settings.model)
                    .map(|e| onnx::effective_language(e, settings))
                    .unwrap_or_else(|| settings.language.clone());
                Ok((text, language))
            }
        }
    }

    fn unload_if_idle(&self) {
        let minutes = self.settings.lock().unload_after_minutes;
        if minutes == 0 || self.session.lock().status != Status::Idle {
            return;
        }
        let mut engine = self.engine.lock();
        let stale = engine
            .as_ref()
            .map(|m| m.last_used.elapsed() >= Duration::from_secs(minutes as u64 * 60))
            .unwrap_or(false);
        if stale {
            *engine = None;
        }
    }

    fn push_history(&self, settings: &VoiceSettings, entry: HistoryEntry) {
        let mut history = self.history.lock();
        history.insert(0, entry);
        history.truncate(settings.history_limit as usize);
        settings::save_history(&self.dir, &history);
    }
}

// ==================================================================== commands

type VoiceState<'a> = State<'a, Arc<VoiceManager>>;

struct HexOperation(Arc<VoiceManager>);
impl HexOperation {
    fn begin(manager: Arc<VoiceManager>) -> Result<Self, String> {
        {
            let session = manager.session.lock();
            if session.status != Status::Idle { return Err("Termina el dictado antes de modificar los modelos.".into()); }
            if manager.hex_busy.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
                return Err("Ya hay una instalación o un borrado de modelo en curso.".into());
            }
        }
        Ok(Self(manager))
    }
}
impl Drop for HexOperation {
    fn drop(&mut self) { self.0.hex_busy.store(false, Ordering::SeqCst); }
}

#[tauri::command]
pub async fn voice_get_settings(state: VoiceState<'_>) -> Result<VoiceSettings, String> {
    Ok(state.settings.lock().clone())
}

/// Merges a partial settings object, validates it and applies side effects (shortcut registration).
#[tauri::command]
pub async fn voice_update_settings(
    state: VoiceState<'_>,
    patch: serde_json::Value,
) -> Result<VoiceSettings, String> {
    let _serialised = state.update_lock.lock();
    let old = state.settings.lock().clone();
    let mut merged = serde_json::to_value(&old).map_err(|e| e.to_string())?;
    match (merged.as_object_mut(), patch.as_object()) {
        (Some(target), Some(changes)) => {
            for (k, v) in changes {
                if k == "reply_bot_voice" {
                    let id = v.get("id").and_then(|value| value.as_str())
                        .filter(|id| !id.is_empty() && id.len() <= 200)
                        .ok_or("Identificador de bot inválido")?;
                    let choice = v.get("choice").ok_or("Falta la voz del bot")?;
                    let voices = target.get_mut("reply_bot_voices").and_then(|value| value.as_object_mut())
                        .ok_or("No se pudieron leer las voces de los bots")?;
                    if choice.is_null() { voices.remove(id); }
                    else { voices.insert(id.to_owned(), choice.clone()); }
                    continue;
                }
                target.insert(k.clone(), v.clone());
            }
        }
        _ => return Err("Parche de ajustes inválido".to_string()),
    }
    let new: VoiceSettings = serde_json::from_value::<VoiceSettings>(merged)
        .map_err(|e| format!("Ajustes inválidos: {e}"))?
        .sanitized();

    if new.shortcut != old.shortcut || new.shortcut_enabled != old.shortcut_enabled {
        if let Err(e) = state.apply_shortcut(&new) {
            // put the previous shortcut back so the user is never left without one
            let _ = state.apply_shortcut(&old);
            return Err(e);
        }
    }
    settings::save_settings(&state.dir, &new)?;
    if old.engine != new.engine { *state.engine.lock() = None; }
    *state.settings.lock() = new.clone();
    Ok(new)
}

/// What a voice conversation heard in one turn.
#[derive(Serialize)]
pub struct ClipTranscript {
    pub text: String,
    pub language: String,
    pub no_speech: bool,
}

/// Loads the dictation model ahead of the first turn of a voice conversation, so the first answer is not slower.
#[tauri::command]
pub async fn voice_prepare_model(state: VoiceState<'_>) -> Result<(), String> {
    let manager = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let settings = manager.settings.lock().clone();
        if settings.engine == "hex" {
            manager.hex.check_model(&settings.hex_model, &settings.language)
        } else { manager.load_model(&settings, true).map(|_| ()) }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Transcribes one turn that the voice pane recorded itself (with the echo canceller of the window): 16-bit mono PCM,
/// little endian, base64. It never touches the dictation state, the history or the dictation targets.
#[tauri::command]
pub async fn voice_transcribe_clip(state: VoiceState<'_>, pcm: String, rate: u32) -> Result<ClipTranscript, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD.decode(pcm.as_bytes()).map_err(|_| "Audio no válido".to_string())?;
    if !(8_000..=96_000).contains(&rate) {
        return Err("Frecuencia de audio no válida".into());
    }
    // a turn is capped at two minutes, like dictation
    if bytes.len() > rate as usize * 2 * 125 {
        return Err("La grabación es demasiado larga".into());
    }
    let manager = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let settings = manager.settings.lock().clone();
        let samples = pcm16_to_f32(&bytes);
        let audio = dsp::resample(&samples, rate, dsp::WHISPER_RATE);
        let prepared = if settings.vad_enabled { dsp::trim_to_speech(&audio, dsp::WHISPER_RATE, settings.vad_sensitivity) } else { Some(audio) };
        let Some(mut clip) = prepared.filter(|c| c.len() >= dsp::WHISPER_RATE as usize / 4) else {
            return Ok(ClipTranscript { text: String::new(), language: settings.language.clone(), no_speech: true });
        };
        let min_len = dsp::WHISPER_RATE as usize + dsp::WHISPER_RATE as usize / 10;
        if clip.len() < min_len {
            clip.resize(min_len, 0.0);
        }
        let (text, language) = manager.transcribe_with(&settings, &clip, true)?;
        let text = text.trim().to_string();
        Ok(ClipTranscript { no_speech: text.is_empty(), text, language })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn pcm16_to_f32(bytes: &[u8]) -> Vec<f32> {
    bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect()
}

#[derive(Serialize)]
pub struct Microphones {
    pub devices: Vec<String>,
    pub default: Option<String>,
}

#[tauri::command]
pub async fn voice_list_microphones() -> Result<Microphones, String> {
    // device enumeration can block on some drivers: keep it off the async workers
    tauri::async_runtime::spawn_blocking(|| Microphones {
        devices: capture::list_input_devices(),
        default: capture::default_input_name(),
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn voice_list_models(state: VoiceState<'_>) -> Result<Vec<models::ModelInfo>, String> {
    Ok(models::list(&state.models_dir()))
}

#[tauri::command]
pub async fn voice_models_dir(state: VoiceState<'_>) -> Result<String, String> {
    Ok(state.models_dir().to_string_lossy().to_string())
}

/// Starts a download in the background; progress arrives as `voice-download-progress` events.
#[tauri::command]
pub async fn voice_download_model(state: VoiceState<'_>, id: String) -> Result<(), String> {
    if state.downloads.is_active(&id) {
        return Err("Ese modelo ya se está descargando".to_string());
    }
    let manager: Arc<VoiceManager> = state.inner().clone();
    let app = manager.app.clone();
    let dir = manager.models_dir();
    tauri::async_runtime::spawn(async move {
        let _ = models::download(app, &manager.downloads, dir, id).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn voice_cancel_download(state: VoiceState<'_>, id: String) -> Result<(), String> {
    state.downloads.cancel(&id);
    Ok(())
}

#[tauri::command]
pub async fn voice_delete_model(state: VoiceState<'_>, id: String) -> Result<(), String> {
    if state.downloads.is_active(&id) {
        return Err("Cancela la descarga antes de borrar el modelo".to_string());
    }
    {
        let mut engine = state.engine.lock();
        if engine.as_ref().map(|m| m.key.split('|').next() == Some(id.as_str())).unwrap_or(false) {
            *engine = None;
        }
    }
    models::delete(&state.models_dir(), &id)
}

#[tauri::command]
pub async fn voice_unload_model(state: VoiceState<'_>) -> Result<(), String> {
    if state.session.lock().status == Status::Idle {
        *state.engine.lock() = None;
    }
    Ok(())
}

#[tauri::command]
pub async fn voice_hex_status(state: VoiceState<'_>, language: Option<String>) -> Result<hex::HexStatus, String> {
    let manager = state.inner().clone();
    let language = language.unwrap_or_else(|| manager.settings.lock().language.clone());
    tauri::async_runtime::spawn_blocking(move || manager.hex.status(&language)).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn voice_hex_prepare(state: VoiceState<'_>, model: String, language: String) -> Result<(), String> {
    let manager = state.inner().clone();
    let operation = HexOperation::begin(manager.clone())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = operation;
        manager.hex.prepare(&model, &language, |progress| {
            let _ = manager.app.emit("voice-hex-progress", serde_json::json!({ "model": model, "progress": progress }));
        })
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn voice_hex_cancel(state: VoiceState<'_>) -> Result<(), String> {
    let manager = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.hex.shutdown()).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn voice_hex_delete(state: VoiceState<'_>, model: String) -> Result<(), String> {
    let manager = state.inner().clone();
    let operation = HexOperation::begin(manager.clone())?;
    tauri::async_runtime::spawn_blocking(move || { let _operation = operation; manager.hex.delete_model(&model) }).await.map_err(|e| e.to_string())?
}

pub fn shutdown(app: &AppHandle) {
    if let Some(manager) = app.try_state::<Arc<VoiceManager>>() {
        manager.abort_transcription.store(true, Ordering::SeqCst);
        manager.hex.shutdown();
    }
}

#[tauri::command]
pub async fn voice_start(state: VoiceState<'_>) -> Result<(), String> {
    state.dispatch(Action::Start);
    Ok(())
}

#[tauri::command]
pub async fn voice_stop(state: VoiceState<'_>) -> Result<(), String> {
    state.dispatch(Action::Stop {
        only_id: None,
        discard: false,
    });
    Ok(())
}

#[tauri::command]
pub async fn voice_toggle(state: VoiceState<'_>) -> Result<(), String> {
    state.dispatch(Action::Toggle);
    Ok(())
}

/// Aborts the current recording (discarding the audio) or an in-flight transcription.
#[tauri::command]
pub async fn voice_cancel(state: VoiceState<'_>) -> Result<(), String> {
    let status = state.session.lock().status;
    match status {
        Status::Recording => state.dispatch(Action::Stop {
            only_id: None,
            discard: true,
        }),
        Status::Loading | Status::Transcribing => {
            state.abort_transcription.store(true, Ordering::SeqCst);
            if status == Status::Transcribing && state.settings.lock().engine == "hex" {
                state.hex.cancel();
            }
        }
        Status::Idle => {}
    }
    Ok(())
}

#[tauri::command]
pub async fn voice_status(state: VoiceState<'_>) -> Result<String, String> {
    Ok(state.session.lock().status.as_str().to_string())
}

#[tauri::command]
pub async fn voice_history(state: VoiceState<'_>) -> Result<Vec<HistoryEntry>, String> {
    Ok(state.history.lock().clone())
}

#[tauri::command]
pub async fn voice_history_delete(state: VoiceState<'_>, id: String) -> Result<(), String> {
    let mut history = state.history.lock();
    history.retain(|e| e.id != id);
    settings::save_history(&state.dir, &history);
    Ok(())
}

#[tauri::command]
pub async fn voice_history_clear(state: VoiceState<'_>) -> Result<(), String> {
    let mut history = state.history.lock();
    history.clear();
    settings::save_history(&state.dir, &history);
    Ok(())
}
