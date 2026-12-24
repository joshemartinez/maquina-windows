import { Chunk } from "@codemirror/merge";
import { RangeSetBuilder, StateEffect, StateField, Text, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, GutterMarker, ViewPlugin, WidgetType, gutter, showTooltip, type DecorationSet, type Tooltip, type ViewUpdate } from "@codemirror/view";
import { findConflicts, type ConflictBlock, type ConflictChoice } from "../../lib/workbench/conflicts";
import type { BlameRange } from "../../lib/workbench/api";
import { t } from "../../lib/i18n";

/** The editor's look follows the app's theme through CSS variables (colours of the syntax are in workbench.css). */
export function editorTheme(fontSize: number, fontFamily: string): Extension {
  return EditorView.theme({
    "&": { height: "100%", fontSize: `${fontSize}px`, color: "var(--foreground)", backgroundColor: "transparent" },
    ".cm-scroller": { fontFamily, lineHeight: "1.6", overflow: "auto" },
    ".cm-content": { caretColor: "var(--tint)", padding: "6px 0" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--tint)", borderLeftWidth: "2px" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: "color-mix(in srgb, var(--tint) 24%, transparent) !important" },
    ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--foreground) 4%, transparent)" },
    ".cm-gutters": { backgroundColor: "transparent", color: "color-mix(in srgb, var(--foreground) 38%, transparent)", border: "none" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--foreground)" },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 10px", minWidth: "32px" },
    ".cm-foldPlaceholder": { backgroundColor: "color-mix(in srgb, var(--foreground) 10%, transparent)", border: "none", color: "var(--muted-foreground)" },
    ".cm-matchingBracket": { backgroundColor: "color-mix(in srgb, var(--tint) 20%, transparent)", outline: "1px solid color-mix(in srgb, var(--tint) 45%, transparent)" },
    ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, #f5b400 30%, transparent)" },
    ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, #f5b400 55%, transparent)" },
    ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--tint) 14%, transparent)" },
    ".cm-panels": { backgroundColor: "var(--card)", color: "var(--foreground)", borderColor: "var(--border)" },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
    ".cm-panel.cm-search": { padding: "6px 8px", fontSize: "12px" },
    ".cm-panel.cm-search input, .cm-panel.cm-gotoLine input": { background: "var(--background)", color: "var(--foreground)", border: "1px solid var(--border)", borderRadius: "6px", padding: "2px 6px" },
    ".cm-panel.cm-search button, .cm-panel.cm-gotoLine button": { background: "color-mix(in srgb, var(--foreground) 7%, transparent)", color: "var(--foreground)", border: "none", borderRadius: "6px", padding: "2px 8px", backgroundImage: "none" },
    ".cm-tooltip": { backgroundColor: "var(--popover)", color: "var(--popover-foreground, var(--foreground))", border: "1px solid var(--border)", borderRadius: "8px", boxShadow: "var(--shadow-md)" },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "transparent", color: "inherit", boxShadow: "inset 0 0 0 1.5px var(--tint)", borderRadius: "5px" },
  });
}

// ---------- git changes in the gutter ----------

const setBaseline = StateEffect.define<string | null>();
const openChunk = StateEffect.define<number | null>();

interface GitGutterState { base: Text | null; chunks: readonly Chunk[]; open: number | null }

const gitChanges = StateField.define<GitGutterState>({
  create: () => ({ base: null, chunks: [], open: null }),
  update(value, tr) {
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setBaseline)) {
        const base = effect.value === null ? null : Text.of(effect.value.replace(/\r\n/g, "\n").split("\n"));
        next = { base, chunks: base ? Chunk.build(base, tr.state.doc) : [], open: null };
      } else if (effect.is(openChunk)) next = { ...next, open: effect.value };
    }
    if (tr.docChanged && next === value && value.base) next = { ...value, chunks: Chunk.updateB(value.chunks, value.base, tr.state.doc, tr.changes), open: null };
    return next;
  },
  provide: (field) => showTooltip.from(field, (value) => value.open === null ? null : chunkTooltip(value, value.open)),
});

/** Gives the editor the file as it is in the last commit, so its changes show in the gutter (null: no git). */
export const setGitBaseline = (view: EditorView, text: string | null) => view.dispatch({ effects: setBaseline.of(text) });
export const setBaselineEffect = (text: string | null) => setBaseline.of(text);

class ChangeMarker extends GutterMarker {
  constructor(readonly kind: "added" | "modified" | "deleted") { super(); }
  eq(other: ChangeMarker) { return other.kind === this.kind; }
  elementClass = "";
  toDOM() { const el = document.createElement("div"); el.className = `cm-git-mark is-${this.kind}`; return el; }
}
const MARKS = { added: new ChangeMarker("added"), modified: new ChangeMarker("modified"), deleted: new ChangeMarker("deleted") };

function chunkAt(state: EditorState, pos: number): number {
  const { chunks } = state.field(gitChanges);
  const line = state.doc.lineAt(Math.min(pos, state.doc.length));
  return chunks.findIndex((c) => {
    const from = state.doc.lineAt(Math.min(c.fromB, state.doc.length)).from;
    const to = Math.min(c.endB, state.doc.length);
    return line.from >= from && line.from <= to;
  });
}

/** Puts the chunk's lines back as they were in the last commit. */
function revertChunk(view: EditorView, chunk: Chunk, base: Text) {
  const docLen = view.state.doc.length, baseLen = base.length;
  let from = Math.min(chunk.fromB, docLen);
  const to = Math.min(chunk.toB, docLen);
  let insert = base.sliceString(Math.min(chunk.fromA, baseLen), Math.min(chunk.toA, baseLen));
  if (chunk.toB > docLen) {
    if (chunk.fromB > docLen) insert = `\n${insert}`;
    else if (insert === "" && from > 0) from -= 1;
  }
  view.dispatch({ changes: { from, to, insert }, effects: openChunk.of(null), userEvent: "revert" });
}

function chunkTooltip(value: GitGutterState, index: number): Tooltip | null {
  const chunk = value.chunks[index];
  const base = value.base;
  if (!chunk || !base) return null;
  return {
    pos: chunk.fromB,
    above: false,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "cm-git-peek";
      const old = base.sliceString(Math.min(chunk.fromA, base.length), Math.min(chunk.endA, base.length));
      const head = document.createElement("div");
      head.className = "cm-git-peek-head";
      const label = document.createElement("span");
      label.textContent = old ? t("Antes en el último commit") : t("Líneas nuevas");
      const revert = document.createElement("button");
      revert.type = "button";
      revert.textContent = t("Revertir este cambio");
      revert.onclick = () => revertChunk(view, chunk, base);
      const close = document.createElement("button");
      close.type = "button";
      close.textContent = "✕";
      close.setAttribute("aria-label", t("Cerrar"));
      close.onclick = () => view.dispatch({ effects: openChunk.of(null) });
      head.append(label, revert, close);
      dom.append(head);
      if (old) {
        const pre = document.createElement("pre");
        pre.textContent = old.length > 4000 ? `${old.slice(0, 4000)}…` : old;
        dom.append(pre);
      }
      return { dom };
    },
  };
}

function gitMarkers(state: EditorState) {
  const builder = new RangeSetBuilder<GutterMarker>();
  const { chunks } = state.field(gitChanges);
  const doc = state.doc;
  const marks: [number, GutterMarker][] = [];
  for (const chunk of chunks) {
    if (chunk.fromB === chunk.toB || chunk.fromB > doc.length) {
      marks.push([doc.lineAt(Math.min(chunk.fromB, doc.length)).from, MARKS.deleted]);
      continue;
    }
    const kind = chunk.fromA === chunk.toA ? MARKS.added : MARKS.modified;
    const first = doc.lineAt(chunk.fromB).number;
    const last = doc.lineAt(Math.min(chunk.endB, doc.length)).number;
    for (let n = first; n <= last; n++) marks.push([doc.line(n).from, kind]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  let previous = -1;
  for (const [pos, mark] of marks) { if (pos !== previous) builder.add(pos, pos, mark); previous = pos; }
  return builder.finish();
}

export function gitGutter(): Extension {
  return [
    gitChanges,
    gutter({
      class: "cm-git-gutter",
      markers: (view) => gitMarkers(view.state),
      initialSpacer: () => MARKS.added,
      domEventHandlers: {
        mousedown(view, line) {
          const index = chunkAt(view.state, line.from);
          if (index < 0) return false;
          const open = view.state.field(gitChanges).open;
          view.dispatch({ effects: openChunk.of(open === index ? null : index) });
          return true;
        },
      },
    }),
  ];
}

// ---------- blame ----------

const setBlame = StateEffect.define<BlameRange[] | null>();
const blameField = StateField.define<BlameRange[] | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setBlame)) return effect.value;
    // line numbers move with edits: the owner refreshes it after a pause
    return value;
  },
});

export const setBlameData = (view: EditorView, blame: BlameRange[] | null) => view.dispatch({ effects: setBlame.of(blame) });

export function blameAt(state: EditorState, lineNumber: number): BlameRange | null {
  const blame = state.field(blameField, false);
  return blame?.find((range) => lineNumber >= range.start && lineNumber < range.start + range.count) ?? null;
}

const ZERO = /^0+$/;
export const isUncommitted = (range: BlameRange) => ZERO.test(range.hash);

class BlameWidget extends WidgetType {
  constructor(readonly text: string) { super(); }
  eq(other: BlameWidget) { return other.text === this.text; }
  toDOM() { const el = document.createElement("span"); el.className = "cm-blame-inline"; el.textContent = this.text; return el; }
  ignoreEvent() { return true; }
}

export function blameInline(describe: (range: BlameRange) => string): Extension {
  return [
    blameField,
    ViewPlugin.fromClass(class {
      decorations: DecorationSet;
      constructor(view: EditorView) { this.decorations = this.build(view); }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.transactions.some((tr) => tr.effects.some((e) => e.is(setBlame)))) this.decorations = this.build(update.view);
      }
      build(view: EditorView) {
        const state = view.state;
        const line = state.doc.lineAt(state.selection.main.head);
        const range = blameAt(state, line.number);
        if (!range || !state.selection.main.empty) return Decoration.none;
        return Decoration.set([Decoration.widget({ widget: new BlameWidget(describe(range)), side: 1 }).range(line.to)]);
      }
    }, { decorations: (plugin) => plugin.decorations }),
  ];
}

// ---------- conflicts ----------

function pickConflict(view: EditorView, block: ConflictBlock, choice: ConflictChoice) {
  const doc = view.state.doc;
  if (block.end + 1 > doc.lines) return;
  const from = doc.line(block.start + 1).from;
  let to = doc.line(block.end + 1).to;
  const kept = choice === "ours" ? block.ours : choice === "theirs" ? block.theirs : choice === "both" ? [...block.ours, ...block.theirs] : [];
  if (!kept.length && to < doc.length) to += 1;
  view.dispatch({ changes: { from, to, insert: kept.join("\n") }, userEvent: "input.conflict" });
}

class ConflictActions extends WidgetType {
  constructor(readonly block: ConflictBlock, readonly onAsk?: (block: ConflictBlock, text: string) => void) { super(); }
  eq(other: ConflictActions) { return other.block.start === this.block.start && other.block.end === this.block.end && other.block.ours.join("\n") === this.block.ours.join("\n") && other.block.theirs.join("\n") === this.block.theirs.join("\n"); }
  toDOM(view: EditorView) {
    const bar = document.createElement("div");
    bar.className = "cm-conflict-bar";
    const add = (label: string, run: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.onmousedown = (event) => event.preventDefault();
      b.onclick = run;
      bar.append(b);
    };
    add(t("Quedarse con la actual"), () => pickConflict(view, this.block, "ours"));
    add(t("Quedarse con la entrante"), () => pickConflict(view, this.block, "theirs"));
    add(t("Quedarse con ambas"), () => pickConflict(view, this.block, "both"));
    if (this.onAsk) add(t("Pedir a un agente"), () => this.onAsk!(this.block, view.state.doc.toString()));
    return bar;
  }
  ignoreEvent() { return true; }
}

function conflictDecorations(state: EditorState, onAsk?: (block: ConflictBlock, text: string) => void): DecorationSet {
  const text = state.doc.toString();
  if (!text.includes("<<<<<<<")) return Decoration.none;
  const doc = state.doc;
  const builder = new RangeSetBuilder<Decoration>();
  for (const block of findConflicts(text)) {
    if (block.end + 1 > doc.lines) continue;
    const at = doc.line(block.start + 1).from;
    builder.add(at, at, Decoration.widget({ widget: new ConflictActions(block, onAsk), side: -1, block: true }));
    for (let i = block.start; i <= block.end; i++) {
      const line = doc.line(i + 1);
      const cls = i === block.start || i === block.separator || i === block.end || i === block.base ? "cm-conflict-marker"
        : i < (block.base ?? block.separator) ? "cm-conflict-ours" : block.base !== undefined && i < block.separator ? "cm-conflict-base" : "cm-conflict-theirs";
      builder.add(line.from, line.from, Decoration.line({ class: cls }));
    }
  }
  return builder.finish();
}

/** Conflict blocks get their sides coloured and a bar of buttons to keep one, the other or both. */
export function conflictLens(onAsk?: (block: ConflictBlock, text: string) => void): Extension {
  return StateField.define<DecorationSet>({
    create: (state) => conflictDecorations(state, onAsk),
    update: (value, tr) => tr.docChanged ? conflictDecorations(tr.state, onAsk) : value,
    provide: (field) => EditorView.decorations.from(field),
  });
}
