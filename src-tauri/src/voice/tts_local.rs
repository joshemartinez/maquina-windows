//! Downloadable speech synthesis models. Inference runs on CPU with the bundled ONNX runtime.

use super::recommendation::Hardware;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sherpa_onnx::{
    GenerationConfig, OfflineTts, OfflineTtsConfig, OfflineTtsKittenModelConfig,
    OfflineTtsKokoroModelConfig, OfflineTtsSupertonicModelConfig, OfflineTtsVitsModelConfig,
};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const ASSETS: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models";
const LANG_2: &[&str] = &["es", "en", "fr", "pt", "ko"];
const LANG_3: &[&str] = &[
    "es", "en", "fr", "pt", "ko", "ja", "ar", "bg", "cs", "da", "de", "el", "et", "fi", "hi", "hr",
    "hu", "id", "it", "lt", "lv", "nl", "pl", "ro", "ru", "sk", "sl", "sv", "tr", "uk", "vi",
];
const SPEAKERS: &[&str] = &["F1", "F2", "F3", "F4", "F5", "M1", "M2", "M3", "M4", "M5"];
const FILES: [&str; 7] = [
    "duration_predictor.int8.onnx",
    "text_encoder.int8.onnx",
    "vector_estimator.int8.onnx",
    "vocoder.int8.onnx",
    "tts.json",
    "unicode_indexer.bin",
    "voice.bin",
];
const MIB: u64 = 1024 * 1024;
const SAMPLE: &str =
    "Hola, soy tu asistente. Mañana, Inés revisará 12 archivos de la API en Ciudad de México.";
const SAMPLE_EN: &str =
    "Hello, I am your assistant. Tomorrow, Ana will review twelve files before the meeting.";
const KITTEN_VOICES: &[&str] = &["M2", "F2", "M3", "F3", "M4", "F4", "M5", "F5"];
// Curated voices with stable speaker IDs in the pinned Kokoro archive.
const KOKORO_VOICES: &[&str] = &[
    "Voz 1", "Voz 2", "Voz 3", "Voz 4", "Voz 47", "Voz 48", "Voz 49", "Voz 50",
];
const KOKORO_IDS: &[i32] = &[0, 1, 2, 3, 46, 47, 48, 49];
const LEXICON: &str = "lexicon-en-us.txt";
const LEXICON_BYTES: u64 = 6_305_773;
const LEXICON_HASH: &str = "8b67ae549a465eee78f92ecb74644ad90c3c58ce65f19c68baf85878a10ef73a";

enum Family {
    Supertonic(i32),
    Kitten(&'static str),
    Kokoro,
    Coqui,
}

struct Model {
    id: &'static str,
    name: &'static str,
    asset: &'static str,
    sha256: &'static str,
    bytes: u64,
    languages: &'static [&'static str],
    ram_mib: u64,
    family: Family,
    speed: u8,
    accuracy: u8,
}

impl Model {
    fn speakers(&self) -> &'static [&'static str] {
        match self.family {
            Family::Supertonic(_) => SPEAKERS,
            Family::Kitten(_) => KITTEN_VOICES,
            Family::Kokoro => KOKORO_VOICES,
            Family::Coqui => &["CSS10"],
        }
    }

    fn download_bytes(&self) -> u64 {
        self.bytes
            + if matches!(self.family, Family::Kitten(_)) {
                LEXICON_BYTES
            } else {
                0
            }
    }

    fn sample(&self) -> (&'static str, &'static str, &'static str) {
        if self.languages.contains(&"es") {
            ("es", "Hola, soy tu asistente.", SAMPLE)
        } else {
            ("en", "Hello, I am your assistant.", SAMPLE_EN)
        }
    }
}

const MODELS: &[Model] = &[
    Model {
        id: "supertonic-2",
        name: "Supertonic 2",
        asset: "sherpa-onnx-supertonic-tts-int8-2026-03-06",
        sha256: "8c74359f63edd5045d47747f65331f0f6dbcbc91d7e898dd756d631295fe3259",
        bytes: 84_692_981,
        languages: LANG_2,
        ram_mib: 400,
        family: Family::Supertonic(5),
        speed: 5,
        accuracy: 4,
    },
    Model {
        id: "supertonic-3",
        name: "Supertonic 3",
        asset: "sherpa-onnx-supertonic-3-tts-int8-2026-05-11",
        sha256: "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427",
        bytes: 128_774_318,
        languages: LANG_3,
        ram_mib: 650,
        family: Family::Supertonic(8),
        speed: 4,
        accuracy: 5,
    },
    Model {
        id: "kitten-nano",
        name: "KittenTTS Nano",
        asset: "kitten-nano-en-v0_8-int8",
        sha256: "6fa5be852612ce761094ba74ee6123b4fc4acfefa79bf64dc63acae4a83af2fd",
        bytes: 31_220_690,
        languages: &["en"],
        ram_mib: 180,
        family: Family::Kitten("model.int8.onnx"),
        speed: 5,
        accuracy: 3,
    },
    Model {
        id: "kitten-micro",
        name: "KittenTTS Micro",
        asset: "kitten-micro-en-v0_8",
        sha256: "85faaea7511ca9d1d2f251fed0a4553bdf0d1ee046102fa60ddd8046c751f76f",
        bytes: 44_423_643,
        languages: &["en"],
        ram_mib: 250,
        family: Family::Kitten("model.onnx"),
        speed: 4,
        accuracy: 3,
    },
    Model {
        id: "kitten-mini",
        name: "KittenTTS Mini",
        asset: "kitten-mini-en-v0_8",
        sha256: "518f9b130320f690d5b5476df77bde4215fca67773cda16710318e5081234b9d",
        bytes: 67_547_594,
        languages: &["en"],
        ram_mib: 325,
        family: Family::Kitten("model.onnx"),
        speed: 4,
        accuracy: 4,
    },
    Model {
        id: "kokoro-int8",
        name: "Kokoro 82M",
        asset: "kokoro-int8-multi-lang-v1_0",
        sha256: "72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653",
        bytes: 132_353_410,
        languages: &["en", "zh"],
        ram_mib: 550,
        family: Family::Kokoro,
        speed: 3,
        accuracy: 4,
    },
    Model {
        id: "coqui-css10-es",
        name: "Coqui VITS · Español",
        asset: "vits-coqui-es-css10",
        sha256: "00a725c3611c5510cade535dbb8e5a1bde81b032d085b77972eb80b1d240cd1e",
        bytes: 67_086_376,
        languages: &["es"],
        ram_mib: 275,
        family: Family::Coqui,
        speed: 4,
        accuracy: 3,
    },
];

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct VoiceChoice {
    pub model: String,
    pub speaker: String,
}

impl VoiceChoice {
    pub fn sanitized(mut self) -> Self {
        if self.model != "auto" && model(&self.model).is_none() {
            self.model = "system".into();
        }
        let valid_speaker = if self.model == "auto" {
            MODELS
                .iter()
                .any(|m| m.speakers().contains(&self.speaker.as_str()))
        } else {
            model(&self.model).is_some_and(|m| m.speakers().contains(&self.speaker.as_str()))
        };
        if !valid_speaker {
            self.speaker.clear();
        }
        self
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Benchmark {
    first_audio_ms: u64,
    realtime_factor: f64,
    memory_bytes: u64,
}

#[derive(Deserialize, Serialize)]
struct Measurement {
    machine: String,
    result: Benchmark,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    id: &'static str,
    name: &'static str,
    bytes: u64,
    languages: &'static [&'static str],
    speakers: &'static [&'static str],
    installed: bool,
    compatible: bool,
    estimated_ram_bytes: u64,
    speed: u8,
    accuracy: u8,
    sample_language: &'static str,
    benchmark: Option<Benchmark>,
}

#[derive(Serialize)]
pub struct Catalog {
    hardware: Hardware,
    recommended: Option<&'static str>,
    reason: &'static str,
    models: Vec<ModelInfo>,
}

#[derive(Serialize)]
pub struct Speech {
    audio: String,
    fallback: Option<String>,
}

struct Loaded {
    path: PathBuf,
    engine: OfflineTts,
    last_used: Instant,
}

static ENGINE: Mutex<Option<Loaded>> = Mutex::new(None);
static FILE_OPERATION: Mutex<()> = Mutex::new(());

fn model(id: &str) -> Option<&'static Model> {
    MODELS.iter().find(|m| m.id == id)
}

fn known_model(id: &str) -> Result<&'static Model, String> {
    model(id).ok_or_else(|| "Modelo de voz desconocido.".into())
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|p| p.join("voice").join("speech-models"))
        .map_err(display)
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn installed(root: &Path, model: &Model) -> bool {
    let valid = |file: &str| {
        root.join(file)
            .metadata()
            .is_ok_and(|info| info.is_file() && info.len() > 0)
    };
    root.join(".complete").is_file()
        && match model.family {
            Family::Supertonic(_) => FILES.iter().all(|file| valid(file)),
            Family::Kitten(name) => [name, "tokens.txt", "voices.bin", LEXICON]
                .iter()
                .all(|file| valid(file)),
            Family::Kokoro => [
                "model.int8.onnx",
                "tokens.txt",
                "voices.bin",
                "lexicon-us-en.txt",
                "lexicon-zh.txt",
                "phone-zh.fst",
                "number-zh.fst",
            ]
            .iter()
            .all(|file| valid(file)),
            Family::Coqui => valid("model.onnx") && valid("tokens.txt"),
        }
}

fn language(code: &str) -> &str {
    code.split(['-', '_']).next().unwrap_or("")
}

fn threads(hardware: &Hardware) -> i32 {
    (hardware.physical_cores / 2).clamp(1, 4) as i32
}

fn fingerprint(hardware: &Hardware) -> String {
    format!(
        "v1:{}:{}:{}:{}:{}:{}",
        std::env::consts::ARCH,
        hardware.cpu,
        hardware.memory_bytes,
        hardware.logical_cores,
        hardware.simd,
        threads(hardware)
    )
}

fn measurement(path: &Path, hardware: &Hardware) -> Option<Benchmark> {
    let data = std::fs::read(path.join("benchmark.json")).ok()?;
    let value: Measurement = serde_json::from_slice(&data).ok()?;
    (value.machine == fingerprint(hardware)).then_some(value.result)
}

fn score(model: &Model, hardware: &Hardware, lang: &str, measured: Option<&Benchmark>) -> i32 {
    if !model.languages.contains(&lang) {
        return -1000;
    }
    if hardware.memory_bytes < model.ram_mib * MIB * 3
        || measured.is_some_and(|m| m.memory_bytes > hardware.memory_bytes / 3)
    {
        return -500;
    }
    let modest = hardware.physical_cores <= 4
        || hardware.memory_bytes < 8 * 1024 * MIB
        || hardware.simd == "Básico";
    let preference = if modest {
        i32::from(model.speed) * 12 + i32::from(model.accuracy) * 3 - model.ram_mib as i32 / 35
    } else {
        i32::from(model.accuracy) * 12 + i32::from(model.speed) * 4 - model.ram_mib as i32 / 200
    };
    match measured {
        Some(m) if m.realtime_factor >= 0.9 => preference - 80,
        Some(m) if m.realtime_factor < 0.65 && m.first_audio_ms < 2_000 => preference + 5,
        _ => preference,
    }
}

fn catalog(path: &Path, hardware: Hardware, lang: &str) -> Catalog {
    let lang = language(lang);
    let mut entries: Vec<_> = MODELS
        .iter()
        .map(|model| {
            let root = path.join(model.id);
            let installed = installed(&root, model);
            let benchmark = installed.then(|| measurement(&root, &hardware)).flatten();
            let rank = score(model, &hardware, lang, benchmark.as_ref());
            (
                rank,
                ModelInfo {
                    id: model.id,
                    name: model.name,
                    bytes: model.download_bytes(),
                    languages: model.languages,
                    speakers: model.speakers(),
                    installed,
                    compatible: model.languages.contains(&lang),
                    estimated_ram_bytes: model.ram_mib * MIB,
                    speed: model.speed,
                    accuracy: model.accuracy,
                    sample_language: model.sample().0,
                    benchmark,
                },
            )
        })
        .collect();
    entries.sort_by_key(|(rank, _)| std::cmp::Reverse(*rank));
    let best = entries.first().filter(|(rank, _)| *rank >= -80);
    let recommended = best.map(|(_, m)| m.id);
    let reason = match best {
        Some((_, m)) if m.benchmark.is_some() => {
            "La recomendación tiene en cuenta la prueba realizada en tu equipo."
        }
        Some(_) => "Es la mejor combinación de velocidad y precisión estimadas para tu equipo y este idioma.",
        None => "No hay un modelo local recomendado para este idioma y equipo.",
    };
    Catalog {
        hardware,
        recommended,
        reason,
        models: entries.into_iter().map(|(_, m)| m).collect(),
    }
}

fn install(path: &Path, model: &Model, progress: impl Fn(u64)) -> Result<(), String> {
    let _operation = FILE_OPERATION
        .try_lock()
        .ok_or("Ya hay un cambio de modelo en curso.")?;
    let target = path.join(model.id);
    if installed(&target, model) {
        return Ok(());
    }
    std::fs::create_dir_all(path).map_err(display)?;
    let part = target.with_extension("part");
    let lexicon = target.with_extension("lexicon.part");
    let result = (|| {
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(900))
            .build()
            .map_err(display)?;
        download_asset(
            &client,
            &format!("{}.tar.bz2", model.asset),
            model.bytes,
            model.sha256,
            &part,
            &progress,
        )?;
        if matches!(model.family, Family::Kitten(_)) {
            download_asset(
                &client,
                LEXICON,
                LEXICON_BYTES,
                LEXICON_HASH,
                &lexicon,
                |received| progress(model.bytes + received),
            )?;
        }
        super::models::extract_package(&part, &target)?;
        if matches!(model.family, Family::Kitten(_)) {
            std::fs::rename(&lexicon, target.join(LEXICON)).map_err(display)?;
        }
        if !installed(&target, model) {
            return Err("El paquete de voz est? incompleto.".into());
        }
        Ok(())
    })();
    let _ = std::fs::remove_file(part);
    let _ = std::fs::remove_file(lexicon);
    result
}

fn download_asset(
    client: &reqwest::blocking::Client,
    asset: &str,
    size: u64,
    sha256: &str,
    destination: &Path,
    progress: impl Fn(u64),
) -> Result<(), String> {
    let mut response = client
        .get(format!("{ASSETS}/{asset}"))
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(display)?;
    let mut file = std::fs::File::create(destination).map_err(display)?;
    let mut hasher = Sha256::new();
    let mut received = 0;
    let mut reported = 0;
    let mut buffer = [0; 64 * 1024];
    loop {
        let bytes = response.read(&mut buffer).map_err(display)?;
        if bytes == 0 {
            break;
        }
        received += bytes as u64;
        if received > size {
            return Err("La descarga excede el tamaño esperado.".into());
        }
        file.write_all(&buffer[..bytes]).map_err(display)?;
        hasher.update(&buffer[..bytes]);
        if received - reported >= MIB || received == size {
            reported = received;
            progress(received);
        }
    }
    file.sync_all().map_err(display)?;
    drop(file);
    if received != size || format!("{:x}", hasher.finalize()) != sha256 {
        return Err("La descarga no coincide con el tamaño o la firma esperados.".into());
    }
    Ok(())
}

fn remove(path: &Path, model: &Model) -> Result<(), String> {
    let _operation = FILE_OPERATION
        .try_lock()
        .ok_or("Ya hay un cambio de modelo en curso.")?;
    let target = path.join(model.id);
    let mut engine = ENGINE.lock();
    if engine.as_ref().is_some_and(|loaded| loaded.path == target) {
        *engine = None;
    }
    if target.exists() {
        std::fs::remove_dir_all(target).map_err(display)?;
    }
    Ok(())
}

fn load(path: &Path, model: &Model, n_threads: i32) -> Result<OfflineTts, String> {
    if !installed(path, model) {
        return Err("El modelo local no est? instalado.".into());
    }
    let get = |file: &str| path.join(file).to_string_lossy().into_owned();
    let file = |name: &str| Some(get(name));
    let mut config = OfflineTtsConfig::default();
    config.model.provider = Some("cpu".into());
    config.model.num_threads = n_threads;
    match model.family {
        Family::Supertonic(_) => {
            let [duration_predictor, text_encoder, vector_estimator, vocoder, tts_json, unicode_indexer, voice_style] =
                FILES.map(file);
            config.model.supertonic = OfflineTtsSupertonicModelConfig {
                duration_predictor,
                text_encoder,
                vector_estimator,
                vocoder,
                tts_json,
                unicode_indexer,
                voice_style,
            };
        }
        Family::Kitten(name) => {
            config.model.kitten = OfflineTtsKittenModelConfig {
                model: file(name),
                voices: file("voices.bin"),
                tokens: file("tokens.txt"),
                lexicon: file(LEXICON),
                ..Default::default()
            }
        }
        Family::Kokoro => {
            config.model.kokoro = OfflineTtsKokoroModelConfig {
                model: file("model.int8.onnx"),
                voices: file("voices.bin"),
                tokens: file("tokens.txt"),
                lexicon: Some(format!(
                    "{},{}",
                    get("lexicon-us-en.txt"),
                    get("lexicon-zh.txt")
                )),
                ..Default::default()
            };
            config.rule_fsts = Some(format!("{},{}", get("phone-zh.fst"), get("number-zh.fst")));
        }
        Family::Coqui => {
            config.model.vits = OfflineTtsVitsModelConfig {
                model: file("model.onnx"),
                tokens: file("tokens.txt"),
                ..Default::default()
            }
        }
    }
    OfflineTts::create(&config)
        .filter(|e| match model.family {
            Family::Kokoro => e.num_speakers() > 49,
            Family::Coqui => e.num_speakers() <= 1,
            _ => e.num_speakers() == model.speakers().len() as i32,
        })
        .ok_or_else(|| "No se pudo cargar el modelo de voz local.".into())
}

fn generate(
    engine: &OfflineTts,
    model: &Model,
    speaker: &str,
    lang: &str,
    text: &str,
) -> Result<sherpa_onnx::GeneratedAudio, String> {
    let text = text.replace('\0', "");
    let text = if matches!(model.family, Family::Coqui) {
        coqui_text(&text)
    } else {
        text
    };
    let fallback = if matches!(model.family, Family::Kokoro) && lang == "zh" {
        4
    } else {
        0
    };
    let index = model
        .speakers()
        .iter()
        .position(|name| *name == speaker)
        .unwrap_or(fallback);
    let config = GenerationConfig {
        sid: if matches!(model.family, Family::Kokoro) {
            KOKORO_IDS[index]
        } else {
            index as i32
        },
        num_steps: match model.family {
            Family::Supertonic(steps) => steps,
            _ => 5,
        },
        extra: Some([("lang".into(), serde_json::json!(lang))].into()),
        ..Default::default()
    };
    engine
        .generate_with_config(&text, &config, None::<fn(&[f32], f32) -> bool>)
        .filter(|audio| audio.sample_rate() > 0 && !audio.samples().is_empty())
        .ok_or_else(|| "El modelo local no generó audio.".into())
}

// CSS10 was trained on written characters and has no digit symbols in its vocabulary.
fn coqui_text(text: &str) -> String {
    const DIGITS: [&str; 10] = [
        "cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve",
    ];
    let mut spoken = String::with_capacity(text.len());
    for ch in text.chars() {
        if let Some(digit) = ch.to_digit(10) {
            if !spoken.ends_with(' ') {
                spoken.push(' ');
            }
            spoken.push_str(DIGITS[digit as usize]);
            spoken.push(' ');
        } else {
            spoken.push(ch);
        }
    }
    spoken
}

fn wav(audio: &sherpa_onnx::GeneratedAudio) -> String {
    use base64::Engine as _;
    let samples = audio.samples();
    let length = (samples.len() * 2) as u32;
    let rate = audio.sample_rate() as u32;
    let mut bytes = Vec::with_capacity(44 + length as usize);
    bytes.extend(b"RIFF");
    bytes.extend((36 + length).to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16u32.to_le_bytes());
    bytes.extend(1u16.to_le_bytes()); // PCM
    bytes.extend(1u16.to_le_bytes()); // mono
    bytes.extend(rate.to_le_bytes());
    bytes.extend((rate * 2).to_le_bytes());
    bytes.extend(2u16.to_le_bytes());
    bytes.extend(16u16.to_le_bytes());
    bytes.extend(b"data");
    bytes.extend(length.to_le_bytes());
    for &sample in samples {
        bytes.extend(((sample.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn synthesize(
    path: &Path,
    model: &Model,
    speaker: &str,
    lang: &str,
    text: &str,
    hardware: &Hardware,
) -> Result<String, String> {
    if !model.languages.contains(&lang) {
        return Err("El modelo no tiene voz para este idioma.".into());
    }
    let target = path.join(model.id);
    let mut loaded = ENGINE.lock();
    if !installed(&target, model) {
        return Err("El modelo local no está instalado.".into());
    }
    if !loaded.as_ref().is_some_and(|cache| cache.path == target) {
        *loaded = None;
        *loaded = Some(Loaded {
            engine: load(&target, model, threads(hardware))?,
            path: target,
            last_used: Instant::now(),
        });
    }
    let loaded = loaded.as_mut().unwrap();
    let audio = generate(&loaded.engine, model, speaker, lang, text)?;
    loaded.last_used = Instant::now();
    Ok(wav(&audio))
}

fn process_memory(system: &mut sysinfo::System, pid: sysinfo::Pid) -> u64 {
    system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), false);
    system.process(pid).map_or(0, sysinfo::Process::memory)
}

fn benchmark(path: &Path, model: &Model, hardware: &Hardware) -> Result<Benchmark, String> {
    let target = path.join(model.id);
    let mut cached = ENGINE.lock();
    *cached = None;
    let pid = sysinfo::get_current_pid().map_err(display)?;
    let mut system = sysinfo::System::new();
    let baseline = process_memory(&mut system, pid);
    let start = Instant::now();
    let engine = load(&target, model, threads(hardware))?;
    let (lang, introduction, sample) = model.sample();
    generate(&engine, model, "", lang, introduction)?;
    let first_audio_ms = start.elapsed().as_millis() as u64;
    let start = Instant::now();
    let audio = generate(&engine, model, "", lang, sample)?;
    let realtime_factor =
        start.elapsed().as_secs_f64() / (audio.samples().len() as f64 / audio.sample_rate() as f64);
    let memory_bytes = process_memory(&mut system, pid).saturating_sub(baseline);
    let result = Benchmark {
        first_audio_ms,
        realtime_factor,
        memory_bytes,
    };
    let data = serde_json::to_vec(&Measurement {
        machine: fingerprint(hardware),
        result: result.clone(),
    })
    .map_err(display)?;
    std::fs::write(target.join("benchmark.json"), data).map_err(display)?;
    *cached = Some(Loaded {
        path: target,
        engine,
        last_used: Instant::now(),
    });
    Ok(result)
}

pub(super) fn unload_if_idle(timeout: Duration) {
    if let Some(mut engine) = ENGINE.try_lock() {
        if engine
            .as_ref()
            .is_some_and(|loaded| loaded.last_used.elapsed() >= timeout)
        {
            *engine = None;
        }
    }
}

#[tauri::command]
pub async fn tts_local_status(app: AppHandle, lang: String) -> Result<Catalog, String> {
    let path = dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || catalog(&path, Hardware::detect(), &lang))
        .await
        .map_err(display)
}

#[tauri::command]
pub async fn tts_local_install(app: AppHandle, id: String) -> Result<(), String> {
    let path = dir(&app)?;
    let model = known_model(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        install(&path, model, |received| {
            let _ = app.emit(
                "tts-local-download",
                serde_json::json!({ "id": model.id, "received": received, "total": model.download_bytes() }),
            );
        })?;
        let _ = app.emit("tts-local-catalog-changed", ());
        Ok(())
    })
    .await
    .map_err(display)?
}

#[tauri::command]
pub async fn tts_local_delete(app: AppHandle, id: String) -> Result<(), String> {
    let path = dir(&app)?;
    let model = known_model(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        remove(&path, model)?;
        let _ = app.emit("tts-local-catalog-changed", ());
        Ok(())
    })
    .await
    .map_err(display)?
}

#[tauri::command]
pub async fn tts_local_benchmark(app: AppHandle, id: String) -> Result<Benchmark, String> {
    let path = dir(&app)?;
    let model = known_model(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = benchmark(&path, model, &Hardware::detect())?;
        let _ = app.emit("tts-local-catalog-changed", ());
        Ok(result)
    })
    .await
    .map_err(display)?
}

#[tauri::command]
pub async fn tts_local_synthesize(
    app: AppHandle,
    text: String,
    model: String,
    speaker: String,
    lang: String,
    system_voice: String,
    preview: bool,
) -> Result<Speech, String> {
    let path = dir(&app)?;
    let choice = VoiceChoice { model, speaker }.sanitized();
    let clean = text.chars().take(1_000).collect::<String>();
    if clean.trim().is_empty() {
        return Err("No hay texto que leer.".into());
    }
    let local = tauri::async_runtime::spawn_blocking(move || {
        let hardware = Hardware::detect();
        let lang = language(&lang.to_ascii_lowercase()).to_string();
        let candidate = if choice.model == "auto" {
            catalog(&path, hardware.clone(), &lang)
                .models
                .into_iter()
                .filter(|m| m.installed && m.compatible)
                .find_map(|m| {
                    known_model(m.id)
                        .ok()
                        .filter(|m| hardware.memory_bytes >= m.ram_mib * MIB * 3)
                })
                .ok_or("No hay un modelo local instalado para este idioma.".to_string())
        } else {
            known_model(&choice.model)
        };
        (
            candidate.and_then(|m| synthesize(&path, m, &choice.speaker, &lang, &clean, &hardware)),
            lang,
        )
    })
    .await
    .map_err(display)?;
    match local {
        (Ok(audio), _) => Ok(Speech {
            audio,
            fallback: None,
        }),
        (Err(error), _) if preview => Err(error),
        (Err(error), lang) => {
            let audio = super::tts::tts_synthesize(text, Some(system_voice), Some(lang))
                .await
                .map_err(|system| format!("{error} Voz del sistema: {system}"))?;
            Ok(Speech {
                audio,
                fallback: Some(error),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn machine(gib: u64, cores: usize) -> Hardware {
        Hardware {
            cpu: "Prueba".into(),
            physical_cores: cores,
            logical_cores: cores * 2,
            memory_bytes: gib * 1024 * MIB,
            simd: "AVX2".into(),
            gpus: vec![],
        }
    }

    #[test]
    fn rank_varies_by_hardware_and_language() {
        let path = Path::new("missing-models-test");
        assert_eq!(
            catalog(path, machine(4, 2), "es-MX").recommended,
            Some("supertonic-2")
        );
        assert_eq!(
            catalog(path, machine(32, 8), "es-MX").recommended,
            Some("supertonic-3")
        );
        assert_eq!(
            catalog(path, machine(4, 2), "ja").recommended,
            Some("supertonic-3")
        );
        assert_eq!(
            catalog(path, machine(32, 8), "zh").recommended,
            Some("kokoro-int8")
        );
        let slow = Benchmark {
            first_audio_ms: 2200,
            realtime_factor: 1.1,
            memory_bytes: 500 * MIB,
        };
        assert!(
            score(&MODELS[1], &machine(32, 8), "es", Some(&slow))
                < score(&MODELS[0], &machine(32, 8), "es", None)
        );
    }

    #[test]
    fn malformed_choices_never_become_paths_or_voice_indices() {
        let choice = VoiceChoice {
            model: "../other".into(),
            speaker: "M900".into(),
        }
        .sanitized();
        assert_eq!(choice.model, "system");
        assert!(choice.speaker.is_empty());
    }

    #[test]
    fn voice_presets_are_validated_against_the_selected_model() {
        let choice = VoiceChoice {
            model: "coqui-css10-es".into(),
            speaker: "CSS10".into(),
        };
        assert_eq!(choice.clone().sanitized(), choice);
        let other = VoiceChoice {
            speaker: "M1".into(),
            ..choice
        };
        assert!(other.sanitized().speaker.is_empty());
        assert_eq!(
            coqui_text("Revisa 12 archivos.")
                .split_whitespace()
                .collect::<Vec<_>>(),
            ["Revisa", "uno", "dos", "archivos."]
        );
    }

    #[test]
    #[ignore = "downloads the real catalog and measures synthesis"]
    fn real_models_download_benchmark_speak_and_delete() {
        use base64::Engine as _;
        let path = std::env::temp_dir().join(format!("maquina-speech-test-{}", std::process::id()));
        let hardware = Hardware::detect();
        for model in MODELS {
            install(&path, model, |_| {}).unwrap();
            let measured = benchmark(&path, model, &hardware).unwrap();
            assert!(measured.first_audio_ms > 0 && measured.realtime_factor > 0.0);
            assert!(measurement(&path.join(model.id), &hardware).is_some());
            assert!(measurement(&path.join(model.id), &machine(4, 2)).is_none());
            let (lang, _, sample) = model.sample();
            for speaker in model.speakers().iter().take(2) {
                let encoded = synthesize(&path, model, speaker, lang, sample, &hardware).unwrap();
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .unwrap();
                assert_eq!(&bytes[..4], b"RIFF");
                assert_eq!(&bytes[8..12], b"WAVE");
                assert!(bytes.len() > 40_000);
                let peak = bytes[44..]
                    .chunks_exact(2)
                    .map(|pcm| i16::from_le_bytes([pcm[0], pcm[1]]).unsigned_abs())
                    .max()
                    .unwrap();
                assert!(peak > 400, "Generated audio is silent");
            }
            if model.languages.contains(&"zh") {
                let chinese = synthesize(
                    &path,
                    model,
                    "",
                    "zh",
                    "你好，明天上午我们一起检查文件。",
                    &hardware,
                )
                .unwrap();
                assert!(
                    chinese.len() > 40_000,
                    "{} did not generate Chinese audio",
                    model.name
                );
            }
            eprintln!(
                "{}: {} ms · RTF {:.2} · {} MiB",
                model.name,
                measured.first_audio_ms,
                measured.realtime_factor,
                measured.memory_bytes / MIB
            );
            remove(&path, model).unwrap();
            assert!(!installed(&path.join(model.id), model));
            assert!(synthesize(&path, model, "", lang, sample, &hardware).is_err());
        }
        std::fs::remove_dir(path).unwrap();
    }
}
