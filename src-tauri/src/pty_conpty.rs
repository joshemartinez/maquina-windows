use std::fs::{self, File, OpenOptions};
use std::io::{self, Cursor, Read, Write};
use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use windows::core::PCWSTR;
use windows::Win32::System::LibraryLoader::{
    LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
};

const VERSION: &str = "1.25.261109001";
const PACKAGE: &[u8] =
    include_bytes!("../resources/conpty/microsoft.windows.console.conpty.1.25.261109001.nupkg");

#[cfg(target_arch = "x86")]
const ARCH: &str = "x86";
#[cfg(target_arch = "x86_64")]
const ARCH: &str = "x64";
#[cfg(target_arch = "aarch64")]
const ARCH: &str = "arm64";

/// portable-pty uses conpty.dll when already loaded. The Windows in-box
/// console drops APC sequences, including Kitty graphics.
pub(super) fn prepare() -> Result<(), &'static str> {
    // Keep both verified files open without write/delete sharing for the
    // lifetime of this process. The DLL launches its adjacent OpenConsole.exe.
    static FILES: OnceLock<Result<[File; 2], String>> = OnceLock::new();
    match FILES.get_or_init(load) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.as_str()),
    }
}

fn load() -> Result<[File; 2], String> {
    let local = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA is unavailable")?;
    let dir = PathBuf::from(local)
        .join("Maquina")
        .join("conpty")
        .join(VERSION)
        .join(ARCH);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let dir = fs::canonicalize(dir).map_err(|error| error.to_string())?;
    let mut zip = zip::ZipArchive::new(Cursor::new(PACKAGE)).map_err(|error| error.to_string())?;
    let mut install = |entry: &str, name: &str| -> Result<File, String> {
        let mut image = Vec::new();
        zip.by_name(entry)
            .map_err(|error| error.to_string())?
            .read_to_end(&mut image)
            .map_err(|error| error.to_string())?;
        stage(&dir.join(name), &image).map_err(|error| format!("{name}: {error}"))
    };
    let dll = install(
        &format!("runtimes/win-{ARCH}/native/conpty.dll"),
        "conpty.dll",
    )?;
    let console = install(
        &format!("build/native/runtimes/{ARCH}/OpenConsole.exe"),
        "OpenConsole.exe",
    )?;
    let path: Vec<_> = dir
        .join("conpty.dll")
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    // Keep the module loaded for portable-pty's name-based lookup.
    unsafe {
        LoadLibraryExW(
            PCWSTR(path.as_ptr()),
            None,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    }
    .map_err(|error| error.to_string())?;
    Ok([dll, console])
}

fn stage(path: &Path, image: &[u8]) -> io::Result<File> {
    let open = || OpenOptions::new().read(true).share_mode(1).open(path);
    let mut file = match open() {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
            let write_image = || -> io::Result<()> {
                OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(&temp)?
                    .write_all(image)?;
                fs::rename(&temp, path)
            };
            if let Err(error) = write_image() {
                let _ = fs::remove_file(&temp);
                // Another Maquina process may have installed the same file.
                if !path.exists() {
                    return Err(error);
                }
            }
            open()?
        }
        Err(error) => return Err(error),
    };
    if file.metadata()?.len() == image.len() as u64 {
        let mut existing = Vec::with_capacity(image.len());
        file.read_to_end(&mut existing)?;
        if existing == image {
            return Ok(file);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "file differs from the bundled ConPTY",
    ))
}
