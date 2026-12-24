//! Recognition with the ONNX engine (sherpa-onnx): Parakeet, FastConformer, Moonshine, SenseVoice, Canary...
//!
//! Every package is a folder of ONNX/ORT files plus `tokens.txt`. Instead of hard-coding file names per
//! model, files are found by prefix and the int8 variant wins when both exist.

use sherpa_onnx::{
    OfflineCanaryModelConfig, OfflineModelConfig, OfflineMoonshineModelConfig, OfflineNemoEncDecCtcModelConfig,
    OfflineOmnilingualAsrCtcModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineSenseVoiceModelConfig,
    OfflineTransducerModelConfig,
};
use std::path::Path;
use std::thread;

use super::catalog::{Entry, Kind};
use super::settings::VoiceSettings;

pub struct OnnxModel {
    recognizer: OfflineRecognizer,
}

/// Models whose language is baked in when they are created: changing the language means loading again.
pub fn language_key(entry: &Entry, settings: &VoiceSettings) -> String {
    match entry.kind {
        Kind::SenseVoice | Kind::Canary => effective_language(entry, settings),
        _ => String::new(),
    }
}

/// The language code a model will be run with ("auto" never reaches models that need one).
pub fn effective_language(entry: &Entry, settings: &VoiceSettings) -> String {
    let wanted = settings.language.as_str();
    let supported = |code: &str| entry.languages.iter().any(|l| *l == "*" || *l == code);
    if wanted != "auto" && supported(wanted) {
        return wanted.to_string();
    }
    match entry.kind {
        // these cannot detect the language: fall back to the model's first one (English for Canary)
        Kind::Canary => {
            if supported("en") {
                "en".to_string()
            } else {
                entry.languages.first().copied().unwrap_or("en").to_string()
            }
        }
        Kind::SenseVoice => String::new(), // sense-voice auto-detects when the language is empty
        _ => {
            if entry.languages.len() == 1 && entry.languages[0] != "*" {
                entry.languages[0].to_string()
            } else {
                "auto".to_string()
            }
        }
    }
}

/// First `.onnx`/`.ort` file in `dir` whose name starts with `prefix`; the int8 build is preferred.
fn find_model(dir: &Path, prefix: &str) -> Result<String, String> {
    let mut candidates: Vec<String> = std::fs::read_dir(dir)
        .map_err(|e| format!("No se pudo leer el modelo: {e}"))?
        .flatten()
        .filter_map(|f| {
            let name = f.file_name().to_string_lossy().to_string();
            let lower = name.to_lowercase();
            (lower.starts_with(prefix) && (lower.ends_with(".onnx") || lower.ends_with(".ort"))).then_some(name)
        })
        .collect();
    candidates.sort_by_key(|n| (!n.to_lowercase().contains("int8"), n.len(), n.clone()));
    candidates
        .into_iter()
        .next()
        .map(|n| dir.join(n).to_string_lossy().to_string())
        .ok_or_else(|| format!("Al modelo le falta el archivo '{prefix}…'. Vuelve a descargarlo."))
}

fn tokens(dir: &Path) -> Result<String, String> {
    let path = dir.join("tokens.txt");
    path.is_file()
        .then(|| path.to_string_lossy().to_string())
        .ok_or_else(|| "Al modelo le falta 'tokens.txt'. Vuelve a descargarlo.".to_string())
}

pub fn load(dir: &Path, entry: &Entry, settings: &VoiceSettings) -> Result<OnnxModel, String> {
    let threads = if settings.threads > 0 {
        settings.threads as i32
    } else {
        thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8) as i32
    };

    let mut model = OfflineModelConfig {
        tokens: Some(tokens(dir)?),
        num_threads: threads,
        provider: Some("cpu".to_string()),
        ..Default::default()
    };

    match entry.kind {
        Kind::Transducer => {
            model.transducer = OfflineTransducerModelConfig {
                encoder: Some(find_model(dir, "encoder")?),
                decoder: Some(find_model(dir, "decoder")?),
                joiner: Some(find_model(dir, "joiner")?),
            };
            model.model_type = Some("nemo_transducer".to_string());
        }
        Kind::Moonshine => {
            model.moonshine = OfflineMoonshineModelConfig {
                encoder: Some(find_model(dir, "encoder")?),
                merged_decoder: Some(find_model(dir, "decoder")?),
                ..Default::default()
            };
        }
        Kind::SenseVoice => {
            model.sense_voice = OfflineSenseVoiceModelConfig {
                model: Some(find_model(dir, "model")?),
                language: Some(language_key(entry, settings)),
                use_itn: true,
            };
        }
        Kind::Canary => {
            let lang = effective_language(entry, settings);
            model.canary = OfflineCanaryModelConfig {
                encoder: Some(find_model(dir, "encoder")?),
                decoder: Some(find_model(dir, "decoder")?),
                src_lang: Some(lang.clone()),
                tgt_lang: Some(lang),
                use_pnc: true,
            };
        }
        Kind::Ctc => {
            model.nemo_ctc = OfflineNemoEncDecCtcModelConfig {
                model: Some(find_model(dir, "model")?),
            };
        }
        Kind::Omnilingual => {
            model.omnilingual = OfflineOmnilingualAsrCtcModelConfig {
                model: Some(find_model(dir, "model")?),
            };
        }
        Kind::Whisper => return Err("Este modelo se carga con el motor Whisper".to_string()),
    }

    let config = OfflineRecognizerConfig {
        model_config: model,
        decoding_method: Some("greedy_search".to_string()),
        ..Default::default()
    };
    let recognizer = OfflineRecognizer::create(&config)
        .ok_or_else(|| format!("No se pudo cargar el modelo '{}'. Prueba a descargarlo de nuevo.", entry.name))?;
    Ok(OnnxModel { recognizer })
}

impl OnnxModel {
    /// 16 kHz mono samples in, raw text out (callers clean it up).
    pub fn decode(&self, audio: &[f32]) -> Result<String, String> {
        let stream = self.recognizer.create_stream();
        stream.accept_waveform(16_000, audio);
        self.recognizer.decode(&stream);
        let result = stream
            .get_result()
            .ok_or_else(|| "El modelo no devolvió ningún resultado".to_string())?;
        Ok(result.text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::catalog;

    fn settings(language: &str) -> VoiceSettings {
        VoiceSettings {
            language: language.into(),
            ..Default::default()
        }
    }

    #[test]
    fn canary_never_gets_auto() {
        let canary = catalog::find("canary-flash").unwrap();
        assert_eq!(effective_language(canary, &settings("auto")), "en");
        assert_eq!(effective_language(canary, &settings("es")), "es");
        // a language the model lacks falls back instead of failing
        assert_eq!(effective_language(canary, &settings("ja")), "en");
    }

    #[test]
    fn single_language_models_report_their_language() {
        let es = catalog::find("moonshine-base-es").unwrap();
        assert_eq!(effective_language(es, &settings("auto")), "es");
        let multi = catalog::find("parakeet-v3").unwrap();
        assert_eq!(effective_language(multi, &settings("auto")), "auto");
    }

    #[test]
    fn language_only_reloads_models_that_bake_it_in() {
        let sense = catalog::find("sensevoice").unwrap();
        assert_ne!(language_key(sense, &settings("en")), language_key(sense, &settings("ja")));
        let parakeet = catalog::find("parakeet-v3").unwrap();
        assert_eq!(language_key(parakeet, &settings("en")), language_key(parakeet, &settings("es")));
    }

    /// Real end-to-end check over an unpacked package; only runs on request:
    /// `MAQUINA_TEST_ONNX_ID=parakeet-v3 MAQUINA_TEST_ONNX_DIR=... MAQUINA_TEST_WAV=... MAQUINA_TEST_LANG=es cargo test --lib onnx_transcribes -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn onnx_transcribes_real_speech() {
        let id = std::env::var("MAQUINA_TEST_ONNX_ID").expect("MAQUINA_TEST_ONNX_ID");
        let dir = std::env::var("MAQUINA_TEST_ONNX_DIR").expect("MAQUINA_TEST_ONNX_DIR");
        let wav = std::env::var("MAQUINA_TEST_WAV").expect("MAQUINA_TEST_WAV");
        let lang = std::env::var("MAQUINA_TEST_LANG").unwrap_or_else(|_| "auto".into());
        let expected = std::env::var("MAQUINA_TEST_EXPECT").unwrap_or_default().to_lowercase();

        let entry = catalog::find(&id).expect("catalogue entry");
        let started = std::time::Instant::now();
        let model = load(Path::new(&dir), entry, &settings(&lang)).expect("load");
        let loaded = started.elapsed().as_secs_f32();

        let (samples, rate) = crate::voice::engine::tests_support::read_wav(&wav);
        let audio = crate::voice::dsp::resample(&samples, rate, crate::voice::dsp::WHISPER_RATE);
        let started = std::time::Instant::now();
        let text = model.decode(&audio).expect("decode");
        println!(
            "[{id}] \"{}\"  (load {loaded:.1}s, decode {:.2}s for {:.1}s of audio)",
            text.trim(),
            started.elapsed().as_secs_f32(),
            audio.len() as f32 / 16000.0
        );
        // packages for other languages only have to load and run: the sample clip is not in their language
        if std::env::var("MAQUINA_TEST_LOAD_ONLY").is_ok() {
            return;
        }
        assert!(!text.trim().is_empty());
        for word in expected.split_whitespace() {
            assert!(text.to_lowercase().contains(word), "missing '{word}' in '{text}'");
        }
    }
}
