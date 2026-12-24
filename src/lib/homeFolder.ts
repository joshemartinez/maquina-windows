import { homeDir } from "@tauri-apps/api/path";

const KEY = "maquina_home_folder_v1";

/** The folder of whoever uses this computer: where a project with no folder of its own starts. Empty until it is learnt. */
export function homeFolder(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

/** Asks the system for that folder and remembers it, so from the second start on it is known at once. */
export async function learnHomeFolder(): Promise<void> {
  try {
    const found: unknown = await homeDir();
    if (typeof found !== "string" || !found) return;
    // "C:\Users\ana\" → "C:\Users\ana"; a drive or the root keep their slash
    const folder = /^([A-Za-z]:)?[\\/]$/.test(found) ? found : found.replace(/[\\/]+$/, "");
    if (folder !== homeFolder()) localStorage.setItem(KEY, folder);
  } catch {
    // outside Tauri there is no such folder: projects start without one
  }
}
