//! Persistent bot creation from an explicitly user-started conversation.
use super::store::{Profile, DEFAULT_TASK_LIMIT};
use super::{parse_caller, Team};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};

fn catalog_avatars() -> BTreeMap<String, (Value, String)> {
    let catalog: Value =
        serde_json::from_str(include_str!("../../../public/marketplace/catalog.json"))
            .unwrap_or(Value::Null);
    catalog["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| entry["kind"] == "agent" && entry["avatar"]["kind"] == "oba")
        .filter_map(|entry| {
            Some((
                entry["avatar"]["id"].as_str()?.to_string(),
                (
                    entry["avatar"].clone(),
                    entry["avatarReason"].as_str().unwrap_or("").to_string(),
                ),
            ))
        })
        .collect()
}

impl Team {
    pub(super) fn tool_list_bot_avatars(&self) -> Result<String, String> {
        Ok(serde_json::to_string(
            &catalog_avatars()
                .iter()
                .map(|(id, (_, usage))| json!({"id":id,"usage":usage}))
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?)
    }

    pub(super) fn tool_create_agent(
        self: &Arc<Self>,
        caller: &str,
        args: &Value,
    ) -> Result<String, String> {
        self.person_asked(caller)?;
        let object = args
            .as_object()
            .ok_or("Los datos del bot deben ser un objeto")?;
        let allowed = [
            "name",
            "title",
            "description",
            "instructions",
            "avatar_id",
            "avatar_color",
        ];
        if object.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err("La creación admite nombre, cometido, instrucciones y avatar; no permite sobrescribir bots ni ampliar permisos".into());
        }
        let field = |key: &str, max: usize, required: bool| -> Result<String, String> {
            match args.get(key) {
                None if !required => Ok(String::new()),
                Some(Value::String(value))
                    if value.trim().chars().count() <= max
                        && (!required || !value.trim().is_empty()) =>
                {
                    Ok(value.trim().into())
                }
                _ => Err(format!(
                    "{key}: escribe un texto{} de hasta {max} caracteres",
                    if required { " no vacío" } else { "" }
                )),
            }
        };
        let name = field("name", 60, true)?;
        let instructions = field("instructions", 20_000, true)?;
        let title = field("title", 120, false)?;
        let description = field("description", 1000, false)?;
        let avatar_id = field("avatar_id", 80, false)?;
        let color = field("avatar_color", 7, false)?;
        if !color.is_empty()
            && (color.len() != 7
                || !color.starts_with('#')
                || !color[1..].bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err("avatar_color debe ser un color hexadecimal como #8bc9d2".into());
        }
        let (agent, _) = parse_caller(caller);
        let parent = {
            let data = self.data.lock();
            if data
                .profiles
                .iter()
                .any(|profile| profile.name.eq_ignore_ascii_case(&name))
            {
                return Err(
                    "Ya existe un bot con ese nombre; elige otro para crear un compañero distinto"
                        .into(),
                );
            }
            data.profiles
                .iter()
                .find(|profile| profile.id == agent)
                .cloned()
                .ok_or("El bot que solicita la creación ya no existe")?
        };
        let mut avatar = if avatar_id.is_empty() {
            parent.avatar.clone().unwrap_or(
                json!({"kind":"oba","id":"brain","color":"#90c7af","eyeColor":"#151515"}),
            )
        } else {
            catalog_avatars()
                .remove(&avatar_id)
                .map(|(avatar, _)| avatar)
                .ok_or("Ese avatar no está disponible; consulta list_bot_avatars")?
        };
        if !color.is_empty() {
            avatar["color"] = Value::String(color);
        }
        let saved = self.save(Profile {
            name,
            title,
            description,
            instructions,
            connection: parent.connection,
            cli: parent.cli,
            provider: parent.provider,
            model: parent.model,
            effort: parent.effort,
            endpoint: parent.endpoint,
            custom_command: parent.custom_command,
            avatar: Some(avatar),
            permission: "ask".into(),
            computer_use: false,
            task_limit: DEFAULT_TASK_LIMIT,
            ..Profile::default()
        })?;
        let profile = saved.profile;
        Ok(json!({"created":true,"id":profile.id,"name":profile.name,"title":profile.title,"connection":profile.connection,"cli":profile.cli,"provider":profile.provider,"model":profile.model,"permission":profile.permission,"avatar":profile.avatar,"started":false}).to_string())
    }

    pub(super) fn agent_creation_tool_defs() -> Vec<Value> {
        vec![
            json!({"name":"list_bot_avatars","description":"Lists existing Maquina avatars and their uses. Choose a relevant id when the user asks you to create a permanent bot.","inputSchema":{"type":"object","properties":{},"additionalProperties":false}}),
            json!({"name":"create_agent","description":"Creates and saves a permanent bot in Maquina ONLY when the user directly asks you to create one in this conversation. Supply useful standing instructions: mission, procedure, deliverables and checks. Inherits your connection and model; starts with ask permissions, no computer access, no private MCP connections or memories. Returns the actual new bot id. Does not start work automatically. Not available from routines, teammates or channel assignments. Use team_send separately only if the user also requested work from the new bot.","inputSchema":{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":60},"title":{"type":"string","maxLength":120},"description":{"type":"string","maxLength":1000},"instructions":{"type":"string","minLength":1,"maxLength":20000},"avatar_id":{"type":"string","description":"Existing id returned by list_bot_avatars; defaults to your avatar."},"avatar_color":{"type":"string","pattern":"^#[0-9a-fA-F]{6}$"}},"required":["name","instructions"],"additionalProperties":false}}),
        ]
    }
}
