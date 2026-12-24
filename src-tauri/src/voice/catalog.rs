//! The model catalogue: every recognizer the app can download, with the facts the UI filters and sorts by.
//!
//! Two engines share it:
//! * `whisper`: a single ggml file loaded with whisper.cpp.
//! * `onnx`: a model package (a `.tar.bz2` of ONNX/ORT files) loaded with sherpa-onnx.

// the constructors below are flat tables of facts, one argument per column
#![allow(clippy::too_many_arguments)]

const WHISPER_BASE: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/";
const SHERPA_ASSETS: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/";

/// How a model is run once downloaded.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Whisper,
    /// NeMo transducer (Parakeet, FastConformer)
    Transducer,
    Moonshine,
    SenseVoice,
    Canary,
    /// CTC models that only need `model*.onnx` + `tokens.txt` (GigaAM, Omnilingual)
    Ctc,
    Omnilingual,
}

impl Kind {
    pub fn engine(self) -> &'static str {
        if self == Kind::Whisper {
            "whisper"
        } else {
            "onnx"
        }
    }
}

/// Where the bytes come from.
#[derive(Clone, Copy, Debug)]
pub enum Source {
    /// One file, downloaded as-is (`file` is the local name, `url` the full address).
    File { file: &'static str, url: &'static str },
    /// A sherpa-onnx package: `asset` is the release file name without `.tar.bz2`.
    Package { asset: &'static str },
}

pub struct Entry {
    pub id: &'static str,
    pub name: &'static str,
    pub family: &'static str,
    pub description: &'static str,
    pub kind: Kind,
    pub source: Source,
    pub size_mb: u32,
    /// 1..=5 relative scores
    pub speed: u8,
    pub accuracy: u8,
    pub recommended: bool,
    /// "fp16", "q8", "q5", "int8"
    pub quant: &'static str,
    /// ISO-639-1 codes; "*" = every language the engine knows
    pub languages: &'static [&'static str],
    /// the model works out the language by itself
    pub auto_detect: bool,
    /// the model needs an explicit language (never "auto")
    pub needs_language: bool,
    /// can translate speech to English
    pub translate: bool,
}

const ALL: &[&str] = &["*"];
const EN: &[&str] = &["en"];
const ES: &[&str] = &["es"];
const EUROPEAN_25: &[&str] = &[
    "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt", "ro",
    "sk", "sl", "es", "sv", "ru", "uk",
];

const fn is_all(languages: &[&str]) -> bool {
    languages.len() == 1 && languages[0].len() == 1 && languages[0].as_bytes()[0] == b'*'
}

const fn whisper(
    id: &'static str,
    name: &'static str,
    description: &'static str,
    file: &'static str,
    size_mb: u32,
    speed: u8,
    accuracy: u8,
    quant: &'static str,
    languages: &'static [&'static str],
) -> Entry {
    Entry {
        id,
        name,
        family: "whisper",
        description,
        kind: Kind::Whisper,
        source: Source::File { file, url: "" },
        size_mb,
        speed,
        accuracy,
        recommended: false,
        quant,
        languages,
        auto_detect: is_all(languages),
        needs_language: false,
        translate: is_all(languages),
    }
}

const fn package(
    id: &'static str,
    name: &'static str,
    family: &'static str,
    description: &'static str,
    kind: Kind,
    asset: &'static str,
    size_mb: u32,
    speed: u8,
    accuracy: u8,
    languages: &'static [&'static str],
) -> Entry {
    Entry {
        id,
        name,
        family,
        description,
        kind,
        source: Source::Package { asset },
        size_mb,
        speed,
        accuracy,
        recommended: false,
        quant: "int8",
        languages,
        auto_detect: false,
        needs_language: false,
        translate: false,
    }
}

const fn distil(
    id: &'static str,
    name: &'static str,
    description: &'static str,
    file: &'static str,
    url: &'static str,
    size_mb: u32,
    speed: u8,
    accuracy: u8,
) -> Entry {
    Entry {
        id,
        name,
        family: "distil",
        description,
        kind: Kind::Whisper,
        source: Source::File { file, url },
        size_mb,
        speed,
        accuracy,
        recommended: false,
        quant: "fp16",
        languages: EN,
        auto_detect: false,
        needs_language: false,
        translate: false,
    }
}

const fn rec(mut e: Entry) -> Entry {
    e.recommended = true;
    e
}

const fn auto(mut e: Entry) -> Entry {
    e.auto_detect = true;
    e
}

const fn needs_language(mut e: Entry) -> Entry {
    e.needs_language = true;
    e
}

pub const DEFAULT_MODEL: &str = "small-q5";

pub const CATALOG: &[Entry] = &[
    // ------------------------------------------------------------ Whisper (multilingual)
    whisper("tiny", "Tiny", "Instantáneo, ideal para probar. Se equivoca con frecuencia.", "ggml-tiny.bin", 74, 5, 1, "fp16", ALL),
    whisper("tiny-q5", "Tiny comprimido", "El más pequeño de todos. Solo para comandos muy simples.", "ggml-tiny-q5_1.bin", 31, 5, 1, "q5", ALL),
    whisper("base", "Base", "Muy rápido y ligero. Bueno para frases cortas y comandos.", "ggml-base.bin", 141, 5, 2, "fp16", ALL),
    whisper("base-q5", "Base comprimido", "Base con menos de la mitad de tamaño.", "ggml-base-q5_1.bin", 57, 5, 2, "q5", ALL),
    whisper("base-q8", "Base (q8)", "Base casi sin pérdida de calidad.", "ggml-base-q8_0.bin", 78, 5, 2, "q8", ALL),
    whisper("small", "Small", "Buena precisión general en español e inglés.", "ggml-small.bin", 465, 4, 3, "fp16", ALL),
    rec(whisper("small-q5", "Small comprimido", "Equilibrio entre velocidad y precisión con poco espacio.", "ggml-small-q5_1.bin", 181, 4, 3, "q5", ALL)),
    whisper("small-q8", "Small (q8)", "Small con casi toda su calidad en la mitad de espacio.", "ggml-small-q8_0.bin", 252, 4, 3, "q8", ALL),
    whisper("medium", "Medium", "Alta precisión. Más lento en CPU.", "ggml-medium.bin", 1463, 2, 4, "fp16", ALL),
    whisper("medium-q5", "Medium comprimido", "Alta precisión con un tercio del tamaño.", "ggml-medium-q5_0.bin", 514, 2, 4, "q5", ALL),
    whisper("medium-q8", "Medium (q8)", "Medium casi sin pérdida de calidad.", "ggml-medium-q8_0.bin", 785, 2, 4, "q8", ALL),
    whisper("large-v3", "Large v3", "La máxima precisión de Whisper. Pide un equipo potente.", "ggml-large-v3.bin", 2952, 1, 5, "fp16", ALL),
    whisper("large-q5", "Large v3 comprimido", "Máxima precisión en un tercio del espacio.", "ggml-large-v3-q5_0.bin", 1031, 1, 5, "q5", ALL),
    whisper("large-v2-q5", "Large v2 comprimido", "Versión anterior de Large, a veces más estable con ruido.", "ggml-large-v2-q5_0.bin", 1031, 1, 5, "q5", ALL),
    whisper("turbo", "Turbo", "La mejor relación calidad/velocidad sin comprimir.", "ggml-large-v3-turbo.bin", 1549, 3, 5, "fp16", ALL),
    whisper("turbo-q8", "Turbo (q8)", "Turbo casi sin pérdida de calidad.", "ggml-large-v3-turbo-q8_0.bin", 834, 3, 5, "q8", ALL),
    whisper("turbo-q5", "Turbo comprimido", "Precisión cercana a Large con mucha menos carga.", "ggml-large-v3-turbo-q5_0.bin", 547, 3, 5, "q5", ALL),
    // ------------------------------------------------------------ Whisper (English only, faster and sharper in English)
    whisper("tiny-en", "Tiny · inglés", "Versión solo inglés de Tiny.", "ggml-tiny.en.bin", 74, 5, 1, "fp16", EN),
    whisper("base-en", "Base · inglés", "Más preciso que Base multilingüe en inglés.", "ggml-base.en.bin", 141, 5, 2, "fp16", EN),
    whisper("base-en-q5", "Base · inglés comprimido", "Base solo inglés en 57 MB.", "ggml-base.en-q5_1.bin", 57, 5, 2, "q5", EN),
    whisper("small-en", "Small · inglés", "Muy buena precisión en inglés.", "ggml-small.en.bin", 465, 4, 4, "fp16", EN),
    whisper("small-en-q5", "Small · inglés comprimido", "Small solo inglés con poco espacio.", "ggml-small.en-q5_1.bin", 181, 4, 4, "q5", EN),
    whisper("medium-en", "Medium · inglés", "Alta precisión en inglés.", "ggml-medium.en.bin", 1463, 2, 5, "fp16", EN),
    whisper("medium-en-q5", "Medium · inglés comprimido", "Medium solo inglés en un tercio del tamaño.", "ggml-medium.en-q5_0.bin", 514, 2, 5, "q5", EN),
    // ------------------------------------------------------------ Distil-Whisper (English, much faster than Large)
    distil(
        "distil-small-en",
        "Distil Small · inglés",
        "Whisper destilado: la velocidad de Base con la precisión de Small.",
        "ggml-distil-small.en.bin",
        "https://huggingface.co/distil-whisper/distil-small.en/resolve/main/ggml-distil-small.en.bin",
        321,
        5,
        4,
    ),
    distil(
        "distil-medium-en",
        "Distil Medium · inglés",
        "Casi la precisión de Large en inglés, mucho más rápido.",
        "ggml-distil-medium.en.bin",
        "https://huggingface.co/distil-whisper/distil-medium.en/resolve/main/ggml-medium-32-2.en.bin",
        757,
        4,
        5,
    ),
    distil(
        "distil-large-v3",
        "Distil Large v3 · inglés",
        "6 veces más rápido que Large v3 con precisión similar, solo inglés.",
        "ggml-distil-large-v3.bin",
        "https://huggingface.co/distil-whisper/distil-large-v3-ggml/resolve/main/ggml-distil-large-v3.bin",
        1449,
        4,
        5,
    ),
    // ------------------------------------------------------------ NVIDIA Parakeet / FastConformer (ONNX, CPU)
    rec(auto(package(
        "parakeet-v3",
        "Parakeet v3",
        "parakeet",
        "Rápido en CPU y muy preciso. 25 idiomas europeos con detección automática.",
        Kind::Transducer,
        "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
        464,
        4,
        5,
        EUROPEAN_25,
    ))),
    package(
        "parakeet-v2",
        "Parakeet v2",
        "parakeet",
        "Precisión de primer nivel en inglés, muy rápido en CPU.",
        Kind::Transducer,
        "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8",
        460,
        4,
        5,
        EN,
    ),
    package(
        "parakeet-110m",
        "Parakeet 110M",
        "parakeet",
        "Parakeet en miniatura: sorprendente en inglés para ocupar 103 MB.",
        Kind::Transducer,
        "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8",
        103,
        5,
        4,
        EN,
    ),
    package(
        "fastconformer-es",
        "FastConformer · español",
        "parakeet",
        "Modelo de NVIDIA entrenado solo en español: ligero y muy rápido.",
        Kind::Transducer,
        "sherpa-onnx-nemo-fast-conformer-transducer-es-1424-int8",
        102,
        5,
        4,
        ES,
    ),
    package(
        "fastconformer-4",
        "FastConformer · en/es/de/fr",
        "parakeet",
        "Cuatro idiomas en un modelo de 101 MB.",
        Kind::Transducer,
        "sherpa-onnx-nemo-fast-conformer-transducer-en-de-es-fr-14288-int8",
        101,
        5,
        4,
        &["en", "es", "de", "fr"],
    ),
    package(
        "fastconformer-10",
        "FastConformer · 10 idiomas",
        "parakeet",
        "Be, de, en, es, fr, hr, it, pl, ru y uk con un solo modelo ligero.",
        Kind::Transducer,
        "sherpa-onnx-nemo-fast-conformer-transducer-be-de-en-es-fr-hr-it-pl-ru-uk-20k-int8",
        101,
        5,
        4,
        &["be", "de", "en", "es", "fr", "hr", "it", "pl", "ru", "uk"],
    ),
    needs_language(package(
        "canary-flash",
        "Canary 180M Flash",
        "canary",
        "Modelo compacto de NVIDIA para inglés, español, alemán y francés. Requiere elegir idioma.",
        Kind::Canary,
        "sherpa-onnx-nemo-canary-180m-flash-en-es-de-fr-int8",
        146,
        5,
        4,
        &["en", "es", "de", "fr"],
    )),
    // ------------------------------------------------------------ Moonshine (ONNX, tiny and very fast)
    package(
        "moonshine-tiny-en",
        "Moonshine Tiny · inglés",
        "moonshine",
        "Ultraligero (28 MB) para dictado instantáneo en inglés.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27",
        28,
        5,
        2,
        EN,
    ),
    package(
        "moonshine-base-en",
        "Moonshine Base · inglés",
        "moonshine",
        "Rápido y bastante preciso en inglés con 106 MB.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-base-en-quantized-2026-02-27",
        106,
        5,
        3,
        EN,
    ),
    package(
        "moonshine-base-es",
        "Moonshine Base · español",
        "moonshine",
        "Dictado en español con solo 48 MB y respuesta casi inmediata.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-base-es-quantized-2026-02-27",
        48,
        5,
        3,
        ES,
    ),
    package(
        "moonshine-base-ja",
        "Moonshine Base · japonés",
        "moonshine",
        "Dictado ligero en japonés.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-base-ja-quantized-2026-02-27",
        99,
        5,
        3,
        &["ja"],
    ),
    package(
        "moonshine-base-zh",
        "Moonshine Base · chino",
        "moonshine",
        "Dictado ligero en chino mandarín.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-base-zh-quantized-2026-02-27",
        95,
        5,
        3,
        &["zh"],
    ),
    package(
        "moonshine-base-ar",
        "Moonshine Base · árabe",
        "moonshine",
        "Dictado ligero en árabe.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-base-ar-quantized-2026-02-27",
        113,
        5,
        3,
        &["ar"],
    ),
    package(
        "moonshine-base-uk",
        "Moonshine Base · ucraniano",
        "moonshine",
        "Dictado ligero en ucraniano.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-base-uk-quantized-2026-02-27",
        105,
        5,
        3,
        &["uk"],
    ),
    package(
        "moonshine-base-vi",
        "Moonshine Base · vietnamita",
        "moonshine",
        "Dictado ligero en vietnamita.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-base-vi-quantized-2026-02-27",
        101,
        5,
        3,
        &["vi"],
    ),
    package(
        "moonshine-tiny-ko",
        "Moonshine Tiny · coreano",
        "moonshine",
        "Dictado ultraligero en coreano.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-tiny-ko-quantized-2026-02-27",
        46,
        5,
        2,
        &["ko"],
    ),
    package(
        "moonshine-tiny-ja",
        "Moonshine Tiny · japonés",
        "moonshine",
        "Dictado ultraligero en japonés.",
        Kind::Moonshine,
        "sherpa-onnx-moonshine-tiny-ja-quantized-2026-02-27",
        45,
        5,
        2,
        &["ja"],
    ),
    // ------------------------------------------------------------ SenseVoice and friends (ONNX, CPU)
    package(
        "sensevoice",
        "SenseVoice",
        "sensevoice",
        "Muy rápido en chino, inglés, japonés, coreano y cantonés.",
        Kind::SenseVoice,
        "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
        158,
        5,
        3,
        &["zh", "en", "ja", "ko", "yue"],
    ),
    auto(package(
        "omnilingual-300m",
        "Omnilingual 300M",
        "omnilingual",
        "Reconoce más de 1.600 idiomas, incluidas lenguas poco comunes.",
        Kind::Omnilingual,
        "sherpa-onnx-omnilingual-asr-1600-languages-300M-ctc-v2-int8-2026-02-05",
        278,
        3,
        3,
        ALL,
    )),
    package(
        "gigaam-v3",
        "GigaAM v3 · ruso",
        "gigaam",
        "Modelo ruso de alta precisión con 155 MB.",
        Kind::Ctc,
        "sherpa-onnx-nemo-ctc-punct-giga-am-v3-russian-2025-12-16",
        155,
        5,
        4,
        &["ru"],
    ),
];

pub fn find(id: &str) -> Option<&'static Entry> {
    CATALOG.iter().find(|e| e.id == id)
}

/// Final address of a catalogue file or package.
pub fn download_url(entry: &Entry) -> String {
    match entry.source {
        Source::File { file, url } => {
            if url.is_empty() {
                format!("{WHISPER_BASE}{file}")
            } else {
                url.to_string()
            }
        }
        Source::Package { asset } => format!("{SHERPA_ASSETS}{asset}.tar.bz2"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_unique_and_default_exists() {
        let mut ids: Vec<&str> = CATALOG.iter().map(|e| e.id).collect();
        ids.sort();
        let before = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), before, "duplicate model id");
        assert!(find(DEFAULT_MODEL).is_some());
    }

    #[test]
    fn local_names_are_unique_and_safe() {
        let mut files: Vec<&str> = CATALOG
            .iter()
            .filter_map(|e| match e.source {
                Source::File { file, .. } => Some(file),
                Source::Package { .. } => None,
            })
            .collect();
        files.sort();
        let before = files.len();
        files.dedup();
        assert_eq!(files.len(), before, "two models share a file");
        assert!(files.iter().all(|f| !f.contains(['/', '\\']) && f.ends_with(".bin")));
    }

    #[test]
    fn scores_are_in_range() {
        for e in CATALOG {
            assert!((1..=5).contains(&e.speed) && (1..=5).contains(&e.accuracy), "{}", e.id);
            assert!(!e.languages.is_empty(), "{}", e.id);
        }
    }

    #[test]
    fn urls_point_at_known_hosts() {
        for e in CATALOG {
            let url = download_url(e);
            assert!(
                url.starts_with("https://huggingface.co/") || url.starts_with("https://github.com/k2-fsa/"),
                "{}: {url}",
                e.id
            );
        }
    }
}
