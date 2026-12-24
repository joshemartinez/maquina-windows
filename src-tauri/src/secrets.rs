//! Passwords of saved SSH connections. They go to the Windows Credential Manager (never to a file of ours or to
//! localStorage), keyed by the connection id.

const SERVICE: &str = "dev.maquina.workspace.ssh";

fn entry(id: &str) -> Result<keyring::Entry, String> {
    let ok = !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !ok {
        return Err("Identificador de conexión no válido".to_string());
    }
    keyring::Entry::new(SERVICE, id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ssh_secret_set(id: String, secret: String) -> Result<(), String> {
    // the Windows credential store is a COM service: it can block, so keep it off the async workers
    tauri::async_runtime::spawn_blocking(move || entry(&id)?.set_password(&secret).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ssh_secret_get(id: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || match entry(&id)?.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ssh_secret_delete(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || match entry(&id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_restricted() {
        assert!(entry("").is_err());
        assert!(entry("a b").is_err());
        assert!(entry("../x").is_err());
        assert!(entry("2d366d4a-9668-4849-8d0b-d379fa0a75a7").is_ok());
    }

    /// Touches the real credential store, so it only runs on demand.
    #[test]
    #[ignore]
    fn roundtrip_in_credential_manager() {
        let id = "maquina-test-secret";
        let e = entry(id).unwrap();
        e.set_password("p4ss w0rd").unwrap();
        assert_eq!(e.get_password().unwrap(), "p4ss w0rd");
        e.delete_credential().unwrap();
        assert!(matches!(e.get_password(), Err(keyring::Error::NoEntry)));
    }
}
