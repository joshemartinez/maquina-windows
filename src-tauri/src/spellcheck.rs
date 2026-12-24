//! Native spell-checking commands used by the app's custom context menu so editable notes and
//! text inputs get Word-style spelling corrections and "Add to dictionary" without falling back
//! to the browser's raw context menu.

use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::Manager;

const MAX_WORD_CHARS: usize = 128;
const MAX_SUGGESTIONS: usize = 6;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpellcheckResult {
    pub word: String,
    pub misspelled: bool,
    pub suggestions: Vec<String>,
    pub language: Option<String>,
}

impl SpellcheckResult {
    fn clean(word: String) -> Self {
        Self {
            word,
            misspelled: false,
            suggestions: Vec::new(),
            language: None,
        }
    }
}

/// Primary language subtag of a BCP-47 tag (`"es-MX"` -> `"es"`, `"en_US"` -> `"en"`).
fn base_lang(tag: &str) -> String {
    tag.trim()
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Normalizes a BCP-47 tag for case-insensitive comparison (`"es_mx"` -> `"es-mx"`).
fn norm_tag(tag: &str) -> String {
    tag.trim().replace('_', "-").to_ascii_lowercase()
}

/// Reads WebView2's active `spellcheck.dictionaries` from its `Preferences` file so our
/// spell-checker checks the exact same language set that drew the red underlines.
pub(crate) fn parse_webview_dictionaries(prefs_json: &str) -> Vec<String> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(prefs_json) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if let Some(arr) = val
        .get("spellcheck")
        .and_then(|s| s.get("dictionaries"))
        .and_then(|d| d.as_array())
    {
        for item in arr {
            if let Some(tag) = item.as_str() {
                let t = tag.trim();
                if !t.is_empty() && !out.iter().any(|x: &String| norm_tag(x) == norm_tag(t)) {
                    out.push(t.to_string());
                }
            }
        }
    }
    if out.is_empty() {
        if let Some(single) = val
            .get("spellcheck")
            .and_then(|s| s.get("dictionary"))
            .and_then(|d| d.as_str())
        {
            let t = single.trim();
            if !t.is_empty() {
                out.push(t.to_string());
            }
        }
    }
    out
}

/// Resolves the ordered list of Windows/OS spellchecker language tags to query.
///
/// When WebView2 reports active `spellcheck.dictionaries`, we resolve those exact languages so we
/// match the underlines on screen. Otherwise we resolve the primary document/UI language first.
pub(crate) fn resolve_language_tags(
    webview_dicts: &[String],
    preferred: &[String],
    supported: &[String],
) -> Vec<String> {
    if supported.is_empty() {
        return Vec::new();
    }

    let find_supported = |tag: &str| -> Option<String> {
        let wanted = norm_tag(tag);
        if wanted.is_empty() {
            return None;
        }
        // 1. Exact tag match (e.g. "es-MX" -> "es-MX")
        if let Some(found) = supported.iter().find(|s| norm_tag(s) == wanted) {
            return Some(found.clone());
        }
        // 2. Same base language, preferring a regional variant the user/browser prefers
        let base = base_lang(tag);
        if base.is_empty() {
            return None;
        }
        for pref in preferred {
            if base_lang(pref) == base {
                let pref_norm = norm_tag(pref);
                if let Some(found) = supported.iter().find(|s| norm_tag(s) == pref_norm) {
                    return Some(found.clone());
                }
            }
        }
        // 3. Any installed language sharing the base language (e.g. "es" -> "es-ES" / "es-US")
        supported
            .iter()
            .find(|s| base_lang(s) == base)
            .cloned()
    };

    let mut resolved = Vec::new();
    let push_unique = |list: &mut Vec<String>, tag: String| {
        if !list.iter().any(|x| norm_tag(x) == norm_tag(&tag)) {
            list.push(tag);
        }
    };

    if !webview_dicts.is_empty() {
        for tag in webview_dicts {
            if let Some(found) = find_supported(tag) {
                push_unique(&mut resolved, found);
            }
        }
    }

    if resolved.is_empty() {
        for tag in preferred {
            if let Some(found) = find_supported(tag) {
                push_unique(&mut resolved, found);
                // Without explicit multilingual dictionaries, stick to the primary language
                break;
            }
        }
    }

    if resolved.is_empty() {
        if let Some(first) = supported.first() {
            resolved.push(first.clone());
        }
    }

    resolved
}

fn webview_preferences_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?;
    Some(dir.join("EBWebView").join("Default").join("Preferences"))
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::sync::{mpsc, OnceLock};
    use std::time::SystemTime;
    use windows::core::{HSTRING, PWSTR};
    use windows::Win32::Foundation::S_OK;
    use windows::Win32::Globalization::{
        ISpellChecker, ISpellCheckerFactory, ISpellingError, SpellCheckerFactory,
        CORRECTIVE_ACTION_NONE, CORRECTIVE_ACTION_REPLACE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IEnumString,
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };

    enum WorkerRequest {
        Check {
            word: String,
            preferred: Vec<String>,
            prefs_path: Option<PathBuf>,
            reply: mpsc::Sender<SpellcheckResult>,
        },
        Add {
            word: String,
            language: Option<String>,
            preferred: Vec<String>,
            prefs_path: Option<PathBuf>,
            reply: mpsc::Sender<Result<(), String>>,
        },
    }

    static WORKER: OnceLock<mpsc::Sender<WorkerRequest>> = OnceLock::new();

    fn worker() -> &'static mpsc::Sender<WorkerRequest> {
        WORKER.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<WorkerRequest>();
            std::thread::Builder::new()
                .name("maquina-spellcheck".into())
                .spawn(move || run_sta_worker(rx))
                .expect("failed to spawn spellcheck STA thread");
            tx
        })
    }

    unsafe fn take_com_pwstr(ptr: PWSTR) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let s = ptr.to_string().ok();
        CoTaskMemFree(Some(ptr.0 as *const c_void));
        s
    }

    unsafe fn collect_enum_strings(enum_str: &IEnumString, limit: usize) -> Vec<String> {
        let mut out = Vec::new();
        loop {
            let mut buf = [PWSTR::null(); 16];
            let mut fetched: u32 = 0;
            let hr = enum_str.Next(&mut buf, Some(&mut fetched));
            if hr.is_err() || fetched == 0 {
                break;
            }
            for raw in buf.iter().take(fetched as usize) {
                if let Some(s) = take_com_pwstr(*raw) {
                    if out.len() < limit && !s.is_empty() && !out.contains(&s) {
                        out.push(s);
                    }
                }
            }
            if out.len() >= limit || hr != S_OK {
                break;
            }
        }
        out
    }

    struct StaEngine {
        factory: ISpellCheckerFactory,
        supported: Vec<String>,
        checkers: HashMap<String, ISpellChecker>,
        prefs_cache: Option<(PathBuf, Option<SystemTime>, Vec<String>)>,
    }

    impl StaEngine {
        unsafe fn new() -> Option<Self> {
            let factory: ISpellCheckerFactory =
                CoCreateInstance(&SpellCheckerFactory, None, CLSCTX_INPROC_SERVER).ok()?;
            let supported = factory
                .SupportedLanguages()
                .ok()
                .map(|langs| collect_enum_strings(&langs, 256))
                .unwrap_or_default();
            Some(Self {
                factory,
                supported,
                checkers: HashMap::new(),
                prefs_cache: None,
            })
        }

        fn webview_dicts(&mut self, prefs_path: Option<&Path>) -> Vec<String> {
            let Some(path) = prefs_path else {
                return Vec::new();
            };
            let mtime = std::fs::metadata(path).ok().and_then(|m| m.modified().ok());
            if let Some((cached_path, cached_mtime, cached_dicts)) = &self.prefs_cache {
                if cached_path == path && *cached_mtime == mtime {
                    return cached_dicts.clone();
                }
            }
            let dicts = std::fs::read_to_string(path)
                .map(|raw| parse_webview_dictionaries(&raw))
                .unwrap_or_default();
            self.prefs_cache = Some((path.to_path_buf(), mtime, dicts.clone()));
            dicts
        }

        unsafe fn checker_for(&mut self, tag: &str) -> Option<ISpellChecker> {
            let key = norm_tag(tag);
            if let Some(existing) = self.checkers.get(&key) {
                return Some(existing.clone());
            }
            let wide = HSTRING::from(tag);
            let checker = self.factory.CreateSpellChecker(&wide).ok()?;
            self.checkers.insert(key, checker.clone());
            Some(checker)
        }

        unsafe fn resolve_active_tags(
            &mut self,
            preferred: &[String],
            prefs_path: Option<&Path>,
        ) -> Vec<String> {
            let wv_dicts = self.webview_dicts(prefs_path);
            let resolved = resolve_language_tags(&wv_dicts, preferred, &self.supported);
            if !resolved.is_empty() {
                return resolved;
            }
            // Fallback: ask Windows directly if a preferred tag is supported even if omitted
            for tag in preferred {
                let wide = HSTRING::from(tag.as_str());
                if self.factory.IsSupported(&wide).map(|b| b.as_bool()).unwrap_or(false) {
                    return vec![tag.clone()];
                }
            }
            Vec::new()
        }

        unsafe fn check_word(
            &mut self,
            word: &str,
            preferred: &[String],
            prefs_path: Option<&Path>,
        ) -> SpellcheckResult {
            let trimmed = word.trim();
            if trimmed.is_empty() || trimmed.chars().count() > MAX_WORD_CHARS {
                return SpellcheckResult::clean(trimmed.to_string());
            }

            let tags = self.resolve_active_tags(preferred, prefs_path);
            if tags.is_empty() {
                return SpellcheckResult::clean(trimmed.to_string());
            }

            let wide = HSTRING::from(trimmed);
            let mut suggestions: Vec<String> = Vec::new();
            let mut primary_misspelled_lang: Option<String> = None;
            let mut checked_any = false;

            for tag in &tags {
                let Some(checker) = self.checker_for(tag) else {
                    continue;
                };
                checked_any = true;
                let Ok(errors) = checker.Check(&wide) else {
                    continue;
                };

                let mut misspelled_here = false;
                let mut direct_replacement: Option<String> = None;

                loop {
                    let mut err: Option<ISpellingError> = None;
                    let hr = errors.Next(&mut err);
                    if hr != S_OK {
                        break;
                    }
                    let Some(err) = err else {
                        break;
                    };
                    let Ok(action) = err.CorrectiveAction() else {
                        continue;
                    };
                    if action == CORRECTIVE_ACTION_NONE {
                        continue;
                    }
                    misspelled_here = true;
                    if action == CORRECTIVE_ACTION_REPLACE {
                        if let Ok(raw) = err.Replacement() {
                            if let Some(rep) = take_com_pwstr(raw) {
                                if !rep.is_empty() && rep != trimmed {
                                    direct_replacement = Some(rep);
                                }
                            }
                        }
                    }
                    break;
                }

                // If valid in ANY active dictionary, WebView2 won't treat it as misspelled.
                if !misspelled_here {
                    return SpellcheckResult::clean(trimmed.to_string());
                }

                if primary_misspelled_lang.is_none() {
                    primary_misspelled_lang = Some(tag.clone());
                }

                if let Some(rep) = direct_replacement {
                    if suggestions.len() < MAX_SUGGESTIONS && !suggestions.contains(&rep) {
                        suggestions.push(rep);
                    }
                }

                if suggestions.len() < MAX_SUGGESTIONS {
                    if let Ok(list) = checker.Suggest(&wide) {
                        for cand in collect_enum_strings(&list, MAX_SUGGESTIONS * 2) {
                            if suggestions.len() >= MAX_SUGGESTIONS {
                                break;
                            }
                            if cand != trimmed && !suggestions.contains(&cand) {
                                suggestions.push(cand);
                            }
                        }
                    }
                }
            }

            if !checked_any {
                return SpellcheckResult::clean(trimmed.to_string());
            }

            SpellcheckResult {
                word: trimmed.to_string(),
                misspelled: true,
                suggestions,
                language: primary_misspelled_lang,
            }
        }

        unsafe fn add_word(
            &mut self,
            word: &str,
            language: Option<&str>,
            preferred: &[String],
            prefs_path: Option<&Path>,
        ) -> Result<(), String> {
            let trimmed = word.trim();
            if trimmed.is_empty() || trimmed.chars().count() > MAX_WORD_CHARS {
                return Err("Palabra inválida".into());
            }

            let mut tags = self.resolve_active_tags(preferred, prefs_path);
            if let Some(lang) = language.filter(|l| !l.trim().is_empty()) {
                if !tags.iter().any(|t| norm_tag(t) == norm_tag(lang)) {
                    tags.insert(0, lang.to_string());
                }
            }
            if tags.is_empty() {
                return Err("No hay un diccionario ortográfico disponible".into());
            }

            let wide = HSTRING::from(trimmed);
            let mut added = false;
            let mut last_err = None;
            for tag in &tags {
                if let Some(checker) = self.checker_for(tag) {
                    match checker.Add(&wide) {
                        Ok(()) => added = true,
                        Err(e) => last_err = Some(e.to_string()),
                    }
                }
            }

            if added {
                Ok(())
            } else {
                Err(last_err.unwrap_or_else(|| "No se pudo agregar al diccionario".into()))
            }
        }
    }

    fn run_sta_worker(rx: mpsc::Receiver<WorkerRequest>) {
        unsafe {
            let com_ok = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
            let mut engine = StaEngine::new();

            while let Ok(req) = rx.recv() {
                match req {
                    WorkerRequest::Check {
                        word,
                        preferred,
                        prefs_path,
                        reply,
                    } => {
                        let res = match engine.as_mut() {
                            Some(eng) => eng.check_word(&word, &preferred, prefs_path.as_deref()),
                            None => SpellcheckResult::clean(word.trim().to_string()),
                        };
                        let _ = reply.send(res);
                    }
                    WorkerRequest::Add {
                        word,
                        language,
                        preferred,
                        prefs_path,
                        reply,
                    } => {
                        let res = match engine.as_mut() {
                            Some(eng) => eng.add_word(
                                &word,
                                language.as_deref(),
                                &preferred,
                                prefs_path.as_deref(),
                            ),
                            None => Err("El corrector ortográfico del sistema no está disponible".into()),
                        };
                        let _ = reply.send(res);
                    }
                }
            }

            drop(engine);
            if com_ok {
                CoUninitialize();
            }
        }
    }

    pub fn check(
        word: String,
        preferred: Vec<String>,
        prefs_path: Option<PathBuf>,
    ) -> SpellcheckResult {
        let fallback = SpellcheckResult::clean(word.trim().to_string());
        let (reply_tx, reply_rx) = mpsc::channel();
        if worker()
            .send(WorkerRequest::Check {
                word,
                preferred,
                prefs_path,
                reply: reply_tx,
            })
            .is_err()
        {
            return fallback;
        }
        reply_rx.recv().unwrap_or(fallback)
    }

    pub fn add_word(
        word: String,
        language: Option<String>,
        preferred: Vec<String>,
        prefs_path: Option<PathBuf>,
    ) -> Result<(), String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        worker()
            .send(WorkerRequest::Add {
                word,
                language,
                preferred,
                prefs_path,
                reply: reply_tx,
            })
            .map_err(|_| "El corrector ortográfico no respondió".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "El corrector ortográfico no respondió".to_string())?
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub fn check(
        word: String,
        _preferred: Vec<String>,
        _prefs_path: Option<PathBuf>,
    ) -> SpellcheckResult {
        SpellcheckResult::clean(word.trim().to_string())
    }

    pub fn add_word(
        _word: String,
        _language: Option<String>,
        _preferred: Vec<String>,
        _prefs_path: Option<PathBuf>,
    ) -> Result<(), String> {
        Err("El diccionario del sistema no está disponible en esta plataforma".into())
    }
}

#[tauri::command]
pub async fn spellcheck_word(
    app: tauri::AppHandle,
    word: String,
    languages: Option<Vec<String>>,
) -> SpellcheckResult {
    let preferred = languages.unwrap_or_default();
    let prefs_path = webview_preferences_path(&app);
    tauri::async_runtime::spawn_blocking(move || platform::check(word, preferred, prefs_path))
        .await
        .unwrap_or_else(|_| SpellcheckResult::clean(String::new()))
}

#[tauri::command]
pub async fn spellcheck_add_word(
    app: tauri::AppHandle,
    word: String,
    language: Option<String>,
    languages: Option<Vec<String>>,
) -> Result<(), String> {
    let preferred = languages.unwrap_or_default();
    let prefs_path = webview_preferences_path(&app);
    tauri::async_runtime::spawn_blocking(move || {
        platform::add_word(word, language, preferred, prefs_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_webview_preferences_dictionaries() {
        let json = r#"{
            "spellcheck": {
                "dictionaries": ["es", "en-US", "ES"],
                "dictionary": ""
            }
        }"#;
        assert_eq!(parse_webview_dictionaries(json), vec!["es", "en-US"]);

        let legacy = r#"{"spellcheck": {"dictionary": "es-MX"}}"#;
        assert_eq!(parse_webview_dictionaries(legacy), vec!["es-MX"]);

        assert!(parse_webview_dictionaries("not json").is_empty());
    }

    #[test]
    fn resolves_language_tags_preferring_webview_dictionaries() {
        let supported = vec![
            "en-US".to_string(),
            "es-ES".to_string(),
            "es-MX".to_string(),
        ];
        let preferred = vec!["es".to_string(), "es-MX".to_string(), "en-US".to_string()];

        // WebView2 checks Spanish only: resolve "es" to preferred regional variant "es-MX"
        assert_eq!(
            resolve_language_tags(&["es".into()], &preferred, &supported),
            vec!["es-MX".to_string()]
        );

        // WebView2 checks Spanish + English: resolve both in order
        assert_eq!(
            resolve_language_tags(&["es".into(), "en-US".into()], &preferred, &supported),
            vec!["es-MX".to_string(), "en-US".to_string()]
        );

        // No WebView2 prefs yet: fall back to primary preferred language
        assert_eq!(
            resolve_language_tags(&[], &["en".into(), "es".into()], &supported),
            vec!["en-US".to_string()]
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_spellchecker_suggests_spanish_corrections() {
        let bad = platform::check(
            "conputadora".into(),
            vec!["es".into(), "es-MX".into(), "es-ES".into()],
            None,
        );
        // Only assert suggestions if a Spanish dictionary is installed on this Windows machine
        if bad.language.as_deref().map(base_lang).as_deref() == Some("es") {
            assert!(bad.misspelled, "expected 'conputadora' to be flagged: {bad:?}");
            assert!(
                bad.suggestions.iter().any(|s| s.eq_ignore_ascii_case("computadora")),
                "expected 'computadora' in suggestions, got: {:?}",
                bad.suggestions
            );

            let good = platform::check(
                "computadora".into(),
                vec!["es".into(), "es-MX".into(), "es-ES".into()],
                None,
            );
            assert!(!good.misspelled, "expected 'computadora' to be valid: {good:?}");
        }
    }
}
