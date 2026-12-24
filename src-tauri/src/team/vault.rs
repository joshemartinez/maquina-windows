//! The team's vault: saved logins, cards and wallet account references for browser checkout.
//! The passwords, 2FA secrets, card numbers and CVCs live in the system's credential store (Windows Credential
//! Manager), never in a file of ours and never in a model's context: the fill tools type them straight from the
//! vault into the page, so the bot only learns that it worked.

use super::browser_tools::host_of;
use super::store::{self, Paths};
use super::totp;
use super::{Team, TeamState};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const SERVICE: &str = "dev.maquina.workspace.vault";
const KIND_LOGIN: &str = "login";
const KIND_CARD: &str = "card";

pub(super) fn wallet_provider(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "link" => Some(("Link", "link.com")),
        "shop_pay" => Some(("Shop Pay", "shop.app")),
        _ => None,
    }
}

fn valid_wallet_email(email: &str) -> bool {
    if email.len() > 254 || email.chars().any(char::is_whitespace) { return false; }
    let Some((local, domain)) = email.split_once('@') else { return false };
    !local.is_empty() && local.len() <= 64 && !domain.contains('@')
        && domain.split('.').count() >= 2
        && domain.split('.').all(|part| !part.is_empty() && !part.starts_with('-') && !part.ends_with('-')
            && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
}

fn default_kind() -> String {
    KIND_LOGIN.into()
}

/// One saved item. The secrets are not part of it: they sit in the credential store under the item's id (a login's
/// password, or a card's number and CVC as JSON) and under `{id}-totp` (a login's 2FA secret).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct VaultItem {
    pub id: String,
    pub name: String,
    /// the site a login or wallet is for; empty for cards
    pub host: String,
    /// the user of a login, the card's holder, or a wallet account email
    pub username: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub has_totp: bool,
    #[serde(default)]
    pub last4: String,
    /// a card's expiry, "MM/YY"
    #[serde(default)]
    pub expiry: String,
}

fn entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, id).map_err(|e| e.to_string())
}

#[derive(Serialize, Deserialize, Default)]
struct VaultFile {
    items: Vec<VaultItem>,
}

fn file_path(paths: &Paths) -> PathBuf {
    paths.root.join("vault.json")
}

fn load(paths: &Paths) -> VaultFile {
    let Ok(raw) = std::fs::read_to_string(file_path(paths)) else { return VaultFile::default() };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save(paths: &Paths, file: &VaultFile) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    store::write_atomic(&file_path(paths), raw.as_bytes())
}

/// The host of anything the user may paste: "https://www.github.com/login" → "github.com".
fn clean_host(raw: &str) -> Result<String, String> {
    let with_scheme = if raw.contains("://") { raw.to_string() } else { format!("https://{raw}") };
    let host = host_of(&with_scheme).ok_or("Indica el sitio (por ejemplo github.com)")?;
    let host = host.split(':').next().unwrap_or("").to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host).to_string();
    if host.is_empty() || !host.contains('.') {
        return Err("Indica el sitio (por ejemplo github.com)".into());
    }
    Ok(host)
}

/// Whether a page's host is the item's site: github.com covers www.github.com and mail.github.com.
fn host_matches(page_host: &str, item_host: &str) -> bool {
    let page = page_host.split(':').next().unwrap_or("").to_lowercase();
    let page = page.strip_prefix("www.").unwrap_or(&page);
    page == item_host || page.ends_with(&format!(".{item_host}"))
}

fn login_allowed_on_page(saved_host: &str, site: &str, page_url: &str) -> bool {
    if !super::browser_security::secure_page(page_url) { return false; }
    let Ok(page) = reqwest::Url::parse(page_url) else { return false };
    let Some(page_host) = page.host_str() else { return false };
    if !host_matches(page_host, saved_host) { return false; }
    site.trim().is_empty() || clean_host(site).map(|wanted| host_matches(&wanted, saved_host)).unwrap_or(false)
}

/// Luhn (the checksum every card number carries), so a typo fails at save time and not at checkout.
fn luhn_ok(digits: &str) -> bool {
    let mut sum = 0u32;
    let mut double = false;
    for d in digits.chars().rev().filter_map(|c| c.to_digit(10)) {
        let mut v = d;
        if double {
            v *= 2;
            if v > 9 {
                v -= 9;
            }
        }
        sum += v;
        double = !double;
    }
    sum % 10 == 0
}

/// "MM/YY": a valid month and a year that has not run out yet.
fn expiry_ok(raw: &str) -> bool {
    let Some((mm, yy)) = raw.trim().split_once('/') else { return false };
    let (Ok(mm), Ok(yy)) = (mm.trim().parse::<u32>(), yy.trim().parse::<u32>()) else { return false };
    if !(1..=12).contains(&mm) || yy > 99 {
        return false;
    }
    let now = jiff::Zoned::now();
    let (y, m) = (now.year() as u32, now.month() as u32);
    let expires_year = 2000 + yy;
    expires_year > y || (expires_year == y && mm >= m)
}

impl Team {
    /// The saved items, without any secret (they never leave the credential store through here).
    pub fn vault_list(&self) -> Vec<VaultItem> {
        load(&self.paths).items
    }

    /// Creates a login, or updates the existing one for the same site and user. An empty password (or 2FA secret)
    /// keeps the one already saved; `Some("")` on the 2FA secret removes it.
    pub fn vault_save(&self, name: &str, host: &str, username: &str, password: Option<String>, totp_secret: Option<String>) -> Result<VaultItem, String> {
        let host = clean_host(host)?;
        if username.trim().is_empty() {
            return Err("Falta el usuario".into());
        }
        // a bad secret must fail here, not when a bot is standing on a 2FA page
        if let Some(secret) = totp_secret.as_deref().filter(|s| !s.is_empty()) {
            totp::base32_decode(secret)?;
        }
        let mut file = load(&self.paths);
        let existing = file.items.iter().position(|i| i.kind == KIND_LOGIN && i.host == host && i.username == username);
        let item = match existing {
            Some(i) => {
                let it = &mut file.items[i];
                it.name = if name.trim().is_empty() { host.clone() } else { name.trim().to_string() };
                if let Some(secret) = totp_secret.as_deref() {
                    // Some("") removes the 2FA, Some(secret) sets it, None leaves it as it is
                    it.has_totp = !secret.is_empty();
                }
                it.clone()
            }
            None => {
                let it = VaultItem {
                    id: uuid::Uuid::new_v4().simple().to_string(),
                    name: if name.trim().is_empty() { host.clone() } else { name.trim().to_string() },
                    host,
                    username: username.trim().to_string(),
                    kind: KIND_LOGIN.into(),
                    has_totp: totp_secret.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                    last4: String::new(),
                    expiry: String::new(),
                };
                file.items.push(it.clone());
                it
            }
        };
        if let Some(pw) = password.filter(|p| !p.is_empty()) {
            entry(&item.id)?.set_password(&pw).map_err(|e| e.to_string())?;
        } else if existing.is_none() {
            return Err("Falta la contraseña".into());
        }
        let totp_id = format!("{}-totp", item.id);
        match totp_secret.as_deref() {
            Some("") => {
                if let Err(e) = entry(&totp_id)?.delete_credential() {
                    if !matches!(e, keyring::Error::NoEntry) {
                        return Err(e.to_string());
                    }
                }
            }
            Some(secret) => entry(&totp_id)?.set_password(secret).map_err(|e| e.to_string())?,
            None => {}
        }
        save(&self.paths, &file)?;
        Ok(item)
    }

    /// Saves a card: holder, number (Luhn-checked), expiry and CVC. The number and CVC go to the credential store;
    /// the vault keeps only the last four digits and the expiry.
    pub fn vault_save_card(&self, name: &str, holder: &str, number: &str, expiry: &str, cvc: &str) -> Result<VaultItem, String> {
        let holder = holder.trim();
        if holder.is_empty() {
            return Err("Falta el titular de la tarjeta".into());
        }
        let digits: String = number.chars().filter(|c| c.is_ascii_digit()).collect();
        if !(13..=19).contains(&digits.len()) || !luhn_ok(&digits) {
            return Err("El número de tarjeta no es válido".into());
        }
        let cvc = cvc.trim();
        if !(3..=4).contains(&cvc.len()) || !cvc.chars().all(|c| c.is_ascii_digit()) {
            return Err("El código de seguridad (CVC) no es válido".into());
        }
        if !expiry_ok(expiry) {
            return Err("El vencimiento debe ser MM/YY y una fecha futura".into());
        }
        let last4 = digits[digits.len() - 4..].to_string();
        let item = VaultItem {
            id: uuid::Uuid::new_v4().simple().to_string(),
            name: if name.trim().is_empty() { format!("Tarjeta •••• {last4}") } else { name.trim().to_string() },
            host: String::new(),
            username: holder.to_string(),
            kind: KIND_CARD.into(),
            has_totp: false,
            last4,
            expiry: expiry.trim().to_string(),
        };
        // the card's secrets travel as one JSON credential: number and CVC, nothing else
        let secret = serde_json::json!({ "number": digits, "cvc": cvc }).to_string();
        entry(&item.id)?.set_password(&secret).map_err(|e| e.to_string())?;
        let mut file = load(&self.paths);
        file.items.push(item.clone());
        save(&self.paths, &file)?;
        Ok(item)
    }

    /// Saves only an account reference. Authentication and payment approval happen at the provider's checkout;
    /// this is not an OAuth connection and grants no delegated payment authority.
    pub fn vault_save_wallet(&self, name: &str, provider: &str, email: &str) -> Result<VaultItem, String> {
        let (label, host) = wallet_provider(provider).ok_or("Elige Link o Shop Pay")?;
        let email = email.trim();
        if !valid_wallet_email(email) {
            return Err("Indica un correo válido para la cuenta".into());
        }
        let mut file = load(&self.paths);
        let existing = file.items.iter().position(|i| i.kind == provider && i.username.eq_ignore_ascii_case(email));
        let item = VaultItem {
            id: existing.map(|i| file.items[i].id.clone()).unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string()),
            name: if name.trim().is_empty() { label.into() } else { name.trim().into() },
            host: host.into(), username: email.into(), kind: provider.into(),
            has_totp: false, last4: String::new(), expiry: String::new(),
        };
        if let Some(i) = existing { file.items[i] = item.clone(); } else { file.items.push(item.clone()); }
        save(&self.paths, &file)?;
        Ok(item)
    }

    pub fn vault_delete(&self, id: &str) -> Result<(), String> {
        let mut file = load(&self.paths);
        let before = file.items.len();
        let item = file.items.iter().find(|i| i.id == id).cloned();
        file.items.retain(|i| i.id != id);
        if file.items.len() == before {
            return Err("Esa credencial ya no existe".into());
        }
        save(&self.paths, &file)?;
        if let Some(it) = item {
            if wallet_provider(&it.kind).is_some() { return Ok(()); }
            for key in [it.id.clone(), format!("{}-totp", it.id)] {
                match entry(&key)?.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => {}
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
        Ok(())
    }

    /// The password of an item, straight from the credential store. Only `browser_sign_in` calls this, and what it
    /// reads goes to the page, nowhere else.
    pub(super) fn vault_password(&self, id: &str) -> Result<String, String> {
        entry(id)?.get_password().map_err(|e| e.to_string())
    }

    /// The 6-digit code a 2FA page wants right now, generated from the item's saved secret.
    pub(super) fn vault_totp_code(&self, id: &str) -> Result<String, String> {
        let secret = entry(&format!("{id}-totp"))?.get_password().map_err(|_| "Esa credencial no tiene secreto 2FA guardado".to_string())?;
        totp::totp_now(&totp::base32_decode(&secret)?)
    }

    /// The card's data: (number, holder, expiry, cvc). The number and CVC come from the credential store; only
    /// `browser_fill_card` calls this, and what it reads goes to the page, nowhere else.
    pub(super) fn vault_card(&self, item: &VaultItem) -> Result<(String, String, String, String), String> {
        let raw = entry(&item.id)?.get_password().map_err(|e| e.to_string())?;
        let v: serde_json::Value = serde_json::from_str(&raw).map_err(|_| "La tarjeta guardada está dañada: vuelve a guardarla".to_string())?;
        let number = v["number"].as_str().ok_or("La tarjeta guardada está dañada: vuelve a guardarla")?.to_string();
        let cvc = v["cvc"].as_str().ok_or("La tarjeta guardada está dañada: vuelve a guardarla")?.to_string();
        Ok((number, item.username.clone(), item.expiry.clone(), cvc))
    }

    /// The card to fill: the one the bot named (by name or last four digits), or the first one saved.
    pub(super) fn vault_card_for(&self, hint: &str) -> Result<VaultItem, String> {
        let cards: Vec<VaultItem> = load(&self.paths).items.into_iter().filter(|i| i.kind == KIND_CARD).collect();
        if cards.is_empty() {
            return Err("No hay tarjetas guardadas: pide al usuario que añada una en Bots > Bóveda".into());
        }
        let h = hint.trim().to_lowercase();
        if h.is_empty() {
            return Ok(cards[0].clone());
        }
        cards
            .iter()
            .find(|c| c.name.to_lowercase().contains(&h) || c.last4 == h)
            .cloned()
            .ok_or_else(|| format!("No hay ninguna tarjeta «{hint}»: vault_list muestra las que hay"))
    }

    /// The saved login for a site: the one the user named, or the first one that covers the page's host.
    pub(super) fn vault_item_for(&self, site: &str, page_url: &str) -> Option<VaultItem> {
        self.vault_list().into_iter().find(|i| i.kind == KIND_LOGIN && login_allowed_on_page(&i.host, site, page_url))
    }
}

/* ---------- Tauri glue ---------- */

#[tauri::command]
pub async fn team_vault_list(state: tauri::State<'_, TeamState>) -> Result<Vec<VaultItem>, String> {
    Ok(state.0.vault_list())
}

#[tauri::command]
pub async fn team_vault_save(
    state: tauri::State<'_, TeamState>,
    name: String,
    host: String,
    username: String,
    password: Option<String>,
    totp_secret: Option<String>,
) -> Result<VaultItem, String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.vault_save(&name, &host, &username, password, totp_secret))
        .await
        .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn team_vault_save_card(
    state: tauri::State<'_, TeamState>,
    name: String,
    holder: String,
    number: String,
    expiry: String,
    cvc: String,
) -> Result<VaultItem, String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.vault_save_card(&name, &holder, &number, &expiry, &cvc))
        .await
        .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn team_vault_save_wallet(
    state: tauri::State<'_, TeamState>, name: String, provider: String, email: String,
) -> Result<VaultItem, String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.vault_save_wallet(&name, &provider, &email))
        .await.map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn team_vault_delete(state: tauri::State<'_, TeamState>, id: String) -> Result<(), String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.vault_delete(&id))
        .await
        .map_err(|e| format!("Error interno: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_clean_and_match() {
        assert_eq!(clean_host("https://www.github.com/login").unwrap(), "github.com");
        assert_eq!(clean_host("GitHub.com").unwrap(), "github.com");
        assert!(clean_host("no punto").is_err());
        assert!(host_matches("www.github.com", "github.com"));
        assert!(host_matches("mail.google.com:443", "google.com"));
        assert!(!host_matches("github.com", "google.com"));
        assert!(!host_matches("notgithub.com", "github.com"));
    }

    #[test]
    fn saved_logins_require_a_matching_secure_page_even_when_a_site_is_requested() {
        assert!(login_allowed_on_page("github.com", "github.com", "https://github.com/login"));
        assert!(login_allowed_on_page("github.com", "", "https://www.github.com/login"));
        for page in ["https://evil.test/login", "https://github.com.evil.test/", "http://github.com/login", "https://github.com:8443/login", "https://github.com@evil.test/"] {
            assert!(!login_allowed_on_page("github.com", "github.com", page), "credentials escaped to {page}");
        }
        assert!(!login_allowed_on_page("github.com", "other.test", "https://github.com/"));
        assert!(!login_allowed_on_page("github.com", "not a site", "https://github.com/"));
    }

    #[test]
    fn card_numbers_carry_luhn() {
        assert!(luhn_ok("4111111111111111"), "the classic Visa test number");
        assert!(luhn_ok("5555555555554444"), "the classic Mastercard test number");
        assert!(!luhn_ok("4111111111111112"));
        assert!(!luhn_ok("411111111111111"));
    }

    #[test]
    fn expiry_needs_a_future_month() {
        let now = jiff::Zoned::now();
        let next_year = format!("{:02}/{:02}", now.month(), (now.year() + 1 - 2000) % 100);
        let past = format!("{:02}/{:02}", now.month(), if now.year() > 2000 { now.year() - 2000 - 1 } else { 1 });
        assert!(expiry_ok("12/99"));
        assert!(expiry_ok(&next_year));
        assert!(!expiry_ok("13/30"));
        assert!(!expiry_ok("12/1x"));
        assert!(!expiry_ok(&past));
    }
}
