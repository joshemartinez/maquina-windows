import { useSyncExternalStore } from "react";
import { buildAgentCommand, LAUNCHABLE } from "../agentLaunch";
import { answerTrustPrompt, typeTaskWhenReady } from "../launchAgents";
import { createFsItem, deleteFsItem, isTauriEnvironment, listDirectory, readTextFile, renameFsItem, widgetFolder, writeTextFile } from "../tauriBridge";
import { toast } from "../toast";
import { useCustomBotsStore } from "../../store/useCustomBotsStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { agentTask, DONE_DIR, errorText, extractJson, PROMPT_FILE, promptFile, readyFiles } from "./botDropText";
import { createCustomBot } from "./customBots";
import { parseBotJson, START_COLORS } from "./obaCustom";
import { invoke } from "@tauri-apps/api/core";

/**
 * Ask an agent (Claude Code, Codex, OpenCode, Antigravity) to make your bot. Maquina opens the agent in a folder of its own with
 * the design rules in it, then keeps an eye on that folder: a .json the agent saves there is checked and taken in as one
 * of your bots; if it is not valid the reasons are written next to it, so the agent can fix it and save it again.
 */

/** The agents offered for this, in this order */
export const DROP_AGENTS = ["claude", "codex", "opencode", "antigravity"] as const;
export type DropAgent = (typeof DROP_AGENTS)[number];

const sep = "\\";

/** The folder the agents work in: `bots` next to the app's `widgets` folder. null outside the desktop app. */
export async function botsFolder(): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  const widgets = await widgetFolder().catch(() => "");
  if (!widgets) return null;
  const root = widgets.replace(/[\\/]+$/, "");
  return /[\\/]widgets$/i.test(root) ? root.replace(/widgets$/i, "bots") : `${root}${sep}bots`;
}

const join = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, "")}${sep}${name}`;

async function ensureDir(path: string): Promise<void> {
  try {
    await createFsItem(path, true);
  } catch (e) {
    // already there is fine
    if (!/ya existe|already exists/i.test(String(e))) throw e;
  }
}

/* ---------- watching ---------- */

const seen = new Map<string, number>();
let running = false;
let timer: ReturnType<typeof setInterval> | null = null;
let until = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

/** How long it keeps watching after an agent was asked, and how often it looks */
const WATCH_MS = 30 * 60 * 1000;
const EVERY_MS = 2500;

/**
 * Looks once at the folder: takes in the bots that are ready, and leaves a .error.txt for the ones that are not valid.
 * Returns how many bots it took in.
 */
export async function sweep(): Promise<number> {
  if (running) return 0;
  const dir = await botsFolder();
  if (!dir) return 0;
  running = true;
  let taken = 0;
  try {
    let entries;
    try {
      entries = await listDirectory(dir);
    } catch {
      return 0; // the folder does not exist yet: nobody has asked for anything
    }
    for (const file of readyFiles(entries, seen, Date.now() / 1000)) {
      const path = join(dir, file.name);
      seen.set(file.name, file.modified);
      const errorFile = `${path}.error.txt`;
      try {
        const text = extractJson(await readTextFile(path));
        const parsed = parseBotJson(text);
        let name = "";
        let errors: string[] | null = null;
        if (!parsed.ok) {
          errors = parsed.errors;
        } else {
          const made = createCustomBot(
            parsed.def.name,
            parsed.def.body.path,
            parsed.def.eyes,
            START_COLORS[useCustomBotsStore.getState().bots.length % START_COLORS.length]
          );
          if (made.ok) name = made.bot.name;
          else errors = made.errors;
        }
        if (!errors) {
          taken++;
          toast(`El agente creó el bot «${name}» y ya es el tuyo`, "info", 6000);
          await ensureDir(join(dir, DONE_DIR));
          await renameFsItem(path, join(join(dir, DONE_DIR), `${Date.now()}-${file.name}`));
          await deleteFsItem(errorFile).catch(() => {});
        } else {
          await writeTextFile(errorFile, errorText(file.name, errors));
        }
      } catch {
        // a file that vanished or could not be read: it is looked at again if it changes
      }
    }
  } finally {
    running = false;
  }
  return taken;
}

/** Keeps looking at the folder every couple of seconds for the next half hour */
export function startWatching(): void {
  until = Date.now() + WATCH_MS;
  if (timer) {
    notify();
    return;
  }
  timer = setInterval(() => {
    if (Date.now() > until) stopWatching();
    else void sweep();
  }, EVERY_MS);
  notify();
}

export function stopWatching(): void {
  if (timer) clearInterval(timer);
  timer = null;
  notify();
}

/** true while Maquina is waiting for an agent to leave a bot in the folder */
export function useWatching(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    () => timer !== null
  );
}

/* ---------- starting an agent ---------- */

/** Opens `agent` in a terminal inside the bots folder, asked to make `wanted` (empty: it asks you what you want) */
export async function askAgent(agent: DropAgent, wanted: string, reference?: File): Promise<{ folder: string; notes: string[] }> {
  const folder = await botsFolder();
  if (!folder) throw new Error("Esto necesita la app de escritorio");
  await ensureDir(folder);
  let referenceName: string | undefined;
  if (reference) {
    const ext = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as Record<string, string>)[reference.type];
    if (!ext || reference.size === 0 || reference.size > 5 * 1024 * 1024) throw new Error("Elige una imagen PNG, JPEG o WebP de hasta 5 MB.");
    referenceName = `referencia-${crypto.randomUUID()}.${ext}`;
    await invoke("write_bot_reference", { path: join(folder, referenceName), bytes: Array.from(new Uint8Array(await reference.arrayBuffer())) });
  }
  await writeTextFile(join(folder, PROMPT_FILE), promptFile());
  // it can edit files here without asking: the folder is only for this, and everything it writes is checked before use
  const cmd = buildAgentCommand({ agent, autonomy: "edits", prompt: agentTask(wanted, referenceName) });
  const label = LAUNCHABLE[agent]?.label ?? agent;
  const id = useWorkspaceStore.getState().addNode("terminal", { title: `${label} · bot`, config: { initCommand: cmd.command, cwd: folder } });
  // the folder is Maquina's own and you just asked for the agent there: its "do you trust this folder?" is answered for you
  answerTrustPrompt(id);
  if (cmd.typeLater) typeTaskWhenReady(id, cmd.typeLater);
  startWatching();
  return { folder, notes: cmd.notes };
}
