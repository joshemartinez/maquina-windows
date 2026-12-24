import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Globe2, ImageOff, Loader2, ShieldCheck, ShoppingBag, Sparkles, X } from "lucide-react";
import { team, type TeamRequest } from "../../lib/team";
import { purchasePreview, purchasePrice } from "../../lib/purchaseApproval";
import { useLanguage } from "../../lib/i18n";
import "./purchaseApproval.css";

/** This card answers the real pending backend request; approving never skips its state checks. */
export const PurchaseApprovalCard: React.FC<{ req: TeamRequest }> = ({ req }) => {
  const lang = useLanguage(s => s.lang);
  const preview = purchasePreview(req);
  const price = purchasePrice(preview, lang === "es" ? "es-ES" : lang === "zh" ? "zh-CN" : "en-US");
  const [brokenImage, setBrokenImage] = useState(false);
  const [pending, setPending] = useState(false);
  const [decision, setDecision] = useState<"approved" | "cancelled" | null>(null);
  const [error, setError] = useState(false);
  const sending = useRef(false);
  useEffect(() => { setBrokenImage(false); }, [preview.imageUrl]);
  const respond = async (allow: boolean) => {
    if (sending.current || decision) return;
    sending.current = true; setPending(true); setError(false);
    try {
      await team.answer(req.id, { allow });
      setDecision(allow ? "approved" : "cancelled");
    } catch { setError(true); }
    finally { sending.current = false; setPending(false); }
  };
  const status = preview.phase === "card" ? "Uso de tarjeta" : preview.phase === "purchase" ? "Compra pendiente de aprobación" : "Revisión del pedido";
  return (
    <section className="purchase-approval-card" aria-label="Aprobación de compra" aria-busy={pending}>
      <header className="purchase-approval-heading"><ShoppingBag size={14} aria-hidden="true" /><span>{status}</span><span className="purchase-approval-pending-dot" aria-hidden="true" /></header>
      <div className="purchase-approval-product">
        <div className="purchase-approval-image">
          {preview.imageUrl && !brokenImage ? <img src={preview.imageUrl} alt={preview.title} referrerPolicy="no-referrer" onError={() => setBrokenImage(true)} />
            : <div className="purchase-approval-no-image"><ImageOff size={24} aria-hidden="true" /><span>Imagen no disponible</span></div>}
        </div>
        <div className="purchase-approval-description">
          <p className="purchase-approval-kind">{preview.kind === "service" ? <><Sparkles size={11} aria-hidden="true" />Servicio</> : preview.kind === "product" ? "Producto" : "Pedido"}</p>
          <h3 translate={preview.title === "Pedido en el comercio" ? undefined : "no"}>{preview.title}</h3>
          <p className="purchase-approval-merchant"><Globe2 size={11} aria-hidden="true" /><span translate="no">{preview.merchant}</span></p>
          <div className="purchase-approval-tags">
            {preview.quantity !== null && <span>Cantidad: <b translate="no">{preview.quantity}</b></span>}
            {preview.billing && <span>{preview.billing === "monthly" ? "Renovación mensual" : "Renovación anual"}</span>}
          </div>
        </div>
      </div>
      <div className="purchase-approval-amount">
        <span>{preview.total ? "Total del pedido" : "Precio observado"}</span>
        <strong translate={price ? "no" : undefined}>{price ?? "Precio no disponible"}</strong>
      </div>
      {!price && <p className="purchase-approval-price-note">El comercio no muestra un precio verificable. Revisa los detalles antes de aprobar.</p>}
      {!preview.total && price && <p className="purchase-approval-price-note">El total final puede incluir impuestos o envío. Revisa el pedido del comercio.</p>}
      {preview.phase === "card" ? <p className="purchase-approval-action">Compartir la tarjeta <b translate="no">•••• {preview.card ?? "—"}</b> con este comercio. Esta acción no confirma la compra.</p>
        : preview.action && <p className="purchase-approval-action"><span>Acción que autorizas:</span> <b translate="no">{preview.action}</b></p>}
      {preview.details && <details className="purchase-approval-details"><summary><span>Ver pedido de la página</span><ChevronDown size={13} aria-hidden="true" /></summary><p translate="no">{preview.details}</p></details>}
      <div className="purchase-approval-security"><ShieldCheck size={13} aria-hidden="true" /><span>Autorización de un solo uso. Si cambia el pedido, se vuelve a solicitar.</span></div>
      {error && <p className="purchase-approval-error" role="alert">No se pudo enviar tu respuesta. Inténtalo de nuevo.</p>}
      {decision ? <p className="purchase-approval-result" role="status">{decision === "approved" ? <><Check size={15} />Aprobación enviada. El bot comprobará el pedido antes de continuar.</> : <><X size={15} />Solicitud cancelada. No se autorizó la acción.</>}</p>
        : <div className="purchase-approval-buttons">
          <button type="button" className="purchase-approval-cancel" disabled={pending} onClick={() => void respond(false)}><X size={14} aria-hidden="true" />Cancelar</button>
          <button type="button" className="purchase-approval-approve" disabled={pending} onClick={() => void respond(true)}>{pending ? <Loader2 className="animate-spin" size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}<span>{pending ? "Enviando…" : "Aprobar"}</span></button>
        </div>}
    </section>
  );
};
