//! Opt-in mobile access. Iroh relays forward encrypted QUIC between authenticated device keys.
mod api;
mod chat;
mod project;
mod terminal;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::StreamExt;
use iroh::{endpoint::presets, Endpoint, EndpointId, SecretKey, Watcher};
use parking_lot::Mutex;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::team::{Team, TeamState};

const ALPN: &[u8] = b"maquina/mobile/2";
const INVITE_LIFETIME: Duration = Duration::from_secs(300);
const MAX_DEVICES: usize = 16;
const CHANGED_EVENT: &str = "mobile-connection-changed";
type Notify = Arc<dyn Fn() + Send + Sync>;

#[derive(Default)]
pub(crate) struct MobileState {
    inner: Arc<Mutex<Mobile>>,
    lifecycle: tokio::sync::Mutex<()>,
    /// The terminal view's spaces, tabs and panes, as the desktop last published them for the phone.
    layout: Arc<Mutex<serde_json::Value>>,
    chats: Arc<chat::Chats>,
}

#[derive(Default)]
struct Mobile {
    disk: Option<Disk>,
    path: PathBuf,
    running: Option<Running>,
    invite: Option<Invite>,
    sent: VecDeque<(Uuid, Uuid)>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: Uuid,
    name: String,
    paired_at: u64,
    token_hash: [u8; 32],
    peer: EndpointId,
}

#[derive(Clone, Serialize, Deserialize)]
struct Disk {
    enabled: bool,
    identity: String,
    devices: Vec<Device>,
}

#[derive(Clone)]
struct Running {
    id: Uuid,
    endpoint: Endpoint,
}

struct Invite {
    code_hash: [u8; 32],
    deadline: Instant,
    redeemed: Option<(EndpointId, String)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileStatus {
    enabled: bool,
    online: bool,
    has_invite: bool,
    devices: Vec<DeviceSummary>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceSummary {
    id: Uuid,
    name: String,
    paired_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileInvitation {
    link: String,
    expires_at: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn secret() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "No se pudo generar una clave segura")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn hash(value: &[u8]) -> [u8; 32] {
    Sha256::digest(value).into()
}

impl Disk {
    fn new() -> Self {
        Self {
            enabled: false,
            identity: URL_SAFE_NO_PAD.encode(SecretKey::generate().to_bytes()),
            devices: Vec::new(),
        }
    }

    fn key(&self) -> Result<SecretKey, String> {
        let bytes = URL_SAFE_NO_PAD
            .decode(&self.identity)
            .map_err(|_| "La identidad móvil está dañada")?;
        let seed: [u8; 32] = bytes
            .try_into()
            .map_err(|_| "La identidad móvil está dañada")?;
        Ok(SecretKey::from_bytes(&seed))
    }
}

impl Mobile {
    fn load(&mut self, path: PathBuf) -> Result<(), String> {
        if self.disk.is_some() {
            return Ok(());
        }
        let disk = match std::fs::read(&path) {
            Ok(bytes) => {
                let saved: serde_json::Value =
                    serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                if saved.get("certificate").is_some() && saved.get("identity").is_none() {
                    // LAN credentials cannot authorize the new Internet transport. Require a fresh opt-in and QR.
                    Disk::new()
                } else {
                    serde_json::from_value(saved).map_err(|e| e.to_string())?
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Disk::new(),
            Err(e) => return Err(e.to_string()),
        };
        self.path = path;
        self.disk = Some(disk);
        Ok(())
    }

    fn save(&mut self, disk: Disk) -> Result<(), String> {
        let parent = self
            .path
            .parent()
            .ok_or("No se encontró la carpeta de Maquina")?;
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        let bytes = serde_json::to_vec(&disk).map_err(|e| e.to_string())?;
        file.write_all(&bytes)
            .and_then(|_| file.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        file.persist(&self.path).map_err(|e| e.to_string())?;
        self.disk = Some(disk);
        Ok(())
    }

    fn status(&self) -> MobileStatus {
        MobileStatus {
            enabled: self.disk.as_ref().is_some_and(|disk| disk.enabled),
            online: self.running.as_ref().is_some_and(|r| {
                r.endpoint
                    .home_relay_status()
                    .get()
                    .iter()
                    .any(|relay| relay.is_connected())
            }),
            has_invite: self.invite.as_ref().is_some_and(|invite| {
                invite.redeemed.is_none() && invite.deadline > Instant::now()
            }),
            devices: self
                .disk
                .iter()
                .flat_map(|disk| &disk.devices)
                .map(|device| DeviceSummary {
                    id: device.id,
                    name: device.name.clone(),
                    paired_at: device.paired_at,
                })
                .collect(),
        }
    }

    fn make_invite(&mut self, peer: EndpointId, relay: &str) -> Result<MobileInvitation, String> {
        if self
            .disk
            .as_ref()
            .is_some_and(|disk| disk.devices.len() >= MAX_DEVICES)
        {
            return Err("Elimina un dispositivo para emparejar otro".into());
        }
        let code = secret()?;
        let mut link = reqwest::Url::parse("maquina-mobile://pair").expect("static pairing URL");
        link.query_pairs_mut()
            .append_pair("v", "2")
            .append_pair("peer", &peer.to_string())
            .append_pair("relay", relay)
            .append_pair("code", &code);
        self.invite = Some(Invite {
            code_hash: hash(code.as_bytes()),
            deadline: Instant::now() + INVITE_LIFETIME,
            redeemed: None,
        });
        Ok(MobileInvitation {
            link: link.into(),
            expires_at: now_ms() + INVITE_LIFETIME.as_millis() as u64,
        })
    }
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("mobile-connection.json"))
        .map_err(|e| e.to_string())
}

fn team(app: &AppHandle) -> Result<Arc<Team>, String> {
    app.try_state::<TeamState>()
        .map(|state| state.0.clone())
        .ok_or_else(|| "Bots no está disponible".into())
}

fn notifier(app: &AppHandle) -> Notify {
    let app = app.clone();
    Arc::new(move || {
        let _ = app.emit(CHANGED_EVENT, ());
    })
}

async fn bind(key: SecretKey) -> Result<Endpoint, String> {
    Endpoint::builder(presets::N0)
        .secret_key(key)
        .alpns(vec![ALPN.to_vec()])
        .clear_ip_transports()
        .bind()
        .await
        .map_err(|e| format!("No se pudo iniciar la conexión móvil: {e}"))
}

async fn start(
    app: &AppHandle,
    state: &MobileState,
    enable: bool,
) -> Result<Option<Running>, String> {
    let _lifecycle = state.lifecycle.lock().await;
    let disk = {
        let mut mobile = state.inner.lock();
        mobile.load(config_path(app)?)?;
        if let Some(existing) = &mobile.running {
            return Ok(Some(existing.clone()));
        }
        mobile
            .disk
            .clone()
            .ok_or("No se pudo cargar la conexión móvil")?
    };
    if !enable && !disk.enabled {
        return Ok(None);
    }
    let team = team(app)?;
    let endpoint = bind(disk.key()?).await?;
    let running = Running {
        id: Uuid::new_v4(),
        endpoint,
    };
    {
        let mut mobile = state.inner.lock();
        if !disk.enabled {
            let mut current = mobile
                .disk
                .clone()
                .ok_or("No se pudo cargar la conexión móvil")?;
            current.enabled = true;
            mobile.save(current)?;
        }
        mobile.running = Some(running.clone());
    }
    let notify = notifier(app);
    let services = api::Services {
        team,
        desk: Arc::new(terminal::AppDesk { app: app.clone(), layout: state.layout.clone() }),
        chats: state.chats.clone(),
        notify: notify.clone(),
    };
    tokio::spawn(api::serve(running.clone(), state.inner.clone(), services));
    let watch = running.endpoint.clone();
    tokio::spawn(async move {
        let mut updates = Box::pin(watch.home_relay_status().stream());
        loop {
            tokio::select! {
                _ = watch.closed() => break,
                change = updates.next() => {
                    if change.is_none() { break; }
                    notify();
                }
            }
        }
    });
    Ok(Some(running))
}

async fn relay_url(endpoint: &Endpoint) -> Result<String, String> {
    let connected = async {
        let mut updates = Box::pin(endpoint.home_relay_status().stream());
        loop {
            if let Some(relay) = endpoint
                .home_relay_status()
                .get()
                .into_iter()
                .find(|relay| relay.is_connected())
            {
                return Some(relay.url().to_string());
            }
            tokio::select! {
                _ = endpoint.closed() => return None,
                update = updates.next() => { update?; }
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(15), connected).await.ok().flatten()
        .ok_or_else(|| "Maquina no ha podido conectarse al servicio de enlace. Comprueba la conexión a internet de la PC y vuelve a intentarlo.".into())
}

pub(crate) fn resume(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<MobileState>();
        if let Err(e) = start(&app, &state, false).await {
            eprintln!("[mobile] {e}");
        }
    });
}

#[tauri::command]
pub(crate) async fn mobile_status(
    app: AppHandle,
    state: State<'_, MobileState>,
) -> Result<MobileStatus, String> {
    let mut mobile = state.inner.lock();
    mobile.load(config_path(&app)?)?;
    Ok(mobile.status())
}

#[tauri::command]
pub(crate) async fn mobile_invite(
    app: AppHandle,
    state: State<'_, MobileState>,
) -> Result<MobileInvitation, String> {
    let running = start(&app, &state, true)
        .await?
        .ok_or("No se pudo iniciar la conexión móvil")?;
    let url = relay_url(&running.endpoint).await?;
    let mut mobile = state.inner.lock();
    if !mobile.running.as_ref().is_some_and(|r| r.id == running.id) {
        return Err("La conexión móvil está desactivada".into());
    }
    let invitation = mobile.make_invite(running.endpoint.id(), &url)?;
    drop(mobile);
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(invitation)
}

#[tauri::command]
pub(crate) async fn mobile_cancel_invite(
    app: AppHandle,
    state: State<'_, MobileState>,
) -> Result<(), String> {
    state.inner.lock().invite = None;
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(())
}

#[tauri::command]
pub(crate) async fn mobile_revoke(
    app: AppHandle,
    state: State<'_, MobileState>,
    id: Uuid,
) -> Result<MobileStatus, String> {
    let mut mobile = state.inner.lock();
    mobile.load(config_path(&app)?)?;
    if let Some(mut disk) = mobile.disk.clone() {
        disk.devices.retain(|device| device.id != id);
        mobile.save(disk)?;
    }
    let status = mobile.status();
    drop(mobile);
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(status)
}

#[tauri::command]
pub(crate) async fn mobile_disable(
    app: AppHandle,
    state: State<'_, MobileState>,
) -> Result<MobileStatus, String> {
    let _lifecycle = state.lifecycle.lock().await;
    let (running, status) = {
        let mut mobile = state.inner.lock();
        mobile.load(config_path(&app)?)?;
        if let Some(mut disk) = mobile.disk.clone() {
            disk.enabled = false;
            mobile.save(disk)?;
        }
        let running = mobile.running.take();
        mobile.invite = None;
        (running, mobile.status())
    };
    let _ = app.emit(CHANGED_EVENT, ());
    if let Some(running) = running {
        running.endpoint.close().await;
    }
    Ok(status)
}

/// The desktop tells the phone side what its terminal view holds (it owns the layout; the phone only asks for changes).
#[tauri::command]
pub(crate) fn mobile_publish_terminals(state: State<'_, MobileState>, layout: serde_json::Value) {
    *state.layout.lock() = layout;
}
