//! Independent Raft Agent API transport. Public contract:
//! https://docs.raft.build/developers/sdk/external-agents/ and
//! botiverse/raft-source/packages/shared/src/agentApi{Paths,Contract,MessageContract}.ts.
//! No SDK, CLI or external agent runtime is needed. Nonconsuming DM history only.
use super::dm::{DmClient, DmConnection, DmMsg};
use reqwest::{blocking::Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path, sync::Arc, time::Duration};

const MAX_HISTORY: usize = 10_000;
const FILE_LIMIT: &str =
    "Raft en Maquina admite texto; los archivos adjuntos todavía no están disponibles";

pub(super) fn valid_user(user: &str) -> bool {
    let Some(handle) = user.strip_prefix('@') else {
        return false;
    };
    !handle.is_empty()
        && handle.len() <= 128
        && handle
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

pub(super) fn client(token: &str, connection: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    let endpoint = Url::parse(connection.endpoint.trim())
        .map_err(|_| "Usa la URL API de tu servidor Raft".to_string())?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || endpoint.host_str().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return Err(
            "La URL API de Raft debe ser HTTP(S), sin credenciales, consulta ni fragmento".into(),
        );
    }
    if !token.starts_with("sk_agent_")
        || token.len() <= 9
        || token.len() > 8192
        || token.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Usa la credencial de agente externo Raft que empieza por sk_agent_".into());
    }
    let http = Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "No se pudo iniciar Raft".to_string())?;
    Ok(Arc::new(Raft {
        endpoint,
        token: token.into(),
        expected_agent: connection.account.clone(),
        http,
    }))
}

struct Raft {
    endpoint: Url,
    token: String,
    expected_agent: String,
    http: Client,
}
#[derive(Serialize, Deserialize)]
struct Room {
    target: String,
    user: String,
    kind: String,
    name: String,
}
#[derive(Default, Serialize, Deserialize)]
struct Cursor {
    seen: BTreeSet<String>,
}

impl Raft {
    fn call(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<Value>,
    ) -> Result<Value, String> {
        let mut url = self.endpoint.clone();
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| "URL de Raft inválida")?;
            segments
                .pop_if_empty()
                .extend(["internal", "agent-api", path]);
        }
        url.query_pairs_mut()
            .extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        let mut request = self
            .http
            .request(method, url)
            .bearer_auth(&self.token)
            .header("Cache-Control", "no-store");
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .map_err(|_| "No se pudo contactar Raft".to_string())?;
        let status = response.status();
        if !status.is_success() {
            return Err(match status.as_u16() {
                401 | 403 => "Raft rechazó la credencial o sus permisos read/send".into(),
                300..=399 => "Raft redirigió la conexión; usa la URL API final".into(),
                _ => format!("Raft devolvió HTTP {}", status.as_u16()),
            });
        }
        let value: Value = response
            .json()
            .map_err(|_| "Respuesta de Raft inválida".to_string())?;
        if !value["error"].is_null() {
            return Err("Raft rechazó la operación".into());
        }
        Ok(value)
    }

    fn room(&self, encoded: &str) -> Result<Room, String> {
        let room: Room = serde_json::from_str(encoded)
            .map_err(|_| "Vuelve a vincular este contacto de Raft".to_string())?;
        if !valid_user(&room.user)
            || room.target != format!("dm:{}", room.user)
            || room.name != room.user.trim_start_matches('@')
            || !matches!(room.kind.as_str(), "human" | "agent")
        {
            return Err("Conversación Raft inválida".into());
        }
        Ok(room)
    }

    fn history_page(&self, target: &str, before: Option<u64>) -> Result<Value, String> {
        let mut query = vec![
            ("channel", target.into()),
            ("consume", "false".into()),
            ("limit", "100".into()),
        ];
        if let Some(before) = before {
            query.push(("before", before.to_string()));
        }
        let value = self.call(Method::GET, "history", &query, None)?;
        if value["target"].as_str() != Some(target)
            || value["consumption_scope"]["channel_type"].as_str() != Some("dm")
            || value["consumption_scope"]["target"].as_str() != Some(target)
        {
            return Err("Raft no confirmó un DM individual; actualiza el servidor para devolver target, consumption_scope y peer_card".into());
        }
        Ok(value)
    }

    fn history(&self, room: &Room) -> Result<Vec<Value>, String> {
        let mut out = Vec::new();
        let mut before = None;
        // Raft explicitly documents that seq allocation order is not commit
        // order. Scan retained history and deduplicate stable message IDs, so a
        // transaction committing a lower seq late cannot be skipped forever.
        for _ in 0..100 {
            let page = self.history_page(&room.target, before)?;
            if page["peer_card"]["name"].as_str() != Some(&room.name)
                || page["peer_card"]["kind"].as_str() != Some(&room.kind)
            {
                return Err("Cambió la identidad del contacto de Raft; vuelve a vincularlo".into());
            }
            let messages = page["messages"]
                .as_array()
                .ok_or("Lista de mensajes Raft inválida")?;
            let mut oldest = None;
            for message in messages {
                let seq = message["seq"]
                    .as_u64()
                    .filter(|s| *s > 0)
                    .ok_or("Mensaje Raft sin secuencia")?;
                oldest = Some(oldest.map_or(seq, |old: u64| old.min(seq)));
                out.push(message.clone());
            }
            if out.len() > MAX_HISTORY {
                return Err("Este DM de Raft supera 10.000 mensajes; la lectura segura de Maquina requiere una conversación más pequeña".into());
            }
            if page["has_older"].as_bool() == Some(false) {
                out.sort_by_key(|m| m["seq"].as_u64().unwrap_or(0));
                return Ok(out);
            }
            let oldest = oldest.ok_or("Raft indicó más historial sin devolver mensajes")?;
            if before.is_some_and(|b| oldest >= b) {
                return Err("Raft no pudo continuar la paginación del DM".into());
            }
            before = Some(oldest);
        }
        Err("Este DM de Raft supera el límite de paginación segura de Maquina".into())
    }

    fn post(&self, target: &str, text: &str) -> Result<(), String> {
        let value=self.call(Method::POST,"send",&[],Some(json!({"target":target,"content":text,"idempotencyKey":uuid::Uuid::new_v4().to_string()})))?;
        match value["state"].as_str() {
            Some("sent") if value["ok"]==true && value["messageId"].as_str().is_some_and(|id|!id.is_empty())=>Ok(()),
            Some("held")=>Err("Raft retuvo la respuesta porque la conversación cambió; revisa el DM antes de reenviarla".into()),
            _=>Err("Raft no confirmó el envío del mensaje".into())
        }
    }
}

impl DmClient for Raft {
    fn me(&self) -> Result<(String, String), String> {
        let value = self.call(Method::GET, "context", &[], None)?;
        let id = value["agent"]["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Raft no identificó el agente externo")?;
        let name = value["agent"]["displayName"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| value["agent"]["name"].as_str())
            .ok_or("Raft no identificó el nombre del agente")?;
        if value["agent"]["external"].as_bool() != Some(true)
            || (!self.expected_agent.is_empty() && self.expected_agent != id)
        {
            return Err("La credencial Raft no corresponde al agente externo configurado".into());
        }
        let capabilities = value["credential"]["capabilities"]
            .as_array()
            .ok_or("Raft no devolvió los permisos de la credencial")?;
        if !["read", "send"]
            .iter()
            .all(|scope| capabilities.iter().any(|s| s.as_str() == Some(scope)))
        {
            return Err("La credencial de Raft necesita permisos read y send".into());
        }
        Ok((id.into(), name.into()))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        if !valid_user(user) {
            return Err("Usa el handle de Raft con @, por ejemplo @ana".into());
        }
        let target = format!("dm:{user}");
        let page = match self.history_page(&target, None) {
            Ok(page) => page,
            Err(error) if error == "Raft devolvió HTTP 404" => {
                self.post(&target, "Maquina: vinculando esta conversación directa.")?;
                self.history_page(&target, None)?
            }
            Err(error) => return Err(error),
        };
        let kind = page["peer_card"]["kind"]
            .as_str()
            .filter(|s| matches!(*s, "human" | "agent"))
            .ok_or("Raft no confirmó la identidad del contacto")?;
        let name = page["peer_card"]["name"]
            .as_str()
            .filter(|s| *s == user.trim_start_matches('@'))
            .ok_or("Raft resolvió otro contacto")?;
        serde_json::to_string(&Room {
            target,
            user: user.into(),
            kind: kind.into(),
            name: name.into(),
        })
        .map_err(|e| e.to_string())
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        Ok(user.into())
    }
    fn latest(&self, encoded: &str) -> Result<String, String> {
        let room = self.room(encoded)?;
        let mut cursor = Cursor::default();
        for message in self.history(&room)? {
            cursor.seen.insert(
                message["id"]
                    .as_str()
                    .or_else(|| message["message_id"].as_str())
                    .filter(|s| !s.is_empty())
                    .ok_or("Mensaje Raft sin ID")?
                    .into(),
            );
        }
        serde_json::to_string(&cursor).map_err(|e| e.to_string())
    }
    fn fetch(&self, encoded: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let room = self.room(encoded)?;
        let mut cursor: Cursor = serde_json::from_str(after)
            .map_err(|_| "Cursor Raft inválido; vuelve a vincular el contacto".to_string())?;
        if cursor.seen.len() > MAX_HISTORY * 2 {
            return Err(
                "El cursor seguro de Raft alcanzó su límite; vuelve a vincular el contacto".into(),
            );
        }
        let mut out = Vec::new();
        for message in self.history(&room)? {
            let id = message["id"]
                .as_str()
                .or_else(|| message["message_id"].as_str())
                .filter(|s| !s.is_empty())
                .ok_or("Mensaje Raft sin ID")?;
            if !cursor.seen.insert(id.into()) {
                continue;
            }
            let sender = message["senderName"]
                .as_str()
                .or_else(|| message["sender_name"].as_str());
            let kind = message["senderType"]
                .as_str()
                .or_else(|| message["sender_type"].as_str());
            if sender != Some(&room.name)
                || kind != Some(&room.kind)
                || message["channel_type"].as_str() != Some("dm")
                || !message["external_message"].is_null()
            {
                continue;
            }
            let mut text = message["content"].as_str().unwrap_or("").to_string();
            if message["attachments"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
            {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(
                    "[Adjunto no disponible: esta conexión de Maquina solo admite texto.]",
                );
            }
            if !text.trim().is_empty() {
                out.push(DmMsg {
                    id: serde_json::to_string(&cursor).map_err(|e| e.to_string())?,
                    author: room.user.clone(),
                    text,
                    files: Vec::new(),
                });
            }
        }
        Ok(out)
    }
    fn send(&self, encoded: &str, text: &str) -> Result<(), String> {
        if text.trim().is_empty() {
            return Ok(());
        }
        let room = self.room(encoded)?;
        self.history(&room)?;
        self.post(&room.target, text)
    }
    fn send_file(&self, _: &str, _: &Path, _: &str) -> Result<(), String> {
        Err(FILE_LIMIT.into())
    }
    fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Err(FILE_LIMIT.into())
    }
}
