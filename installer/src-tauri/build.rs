//! Packs the Maquina executable into the installer: it is compressed here and embedded with `include_bytes!`, so
//! the installer is a single portable file. Build Maquina in release first (`pnpm tauri build --no-bundle`), or
//! point `MAQUINA_PAYLOAD` at another `maquina.exe`.

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    let here = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let app = here.join("../../src-tauri");

    let conf = app.join("tauri.conf.json");
    println!("cargo:rerun-if-changed={}", conf.display());
    let version = fs::read_to_string(&conf)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|v| v.get("version").and_then(|v| v.as_str()).map(str::to_string))
        .unwrap_or_else(|| "0.0.0".into());
    println!("cargo:rustc-env=MAQUINA_VERSION={version}");

    println!("cargo:rerun-if-env-changed=MAQUINA_PAYLOAD");
    let payload = env::var("MAQUINA_PAYLOAD")
        .map(PathBuf::from)
        .unwrap_or_else(|_| app.join("target/release/maquina.exe"));
    println!("cargo:rerun-if-changed={}", payload.display());
    let raw = fs::read(&payload).unwrap_or_else(|e| {
        panic!(
            "No se encontró el ejecutable de Maquina en {} ({e}). Compílalo antes con `pnpm tauri build --no-bundle`.",
            payload.display()
        )
    });
    let packed = zstd::bulk::compress(&raw, 15).expect("no se pudo comprimir el ejecutable de Maquina");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("maquina.exe.zst");
    fs::write(&out, packed).expect("no se pudo escribir el paquete");
    println!("cargo:rustc-env=MAQUINA_PAYLOAD_SIZE={}", raw.len());

    tauri_build::build();
}
