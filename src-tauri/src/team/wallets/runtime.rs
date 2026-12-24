//! Executes the pinned, official provider CLIs. OAuth records are sealed in the OS credential
//! store between calls; temporary handoff files inherit a private directory's ACL, never a bot workspace.
use super::WalletPort;
use crate::cli_chat::{hide, kill_tree, resolve};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const SERVICE: &str = "dev.maquina.wallets";
const LINK: &str = "@stripe/link-cli@1.5.1";
const SHOP: &str = "@shopify/shop@1.3.0";
pub(super) struct NativeWalletPort;

fn key(root: &Path, provider: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    root.hash(&mut h);
    format!("{:x}-{provider}", h.finish())
}
fn entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, name)
        .map_err(|_| "No se pudo abrir el almacén seguro del sistema".into())
}
fn read_entry(name: &str) -> Result<Option<String>, String> {
    match entry(name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("No se pudo leer la autorización del almacén seguro".into()),
    }
}
fn remove_entry(name: &str) {
    if let Ok(e) = entry(name) {
        let _ = e.delete_credential();
    }
}
fn manifest(root: &Path, provider: &str) -> Result<Option<Value>, String> {
    read_entry(&key(root, provider))?
        .map(|raw| {
            serde_json::from_str(&raw).map_err(|_| {
                "La autorización guardada está dañada; vuelve a conectar la cuenta".into()
            })
        })
        .transpose()
}
fn load_auth(root: &Path, provider: &str) -> Result<Option<Vec<u8>>, String> {
    let Some(m) = manifest(root, provider)? else {
        return Ok(None);
    };
    let generation = m["generation"]
        .as_str()
        .ok_or("Autorización guardada incompleta")?;
    let parts = m["parts"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 128)
        .ok_or("Autorización guardada incompleta")?;
    let mut raw = String::new();
    for i in 0..parts {
        raw.push_str(
            &read_entry(&format!("{}-{generation}-{i}", key(root, provider)))?
                .ok_or("Autorización guardada incompleta")?,
        );
    }
    super::super::files::b64_decode(&raw).map(Some)
}
// Chunking keeps even long rotating OAuth records below Windows' per-credential blob limit.
fn save_auth(root: &Path, provider: &str, bytes: Option<&[u8]>) -> Result<(), String> {
    let previous = manifest(root, provider)?;
    let base = key(root, provider);
    if let Some(bytes) = bytes {
        if bytes.len() > 128_000 {
            return Err("La autorización del proveedor supera el límite del almacén seguro".into());
        }
        let raw = super::super::files::b64_encode(bytes);
        let generation = uuid::Uuid::new_v4().simple().to_string();
        let chunks = raw.as_bytes().chunks(1900).collect::<Vec<_>>();
        for (i, chunk) in chunks.iter().enumerate() {
            let result = entry(&format!("{base}-{generation}-{i}"))?
                .set_password(std::str::from_utf8(chunk).unwrap());
            if result.is_err() {
                for n in 0..=i {
                    remove_entry(&format!("{base}-{generation}-{n}"));
                }
                return Err("No se pudo guardar la autorización en el almacén seguro".into());
            }
        }
        if entry(&base)?
            .set_password(&json!({"generation":generation,"parts":chunks.len()}).to_string())
            .is_err()
        {
            for n in 0..chunks.len() {
                remove_entry(&format!("{base}-{generation}-{n}"));
            }
            return Err("No se pudo confirmar la autorización guardada".into());
        }
    } else {
        match entry(&base)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => return Err("No se pudo eliminar la autorización local".into()),
        }
    }
    if let Some(old) = previous {
        if let (Some(g), Some(n)) = (old["generation"].as_str(), old["parts"].as_u64()) {
            for i in 0..n.min(128) {
                remove_entry(&format!("{base}-{g}-{i}"));
            }
        }
    }
    Ok(())
}

struct PrivateDir(PathBuf);
impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
impl PrivateDir {
    fn new(root: &Path) -> Result<Self, String> {
        let dir = Self(
            root.join("wallet-private")
                .join(uuid::Uuid::new_v4().simple().to_string()),
        );
        std::fs::create_dir_all(&dir.0)
            .map_err(|_| "No se pudo crear el espacio privado de autorización")?;
        #[cfg(windows)]
        {
            let mut who = Command::new("whoami.exe");
            hide(&mut who);
            let user = who
                .output()
                .map_err(|_| "No se pudo comprobar el usuario de Windows")?;
            if !user.status.success() {
                return Err("No se pudo comprobar el usuario de Windows".into());
            }
            let user = String::from_utf8_lossy(&user.stdout).trim().to_string();
            if user.is_empty() {
                return Err("No se pudo comprobar el usuario de Windows".into());
            }
            let mut acl = Command::new("icacls.exe");
            hide(&mut acl);
            let out = acl
                .arg(&dir.0)
                .args(["/inheritance:r", "/grant:r", &format!("{user}:(OI)(CI)F")])
                .output()
                .map_err(|_| "No se pudieron proteger los archivos temporales")?;
            if !out.status.success() {
                return Err("No se pudieron proteger los archivos temporales".into());
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "No se pudieron proteger los archivos temporales")?;
        }
        Ok(dir)
    }
}

fn execute(
    mut cmd: Command,
    input: Option<&Value>,
    seconds: u64,
) -> Result<(bool, Vec<u8>), String> {
    hide(&mut cmd);
    cmd.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|_| "No se pudo iniciar el conector de pagos")?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.take(2_000_001).read_to_end(&mut out);
        out
    });
    let errors = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stderr.take(64_000).read_to_end(&mut out);
    });
    if let Some(input) = input {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input.to_string().as_bytes());
        }
    }
    let start = Instant::now();
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status.success()),
            Ok(None) if start.elapsed() < Duration::from_secs(seconds) => {
                std::thread::sleep(Duration::from_millis(50))
            }
            _ => {
                kill_tree(child.id());
                let _ = child.wait();
                break Err("El proveedor no respondió a tiempo. El resultado puede ser incierto; consulta el mismo pedido antes de continuar".to_string());
            }
        }
    };
    let out = reader.join().unwrap_or_default();
    let _ = errors.join();
    let success = result?;
    if out.len() > 2_000_000 {
        return Err("La respuesta del proveedor es demasiado extensa".into());
    }
    Ok((success, out))
}

fn node() -> Result<PathBuf, String> {
    resolve("node").ok_or_else(|| {
        "Instala Node.js 22 o posterior para conectar Link y Shop Pay, y vuelve a intentarlo".into()
    })
}
fn npm_script(node: &Path) -> Option<PathBuf> {
    let npm = resolve("npm")?;
    let parent = npm.parent()?;
    [
        parent.join("node_modules/npm/bin/npm-cli.js"),
        node.parent()?.join("node_modules/npm/bin/npm-cli.js"),
        parent.join("../lib/node_modules/npm/bin/npm-cli.js"),
    ]
    .into_iter()
    .find(|p| p.is_file())
}
fn runtime(root: &Path, install: bool) -> Result<(PathBuf, PathBuf), String> {
    let node = node()?;
    let folder = root.join("wallet-tools");
    let mut version = Command::new(&node);
    version.arg("--version");
    let (_, version) = execute(version, None, 5)?;
    if String::from_utf8_lossy(&version)
        .trim()
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0)
        < 22
    {
        return Err("Instala Node.js 22 o posterior para utilizar los conectores de pago".into());
    }
    let valid = || {
        [("@stripe/link-cli", "1.5.1"), ("@shopify/shop", "1.3.0")]
            .iter()
            .all(|(name, version)| {
                std::fs::read(folder.join("node_modules").join(name).join("package.json"))
                    .ok()
                    .and_then(|r| serde_json::from_slice::<Value>(&r).ok())
                    .map(|v| v["version"] == *version)
                    .unwrap_or(false)
            })
    };
    if !valid() {
        if !install {
            return Err("El conector aún no está preparado. Pulsa Conectar en la Bóveda".into());
        }
        let script = npm_script(&node)
            .ok_or("No se encontró npm. Instala Node.js con npm y vuelve a intentarlo")?;
        std::fs::create_dir_all(&folder).map_err(|_| "No se pudo preparar el conector de pagos")?;
        let mut cmd = Command::new(&node);
        cmd.arg(script)
            .args([
                "install",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--save-exact",
                "--registry=https://registry.npmjs.org",
                "--prefix",
            ])
            .arg(&folder)
            .args([LINK, SHOP])
            .current_dir(&folder)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH");
        if !execute(cmd, None, 180)?.0 || !valid() {
            return Err("No se pudieron preparar los conectores oficiales. Comprueba tu conexión y Node.js 22 o posterior".into());
        }
    }
    Ok((node, folder))
}

fn parsed(bytes: &[u8]) -> Result<Value, String> {
    // Link generator commands return a JSON array (or JSONL); the last yield is authoritative.
    let value: Value = serde_json::from_slice(bytes)
        .or_else(|_| {
            String::from_utf8_lossy(bytes)
                .lines()
                .rev()
                .find_map(|s| serde_json::from_str(s).ok())
                .ok_or_else(|| serde_json::from_slice::<Value>(b"!").unwrap_err())
        })
        .map_err(|_| "El proveedor devolvió una respuesta que no se pudo comprobar")?;
    match value {
        Value::Array(mut values) => values
            .pop()
            .ok_or_else(|| "El proveedor devolvió una respuesta vacía".into()),
        value => Ok(value),
    }
}

impl WalletPort for NativeWalletPort {
    fn call(&self, root: &Path, provider: &str, op: &str, args: &Value) -> Result<Value, String> {
        let saved = load_auth(root, provider)?;
        if saved.is_none() && matches!(op, "status" | "poll") {
            return Ok(json!({"authenticated":false}));
        }
        if op == "disconnect" && saved.is_none() {
            return Ok(json!({}));
        }
        let (node, folder) = runtime(root, op == "connect")?;
        let private = PrivateDir::new(root)?;
        let auth = private.0.join("auth.json");
        let card = private.0.join("card.json");
        if let Some(bytes) = saved {
            std::fs::write(&auth, bytes).map_err(|_| "No se pudo abrir la autorización privada")?;
        }
        let mut cmd = Command::new(node);
        cmd.current_dir(&private.0).env("NO_UPDATE_NOTIFIER", "1");
        for (name, _) in std::env::vars_os() {
            let upper = name.to_string_lossy().to_uppercase();
            if upper.starts_with("LINK_")
                || upper.starts_with("SHOP_")
                || matches!(upper.as_str(), "NODE_OPTIONS" | "NODE_PATH")
            {
                cmd.env_remove(name);
            }
        }
        let mut input = None;
        if provider == "link" {
            cmd.arg(folder.join("node_modules/@stripe/link-cli/dist/cli.js"))
                .arg("--auth")
                .arg(&auth)
                .args(["--format", "json"]);
            match op {
                "connect" => {
                    cmd.args([
                        "auth",
                        "login",
                        "--client-name",
                        "Maquina",
                        "--scope",
                        "userinfo:read payment_methods.agentic",
                        "--no-financial-insights",
                    ]);
                }
                "status" | "poll" => {
                    cmd.args(["auth", "status"]);
                }
                "account" => {
                    cmd.args(["user-info", "retrieve"]);
                }
                "disconnect" => {
                    cmd.args(["auth", "logout"]);
                }
                "payment_create" => {
                    cmd.args(["spend-request", "create", "--credential-type", "card"]);
                    for (flag, key) in [
                        ("merchant-name", "merchant"),
                        ("merchant-url", "url"),
                        ("context", "context"),
                        ("currency", "currency"),
                        ("idempotency-key", "key"),
                    ] {
                        cmd.arg(format!("--{flag}={}", args[key].as_str().unwrap_or("")));
                    }
                    cmd.arg(format!("--amount={}", args["amount"]));
                    if args["test"] == true {
                        cmd.arg("--test");
                    }
                }
                "payment_status" | "payment_card" => {
                    cmd.args([
                        "spend-request",
                        "retrieve",
                        args["id"].as_str().unwrap_or(""),
                    ]);
                    if op == "payment_card" {
                        cmd.args(["--include", "card", "--output-file"]).arg(&card);
                    }
                }
                "payment_cancel" => {
                    cmd.args(["spend-request", "cancel", args["id"].as_str().unwrap_or("")]);
                }
                "payment_report" => {
                    cmd.args([
                        "report",
                        "--domain",
                        args["domain"].as_str().unwrap_or(""),
                        "--outcome",
                        if args["success"] == true {
                            "success"
                        } else {
                            "blocked"
                        },
                        "--spend-request-id",
                        args["id"].as_str().unwrap_or(""),
                    ]);
                }
                _ => return Err("Operación de Link no admitida".into()),
            }
        } else {
            cmd.arg(folder.join("node_modules/@shopify/shop/bin/shop.mjs"))
                .env("SHOP_AUTH_FILE", &auth)
                .env("SHOP_AUTH_STORE", "file");
            match op {
                "connect" => {
                    cmd.args([
                        "account",
                        "login",
                        "--wait",
                        "0",
                        "--device-name",
                        "Maquina",
                    ]);
                }
                "poll" => {
                    cmd.args([
                        "account",
                        "login",
                        "--wait",
                        "1",
                        "--device-name",
                        "Maquina",
                    ]);
                }
                "status" | "account" => {
                    cmd.arg("account");
                }
                "disconnect" => {
                    cmd.args(["account", "logout"]);
                }
                "payment_card" => {
                    cmd.args([
                        "spend-request",
                        "get",
                        args["id"].as_str().unwrap_or(""),
                        "--include",
                        "card",
                        "--wait",
                        "0",
                        "--output-file",
                    ])
                    .arg(&card);
                }
                _ => {
                    let (tool, body) = match op {
                        "payment_create" => (
                            "create_spend_request",
                            json!({"spend_request":{"business":{"name":args["merchant"],"url":args["url"]},"currency":args["currency"],"approval_limit":args["amount"],"totals":[{"type":"total","amount":args["amount"]}],"context":{"intent":args["context"]}},"meta":{"idempotency-key":args["key"]}}),
                        ),
                        "payment_status" => ("get_spend_request", json!({"id":args["id"]})),
                        "payment_cancel" => ("cancel_spend_request", json!({"id":args["id"]})),
                        "payment_report" => (
                            "complete_spend_request",
                            json!({"id":args["id"],"result":if args["success"]==true{json!({"status":"success"})}else{json!({"status":"error","failure_code":"merchant_failure","message":"The merchant did not confirm the purchase"})}}),
                        ),
                        s if s.starts_with("shop:") => {
                            (s.trim_start_matches("shop:"), args.clone())
                        }
                        _ => return Err("Operación de Shop Pay no admitida".into()),
                    };
                    cmd.args(["call", tool, "--arguments", "-"]);
                    input = Some(body);
                }
            }
        }
        let result = execute(cmd, input.as_ref(), 90);
        // Persist token rotation and device-code state even when a request failed or timed out.
        let rotated = std::fs::read(&auth).ok();
        save_auth(root, provider, rotated.as_deref())?;
        let (success, bytes) = result?;
        let mut value = parsed(&bytes)?;
        if !success || value["ok"] == false || value.get("error").is_some_and(|v| !v.is_null()) {
            let code = value["error"]["code"]
                .as_str()
                .or(value["code"].as_str())
                .unwrap_or("provider_error");
            let code = code
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                .take(80)
                .collect::<String>();
            return Err(format!("El proveedor no completó la operación ({code}). Revisa la conexión o el mismo pedido; no repitas un pago incierto."));
        }
        if provider == "shop_pay" {
            if let Some(data) = value.get("data") {
                value = data.clone();
            }
        }
        if provider == "link" && matches!(op, "connect" | "status" | "poll") {
            if let Some(auth) = rotated
                .as_ref()
                .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
            {
                let pending = &auth["pendingDeviceAuth"];
                if pending.is_object() && value.is_object() {
                    value["expires_at"] = pending["expires_at"].clone();
                    value["interval"] = pending["interval"].clone();
                }
            }
        }
        if op == "payment_card" && card.is_file() {
            value = serde_json::from_slice(
                &std::fs::read(&card)
                    .map_err(|_| "No se pudo leer la credencial de un solo uso")?,
            )
            .map_err(|_| "La credencial de pago no es válida")?;
        }
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wallet_cli_generator_output_uses_the_last_json_yield() {
        let value = parsed(br#"[{"pending":true,"phrase":"first"},{"authenticated":true,"scope":"payment_methods.agentic"}]"#).unwrap();
        assert_eq!(value["authenticated"], true);
        assert!(value.get("phrase").is_none());
        assert_eq!(
            parsed(b"{\"pending\":true}\n{\"authenticated\":true}\n").unwrap()["authenticated"],
            true
        );
        assert!(parsed(b"[]").is_err());
        assert!(parsed(b"not json").is_err());
    }
}
