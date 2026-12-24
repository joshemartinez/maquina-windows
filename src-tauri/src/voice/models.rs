//! Speech-recognition models on disk: listing, downloading (with resume), unpacking packages and deleting.

use futures_util::StreamExt;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

use super::catalog::{self, Entry, Kind, Source};

pub use super::catalog::DEFAULT_MODEL;
pub const CUSTOM_PREFIX: &str = "custom:";

/// Marker written once a package has been fully unpacked, so a half-extracted folder never counts as installed.
const COMPLETE_MARKER: &str = ".complete";
/// A package that unpacks to more than this is not a speech model.
const MAX_UNPACKED_BYTES: u64 = 6 * 1024 * 1024 * 1024;

#[derive(Serialize, Clone)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub family: String,
    /// "whisper" or "onnx"
    pub engine: String,
    pub size_mb: u32,
    pub speed: u8,
    pub accuracy: u8,
    pub recommended: bool,
    pub quant: String,
    /// ISO-639-1 codes, or "*" for every language the engine knows
    pub languages: Vec<String>,
    pub auto_detect: bool,
    pub needs_language: bool,
    pub translate: bool,
    pub custom: bool,
    pub downloaded: bool,
    pub partial_bytes: u64,
}

#[derive(Serialize, Clone)]
pub struct DownloadProgress {
    pub id: String,
    pub downloaded: u64,
    pub total: u64,
    /// "download" while bytes arrive, "extract" while a package is being unpacked
    pub phase: String,
    pub done: bool,
    pub cancelled: bool,
    pub error: Option<String>,
}

pub fn models_dir(base: &Path) -> PathBuf {
    let dir = base.join("models");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn package_dir(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("onnx-{id}"))
}

fn archive_part(dir: &Path, asset: &str) -> PathBuf {
    dir.join(format!("{asset}.tar.bz2.part"))
}

/// A custom model is any `.bin` the user dropped into the models folder.
fn custom_file_name(id: &str) -> Option<&str> {
    let name = id.strip_prefix(CUSTOM_PREFIX)?;
    // a plain file name: never a path
    (!name.is_empty() && !name.contains(['/', '\\']) && !name.contains("..")).then_some(name)
}

/// File (Whisper, custom) or folder (package) that holds the model.
pub fn model_path(dir: &Path, id: &str) -> Option<PathBuf> {
    if let Some(e) = catalog::find(id) {
        return Some(match e.source {
            Source::File { file, .. } => dir.join(file),
            Source::Package { .. } => package_dir(dir, id),
        });
    }
    custom_file_name(id).map(|n| dir.join(n))
}

pub fn is_downloaded(dir: &Path, id: &str) -> bool {
    let Some(path) = model_path(dir, id) else {
        return false;
    };
    match catalog::find(id).map(|e| e.source) {
        Some(Source::Package { .. }) => path.join(COMPLETE_MARKER).is_file(),
        _ => std::fs::metadata(path)
            .map(|m| m.is_file() && m.len() > 1_000_000)
            .unwrap_or(false),
    }
}

fn partial_bytes(dir: &Path, e: &Entry) -> u64 {
    let part = match e.source {
        Source::File { file, .. } => dir.join(format!("{file}.part")),
        Source::Package { asset } => archive_part(dir, asset),
    };
    std::fs::metadata(part).map(|m| m.len()).unwrap_or(0)
}

pub fn list(dir: &Path) -> Vec<ModelInfo> {
    let mut out: Vec<ModelInfo> = catalog::CATALOG
        .iter()
        .map(|e| ModelInfo {
            id: e.id.to_string(),
            name: e.name.to_string(),
            description: e.description.to_string(),
            family: e.family.to_string(),
            engine: e.kind.engine().to_string(),
            size_mb: e.size_mb,
            speed: e.speed,
            accuracy: e.accuracy,
            recommended: e.recommended,
            quant: e.quant.to_string(),
            languages: e.languages.iter().map(|l| l.to_string()).collect(),
            auto_detect: e.auto_detect,
            needs_language: e.needs_language,
            translate: e.translate,
            custom: false,
            downloaded: is_downloaded(dir, e.id),
            partial_bytes: partial_bytes(dir, e),
        })
        .collect();

    let known: Vec<&str> = catalog::CATALOG
        .iter()
        .filter_map(|e| match e.source {
            Source::File { file, .. } => Some(file),
            Source::Package { .. } => None,
        })
        .collect();
    if let Ok(read) = std::fs::read_dir(dir) {
        let mut extra: Vec<ModelInfo> = read
            .flatten()
            .filter_map(|f| {
                let name = f.file_name().to_string_lossy().to_string();
                let is_bin = name.to_lowercase().ends_with(".bin");
                if !is_bin || known.contains(&name.as_str()) {
                    return None;
                }
                let size = f.metadata().ok()?.len();
                Some(ModelInfo {
                    id: format!("{CUSTOM_PREFIX}{name}"),
                    name: name.trim_end_matches(".bin").to_string(),
                    description: "Modelo Whisper personalizado de la carpeta de modelos.".to_string(),
                    family: "custom".to_string(),
                    engine: "whisper".to_string(),
                    size_mb: (size / (1024 * 1024)) as u32,
                    speed: 0,
                    accuracy: 0,
                    recommended: false,
                    quant: String::new(),
                    languages: vec!["*".to_string()],
                    auto_detect: true,
                    needs_language: false,
                    translate: true,
                    custom: true,
                    downloaded: size > 1_000_000,
                    partial_bytes: 0,
                })
            })
            .collect();
        extra.sort_by(|a, b| a.name.cmp(&b.name));
        out.extend(extra);
    }
    out
}

pub fn delete(dir: &Path, id: &str) -> Result<(), String> {
    let path = model_path(dir, id).ok_or_else(|| format!("Modelo desconocido: {id}"))?;
    let fail = |e: std::io::Error| format!("No se pudo borrar el modelo: {e}");
    if path.is_dir() {
        std::fs::remove_dir_all(&path).map_err(fail)?;
    } else if path.exists() {
        std::fs::remove_file(&path).map_err(fail)?;
    }
    if let Some(e) = catalog::find(id) {
        let part = match e.source {
            Source::File { file, .. } => dir.join(format!("{file}.part")),
            Source::Package { asset } => archive_part(dir, asset),
        };
        let _ = std::fs::remove_file(part);
    }
    Ok(())
}

#[derive(Default)]
pub struct DownloadRegistry {
    active: parking_lot::Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl DownloadRegistry {
    pub fn cancel(&self, id: &str) {
        if let Some(flag) = self.active.lock().get(id) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub fn is_active(&self, id: &str) -> bool {
        self.active.lock().contains_key(id)
    }

    /// Registers a download; None when the same model is already being fetched.
    fn begin(&self, id: &str) -> Option<Arc<AtomicBool>> {
        let mut active = self.active.lock();
        if active.contains_key(id) {
            return None;
        }
        let flag = Arc::new(AtomicBool::new(false));
        active.insert(id.to_string(), flag.clone());
        Some(flag)
    }

    fn finish(&self, id: &str) {
        self.active.lock().remove(id);
    }
}

fn emit(app: &AppHandle, progress: DownloadProgress) {
    let _ = app.emit("voice-download-progress", progress);
}

fn progress(id: &str, phase: &str, downloaded: u64, total: u64, done: bool) -> DownloadProgress {
    DownloadProgress {
        id: id.to_string(),
        downloaded,
        total,
        phase: phase.to_string(),
        done,
        cancelled: false,
        error: None,
    }
}

/// Downloads a catalogue model, resuming a previous partial file when the server supports ranges.
pub async fn download(app: AppHandle, registry: &DownloadRegistry, dir: PathBuf, id: String) -> Result<(), String> {
    let entry = catalog::find(&id).ok_or_else(|| format!("Modelo desconocido: {id}"))?;
    let cancel = registry
        .begin(&id)
        .ok_or_else(|| "Ese modelo ya se está descargando".to_string())?;

    let result = run_download(&app, &cancel, &dir, &id, entry).await;
    registry.finish(&id);

    if let Err(e) = &result {
        let cancelled = cancel.load(Ordering::SeqCst);
        emit(
            &app,
            DownloadProgress {
                cancelled,
                error: if cancelled { None } else { Some(e.clone()) },
                ..progress(&id, "download", 0, 0, false)
            },
        );
    }
    result
}

async fn run_download(
    app: &AppHandle,
    cancel: &AtomicBool,
    dir: &Path,
    id: &str,
    entry: &Entry,
) -> Result<(), String> {
    let (final_path, part_path) = match entry.source {
        Source::File { file, .. } => (dir.join(file), dir.join(format!("{file}.part"))),
        Source::Package { asset } => (dir.join(format!("{asset}.tar.bz2")), archive_part(dir, asset)),
    };
    let url = catalog::download_url(entry);

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Error creando cliente HTTP: {e}"))?;

    let resume_from = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
    let mut request = client.get(&url);
    if resume_from > 0 {
        request = request.header("Range", format!("bytes={resume_from}-"));
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("No se pudo conectar para descargar el modelo: {e}"))?;

    let status = response.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && resume_from > 0 {
        // the partial file is already complete (or stale): start over cleanly next time
        let _ = std::fs::remove_file(&part_path);
        return Err("La descarga parcial no era válida. Vuelve a intentarlo.".to_string());
    }
    if !status.is_success() {
        return Err(format!("La descarga falló (HTTP {status})"));
    }
    // 206 = the server honoured the range; 200 = it restarted from byte 0
    let resumed = status == reqwest::StatusCode::PARTIAL_CONTENT;
    let offset = if resumed { resume_from } else { 0 };
    let total = response.content_length().map(|l| l + offset).unwrap_or(0);

    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(!resumed)
        .open(&part_path)
        .map_err(|e| format!("No se pudo crear el archivo del modelo: {e}"))?;
    file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;

    let mut downloaded = offset;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut stream = response.bytes_stream();

    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err("Descarga cancelada".to_string());
        }
        let chunk = chunk.map_err(|e| format!("Se interrumpió la descarga: {e}"))?;
        file.write_all(&chunk)
            .map_err(|e| format!("Error escribiendo el modelo en disco: {e}"))?;
        downloaded += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = Instant::now();
            emit(app, progress(id, "download", downloaded, total, false));
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    drop(file);

    if total > 0 && downloaded != total {
        return Err(format!(
            "Descarga incompleta ({downloaded} de {total} bytes). Vuelve a intentarlo para reanudar."
        ));
    }
    std::fs::rename(&part_path, &final_path).map_err(|e| format!("No se pudo finalizar el modelo: {e}"))?;

    if matches!(entry.source, Source::Package { .. }) {
        emit(app, progress(id, "extract", downloaded, downloaded, false));
        let archive = final_path.clone();
        let target = package_dir(dir, id);
        let unpacked = tauri::async_runtime::spawn_blocking(move || extract_package(&archive, &target))
            .await
            .map_err(|e| format!("Falló la extracción: {e}"))?;
        let _ = std::fs::remove_file(&final_path);
        unpacked?;
    }

    emit(app, progress(id, "download", downloaded, downloaded, true));
    Ok(())
}

/// Unpacks a `.tar.bz2` model package into `target`, flattening the single top-level folder it usually has.
pub(super) fn extract_package(archive: &Path, target: &Path) -> Result<(), String> {
    let staging = target.with_extension("extracting");
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(|e| format!("No se pudo preparar la extracción: {e}"))?;

    let result = (|| -> Result<(), String> {
        let file = std::fs::File::open(archive).map_err(|e| format!("No se pudo abrir el paquete: {e}"))?;
        let decoder = bzip2::read::BzDecoder::new(BufReader::new(file));
        let mut tar = tar::Archive::new(decoder);
        let mut written: u64 = 0;
        for entry in tar.entries().map_err(|e| format!("Paquete dañado: {e}"))? {
            let mut entry = entry.map_err(|e| format!("Paquete dañado: {e}"))?;
            let skip = entry
                .path()
                .map(|p| p.components().any(|c| c.as_os_str() == "test_wavs"))
                .unwrap_or(true);
            if skip {
                continue;
            }
            written += entry.header().size().unwrap_or(0);
            if written > MAX_UNPACKED_BYTES {
                return Err("El paquete es demasiado grande para ser un modelo de voz".to_string());
            }
            // unpack_in refuses paths that would escape `staging`
            entry
                .unpack_in(&staging)
                .map_err(|e| format!("No se pudo extraer el paquete: {e}"))?;
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }

    // the archive holds one folder with everything inside: promote its contents
    let mut root = staging.clone();
    let entries: Vec<_> = std::fs::read_dir(&staging)
        .map_err(|e| e.to_string())?
        .flatten()
        .collect();
    if entries.len() == 1 && entries[0].path().is_dir() {
        root = entries[0].path();
    }
    std::fs::write(root.join(COMPLETE_MARKER), b"ok").map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(target);
    std::fs::rename(&root, target).map_err(|e| format!("No se pudo instalar el modelo: {e}"))?;
    let _ = std::fs::remove_dir_all(&staging);
    Ok(())
}

/// Whether a model engine can translate (used to ignore the "translate to English" option elsewhere).
pub fn supports_translate(id: &str) -> bool {
    match catalog::find(id) {
        Some(e) => e.translate,
        None => id.starts_with(CUSTOM_PREFIX),
    }
}

pub fn kind_of(id: &str) -> Option<Kind> {
    catalog::find(id).map(|e| e.kind).or_else(|| id.starts_with(CUSTOM_PREFIX).then_some(Kind::Whisper))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_ids_are_plain_file_names() {
        assert_eq!(custom_file_name("custom:mine.bin"), Some("mine.bin"));
        assert_eq!(custom_file_name("custom:../secret.bin"), None);
        assert_eq!(custom_file_name("custom:a\\b.bin"), None);
        assert_eq!(custom_file_name("custom:"), None);
        assert_eq!(custom_file_name("small"), None);
    }

    #[test]
    fn package_is_installed_only_with_marker() {
        let dir = std::env::temp_dir().join(format!("maquina-models-{}", std::process::id()));
        let pkg = package_dir(&dir, "parakeet-v3");
        std::fs::create_dir_all(&pkg).unwrap();
        assert!(!is_downloaded(&dir, "parakeet-v3"), "half-unpacked folders do not count");
        std::fs::write(pkg.join(COMPLETE_MARKER), b"ok").unwrap();
        assert!(is_downloaded(&dir, "parakeet-v3"));
        delete(&dir, "parakeet-v3").unwrap();
        assert!(!pkg.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extraction_flattens_the_top_folder_and_skips_test_audio() {
        let base = std::env::temp_dir().join(format!("maquina-extract-{}", std::process::id()));
        let src = base.join("src");
        std::fs::create_dir_all(src.join("pack").join("test_wavs")).unwrap();
        std::fs::write(src.join("pack").join("tokens.txt"), b"a").unwrap();
        std::fs::write(src.join("pack").join("test_wavs").join("0.wav"), b"x").unwrap();
        // build pack.tar.bz2
        let archive = base.join("pack.tar.bz2");
        {
            let enc = bzip2::write::BzEncoder::new(std::fs::File::create(&archive).unwrap(), bzip2::Compression::fast());
            let mut builder = tar::Builder::new(enc);
            builder.append_dir_all("pack", src.join("pack")).unwrap();
            builder.into_inner().unwrap().finish().unwrap();
        }
        let target = base.join("out");
        extract_package(&archive, &target).unwrap();
        assert!(target.join("tokens.txt").is_file());
        assert!(target.join(COMPLETE_MARKER).is_file());
        assert!(!target.join("test_wavs").exists());
        let _ = std::fs::remove_dir_all(&base);
    }
}
