use serde::{Deserialize, Serialize};
use std::{collections::HashMap, ffi::OsString, io::Read, path::{Path, PathBuf}, process::{Command, Stdio}, sync::{atomic::{AtomicBool, Ordering}, OnceLock}, time::{Duration, Instant}};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallMethod { pub manager: String, pub package: String, pub platforms: Vec<String>, #[serde(default)] pub python: Option<String> }
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliTool {
    pub id: String, pub name: String, pub command: String, pub description: String,
    #[serde(default)] pub docs_url: String, #[serde(default)] pub icon: String,
    #[serde(default)] pub methods: Vec<InstallMethod>, #[serde(default)] pub package_aliases: Vec<String>,
    #[serde(default)] pub note: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub id: String, pub installed: bool, pub path: String, pub version: String,
    pub manager: Option<String>, pub package: Option<String>, pub available_managers: Vec<String>, pub note: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationResult { pub id: String, pub action: String, pub manager: String, pub package: String, pub success: bool, pub exit_code: Option<i32>, pub output: String }
pub fn catalog() -> &'static Vec<CliTool> {
    static CATALOG: OnceLock<Vec<CliTool>> = OnceLock::new();
    CATALOG.get_or_init(|| serde_json::from_str(include_str!("../../src/data/cliCatalog.json")).expect("bundled CLI catalog"))
}
fn platform() -> &'static str { if cfg!(windows) { "windows" } else if cfg!(target_os="macos") { "macos" } else { "linux" } }
fn home() -> PathBuf { std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_default() }
fn hidden(command: &mut Command) {
    #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
    #[cfg(unix)] { use std::os::unix::process::CommandExt; command.process_group(0); }
    command.stdin(Stdio::null());
}
fn read_bounded(mut stream: impl Read) -> String {
    let mut saved = Vec::new(); let mut chunk = [0u8;8192];
    while let Ok(count) = stream.read(&mut chunk) { if count == 0 { break; } let room = 131072usize.saturating_sub(saved.len()); saved.extend_from_slice(&chunk[..count.min(room)]); }
    String::from_utf8_lossy(&saved).into_owned()
}
fn run(mut command: Command, timeout: Duration) -> Result<(Option<i32>, String), String> {
    hidden(&mut command); command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| format!("No se pudo ejecutar el gestor: {e}"))?;
    let pid = child.id();
    let stdout = child.stdout.take().unwrap(); let stderr = child.stderr.take().unwrap();
    let out = std::thread::spawn(move || read_bounded(stdout)); let err = std::thread::spawn(move || read_bounded(stderr));
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? { break status; }
        if start.elapsed() > timeout {
            // Only the process tree created for this operation is terminated.
            #[cfg(windows)] { let mut kill = Command::new("taskkill.exe"); kill.args(["/PID", &pid.to_string(), "/T", "/F"]); hidden(&mut kill); let _ = kill.status(); }
            #[cfg(unix)] { let mut kill = Command::new("kill"); kill.args(["-KILL", "--", &format!("-{pid}")]); let _ = kill.status(); }
            let _ = child.kill(); let _ = child.wait();
            let output = format!("{}\n{}", out.join().unwrap_or_default(), err.join().unwrap_or_default());
            return Err(format!("El gestor agotó el tiempo de espera.\n{output}"));
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    Ok((status.code(), format!("{}\n{}", out.join().unwrap_or_default(), err.join().unwrap_or_default()).trim().to_string()))
}

fn expand_windows_vars(raw: &str) -> String {
    static PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern = PATTERN.get_or_init(|| regex::Regex::new(r"%([^%]+)%").unwrap());
    let mut value = raw.to_string();
    for found in pattern.captures_iter(raw) { if let Ok(replacement) = std::env::var(&found[1]) { value = value.replace(&found[0], &replacement); } }
    value
}
fn search_dirs() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    #[cfg(windows)] for key in [r"HKCU\Environment", r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment"] {
        let mut cmd = Command::new("reg.exe"); cmd.args(["query", key, "/v", "Path"]);
        if let Ok((Some(0), output)) = run(cmd, Duration::from_secs(3)) {
            for line in output.lines() { for marker in ["REG_EXPAND_SZ", "REG_SZ"] { if let Some((_, value)) = line.split_once(marker) { paths.extend(expand_windows_vars(value.trim()).split(';').filter(|v| !v.is_empty()).map(PathBuf::from)); } } }
        }
    }
    let user = home();
    paths.extend([user.join(".local/bin"), user.join(".cargo/bin"), user.join(".lmstudio/bin"), user.join(".npm-global/bin"), user.join(".opencode/bin"), user.join(".antigravity/antigravity/bin")]);
    if let Some(app) = std::env::var_os("APPDATA") { paths.push(PathBuf::from(app).join("npm")); }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let local = PathBuf::from(local); paths.extend([local.join("Microsoft/WinGet/Links"), local.join("Microsoft/WindowsApps"), local.join("Programs/Antigravity/bin"), local.join("Programs/LM Studio/resources/app/.webpack/lms")]);
        if let Ok(entries) = std::fs::read_dir(local.join("Programs/Python")) { paths.extend(entries.flatten().map(|e| e.path().join("Scripts"))); }
    }
    let mut seen = std::collections::HashSet::new(); paths.retain(|p| seen.insert(p.to_string_lossy().to_lowercase())); paths
}
fn resolve(binary: &str, paths: &[PathBuf]) -> Option<PathBuf> {
    let supplied = Path::new(binary);
    if supplied.is_absolute() { return supplied.is_file().then(|| supplied.to_path_buf()); }
    if binary.is_empty() || !binary.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.+".contains(&c)) { return None; }
    let suffixes: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat", ""] } else { &[""] };
    for directory in paths { for suffix in suffixes { let path = directory.join(format!("{binary}{suffix}")); if path.is_file() {
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; if std::fs::metadata(&path).map(|m| m.permissions().mode() & 0o111 == 0).unwrap_or(true) { continue; } }
        return Some(path);
    } } }
    None
}

fn valid_package(manager: &str, package: &str) -> bool {
    if package.len() > 200 || package.contains("..") || package.starts_with('-') { return false; }
    static PATTERNS: std::sync::OnceLock<[regex::Regex; 3]> = std::sync::OnceLock::new();
    let [npm, brew, plain] = PATTERNS.get_or_init(|| [
        regex::Regex::new(r"^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$").unwrap(),
        regex::Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:/[a-zA-Z0-9][a-zA-Z0-9._-]*){0,2}$").unwrap(),
        regex::Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$").unwrap(),
    ]);
    let pattern = match manager { "npm" => npm, "brew" => brew, "uv"|"pipx"|"winget" => plain, _ => return false };
    pattern.is_match(package)
}
fn validate_custom(tool: &CliTool) -> Result<(), String> {
    if !tool.id.starts_with("custom-cli-") || tool.id.len() > 100 || !tool.id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-') || tool.name.trim().is_empty() || tool.name.len() > 100 || tool.command.len() > 1000 || (!Path::new(&tool.command).is_absolute() && !tool.command.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.+".contains(&c))) || tool.command.is_empty() { return Err("Nombre o ejecutable de herramienta inválido".into()); }
    for method in &tool.methods { if !valid_package(&method.manager, &method.package) || method.python.as_deref().is_some_and(|v| v != "3.12") { return Err("Gestor o paquete inválido: usa un nombre de paquete, sin comandos de shell".into()); } }
    Ok(())
}
fn tools(custom: &[CliTool]) -> Result<Vec<CliTool>, String> {
    if custom.len() > 100 { return Err("Demasiadas herramientas personalizadas".into()); }
    let mut result = catalog().clone(); let mut ids: std::collections::HashSet<String> = result.iter().map(|tool| tool.id.clone()).collect();
    for tool in custom { validate_custom(tool)?; if !ids.insert(tool.id.clone()) { return Err("ID de herramienta duplicado".into()); } result.push(tool.clone()); }
    Ok(result)
}

#[derive(Clone)]
struct Environment { paths: Vec<PathBuf>, managers: HashMap<String, PathBuf>, npm_roots: Vec<PathBuf>, winget: String, brew: String }

/// One shared cache for the environment: `cached()` reads it, `invalidate()` clears it.
static ENV_CACHE: std::sync::Mutex<Option<(Environment, std::time::Instant)>> = std::sync::Mutex::new(None);

impl Environment {
    fn load() -> Self {
        let paths = search_dirs();
        let managers = ["npm", "uv", "pipx", "winget", "brew"].into_iter().filter_map(|name| resolve(name, &paths).map(|p| (name.to_string(), p))).collect();
        let mut env = Self { paths, managers, npm_roots: Vec::new(), winget: String::new(), brew: String::new() };
        if let Ok(mut cmd) = env.command("npm") { cmd.args(["root", "--global"]); if let Ok((Some(0), output)) = run(cmd, Duration::from_secs(8)) { env.npm_roots.extend(output.lines().map(str::trim).filter(|v| Path::new(v).is_absolute()).map(PathBuf::from)); } }
        if let Some(app) = std::env::var_os("APPDATA") { env.npm_roots.push(PathBuf::from(app).join("npm/node_modules")); }
        if let Ok(mut cmd) = env.command("winget") { cmd.args(["list", "--accept-source-agreements", "--disable-interactivity"]); if let Ok((Some(0), output)) = run(cmd, Duration::from_secs(18)) { env.winget = output; } }
        if let Ok(mut cmd) = env.command("brew") { cmd.args(["list", "--versions"]); if let Ok((Some(0), output)) = run(cmd, Duration::from_secs(8)) { env.brew = output; } }
        env
    }

    /// Loading the environment shells out to reg.exe, npm, winget and brew (seconds each), so the
    /// result is kept for a short while: opening Settings repeatedly no longer re-runs everything.
    fn cached() -> Self {
        let mut slot = ENV_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((env, at)) = slot.as_ref() {
            if at.elapsed().as_secs() < 60 {
                return env.clone();
            }
        }
        let env = Self::load();
        *slot = Some((env.clone(), std::time::Instant::now()));
        env
    }

    /// Drops the cached environment so the next detect sees fresh installs and removals.
    fn invalidate() {
        *ENV_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
    fn command(&self, manager: &str) -> Result<Command, String> {
        let path = self.managers.get(manager).ok_or_else(|| format!("No se encontró {manager}. Instálalo y vuelve a detectar las herramientas."))?;
        let mut command = if manager == "npm" && cfg!(windows) {
            let folder = path.parent().ok_or("Ruta de npm inválida")?;
            let cli = folder.join("node_modules/npm/bin/npm-cli.js");
            if !cli.is_file() { return Err("No se encontró npm-cli.js junto al ejecutable de npm".into()); }
            let node = resolve("node", &self.paths).ok_or("No se encontró Node.js")?;
            let mut command = Command::new(node); command.arg(cli); command
        } else { Command::new(path) };
        let joined: OsString = std::env::join_paths(&self.paths).map_err(|e| e.to_string())?;
        command.env("PATH", joined).env("CI", "1").env("NO_COLOR", "1").env("NPM_CONFIG_UPDATE_NOTIFIER", "false");
        Ok(command)
    }
    fn status(&self, tool: &CliTool) -> CliStatus {
        let binary = resolve(&tool.command, &self.paths);
        let mut status = CliStatus { id: tool.id.clone(), installed: binary.is_some(), path: binary.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(), version: String::new(), manager: None, package: None, available_managers: tool.methods.iter().filter(|m| m.platforms.iter().any(|p| p == platform()) && self.managers.contains_key(&m.manager)).map(|m| m.manager.clone()).collect(), note: tool.note.clone() };
        if !tool.methods.is_empty() && !tool.methods.iter().any(|m|m.platforms.iter().any(|p|p==platform())) { status.note="La instalación automática no está disponible en este sistema. Consulta la guía oficial.".into(); }
        for method in &tool.methods {
            if !method.platforms.iter().any(|p| p == platform()) { continue; }
            let packages: Vec<&str> = std::iter::once(method.package.as_str()).chain(if method.manager == "npm" { tool.package_aliases.iter().map(String::as_str).collect::<Vec<_>>() } else { Vec::new() }).collect();
            for package in packages {
                let mut version = None;
                match method.manager.as_str() {
                    "npm" => for root in &self.npm_roots {
                        let package_dir = root.join(package);
                        let owned = binary.as_ref().map(|b| {
                            if b.canonicalize().ok().zip(package_dir.canonicalize().ok()).is_some_and(|(bin, dir)| bin.starts_with(dir)) { return true; }
                            // Several package names can export the same command (e.g.
                            // OpenCode v1/v2). Read npm's shim before choosing its owner.
                            if cfg!(windows) && [Some("cmd"),Some("bat")].contains(&b.extension().and_then(|v|v.to_str())) {
                                return std::fs::read_to_string(b).ok().is_some_and(|shim| shim.replace('\\',"/").contains(&format!("node_modules/{package}/")));
                            }
                            false
                        }).unwrap_or(true);
                        if owned { if let Ok(text) = std::fs::read_to_string(package_dir.join("package.json")) { if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) { if json["name"] == package { version = Some(json["version"].as_str().unwrap_or("").to_string()); break; } } } }
                    },
                    "uv" | "pipx" => {
                        let user = home();
                        let mut roots = if method.manager == "uv" { vec![user.join(".local/share/uv/tools"), user.join("AppData/Roaming/uv/tools")] } else { vec![user.join(".local/share/pipx/venvs"), user.join("pipx/venvs"), user.join("AppData/Local/pipx/pipx/venvs")] };
                        if let Some(root) = std::env::var_os(if method.manager == "uv" { "UV_TOOL_DIR" } else { "PIPX_HOME" }) { let root=PathBuf::from(root); roots.push(if method.manager == "pipx" { root.join("venvs") } else { root }); }
                        let receipt = if method.manager == "uv" { "uv-receipt.toml" } else { "pipx_metadata.json" };
                        for root in roots { if root.join(package).join(receipt).is_file() {
                            let owned = binary.as_ref().map(|bin| bin.parent() == Some(user.join(".local/bin").as_path()) || bin.canonicalize().ok().is_some_and(|p| p.starts_with(&root))).unwrap_or(true);
                            if owned { version = Some(String::new()); break; }
                        } }
                    },
                    "winget" => { if let Some(line) = self.winget.lines().find(|line| line.split_whitespace().any(|word| word == package)) { let columns: Vec<_> = line.split_whitespace().collect(); version = columns.iter().position(|word| *word == package).and_then(|i| columns.get(i+1)).map(|v| v.to_string()); } },
                    "brew" => { if let Some(line) = self.brew.lines().find(|line| line.split_whitespace().next() == Some(package.rsplit('/').next().unwrap_or(package))) { version = Some(line.split_whitespace().nth(1).unwrap_or("").to_string()); } },
                    _ => {},
                }
                if let Some(version) = version { status.installed = true; status.manager = Some(method.manager.clone()); status.package = Some(package.into()); status.version = version; return status; }
            }
        }
        if status.installed && status.manager.is_none() { status.note = "Detectada fuera de los gestores del catálogo. Consulta su guía para mantener esa instalación.".into(); }
        status
    }
}

fn arguments(method: &InstallMethod, package: &str, action: &str) -> Result<Vec<String>, String> {
    if !valid_package(&method.manager, package) || !["install", "update", "uninstall"].contains(&action) { return Err("Acción o paquete no válido".into()); }
    let values: Vec<String> = match (method.manager.as_str(), action) {
        ("npm", "install"|"update") => vec!["install".into(), "--global".into(), format!("{package}@latest")],
        ("npm", "uninstall") => vec!["uninstall".into(), "--global".into(), package.into()],
        ("uv", "install") => { let mut v = vec!["tool".into(), "install".into()]; if let Some(python) = &method.python { v.extend(["--python".into(), python.clone()]); } v.extend(["--".into(), package.into()]); v },
        ("uv", "update") => vec!["tool".into(), "upgrade".into(), "--".into(), package.into()],
        ("uv", "uninstall") => vec!["tool".into(), "uninstall".into(), "--".into(), package.into()],
        ("pipx", "install") => vec!["install".into(), package.into()], ("pipx", "update") => vec!["upgrade".into(), package.into()], ("pipx", "uninstall") => vec!["uninstall".into(), package.into()],
        ("winget", _) => { let mut v: Vec<String> = vec![if action=="update" {"upgrade"} else {action}.into(), "--id".into(), package.into(), "--exact".into(), "--disable-interactivity".into()]; if action != "uninstall" { v.extend(["--accept-package-agreements".into(), "--accept-source-agreements".into()]); } v },
        ("brew", _) => vec![if action=="update" { "upgrade" } else {action}.into(), package.into()],
        _ => return Err("Gestor no soportado".into()),
    };
    Ok(values)
}

pub fn detect_sync(custom: &[CliTool]) -> Result<Vec<CliStatus>, String> {
    let tools = tools(custom)?; let env = Environment::cached(); Ok(tools.iter().map(|tool| env.status(tool)).collect())
}
#[tauri::command]
pub async fn cli_tools_detect(custom: Option<Vec<CliTool>>) -> Result<Vec<CliStatus>, String> {
    tauri::async_runtime::spawn_blocking(move || detect_sync(&custom.unwrap_or_default())).await.map_err(|e| e.to_string())?
}
static BUSY: AtomicBool = AtomicBool::new(false);
struct OperationGuard;
impl Drop for OperationGuard { fn drop(&mut self) { BUSY.store(false, Ordering::Release); } }

#[tauri::command]
pub async fn cli_tool_manage(id: String, action: String, manager: Option<String>, custom: Option<CliTool>) -> Result<OperationResult, String> {
    if BUSY.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed).is_err() { return Err("Hay otra operación de herramientas en curso".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = OperationGuard;
        let own = custom.into_iter().collect::<Vec<_>>(); let tools = tools(&own)?;
        let tool = tools.iter().find(|tool| tool.id == id).ok_or("Herramienta desconocida")?;
        let env = Environment::cached(); let state = env.status(tool);
        if action == "install" && state.installed { return Err("La herramienta ya está instalada; usa Actualizar".into()); }
        let selected = if action == "install" { manager.or_else(|| state.available_managers.first().cloned()) } else { state.manager.clone() }.ok_or("No hay un gestor disponible para esta instalación. Consulta la guía oficial o instala el gestor indicado.")?;
        let method = tool.methods.iter().find(|m| m.manager == selected && m.platforms.iter().any(|p| p == platform())).ok_or("Método no disponible en este sistema")?;
        if action != "install" && !state.installed { return Err("La herramienta no está instalada".into()); }
        let package = if action == "install" { method.package.clone() } else { state.package.clone().ok_or("No se pudo identificar el paquete instalado")? };
        let args = arguments(method, &package, &action)?; let mut command = env.command(&selected)?; command.args(args);
        let (exit_code, output) = run(command, Duration::from_secs(900))?;
        // the tool may now be installed, updated or gone: the next detect must not serve the stale cache
        Environment::invalidate();
        Ok(OperationResult { id, action, manager: selected, package, success: exit_code == Some(0), exit_code, output })
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn method(manager: &str) -> InstallMethod { InstallMethod { manager:manager.into(),package:"tool".into(),platforms:vec![platform().into()],python:None } }
    #[test] fn package_actions_have_exact_arguments() {
        assert_eq!(arguments(&method("npm"),"@openai/codex","update").unwrap(), vec!["install","--global","@openai/codex@latest"]);
        assert_eq!(arguments(&method("uv"),"mistral-vibe","uninstall").unwrap(), vec!["tool","uninstall","--","mistral-vibe"]);
        assert_eq!(arguments(&method("pipx"),"aider-chat","update").unwrap(), vec!["upgrade","aider-chat"]);
        assert_eq!(arguments(&method("brew"),"block-goose-cli","uninstall").unwrap(), vec!["uninstall","block-goose-cli"]);
    }
    #[test] fn packages_cannot_inject_commands_or_options() {
        for package in ["--help", "@scope/../other", "x;calc", "x\nother", "$(id)", "a b", "https://untrusted/script"] { assert!(arguments(&method("npm"),package,"install").is_err(),"{package}"); }
        assert!(arguments(&method("npm"),"valid","remove-all").is_err());
    }
    #[test] fn path_detection_preserves_spaces_and_never_runs_the_binary() {
        let dir = std::env::temp_dir().join(format!("maquina CLI probe {}", uuid::Uuid::new_v4())); std::fs::create_dir(&dir).unwrap();
        let executable = dir.join(if cfg!(windows) {"codex.cmd"} else {"codex"}); std::fs::write(&executable,"must never run").unwrap();
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&executable,std::fs::Permissions::from_mode(0o700)).unwrap(); }
        assert_eq!(resolve("codex", &[dir.clone()]),Some(executable.clone()));
        assert!(resolve("codex;calc", &[dir.clone()]).is_none());
        std::fs::remove_file(executable).unwrap(); std::fs::remove_dir(dir).unwrap();
    }
    #[test] fn catalog_is_valid_and_has_no_duplicate_tool_ids() {
        let ids: std::collections::HashSet<_> = catalog().iter().map(|tool| &tool.id).collect(); assert_eq!(ids.len(),catalog().len()); assert!(catalog().len()>20);
        for tool in catalog() { for method in &tool.methods { assert!(valid_package(&method.manager,&method.package),"{}",tool.id); } }
    }
    #[test] fn fake_npm_lifecycle_detects_ownership_and_updates_without_touching_real_tools() {
        let real_paths = search_dirs(); let node = resolve("node", &real_paths).expect("Node.js is required by the application tests");
        let root = std::env::temp_dir().join(format!("maquina CLI lifecycle {}",uuid::Uuid::new_v4()));
        let bin = root.join("bin"); let npm_root = bin.join("node_modules"); let cli = npm_root.join("npm/bin/npm-cli.js");
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        let script = r#"#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(process.env.MAQUINA_CLI_TEST_ROOT),bin=path.join(root,'bin'),modules=path.join(bin,'node_modules');
const args=process.argv.slice(2),action=args[0],command='maquina-cli-fixture';
if(action==='root'){console.log(modules);process.exit(0)}
const pkg=args[2].replace(/@latest$/,''),dir=path.resolve(modules,pkg),target=path.join(bin,process.platform==='win32'?command+'.cmd':command);
if(!dir.startsWith(modules+path.sep))throw new Error('Fixture path escaped its root');
if(action==='install'){
 const version=fs.existsSync(path.join(dir,'package.json'))?'2.0.0':'1.0.0';fs.mkdirSync(path.join(dir,'bin'),{recursive:true});
 fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:pkg,version}));fs.writeFileSync(path.join(dir,'bin',command),'must never run');
 if(process.platform==='win32')fs.writeFileSync(target,'@rem npm shim: '+path.join('node_modules',pkg,'bin',command));else if(!fs.existsSync(target))fs.symlinkSync(path.join(dir,'bin',command),target);
 if(process.platform!=='win32')fs.chmodSync(path.join(dir,'bin',command),0o700);
 console.log('fixture '+version);
}else if(action==='uninstall'){fs.unlinkSync(target);fs.rmSync(dir,{recursive:true,force:true});console.log('fixture removed')}
else process.exit(7);
"#;
        std::fs::write(&cli,script).unwrap();
        let npm = if cfg!(windows) { bin.join("npm.cmd") } else { bin.join("npm") };
        std::fs::write(&npm,script).unwrap();
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&npm,std::fs::Permissions::from_mode(0o700)).unwrap(); }
        let mut paths=vec![bin.clone(),node.parent().unwrap().to_path_buf()]; paths.extend(real_paths);
        let env=Environment {paths,managers:HashMap::from([("npm".into(),npm)]),npm_roots:vec![npm_root],winget:String::new(),brew:String::new()};
        let mut tool=catalog().iter().find(|t|t.id=="codex").unwrap().clone();tool.command="maquina-cli-fixture".into();
        assert!(!env.status(&tool).installed);
        let method=&tool.methods[0];
        for (action,version) in [("install","1.0.0"),("update","2.0.0"),("uninstall","")] {
            let mut command=env.command("npm").unwrap();command.env("MAQUINA_CLI_TEST_ROOT",&root).args(arguments(method,&method.package,action).unwrap());
            let (code,output)=run(command,Duration::from_secs(10)).unwrap();assert_eq!(code,Some(0),"{output}");
            let state=env.status(&tool);
            if action=="uninstall" { assert!(!state.installed); } else { assert!(state.installed);assert_eq!(state.manager.as_deref(),Some("npm"));assert_eq!(state.version,version);assert!(state.path.contains("maquina CLI lifecycle")); }
        }
        let resolved=root.canonicalize().unwrap();assert!(resolved.starts_with(std::env::temp_dir().canonicalize().unwrap()));assert!(resolved.file_name().unwrap().to_string_lossy().starts_with("maquina CLI lifecycle "));
        std::fs::remove_dir_all(resolved).unwrap();
    }
    #[test]
    #[ignore = "explicit read-only smoke test of the user's installed package managers"]
    fn native_detection_smoke() {
        let statuses=detect_sync(&[]).unwrap();assert_eq!(statuses.len(),catalog().len());
        for status in statuses.iter().filter(|status|status.installed) { println!("{} installed; manager={}; path={}",status.id,status.manager.as_deref().unwrap_or("external"),status.path); }
    }
}
