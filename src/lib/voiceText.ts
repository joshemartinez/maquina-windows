import { EditorView } from "@codemirror/view";
import { findEditableRoot, setNativeInputValue } from "./spellcheck";

const textInputs = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

export function focusedVoiceField(): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active.matches(".xterm-helper-textarea")) return null;
  const field = findEditableRoot(active);
  if (field instanceof HTMLInputElement && !textInputs.has(field.type)) return null;
  if (field?.matches(":disabled, [readonly]") || field?.closest("[inert]")) return null;
  return field;
}

export function insertVoiceText(field: HTMLElement, text: string): boolean {
  const codeEditor = field.matches(".cm-content") ? EditorView.findFromDOM(field) : null;
  if (codeEditor) {
    if (codeEditor.state.readOnly) return false;
    codeEditor.dispatch(codeEditor.state.replaceSelection(text), { userEvent: "input.type", scrollIntoView: true });
    return true;
  }

  // Native insertion preserves the selection, undo history and input events.
  try {
    if (document.execCommand("insertText", false, text)) return true;
  } catch {
    // Fall back if the webview does not support the editing command.
  }

  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const start = field.selectionStart;
    const end = field.selectionEnd;
    if (start === null || end === null) return false;
    const insert = text.slice(0, field.maxLength < 0 ? text.length : Math.max(0, field.maxLength - field.value.length + end - start));
    setNativeInputValue(field, field.value.slice(0, start) + insert + field.value.slice(end), start + insert.length);
    return true;
  }

  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (!selection || !range || !field.contains(range.commonAncestorContainer)) return false;
  range.deleteContents();
  const inserted = document.createTextNode(text);
  range.insertNode(inserted);
  selection.collapse(inserted, text.length);
  field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  return true;
}
