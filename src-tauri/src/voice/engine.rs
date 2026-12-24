//! The recognition step itself: 16 kHz mono samples in, cleaned text out.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext};

use super::dsp;
use super::settings::VoiceSettings;

/// Runs Whisper over `audio` and returns `(text, detected_language)`.
pub fn decode(
    ctx: &WhisperContext,
    settings: &VoiceSettings,
    audio: &[f32],
    abort: Arc<AtomicBool>,
) -> Result<(String, String), String> {
    let mut state = ctx
        .create_state()
        .map_err(|e| format!("No se pudo preparar el motor de voz: {e}"))?;

    let threads = if settings.threads > 0 {
        settings.threads as usize
    } else {
        thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8)
    };
    let prompt = settings.dictionary.join(", ");

    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_n_threads(threads as i32);
    params.set_translate(settings.translate_to_english);
    params.set_language(Some(settings.language.as_str()));
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_no_context(true);
    params.set_suppress_blank(true);
    params.set_suppress_nst(true);
    if !prompt.is_empty() {
        params.set_initial_prompt(&prompt);
    }
    // whisper-rs' "safe" abort callback mis-casts its user data (it hands whisper.cpp a pointer to a boxed trait
    // object but reads it back as the closure), so use the raw C hook with a plain AtomicBool instead.
    unsafe extern "C" fn should_abort(user_data: *mut std::ffi::c_void) -> bool {
        (*(user_data as *const AtomicBool)).load(Ordering::SeqCst)
    }
    // SAFETY: `abort` is owned by this stack frame and outlives `state.full`, the only place the pointer is read.
    unsafe {
        params.set_abort_callback(Some(should_abort));
        params.set_abort_callback_user_data(Arc::as_ptr(&abort) as *mut std::ffi::c_void);
    }

    state
        .full(params, audio)
        .map_err(|e| format!("Falló la transcripción: {e}"))?;

    let count = state.full_n_segments();
    let mut raw = String::new();
    for i in 0..count {
        // whisper-rs 0.16 exposes each segment as an object; `to_str_lossy` replaces full_get_segment_text_lossy
        let Some(segment) = state.get_segment(i) else { continue };
        let piece = segment.to_str_lossy().map_err(|e| e.to_string())?;
        raw.push_str(&piece);
        raw.push(' ');
    }

    let language = if settings.language == "auto" {
        whisper_rs::get_lang_str(state.full_lang_id_from_state())
            .unwrap_or("auto")
            .to_string()
    } else {
        settings.language.clone()
    };

    let cleaned = dsp::clean_transcript(&raw);
    Ok((dsp::apply_dictionary(&cleaned, &settings.dictionary), language))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// End-to-end check of the audio path (resample -> speech trim -> Whisper -> clean-up) on real speech.
    /// Needs a model and a spoken WAV, so it only runs on request:
    /// `MAQUINA_TEST_MODEL=... MAQUINA_TEST_WAV=... cargo test --lib transcribes_real_speech -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn transcribes_real_speech() {
        let model = std::env::var("MAQUINA_TEST_MODEL").expect("MAQUINA_TEST_MODEL");
        let wav = std::env::var("MAQUINA_TEST_WAV").expect("MAQUINA_TEST_WAV");
        let expected = std::env::var("MAQUINA_TEST_EXPECT").unwrap_or_default().to_lowercase();

        let (samples, rate) = tests_support::read_wav(&wav);
        let mono16 = dsp::resample(&samples, rate, dsp::WHISPER_RATE);
        let mut speech = dsp::trim_to_speech(&mono16, dsp::WHISPER_RATE, 0.5).expect("speech detected");
        let min_len = dsp::WHISPER_RATE as usize + dsp::WHISPER_RATE as usize / 10;
        if speech.len() < min_len {
            speech.resize(min_len, 0.0);
        }

        let ctx = WhisperContext::new_with_params(&model, whisper_rs::WhisperContextParameters::default())
            .expect("load model");
        let settings = VoiceSettings {
            language: "es".into(),
            ..Default::default()
        };
        let started = std::time::Instant::now();
        let (text, lang) = decode(&ctx, &settings, &speech, Arc::new(AtomicBool::new(false))).expect("decode");
        println!("[{lang}] \"{text}\" ({:.1}s audio in {:.1}s)", speech.len() as f32 / 16000.0, started.elapsed().as_secs_f32());
        assert!(!text.is_empty());
        for word in expected.split_whitespace() {
            assert!(text.to_lowercase().contains(word), "missing '{word}' in '{text}'");
        }
    }
}

/// Helpers shared by the ignored end-to-end tests.
#[cfg(test)]
pub mod tests_support {
    /// Minimal PCM16 WAV reader (test helper): returns mono f32 samples and the sample rate.
    pub fn read_wav(path: &str) -> (Vec<f32>, u32) {
        let bytes = std::fs::read(path).expect("wav file");
        assert_eq!(&bytes[0..4], b"RIFF");
        let mut pos = 12;
        let (mut rate, mut channels) = (0u32, 1usize);
        while pos + 8 <= bytes.len() {
            let id = &bytes[pos..pos + 4];
            let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
            let body = &bytes[pos + 8..(pos + 8 + size).min(bytes.len())];
            if id == b"fmt " {
                channels = u16::from_le_bytes([body[2], body[3]]) as usize;
                rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
                assert_eq!(u16::from_le_bytes([body[14], body[15]]), 16, "expected 16-bit PCM");
            } else if id == b"data" {
                let samples = body
                    .chunks_exact(2 * channels)
                    .map(|f| i16::from_le_bytes([f[0], f[1]]) as f32 / 32768.0)
                    .collect();
                return (samples, rate);
            }
            pos += 8 + size + (size & 1);
        }
        panic!("no data chunk");
    }
}
