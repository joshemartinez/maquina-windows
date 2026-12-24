#[cfg(windows)]
mod windows_launcher {
    use std::{fs::File, io::Read, path::Path};
    use windows::{
        core::{w, HRESULT},
        Win32::{
            Foundation::HWND,
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
            },
            UI::Shell::{
                Common::COMDLG_FILTERSPEC, FileOpenDialog, IFileOpenDialog, FOS_FILEMUSTEXIST,
                FOS_FORCEFILESYSTEM, SIGDN_FILESYSPATH,
            },
        },
    };

    fn appimage_arch(header: &[u8; 20]) -> Result<&'static str, String> {
        // AppImage marks its ELF launcher with AI and a format version in e_ident.
        if &header[..4] != b"\x7fELF" || &header[8..11] != b"AI\x02" {
            return Err("El archivo no es un AppImage de tipo 2 válido.".into());
        }
        match (
            header[4],
            header[5],
            u16::from_le_bytes([header[18], header[19]]),
        ) {
            (2, 1, 62) => Ok("x86_64"),
            (2, 1, 183) => Ok("aarch64"),
            _ => Err("Esta arquitectura de AppImage no es compatible.".into()),
        }
    }

    /// A Linux app file that the canvas can open, by its name and checked against its contents.
    #[derive(Debug, PartialEq, Eq)]
    pub(crate) struct LinuxApp {
        /// `appimage`, `deb`, `rpm`, `snap` or `tar`: the value of MAQUINA_APPIMAGE_KIND in WSL.
        pub kind: &'static str,
        /// Only AppImages declare it up front; packages are checked by the distribution.
        pub arch: &'static str,
    }

    impl LinuxApp {
        /// Packages that the distribution's package manager installs as root before opening.
        pub fn installs(&self) -> bool {
            matches!(self.kind, "deb" | "rpm" | "snap")
        }
    }

    const NOT_A_LINUX_APP: &str = "Elige un AppImage, un paquete .deb, .rpm o .snap, o un archivo .tar de Linux.";

    pub(crate) fn linux_app_kind(name: &str) -> Option<&'static str> {
        let name = name.to_ascii_lowercase();
        let kinds = [
            (".appimage", "appimage"),
            (".deb", "deb"),
            (".rpm", "rpm"),
            (".snap", "snap"),
            (".tar", "tar"),
            (".tar.gz", "tar"),
            (".tgz", "tar"),
            (".tar.xz", "tar"),
            (".txz", "tar"),
            (".tar.bz2", "tar"),
            (".tbz2", "tar"),
            (".tbz", "tar"),
            (".tar.zst", "tar"),
            (".tzst", "tar"),
        ];
        kinds
            .iter()
            .find(|(suffix, _)| name.len() > suffix.len() && name.ends_with(suffix))
            .map(|(_, kind)| *kind)
    }

    fn check_contents(kind: &'static str, header: &[u8]) -> Result<LinuxApp, String> {
        let valid = match kind {
            "appimage" => {
                let mut start = [0; 20];
                if header.len() < 20 {
                    return Err("El archivo no es un AppImage de tipo 2 válido.".into());
                }
                start.copy_from_slice(&header[..20]);
                return appimage_arch(&start).map(|arch| LinuxApp { kind, arch });
            }
            "deb" => header.starts_with(b"!<arch>\n") && header.get(8..21) == Some(b"debian-binary"),
            "rpm" => header.starts_with(b"\xed\xab\xee\xdb"),
            "snap" => header.starts_with(b"hsqs"),
            _ => {
                [&b"\x1f\x8b"[..], b"\xfd7zXZ\0", b"BZh", b"\x28\xb5\x2f\xfd"]
                    .iter()
                    .any(|magic| header.starts_with(magic))
                    || header.get(257..262) == Some(b"ustar")
            }
        };
        if valid {
            Ok(LinuxApp { kind, arch: "" })
        } else {
            Err(match kind {
                "deb" => "El archivo no es un paquete .deb válido.",
                "rpm" => "El archivo no es un paquete .rpm válido.",
                "snap" => "El archivo no es un paquete .snap válido.",
                _ => "El archivo no es un archivo .tar válido.",
            }
            .into())
        }
    }

    pub(crate) fn validate_linux_app(path: &Path) -> Result<LinuxApp, String> {
        let kind = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(linux_app_kind)
            .filter(|_| path.is_absolute())
            .ok_or(NOT_A_LINUX_APP)?;
        let mut file =
            File::open(path).map_err(|err| format!("No se pudo leer el archivo: {err}"))?;
        if !file.metadata().map_err(|err| err.to_string())?.is_file() {
            return Err(NOT_A_LINUX_APP.into());
        }
        let mut header = Vec::with_capacity(512);
        file.by_ref()
            .take(512)
            .read_to_end(&mut header)
            .map_err(|err| format!("No se pudo leer el archivo: {err}"))?;
        check_contents(kind, &header)
    }

    pub(super) fn pick(owner: Option<isize>) -> Result<Option<String>, String> {
        // The Windows file picker uses a single-threaded COM apartment.
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(|err| err.to_string())?;
        let result = (|| unsafe {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            dialog.SetOptions(dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST)?;
            dialog.SetFileTypes(&[COMDLG_FILTERSPEC {
                pszName: w!("Aplicaciones de Linux"),
                pszSpec: w!("*.AppImage;*.deb;*.rpm;*.snap;*.tar;*.tar.gz;*.tgz;*.tar.xz;*.txz;*.tar.bz2;*.tbz2;*.tbz;*.tar.zst;*.tzst"),
            }])?;
            if let Err(err) = dialog.Show(owner.map(|raw| HWND(raw as *mut _))) {
                if err.code() == HRESULT(0x800704C7u32 as i32) {
                    return Ok(None);
                }
                return Err(err);
            }
            let path = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let value = path.to_string();
            CoTaskMemFree(Some(path.0.cast()));
            value.map(Some).map_err(windows::core::Error::from)
        })();
        unsafe { CoUninitialize() };
        result.map_err(|err| format!("No se pudo seleccionar el archivo: {err}"))
    }

    pub(crate) fn decode_output(bytes: &[u8]) -> String {
        if bytes.starts_with(&[0xff, 0xfe]) || bytes.get(1) == Some(&0) {
            let units = bytes
                .chunks_exact(2)
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .collect::<Vec<_>>();
            String::from_utf16_lossy(&units)
                .trim_start_matches('\u{feff}')
                .to_owned()
        } else {
            String::from_utf8_lossy(bytes).replace('\0', "")
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn reads_appimage_type_and_architecture() {
            let mut header = [0; 20];
            assert!(appimage_arch(&header).is_err());
            header[..6].copy_from_slice(b"\x7fELF\x02\x01");
            header[8..11].copy_from_slice(b"AI\x02");
            header[18] = 62;
            assert_eq!(appimage_arch(&header).unwrap(), "x86_64");
            header[18] = 183;
            assert_eq!(appimage_arch(&header).unwrap(), "aarch64");
            header[18] = 3;
            assert!(appimage_arch(&header).is_err());
        }

        #[test]
        fn recognises_linux_package_names_and_contents() {
            assert_eq!(linux_app_kind("Krita.APPIMAGE"), Some("appimage"));
            assert_eq!(linux_app_kind("code_1.90_amd64.deb"), Some("deb"));
            assert_eq!(linux_app_kind("app-1.0-1.x86_64.RPM"), Some("rpm"));
            assert_eq!(linux_app_kind("app_1.0.snap"), Some("snap"));
            for name in ["a.tar", "a.tar.gz", "a.tgz", "a.tar.xz", "a.txz", "a.tar.bz2", "a.tbz2", "a.tar.zst"] {
                assert_eq!(linux_app_kind(name), Some("tar"), "{name}");
            }
            for name in ["setup.exe", "notes.gz", ".deb", "a.zip", "a.deb.exe"] {
                assert_eq!(linux_app_kind(name), None, "{name}");
            }

            let mut deb = b"!<arch>\ndebian-binary   ".to_vec();
            deb.resize(512, 0);
            assert_eq!(check_contents("deb", &deb), Ok(LinuxApp { kind: "deb", arch: "" }));
            assert!(check_contents("rpm", &deb).is_err());
            assert!(check_contents("rpm", b"\xed\xab\xee\xdb\x03\x00").is_ok());
            assert!(check_contents("snap", b"hsqs\x00").is_ok());
            assert!(check_contents("snap", b"PK\x03\x04").is_err());
            for magic in [&b"\x1f\x8b\x08"[..], b"\xfd7zXZ\0", b"BZh91", b"\x28\xb5\x2f\xfd"] {
                assert!(check_contents("tar", magic).is_ok());
            }
            let mut plain = vec![0; 512];
            plain[257..262].copy_from_slice(b"ustar");
            assert!(check_contents("tar", &plain).is_ok());
            assert!(check_contents("tar", b"PK\x03\x04").is_err());
            assert!(check_contents("appimage", b"\x7fELF").is_err());
            assert!(LinuxApp { kind: "deb", arch: "" }.installs());
            assert!(!LinuxApp { kind: "tar", arch: "" }.installs());
        }

        #[test]
        fn reads_a_unicode_wsl_error() {
            let bytes = "\u{feff}Distribución inválida"
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>();
            assert_eq!(decode_output(&bytes), "Distribución inválida");
        }
    }
}

#[tauri::command]
pub async fn appimage_pick(window: tauri::Window) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().ok().map(|hwnd| hwnd.0 as isize);
        tauri::async_runtime::spawn_blocking(move || windows_launcher::pick(owner))
            .await
            .map_err(|err| err.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("Las aplicaciones de Linux en el Dock requieren Windows con WSL 2.".into())
    }
}

#[cfg(windows)]
pub(crate) use windows_launcher::{decode_output, validate_linux_app};
