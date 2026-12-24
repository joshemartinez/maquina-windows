//! «Inicio con Windows»: the programs that start with the session, read where Windows keeps them (the «Run» keys of
//! the user and of the machine, and the two Startup folders) and switched on or off the way Task Manager does it: a
//! value under «StartupApproved», so nothing is deleted and every change can be undone from Task Manager too.
//! The machine's entries need administrator rights to switch; the user's do not.

use super::logic::{approved_enabled, approved_value, exe_from_command, expand_env};
use serde::Serialize;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StartupEntry {
    /// «location|name», what the window sends back to switch it
    pub id: String,
    /// the value's name or the shortcut's file name
    pub name: String,
    pub command: String,
    /// the program it starts, when it can be told
    pub exe: Option<String>,
    /// "user_run", "machine_run", "machine_run32", "user_folder" or "common_folder"; on Linux "autostart_user" or
    /// "autostart_system"
    pub location: String,
    /// switching it needs administrator rights
    pub machine: bool,
    pub enabled: bool,
}

pub fn split_id(id: &str) -> Option<(&str, &str)> {
    id.split_once('|').filter(|(l, n)| !l.is_empty() && !n.is_empty())
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::path::{Path, PathBuf};
    use windows::core::{HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_SUCCESS};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegEnumValueW, RegGetValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ, KEY_SET_VALUE, KEY_WOW64_64KEY, REG_BINARY, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SZ, REG_VALUE_TYPE, RRF_RT_REG_BINARY,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink, SLGP_RAWPATH};
    use windows::Win32::Storage::FileSystem::WIN32_FIND_DATAW;

    const APPROVED: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved";

    enum Source {
        Key(HKEY, &'static str),
        Folder(PathBuf),
    }

    struct Location {
        id: &'static str,
        machine: bool,
        source: Source,
        approved_root: HKEY,
        approved_key: String,
    }

    fn locations() -> Vec<Location> {
        let mut out = vec![
            Location {
                id: "user_run",
                machine: false,
                source: Source::Key(HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run"),
                approved_root: HKEY_CURRENT_USER,
                approved_key: format!(r"{APPROVED}\Run"),
            },
            Location {
                id: "machine_run",
                machine: true,
                source: Source::Key(HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run"),
                approved_root: HKEY_LOCAL_MACHINE,
                approved_key: format!(r"{APPROVED}\Run"),
            },
            Location {
                id: "machine_run32",
                machine: true,
                source: Source::Key(HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run"),
                approved_root: HKEY_LOCAL_MACHINE,
                approved_key: format!(r"{APPROVED}\Run32"),
            },
        ];
        if let Some(appdata) = env("APPDATA") {
            out.push(Location {
                id: "user_folder",
                machine: false,
                source: Source::Folder(Path::new(&appdata).join(r"Microsoft\Windows\Start Menu\Programs\Startup")),
                approved_root: HKEY_CURRENT_USER,
                approved_key: format!(r"{APPROVED}\StartupFolder"),
            });
        }
        if let Some(data) = env("ProgramData") {
            out.push(Location {
                id: "common_folder",
                machine: true,
                source: Source::Folder(Path::new(&data).join(r"Microsoft\Windows\Start Menu\Programs\StartUp")),
                approved_root: HKEY_LOCAL_MACHINE,
                approved_key: format!(r"{APPROVED}\StartupFolder"),
            });
        }
        out
    }

    struct Key(HKEY);
    impl Drop for Key {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    fn open(root: HKEY, path: &str, access: windows::Win32::System::Registry::REG_SAM_FLAGS) -> Option<Key> {
        let mut key = HKEY::default();
        let status = unsafe { RegOpenKeyExW(root, &HSTRING::from(path), None, access | KEY_WOW64_64KEY, &mut key) };
        (status == ERROR_SUCCESS).then_some(Key(key))
    }

    /// (name, text) of the string values of a key.
    fn string_values(root: HKEY, path: &str) -> Vec<(String, String)> {
        let Some(key) = open(root, path, KEY_READ) else { return Vec::new() };
        let mut out = Vec::new();
        for index in 0..512u32 {
            let mut name = vec![0u16; 512];
            let mut name_len = name.len() as u32;
            let mut kind = 0u32;
            let mut data = vec![0u8; 8192];
            let mut data_len = data.len() as u32;
            let status = unsafe {
                RegEnumValueW(key.0, index, Some(PWSTR(name.as_mut_ptr())), &mut name_len, None, Some(&mut kind), Some(data.as_mut_ptr()), Some(&mut data_len))
            };
            if status != ERROR_SUCCESS {
                if status.0 == 234 {
                    continue; // ERROR_MORE_DATA: a value too long to be a command
                }
                break;
            }
            if kind != REG_SZ.0 && kind != REG_EXPAND_SZ.0 {
                continue;
            }
            let wide: Vec<u16> = data[..data_len as usize].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|c| *c != 0).collect();
            out.push((String::from_utf16_lossy(&name[..name_len as usize]), String::from_utf16_lossy(&wide)));
        }
        out
    }

    fn approved(loc: &Location, name: &str) -> Option<Vec<u8>> {
        let mut data = vec![0u8; 64];
        let mut len = data.len() as u32;
        let mut kind = REG_VALUE_TYPE::default();
        let status = unsafe {
            RegGetValueW(
                loc.approved_root,
                &HSTRING::from(loc.approved_key.as_str()),
                &HSTRING::from(name),
                RRF_RT_REG_BINARY | windows::Win32::System::Registry::RRF_SUBKEY_WOW6464KEY,
                Some(&mut kind),
                Some(data.as_mut_ptr() as *mut _),
                Some(&mut len),
            )
        };
        (status == ERROR_SUCCESS).then(|| data[..len as usize].to_vec())
    }

    /// The target of a shortcut in a Startup folder.
    fn shortcut_target(path: &Path) -> Option<String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
            let file: IPersistFile = windows::core::Interface::cast(&link).ok()?;
            file.Load(&HSTRING::from(path.as_os_str()), STGM_READ).ok()?;
            let mut buf = [0u16; 1024];
            let mut data = WIN32_FIND_DATAW::default();
            link.GetPath(&mut buf, &mut data, SLGP_RAWPATH.0 as u32).ok()?;
            let len = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
            let text = String::from_utf16_lossy(&buf[..len]);
            (!text.is_empty()).then(|| expand_env(&text, env))
        }
    }

    pub fn list() -> Vec<StartupEntry> {
        let mut out = Vec::new();
        for loc in locations() {
            let items: Vec<(String, String, Option<String>)> = match &loc.source {
                Source::Key(root, path) => string_values(*root, path)
                    .into_iter()
                    .map(|(name, command)| {
                        let exe = exe_from_command(&command).map(|e| expand_env(&e, env));
                        (name, command, exe)
                    })
                    .collect(),
                Source::Folder(dir) => std::fs::read_dir(dir)
                    .map(|entries| {
                        entries
                            .flatten()
                            .filter(|e| e.path().is_file())
                            .map(|e| e.file_name().to_string_lossy().to_string())
                            .filter(|n| !n.eq_ignore_ascii_case("desktop.ini"))
                            .map(|name| {
                                let path = dir.join(&name);
                                let exe = if name.to_lowercase().ends_with(".lnk") { shortcut_target(&path) } else { Some(path.to_string_lossy().to_string()) };
                                (name, path.to_string_lossy().to_string(), exe)
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            };
            for (name, command, exe) in items {
                let enabled = approved_enabled(approved(&loc, &name).as_deref());
                out.push(StartupEntry { id: format!("{}|{}", loc.id, name), name, command, exe, location: loc.id.into(), machine: loc.machine, enabled });
            }
        }
        out
    }

    /// Switches one entry. "not_found" when it is not there any more, "needs_admin" for the machine's entries
    /// without rights.
    pub fn set(id: &str, enabled: bool) -> Result<(), String> {
        let (loc_id, name) = split_id(id).ok_or("not_found")?;
        let loc = locations().into_iter().find(|l| l.id == loc_id).ok_or("not_found")?;
        // only an entry that exists in that place can be switched: this never writes arbitrary values
        if !list().iter().any(|e| e.id == id) {
            return Err("not_found".into());
        }
        // FILETIME: 100-ns steps since 1601
        let unix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64 / 100).unwrap_or(0);
        let value = approved_value(enabled, unix + 116_444_736_000_000_000);
        let mut key = HKEY::default();
        let status = unsafe {
            RegCreateKeyExW(
                loc.approved_root,
                &HSTRING::from(loc.approved_key.as_str()),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE | KEY_WOW64_64KEY,
                None,
                &mut key,
                None,
            )
        };
        if status == ERROR_ACCESS_DENIED {
            return Err("needs_admin".into());
        }
        if status != ERROR_SUCCESS {
            return Err(format!("registry:{}", status.0));
        }
        let key = Key(key);
        let status = unsafe { RegSetValueExW(key.0, &HSTRING::from(name), None, REG_BINARY, Some(&value)) };
        match status {
            s if s == ERROR_SUCCESS => Ok(()),
            s if s == ERROR_ACCESS_DENIED => Err("needs_admin".into()),
            s => Err(format!("registry:{}", s.0)),
        }
    }
}

#[cfg(windows)]
pub use imp::{list, set};

/// Linux desktops (GNOME, KDE, XFCE…): `~/.config/autostart` and `/etc/xdg/autostart`. A user file overrides the
/// system one with the same name, so switching a system entry writes a user copy with `Hidden=true`; nothing needs
/// root and nothing is deleted.
#[cfg(not(windows))]
mod imp {
    use super::super::logic::{exec_program, parse_desktop, set_desktop_enabled};
    use super::StartupEntry;
    use std::path::PathBuf;

    fn user_dir() -> Option<PathBuf> {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .map(|p| p.join("autostart"))
    }

    fn system_dirs() -> Vec<PathBuf> {
        let dirs = std::env::var("XDG_CONFIG_DIRS").ok().filter(|d| !d.is_empty()).unwrap_or_else(|| "/etc/xdg".into());
        dirs.split(':').filter(|d| d.starts_with('/')).map(|d| PathBuf::from(d).join("autostart")).collect()
    }

    fn desktop_files(dir: &PathBuf) -> Vec<(String, PathBuf)> {
        let Ok(read) = std::fs::read_dir(dir) else { return Vec::new() };
        read.flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "desktop"))
            .filter_map(|p| Some((p.file_name()?.to_string_lossy().to_string(), p)))
            .collect()
    }

    fn entry(location: &str, file: &str, text: &str) -> StartupEntry {
        let d = parse_desktop(text);
        StartupEntry {
            id: format!("{location}|{file}"),
            name: if d.name.is_empty() { file.trim_end_matches(".desktop").to_string() } else { d.name.clone() },
            command: d.exec.clone(),
            exe: exec_program(&d.exec),
            location: location.into(),
            machine: false,
            enabled: d.enabled(),
        }
    }

    pub fn list() -> Vec<StartupEntry> {
        let user: Vec<(String, PathBuf)> = user_dir().map(|d| desktop_files(&d)).unwrap_or_default();
        let mut out: Vec<StartupEntry> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (file, path) in &user {
            if let Ok(text) = std::fs::read_to_string(path) {
                seen.insert(file.clone());
                out.push(entry("autostart_user", file, &text));
            }
        }
        for dir in system_dirs() {
            for (file, path) in desktop_files(&dir) {
                if seen.insert(file.clone()) {
                    if let Ok(text) = std::fs::read_to_string(&path) {
                        out.push(entry("autostart_system", &file, &text));
                    }
                }
            }
        }
        out
    }

    pub fn set(id: &str, enabled: bool) -> Result<(), String> {
        let (location, file) = super::split_id(id).ok_or("not_found")?;
        if file.contains('/') || !file.ends_with(".desktop") {
            return Err("not_found".into());
        }
        let user = user_dir().ok_or("not_found")?;
        let source = match location {
            "autostart_user" => user.join(file),
            "autostart_system" => system_dirs().into_iter().map(|d| d.join(file)).find(|p| p.exists()).ok_or("not_found")?,
            _ => return Err("not_found".into()),
        };
        let text = std::fs::read_to_string(&source).map_err(|_| "not_found".to_string())?;
        std::fs::create_dir_all(&user).map_err(|e| e.to_string())?;
        std::fs::write(user.join(file), set_desktop_enabled(&text, enabled)).map_err(|e| e.to_string())
    }
}

#[cfg(not(windows))]
pub use imp::{list, set};

#[cfg(not(windows))]
#[allow(dead_code)]
fn keep_windows_helpers_compiled() {
    let _ = (approved_enabled(None), approved_value(true, 0), exe_from_command(""), expand_env("", env));
}
