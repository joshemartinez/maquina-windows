import { createFsItem, getDefaultCwd, listDirectory, readTextFile, writeTextFile } from "../tauriBridge";
import { fromAsciicast, toAsciicast, type Recording } from "./output";

/** Terminal recordings live as asciicast files (an open format) in Documentos\Maquina\Grabaciones. */

export async function recordingsFolder(): Promise<string> {
  const home = (await getDefaultCwd()).replace(/[\\/]+$/, "");
  const sep = home.includes("\\") ? "\\" : "/";
  return [home, "Documents", "Maquina", "Grabaciones"].join(sep);
}

export async function saveRecording(recording: Recording): Promise<string> {
  const folder = await recordingsFolder();
  const sep = folder.includes("\\") ? "\\" : "/";
  const stamp = new Date(recording.startedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const slug = recording.title.toLowerCase().replace(/[^a-z0-9áéíóúñ]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "terminal";
  const path = `${folder}${sep}${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}_${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}_${slug}.cast`;
  await createFsItem(path, false).catch(() => { /* exists already: overwritten below */ });
  await writeTextFile(path, toAsciicast(recording));
  return path;
}

export interface SavedRecording { path: string; name: string; size: number; modified: number }

export async function listRecordings(): Promise<SavedRecording[]> {
  const folder = await recordingsFolder();
  const entries = await listDirectory(folder).catch(() => []);
  return entries.filter((e) => !e.is_dir && e.name.endsWith(".cast")).map((e) => ({ path: e.path, name: e.name.replace(/\.cast$/, ""), size: e.size, modified: e.modified })).sort((a, b) => b.modified - a.modified);
}

export async function loadRecording(path: string): Promise<Recording> {
  return fromAsciicast(await readTextFile(path));
}
