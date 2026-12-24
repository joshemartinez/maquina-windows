import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Modal } from "../ui/kit";
import { t } from "../../lib/i18n";
import { closeMenuOnOutsidePress } from "../../lib/menuDismiss";

/** Small pieces shared by the project panel. */

export const WbButton = React.forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean; label: string }>(
  ({ active, label, className = "", type = "button", children, ...rest }, ref) => (
    <button ref={ref} type={type} title={label} aria-label={label} aria-pressed={active === undefined ? undefined : active}
      className={`wb-icon-btn${active ? " is-active" : ""} ${className}`} {...rest}>{children}</button>
  ));
WbButton.displayName = "WbButton";

export interface MenuItem {
  label: string;
  icon?: React.ReactNode;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  run?: () => void;
  separator?: boolean;
}

/** A right-click menu at the pointer, kept inside the window. */
export function ContextMenu({ at, items, onClose }: { at: { x: number; y: number }; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ x: Math.max(4, Math.min(at.x, window.innerWidth - r.width - 6)), y: Math.max(4, Math.min(at.y, window.innerHeight - r.height - 6)) });
    el.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")?.focus();
  }, [at.x, at.y]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); onClose(); }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const list = [...(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? [])];
        const i = list.indexOf(document.activeElement as HTMLElement);
        list[(i + (event.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
      }
    };
    window.addEventListener("keydown", key, true);
    const stop = closeMenuOnOutsidePress(() => ref.current, onClose);
    return () => { stop(); window.removeEventListener("keydown", key, true); };
  }, [onClose]);
  return createPortal(
    <div ref={ref} role="menu" className="wb-menu menu-glass" style={{ left: pos.x, top: pos.y }} onContextMenu={(e) => e.preventDefault()}>
      {items.map((item, i) => item.separator
        ? <div key={`s${i}`} className="wb-menu-sep" role="separator" />
        : <button key={item.label} type="button" role="menuitem" disabled={item.disabled} data-danger={item.danger ? "" : undefined}
          onClick={() => { onClose(); item.run?.(); }}>
          <span className="wb-menu-icon">{item.icon}</span><span className="wb-menu-label">{item.label}</span>{item.hint && <kbd>{item.hint}</kbd>}
        </button>)}
    </div>,
    document.body,
  );
}

export function useContextMenu() {
  const [menu, setMenu] = useState<{ at: { x: number; y: number }; items: MenuItem[] } | null>(null);
  const open = (event: React.MouseEvent | { clientX: number; clientY: number }, items: MenuItem[]) => {
    if ("preventDefault" in event) { event.preventDefault(); event.stopPropagation(); }
    setMenu({ at: { x: event.clientX, y: event.clientY }, items });
  };
  const element = menu ? <ContextMenu at={menu.at} items={menu.items} onClose={() => setMenu(null)} /> : null;
  return { open, element };
}

export interface ConfirmRequest { title: string; body?: React.ReactNode; confirm: string; danger?: boolean; run: () => void | Promise<void> }

export function ConfirmDialog({ request, onClose }: { request: ConfirmRequest; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return <Modal title={request.title} onClose={onClose} footer={<>
    <Button onClick={onClose}>{t("Cancelar")}</Button>
    <Button variant={request.danger ? "danger" : "primary"} disabled={busy} autoFocus onClick={async () => {
      setBusy(true);
      try { await request.run(); } finally { setBusy(false); onClose(); }
    }}>{request.confirm}</Button>
  </>}>{request.body && <div className="wb-dialog-body">{request.body}</div>}</Modal>;
}

export interface PromptRequest { title: string; label: string; value?: string; placeholder?: string; confirm: string; multiline?: boolean; validate?: (value: string) => string | null; run: (value: string) => void | Promise<void> }

export function PromptDialog({ request, onClose }: { request: PromptRequest; onClose: () => void }) {
  const [value, setValue] = useState(request.value ?? "");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    // select the name without its extension, like file managers do
    const dot = (request.value ?? "").lastIndexOf(".");
    if (!request.multiline) el.setSelectionRange(0, dot > 0 ? dot : (request.value ?? "").length);
  }, []);
  const submit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const problem = request.validate?.(value.trim()) ?? (value.trim() ? null : t("Escribe un valor"));
    if (problem) { setError(problem); return; }
    await request.run(request.multiline ? value : value.trim());
    onClose();
  };
  return <Modal title={request.title} onClose={onClose} onSubmit={submit} footer={<>
    <Button onClick={onClose}>{t("Cancelar")}</Button>
    <Button variant="primary" type="submit">{request.confirm}</Button>
  </>}>
    <label className="wb-field">
      <span>{request.label}</span>
      {request.multiline
        ? <textarea ref={inputRef} rows={6} value={value} placeholder={request.placeholder} onChange={(e) => { setValue(e.target.value); setError(null); }} />
        : <input ref={inputRef} value={value} placeholder={request.placeholder} spellCheck={false} onChange={(e) => { setValue(e.target.value); setError(null); }} />}
      {error && <small className="wb-field-error" role="alert">{error}</small>}
    </label>
  </Modal>;
}

/** One dialog at a time for a panel: `confirm(...)` / `prompt(...)` and the element to render. */
export function useDialogs() {
  const [confirmRequest, setConfirm] = useState<ConfirmRequest | null>(null);
  const [promptRequest, setPrompt] = useState<PromptRequest | null>(null);
  return {
    confirm: setConfirm,
    prompt: setPrompt,
    element: <>
      {confirmRequest && <ConfirmDialog request={confirmRequest} onClose={() => setConfirm(null)} />}
      {promptRequest && <PromptDialog request={promptRequest} onClose={() => setPrompt(null)} />}
    </>,
  };
}

/** A name for a new file or folder: one path segment Windows accepts. */
export function validName(name: string): string | null {
  if (!name) return t("Escribe un nombre");
  if (/[\\:*?"<>|]/.test(name) || name === "." || name === ".." || name.split("/").some((p) => p === ".." || p === "")) return t('El nombre no puede contener \\ : * ? " < > |');
  return null;
}

export const Spinner = ({ size = 14 }: { size?: number }) => <span className="wb-spinner" style={{ width: size, height: size }} aria-hidden />;

/** Colour of a git status letter. */
export const statusTone = (letter: string) => letter === "A" || letter === "?" ? "is-added" : letter === "D" ? "is-deleted" : letter === "U" || letter === "!" ? "is-conflict" : letter === "R" ? "is-renamed" : "is-modified";
