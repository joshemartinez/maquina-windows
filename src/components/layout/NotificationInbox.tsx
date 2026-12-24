import React, { useEffect, useRef, useState } from "react";
import { Bell, CheckCheck, Trash2, X } from "lucide-react";
import { useToasts } from "../../lib/toast";
import { currentLocale, t, useLanguage } from "../../lib/i18n";
import { AnchoredPopover } from "../ui/kit";
import { NotificationIcon, openNotification } from "./ToastHost";
import "./notificationInbox.css";

export const NotificationInbox: React.FC = () => {
  const history = useToasts((s) => s.history);
  const markAllRead = useToasts((s) => s.markAllRead);
  const clearHistory = useToasts((s) => s.clearHistory);
  useLanguage((s) => s.lang);
  const unread = history.filter((item) => !item.readAt).length;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const close = () => { setAnchor(null); triggerRef.current?.focus({ preventScroll: true }); };

  useEffect(() => {
    if (anchor) panelRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [anchor]);

  return (
    <div data-no-drag="true" className="shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-label={unread ? t("Notificaciones: {n} sin leer", { n: unread }) : t("Notificaciones")}
        title={t("Notificaciones")}
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        className={`notification-inbox-trigger btn-soft ${anchor ? "is-open" : ""}`}
        onClick={() => setAnchor((previous) => previous ? null : triggerRef.current!.getBoundingClientRect())}
      >
        <Bell size={15} aria-hidden="true" />
        {unread > 0 && <span className="notification-inbox-badge" aria-hidden="true" />}
      </button>
      {anchor && (
        <AnchoredPopover
          anchor={anchor}
          label={t("Bandeja de notificaciones")}
          width={Math.min(400, window.innerWidth - 16)}
          ignoreEl={triggerRef.current}
          onClose={close}
        >
          <div ref={panelRef} className="notification-inbox">
            <header className="notification-inbox-header">
              <div>
                <h2>{t("Notificaciones")}</h2>
                <p>{unread ? t("{n} sin leer", { n: unread }) : t("Todo al día")}</p>
              </div>
              <button type="button" className="notification-inbox-action" aria-label={t("Cerrar notificaciones")} onClick={close}><X size={15} /></button>
            </header>
            {history.length > 0 ? (
              <>
                <div className="notification-inbox-toolbar">
                  <button type="button" disabled={!unread} onClick={markAllRead}><CheckCheck size={13} />{t("Marcar todas como leídas")}</button>
                  <button type="button" onClick={clearHistory}><Trash2 size={13} />{t("Vaciar")}</button>
                </div>
                <ol className="notification-inbox-list">
                  {history.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        className={`notification-inbox-item is-${item.tone} ${item.readAt ? "" : "is-unread"}`}
                        onClick={() => {
                          openNotification(item);
                          if (item.onClick || item.botId || item.agentId || item.paneId) close();
                        }}
                      >
                        <NotificationIcon item={item} />
                        <span className="notification-inbox-copy">
                          <span className="notification-inbox-title">{item.title}</span>
                          {item.body && <span className="notification-inbox-body">{item.body}</span>}
                          <time dateTime={new Date(item.createdAt).toISOString()}>{new Date(item.createdAt).toLocaleString(currentLocale(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
                        </span>
                        {!item.readAt && <span className="notification-inbox-unread" aria-label={t("Sin leer")} />}
                      </button>
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <div className="notification-inbox-empty">
                <Bell size={26} strokeWidth={1.5} aria-hidden="true" />
                <p>{t("No hay notificaciones")}</p>
                <span>{t("Los avisos de la app se guardarán aquí.")}</span>
              </div>
            )}
          </div>
        </AnchoredPopover>
      )}
    </div>
  );
};
