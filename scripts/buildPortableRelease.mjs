// Builds Maquina in release and its portable installer, and leaves both in `release/`:
//   release/Maquina.exe          — the program itself, runs from anywhere
//   release/Instalar Maquina.exe — one file that asks for a folder and installs Maquina there
// `--skip-app` reuses the last release build of Maquina.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const app = join(root, "src-tauri", "target", "release", "maquina.exe");
const installer = join(root, "installer", "src-tauri", "target", "release", "maquina-installer.exe");
const out = join(root, "release");

function run(args, cwd, env = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, stdio: "inherit", env: { ...process.env, ...env } });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!process.argv.includes("--skip-app")) run(["build", "--no-bundle"], root);
run(["build", "--no-bundle"], join(root, "installer"), { MAQUINA_PAYLOAD: app });

mkdirSync(out, { recursive: true });
copyFileSync(app, join(out, "Maquina.exe"));
copyFileSync(installer, join(out, "Instalar Maquina.exe"));
const mb = (file) => `${(statSync(file).size / 1048576).toFixed(1)} MB`;
console.log(`\nrelease/Maquina.exe           ${mb(join(out, "Maquina.exe"))}`);
console.log(`release/Instalar Maquina.exe  ${mb(join(out, "Instalar Maquina.exe"))}`);
