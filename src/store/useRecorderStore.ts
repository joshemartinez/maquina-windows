import { create } from "zustand";
import { gitSnapshotCreate, gitSnapshotDiff } from "../lib/tauriBridge";
import { saveRecording, type RecEvent, type Recording } from "../lib/recordingDb";
import { useWorkspaceStore } from "./useWorkspaceStore";
import { toast } from "../lib/toast";

const SNAPSHOT_EVERY_MS = 30_000;
const OUTPUT_IDLE_MS = 1500;
const OUTPUT_FLUSH_CHARS = 6000;
const OUTPUT_KEEP_CHARS = 1200;
const MAX_EVENTS = 4000;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b./g;

const cleanOutput = (s: string) =>
  s
    .replace(ANSI, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");

export function diffStat(diff: string): { files: number; added: number; removed: number } {
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git")) files++;
    else if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { files, added, removed };
}

interface RecorderState {
  recording: Recording | null;
  startedAt: number;
  start: (name?: string) => Promise<void>;
  stop: () => Promise<Recording | null>;
  snapshotNow: (label?: string, force?: boolean) => Promise<void>;
  note: (text: string) => void;
  input: (nodeId: string, data: string) => void;
  output: (nodeId: string, data: string) => void;
  url: (nodeId: string, url: string) => void;
}

// Capture state that does not need to re-render anything
let lineBuffers: Record<string, string> = {};
let outputBuffers: Record<string, { text: string; timer: ReturnType<typeof setTimeout> | null }> = {};
let snapshotTimer: ReturnType<typeof setInterval> | null = null;
let lastSnapshot: string | null = null;
let lastUrls: Record<string, string> = {};
let snapshotting = false;

function titleOf(nodeId: string): string {
  for (const ws of useWorkspaceStore.getState().workspaces) {
    const n = ws.nodes.find((x) => x.id === nodeId);
    if (n) return n.title;
  }
  return nodeId;
}

export const useRecorderStore = create<RecorderState>((set, get) => {
  const push = (ev: Omit<RecEvent, "t">) => {
    const rec = get().recording;
    if (!rec || rec.events.length >= MAX_EVENTS) return;
    const event: RecEvent = { ...ev, t: Date.now() - rec.startedAt };
    set({ recording: { ...rec, events: [...rec.events, event] } });
  };

  const flushOutput = (nodeId: string) => {
    const buf = outputBuffers[nodeId];
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    const text = buf.text.trim();
    delete outputBuffers[nodeId];
    if (text) push({ kind: "output", terminalId: nodeId, terminal: titleOf(nodeId), text: text.slice(-OUTPUT_KEEP_CHARS) });
  };

  return {
    recording: null,
    startedAt: 0,

    start: async (name) => {
      if (get().recording) return;
      const ws = useWorkspaceStore.getState().getActiveWorkspace();
      const startedAt = Date.now();
      lineBuffers = {};
      outputBuffers = {};
      lastUrls = {};
      lastSnapshot = null;
      set({
        startedAt,
        recording: {
          id: `rec-${startedAt.toString(36)}`,
          name: name?.trim() || `Sesión ${new Date(startedAt).toLocaleString()}`,
          repo: ws.rootPath,
          startedAt,
          events: [],
        },
      });
      await get().snapshotNow("inicio de la grabación");
      snapshotTimer = setInterval(() => void get().snapshotNow("automática"), SNAPSHOT_EVERY_MS);
    },

    stop: async () => {
      const current = get().recording;
      if (!current) return null;
      if (snapshotTimer) clearInterval(snapshotTimer);
      snapshotTimer = null;
      Object.keys(outputBuffers).forEach(flushOutput);
      await get().snapshotNow("fin de la grabación", true);
      const finished = { ...(get().recording as Recording), endedAt: Date.now() };
      set({ recording: null });
      lineBuffers = {};
      try {
        await saveRecording(finished);
      } catch {
        toast("No se pudo guardar la grabación", "error");
      }
      return finished;
    },

    snapshotNow: async (label = "manual", force = false) => {
      const rec = get().recording;
      if (!rec || snapshotting) return;
      snapshotting = true;
      try {
        const snap = await gitSnapshotCreate(rec.repo, label);
        let stat: RecEvent["stat"];
        if (lastSnapshot) {
          const diff = await gitSnapshotDiff(rec.repo, lastSnapshot, snap.hash);
          stat = diffStat(diff);
          // nothing changed since the previous one: the timeline would only fill with duplicates
          if (!force && stat.files === 0) return;
        }
        push({ kind: "snapshot", hash: snap.hash, prevHash: lastSnapshot ?? undefined, text: label, stat });
        lastSnapshot = snap.hash;
      } catch {
        // not a git repo, or git missing: the recording still works without snapshots
      } finally {
        snapshotting = false;
      }
    },

    note: (text) => push({ kind: "note", text }),

    input: (nodeId, data) => {
      if (!get().recording) return;
      let line = lineBuffers[nodeId] ?? "";
      const text = data.replace(ANSI, "");
      for (const ch of text) {
        if (ch === "\r" || ch === "\n") {
          const command = line.trim();
          line = "";
          if (command) {
            flushOutput(nodeId);
            push({ kind: "command", terminalId: nodeId, terminal: titleOf(nodeId), text: command });
          }
        } else if (ch === "\x7f" || ch === "\b") {
          line = line.slice(0, -1);
        } else if (ch === "\x03") {
          line = "";
        } else if (ch >= " ") {
          line += ch;
        }
      }
      lineBuffers[nodeId] = line.slice(-2000);
    },

    output: (nodeId, data) => {
      if (!get().recording) return;
      const buf = (outputBuffers[nodeId] ??= { text: "", timer: null });
      buf.text += cleanOutput(data);
      if (buf.text.length > OUTPUT_FLUSH_CHARS * 2) buf.text = buf.text.slice(-OUTPUT_FLUSH_CHARS);
      if (buf.timer) clearTimeout(buf.timer);
      buf.timer = setTimeout(() => flushOutput(nodeId), OUTPUT_IDLE_MS);
    },

    url: (nodeId, url) => {
      if (!get().recording || !url || url === "about:blank" || lastUrls[nodeId] === url) return;
      lastUrls[nodeId] = url;
      push({ kind: "url", terminalId: nodeId, terminal: titleOf(nodeId), text: url });
    },
  };
});
