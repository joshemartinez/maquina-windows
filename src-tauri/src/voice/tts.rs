//! Spoken replies: the voices of Windows (the same ones Narrator uses) turn a bot's text into a WAV that the window
//! plays itself. Playing it in the window, instead of letting the system speak, lets the echo canceller of the voice
//! conversation hear the reply and remove it from the microphone, and lets the window pause it, change its speed
//! without changing its pitch and draw its waveform.

use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
pub struct TtsVoice {
    pub id: String,
    pub name: String,
    /// BCP-47, such as "es-ES"
    pub lang: String,
    pub gender: String,
}

/// The longest text one call reads (the window sends a reply in parts).
pub const MAX_TTS_CHARS: usize = 4_000;

/// The voice to use: the chosen one when it speaks the language, else the system default for the language, else the
/// first voice of the language, else the chosen one, else none (the system default).
pub fn choose_voice<'a>(voices: &'a [TtsVoice], chosen: &str, lang: &str, default_id: &str) -> Option<&'a TtsVoice> {
    let base = |l: &str| l.to_lowercase().split(['-', '_']).next().unwrap_or("").to_string();
    let want = base(lang);
    let speaks = |v: &TtsVoice| want.is_empty() || base(&v.lang) == want;
    let picked = voices.iter().find(|v| (v.id == chosen || v.name == chosen) && !chosen.is_empty());
    if let Some(v) = picked.filter(|v| speaks(v)) {
        return Some(v);
    }
    voices
        .iter()
        .find(|v| v.id == default_id && speaks(v))
        .or_else(|| voices.iter().find(|v| speaks(v)))
        .or(picked)
}

#[cfg(windows)]
mod native {
    use super::TtsVoice;
    use windows::core::HSTRING;
    use windows::Media::SpeechSynthesis::{SpeechSynthesizer, VoiceGender};
    use windows::Storage::Streams::DataReader;

    fn init_thread() {
        // a WinRT call needs the thread in the multithreaded apartment; "already initialised" is fine
        unsafe {
            let _ = windows::Win32::System::WinRT::RoInitialize(windows::Win32::System::WinRT::RO_INIT_MULTITHREADED);
        }
    }

    pub fn voices() -> Result<(Vec<TtsVoice>, String), String> {
        init_thread();
        let all = SpeechSynthesizer::AllVoices().map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for i in 0..all.Size().map_err(|e| e.to_string())? {
            let v = all.GetAt(i).map_err(|e| e.to_string())?;
            out.push(TtsVoice {
                id: v.Id().map(|s| s.to_string()).unwrap_or_default(),
                name: v.DisplayName().map(|s| s.to_string()).unwrap_or_default(),
                lang: v.Language().map(|s| s.to_string()).unwrap_or_default(),
                gender: match v.Gender() {
                    Ok(VoiceGender::Female) => "female".into(),
                    Ok(VoiceGender::Male) => "male".into(),
                    _ => String::new(),
                },
            });
        }
        let default = SpeechSynthesizer::DefaultVoice().and_then(|v| v.Id()).map(|s| s.to_string()).unwrap_or_default();
        Ok((out, default))
    }

    pub fn synthesize(text: &str, voice_id: Option<&str>) -> Result<Vec<u8>, String> {
        init_thread();
        let synth = SpeechSynthesizer::new().map_err(|e| e.to_string())?;
        if let Some(id) = voice_id {
            let all = SpeechSynthesizer::AllVoices().map_err(|e| e.to_string())?;
            for i in 0..all.Size().map_err(|e| e.to_string())? {
                let v = all.GetAt(i).map_err(|e| e.to_string())?;
                if v.Id().map(|s| s.to_string()).unwrap_or_default() == id {
                    synth.SetVoice(&v).map_err(|e| e.to_string())?;
                    break;
                }
            }
        }
        let stream = synth.SynthesizeTextToStreamAsync(&HSTRING::from(text)).map_err(|e| e.to_string())?.join().map_err(|e| e.to_string())?;
        let size = u32::try_from(stream.Size().map_err(|e| e.to_string())?).map_err(|_| "La voz es demasiado larga".to_string())?;
        let input = stream.GetInputStreamAt(0).map_err(|e| e.to_string())?;
        let reader = DataReader::CreateDataReader(&input).map_err(|e| e.to_string())?;
        reader.LoadAsync(size).map_err(|e| e.to_string())?.join().map_err(|e| e.to_string())?;
        let mut bytes = vec![0u8; size as usize];
        reader.ReadBytes(&mut bytes).map_err(|e| e.to_string())?;
        Ok(bytes)
    }
}

#[cfg(not(windows))]
mod native {
    use super::TtsVoice;
    pub fn voices() -> Result<(Vec<TtsVoice>, String), String> {
        Ok((Vec::new(), String::new()))
    }
    pub fn synthesize(_text: &str, _voice_id: Option<&str>) -> Result<Vec<u8>, String> {
        Err("Las respuestas habladas solo están disponibles en Windows".into())
    }
}

#[derive(Serialize)]
pub struct TtsVoices {
    pub voices: Vec<TtsVoice>,
    pub default: String,
}

/// The voices installed on the system.
#[tauri::command]
pub async fn tts_voices() -> Result<TtsVoices, String> {
    tauri::async_runtime::spawn_blocking(|| native::voices().map(|(voices, default)| TtsVoices { voices, default }))
        .await
        .map_err(|e| e.to_string())?
}

/// A WAV (base64) of `text` read by the chosen voice, or by the best voice for `lang`.
#[tauri::command]
pub async fn tts_synthesize(text: String, voice: Option<String>, lang: Option<String>) -> Result<String, String> {
    use base64::Engine as _;
    let text: String = text.chars().take(MAX_TTS_CHARS).collect();
    if text.trim().is_empty() {
        return Err("No hay texto que leer".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (voices, default) = native::voices().unwrap_or_default();
        let chosen = choose_voice(&voices, voice.as_deref().unwrap_or(""), lang.as_deref().unwrap_or(""), &default).map(|v| v.id.clone());
        let wav = native::synthesize(&text, chosen.as_deref())?;
        Ok(base64::engine::general_purpose::STANDARD.encode(wav))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(id: &str, lang: &str) -> TtsVoice {
        TtsVoice { id: id.into(), name: format!("Voz {id}"), lang: lang.into(), gender: String::new() }
    }

    #[test]
    fn a_chosen_voice_reads_only_its_language() {
        let voices = [v("helena", "es-ES"), v("laura", "es-ES"), v("zira", "en-US"), v("mark", "en-US")];
        assert_eq!(choose_voice(&voices, "laura", "es", "zira").unwrap().id, "laura");
        assert_eq!(choose_voice(&voices, "laura", "en", "zira").unwrap().id, "zira", "a Spanish voice never reads English");
        assert_eq!(choose_voice(&voices, "", "en-GB", "mark").unwrap().id, "mark", "the system default of the language");
        assert_eq!(choose_voice(&voices, "", "es", "zira").unwrap().id, "helena", "else the first voice of the language");
        assert_eq!(choose_voice(&voices, "Voz zira", "", "mark").unwrap().id, "zira", "by display name, any language");
        assert_eq!(choose_voice(&voices, "helena", "ja", "zira").unwrap().id, "helena", "nothing speaks Japanese: the chosen one");
        assert!(choose_voice(&[], "", "es", "").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn windows_voices_synthesize_a_wav() {
        let (voices, _) = native::voices().unwrap();
        assert!(!voices.is_empty(), "Windows has at least one voice");
        let wav = native::synthesize("Hola.", voices.first().map(|v| v.id.as_str())).unwrap();
        assert_eq!(&wav[..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert!(wav.len() > 2_000);
    }
}
