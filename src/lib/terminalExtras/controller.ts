import type { Terminal } from "@xterm/xterm";
import { readPromptInput } from "../terminalSuggest";
import { scopedShortcut } from "../shortcuts";
import { listDirectory, readTextFile, writePtyData } from "../tauriBridge";
import { gitRefs } from "../workbench/api";
import { pushAppToast } from "../toast";
import { t } from "../i18n";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useTerminalAgentStore } from "../../store/useTerminalAgentStore";
import { useTerminalViewStore } from "../../store/useTerminalViewStore";
import { useTerminalExtrasStore, useTerminalPrefsStore } from "../../store/useTerminalExtrasStore";
import { layoutBounds } from "../terminalLayout";
import { BlockTracker, type CommandBlock } from "./blocks";
import { addHistory } from "./history";
import { dangerOf } from "./danger";
import { commandFromSentence, explainFailure } from "./ai";
import { completeWith, contextOf, filterCandidates, flagCandidates, packageScripts, type CompletionContext } from "./completions";
import { watcherMatcher, type Recording } from "./output";
import { automationPaused } from "../agentPilot/budgetGate";
import { busyPort } from "../agentPilot/ports";
import { envDanger, secretsIn } from "../agentPilot/envRuntime";

/**
 * Everything a terminal pane gains on top of its emulator: command blocks, Ctrl+R over every command ever run,
 * contextual completions, commands from a sentence, a guard for dangerous commands, watchers on the output, typing
 * into all the panes of a tab, recording, and the queue of tasks for an agent. One per pane, created by the
 * terminal widget; other parts of the app reach it through `extrasFor(paneId)`.
 */

const registry = new Map<string, TerminalExtras>();
const workspaceOfPaneId = (paneId: string) =>
  useTerminalViewStore.getState().stations.find((s) => layoutBounds(s.layout).panes.some(({ pane }) => pane.node.id === paneId))?.workspaceId ?? "";
export const extrasFor = (paneId: string) => registry.get(paneId);

export interface ExtrasDeps {
  term: Terminal;
  paneId: string;
  shell: string;
  cwd: () => string;
  /** the emulator's screen element moved or changed size: the layer must redraw */
  refreshGhost?: () => void;
  /** true while initial backlog / checkpoint is replaying so historical failures do not auto-open cards */
  isRestoring?: () => boolean;
}

// replies a terminal sends by itself (cursor position, device attributes, focus, mouse): never broadcast
// eslint-disable-next-line no-control-regex
const TERMINAL_REPLY = /^\x1b\[(?:\??[\d;]*[Rnc]|[IO]|<[\d;]+[mM]|M...)$/s;

export class TerminalExtras {
  readonly term: Terminal;
  readonly paneId: string;
  readonly shell: string;
  readonly cwd: () => string;
  readonly blocks: BlockTracker;
  private disposers: (() => void)[] = [];
  private refreshGhost?: () => void;
  private isRestoring?: () => boolean;
  private scanFrom = -1;
  private scanTimer: ReturnType<typeof setTimeout> | undefined;
  private recording: Recording | null = null;
  private recordStart = 0;
  private completions = new Map<string, { at: number; items: string[] }>();
  private pendingFetch = new Set<string>();

  constructor(deps: ExtrasDeps) {
    this.term = deps.term;
    this.paneId = deps.paneId;
    this.shell = deps.shell;
    this.cwd = deps.cwd;
    this.refreshGhost = deps.refreshGhost;
    this.isRestoring = deps.isRestoring;
    this.blocks = new BlockTracker(deps.term as never, deps.cwd);
    registry.set(this.paneId, this);
    const store = useTerminalExtrasStore.getState();
    this.disposers.push(this.blocks.subscribe(() => store.bump(this.paneId)));
    let finished = new Set<number>();
    this.disposers.push(this.blocks.subscribe(() => {
      for (const block of this.blocks.blocks) {
        if (block.state !== "done" || finished.has(block.id)) continue;
        finished.add(block.id);
        this.onFinished(block);
      }
      if (finished.size > 600) finished = new Set([...finished].slice(-300));
    }));
    const osc = this.term.parser.registerOscHandler(133, (data) => { this.blocks.osc(data); return false; });
    this.disposers.push(() => osc.dispose());
    const data = this.term.onData((text) => this.onData(text));
    this.disposers.push(() => data.dispose());
    const parsed = this.term.onWriteParsed(() => this.scheduleScan());
    this.disposers.push(() => parsed.dispose());
  }

  dispose() {
    clearTimeout(this.scanTimer);
    for (const dispose of this.disposers) dispose();
    this.blocks.dispose();
    if (registry.get(this.paneId) === this) registry.delete(this.paneId);
    useTerminalExtrasStore.getState().drop(this.paneId);
  }

  private get isAgent() { return !!useTerminalAgentStore.getState().sessions[this.paneId]; }
  private get atPrompt() {
    const block = this.blocks.current;
    return !!block && block.state === "prompt" && !!block.input && !block.input.isDisposed && this.term.buffer.active.type === "normal";
  }

  /** The command line being edited, when the shell is at a prompt Maquina understands. */
  promptInput(): { text: string; before: string; after: string } | null {
    const block = this.blocks.current;
    if (!this.atPrompt || !block?.input) return null;
    const input = readPromptInput(this.term, block.input as never, block.inputX);
    if (!input) return null;
    const after = input.shellSuggests ? "" : input.after;
    return { text: input.before + after, before: input.before, after };
  }

  /** Types into the shell as if from the keyboard (goes through the same path, so guards and history see it). */
  type(text: string) { this.term.input(text, true); }

  /** Replaces what is on the command line with `text` (and runs it with `run`). */
  replaceInput(text: string, run = false) {
    const current = this.promptInput();
    const erase = current ? "\x1b[F" + "\x7f".repeat([...current.text].length) : "";
    this.type(erase + text + (run ? "\r" : ""));
    this.term.focus();
  }

  /** Runs a command at the prompt, or types it when the shell is busy. */
  run(command: string) {
    if (this.atPrompt) this.replaceInput(command, true);
    else this.type(command);
  }

  // ---------- input ----------

  private onData(data: string) {
    if (data === "\r" && this.atPrompt && !this.isAgent) {
      const input = this.promptInput();
      if (input) this.blocks.enter(input.text);
    }
    const station = this.station();
    if (station && useTerminalExtrasStore.getState().broadcast[station.id] && !TERMINAL_REPLY.test(data)) {
      for (const pane of layoutBounds(station.layout).panes) {
        const id = pane.pane.node.id;
        if (id !== this.paneId && pane.pane.node.type === "terminal") void writePtyData(id, data).catch(() => {});
      }
    }
  }

  private station() {
    return useTerminalViewStore.getState().stations.find((s) => layoutBounds(s.layout).panes.some(({ pane }) => pane.node.id === this.paneId));
  }

  /** Called first by the widget's key handler: false when the key was taken here. */
  handleKey(event: KeyboardEvent): boolean | undefined {
    if (event.type !== "keydown") return undefined;
    const store = useTerminalExtrasStore.getState();
    const overlay = store.pane(this.paneId).overlay;
    if (overlay?.kind === "complete") {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        store.patchOverlay(this.paneId, { index: (overlay.index + step + overlay.items.length) % Math.max(1, overlay.items.length) });
        return false;
      }
      if ((event.key === "Enter" || event.key === "Tab") && overlay.items[overlay.index]) { event.preventDefault(); this.acceptCompletion(overlay.items[overlay.index], overlay.word); return false; }
      if (event.key === "Escape") { event.preventDefault(); store.setOverlay(this.paneId, null); return false; }
      store.setOverlay(this.paneId, null);
    }
    if (overlay?.kind === "nl" && overlay.status === "ready" && overlay.command) {
      if (event.key === "Enter") { event.preventDefault(); store.setOverlay(this.paneId, null); this.replaceInput(overlay.command, event.ctrlKey); return false; }
      if (event.key === "Escape") { event.preventDefault(); store.setOverlay(this.paneId, null); return false; }
    }
    if ((overlay?.kind === "guard" || overlay?.kind === "nl" || overlay?.kind === "explain") && event.key === "Escape") {
      event.preventDefault(); store.setOverlay(this.paneId, null); return false;
    }
    if (overlay?.kind === "guard" && event.key === "Enter") { event.preventDefault(); return false; }

    const action = scopedShortcut(event, useSettingsStore.getState().shortcutOverrides, ["terminalInput"]);
    const normal = this.term.buffer.active.type === "normal";
    if ((action === "terminalPrevCommand" || action === "terminalNextCommand") && normal && !this.isAgent) {
      event.preventDefault();
      this.jump(action === "terminalPrevCommand" ? -1 : 1);
      return false;
    }
    if (action === "terminalHistorySearch" && this.atPrompt && !this.isAgent) {
      event.preventDefault();
      store.setOverlay(this.paneId, { kind: "history", query: this.promptInput()?.text ?? "" });
      return false;
    }
    if (action === "terminalComplete" && this.atPrompt && !this.isAgent) {
      event.preventDefault();
      void this.openCompletions();
      return false;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && this.atPrompt && !this.isAgent) {
      const input = this.promptInput();
      const text = input?.text.trim() ?? "";
      if (/^#\s*\S/.test(text) && text.replace(/^#\s*/, "").length >= 4 && useSettingsStore.getState().terminalAi.enableNaturalCommands) {
        event.preventDefault();
        void this.translate(text.replace(/^#\s*/, ""));
        return false;
      }
      const danger = dangerOf(text) ?? envDanger(this.paneId, text);
      if (danger) {
        event.preventDefault();
        store.setOverlay(this.paneId, { kind: "guard", command: text, reason: danger.reason });
        return false;
      }
    }
    return undefined;
  }

  /** The guard said yes: the Enter goes through now. */
  confirmGuarded() {
    useTerminalExtrasStore.getState().setOverlay(this.paneId, null);
    this.type("\r");
    this.term.focus();
  }

  // ---------- blocks ----------

  private onFinished(block: CommandBlock) {
    addHistory({ command: block.command, cwd: block.cwd, exitCode: block.exitCode, durationMs: block.startedAt && block.finishedAt ? block.finishedAt - block.startedAt : null, at: block.finishedAt ?? Date.now(), shell: this.shell });
    // a secret of the space printed on screen: say so once per command (the screen may be shared or recorded)
    if (!this.isRestoring?.()) {
      const leaked = secretsIn(this.paneId, block.output);
      if (leaked.length) pushAppToast({ title: t("Un secreto apareció en la terminal"), body: t("La salida de «{command}» muestra {names}. Cuidado al compartir la pantalla o una grabación.", { command: block.command.slice(0, 60), names: leaked.join(", ") }), tone: "error", dedupeKey: `secret-leak:${this.paneId}` });
    }
    // "port 3000 is already in use": offer to see who holds it and free it (TerminalPilotLayer listens)
    if (!this.isRestoring?.() && block.exitCode !== null && block.exitCode !== 0) {
      const port = busyPort(block.output.slice(-8000));
      if (port) window.dispatchEvent(new CustomEvent("maquina-port-busy", { detail: { paneId: this.paneId, port, command: block.command } }));
    }
    if (
      !this.isAgent &&
      !this.isRestoring?.() &&
      block.exitCode !== null &&
      block.exitCode !== 0 &&
      useSettingsStore.getState().terminalAi.autoExplainOnError &&
      !useTerminalExtrasStore.getState().pane(this.paneId).overlay
    ) {
      void this.explain(block.id);
    }
  }

  /** Scrolls to the previous or next command and selects it. */
  jump(direction: -1 | 1) {
    const store = useTerminalExtrasStore.getState();
    const buffer = this.term.buffer.active;
    const selected = this.blocks.blocks.find((b) => b.id === store.pane(this.paneId).selected);
    const from = selected && !selected.prompt.isDisposed ? selected.prompt.line : direction < 0 ? buffer.baseY + buffer.cursorY : buffer.viewportY;
    const target = this.blocks.neighbour(from, direction);
    if (!target) {
      if (direction > 0) { store.select(this.paneId, null); this.term.scrollToBottom(); }
      return;
    }
    store.select(this.paneId, target.id);
    this.term.scrollToLine(Math.max(0, target.prompt.line - 2));
  }

  block(id: number) { return this.blocks.blocks.find((b) => b.id === id); }

  async explain(id: number) {
    const block = this.block(id);
    if (!block) return;
    const store = useTerminalExtrasStore.getState();
    store.setOverlay(this.paneId, { kind: "explain", blockId: id, status: "loading" });
    try {
      const result = await explainFailure(block.command, block.output || this.blocks.readOutput(block), block.exitCode, { shell: this.shell, cwd: block.cwd });
      if (store.pane(this.paneId).overlay?.kind !== "explain") return;
      store.setOverlay(this.paneId, { kind: "explain", blockId: id, status: "ready", explanation: result.explanation, command: result.command, source: result.source });
    } catch (error) {
      store.setOverlay(this.paneId, { kind: "explain", blockId: id, status: "error", error: String(error).replace(/^Error:\s*/, "") });
    }
  }

  private async translate(request: string) {
    const store = useTerminalExtrasStore.getState();
    store.setOverlay(this.paneId, { kind: "nl", request, status: "loading" });
    try {
      const result = await commandFromSentence(request, { shell: this.shell, cwd: this.cwd() });
      if (store.pane(this.paneId).overlay?.kind !== "nl") return;
      if (!result.command) throw new Error(t("No se pudo convertir en un comando"));
      store.setOverlay(this.paneId, { kind: "nl", request, status: "ready", command: result.command, note: result.note, source: result.source });
    } catch (error) {
      store.setOverlay(this.paneId, { kind: "nl", request, status: "error", error: String(error).replace(/^Error:\s*/, "") });
    }
  }

  // ---------- completions ----------

  private sep() { return this.cwd().includes("\\") ? "\\" : "/"; }

  private async candidates(ctx: CompletionContext): Promise<string[]> {
    const cwd = this.cwd();
    if (ctx.kind === "flag") return flagCandidates(ctx.tool, ctx.sub);
    if (!cwd) return [];
    if (ctx.kind === "branch") {
      const refs = await gitRefs(cwd);
      return [...refs.local.map((r) => r.name), ...refs.remote.map((r) => r.name), ...refs.tags.map((r) => r.name)];
    }
    if (ctx.kind === "script") return packageScripts(await readTextFile(`${cwd.replace(/[\\/]+$/, "")}${this.sep()}package.json`).catch(() => ""));
    if (ctx.kind === "folder" || ctx.kind === "path") {
      const slash = Math.max(ctx.word.lastIndexOf("/"), ctx.word.lastIndexOf("\\"));
      const dirPart = slash >= 0 ? ctx.word.slice(0, slash + 1) : "";
      const absolute = /^[A-Za-z]:[\\/]|^[\\/]/.test(dirPart);
      const dir = absolute ? dirPart : `${cwd.replace(/[\\/]+$/, "")}${this.sep()}${dirPart}`;
      const entries = await listDirectory(dir || cwd).catch(() => []);
      return entries.filter((e) => ctx.kind === "path" || e.is_dir).map((e) => `${dirPart}${e.name}${e.is_dir ? (dirPart.includes("\\") ? "\\" : "/") : ""}`);
    }
    return [];
  }

  private cacheKey(ctx: CompletionContext) {
    const dir = ctx.kind === "folder" || ctx.kind === "path" ? ctx.word.slice(0, Math.max(ctx.word.lastIndexOf("/"), ctx.word.lastIndexOf("\\")) + 1) : "";
    return `${this.cwd()}|${ctx.kind}|${ctx.tool ?? ""}|${ctx.sub ?? ""}|${dir}`;
  }

  private async cached(ctx: CompletionContext): Promise<string[]> {
    const key = this.cacheKey(ctx);
    const hit = this.completions.get(key);
    if (hit && Date.now() - hit.at < 15_000) return hit.items;
    const items = await this.candidates(ctx).catch(() => []);
    this.completions.set(key, { at: Date.now(), items });
    return items;
  }

  /** Faded completion from the context (branches, scripts, folders…), when the history has none. */
  contextGhost(before: string): string {
    const ctx = contextOf(before);
    if (!ctx.kind || (!ctx.word && ctx.kind !== "flag")) return "";
    const key = this.cacheKey(ctx);
    const hit = this.completions.get(key);
    if (!hit || Date.now() - hit.at > 15_000) {
      if (!this.pendingFetch.has(key)) {
        this.pendingFetch.add(key);
        void this.cached(ctx).finally(() => { this.pendingFetch.delete(key); this.refreshGhost?.(); });
      }
      if (!hit) return "";
    }
    return completeWith(ctx.word, hit.items);
  }

  async openCompletions() {
    const store = useTerminalExtrasStore.getState();
    const input = this.promptInput();
    if (!input) return;
    const ctx = contextOf(input.before);
    if (!ctx.kind) { store.setOverlay(this.paneId, { kind: "complete", word: ctx.word, items: [], index: 0 }); return; }
    store.setOverlay(this.paneId, { kind: "complete", word: ctx.word, items: [], index: 0, loading: true });
    const items = filterCandidates(ctx.word, await this.cached(ctx));
    const overlay = store.pane(this.paneId).overlay;
    if (overlay?.kind === "complete") store.setOverlay(this.paneId, { kind: "complete", word: ctx.word, items, index: 0 });
  }

  acceptCompletion(item: string, word: string) {
    useTerminalExtrasStore.getState().setOverlay(this.paneId, null);
    if (item.toLowerCase().startsWith(word.toLowerCase())) this.type(item.slice(word.length));
    else this.type("\x7f".repeat([...word].length) + item);
    this.term.focus();
  }

  // ---------- output: watchers and recording ----------

  /** Raw output as it arrives from the shell (for recordings). */
  output(data: string) {
    if (this.recording) this.recording.frames.push([(performance.now() - this.recordStart) / 1000, data]);
  }

  private scheduleScan() {
    if (this.scanTimer) return;
    this.scanTimer = setTimeout(() => { this.scanTimer = undefined; this.scan(); }, 300);
  }

  private scan() {
    const watchers = useTerminalPrefsStore.getState().watchers.filter((w) => w.paneId === this.paneId);
    const buffer = this.term.buffer.active;
    const last = buffer.baseY + buffer.cursorY;
    if (!watchers.length || buffer.type !== "normal") { this.scanFrom = last; return; }
    const from = this.scanFrom < 0 || this.scanFrom > last ? last : this.scanFrom;
    const matchers = watchers.map((w) => [w, watcherMatcher(w)] as const).filter(([, m]) => m);
    for (let y = from; y <= last; y++) {
      const text = buffer.getLine(y)?.translateToString(true) ?? "";
      if (!text.trim()) continue;
      for (const [watcher, match] of matchers) {
        if (!match!(text)) continue;
        pushAppToast({ title: t("Apareció «{text}»", { text: watcher.text }), body: text.trim().slice(0, 200), tone: "done", paneId: this.paneId });
        if (watcher.once) useTerminalPrefsStore.getState().removeWatcher(watcher.id);
      }
    }
    // the cursor line may still grow: look at it again next time
    this.scanFrom = last;
  }

  startRecording(title: string) {
    this.recordStart = performance.now();
    this.recording = { width: this.term.cols, height: this.term.rows, startedAt: Date.now(), title, frames: [] };
    useTerminalExtrasStore.getState().setRecording(this.paneId, { startedAt: Date.now() });
  }

  stopRecording(): Recording | null {
    const recording = this.recording;
    this.recording = null;
    useTerminalExtrasStore.getState().setRecording(this.paneId, null);
    return recording;
  }
}

/** Sends the next queued task to an agent that just finished. Mounted once by the terminal view. */
export function runAgentQueues(): () => void {
  const seen = new Map<string, string>();
  return useTerminalAgentStore.subscribe((state) => {
    for (const [paneId, session] of Object.entries(state.sessions)) {
      const before = seen.get(paneId);
      seen.set(paneId, session.status);
      if (before === session.status) continue;
      if (session.status !== "done" && session.status !== "idle") continue;
      if (before !== "working") continue;
      const prefs = useTerminalPrefsStore.getState();
      if (prefs.paused[paneId] || !(prefs.queues[paneId] ?? []).length) continue;
      // over the space's daily budget, nothing is sent by itself
      if (automationPaused(workspaceOfPaneId(paneId))) continue;
      const next = prefs.dequeue(paneId);
      if (!next) continue;
      // a moment for the agent to settle its screen before the next task arrives
      setTimeout(() => {
        void writePtyData(paneId, next.text).then(() => new Promise((r) => setTimeout(r, 120))).then(() => writePtyData(paneId, "\r")).catch(() => {});
        pushAppToast({ title: t("Siguiente tarea para {agent}", { agent: session.name }), body: next.text.slice(0, 160), tone: "done", paneId });
      }, 800);
    }
  });
}
