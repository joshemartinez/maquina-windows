// Shared page-side safeguards. No input values are used as accessible labels.
let mqRedactionCache = null;
function mqSensitive(e) {
  const hints = [e.type, e.autocomplete, e.name, e.id, e.placeholder, e.getAttribute?.('aria-label')].filter(Boolean).join(' ').toLowerCase();
  return e.hasAttribute?.('data-mq-private') || /password|contrase|cc-number|cc-csc|cc-cvc|cc-exp|one-time-code|\b(?:otp|totp|cvv|cvc|csc|2fa)\b|card.?number|numero.?tarjeta|número.?tarjeta/.test(hints);
}

function mqSensitiveValues() {
  const values = new Set();
  for (const root of mqRoots()) {
    for (const e of root.querySelectorAll('input,textarea,[contenteditable=true]')) {
      if (mqSensitive(e)) {
        e.setAttribute('data-mq-private', '1');
        const value = String(e.value || e.textContent || '');
        if (value) values.add(value);
      }
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function mqRedactText(raw) {
  let text = String(raw || '');
  for (const value of mqRedactionCache || mqSensitiveValues()) text = text.split(value).join('[protegido]');
  return text;
}

function mqSafeLabel(e) {
  const buttonValue = e.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(e.type || '') ? e.value : '';
  const text = e.getAttribute?.('aria-label') || e.placeholder || e.innerText || buttonValue || e.title || e.name || e.alt || '';
  return mqRedactText(text).trim().replace(/\s+/g, ' ').slice(0, 120) || (mqSensitive(e) ? 'Campo protegido' : '');
}

function mqVisibleText(root) {
  if (root.body) return root.body.innerText || '';
  const doc = root.ownerDocument || document;
  const walk = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts = [];
  while (walk.nextNode()) {
    const parent = walk.currentNode.parentElement;
    if (parent && !parent.closest('script,style,noscript,template') && mqSeen(parent)) parts.push(walk.currentNode.textContent);
  }
  return parts.join('\n');
}

function mqActionSnapshot(id) {
  mqRedactionCache = mqSensitiveValues();
  // WeakMap identities survive reads but change when a target node is replaced.
  if (window.__mqSecurity?.version !== 1) window.__mqSecurity = { version: 1, document: [...crypto.getRandomValues(new Uint32Array(4))].join('-'), nodes: new WeakMap(), privateValues: new WeakMap(), next: 0 };
  const state = window.__mqSecurity;
  const identity = e => { if (!e) return null; if (!state.nodes.has(e)) state.nodes.set(e, ++state.next); return state.nodes.get(e); };
  let active = document.activeElement;
  for (let depth = 0; active && depth < 8; depth++) {
    let nested;
    try { nested = active.shadowRoot?.activeElement || active.contentDocument?.activeElement; } catch {}
    if (!nested) break;
    active = nested;
  }
  const target = id ? mqFind(`[data-mq="${id}"]`) : active;
  const roots = mqRoots();
  const buttons = [], controls = [], fields = [], text = [];
  let card = false;
  for (const root of roots) {
    text.push(mqRedactText(mqVisibleText(root)));
    for (const e of root.querySelectorAll('button,a,input,textarea,select,[role=button]')) {
      if (!mqSeen(e)) continue;
      if (/cc-number|cc-csc|cc-cvc/.test(e.autocomplete || '') || /card.?number|card-number|cvv|cvc/.test([e.name, e.id].join(' '))) card = true;
      if (e.matches('button,a,[role=button],input[type=submit],input[type=button]')) {
        const label = mqSafeLabel(e);
        buttons.push(label); controls.push([identity(e), label, mqRedactText(e.href || ''), e.type || '']);
      }
      // Values participate in the approval fingerprint, but secrets never do.
      else {
        const sensitive = mqSensitive(e);
        let revision = null;
        if (sensitive) {
          let saved = state.privateValues.get(e);
          if (!saved || saved.value !== e.value) { saved = { value: e.value, revision: ++state.next }; state.privateValues.set(e, saved); }
          revision = saved.revision;
        }
        fields.push([identity(e), e.name || e.id || '', sensitive ? '[protegido]' : mqRedactText(e.value || ''), !!e.checked, revision]);
      }
    }
  }
  const content = text.join('\n');
  const pay = /\b(?:pagar|comprar|donar|suscribirse|pay|purchase|subscribe|donate)\b|place\s+order|buy\s+now|confirm.{0,20}(?:pedido|compra|pago|order|payment)|finalizar.{0,15}(?:pedido|compra)|realizar.{0,15}pedido|付款|支付|下单/i;
  const checkout = /(?:checkout|payment|billing|confirm[-_/]?order)/i.test(location.pathname);
  const order = /(?:total|importe|order summary|resumen.{0,15}pedido|a pagar|合计)[\s\S]{0,100}(?:[$€£¥]|\b(?:USD|EUR|MXN|ARS|COP|CLP|GBP)\b)/i.test(content);
  const targetPays = target?.matches('button,a,[role=button],input[type=submit],input[type=button]') && pay.test(mqSafeLabel(target));
  return {
    id, url: location.href, document: state.document, title: mqRedactText(document.title),
    target: target ? { node: identity(target), label: mqSafeLabel(target), tag: target.tagName, type: target.type || '', href: mqRedactText(target.href || ''), form: target.form?.action || '' } : null,
    active: id ? null : identity(active), fields, controls,
    payment: card || checkout || !!targetPays || (order && buttons.some(label => pay.test(label))),
    text: content.slice(0, 60000), truncated: content.length > 60000, purchase: mqPurchaseSummary(),
  };
}

function mqSameSnapshot(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && mqSameSnapshot(a[k], b[k]));
}

function mqVaultFocus(which, expected) {
  if (location.href !== expected || location.protocol !== 'https:') return 'security:page-changed';
  const e = mqFind(`[data-mq-${which}]`);
  if (!e) return 'missing';
  const origin = new URL(expected).origin;
  if (e.ownerDocument.location.origin !== origin || (e.form && new URL(e.form.action, expected).origin !== origin)) return 'security:form-origin';
  e.setAttribute('data-mq-private', '1');
  e.scrollIntoView({ block: 'center' }); e.focus({ preventScroll: true });
  if (typeof e.select === 'function') e.select();
  if (!e.isConnected || location.href !== expected) return 'security:page-changed';
  return 'ok';
}

function mqVaultFill(which, expected, value) {
  const focused = mqVaultFocus(which, expected);
  if (focused !== 'ok') return focused;
  const e = mqFind(`[data-mq-${which}]`);
  // The field is bound to this document. No keyboard input can spill into a newly navigated page.
  if (!e?.isConnected || location.href !== expected || e.ownerDocument.location.origin !== new URL(expected).origin) return 'security:page-changed';
  if (e.form && new URL(e.form.action, expected).origin !== new URL(expected).origin) return 'security:form-origin';
  const proto = e.ownerDocument.defaultView.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (!setter) return 'security:unsupported-field';
  setter.call(e, value);
  e.dispatchEvent(new Event('input', { bubbles: true }));
  e.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
}
