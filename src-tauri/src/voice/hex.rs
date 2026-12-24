//! Hex's documented API 2, hosted as an owned native child. Credentials never cross IPC.
//! Contract: https://github.com/anomalyco/hex/blob/dev/docs/specs/local-transcription-service.md

use super::recommendation::{self, Hardware, Recommendation};
use parking_lot::Mutex;
use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const API_ERROR: &str =
    "Esta versión de Hex no es compatible. Actualiza Hex y vuelve a comprobar la conexión.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handshake {
    r#type: String,
    url: String,
    token: String,
    api_version: String,
    pid: u32,
}

impl Handshake {
    fn validate(&self, pid: u32) -> Result<(), String> {
        let url = reqwest::Url::parse(&self.url).map_err(|_| API_ERROR)?;
        if self.r#type != "ready"
            || self.api_version != "2"
            || self.pid != pid
            || self.token.len() < 16
            || self.token.contains(['\r', '\n'])
            || url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || url.port().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(API_ERROR.into());
        }
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HexModel {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub verified: bool,
    pub download_bytes: Option<u64>,
    pub languages: Vec<String>,
    pub supports_language_detection: bool,
}

impl HexModel {
    pub fn language(&self, language: &str) -> Result<String, String> {
        if language == "auto" && self.supports_language_detection {
            return Ok("auto".into());
        }
        if language == "auto" {
            return self
                .languages
                .first()
                .cloned()
                .ok_or_else(|| "Elige un idioma para este modelo de Hex.".into());
        }
        if self.languages.iter().any(|l| l == language || l == "*") {
            return Ok(language.into());
        }
        Err("Este modelo de Hex no reconoce el idioma elegido. Cambia el idioma o el modelo en Ajustes → Voz.".into())
    }
}

#[derive(Serialize)]
pub struct HexStatus {
    pub installed: bool,
    pub connected: bool,
    pub version: Option<String>,
    pub models: Vec<HexModel>,
    pub error: Option<String>,
    pub hardware: Hardware,
    pub recommendation: Recommendation,
}

#[derive(Clone)]
struct Endpoint {
    url: String,
    token: String,
    client: Client,
}

impl Endpoint {
    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::blocking::RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.url.trim_end_matches('/')))
            .bearer_auth(&self.token)
    }

    fn json<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T, String> {
        decode(
            self.request(reqwest::Method::GET, path)
                .timeout(Duration::from_secs(10))
                .send()
                .map_err(transport)?,
        )
    }

    fn models(&self) -> Result<Vec<HexModel>, String> {
        self.json("/models")
    }
}

struct Service {
    child: Child,
    lease: Option<ChildStdin>,
    endpoint: Endpoint,
}

impl Drop for Service {
    fn drop(&mut self) {
        self.lease.take();
        let until = Instant::now() + Duration::from_secs(3);
        while Instant::now() < until {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
pub struct HexEngine {
    service: Mutex<Option<Service>>,
    preparation: Mutex<()>,
}

pub fn executable() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("MAQUINA_HEX_BINARY")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
    {
        return Some(path);
    }
    let mut candidates = Vec::new();
    #[cfg(windows)]
    {
        if let Some(root) = std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("hex")) {
            if let Ok(version) = std::fs::read_to_string(root.join("current-version")) {
                let version = version.trim();
                if version.len() <= 128
                    && version.starts_with(|c: char| c.is_ascii_alphanumeric())
                    && version
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || ".+_-".contains(c))
                {
                    candidates.push(root.join("versions").join(version).join("hex.exe"));
                }
            }
        }
        for root in [
            std::env::var_os("LOCALAPPDATA"),
            std::env::var_os("ProgramFiles"),
        ]
        .into_iter()
        .flatten()
        {
            let root = PathBuf::from(root);
            candidates.extend([root.join("Programs/Hex/hex.exe"), root.join("Hex/hex.exe")]);
        }
    }
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from("/Applications/Hex.app/Contents/MacOS/hex"));
        if let Some(root) = std::env::var_os("HOME") {
            candidates.push(PathBuf::from(root).join("Applications/Hex.app/Contents/MacOS/hex"));
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            candidates.push(dir.join(if cfg!(windows) { "hex.exe" } else { "hex" }));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

impl HexEngine {
    fn endpoint(&self) -> Result<Endpoint, String> {
        let mut service = self.service.lock();
        if let Some(current) = service.as_mut() {
            if matches!(current.child.try_wait(), Ok(None)) {
                return Ok(current.endpoint.clone());
            }
        }
        *service = None;
        let path = executable().ok_or("Instala Hex y pulsa Comprobar conexión en Ajustes → Voz. Maquina lo ejecutará en segundo plano.")?;
        let mut command = Command::new(path);
        command
            .args(["service", "--embedded"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .spawn()
            .map_err(|_| "No se pudo iniciar Hex. Comprueba su instalación.".to_string())?;
        let stdout = child.stdout.take().ok_or("No se pudo conectar con Hex.")?;
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            let result = (&mut reader)
                .take(65_537)
                .read_until(b'\n', &mut line)
                .map_err(|_| API_ERROR.to_string())
                .and_then(|_| {
                    if line.len() > 65_536 {
                        Err(API_ERROR.into())
                    } else {
                        serde_json::from_slice::<Handshake>(&line)
                            .map_err(|_| API_ERROR.to_string())
                    }
                });
            let _ = tx.send(result);
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
        });
        let startup = rx
            .recv_timeout(Duration::from_secs(20))
            .map_err(|_| {
                "Hex tardó demasiado en iniciar. Actualízalo y vuelve a intentarlo.".to_string()
            })
            .and_then(|r| r)
            .and_then(|h| {
                h.validate(child.id())?;
                Ok(h)
            });
        let handshake = match startup {
            Ok(h) => h,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|_| "No se pudo preparar la conexión local de Hex.".to_string());
        let client = match client {
            Ok(c) => c,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        let endpoint = Endpoint {
            url: handshake.url,
            token: handshake.token,
            client,
        };
        *service = Some(Service {
            lease: child.stdin.take(),
            child,
            endpoint: endpoint.clone(),
        });
        Ok(endpoint)
    }

    pub fn status(&self, language: &str) -> HexStatus {
        let hardware = Hardware::detect();
        let result = (|| {
            let endpoint = self.endpoint()?;
            let health: serde_json::Value = endpoint.json("/health")?;
            if health["apiVersion"] != "2" {
                return Err(API_ERROR.to_string());
            }
            Ok((
                health["version"].as_str().map(str::to_owned),
                endpoint.models()?,
            ))
        })();
        match result {
            Ok((version, models)) => HexStatus {
                installed: true,
                connected: true,
                version,
                recommendation: recommendation::recommend(&models, &hardware, language),
                hardware,
                models,
                error: None,
            },
            Err(error) => HexStatus {
                installed: executable().is_some(),
                connected: false,
                version: None,
                models: vec![],
                error: Some(error),
                recommendation: recommendation::recommend(&[], &hardware, language),
                hardware,
            },
        }
    }

    pub fn check_model(&self, id: &str, language: &str) -> Result<(), String> {
        self.ready_model(id, language).map(|_| ())
    }

    fn selection(&self, id: &str, language: &str) -> Result<HexModel, String> {
        let models = self.endpoint()?.models()?;
        let selected = if id == "auto" {
            recommendation::recommend(&models, &Hardware::detect(), language).model_id
                .ok_or("No hay un modelo de Hex compatible con el idioma elegido. Cambia el idioma en Ajustes → Voz.")?
        } else {
            id.to_string()
        };
        select_model(models, &selected)
    }

    pub fn ready_model(&self, id: &str, language: &str) -> Result<String, String> {
        let model = self.selection(id, language)?;
        model.language(language)?;
        if !model.installed || !model.verified {
            return Err("Prepara el modelo de Hex en Ajustes → Voz antes de dictar.".into());
        }
        Ok(model.id)
    }

    pub fn prepare(
        &self,
        id: &str,
        language: &str,
        mut progress: impl FnMut(serde_json::Value),
    ) -> Result<(), String> {
        let _preparation = self
            .preparation
            .try_lock()
            .ok_or("Ya se está preparando un modelo de Hex.")?;
        let endpoint = self.endpoint()?;
        let model = self.selection(id, language)?;
        let id = model.id.as_str();
        let language = model.language(language)?;
        let response = endpoint
            .request(reqwest::Method::POST, &format!("/models/{id}/prepare"))
            .query(&[("language", language)])
            .timeout(Duration::from_secs(1800))
            .send()
            .map_err(transport)?;
        if !response.status().is_success() {
            return Err(remote_error(response));
        }
        for line in BufReader::new(response).lines() {
            let line =
                line.map_err(|_| "Se perdió la conexión mientras se preparaba Hex.".to_string())?;
            if let Some(data) = line.strip_prefix("data:") {
                let event: serde_json::Value =
                    serde_json::from_str(data.trim()).map_err(|_| API_ERROR)?;
                match event["type"].as_str() {
                    Some("ok") => return Ok(()),
                    Some("error") => {
                        return Err(error_message(
                            event["error"]["code"]
                                .as_str()
                                .unwrap_or("model-prepare-failed"),
                        ))
                    }
                    Some("downloading" | "verifying" | "loading") => progress(event),
                    _ => return Err(API_ERROR.into()),
                }
            }
        }
        Err("Hex terminó la preparación sin confirmar el modelo. Vuelve a intentarlo.".into())
    }

    pub fn transcribe(
        &self,
        id: &str,
        language: &str,
        audio: &[f32],
        cancelled: &std::sync::atomic::AtomicBool,
    ) -> Result<(String, String), String> {
        if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok((String::new(), language.into()));
        }
        let endpoint = self.endpoint()?;
        let model = self.selection(id, language)?;
        let id = model.id.as_str();
        let language = model.language(language)?;
        let mut texts = Vec::new();
        // Hex reuses its warm engine for clips up to 30 seconds; bound each request's memory too.
        for samples in audio.chunks(16_000 * 30) {
            if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
                return Ok((String::new(), language));
            }
            let response = endpoint
                .request(reqwest::Method::POST, "/transcriptions")
                .query(&[("model", id), ("language", language.as_str())])
                .header(reqwest::header::CONTENT_TYPE, "audio/wav")
                .body(wav(samples))
                .send()
                .map_err(transport)?;
            #[derive(Deserialize)]
            struct Transcript {
                transcript: String,
            }
            let result: Transcript = decode(response)?;
            if !result.transcript.trim().is_empty() {
                texts.push(result.transcript.trim().to_string());
            }
        }
        Ok((texts.join(" "), language))
    }

    pub fn shutdown(&self) {
        let service = self.service.lock().take();
        drop(service);
    }

    /// Detach the exact current helper before returning, so cleanup cannot kill a subsequent session.
    pub fn cancel(&self) {
        if let Some(service) = self.service.lock().take() {
            std::thread::spawn(move || drop(service));
        }
    }

    pub fn delete_model(&self, id: &str) -> Result<(), String> {
        let _operation = self
            .preparation
            .try_lock()
            .ok_or("Termina la instalación antes de borrar un modelo.")?;
        let model = select_model(self.endpoint()?.models()?, id)?;
        if !model.installed {
            return Err("El modelo ya no está instalado.".into());
        }
        if id.starts_with("custom-") {
            self.shutdown();
            run_cli(&["model", "remove", id])?;
            return Ok(());
        }
        // Ask the installed provider for its path; do not maintain a copied filename catalog.
        let language = model.language("auto")?;
        let status = run_cli(&["model", "status", id, "--language", &language])?;
        let path = status
            .trim()
            .splitn(4, '\t')
            .nth(3)
            .map(PathBuf::from)
            .ok_or(
            "Esta versión de Hex no ofrece la ubicación del modelo para borrarlo desde Maquina.",
        )?;
        let roots = model_roots();
        let path = validate_managed_file(&path, &roots)?;
        self.shutdown(); // release only Maquina's helper and its file handles
        delete_managed_file(&path, &roots)
    }
}

/// Native CLI operations have a deadline, bounded output and no shell. Never returns credentials.
fn run_cli(args: &[&str]) -> Result<String, String> {
    let executable = executable().ok_or("No se encontró la instalación de Hex.")?;
    let mut command = Command::new(executable);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|_| "No se pudo ejecutar Hex.".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or("No se pudo leer la respuesta de Hex.")?;
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut bytes = Vec::new();
        let result = (&mut reader)
            .take(65_537)
            .read_to_end(&mut bytes)
            .map(|_| bytes);
        let _ = tx.send(result);
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
    });
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err("Hex no pudo completar la operación. Si usa ese modelo, elige otro en Hex e inténtalo de nuevo.".into());
                }
                break;
            }
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Hex no respondió a tiempo.".into());
            }
        }
    }
    let bytes = rx
        .recv_timeout(Duration::from_secs(2))
        .map_err(|_| "No se pudo leer la respuesta de Hex.")?
        .map_err(|_| "No se pudo leer la respuesta de Hex.")?;
    if bytes.len() > 65_536 {
        return Err("La respuesta de Hex supera el límite esperado.".into());
    }
    String::from_utf8(bytes).map_err(|_| "Hex devolvió una respuesta no válida.".into())
}

pub fn compute_devices() -> Vec<super::recommendation::Gpu> {
    run_cli(&["model", "devices"])
        .ok()
        .into_iter()
        .flat_map(|text| {
            text.lines()
                .filter_map(|line| {
                    let fields: Vec<_> = line.splitn(4, '\t').collect();
                    if fields.len() != 4
                        || !matches!(fields[1], "vulkan" | "cuda" | "rocm" | "metal")
                    {
                        return None;
                    }
                    let mib = fields[2].split_whitespace().next()?.parse::<u64>().ok()?;
                    Some(super::recommendation::Gpu {
                        name: fields[3].trim().into(),
                        memory_bytes: mib.saturating_mul(1024 * 1024),
                        backend: Some(fields[1].into()),
                    })
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

fn model_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(windows)]
    for env in ["LOCALAPPDATA", "APPDATA"] {
        if let Some(path) = std::env::var_os(env) {
            roots.push(PathBuf::from(path).join("hex/models"));
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(path) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(path).join("Library/Application Support/hex/models"));
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(path) = std::env::var_os("XDG_DATA_HOME") {
            roots.push(PathBuf::from(path).join("hex/models"));
        }
        if let Some(path) = std::env::var_os("HOME") {
            roots.push(PathBuf::from(path).join(".local/share/hex/models"));
        }
    }
    roots
}

fn validate_managed_file(path: &std::path::Path, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let error = "Solo se pueden borrar archivos de modelo de la carpeta de Hex. Los archivos externos se gestionan desde Hex.";
    let metadata =
        std::fs::symlink_metadata(path).map_err(|_| "No se encontró el archivo del modelo.")?;
    if !metadata.file_type().is_file() || path.extension().and_then(|s| s.to_str()) != Some("gguf")
    {
        return Err(error.into());
    }
    let canonical = path.canonicalize().map_err(|_| error)?;
    if !roots
        .iter()
        .filter_map(|root| root.canonicalize().ok())
        .any(|root| canonical.parent() == Some(root.as_path()))
    {
        return Err(error.into());
    }
    Ok(canonical)
}

fn delete_managed_file(path: &std::path::Path, roots: &[PathBuf]) -> Result<(), String> {
    let path = validate_managed_file(path, roots)?;
    let receipt = path.with_file_name(format!(
        "{}.verified.json",
        path.file_name()
            .ok_or("Nombre de modelo no válido.")?
            .to_string_lossy()
    ));
    std::fs::remove_file(&path).map_err(|_| {
        "No se pudo borrar el modelo. Si está abierto en Hex, cierra Hex e inténtalo de nuevo."
    })?;
    if receipt.is_file() {
        let _ = std::fs::remove_file(receipt);
    }
    Ok(())
}

fn select_model(models: Vec<HexModel>, id: &str) -> Result<HexModel, String> {
    models
        .into_iter()
        .find(|m| {
            m.id == id
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
        .ok_or_else(|| {
            "El modelo elegido no está disponible en Hex. Elige otro en Ajustes → Voz.".into()
        })
}

fn transport(_: reqwest::Error) -> String {
    "No se pudo completar la conexión local con Hex. Comprueba la conexión en Ajustes → Voz.".into()
}

fn error_message(code: &str) -> String {
    match code {
        "model-not-ready" | "model-unavailable" => {
            "Prepara el modelo de Hex en Ajustes → Voz antes de dictar."
        }
        "queue-full" | "resource-exhausted" => {
            "Hex está ocupado o no tiene memoria suficiente. Espera e inténtalo otra vez."
        }
        "unsupported-language" | "invalid-language" => {
            "El modelo de Hex no admite ese idioma. Cambia el idioma en Ajustes → Voz."
        }
        "model-load-failed" => "Hex no pudo cargar el modelo. Prueba con otro en Ajustes → Voz.",
        _ => "Hex no pudo completar la operación. Comprueba el modelo y vuelve a intentarlo.",
    }
    .into()
}

fn remote_error(response: Response) -> String {
    let body: serde_json::Value =
        serde_json::from_reader(response.take(1_048_576)).unwrap_or_default();
    error_message(body["code"].as_str().unwrap_or("unknown"))
}

fn decode<T: serde::de::DeserializeOwned>(response: Response) -> Result<T, String> {
    if !response.status().is_success() {
        return Err(remote_error(response));
    }
    serde_json::from_reader(response.take(1_048_576)).map_err(|_| API_ERROR.into())
}

fn wav(samples: &[f32]) -> Vec<u8> {
    let length = samples.len() as u32 * 2;
    let mut bytes = Vec::with_capacity(44 + length as usize);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + length).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16_u32.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&16_000_u32.to_le_bytes());
    bytes.extend_from_slice(&32_000_u32.to_le_bytes());
    bytes.extend_from_slice(&2_u16.to_le_bytes());
    bytes.extend_from_slice(&16_u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&length.to_le_bytes());
    for sample in samples {
        bytes
            .extend_from_slice(&((sample.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_deletion_removes_only_the_chosen_managed_model_and_its_receipt() {
        let root =
            std::env::temp_dir().join(format!("maquina-hex-delete-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let model = root.join("chosen.gguf");
        let receipt = root.join("chosen.gguf.verified.json");
        let neighbor = root.join("keep.gguf");
        for file in [&model, &receipt, &neighbor] {
            std::fs::write(file, "fixture").unwrap();
        }
        delete_managed_file(&model, &[root.clone()]).unwrap();
        assert!(!model.exists() && !receipt.exists());
        assert_eq!(std::fs::read_to_string(&neighbor).unwrap(), "fixture");
        std::fs::remove_file(neighbor).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn deletion_refuses_external_files_directories_and_unrelated_extensions() {
        let root = std::env::temp_dir().join(format!("maquina-hex-scope-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let outside = root.with_extension("gguf");
        let config = root.join("settings.json");
        std::fs::write(&outside, "external").unwrap();
        std::fs::write(&config, "settings").unwrap();
        for target in [&outside, &config, &root] {
            assert!(delete_managed_file(target, &[root.clone()]).is_err());
        }
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "external");
        assert_eq!(std::fs::read_to_string(&config).unwrap(), "settings");
        std::fs::remove_file(outside).unwrap();
        std::fs::remove_file(config).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn handshake_rejects_remote_hosts_redirects_credentials_and_wrong_children() {
        for url in [
            "https://127.0.0.1:1234",
            "http://evil.test:1234",
            "http://user@127.0.0.1:1234",
            "http://127.0.0.1:1234/other",
            "http://127.0.0.1:1234?token=x",
        ] {
            let h = Handshake {
                r#type: "ready".into(),
                url: url.into(),
                token: "0123456789abcdef".into(),
                api_version: "2".into(),
                pid: 42,
            };
            assert!(h.validate(42).is_err(), "{url}");
        }
        let h = Handshake {
            r#type: "ready".into(),
            url: "http://127.0.0.1:1234".into(),
            token: "0123456789abcdef".into(),
            api_version: "2".into(),
            pid: 42,
        };
        assert!(h.validate(42).is_ok());
        assert!(h.validate(43).is_err());
    }

    #[test]
    fn wav_encodes_real_mono_pcm_instead_of_mislabeled_raw_audio() {
        let data = wav(&[-1.0, 0.0, 1.0]);
        assert_eq!(&data[..4], b"RIFF");
        assert_eq!(&data[8..16], b"WAVEfmt ");
        assert_eq!(u32::from_le_bytes(data[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u32::from_le_bytes(data[40..44].try_into().unwrap()), 6);
        assert_eq!(&data[44..], &[1, 128, 0, 0, 255, 127]);
    }

    #[test]
    fn language_selection_never_silently_turns_spanish_into_english() {
        let mut model = HexModel {
            id: "test".into(),
            name: "Test".into(),
            installed: true,
            verified: true,
            download_bytes: None,
            languages: vec!["es".into(), "en".into()],
            supports_language_detection: true,
        };
        assert_eq!(model.language("auto").unwrap(), "auto");
        assert_eq!(model.language("es").unwrap(), "es");
        assert!(model.language("ja").is_err());
        model.supports_language_detection = false;
        assert_eq!(model.language("auto").unwrap(), "es");
    }

    #[test]
    fn an_already_cancelled_transcript_never_starts_a_helper() {
        let engine = HexEngine::default();
        let cancelled = std::sync::atomic::AtomicBool::new(true);
        assert_eq!(
            engine
                .transcribe("parakeet_v3", "es", &[0.1; 10], &cancelled)
                .unwrap(),
            (String::new(), "es".into())
        );
        assert!(engine.service.lock().is_none());
    }

    #[test]
    #[ignore = "requires an installed Hex API 2 executable; does not download models"]
    fn installed_hex_accepts_authenticated_wav_and_shuts_down() {
        let engine = HexEngine::default();
        let status = engine.status("auto");
        assert!(status.connected, "{:?}", status.error);
        assert!(status.hardware.memory_bytes > 0);
        assert!(status.hardware.logical_cores > 0);
        assert!(status.recommendation.model_id.is_some());
        println!(
            "Detected: {} · {} cores · {} MiB RAM · {} Hex GPU(s); Auto: {:?}",
            status.hardware.cpu,
            status.hardware.physical_cores,
            status.hardware.memory_bytes / (1024 * 1024),
            status
                .hardware
                .gpus
                .iter()
                .filter(|g| g.backend.is_some())
                .count(),
            status.recommendation.model_id
        );
        let model = status
            .models
            .iter()
            .find(|m| m.installed && m.verified && m.supports_language_detection)
            .expect("installed model");
        let (text, _) = engine
            .transcribe(
                &model.id,
                "auto",
                &vec![0.0; 16_000 * 2],
                &std::sync::atomic::AtomicBool::new(false),
            )
            .unwrap();
        assert!(text.is_empty(), "silence must not invent a transcript");
        let mut service = engine.service.lock().take().unwrap();
        service.lease.take();
        let until = Instant::now() + Duration::from_secs(8);
        loop {
            if matches!(service.child.try_wait(), Ok(Some(_))) {
                break;
            }
            assert!(
                Instant::now() < until,
                "helper must stop when its lease closes"
            );
            std::thread::sleep(Duration::from_millis(30));
        }
    }

    #[test]
    #[ignore = "requires MAQUINA_TEST_WAV, MAQUINA_TEST_EXPECT and installed Hex; does not download models"]
    fn installed_hex_transcribes_spanish_speech() {
        let path = std::env::var("MAQUINA_TEST_WAV").expect("MAQUINA_TEST_WAV");
        let expected = std::env::var("MAQUINA_TEST_EXPECT").expect("MAQUINA_TEST_EXPECT");
        let (samples, rate) = super::super::engine::tests_support::read_wav(&path);
        let audio = super::super::dsp::resample(&samples, rate, 16_000);
        let engine = HexEngine::default();
        let selected = engine.ready_model("auto", "es").unwrap();
        let mut phases = Vec::new();
        engine
            .prepare(&selected, "es", |p| {
                phases.push(p["type"].as_str().unwrap().to_string())
            })
            .unwrap();
        let began = Instant::now();
        let (text, language) = engine
            .transcribe(
                "auto",
                "es",
                &audio,
                &std::sync::atomic::AtomicBool::new(false),
            )
            .unwrap();
        println!(
            "Hex [{language}]: {text} ({:.2}s)",
            began.elapsed().as_secs_f32()
        );
        assert_eq!(language, "es");
        for word in expected.split_whitespace() {
            assert!(
                text.to_lowercase().contains(&word.to_lowercase()),
                "missing {word} in {text}"
            );
        }
        engine.shutdown();
    }
}
