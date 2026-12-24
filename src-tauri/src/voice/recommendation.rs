//! Maquina's resource heuristic. Estimates are conservative, not benchmarks or model requirements.
//! Rank only the catalog returned by the installed Hex, never a hard-coded availability list.

use super::hex::HexModel;
use serde::Serialize;
use std::sync::OnceLock;

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    pub name: String,
    pub memory_bytes: u64,
    pub backend: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hardware {
    pub cpu: String,
    pub physical_cores: usize,
    pub logical_cores: usize,
    pub memory_bytes: u64,
    pub simd: String,
    pub gpus: Vec<Gpu>,
}

impl Hardware {
    pub fn detect() -> Self {
        static HARDWARE: OnceLock<Hardware> = OnceLock::new();
        HARDWARE
            .get_or_init(|| {
                let mut sys = sysinfo::System::new();
                sys.refresh_memory();
                sys.refresh_cpu_all();
                let logical_cores = sys.cpus().len().max(1);
                Self {
                    cpu: sys
                        .cpus()
                        .first()
                        .map(|c| c.brand().trim().to_string())
                        .unwrap_or_default(),
                    physical_cores: sys.physical_core_count().unwrap_or(logical_cores),
                    logical_cores,
                    memory_bytes: sys.total_memory(),
                    simd: simd().into(),
                    gpus: detect_gpus(),
                }
            })
            .clone()
    }
}

fn simd() -> &'static str {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    if std::arch::is_x86_feature_detected!("avx2") {
        return "AVX2";
    }
    #[cfg(target_arch = "aarch64")]
    {
        return "NEON";
    }
    #[allow(unreachable_code)]
    "Básico"
}

#[cfg(windows)]
fn detect_gpus() -> Vec<Gpu> {
    let available = super::hex::compute_devices();
    if !available.is_empty() {
        return available;
    }
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
    };
    let mut gpus = Vec::new();
    // Adapter inventory does not establish that Hex can use a GPU or how much VRAM is free.
    unsafe {
        if let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() {
            for index in 0..16 {
                let Ok(adapter) = factory.EnumAdapters1(index) else {
                    break;
                };
                if let Ok(desc) = adapter.GetDesc1() {
                    if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                        continue;
                    }
                    let end = desc
                        .Description
                        .iter()
                        .position(|c| *c == 0)
                        .unwrap_or(desc.Description.len());
                    let name = String::from_utf16_lossy(&desc.Description[..end]);
                    if !name.trim().is_empty() {
                        gpus.push(Gpu {
                            name,
                            memory_bytes: desc.DedicatedVideoMemory as u64,
                            backend: None,
                        });
                    }
                }
            }
        }
    }
    gpus.sort_by_key(|gpu| std::cmp::Reverse(gpu.memory_bytes));
    gpus
}

#[cfg(not(windows))]
fn detect_gpus() -> Vec<Gpu> {
    super::hex::compute_devices()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Assessment {
    pub id: String,
    /// suitable, demanding, other_language. Unknown footprints are kept visible, without claiming a fit.
    pub group: &'static str,
    pub profile: &'static str,
    pub description: &'static str,
    pub estimated_ram_bytes: Option<u64>,
    pub fits: Option<bool>,
    pub language_supported: bool,
    #[serde(skip)]
    score: i32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recommendation {
    pub model_id: Option<String>,
    pub reason: &'static str,
    pub assessments: Vec<Assessment>,
}

pub fn recommend(models: &[HexModel], hardware: &Hardware, language: &str) -> Recommendation {
    // Use capacity rather than momentary free RAM: loading the chosen model must not change the next choice.
    let budget = hardware.memory_bytes / 2;
    let mut assessments: Vec<_> = models
        .iter()
        .map(|model| {
            let language_supported = if language == "auto" {
                model.supports_language_detection
                    && (model.languages.len() > 1 || model.languages.iter().any(|l| l == "*"))
            } else {
                model.language(language).is_ok()
            };
            let estimated_ram_bytes = model
                .download_bytes
                .filter(|size| *size > 0)
                .map(|size| size.saturating_mul(2).saturating_add(384 * MIB));
            let fits = estimated_ram_bytes
                .filter(|_| budget > 0)
                .map(|size| size <= budget);
            let size = model.download_bytes.unwrap_or(0);
            let profile = if size == 0 {
                "Sin estimación"
            } else if size < 400 * MIB {
                "Ligero"
            } else if size <= GIB {
                "Equilibrado"
            } else {
                "Mayor consumo"
            };
            let (mut score, description) = match model.id.as_str() {
                "parakeet_v3" => (300, "Para dictado cotidiano en español y varios idiomas."),
                "parakeet_unified_en" => (315, "Especializado en dictado en inglés."),
                "parakeet_v2" => (275, "Especializado en dictado en inglés."),
                "whisper_large_v3_turbo" => (260, "Para una variedad amplia de idiomas y acentos."),
                "qwen3_asr06_b" => (
                    if matches!(language, "zh" | "yue") {
                        320
                    } else {
                        225
                    },
                    "Una alternativa para chino y otros idiomas.",
                ),
                "sense_voice_small" => (
                    if matches!(language, "zh" | "ja" | "ko" | "yue") {
                        285
                    } else {
                        220
                    },
                    "Una opción compacta para sus idiomas compatibles.",
                ),
                "cohere_transcribe" => (
                    if hardware.memory_bytes >= 32 * GIB && hardware.physical_cores >= 8 {
                        325
                    } else {
                        190
                    },
                    "Una alternativa de mayor tamaño para equipos con recursos de sobra.",
                ),
                _ => (
                    170,
                    "Comprueba sus idiomas y el consumo estimado antes de elegirlo.",
                ),
            };
            if (hardware.logical_cores <= 4 || hardware.simd == "Básico")
                && !hardware.gpus.iter().any(|g| g.backend.is_some())
            {
                if size > 700 * MIB {
                    score -= 80;
                }
                if size > 0 && size < 400 * MIB {
                    score += 75;
                }
            }
            if fits == Some(false) {
                score -= 1000;
            }
            if estimated_ram_bytes.is_none() {
                score -= 100;
            }
            if model.installed && model.verified {
                score += 45;
            }
            Assessment {
                id: model.id.clone(),
                group: if !language_supported {
                    "other_language"
                } else if fits == Some(false) {
                    "demanding"
                } else if fits.is_none() {
                    "unknown"
                } else {
                    "suitable"
                },
                profile,
                description,
                estimated_ram_bytes,
                fits,
                language_supported,
                score,
            }
        })
        .collect();
    assessments.sort_by(|a, b| {
        b.language_supported
            .cmp(&a.language_supported)
            .then_with(|| b.score.cmp(&a.score))
            .then_with(|| a.id.cmp(&b.id))
    });
    let chosen = assessments.iter().find(|a| a.language_supported);
    let reason = match chosen {
        None => "No hay un modelo compatible con el idioma elegido. Prueba con otro idioma.",
        Some(a) if a.fits == Some(false) => "Es la opción compatible menos exigente, pero tu equipo puede ir justo de memoria.",
        Some(a) if a.fits.is_none() => "Es compatible con tu idioma, pero Hex no ofrece datos suficientes para estimar su consumo.",
        Some(a) if a.profile == "Ligero" => "Prioriza un consumo bajo para dejar recursos libres a tus otras aplicaciones.",
        Some(a) if a.profile == "Mayor consumo" => "Tu memoria y procesador permiten considerar un modelo de mayor tamaño.",
        Some(_) => "Equilibra el consumo de memoria, tu procesador y el idioma del dictado.",
    };
    Recommendation {
        model_id: chosen.map(|a| a.id.clone()),
        reason,
        assessments,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hardware(ram: u64, cores: usize) -> Hardware {
        Hardware {
            cpu: "Test".into(),
            physical_cores: cores,
            logical_cores: cores * 2,
            memory_bytes: ram * GIB,
            simd: "AVX2".into(),
            gpus: vec![],
        }
    }
    fn model(id: &str, mb: u64, languages: &[&str]) -> HexModel {
        HexModel {
            id: id.into(),
            name: id.into(),
            installed: false,
            verified: false,
            download_bytes: Some(mb * MIB),
            languages: languages.iter().map(|l| l.to_string()).collect(),
            supports_language_detection: languages.len() > 1,
        }
    }
    fn catalog() -> Vec<HexModel> {
        vec![
            model("parakeet_v3", 705, &["es", "en"]),
            model("whisper_large_v3_turbo", 845, &["es", "en", "ja"]),
            model("cohere_transcribe", 2300, &["es", "en"]),
            model("sense_voice_small", 220, &["en", "zh", "ja"]),
        ]
    }

    #[test]
    fn spanish_laptop_gets_a_balanced_model_and_heavy_models_are_identified() {
        let result = recommend(&catalog(), &hardware(8, 4), "es");
        assert_eq!(result.model_id.as_deref(), Some("parakeet_v3"));
        assert_eq!(
            result
                .assessments
                .iter()
                .find(|a| a.id == "cohere_transcribe")
                .unwrap()
                .group,
            "demanding"
        );
        assert_eq!(
            result
                .assessments
                .iter()
                .find(|a| a.id == "sense_voice_small")
                .unwrap()
                .group,
            "other_language"
        );
    }
    #[test]
    fn a_large_workstation_can_choose_a_larger_model() {
        assert_eq!(
            recommend(&catalog(), &hardware(64, 12), "es")
                .model_id
                .as_deref(),
            Some("cohere_transcribe")
        );
    }
    #[test]
    fn a_small_cpu_gets_a_light_model_when_the_language_allows_it() {
        assert_eq!(
            recommend(&catalog(), &hardware(4, 2), "zh")
                .model_id
                .as_deref(),
            Some("sense_voice_small")
        );
    }
    #[test]
    fn automatic_language_never_selects_an_english_only_model() {
        let mut models = catalog();
        models.push(model("parakeet_unified_en", 300, &["en"]));
        assert_ne!(
            recommend(&models, &hardware(16, 6), "auto")
                .model_id
                .as_deref(),
            Some("parakeet_unified_en")
        );
        assert_eq!(
            recommend(&models, &hardware(16, 6), "en")
                .model_id
                .as_deref(),
            Some("parakeet_unified_en")
        );
    }
    #[test]
    fn unavailable_models_are_never_invented_and_unknown_footprints_stay_unknown() {
        let mut model = model("custom-1234567812345678", 0, &["es", "en"]);
        model.download_bytes = None;
        let result = recommend(&[model], &hardware(16, 6), "es");
        assert_eq!(result.model_id.as_deref(), Some("custom-1234567812345678"));
        assert_eq!(result.assessments[0].fits, None);
        assert_eq!(result.assessments[0].group, "unknown");
        assert_eq!(result.assessments[0].estimated_ram_bytes, None);
        assert!(recommend(&[], &hardware(16, 6), "es").model_id.is_none());
    }
    #[test]
    fn a_missing_language_never_falls_back_to_an_incompatible_model() {
        assert!(recommend(&catalog(), &hardware(16, 6), "ar")
            .model_id
            .is_none());
    }
    #[test]
    fn low_memory_is_reported_instead_of_claiming_the_model_fits() {
        let result = recommend(
            &[model("parakeet_v3", 705, &["es", "en"])],
            &hardware(2, 2),
            "es",
        );
        assert_eq!(result.assessments[0].fits, Some(false));
        assert!(result.reason.contains("justo de memoria"));
    }

    #[test]
    fn a_ready_compatible_alternative_is_preferred_to_an_unnecessary_download() {
        let mut models = catalog();
        models[1].installed = true;
        models[1].verified = true;
        assert_eq!(
            recommend(&models, &hardware(16, 6), "es")
                .model_id
                .as_deref(),
            Some("whisper_large_v3_turbo")
        );
    }
}
