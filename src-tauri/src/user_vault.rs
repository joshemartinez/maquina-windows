//! The user's own vault in the terminal's side panel: logins (with live 2FA codes), API keys and secure notes.
//! Only the names, sites and users live in a file (`user-vault.json` in the app's data folder); passwords, keys,
//! notes and 2FA secrets live in the Windows Credential Manager. Bots never read this vault (theirs is separate).
//! Reading or changing a secret needs the vault unlocked with the user's own PIN or password (stored only as a salted
//! PBKDF2-SHA256 hash); it locks again after a few idle minutes, and wrong attempts make the next try wait longer.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

use crate::team::totp;

const SERVICE: &str = "dev.maquina.workspace.uservault";
/// Minutes the vault stays open without use, unless the user chose otherwise
const DEFAULT_MINUTES: u64 = 5;
const MINUTE_CHOICES: [u64; 5] = [1, 5, 15, 30, 60];
const PBKDF2_ROUNDS: u32 = 210_000;
/// Wrong attempts allowed before the vault makes the next try wait
const FREE_ATTEMPTS: u32 = 5;
/// The Windows Credential Manager keeps at most 2 560 bytes per secret (UTF-16, so about 1 250 characters)
const MAX_SECRET_CHARS: usize = 1200;

pub const KINDS: [&str; 3] = ["login", "apiKey", "note"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct UserVaultItem {
    pub id: String,
    /// "login", "apiKey" or "note"
    pub kind: String,
    pub name: String,
    /// The site of a login, or the service an API key is for
    #[serde(default)]
    pub url: String,
    /// The user of a login
    #[serde(default)]
    pub username: String,
    /// Suggested environment variable name for an API key (OPENAI_API_KEY…)
    #[serde(default)]
    pub env_name: String,
    #[serde(default)]
    pub has_secret: bool,
    #[serde(default)]
    pub has_totp: bool,
    /// ms since the epoch
    #[serde(default)]
    pub updated_at: i64,
}

/// What the panel sends to save an item. `secret` / `totp`: None keeps what is saved, Some("") removes it.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UserVaultInput {
    pub id: Option<String>,
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub env_name: String,
    pub secret: Option<String>,
    pub totp: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct VaultFile {
    items: Vec<UserVaultItem>,
    /// The PIN or password that opens the vault (only its salted hash); None until the user creates one
    #[serde(default)]
    lock: Option<LockConfig>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct LockConfig {
    /// "pin" (digits) or "password"
    kind: String,
    /// hex
    salt: String,
    /// hex of PBKDF2-HMAC-SHA256(secret, salt, rounds)
    hash: String,
    rounds: u32,
    /// minutes the vault stays open without use
    #[serde(default = "default_minutes")]
    minutes: u64,
}

fn default_minutes() -> u64 {
    DEFAULT_MINUTES
}

/// Whether the vault is open and until when, and the wrong attempts in a row.
#[derive(Default)]
pub struct UserVaultState {
    unlocked_until: Mutex<Option<Instant>>,
    failures: Mutex<(u32, Option<Instant>)>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    /// a PIN or password exists
    pub configured: bool,
    pub locked: bool,
    /// "pin" or "password" (empty when not configured)
    pub kind: String,
    /// minutes it stays open without use
    pub minutes: u64,
    pub seconds_left: u64,
    /// seconds before another attempt is allowed after too many wrong ones
    pub retry_in: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TotpCode {
    pub code: String,
    /// seconds until the next code
    pub remaining: u64,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("user-vault.json"))
}

fn load(app: &AppHandle) -> Result<VaultFile, String> {
    let path = file_path(app)?;
    let Ok(raw) = std::fs::read_to_string(&path) else { return Ok(VaultFile::default()) };
    serde_json::from_str(&raw).map_err(|_| "El archivo de la bóveda está dañado".to_string())
}

fn save(app: &AppHandle, file: &VaultFile) -> Result<(), String> {
    let path = file_path(app)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(file).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn entry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, key).map_err(|e| e.to_string())
}

fn delete_secret(key: &str) -> Result<(), String> {
    match entry(key)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// The base32 secret of a 2FA setup: the secret itself, or the `secret=` of an `otpauth://totp/…` link (the text a
/// QR code holds). Other algorithms or code lengths than the usual SHA-1 / 6 digits / 30 s are refused.
pub fn totp_secret_from(raw: &str) -> Result<String, String> {
    let text = raw.trim();
    if text.to_lowercase().starts_with("otpauth://") {
        if !text.to_lowercase().starts_with("otpauth://totp/") {
            return Err("Solo se admiten códigos TOTP (los de las apps de autenticación)".into());
        }
        let query = text.split_once('?').map(|(_, q)| q).unwrap_or("");
        let mut secret = None;
        for pair in query.split('&') {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            let value = value.replace("%3D", "=").replace("%20", " ");
            match key.to_lowercase().as_str() {
                "secret" => secret = Some(value),
                "algorithm" if !value.eq_ignore_ascii_case("SHA1") => return Err(format!("Algoritmo {value} no admitido: solo SHA1")),
                "digits" if value != "6" => return Err("Solo se admiten códigos de 6 cifras".into()),
                "period" if value != "30" => return Err("Solo se admiten códigos que cambian cada 30 segundos".into()),
                _ => {}
            }
        }
        let secret = secret.ok_or("El enlace otpauth no trae el secreto")?;
        totp::base32_decode(&secret)?;
        return Ok(secret.replace(' ', "").to_uppercase());
    }
    let clean: String = text.chars().filter(|c| !c.is_whitespace() && *c != '-').collect::<String>().to_uppercase();
    if clean.is_empty() {
        return Err("Falta el secreto 2FA".into());
    }
    totp::base32_decode(&clean).map_err(|_| "El secreto 2FA no es válido: copia la clave de configuración (letras A-Z y números 2-7)".to_string())?;
    Ok(clean)
}

/// The code of a secret at a moment, and how many seconds it stays valid.
pub fn code_at(secret: &str, at_unix: u64) -> Result<TotpCode, String> {
    let bytes = totp::base32_decode(secret)?;
    Ok(TotpCode { code: totp::totp(&bytes, at_unix), remaining: 30 - at_unix % 30 })
}

fn check_input(input: &UserVaultInput) -> Result<(), String> {
    if !KINDS.contains(&input.kind.as_str()) {
        return Err("Tipo de elemento no válido".into());
    }
    if input.name.trim().is_empty() {
        return Err("Ponle un nombre".into());
    }
    if input.name.len() > 120 || input.url.len() > 500 || input.username.len() > 200 {
        return Err("Algún campo es demasiado largo".into());
    }
    if !input.env_name.is_empty() && !crate::pty::valid_env_name(&input.env_name) {
        return Err("El nombre de variable solo admite letras, números y _ (y no puede ser PATH ni similares)".into());
    }
    if let Some(secret) = &input.secret {
        if secret.chars().count() > MAX_SECRET_CHARS {
            return Err(format!("Es demasiado largo para el almacén de Windows (máximo {MAX_SECRET_CHARS} caracteres)"));
        }
    }
    Ok(())
}

// ---------- lock: the user's own PIN or password ----------

/// PBKDF2-HMAC-SHA256 (RFC 8018), 32 bytes: the key stretched from a PIN or password. Done by `ring`, whose code is
/// not generic: it stays optimized in development builds too (a generic HMAC loop took ~2 s per check there).
pub fn pbkdf2_sha256(secret: &[u8], salt: &[u8], rounds: u32) -> [u8; 32] {
    let mut out = [0u8; 32];
    let rounds = std::num::NonZeroU32::new(rounds.max(1)).expect("at least one round");
    ring::pbkdf2::derive(ring::pbkdf2::PBKDF2_HMAC_SHA256, rounds, salt, secret, &mut out);
    out
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect()
}

/// Why a new PIN or password cannot be used, or None when it is fine.
pub fn secret_problem(kind: &str, secret: &str) -> Option<&'static str> {
    match kind {
        "pin" if !secret.chars().all(|c| c.is_ascii_digit()) => Some("El PIN solo lleva números"),
        "pin" if !(4..=12).contains(&secret.len()) => Some("El PIN debe tener entre 4 y 12 números"),
        "pin" if secret.chars().all(|c| Some(c) == secret.chars().next()) => Some("Elige un PIN que no repita el mismo número"),
        "password" if secret.chars().count() < 6 => Some("La contraseña debe tener al menos 6 caracteres"),
        "password" if secret.chars().count() > 128 => Some("La contraseña es demasiado larga"),
        "pin" | "password" => None,
        _ => Some("Elige PIN o contraseña"),
    }
}

fn new_lock(kind: &str, secret: &str, minutes: u64) -> Result<LockConfig, String> {
    if let Some(problem) = secret_problem(kind, secret) {
        return Err(problem.into());
    }
    // 16 random bytes (two v4 UUIDs come from the system's secure random source)
    let mut salt = uuid::Uuid::new_v4().as_bytes().to_vec();
    salt.extend_from_slice(&uuid::Uuid::new_v4().as_bytes()[..8]);
    let hash = pbkdf2_sha256(secret.as_bytes(), &salt, PBKDF2_ROUNDS);
    Ok(LockConfig { kind: kind.into(), salt: hex(&salt), hash: hex(&hash), rounds: PBKDF2_ROUNDS, minutes })
}

/// Whether `secret` is the vault's PIN or password (compared in constant time).
fn lock_matches(lock: &LockConfig, secret: &str) -> bool {
    let (Some(salt), Some(expected)) = (unhex(&lock.salt), unhex(&lock.hash)) else { return false };
    let got = pbkdf2_sha256(secret.as_bytes(), &salt, lock.rounds.max(1));
    expected.len() == got.len() && expected.iter().zip(got.iter()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// How long to wait after `failures` wrong attempts in a row: nothing for the first few, then 30 s doubling up to 15 min.
pub fn wait_after(failures: u32) -> Duration {
    if failures < FREE_ATTEMPTS {
        return Duration::ZERO;
    }
    let steps = (failures - FREE_ATTEMPTS).min(5);
    Duration::from_secs((30u64 << steps).min(15 * 60))
}

impl UserVaultState {
    fn open_for(&self, minutes: u64) {
        *self.unlocked_until.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now() + Duration::from_secs(minutes.max(1) * 60));
    }

    fn seconds_left(&self) -> u64 {
        self.unlocked_until
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .map(|t| t.saturating_duration_since(Instant::now()).as_secs())
            .unwrap_or(0)
    }

    fn retry_in(&self) -> u64 {
        let failures = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        failures.1.map(|until| until.saturating_duration_since(Instant::now()).as_secs()).unwrap_or(0)
    }

    /// Fails when there is no PIN yet or the vault is locked; otherwise keeps it open for another few minutes.
    fn require_open(&self, app: &AppHandle) -> Result<(), String> {
        let file = load(app)?;
        let Some(lock) = file.lock else { return Err("Crea un PIN o una contraseña para usar la bóveda".into()) };
        let mut until = self.unlocked_until.lock().unwrap_or_else(|e| e.into_inner());
        match *until {
            Some(t) if t > Instant::now() => {
                *until = Some(Instant::now() + Duration::from_secs(lock.minutes.max(1) * 60));
                Ok(())
            }
            _ => Err("La bóveda está bloqueada".into()),
        }
    }
}

fn status_of(state: &UserVaultState, file: &VaultFile) -> VaultStatus {
    let open = file.lock.is_some() && state.seconds_left() > 0;
    VaultStatus {
        configured: file.lock.is_some(),
        locked: !open,
        kind: file.lock.as_ref().map(|l| l.kind.clone()).unwrap_or_default(),
        minutes: file.lock.as_ref().map(|l| l.minutes).unwrap_or(DEFAULT_MINUTES),
        seconds_left: if open { state.seconds_left() } else { 0 },
        retry_in: state.retry_in(),
    }
}

// ---------- commands ----------

#[tauri::command]
pub async fn uvault_status(app: AppHandle, state: tauri::State<'_, UserVaultState>) -> Result<VaultStatus, String> {
    Ok(status_of(&state, &load(&app)?))
}

/// Creates the vault's PIN or password (only when there is none yet) and opens the vault.
#[tauri::command]
pub async fn uvault_setup(app: AppHandle, state: tauri::State<'_, UserVaultState>, kind: String, secret: String) -> Result<VaultStatus, String> {
    let mut file = load(&app)?;
    if file.lock.is_some() {
        return Err("La bóveda ya tiene PIN o contraseña: cámbialo desde sus opciones".into());
    }
    let lock = tauri::async_runtime::spawn_blocking(move || new_lock(&kind, &secret, DEFAULT_MINUTES)).await.map_err(|e| e.to_string())??;
    let minutes = lock.minutes;
    file.lock = Some(lock);
    save(&app, &file)?;
    state.open_for(minutes);
    Ok(status_of(&state, &file))
}

/// Opens the vault with its PIN or password. Ok(false) for a wrong one; an error while it must wait.
#[tauri::command]
pub async fn uvault_unlock(app: AppHandle, state: tauri::State<'_, UserVaultState>, secret: String) -> Result<bool, String> {
    let file = load(&app)?;
    let lock = file.lock.ok_or("Crea primero un PIN o una contraseña")?;
    let check = lock.clone();
    let wait = state.retry_in();
    if wait > 0 {
        return Err(format!("Demasiados intentos: espera {wait} s"));
    }
    // the hash takes a moment on purpose: off the async workers
    let ok = tauri::async_runtime::spawn_blocking(move || lock_matches(&check, &secret)).await.map_err(|e| e.to_string())?;
    let counted = state.attempt_result(ok);
    if counted {
        state.open_for(lock.minutes);
    }
    Ok(counted)
}

impl UserVaultState {
    /// Records the result of a check made elsewhere (same counting as `attempt`).
    fn attempt_result(&self, ok: bool) -> bool {
        let mut failures = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        if ok {
            *failures = (0, None);
        } else {
            failures.0 += 1;
            let pause = wait_after(failures.0);
            failures.1 = (!pause.is_zero()).then(|| Instant::now() + pause);
        }
        ok
    }
}

/// Changes the PIN or password: needs the current one (also with the vault open).
#[tauri::command]
pub async fn uvault_change_secret(app: AppHandle, state: tauri::State<'_, UserVaultState>, current: String, kind: String, secret: String) -> Result<(), String> {
    let mut file = load(&app)?;
    let lock = file.lock.clone().ok_or("La bóveda aún no tiene PIN ni contraseña")?;
    let minutes = lock.minutes;
    let (ok, next) = tauri::async_runtime::spawn_blocking(move || -> Result<(bool, Option<LockConfig>), String> {
        if !lock_matches(&lock, &current) {
            return Ok((false, None));
        }
        Ok((true, Some(new_lock(&kind, &secret, minutes)?)))
    })
    .await
    .map_err(|e| e.to_string())??;
    let wait = state.retry_in();
    if wait > 0 {
        return Err(format!("Demasiados intentos: espera {wait} s"));
    }
    if !state.attempt_result(ok) {
        return Err("El PIN o la contraseña actual no es correcto".into());
    }
    file.lock = next;
    save(&app, &file)?;
    state.open_for(minutes);
    Ok(())
}

/// How many minutes the vault stays open without use (only while it is open).
#[tauri::command]
pub async fn uvault_set_minutes(app: AppHandle, state: tauri::State<'_, UserVaultState>, minutes: u64) -> Result<(), String> {
    state.require_open(&app)?;
    if !MINUTE_CHOICES.contains(&minutes) {
        return Err("Elige 1, 5, 15, 30 o 60 minutos".into());
    }
    let mut file = load(&app)?;
    if let Some(lock) = file.lock.as_mut() {
        lock.minutes = minutes;
    }
    save(&app, &file)?;
    state.open_for(minutes);
    Ok(())
}

/// Forgotten PIN: everything in the vault is deleted (items and their secrets) and it starts empty.
#[tauri::command]
pub async fn uvault_reset(app: AppHandle, state: tauri::State<'_, UserVaultState>) -> Result<(), String> {
    let file = load(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        for item in &file.items {
            delete_secret(&item.id)?;
            delete_secret(&format!("{}-totp", item.id))?;
        }
        save(&app, &VaultFile::default())
    })
    .await
    .map_err(|e| e.to_string())??;
    *state.unlocked_until.lock().unwrap_or_else(|e| e.into_inner()) = None;
    *state.failures.lock().unwrap_or_else(|e| e.into_inner()) = (0, None);
    Ok(())
}

#[tauri::command]
pub fn uvault_lock(state: tauri::State<'_, UserVaultState>) {
    *state.unlocked_until.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// The items without any secret (names, sites, users): shown even while locked.
#[tauri::command]
pub async fn uvault_list(app: AppHandle) -> Result<Vec<UserVaultItem>, String> {
    let mut items = load(&app)?.items;
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(items)
}

#[tauri::command]
pub async fn uvault_save(app: AppHandle, state: tauri::State<'_, UserVaultState>, input: UserVaultInput) -> Result<UserVaultItem, String> {
    state.require_open(&app)?;
    check_input(&input)?;
    let totp_secret = match input.totp.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(totp_secret_from(raw)?),
        Some(_) => Some(String::new()),
        None => None,
    };
    if input.kind != "login" && totp_secret.as_deref().is_some_and(|s| !s.is_empty()) {
        return Err("El 2FA solo se guarda en inicios de sesión".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut file = load(&app)?;
        let existing = input.id.as_ref().and_then(|id| file.items.iter().position(|i| &i.id == id));
        if input.id.is_some() && existing.is_none() {
            return Err("Ese elemento ya no existe".to_string());
        }
        let mut item = existing.map(|i| file.items[i].clone()).unwrap_or_else(|| UserVaultItem {
            id: uuid::Uuid::new_v4().simple().to_string(),
            ..Default::default()
        });
        if existing.is_none() && input.secret.as_deref().map(str::is_empty).unwrap_or(true) && input.kind != "login" {
            return Err(if input.kind == "apiKey" { "Falta la clave".into() } else { "Falta el texto de la nota".into() });
        }
        item.kind = input.kind.clone();
        item.name = input.name.trim().to_string();
        item.url = input.url.trim().to_string();
        item.username = input.username.trim().to_string();
        item.env_name = input.env_name.trim().to_string();
        item.updated_at = now_ms();
        match input.secret.as_deref() {
            Some("") => {
                delete_secret(&item.id)?;
                item.has_secret = false;
            }
            Some(secret) => {
                entry(&item.id)?.set_password(secret).map_err(|e| e.to_string())?;
                item.has_secret = true;
            }
            None => {}
        }
        let totp_key = format!("{}-totp", item.id);
        match totp_secret.as_deref() {
            Some("") => {
                delete_secret(&totp_key)?;
                item.has_totp = false;
            }
            Some(secret) => {
                entry(&totp_key)?.set_password(secret).map_err(|e| e.to_string())?;
                item.has_totp = true;
            }
            None => {}
        }
        if let Some(i) = existing {
            file.items[i] = item.clone();
        } else {
            file.items.push(item.clone());
        }
        save(&app, &file)?;
        Ok(item)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn uvault_delete(app: AppHandle, state: tauri::State<'_, UserVaultState>, id: String) -> Result<(), String> {
    state.require_open(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut file = load(&app)?;
        let before = file.items.len();
        file.items.retain(|i| i.id != id);
        if file.items.len() == before {
            return Err("Ese elemento ya no existe".to_string());
        }
        save(&app, &file)?;
        delete_secret(&id)?;
        delete_secret(&format!("{id}-totp"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The password, key or note of an item (only while the vault is open).
#[tauri::command]
pub async fn uvault_reveal(app: AppHandle, state: tauri::State<'_, UserVaultState>, id: String) -> Result<String, String> {
    state.require_open(&app)?;
    tauri::async_runtime::spawn_blocking(move || match entry(&id)?.get_password() {
        Ok(secret) => Ok(secret),
        Err(keyring::Error::NoEntry) => Err("Este elemento no tiene nada guardado".to_string()),
        Err(e) => Err(e.to_string()),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The current 2FA codes of several logins (only while the vault is open). Missing secrets are left out.
#[tauri::command]
pub async fn uvault_totp(app: AppHandle, state: tauri::State<'_, UserVaultState>, ids: Vec<String>) -> Result<std::collections::HashMap<String, TotpCode>, String> {
    state.require_open(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let mut out = std::collections::HashMap::new();
        for id in ids.into_iter().take(200) {
            let Ok(secret) = entry(&format!("{id}-totp"))?.get_password() else { continue };
            if let Ok(code) = code_at(&secret, now) {
                out.insert(id, code);
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn totp_secrets_come_from_a_key_or_an_otpauth_link() {
        assert_eq!(totp_secret_from("jbsw y3dp ehpk 3pxp").unwrap(), "JBSWY3DPEHPK3PXP");
        assert_eq!(totp_secret_from("otpauth://totp/GitHub:ana?secret=JBSWY3DPEHPK3PXP&issuer=GitHub").unwrap(), "JBSWY3DPEHPK3PXP");
        assert_eq!(totp_secret_from("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=SHA1&digits=6&period=30").unwrap(), "JBSWY3DPEHPK3PXP");
        assert!(totp_secret_from("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=SHA256").is_err());
        assert!(totp_secret_from("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&digits=8").is_err());
        assert!(totp_secret_from("otpauth://hotp/X?secret=JBSWY3DPEHPK3PXP").is_err());
        assert!(totp_secret_from("esto no es base32 !!").is_err());
        assert!(totp_secret_from("").is_err());
    }

    #[test]
    fn codes_follow_rfc_6238_and_say_how_long_they_last() {
        // RFC 6238 test secret "12345678901234567890" in base32, at T = 59 s: 287082 (the 6 last digits of 94287082)
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        let code = code_at(secret, 59).unwrap();
        assert_eq!(code.code, "287082");
        assert_eq!(code.remaining, 1);
        assert_eq!(code_at(secret, 1111111109).unwrap().code, "081804");
        assert_eq!(code_at(secret, 60).unwrap().remaining, 30);
    }

    /// Touches the real Windows Credential Manager.
    #[test]
    #[ignore]
    fn real_credential_store_roundtrip() {
        let id = "maquina-uvault-selftest";
        entry(id).unwrap().set_password("contraseña-ñ-123").unwrap();
        entry(&format!("{id}-totp")).unwrap().set_password("JBSWY3DPEHPK3PXP").unwrap();
        assert_eq!(entry(id).unwrap().get_password().unwrap(), "contraseña-ñ-123");
        let secret = entry(&format!("{id}-totp")).unwrap().get_password().unwrap();
        let code = code_at(&secret, 59).unwrap();
        assert_eq!(code.code.len(), 6);
        // the longest secret allowed fits in the credential store
        let long = "x".repeat(MAX_SECRET_CHARS);
        entry(id).unwrap().set_password(&long).unwrap();
        assert_eq!(entry(id).unwrap().get_password().unwrap(), long);
        delete_secret(id).unwrap();
        delete_secret(&format!("{id}-totp")).unwrap();
        assert!(matches!(entry(id).unwrap().get_password(), Err(keyring::Error::NoEntry)));
        // deleting what is not there is fine
        delete_secret(id).unwrap();
    }

    #[test]
    fn pbkdf2_sha256_matches_the_published_vectors() {
        // RFC 7914 §11 / widely published PBKDF2-HMAC-SHA256 vectors ("password", "salt")
        assert_eq!(hex(&pbkdf2_sha256(b"password", b"salt", 1)), "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
        assert_eq!(hex(&pbkdf2_sha256(b"password", b"salt", 2)), "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43");
        assert_eq!(hex(&pbkdf2_sha256(b"password", b"salt", 4096)), "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a");
        assert_eq!(unhex("00ff10").unwrap(), vec![0, 255, 16]);
        assert!(unhex("abc").is_none());
    }

    #[test]
    fn pins_and_passwords_follow_simple_rules() {
        assert_eq!(secret_problem("pin", "4821"), None);
        assert_eq!(secret_problem("pin", "123456789012"), None);
        assert!(secret_problem("pin", "123").is_some());
        assert!(secret_problem("pin", "1234567890123").is_some());
        assert!(secret_problem("pin", "12a4").is_some());
        assert!(secret_problem("pin", "0000").is_some());
        assert_eq!(secret_problem("password", "mi clave ñ"), None);
        assert!(secret_problem("password", "corta").is_some());
        assert!(secret_problem("other", "123456").is_some());
    }

    #[test]
    fn the_right_pin_opens_and_a_wrong_one_does_not() {
        let lock = new_lock("pin", "4821", 5).unwrap();
        assert_eq!(lock.kind, "pin");
        assert_eq!(lock.salt.len(), 48);
        assert!(lock_matches(&lock, "4821"));
        assert!(!lock_matches(&lock, "4822"));
        assert!(!lock_matches(&lock, ""));
        // two vaults with the same PIN do not share a hash (each has its own salt)
        assert_ne!(new_lock("pin", "4821", 5).unwrap().hash, lock.hash);
        // a damaged file never opens
        assert!(!lock_matches(&LockConfig { hash: "zz".into(), ..lock.clone() }, "4821"));
        assert!(new_lock("pin", "12", 5).is_err());
    }

    #[test]
    fn wrong_attempts_make_the_next_try_wait_longer() {
        assert_eq!(wait_after(0), Duration::ZERO);
        assert_eq!(wait_after(4), Duration::ZERO);
        assert_eq!(wait_after(5), Duration::from_secs(30));
        assert_eq!(wait_after(6), Duration::from_secs(60));
        assert_eq!(wait_after(8), Duration::from_secs(240));
        assert_eq!(wait_after(50), Duration::from_secs(15 * 60));
        let state = UserVaultState::default();
        for _ in 0..4 {
            assert!(!state.attempt_result(false));
        }
        assert_eq!(state.retry_in(), 0);
        state.attempt_result(false);
        assert!(state.retry_in() >= 29);
        // the right one clears the count
        state.attempt_result(true);
        assert_eq!(state.retry_in(), 0);
    }

    #[test]
    fn old_vault_files_without_a_lock_still_load() {
        let file: VaultFile = serde_json::from_str(r#"{"items":[]}"#).unwrap();
        assert!(file.lock.is_none());
        let with: VaultFile = serde_json::from_str(r#"{"items":[],"lock":{"kind":"pin","salt":"00","hash":"00","rounds":1}}"#).unwrap();
        assert_eq!(with.lock.unwrap().minutes, DEFAULT_MINUTES);
    }

    #[test]
    fn inputs_are_checked_before_anything_is_stored() {
        let base = || UserVaultInput { id: None, kind: "apiKey".into(), name: "OpenAI".into(), url: String::new(), username: String::new(), env_name: "OPENAI_API_KEY".into(), secret: Some("sk-1".into()), totp: None };
        assert!(check_input(&base()).is_ok());
        assert!(check_input(&UserVaultInput { kind: "card".into(), ..base() }).is_err());
        assert!(check_input(&UserVaultInput { name: "  ".into(), ..base() }).is_err());
        assert!(check_input(&UserVaultInput { env_name: "PATH".into(), ..base() }).is_err());
        assert!(check_input(&UserVaultInput { env_name: "MAL-NOMBRE".into(), ..base() }).is_err());
        assert!(check_input(&UserVaultInput { secret: Some("x".repeat(MAX_SECRET_CHARS + 1)), ..base() }).is_err());
    }
}
