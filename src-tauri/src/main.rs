// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `maquina --ptyd <dir>` is the background terminal host: no window, only the shells
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|a| a == "--ptyd") {
        if let Some(dir) = args.get(i + 1) {
            std::process::exit(maquina_lib::ptyd::run_daemon(dir.into()));
        }
    }
    // `maquina --memory-agent <dir> <pid>` is the memory cleaner's elevated helper (started through UAC)
    if let Some(i) = args.iter().position(|a| a == "--memory-agent") {
        if let (Some(dir), Some(parent)) = (args.get(i + 1), args.get(i + 2).and_then(|p| p.parse().ok())) {
            std::process::exit(maquina_lib::memory_cleaner::run_agent(dir.into(), parent));
        }
    }
    // `maquina --android-stop` saves and closes Maquina's Android after the app has gone
    if args.iter().any(|a| a == "--android-stop") {
        std::process::exit(maquina_lib::android_apps::run_stop());
    }
    maquina_lib::run()
}
