//! Persistent voice settings and the transcription history.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::models::DEFAULT_MODEL;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct VoiceSettings {
    /// Hex is the default; the built-in recognizers remain available for existing downloads.
    pub engine: String,
    pub hex_model: String,
    // Activation
    pub shortcut: String,
    pub shortcut_enabled: bool,
    /// "hold" (push-to-talk) or "toggle"
    pub mode: String,
    // Input
    pub microphone: String,
    pub max_recording_seconds: u32,
    // Recognition
    pub model: String,
    /// "auto" or an ISO-639-1 code
    pub language: String,
    pub translate_to_english: bool,
    pub vad_enabled: bool,
    pub vad_sensitivity: f32,
    pub threads: u32,
    pub dictionary: Vec<String>,
    /// Minutes of inactivity before the model is released from memory (0 = keep loaded)
    pub unload_after_minutes: u32,
    // Output
    /// "auto", "terminal", "ai" or "clipboard"
    pub output_target: String,
    pub append_space: bool,
    pub auto_enter: bool,
    /// Terminal-friendly text: no capital first letter / trailing full stop
    pub command_style: bool,
    // Feedback
    pub audio_feedback: bool,
    pub feedback_volume: f32,
    pub show_overlay: bool,
    // History
    pub history_enabled: bool,
    pub history_limit: u32,
    // Spoken replies (text to speech with the voices of the system)
    /// Read aloud the reply to a dictated message
    pub read_replies: bool,
    /// Name of a system voice; empty = the best voice for the language of the reply
    pub reply_voice: String,
    pub reply_model: String,
    pub reply_speaker: String,
    pub reply_bot_voices: BTreeMap<String, super::tts_local::VoiceChoice>,
    /// 0.75, 1, 1.25, 1.5 or 2
    pub reply_speed: f32,
    // Live voice (OpenAI realtime through the user's Codex sign-in)
    pub live_voice: bool,
    /// One of `LIVE_VOICES`; empty = OpenAI chooses
    pub live_voice_name: String,
}

/// Voices of the realtime v3 protocol that a ChatGPT sign-in reaches (`thread/realtime/listVoices`).
pub const LIVE_VOICES: [&str; 25] = [
    "juniper", "maple", "spruce", "ember", "vale", "breeze", "arbor", "sol", "cove", "aube", "bubbie", "haetsal", "hanul",
    "himari", "leher", "miko", "neer", "porto", "rindo", "rio", "rivage", "selva", "sonna", "tinta", "viola",
];
pub const REPLY_SPEEDS: [f32; 5] = [0.75, 1.0, 1.25, 1.5, 2.0];

impl Default for VoiceSettings {
    fn default() -> Self {
        Self {
            engine: "hex".into(),
            hex_model: "auto".into(),
            shortcut: "Ctrl+Shift+Space".to_string(),
            shortcut_enabled: true,
            mode: "hold".to_string(),
            microphone: String::new(),
            max_recording_seconds: 120,
            model: DEFAULT_MODEL.to_string(),
            language: "auto".to_string(),
            translate_to_english: false,
            vad_enabled: true,
            vad_sensitivity: 0.5,
            threads: 0,
            dictionary: Vec::new(),
            unload_after_minutes: 5,
            output_target: "auto".to_string(),
            append_space: true,
            auto_enter: false,
            command_style: true,
            audio_feedback: true,
            feedback_volume: 0.5,
            show_overlay: true,
            history_enabled: true,
            history_limit: 100,
            read_replies: false,
            reply_voice: String::new(),
            reply_model: "system".into(),
            reply_speaker: String::new(),
            reply_bot_voices: BTreeMap::new(),
            reply_speed: 1.0,
            live_voice: false,
            live_voice_name: String::new(),
        }
    }
}

impl VoiceSettings {
    /// Clamps/repairs values that came from the UI or a hand-edited file.
    pub fn sanitized(mut self) -> Self {
        if self.engine != "local" { self.engine = "hex".into(); }
        self.hex_model = self.hex_model.trim().to_string();
        if self.hex_model.is_empty() || self.hex_model.len() > 128
            || !self.hex_model.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            self.hex_model = "auto".into();
        }
        if self.mode != "toggle" {
            self.mode = "hold".to_string();
        }
        if !matches!(self.output_target.as_str(), "auto" | "terminal" | "ai" | "clipboard") {
            self.output_target = "auto".to_string();
        }
        self.language = self.language.trim().to_lowercase();
        if self.language.is_empty() || self.language.len() > 8 {
            self.language = "auto".to_string();
        }
        self.vad_sensitivity = self.vad_sensitivity.clamp(0.0, 1.0);
        self.feedback_volume = self.feedback_volume.clamp(0.0, 1.0);
        self.max_recording_seconds = self.max_recording_seconds.clamp(5, 600);
        self.history_limit = self.history_limit.clamp(1, 1000);
        self.unload_after_minutes = self.unload_after_minutes.min(24 * 60);
        self.threads = self.threads.min(64);
        self.dictionary = self
            .dictionary
            .into_iter()
            .map(|w| w.trim().to_string())
            .filter(|w| !w.is_empty() && w.len() <= 64)
            .take(500)
            .collect();
        if self.model.trim().is_empty() {
            self.model = DEFAULT_MODEL.to_string();
        }
        if !REPLY_SPEEDS.contains(&self.reply_speed) {
            self.reply_speed = 1.0;
        }
        self.reply_voice = self.reply_voice.trim().chars().take(200).collect();
        let choice = super::tts_local::VoiceChoice { model: self.reply_model, speaker: self.reply_speaker }.sanitized();
        self.reply_model = choice.model;
        self.reply_speaker = choice.speaker;
        self.reply_bot_voices.retain(|id, voice| {
            if id.is_empty() || id.len() > 200 { return false; }
            *voice = std::mem::take(voice).sanitized();
            true
        });
        self.live_voice_name = self.live_voice_name.trim().to_lowercase();
        if !LIVE_VOICES.contains(&self.live_voice_name.as_str()) {
            self.live_voice_name = String::new();
        }
        self
    }

    pub fn active_model(&self) -> String {
        if self.engine == "hex" { format!("hex:{}", self.hex_model) } else { self.model.clone() }
    }
}

pub fn settings_path(dir: &Path) -> PathBuf {
    dir.join("settings.json")
}

pub fn load_settings(dir: &Path) -> VoiceSettings {
    std::fs::read_to_string(settings_path(dir))
        .ok()
        // editors and PowerShell like to prepend a UTF-8 BOM, which serde_json rejects
        .and_then(|raw| serde_json::from_str::<VoiceSettings>(raw.trim_start_matches('\u{feff}')).ok())
        .unwrap_or_default()
        .sanitized()
}

pub fn save_settings(dir: &Path, settings: &VoiceSettings) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(settings_path(dir), raw).map_err(|e| format!("No se pudieron guardar los ajustes de voz: {e}"))
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct HistoryEntry {
    pub id: String,
    pub text: String,
    /// Unix epoch, milliseconds
    pub at: i64,
    pub audio_seconds: f32,
    pub elapsed_ms: u64,
    pub model: String,
    pub language: String,
}

fn history_path(dir: &Path) -> PathBuf {
    dir.join("history.json")
}

pub fn load_history(dir: &Path) -> Vec<HistoryEntry> {
    std::fs::read_to_string(history_path(dir))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save_history(dir: &Path, entries: &[HistoryEntry]) {
    if let Ok(raw) = serde_json::to_string(entries) {
        let _ = std::fs::write(history_path(dir), raw);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_json_falls_back_to_defaults() {
        let parsed: VoiceSettings = serde_json::from_str(r#"{"mode":"toggle","language":"es"}"#).unwrap();
        assert_eq!(parsed.mode, "toggle");
        assert_eq!(parsed.model, DEFAULT_MODEL);
        assert!(parsed.vad_enabled);
    }

    #[test]
    fn hex_is_the_default_without_losing_existing_voice_preferences() {
        let parsed: VoiceSettings = serde_json::from_str(r#"{"model":"small-q5","shortcut":"Alt+Space","language":"es"}"#).unwrap();
        let value = serde_json::to_value(parsed.sanitized()).unwrap();
        assert_eq!(value["engine"], "hex");
        assert_eq!(value["hex_model"], "auto");
        assert_eq!(value["model"], "small-q5");
        assert_eq!(value["shortcut"], "Alt+Space");
        assert_eq!(value["language"], "es");
    }

    #[test]
    fn sanitizing_repairs_bad_values() {
        let bad = VoiceSettings {
            mode: "weird".into(),
            output_target: "x".into(),
            language: "  ".into(),
            vad_sensitivity: 9.0,
            max_recording_seconds: 0,
            dictionary: vec!["  ".into(), " ok ".into()],
            ..Default::default()
        }
        .sanitized();
        assert_eq!(bad.mode, "hold");
        assert_eq!(bad.output_target, "auto");
        assert_eq!(bad.language, "auto");
        assert_eq!(bad.vad_sensitivity, 1.0);
        assert_eq!(bad.max_recording_seconds, 5);
        assert_eq!(bad.dictionary, vec!["ok".to_string()]);
    }

    #[test]
    fn conversation_settings_default_off_and_are_repaired() {
        let parsed: VoiceSettings = serde_json::from_str(r#"{"mode":"toggle"}"#).unwrap();
        assert!(!parsed.read_replies && !parsed.live_voice);
        assert_eq!((parsed.reply_speed, parsed.live_voice_name.as_str()), (1.0, ""));
        let fixed = VoiceSettings { reply_speed: 3.0, live_voice_name: " Cove ".into(), ..Default::default() }.sanitized();
        assert_eq!((fixed.reply_speed, fixed.live_voice_name.as_str()), (1.0, "cove"));
        let unknown = VoiceSettings { live_voice_name: "marin".into(), reply_speed: 1.25, ..Default::default() }.sanitized();
        assert_eq!((unknown.reply_speed, unknown.live_voice_name.as_str()), (1.25, ""));
    }
}
