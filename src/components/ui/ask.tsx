import { Fragment, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t } from "../../lib/i18n";
import { Button, Modal } from "./kit";

export interface ConfirmQuestion { title: string; body?: ReactNode; confirm: string; danger?: boolean }
export interface TextQuestion { title: string; label: string; value?: string; placeholder?: string; confirm: string }

function ConfirmBox({ question, answer }: { question: ConfirmQuestion; answer: (yes: boolean) => void }) {
  return <Modal title={question.title} onClose={() => answer(false)} zIndex={1300} width="max-w-sm" footer={<>
    <Button onClick={() => answer(false)}>{t("Cancelar")}</Button>
    <Button variant={question.danger ? "danger" : "primary"} autoFocus onClick={() => answer(true)}>{question.confirm}</Button>
  </>}>{question.body && <div className="text-[12.5px] leading-relaxed text-neutral-400 break-words">{question.body}</div>}</Modal>;
}

function TextBox({ question, answer }: { question: TextQuestion; answer: (text: string | null) => void }) {
  const [value, setValue] = useState(question.value ?? "");
  const selected = useRef(false);
  const submit = (event: FormEvent) => { event.preventDefault(); if (value.trim()) answer(value.trim()); };
  return <Modal title={question.title} onClose={() => answer(null)} onSubmit={submit} zIndex={1300} footer={<>
    <Button onClick={() => answer(null)}>{t("Cancelar")}</Button>
    <Button variant="primary" type="submit" disabled={!value.trim()}>{question.confirm}</Button>
  </>}>
    <label className="block space-y-1.5 text-[12px] text-neutral-400">
      <span>{question.label}</span>
      <input ref={(el) => { if (el && !selected.current) { selected.current = true; el.focus(); el.select(); } }} value={value} placeholder={question.placeholder} spellCheck={false}
        onChange={(event) => setValue(event.target.value)} className="h-9 w-full rounded-lg border border-neutral-800 bg-neutral-900 px-3 text-[13px] text-white outline-none focus:border-[var(--tint)]" />
    </label>
  </Modal>;
}

let root: Root | null = null;
let last: Promise<unknown> = Promise.resolve();
let asked = 0;

/** Shows one box at a time over whatever is open, and gives the focus back to where it was. */
function show<T>(box: (answer: (value: T) => void) => ReactNode): Promise<T> {
  const turn = last.then(() => new Promise<T>((resolve) => {
    if (!root) {
      const host = document.createElement("div");
      host.dataset.askHost = "";
      document.body.append(host);
      root = createRoot(host);
    }
    const before = document.activeElement;
    // a key of its own: a question asked right after another must not inherit what was typed in the first
    root.render(<Fragment key={++asked}>{box((value) => {
      root!.render(null);
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
      resolve(value);
    })}</Fragment>);
  }));
  last = turn;
  return turn;
}

/**
 * The app's own yes/no question, for code that needs the answer before going on. The browser's `confirm()` looks
 * foreign, is not translated and stops every terminal and animation in the window while it is open.
 */
export const askConfirm = (question: ConfirmQuestion): Promise<boolean> => show<boolean>((answer) => <ConfirmBox question={question} answer={answer} />);

/** What to ask before leaving a file with changes behind. */
export const UNSAVED = (): ConfirmQuestion => ({ title: t("Cambios sin guardar"), body: t("Hay cambios sin guardar. ¿Descartarlos?"), confirm: t("Descartar"), danger: true });

/** Asks for a line of text; null when it is cancelled. */
export const askText = (question: TextQuestion): Promise<string | null> => show<string | null>((answer) => <TextBox question={question} answer={answer} />);
