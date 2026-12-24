import { useEffect, useRef } from "react";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, LanguageDescription, syntaxHighlighting, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { gotoLine, highlightSelectionMatches, openSearchPanel, searchKeymap } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { crosshairCursor, drawSelection, dropCursor, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import type { BlameRange } from "../../lib/workbench/api";
import type { ConflictBlock } from "../../lib/workbench/conflicts";
import { blameInline, conflictLens, editorTheme, gitGutter, isUncommitted, setBaselineEffect, setBlameData, setGitBaseline } from "./cmExtensions";
import { relativeTime } from "./format";
import { t } from "../../lib/i18n";

export interface EditorSelectionInfo { line: number; column: number; fromLine: number; toLine: number; text: string }

export interface CodeEditorHandle {
  view: EditorView | null;
  search: () => void;
  goToLine: () => void;
  replaceAll: (text: string) => void;
}

interface Props {
  /** Identity of the open document; a new key shows another document (each keeps its undo history) */
  docKey: string;
  path: string;
  /** Current document text, including unsaved edits; restored only when `version` (or the key) changes */
  value: string;
  version: number;
  /** Keys of the documents still open, so closed ones are forgotten */
  openKeys: string[];
  readOnly?: boolean;
  baseline?: string | null;
  blame?: BlameRange[] | null;
  reveal?: { line: number; column?: number; nonce: number };
  fontSize: number;
  fontFamily: string;
  wrap: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  onCursor?: (info: EditorSelectionInfo) => void;
  onAskConflict?: (block: ConflictBlock, text: string) => void;
  onSendSelection?: () => void;
  handleRef?: React.MutableRefObject<CodeEditorHandle | null>;
}

const languageCache = new Map<string, Promise<LanguageSupport | null>>();
function languageFor(path: string): Promise<LanguageSupport | null> {
  const name = path.split(/[\\/]/).pop() ?? path;
  const description = LanguageDescription.matchFilename(languages, name);
  if (!description) return Promise.resolve(null);
  let loading = languageCache.get(description.name);
  if (!loading) { loading = description.load().catch(() => null); languageCache.set(description.name, loading); }
  return loading;
}

const describeBlame = (range: BlameRange) =>
  isUncommitted(range) ? t("Sin confirmar") : `${range.author}, ${relativeTime(range.timestamp * 1000)} · ${range.summary}`;

export function CodeEditor(props: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const keyRef = useRef("");
  const latest = useRef(props);
  latest.current = props;
  const compartments = useRef({ language: new Compartment(), wrap: new Compartment(), theme: new Compartment(), readOnly: new Compartment() });

  const baseExtensions = (path: string): Extension[] => {
    const c = compartments.current;
    return [
      lineNumbers(), gitGutter(), foldGutter(), highlightActiveLineGutter(), highlightSpecialChars(), history(), drawSelection(), dropCursor(),
      EditorState.allowMultipleSelections.of(true), indentOnInput(), syntaxHighlighting(classHighlighter), bracketMatching(), closeBrackets(),
      autocompletion(), rectangularSelection(), crosshairCursor(), highlightActiveLine(), highlightSelectionMatches(),
      blameInline(describeBlame),
      conflictLens((block, text) => latest.current.onAskConflict?.(block, text)),
      keymap.of([
        { key: "Mod-s", preventDefault: true, run: () => { latest.current.onSave(); return true; } },
        { key: "Mod-g", preventDefault: true, run: gotoLine },
        { key: "Mod-Alt-l", preventDefault: true, run: () => { latest.current.onSendSelection?.(); return true; } },
        ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab,
      ]),
      c.language.of([]),
      c.wrap.of(latest.current.wrap ? EditorView.lineWrapping : []),
      c.theme.of(editorTheme(latest.current.fontSize, latest.current.fontFamily)),
      c.readOnly.of(EditorState.readOnly.of(!!latest.current.readOnly)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && keyRef.current) latest.current.onChange(update.state.doc.toString());
        if ((update.selectionSet || update.docChanged) && latest.current.onCursor) {
          const state = update.state, main = state.selection.main, line = state.doc.lineAt(main.head);
          latest.current.onCursor({
            line: line.number, column: main.head - line.from + 1,
            fromLine: state.doc.lineAt(main.from).number, toLine: state.doc.lineAt(main.to).number,
            text: state.sliceDoc(main.from, main.to),
          });
        }
      }),
      EditorView.contentAttributes.of({ "aria-label": path.split(/[\\/]/).pop() ?? path }),
    ];
  };

  const makeState = (_key: string, path: string, value: string) => EditorState.create({ doc: value, extensions: baseExtensions(path) });

  const loadLanguage = (key: string, path: string) => {
    void languageFor(path).then((support) => {
      const view = viewRef.current;
      if (!support || !view || keyRef.current !== key) return;
      view.dispatch({ effects: compartments.current.language.reconfigure(support) });
    });
  };

  // one view for the component's life; documents swap in and out of it
  useEffect(() => {
    const view = new EditorView({ parent: hostRef.current! });
    viewRef.current = view;
    if (props.handleRef) props.handleRef.current = {
      view,
      search: () => openSearchPanel(view),
      goToLine: () => gotoLine(view),
      replaceAll: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
    };
    return () => { view.destroy(); viewRef.current = null; if (props.handleRef) props.handleRef.current = null; };
  }, []);

  // switch documents, keeping each one's state (undo history, cursor, scroll) for when it comes back
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const previous = keyRef.current;
    const replaceText = () => {
      if (view.state.doc.toString() === props.value) return;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: props.value }, userEvent: "reload" });
    };
    // while the key is empty, changes are not reported as edits
    keyRef.current = "";
    if (previous === props.docKey) replaceText();
    else {
      if (previous) states.current.set(previous, view.state);
      const saved = states.current.get(props.docKey);
      view.setState(saved ?? makeState(props.docKey, props.path, props.value));
      if (saved) replaceText();
      view.dispatch({ effects: [
        compartments.current.wrap.reconfigure(props.wrap ? EditorView.lineWrapping : []),
        compartments.current.theme.reconfigure(editorTheme(props.fontSize, props.fontFamily)),
        compartments.current.readOnly.reconfigure(EditorState.readOnly.of(!!props.readOnly)),
        setBaselineEffect(props.baseline ?? null),
      ] });
      loadLanguage(props.docKey, props.path);
    }
    keyRef.current = props.docKey;
  }, [props.docKey, props.version]);

  // forget the states of documents that were closed
  useEffect(() => {
    for (const key of [...states.current.keys()]) if (!props.openKeys.includes(key)) states.current.delete(key);
  }, [props.openKeys.join("|")]);
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: [
      compartments.current.wrap.reconfigure(props.wrap ? EditorView.lineWrapping : []),
      compartments.current.theme.reconfigure(editorTheme(props.fontSize, props.fontFamily)),
      compartments.current.readOnly.reconfigure(EditorState.readOnly.of(!!props.readOnly)),
    ] });
  }, [props.wrap, props.fontSize, props.fontFamily, props.readOnly]);

  useEffect(() => { if (viewRef.current) setGitBaseline(viewRef.current, props.baseline ?? null); }, [props.baseline, props.docKey]);
  useEffect(() => { if (viewRef.current) setBlameData(viewRef.current, props.blame ?? null); }, [props.blame, props.docKey]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !props.reveal) return;
    const doc = view.state.doc;
    const line = doc.line(Math.max(1, Math.min(props.reveal.line, doc.lines)));
    const pos = Math.min(line.from + Math.max(0, (props.reveal.column ?? 1) - 1), line.to);
    view.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    view.focus();
  }, [props.reveal?.nonce]);

  return <div ref={hostRef} className="wb-editor-host" onMouseDown={(event) => event.stopPropagation()} />;
}
