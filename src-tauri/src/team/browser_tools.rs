//! The bots' browser: each bot gets a Maquina browser window of its own that it can open, read and act on, and that
//! the user can watch and take over (to sign in). It shares sign-ins with Maquina's embedded browser.
//!
//! Every site a bot works on needs the user's OK the first time (unless the bot has full permission): what a page
//! shows can be private, and acting on it is acting as the user.
//!
//! Reads reach inside open shadow roots and same-origin iframes, wait for skeleton loaders to settle, refuse cookie
//! banners (never accept one) and report anti-bot interstitials so the bot hands the page to the user instead of
//! fighting it. Clicks and typing prefer real browser input (trusted CDP events) and fall back to page scripts.

use super::files::{self, FOLDER};
use super::{parse_caller, Team};
use serde_json::{json, Value};

/// A bot's browser tabs: which exist and which one its tools act on. Tab 1 is the webview the bot always had
/// (`bot-browser-<agent>`); the rest are `bot-browser-<agent>-<n>`, so old state keeps working.
#[derive(Default, Clone)]
pub struct BotTabs {
    pub tabs: Vec<u32>,
    pub active: u32,
    secrets: super::browser_security::SecretRedactor,
    private_tabs: std::collections::HashSet<u32>,
    payment_tabs: std::collections::HashSet<u32>,
    action_lock: std::sync::Arc<parking_lot::Mutex<()>>,
    purchase: Option<Value>,
}

/// One tab as the UI and the bot see it.
#[derive(serde::Serialize, Clone, Debug)]
pub struct TabView {
    pub tab: u32,
    pub url: String,
    pub title: String,
}

/// The windows the bots browse in; a trait so the tests can stand in for WebView2. Every page action takes the
/// tab it acts on (1-based); the tab management calls create, list and close them.
pub trait BrowserPort: Send + Sync {
    /// Opens (or reuses) the tab's window on a page; `title` names the window
    fn open(&self, agent: &str, tab: u32, title: &str, url: &str) -> Result<(), String>;
    /// The page's script result, as the JSON text the engine gives
    fn script(&self, agent: &str, tab: u32, js: &str) -> Result<String, String>;
    fn screenshot(&self, agent: &str, tab: u32) -> Result<Vec<u8>, String>;
    fn back(&self, agent: &str, tab: u32) -> Result<(), String>;
    /// Puts the window in front of the user
    fn show(&self, agent: &str) -> Result<(), String>;
    /// The address the tab shows, if it is open
    fn current_url(&self, agent: &str, tab: u32) -> Option<String>;
    /// The tab's address and title, if its window is open
    fn tab_status(&self, agent: &str, tab: u32) -> Option<(String, String)>;
    /// Creates the window of a new tab, hidden like the first one
    fn tab_open(&self, agent: &str, tab: u32, title: &str, url: &str) -> Result<(), String>;
    /// Closes the tab's window for good
    fn tab_close(&self, agent: &str, tab: u32) -> Result<(), String>;
    /// Clicks the element the `js` prepared (scroll, focus, coordinates) with real browser input — trusted events,
    /// what a person's mouse produces. Err means it is not available here: the caller falls back to the page script.
    fn click_trusted(&self, _agent: &str, _tab: u32, _js: &str) -> Result<String, String> {
        Err("Entrada real no disponible".into())
    }
    /// Types into the field the `js` prepared (scroll, focus, selection) with real keyboard input; `submit` presses
    /// Enter. Err means it is not available here: the caller falls back to the page script.
    fn type_trusted(&self, _agent: &str, _tab: u32, _js: &str, _text: &str, _submit: bool) -> Result<String, String> {
        Err("Entrada real no disponible".into())
    }
    /// Fills the login fields the prepare script found, bound to the validated document, straight from the vault: the
    /// credentials go from the caller to the page and never through a model. Answers "user+pass", "user", "pass"
    /// or "code" (the page asks for a 2FA code instead).
    fn fill_login(&self, _agent: &str, _tab: u32, _prepare: &str, _focus_user: &str, _focus_pass: &str, _username: &str, _password: &str) -> Result<String, String> {
        Err("Relleno de credenciales no disponible".into())
    }
    /// Fills a one-time code into the validated field; never interprets secret characters as keyboard commands.
    fn fill_code(&self, _agent: &str, _tab: u32, _focus: &str, _code: &str) -> Result<(), String> {
        Err("Relleno de códigos no disponible".into())
    }
    /// Fills the card fields the prepare found, bound to the validated document, straight from the vault: the number and
    /// CVC go from the caller to the page and never through a model. `focus` holds the number/name/expiry/cvc focus
    /// scripts in that order; answers with the names of the fields it filled, comma-separated.
    fn fill_card(&self, _agent: &str, _tab: u32, _prepare: &str, _focus: [&str; 4], _number: &str, _holder: &str, _expiry: &str, _cvc: &str) -> Result<String, String> {
        Err("Relleno de tarjetas no disponible".into())
    }
    /// Presses a key or combo ("enter", "ctrl+a", "shift+tab") with real keyboard input.
    fn press_key(&self, _agent: &str, _tab: u32, _combo: &str) -> Result<(), String> {
        Err("Entrada real no disponible".into())
    }
    /// Hovers the element the `js` prepared (it answers with its coordinates), with a real mouse move.
    fn hover(&self, _agent: &str, _tab: u32, _js: &str) -> Result<(), String> {
        Err("Entrada real no disponible".into())
    }
    /// Drags from one element to another; the `js` answers with both centers.
    fn drag(&self, _agent: &str, _tab: u32, _js: &str) -> Result<(), String> {
        Err("Entrada real no disponible".into())
    }
    /// Puts a local file into the page's numbered file input, through the DevTools protocol.
    fn upload(&self, _agent: &str, _tab: u32, _id: u64, _path: &str) -> Result<(), String> {
        Err("Subida de archivos no disponible".into())
    }
}

/// Page-side helpers every script shares: document roots that pierce open shadow roots and same-origin iframes,
/// visibility, short labels and find-by-number. Modern pages hide their buttons in shadow DOM and frames; a plain
/// `document.querySelector` sees none of them.
const MQ_PRELUDE: &str = concat!(include_str!("browser_security.js"), include_str!("browser_purchase.js"), r#"
const mqRoots = () => {
  const out = [];
  const walk = (root, depth) => {
    if (!root || out.length >= 60 || depth < 0) return;
    out.push(root);
    let all = [];
    try { all = [...root.querySelectorAll('*')]; } catch { return; }
    for (const el of all) {
      if (el.shadowRoot) walk(el.shadowRoot, depth - 1);
      if (out.length >= 60) return;
    }
    let frames = [];
    try { frames = [...root.querySelectorAll('iframe')]; } catch {}
    for (const f of frames) {
      try { if (f.contentDocument) walk(f.contentDocument, depth - 1); } catch {}
      if (out.length >= 60) return;
    }
  };
  walk(document, 4);
  return out;
};
const mqSeen = (e) => { try { const r = e.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return false; const s = getComputedStyle(e); return s.visibility !== 'hidden' && s.display !== 'none'; } catch { return false; } };
const mqLabel = (e) => mqSafeLabel(e);
const mqFind = (sel) => { for (const root of mqRoots()) { try { const e = root.querySelector(sel); if (e) return e; } catch {} } return null; };
"#);

/// Reads the page: text, title and the visible interactive elements, numbered for click/type. It refuses a cookie
/// banner first (a whole-label reject, never an accept), waits out skeleton loaders, and reports an anti-bot
/// interstitial so the bot asks the user to take over instead of fighting it. Returns a Promise: the engine waits
/// for it, so the settle wait happens inside the page.
fn read_js() -> String {
    let mut s = String::from("(async () => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(
        r#"
  // refuse the cookie banner once per page: only a button whose whole label rejects optional cookies, sitting in a
  // dialog, a fixed/sticky box or a consent-looking container. It never accepts, so a banner with no reject stays.
  if (!window.__mqConsent) {
    window.__mqConsent = true;
    const REJECT = /^(reject all|reject all cookies|reject cookies|reject optional cookies|decline all|decline cookies|decline|refuse all|refuse cookies|refuse|only necessary|only necessary cookies|necessary cookies only|rechazar todo|rechazar cookies|rechazar|solo necesarias|solo las necesarias|solo cookies necesarias|sólo las necesarias|rejeitar tudo|rejeitar cookies|recusar tudo|nur notwendige|nur erforderliche|refuser tout|refuser les cookies|refuser|拒絕全部|すべて拒否|必要なクッキーのみ)$/i;
    let clicked = false;
    for (const root of mqRoots()) {
      if (clicked) break;
      let cands = [];
      try { cands = [...root.querySelectorAll('button,[role=button],input[type=button],input[type=submit]')]; } catch { continue; }
      for (const b of cands) {
        if (!mqSeen(b) || !REJECT.test(mqLabel(b))) continue;
        let p = b.parentElement, box = false;
        while (p && p !== document.body) {
          const st = getComputedStyle(p);
          if (p.matches('dialog,[role=dialog],[aria-modal=true]') || st.position === 'fixed' || st.position === 'sticky') { box = true; break; }
          p = p.parentElement;
        }
        if (!box) continue;
        try { b.click(); } catch {}
        clicked = true;
        break;
      }
    }
  }
  // wait out skeleton loaders (max 2 s): reading placeholders makes the bot answer with prices that are not there yet
  const mqBusy = () => { try { return !!document.querySelector('[aria-busy="true"],[class*="skeleton" i],[class*="shimmer" i]'); } catch { return false; } };
  if (mqBusy()) {
    const until = Date.now() + 2000;
    while (Date.now() < until && mqBusy()) { await new Promise((r) => setTimeout(r, 200)); }
    await new Promise((r) => setTimeout(r, 150));
  }
  mqRedactionCache = mqSensitiveValues();
  // number the visible interactive elements across every root
  for (const root of mqRoots()) { try { root.querySelectorAll('[data-mq]').forEach((e) => e.removeAttribute('data-mq')); } catch {} }
  const els = [];
  for (const root of mqRoots()) {
    let found = [];
    try { found = [...root.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=switch],[role=checkbox],[contenteditable=true],[contenteditable=""]')]; } catch { continue; }
    for (const e of found) {
      if (els.length >= 150) break;
      if (!mqSeen(e) || e.hasAttribute('data-mq')) continue;
      els.push(e);
    }
  }
  els.forEach((e, i) => e.setAttribute('data-mq', String(i + 1)));
  let text = (document.body ? document.body.innerText : '') || '';
  for (const root of mqRoots()) {
    if (root === document) continue;
    try { const t = mqVisibleText(root); if (t.trim() && text.length < 15000) text += '\n\n' + t; } catch {}
  }
  text = mqRedactText(text).replace(/\n{3,}/g, '\n\n').slice(0, 15000);
  // an anti-bot interstitial only counts on a short page that names a check or a challenge vendor: a long page that
  // merely mentions one is content, not a wall
  let challenge = null;
  if (text.trim().length < 600) {
    const html = (document.documentElement ? document.documentElement.outerHTML : '').slice(0, 60000);
    const vendor = (html.match(/cf-chl|challenge-platform|datadome|captcha-delivery|_pxhd|px-captcha|perimeterx|imperva|incapsula|awswaf/i) || [''])[0] || null;
    if (vendor || /verify (that )?you are (a )?human|checking your browser|verificando (tu|su) navegador|verifique que|comprueba que eres humano|unusual traffic|tráfico inusual|attention required/i.test(text)) challenge = vendor || 'bot-check';
  }
  const checkout = mqActionSnapshot(0);
  return { url: mqRedactText(location.href), title: mqRedactText(document.title), text: mqRedactText(text), challenge, payment: checkout.payment, purchase: checkout.purchase, elements: els.map((e, i) => ({ id: i + 1, tag: e.tagName.toLowerCase(), type: e.type || e.getAttribute('role') || '', label: mqLabel(e), href: mqRedactText(e.href || '') })) };
})()"#,
    );
    s
}

/// Clicks the numbered element (page-script fallback: a synthetic click).
fn click_js(id: u64) -> String {
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(&format!(
        r#"
  const e = mqFind('[data-mq="{id}"]');
  if (!e) return 'missing';
  e.click();
  return 'ok';
}})()"#
    ));
    s
}

/// Prepares the numbered element for a real click: scrolls it into view, focuses it and returns its center in
/// viewport coordinates, which is where the trusted mouse event lands.
fn prepare_click_js(id: u64) -> String {
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(&format!(
        r#"
  const e = mqFind('[data-mq="{id}"]');
  if (!e) return 'missing';
  try {{ e.scrollIntoView({{ block: 'center' }}); }} catch {{}}
  try {{ e.focus({{ preventScroll: true }}); }} catch {{}}
  const r = e.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return 'hidden';
  return JSON.stringify({{ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }});
}})()"#
    ));
    s
}

/// Prepares the numbered field for real typing: scrolls, focuses and selects what is there, so the keystrokes replace it.
fn prepare_type_js(id: u64) -> String {
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(&format!(
        r#"
  const e = mqFind('[data-mq="{id}"]');
  if (!e) return 'missing';
  if (mqSensitive(e)) return 'security:protected-field';
  try {{ e.scrollIntoView({{ block: 'center' }}); }} catch {{}}
  try {{ e.focus({{ preventScroll: true }}); }} catch {{}}
  try {{
    if (e.isContentEditable) {{ const rg = document.createRange(); rg.selectNodeContents(e); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(rg); }}
    else if (typeof e.select === 'function') {{ e.select(); }}
    else if (e.setSelectionRange) {{ e.setSelectionRange(0, (e.value || '').length); }}
  }} catch {{}}
  return 'ok';
}})()"#
    ));
    s
}

/// Writes into the numbered field (page-script fallback: a synthetic value change that still fires input/change).
fn type_js(id: u64, text: &str, submit: bool) -> String {
    // the text travels as a JSON string, so no quote in it can break out of the script
    let text = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into());
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(&format!(
        r#"
  const e = mqFind('[data-mq="{id}"]');
  if (!e) return 'missing';
  if (mqSensitive(e)) return 'security:protected-field';
  try {{ e.scrollIntoView({{ block: 'center' }}); }} catch {{}}
  try {{ e.focus(); }} catch {{}}
  const t = {text};
  if (e.isContentEditable) {{ e.textContent = t; }}
  else {{
    const proto = e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : e.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value'); setter && setter.set ? setter.set.call(e, t) : (e.value = t);
  }}
  e.dispatchEvent(new Event('input', {{ bubbles: true }})); e.dispatchEvent(new Event('change', {{ bubbles: true }}));
  if ({submit}) {{
    if (e.form && e.form.requestSubmit) e.form.requestSubmit();
    else e.dispatchEvent(new KeyboardEvent('keydown', {{ key: 'Enter', bubbles: true }}));
  }}
  return 'ok';
}})()"#
    ));
    s
}

/// Finds the login form's fields: a visible password input and the text-like input just before it (or one whose
/// hints name a user). It also knows the page that follows a sign-in: one that asks for a one-time code. It marks
/// what it finds so the fill can focus each field, and answers which it saw: {user, pass, code}.
fn prepare_login_js() -> String {
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(
        r#"
  const pool = [];
  for (const root of mqRoots()) { try { pool.push(...[...root.querySelectorAll('input')]); } catch {} }
  const likes = (e) => { const t = (e.type || 'text').toLowerCase(); return ['text', 'email', 'tel', 'search'].includes(t) && mqSeen(e); };
  const hints = (e) => [e.autocomplete, e.name, e.id, e.placeholder, e.getAttribute('aria-label')].filter(Boolean).join(' ').toLowerCase();
  const pw = pool.find((e) => (e.type || '').toLowerCase() === 'password' && mqSeen(e));
  // the page after a sign-in: one field for a 6-digit code (never mistake it for the username)
  const likesCode = (e) => {
    if (!likes(e)) return false;
    const h = hints(e);
    const ml = parseInt(e.getAttribute('maxlength') || '0', 10);
    const numeric = e.inputMode === 'numeric' || /\[0-9\]|\d/.test(e.getAttribute('pattern') || '');
    if (/one-time-code|otp|totp|2fa|one.time/.test(h)) return true;
    if (numeric && ml >= 4 && ml <= 8 && /(verificaci|verification|c[oó]digo|code|token)/.test(h)) return true;
    return false;
  };
  const code = pw ? null : pool.find(likesCode);
  let user = null;
  if (pw) {
    const idx = pool.indexOf(pw);
    for (let i = idx - 1; i >= 0 && i >= idx - 12; i--) { if (likes(pool[i])) { user = pool[i]; break; } }
  }
  if (!pw && !code) user = pool.find((e) => likes(e) && /user|email|login|account|correo|usuario/i.test([e.autocomplete, e.name, e.id, e.placeholder].filter(Boolean).join(' ')));
  for (const root of mqRoots()) { try { root.querySelectorAll('[data-mq-user],[data-mq-pass],[data-mq-code]').forEach((e) => { e.removeAttribute('data-mq-user'); e.removeAttribute('data-mq-pass'); e.removeAttribute('data-mq-code'); }); } catch {} }
  if (user) user.setAttribute('data-mq-user', '1');
  if (pw) pw.setAttribute('data-mq-pass', '1');
  if (code) code.setAttribute('data-mq-code', '1');
  if (!user && !pw && !code) return 'missing';
  return JSON.stringify({ user: !!user, pass: !!pw, code: !!code });
})()"#,
    );
    s
}

fn vault_focus_js(which: &str, url: &str) -> String {
    let which = serde_json::to_string(which).unwrap();
    let url = serde_json::to_string(url).unwrap();
    format!("((privateValue) => {{\n{MQ_PRELUDE}\nreturn mqVaultFill({which}, {url}, privateValue); }})")
}

fn action_snapshot_js(id: u64) -> String {
    format!("(() => {{\n{MQ_PRELUDE}\nreturn mqActionSnapshot({id}); }})()")
}

fn guarded_action_js(js: &str, snapshot: Option<&Value>) -> String {
    let Some(snapshot) = snapshot else { return js.to_string() };
    let id = snapshot["id"].as_u64().unwrap_or(0);
    format!("(() => {{\n{MQ_PRELUDE}\nif (!mqSameSnapshot(mqActionSnapshot({id}), {snapshot})) return 'security:page-changed';\nreturn {js}; }})()")
}

/// Finds a payment form's fields: card number, holder, expiry and CVC, by autocomplete hints (cc-number…) or
/// shape (a 12+ digit numeric box, a 3-4 digit CVC box). Marks each one and answers which it saw.
fn prepare_card_js() -> String {
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(
        r#"
  const pool = [];
  for (const root of mqRoots()) { try { pool.push(...[...root.querySelectorAll('input')]); } catch {} }
  const hints = (e) => [e.autocomplete, e.name, e.id, e.placeholder, e.getAttribute('aria-label')].filter(Boolean).join(' ').toLowerCase();
  const likes = (e) => { const t = (e.type || 'text').toLowerCase(); return ['text', 'email', 'tel', 'search'].includes(t) && mqSeen(e); };
  const num = pool.find((e) => likes(e) && (/cc-number/.test(e.autocomplete || '') || (((e.inputMode === 'numeric') || /\[0-9\]|\d/.test(e.getAttribute('pattern') || '')) && parseInt(e.getAttribute('maxlength') || '0', 10) >= 12)));
  const cvc = pool.find((e) => likes(e) && (/cc-csc|cc-cvc/.test(e.autocomplete || '') || /cvc|cvv|csc/.test(hints(e))));
  const exp = pool.find((e) => likes(e) && (/cc-exp/.test(e.autocomplete || '') || /expir|venc|valid/.test(hints(e))));
  const holder = pool.find((e) => likes(e) && (/cc-name/.test(e.autocomplete || '') || /titular|holder|cardholder|name on card/.test(hints(e))));
  for (const root of mqRoots()) { try { root.querySelectorAll('[data-mq-card-number],[data-mq-card-name],[data-mq-card-exp],[data-mq-card-cvc]').forEach((e) => { e.removeAttribute('data-mq-card-number'); e.removeAttribute('data-mq-card-name'); e.removeAttribute('data-mq-card-exp'); e.removeAttribute('data-mq-card-cvc'); }); } catch {} }
  if (num) num.setAttribute('data-mq-card-number', '1');
  if (holder) holder.setAttribute('data-mq-card-name', '1');
  if (exp) exp.setAttribute('data-mq-card-exp', '1');
  if (cvc) cvc.setAttribute('data-mq-card-cvc', '1');
  if (!num) return 'missing';
  return JSON.stringify({ number: !!num, name: !!holder, exp: !!exp, cvc: !!cvc });
})()"#,
    );
    s
}

/// Scrolls the page by whole screens ("down" or "up"), so long and lazy-loading pages show the rest.
fn scroll_js(direction: &str, amount: u32) -> String {
    let step = if direction == "up" { "-" } else { "" };
    format!(
        r#"(() => {{ for (let i = 0; i < {amount}; i++) window.scrollBy(0, {step}Math.round(window.innerHeight * 0.8)); return JSON.stringify({{ top: Math.round(window.scrollY), height: Math.round(document.body.scrollHeight) }}); }})()"#
    )
}

/// Scrolls the numbered element into view.
fn scroll_to_js(id: u64) -> String {
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(&format!(
        r#"
  const e = mqFind('[data-mq="{id}"]');
  if (!e) return 'missing';
  try {{ e.scrollIntoView({{ block: 'center' }}); }} catch {{}}
  return 'ok';
}})()"#
    ));
    s
}

/// Picks an option of the numbered `<select>` by its value or its visible label.
fn select_js(id: u64, value: &str) -> String {
    // the value travels as a JSON string, so no quote in it can break out of the script
    let value = serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into());
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(&format!(
        r#"
  const e = mqFind('[data-mq="{id}"]');
  if (!e) return 'missing';
  if (e.tagName !== 'SELECT') return 'not-select';
  const want = {value};
  const hit = [...e.options].find((o) => o.value === want || o.textContent.trim() === want);
  if (!hit) return 'no-option';
  e.value = hit.value;
  e.dispatchEvent(new Event('input', {{ bubbles: true }})); e.dispatchEvent(new Event('change', {{ bubbles: true }}));
  return 'ok';
}})()"#
    ));
    s
}

/// Waits until a text appears on the page (or the seconds run out): the settle wait of a read is not enough for
/// content that arrives after a click. Returns a Promise; the engine waits for it.
fn wait_js(text: &str, seconds: u32) -> String {
    let text = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(async () => {{ const want = {text}; const until = Date.now() + {seconds} * 1000; while (Date.now() < until) {{ if ((document.body ? document.body.innerText : '').includes(want)) return 'found'; await new Promise((r) => setTimeout(r, 300)); }} return 'timeout'; }})()"#
    )
}

/// Prepares a drag: the centers of both numbered elements, in viewport coordinates.
fn prepare_drag_js(from: u64, to: u64) -> String {
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(&format!(
        r#"
  const a = mqFind('[data-mq="{from}"]');
  const b = mqFind('[data-mq="{to}"]');
  if (!a || !b) return 'missing';
  try {{ a.scrollIntoView({{ block: 'center' }}); }} catch {{}}
  try {{ b.scrollIntoView({{ block: 'center' }}); }} catch {{}}
  const ra = a.getBoundingClientRect(); const rb = b.getBoundingClientRect();
  if (ra.width <= 0 || rb.width <= 0) return 'hidden';
  return JSON.stringify({{ x1: Math.round(ra.left + ra.width / 2), y1: Math.round(ra.top + ra.height / 2), x2: Math.round(rb.left + rb.width / 2), y2: Math.round(rb.top + rb.height / 2) }});
}})()"#
    ));
    s
}

/// A synthetic key press for when the real one is unavailable: some pages listen, some do not.
fn press_js(key: &str) -> String {
    let k = serde_json::to_string(key).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(() => {{ const k = {k}; const o = {{ key: k, code: k, bubbles: true, cancelable: true }}; document.activeElement && document.activeElement.dispatchEvent(new KeyboardEvent('keydown', o)); document.activeElement && document.activeElement.dispatchEvent(new KeyboardEvent('keyup', o)); return 'ok'; }})()"#
    )
}

/// The address behind a numbered link or media element, for a download.
fn download_href_js(id: u64) -> String {
    let mut s = String::from("(() => {\n");
    s.push_str(MQ_PRELUDE);
    s.push_str(&format!(
        r#"
  const e = mqFind('[data-mq="{id}"]');
  if (!e) return 'missing';
  const u = e.href || e.getAttribute('href') || e.src || e.getAttribute('src') || '';
  return u || 'nohref';
}})()"#
    ));
    s
}

/// The site of an address, as the user's OK names it
pub fn host_of(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let host = rest.split(['/', '?', '#']).next()?.rsplit('@').next()?.to_lowercase();
    (!host.is_empty()).then_some(host)
}

/// Only web pages: no file:, javascript: or app addresses
fn web_url(url: &str) -> Result<String, String> {
    let u = url.trim();
    let lower = u.to_lowercase();
    if ["javascript:", "data:", "file:", "vbscript:", "about:", "blob:"].iter().any(|s| lower.starts_with(s)) || u.chars().any(char::is_whitespace) {
        return Err("Solo direcciones http(s)".into());
    }
    let u = if u.contains("://") { u.to_string() } else { format!("https://{u}") };
    let lower = u.to_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) || u.len() > 2_000 {
        return Err("Solo direcciones http(s)".into());
    }
    Ok(u)
}

/// The most a bot may download in one call, so a stray link cannot fill the disk.
const MAX_DOWNLOAD: usize = 100 * 1024 * 1024;

/// A safe file name for a download: the one asked for, else the address's last segment, without paths or odd characters.
fn download_name(url: &str, asked: &str) -> String {
    let raw = if asked.trim().is_empty() {
        reqwest::Url::parse(url)
            .ok()
            .and_then(|u| u.path_segments().and_then(|mut s| s.next_back().map(str::to_string)))
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_default()
    } else {
        asked.trim().to_string()
    };
    let cleaned: String = raw.chars().map(|c| if c.is_alphanumeric() || " .-_()".contains(c) { c } else { '-' }).collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() { format!("descarga-{}", super::store::now_ms()) } else { cleaned.chars().take(80).collect() }
}

/// A sink that refuses to take more than the cap, so a download cannot run away.
struct CappedSink {
    bytes: Vec<u8>,
    cap: usize,
}

impl std::io::Write for CappedSink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.bytes.len() + buf.len() > self.cap {
            return Err(std::io::Error::new(std::io::ErrorKind::Other, "demasiado grande"));
        }
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Fetches a file over http(s) for a bot, streaming into a capped sink so the download cannot run away.
fn http_fetch(url: &str) -> Result<Vec<u8>, String> {
    let http = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())?;
    let mut resp = http.get(url).send().map_err(|e| format!("No se pudo descargar: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("El sitio respondió {}", resp.status()));
    }
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_DOWNLOAD {
            return Err(format!("El archivo pesa {} MB y el máximo es {} MB", len / (1024 * 1024), MAX_DOWNLOAD / (1024 * 1024)));
        }
    }
    let mut sink = CappedSink { bytes: Vec::new(), cap: MAX_DOWNLOAD };
    match resp.copy_to(&mut sink) {
        Ok(_) => Ok(sink.bytes),
        Err(e) if e.to_string().contains("demasiado grande") => Err(format!("La descarga pasa de {} MB y se detuvo a medias; no se guardó nada", MAX_DOWNLOAD / (1024 * 1024))),
        Err(e) => Err(format!("Se cortó la descarga: {e}")),
    }
}

/// The engine encodes the script's result as JSON; a string result is JSON inside JSON.
fn decode(raw: &str) -> Value {
    serde_json::from_str::<Value>(raw).unwrap_or(Value::Null)
}

impl Team {
    fn port(&self) -> Result<std::sync::Arc<dyn BrowserPort>, String> {
        self.browser.lock().clone().ok_or_else(|| "El navegador de los bots no está disponible".into())
    }

    /// The user's OK for a bot to work on a site; "permitir siempre" covers the site until the app closes.
    fn browser_ok(&self, agent: &str, thread: &str, url: &str, what: &str) -> Result<(), String> {
        let host = host_of(url).ok_or("Dirección no válida")?;
        self.decide(agent, thread, &format!("Navegador · {host}"), &json!({ "acción": what, "dirección": url })).map_err(str::to_string)
    }

    fn browser_url(&self, agent: &str, tab: u32) -> Result<String, String> {
        self.port()?.current_url(agent, tab).ok_or_else(|| "Tu navegador no está abierto: usa browser_open".into())
    }

    /// The tab the bot's page tools act on; a bot that never opened one still has tab 1.
    fn active_tab(&self, agent: &str) -> u32 {
        let mut tabs = self.tabs.lock();
        let t = tabs.entry(agent.to_string()).or_insert_with(|| BotTabs { tabs: vec![1], active: 1, ..Default::default() });
        if !t.tabs.contains(&t.active) {
            t.active = *t.tabs.first().unwrap_or(&1);
        }
        t.active
    }

    /// The tabs that exist, with their address and title, and which one is active.
    pub fn bot_tabs(&self, agent: &str) -> Result<(Vec<TabView>, u32), String> {
        let port = self.port()?;
        let tabs = self.tabs.lock().get(agent).cloned().unwrap_or_default();
        let views = tabs
            .tabs
            .iter()
            .filter_map(|&t| port.tab_status(agent, t).map(|(url, title)| TabView { tab: t, url, title }))
            .collect();
        Ok((views, tabs.active))
    }

    /// Tells the panel which tabs there are and which one is on top.
    fn emit_tabs(&self, agent: &str) {
        if let Ok((tabs, active)) = self.bot_tabs(agent) {
            (self.emit)("bot-browser-tabs", json!({ "agentId": agent, "tabs": tabs, "active": active }));
        }
    }

    /// Opens a new tab on a page: a bot asks the user's OK for the site, like browser_open.
    pub fn bot_tab_open(&self, agent: &str, thread: &str, url: &str) -> Result<TabView, String> {
        let url = web_url(url)?;
        self.browser_ok(agent, thread, &url, "abrir")?;
        self.bot_tab_create(agent, &url)
    }

    /// The panel's + button: the user is the permission, nothing is asked.
    pub fn bot_tab_open_user(&self, agent: &str, url: &str) -> Result<TabView, String> {
        self.bot_tab_create(agent, &web_url(url)?)
    }

    fn bot_tab_create(&self, agent: &str, url: &str) -> Result<TabView, String> {
        let port = self.port()?;
        let mut tabs = self.tabs.lock();
        let t = tabs.entry(agent.to_string()).or_insert_with(|| BotTabs { tabs: vec![1], active: 1, ..Default::default() });
        let next = t.tabs.iter().copied().max().unwrap_or(1) + 1;
        let title = format!("Navegador de {}", self.names().get(agent).cloned().unwrap_or_else(|| agent.to_string()));
        port.tab_open(agent, next, &title, &url)?;
        t.tabs.push(next);
        t.active = next;
        drop(tabs);
        self.emit_tabs(agent);
        Ok(TabView { tab: next, url: url.to_string(), title: String::new() })
    }

    /// Puts a tab on top: both the user's panel and the bot's page tools follow it.
    pub fn bot_tab_switch(&self, agent: &str, tab: u32) -> Result<(), String> {
        let mut tabs = self.tabs.lock();
        let t = tabs.get_mut(agent).ok_or("No hay pestañas abiertas: usa browser_open")?;
        if !t.tabs.contains(&tab) {
            return Err(format!("No hay ninguna pestaña {tab}: browser_tab_list muestra las que hay"));
        }
        t.active = tab;
        drop(tabs);
        self.emit_tabs(agent);
        Ok(())
    }

    /// Closes a tab for good; closing the one on top leaves another on top.
    pub fn bot_tab_close(&self, agent: &str, tab: u32) -> Result<(), String> {
        let port = self.port()?;
        let mut tabs = self.tabs.lock();
        let t = tabs.get_mut(agent).ok_or("No hay pestañas abiertas: usa browser_open")?;
        if !t.tabs.contains(&tab) {
            return Err(format!("No hay ninguna pestaña {tab}: browser_tab_list muestra las que hay"));
        }
        port.tab_close(agent, tab)?;
        t.private_tabs.remove(&tab);
        t.payment_tabs.remove(&tab);
        t.tabs.retain(|&x| x != tab);
        if t.tabs.is_empty() {
            t.tabs = vec![1];
            t.active = 1;
        } else if t.active == tab {
            t.active = *t.tabs.first().unwrap();
        }
        drop(tabs);
        self.emit_tabs(agent);
        Ok(())
    }

    fn redact_browser_text(&self, agent: &str, text: &str) -> String {
        self.tabs.lock().get(agent).map(|t| t.secrets.redact(text)).unwrap_or_else(|| text.to_string())
    }

    fn protect_browser_values(&self, agent: &str, tab: u32, secrets: &[&str], payment: bool) {
        let mut tabs = self.tabs.lock();
        let state = tabs.entry(agent.to_string()).or_default();
        for secret in secrets { state.secrets.remember(secret); }
        state.private_tabs.insert(tab);
        if payment { state.payment_tabs.insert(tab); }
    }

    pub(super) fn has_protected_browser(&self) -> bool {
        let protected: Vec<(String, u32)> = self.tabs.lock().iter().flat_map(|(agent, state)| {
            state.private_tabs.union(&state.payment_tabs).map(|tab| (agent.clone(), *tab)).collect::<Vec<_>>()
        }).collect();
        let Ok(port) = self.port() else { return false };
        protected.iter().any(|(agent, tab)| port.current_url(agent, *tab).is_some())
    }

    fn browser_action_snapshot(&self, agent: &str, tab: u32, id: u64) -> Result<Value, String> {
        let value = decode(&self.port()?.script(agent, tab, &action_snapshot_js(id))?);
        if !value.is_object() || !value["payment"].is_boolean() || value["url"].as_str() != self.browser_url(agent, tab).ok().as_deref() {
            return Err("No se pudo comprobar el estado de la página; vuelve a leerla antes de actuar.".into());
        }
        if id > 0 && !value["target"].is_object() { return Err("No encuentro ese elemento; vuelve a leer la página.".into()); }
        Ok(value)
    }

    fn purchase_card_preview(&self, agent: &str, snapshot: &Value) -> Value {
        let tabs = self.tabs.lock();
        let state = tabs.get(agent);
        let empty = super::browser_security::SecretRedactor::default();
        super::browser_security::purchase_preview(snapshot, state.and_then(|state| state.purchase.as_ref()), state.map(|state| &state.secrets).unwrap_or(&empty))
    }

    fn authorize_browser_action(&self, agent: &str, thread: &str, tab: u32, name: &str, args: &Value) -> Result<(Value, bool), String> {
        let id = args[if name == "browser_drag" { "from" } else { "id" }].as_u64().unwrap_or(0);
        let snapshot = self.browser_action_snapshot(agent, tab, id)?;
        let payment = snapshot["payment"] == true || self.tabs.lock().get(agent).map(|t| t.payment_tabs.contains(&tab)).unwrap_or(false);
        if payment {
            if let Some(state) = self.tabs.lock().get_mut(agent) { state.payment_tabs.insert(tab); }
            if !super::browser_security::secure_page(snapshot["url"].as_str().unwrap_or("")) {
                return Err("Las acciones de pago automáticas requieren una página HTTPS verificada.".into());
            }
            if name == "browser_type" && args["submit"] == true {
                return Err("En una pantalla de pago, escribe con submit:false, vuelve a leer el pedido y confirma el envío en una acción separada.".into());
            }
            if matches!(name, "browser_drag" | "browser_upload") {
                return Err("Esta interacción en una pantalla de pago requiere browser_takeover para que la haga el usuario.".into());
            }
            if snapshot["truncated"] == true { return Err("El pedido es demasiado extenso para verificarlo: usa browser_takeover para revisarlo con el usuario.".into()); }
            let preview = json!({
                "purchase": self.purchase_card_preview(agent, &snapshot),
                "phase": if name == "browser_click" && regex::Regex::new(r"(?i)\b(pay|pagar|comprar|purchase|subscribe|suscribirse|donar)\b|place\s+order|buy\s+now|confirm.{0,20}(pedido|compra|order|payment)|finalizar.{0,15}(pedido|compra)").unwrap().is_match(snapshot["target"]["label"].as_str().unwrap_or("")) { "purchase" } else { "checkout" },
                "página": self.redact_browser_text(agent, snapshot["url"].as_str().unwrap_or("")),
                "acción": match name { "browser_click" => "Pulsar", "browser_type" => "Escribir", "browser_press" => "Pulsar tecla", "browser_select" => "Elegir opción", "browser_hover" => "Mover el ratón", _ => "Interactuar" }, "tecla": args.get("key"),
                "texto": args.get("text").and_then(Value::as_str).map(|text| self.redact_browser_text(agent, text)),
                "valor": args.get("value").and_then(Value::as_str).map(|text| self.redact_browser_text(agent, text)),
                "elemento": snapshot["target"].get("label").and_then(Value::as_str),
                "pedido_visible": self.redact_browser_text(agent, snapshot["text"].as_str().unwrap_or("")),
            });
            // Deliberately bypass decide(): full permission and site-wide grants do not authorize a payment.
            let request = Self::new_request(agent, thread, "approve", "Autorizar una sola acción en la pantalla de pago. Revisa el pedido, el importe y el destino antes de permitirla.".into(), vec![], Some("maquina_payment".into()), Some(preview));
            match self.wait_for_user(request) {
                Ok(answer) if super::browser_security::explicit_approval(&answer) => {},
                Ok(_) => return Err("Acción de pago rechazada por el usuario. No se ejecutó.".into()),
                Err(_) => return Err("Autorización de pago cancelada o caducada. No se ejecutó.".into()),
            }
            if self.browser_action_snapshot(agent, tab, id)? != snapshot {
                return Err("La página o el pedido cambió durante la autorización. No se ejecutó; vuelve a leerlo y solicita una nueva autorización.".into());
            }
        }
        Ok((snapshot, payment))
    }

    pub(super) fn tool_browser(self: &std::sync::Arc<Self>, caller: &str, name: &str, args: &Value) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        self.active_tab(agent);
        let lock = self.tabs.lock().get(agent).unwrap().action_lock.clone();
        let _action = lock.lock();
        let tab = self.active_tab(agent);
        let mutation = matches!(name, "browser_click" | "browser_type" | "browser_press" | "browser_select" | "browser_hover" | "browser_drag" | "browser_upload");
        let result = (|| {
            if mutation {
                let url = self.browser_url(agent, tab)?;
                self.browser_ok(agent, thread, &url, if name == "browser_type" { "escribir" } else { "interactuar" })?;
                if self.browser_url(agent, tab)? != url { return Err("La página cambió durante la autorización del sitio; vuelve a leerla.".into()); }
            }
            let action = if mutation { Some(self.authorize_browser_action(agent, thread, tab, name, args)?) } else { None };
            self.run_browser_tool(caller, name, args, action.as_ref().map(|(snapshot, _)| snapshot), action.as_ref().map(|(_, payment)| *payment).unwrap_or(false))
        })();
        result.map(|out| self.redact_browser_text(agent, &out)).map_err(|out| self.redact_browser_text(agent, &out))
    }

    fn run_browser_tool(self: &std::sync::Arc<Self>, caller: &str, name: &str, args: &Value, snapshot: Option<&Value>, payment: bool) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        let port = self.port()?;
        let tab = self.active_tab(agent);
        let n = |k: &str| args.get(k).and_then(Value::as_u64).unwrap_or(0);
        let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
        match name {
            "browser_open" => {
                let url = web_url(args.get("url").and_then(Value::as_str).unwrap_or(""))?;
                self.browser_ok(agent, thread, &url, "abrir")?;
                let title = format!("Navegador de {}", self.names().get(agent).cloned().unwrap_or_else(|| agent.to_string()));
                port.open(agent, tab, &title, &url)?;
                Ok(format!("Abierto {url}. Usa browser_read para ver la página."))
            }
            "browser_read" => {
                let url = self.browser_url(agent, tab)?;
                self.browser_ok(agent, thread, &url, "leer")?;
                let v = decode(&port.script(agent, tab, &read_js())?);
                // a null or empty object means the page had nothing to give yet (still loading): say so, do not hand
                // the bot an empty page it will answer from
                if v.is_null() || (v["text"].as_str().is_none() && v["title"].as_str().is_none()) {
                    return Err("La página todavía no ha cargado; prueba otra vez en un momento".into());
                }
                if let Some(state) = self.tabs.lock().get_mut(agent) {
                    if v["purchase"]["source"] == "structured" { state.purchase = Some(v["purchase"].clone()); }
                    if v["payment"] == true { state.payment_tabs.insert(tab); }
                    else if !state.private_tabs.contains(&tab) { state.payment_tabs.remove(&tab); }
                }
                let mut out = String::new();
                if let Some(c) = v["challenge"].as_str() {
                    out.push_str(&format!(
                        "⚠ Verificación anti-bot ({c}) en la página: pide al usuario que la resuelva con browser_takeover y espera. No la recargues ni intentes resolverla tú.\n\n"
                    ));
                }
                out.push_str(&format!("{}\n{}\n\n{}\n\nElementos (usa su número con browser_click / browser_type):\n", v["title"].as_str().unwrap_or(""), v["url"].as_str().unwrap_or(""), v["text"].as_str().unwrap_or("")));
                for e in v["elements"].as_array().into_iter().flatten() {
                    out.push_str(&format!("[{}] {}{} {}\n", e["id"], e["tag"].as_str().unwrap_or(""), e["type"].as_str().filter(|t| !t.is_empty()).map(|t| format!("({t})")).unwrap_or_default(), e["label"].as_str().unwrap_or("")));
                }
                Ok(out)
            }
            "browser_click" | "browser_type" => {
                let id = n("id");
                if id == 0 {
                    return Err("Falta el número (id) del elemento de tu último browser_read".into());
                }
                let text = args.get("text").and_then(Value::as_str).unwrap_or("");
                let submit = args.get("submit").and_then(Value::as_bool).unwrap_or(false);
                if name == "browser_type" && text.is_empty() {
                    return Err("Falta el texto (text)".into());
                }
                if text.chars().count() > 2000 {
                    return Err("El texto es demasiado largo (máximo 2000 caracteres)".into());
                }
                // real browser input first: many sites ignore synthetic events; the fallback script still works everywhere
                if !payment && name == "browser_click" {
                    match port.click_trusted(agent, tab, &guarded_action_js(&prepare_click_js(id), snapshot)) {
                        Ok(_) => return Ok("Hecho (clic con entrada real del navegador). Vuelve a leer la página con browser_read si cambió.".into()),
                        Err(error) if error == "Entrada real no disponible" => {},
                        Err(_) => return Err("No se confirmó el resultado del clic. No se repitió la acción: lee la página y comprueba el pedido antes de continuar.".into()),
                    }
                } else if !payment {
                    match port.type_trusted(agent, tab, &guarded_action_js(&prepare_type_js(id), snapshot), text, submit) {
                        Ok(_) => return Ok("Hecho (tecleado con entrada real del navegador). Vuelve a leer la página con browser_read si cambió.".into()),
                        Err(error) if error == "Entrada real no disponible" => {},
                        Err(_) => return Err("No se confirmó el resultado del tecleado. No se repitió ni se envió otra vez: lee la página antes de continuar.".into()),
                    }
                }
                let js = if name == "browser_click" { click_js(id) } else { type_js(id, text, submit) };
                match decode(&port.script(agent, tab, &guarded_action_js(&js, snapshot))?).as_str() {
                    Some("ok") => Ok("Hecho. Vuelve a leer la página con browser_read si cambió.".into()),
                    _ => Err("No encuentro ese elemento: vuelve a leer la página con browser_read".into()),
                }
            }
            "browser_back" => {
                port.back(agent, tab)?;
                Ok("Atrás.".into())
            }
            "browser_scroll" => {
                let to = n("to");
                if to > 0 {
                    // scrolling to an element is part of reading the page the user already allowed
                    match decode(&port.script(agent, tab, &scroll_to_js(to))?).as_str() {
                        Some("ok") => Ok("Elemento traído a la vista. Vuelve a leer la página con browser_read si cambió.".into()),
                        _ => Err("No encuentro ese elemento: vuelve a leer la página con browser_read".into()),
                    }
                } else {
                    let direction = if s("direction").eq_ignore_ascii_case("up") { "up" } else { "down" };
                    let amount = args.get("amount").and_then(Value::as_u64).unwrap_or(3).clamp(1, 20) as u32;
                    let v = decode(&port.script(agent, tab, &scroll_js(direction, amount))?);
                    Ok(format!(
                        "Página desplazada: vas por el píxel {} de {} de alto. Vuelve a leer la página con browser_read para ver lo que apareció.",
                        v["top"].as_u64().unwrap_or(0),
                        v["height"].as_u64().unwrap_or(0)
                    ))
                }
            }
            "browser_press" => {
                let combo = s("key");
                if combo.is_empty() {
                    return Err("Falta la tecla (key), por ejemplo enter, esc, tab, ctrl+a".into());
                }
                if let Some(before) = snapshot {
                    if self.browser_action_snapshot(agent, tab, 0)? != *before { return Err("La página cambió: vuelve a leerla antes de pulsar teclas.".into()); }
                }
                // Never retry a possibly dispatched submission after an uncertain native failure.
                let pressed = if payment { Err("Entrada real no disponible".into()) } else { port.press_key(agent, tab, &combo) };
                match pressed {
                    Ok(()) => {},
                    Err(error) if error == "Entrada real no disponible" => {
                        if decode(&port.script(agent, tab, &guarded_action_js(&press_js(&combo), snapshot))?).as_str() != Some("ok") {
                            return Err("La página cambió y la tecla no se pulsó. Vuelve a leerla.".into());
                        }
                    },
                    Err(_) => return Err("No se confirmó la pulsación. No se repitió; comprueba el estado antes de continuar.".into()),
                }
                Ok(format!("Pulsado {combo}. Vuelve a leer la página con browser_read si cambió."))
            }
            "browser_select" => {
                let id = n("id");
                let value = s("value");
                if id == 0 || value.is_empty() {
                    return Err("Falta el número (id) del menú y el valor (value) a elegir".into());
                }
                match decode(&port.script(agent, tab, &guarded_action_js(&select_js(id, &value), snapshot))?).as_str() {
                    Some("ok") => Ok(format!("Elegido «{value}». Vuelve a leer la página con browser_read si cambió.")),
                    Some("no-option") => Err(format!("Ese menú no tiene ninguna opción «{value}»: vuelve a leer la página con browser_read y usa el texto exacto de la opción")),
                    Some("not-select") => Err("Ese elemento no es un menú desplegable".into()),
                    _ => Err("No encuentro ese elemento: vuelve a leer la página con browser_read".into()),
                }
            }
            "browser_hover" => {
                let id = n("id");
                if id == 0 {
                    return Err("Falta el número (id) del elemento".into());
                }
                let hovered = if payment { Err("Entrada real no disponible".into()) } else { port.hover(agent, tab, &guarded_action_js(&prepare_click_js(id), snapshot)) };
                if let Err(error) = &hovered {
                    if error != "Entrada real no disponible" { return Err("No se confirmó el movimiento del ratón. No se repitió; vuelve a leer la página.".into()); }
                }
                if hovered.is_err() {
                    // synthetic fallback: menus that open on hover usually listen for these too
                    let mut s = String::from("(() => {\n");
                    s.push_str(MQ_PRELUDE);
                    s.push_str(&format!(
                        r#"  const e = mqFind('[data-mq="{id}"]'); if (!e) return 'missing'; e.dispatchEvent(new MouseEvent('mouseover', {{ bubbles: true }})); e.dispatchEvent(new MouseEvent('mouseenter', {{ bubbles: false }})); return 'ok'; }})()"#
                    ));
                    match decode(&port.script(agent, tab, &guarded_action_js(&s, snapshot))?).as_str() {
                        Some("ok") => {}
                        _ => return Err("No encuentro ese elemento: vuelve a leer la página con browser_read".into()),
                    }
                }
                Ok("Raton sobre el elemento (los menús que se abren al pasar por encima deberían verse). Vuelve a leer la página con browser_read.".into())
            }
            "browser_drag" => {
                if payment { return Err("En una pantalla de pago, el arrastre requiere browser_takeover para que lo haga el usuario.".into()); }
                let from = n("from");
                let to = n("to");
                if from == 0 || to == 0 {
                    return Err("Faltan los números (from y to) de los dos elementos".into());
                }
                port.drag(agent, tab, &guarded_action_js(&prepare_drag_js(from, to), snapshot)).map_err(|_| "Arrastrar necesita la entrada real del navegador, que no está disponible aquí: usa browser_click o browser_takeover".to_string())?;
                Ok("Arrastrado. Vuelve a leer la página con browser_read.".into())
            }
            "browser_upload" => {
                if payment { return Err("En una pantalla de pago, usa browser_takeover para que el usuario seleccione el archivo.".into()); }
                let id = n("id");
                let path = s("path");
                if id == 0 || path.is_empty() {
                    return Err("Falta el número (id) del campo de archivo y la ruta (path) del archivo".into());
                }
                if let Some(before) = snapshot {
                    if self.browser_action_snapshot(agent, tab, id)? != *before { return Err("La página cambió: vuelve a leerla antes de subir el archivo.".into()); }
                }
                port.upload(agent, tab, id, &path).map_err(|e| format!("{e}. Si la página no acepta la subida automática, usa browser_takeover para que el usuario elija el archivo"))?;
                Ok(format!("Archivo {path} puesto en el campo. Vuelve a leer la página con browser_read y envía el formulario con browser_click."))
            }
            "browser_download" => {
                let id = n("id");
                let url_arg = s("url");
                if id == 0 && url_arg.is_empty() {
                    return Err("Falta el número (id) del enlace de descarga de tu último browser_read, o la dirección (url) del archivo".into());
                }
                // the target: the numbered link's own address, or the one given; both only over the web
                let file_url = if id > 0 {
                    match decode(&port.script(agent, tab, &download_href_js(id))?).as_str() {
                        Some("missing") => return Err("No encuentro ese elemento: vuelve a leer la página con browser_read".into()),
                        Some("nohref") => return Err("Ese elemento no apunta a un archivo. Si la descarga necesita un clic de JavaScript, pide al usuario que la haga con browser_takeover".into()),
                        Some(u) => web_url(u)?,
                        _ => return Err("No se pudo leer la dirección del enlace: vuelve a leer la página con browser_read".into()),
                    }
                } else {
                    web_url(&url_arg)?
                };
                self.browser_ok(agent, thread, &file_url, "descargar")?;
                let bytes = http_fetch(&file_url)?;
                let name = download_name(&file_url, s("name"));
                let a = self.upload("agent", agent, &name, &files::b64_encode(&bytes))?;
                Ok(format!("Descargado {} ({} KB) en {FOLDER}/{}. Úsalo con tus herramientas de archivos.", file_url, (bytes.len() + 1023) / 1024, a.name))
            }
            "browser_wait" => {
                let text = s("text");
                let seconds = args.get("seconds").and_then(Value::as_u64).unwrap_or(5).clamp(1, 60) as u32;
                if text.is_empty() {
                    return Err("Falta el texto (text) a esperar".into());
                }
                match decode(&port.script(agent, tab, &wait_js(&text, seconds))?).as_str() {
                    Some("found") => Ok(format!("«{text}» ya está en la página. Léela con browser_read.")),
                    _ => Ok(format!("Pasaron {seconds} s y «{text}» no apareció. La página puede seguir cargando: prueba browser_read o espera otra vez.")),
                }
            }
            "browser_sign_in" => {
                let url = self.browser_url(agent, tab)?;
                self.browser_ok(agent, thread, &url, "iniciar sesión")?;
                if self.browser_url(agent, tab)? != url { return Err("La página cambió durante la autorización; vuelve a leerla.".into()); }
                let site = args.get("site").and_then(Value::as_str).unwrap_or("");
                let item = self.vault_item_for(site, &url).ok_or_else(|| {
                    "No hay credenciales de la Bóveda autorizadas para el dominio HTTPS de esta página. Abre el dominio correcto o usa browser_takeover; no copies credenciales de otro sitio.".to_string()
                })?;
                let password = self.vault_password(&item.id).map_err(|_| "La credencial guardada no tiene contraseña: vuelve a guardarla en Bots > Bóveda")?;
                self.protect_browser_values(agent, tab, &[&password], false);
                let filled = port.fill_login(agent, tab, &prepare_login_js(), &vault_focus_js("user", &url), &vault_focus_js("pass", &url), &item.username, &password)?;
                // the page after a sign-in: it wants the 6-digit code, generated from the item's saved 2FA secret
                if filled == "code" {
                    let code = self.vault_totp_code(&item.id).map_err(|_| format!("«{}» no tiene secreto 2FA guardado: pide al usuario que lo añada en Bots > Bóveda, o usa browser_takeover para que teclee el código él", item.name))?;
                    self.protect_browser_values(agent, tab, &[&code], false);
                    port.fill_code(agent, tab, &vault_focus_js("code", &url), &code)?;
                    return Ok(format!(
                        "Código de verificación de «{}» ({}) tecleado en la página (caduca en 30 s). Pulsa el botón de verificar o continuar con browser_click y vuelve a leer la página con browser_read.",
                        item.name, item.host
                    ));
                }
                Ok(match filled.as_str() {
                    "user+pass" => format!(
                        "Usuario y contraseña de «{}» ({}) rellenados en el formulario verificado. No he enviado el formulario: pulsa el botón de iniciar sesión con browser_click y vuelve a leer la página con browser_read.",
                        item.name, item.host
                    ),
                    "user" => format!(
                        "Usuario de «{}» ({}) rellenado; esta página no pide contraseña todavía (suele ser el paso 1 de 2, como Google). Envíalo con browser_click y vuelve a llamar browser_sign_in si aparece el campo de contraseña.",
                        item.name, item.host
                    ),
                    _ => format!(
                        "Contraseña de «{}» ({}) rellenada en el formulario verificado. No he enviado el formulario: pulsa el botón de iniciar sesión con browser_click y vuelve a leer la página con browser_read.",
                        item.name, item.host
                    ),
                })
            }
            "browser_fill_card" => {
                let url = self.browser_url(agent, tab)?;
                self.browser_ok(agent, thread, &url, "rellenar tarjeta")?;
                if !super::browser_security::secure_page(&url) || self.browser_url(agent, tab)? != url {
                    return Err("Las tarjetas solo se rellenan en una página HTTPS verificada; vuelve a leer la página.".into());
                }
                let item = self.vault_card_for(args.get("card").and_then(Value::as_str).unwrap_or(""))?;
                let order = self.browser_action_snapshot(agent, tab, 0)?;
                let request = Self::new_request(agent, thread, "approve", format!("¿Permites rellenar la tarjeta •••• {} en este sitio? Esto comparte la tarjeta con la página, pero no confirma la compra.", item.last4), vec![], Some("maquina_vault".into()), Some(json!({"purchase":self.purchase_card_preview(agent, &order),"phase":"card","sitio":url,"tarjeta":item.name,"últimos_dígitos":item.last4})));
                match self.wait_for_user(request) {
                    Ok(answer) if super::browser_security::explicit_approval(&answer) => {},
                    _ => return Err("No se autorizó el uso de la tarjeta. No se rellenó ningún dato.".into()),
                }
                if self.browser_url(agent, tab)? != url || self.browser_action_snapshot(agent, tab, 0)? != order { return Err("La página o el pedido cambió durante la autorización de tarjeta; no se rellenó.".into()); }
                let (number, holder, expiry, cvc) = self.vault_card(&item)?;
                self.protect_browser_values(agent, tab, &[&number, &cvc], true);
                let filled = port.fill_card(
                    agent,
                    tab,
                    &prepare_card_js(),
                    [&vault_focus_js("card-number", &url), &vault_focus_js("card-name", &url), &vault_focus_js("card-exp", &url), &vault_focus_js("card-cvc", &url)],
                    &number,
                    &holder,
                    &expiry,
                    &cvc,
                )?;
                Ok(format!(
                    "Tarjeta «{}» (•••• {}) rellenada en la página: {filled}. No he enviado ni confirmado nada. Revisa el pedido con browser_read; cada acción de pago solicitará una autorización de un solo uso integrada en Maquina.",
                    item.name, item.last4
                ))
            }
            "browser_fill_wallet" => {
                let id=s("purchaseId");let purchase=self.wallet_purchase(caller,id)?;
                let url=self.browser_url(agent,tab)?;
                self.browser_ok(agent,thread,&url,"rellenar una credencial de la billetera")?;
                let merchant=reqwest::Url::parse(&purchase.url).map_err(|_|"El comercio autorizado no es válido")?;
                let current=reqwest::Url::parse(&url).map_err(|_|"La página de pago no es válida")?;
                if !super::browser_security::secure_page(&url)||current.origin()!=merchant.origin(){return Err("La credencial solo puede introducirse en el origen HTTPS del comercio autorizado".into())}
                if purchase.test{return Err("Una credencial de prueba no se introduce en un checkout real. Usa una prueba aislada del conector; no se recuperó ni se rellenó la tarjeta".into())}
                let order=self.browser_action_snapshot(agent,tab,0)?;
                if order["payment"]!=true{return Err("La página actual no se pudo verificar como checkout. Usa browser_takeover; no se recuperó la credencial".into())}
                let request=Self::new_request(agent,thread,"approve",format!("¿Rellenar la credencial de {} para {} por {}? No confirma la compra.",super::vault::wallet_provider(&purchase.provider).unwrap().0,purchase.merchant,super::wallets::money(purchase.amount,&purchase.currency)),vec![],Some("maquina_vault".into()),Some(json!({"phase":"card","purchase":self.purchase_card_preview(agent,&order),"sitio":url,"acción":format!("Rellenar billetera: {}",super::wallets::money(purchase.amount,&purchase.currency)),"pedido_visible":purchase.context})));
                if !self.wait_for_user(request).map(|v|super::browser_security::explicit_approval(&v)).unwrap_or(false){return Err("Uso de la billetera cancelado. No se recuperó ni se rellenó la credencial".into())}
                if self.browser_url(agent,tab)?!=url||self.browser_action_snapshot(agent,tab,0)?!=order{return Err("El pedido cambió durante la aprobación. No se recuperó la credencial".into())}
                let (purchase,number,holder,expiry,cvc)=self.wallet_claim_card(caller,id)?;
                self.protect_browser_values(agent,tab,&[&number,&cvc],true);
                if self.browser_url(agent,tab)?!=url||self.browser_action_snapshot(agent,tab,0)?!=order{return Err("El checkout cambió mientras la billetera entregaba la credencial. No se rellenó ni se repetirá la recuperación; revisa la misma solicitud".into())}
                port.fill_card(agent,tab,&prepare_card_js(),[&vault_focus_js("card-number",&url),&vault_focus_js("card-name",&url),&vault_focus_js("card-exp",&url),&vault_focus_js("card-cvc",&url)],&number,&holder,&expiry,&cvc)?;
                self.wallet_mark_filled(purchase)?;
                Ok("Credencial de la billetera rellenada directamente en el checkout autorizado. No se envió el pago. Lee el pedido y solicita la aprobación nativa de la acción de compra; verifica la confirmación del comercio y registra el resultado con wallet_payment action:report. No repitas una compra incierta.".into())
            }
            "browser_screenshot" => {
                let url = self.browser_url(agent, tab)?;
                self.browser_ok(agent, thread, &url, "capturar")?;
                let private = self.tabs.lock().get(agent).map(|t| t.private_tabs.contains(&tab)).unwrap_or(false);
                let fields = decode(&port.script(agent, tab, &format!("(() => {{ {MQ_PRELUDE}\n return mqSensitiveValues().length > 0; }})()"))?);
                if private || fields != false {
                    return Err("No se adjuntan capturas de una pestaña que contiene datos protegidos. Usa browser_read; puedes abrir otra pestaña para ver páginas sin secretos.".into());
                }
                let png = port.screenshot(agent, tab)?;
                let a = self.upload("agent", agent, &format!("captura-{}.png", super::store::now_ms()), &files::b64_encode(&png))?;
                Ok(format!("Captura guardada en {FOLDER}/{}. Ábrela con tus herramientas para verla.", a.name))
            }
            "browser_takeover" => {
                let reason = args.get("reason").and_then(Value::as_str).unwrap_or("Necesito que hagas algo en el navegador");
                port.show(agent)?;
                // the bot waits until the user says they are done, like a question
                let r = self.call_tool(caller, "user_ask", &json!({ "question": format!("{reason}\n\nHazlo en la ventana «Navegador de …» que se abrió y pulsa «Listo» aquí."), "options": ["Listo", "No puedo"] }));
                let text = r.and_then(|v| v["content"][0]["text"].as_str().map(str::to_string)).unwrap_or_default();
                Ok(format!("{text}. Vuelve a leer la página con browser_read."))
            }
            "browser_tab_open" => {
                let url = s("url");
                if url.is_empty() {
                    return Err("Falta la dirección (url) de la nueva pestaña".into());
                }
                let t = self.bot_tab_open(agent, thread, url)?;
                Ok(format!("Pestaña {} abierta con {}. Todas tus herramientas del navegador actúan sobre ella hasta que cambies con browser_tab_switch.", t.tab, t.url))
            }
            "browser_tab_list" => {
                let (tabs, active) = self.bot_tabs(agent)?;
                if tabs.is_empty() {
                    return Err("Tu navegador no está abierto: usa browser_open".into());
                }
                Ok(format!(
                    "Pestañas (la activa es la que tus herramientas tocan; cámbiala con browser_tab_switch):
{}",
                    tabs.iter().map(|t| format!("- [{}] {}{} — {}", t.tab, if t.tab == active { "* " } else { "" }, t.url, t.title)).collect::<Vec<_>>().join("
")
                ))
            }
            "browser_tab_switch" => {
                let to = n("tab");
                if to == 0 {
                    return Err("Falta el número (tab) de la pestaña".into());
                }
                self.bot_tab_switch(agent, to as u32)?;
                let (tabs, active) = self.bot_tabs(agent)?;
                let now = tabs.iter().find(|t| t.tab == active);
                Ok(format!("Pestaña {to} activa: {} — {}. Lee la página con browser_read para seguir.", now.map(|t| t.url.as_str()).unwrap_or(""), now.map(|t| t.title.as_str()).unwrap_or("")))
            }
            "browser_tab_close" => {
                let to = n("tab");
                if to == 0 {
                    return Err("Falta el número (tab) de la pestaña".into());
                }
                self.bot_tab_close(agent, to as u32)?;
                let (_tabs, active) = self.bot_tabs(agent)?;
                Ok(format!("Pestaña {to} cerrada. Activa ahora: {active}."))
            }
            other => Err(format!("Herramienta desconocida: {other}")),
        }
    }

    pub(super) fn browser_tool_defs() -> Vec<Value> {
        let obj = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false });
        vec![
            json!({ "name": "browser_open", "description": "Opens a web page in your own Maquina browser window (the user can watch it). It shares sign-ins with Maquina's browser. The first use of each site asks the user. Use your browser whenever the user asks about anything on the web (news, prices, versions, a search, a page they name) instead of answering from memory.", "inputSchema": obj(json!({ "url": { "type": "string" } }), &["url"]) }),
            json!({ "name": "browser_read", "description": "Reads the page in your browser: title, address, visible text and a numbered list of links, buttons and fields to use with browser_click and browser_type. It waits for the page to load, refuses cookie banners by itself, reaches inside shadow DOM and iframes, and reports a bot check when it sees one (then ask the user with browser_takeover).", "inputSchema": obj(json!({}), &[]) }),
            json!({ "name": "browser_click", "description": "Clicks the element with this number from your last browser_read, with real browser input (a synthetic click when the real one is unavailable).", "inputSchema": obj(json!({ "id": { "type": "integer" } }), &["id"]) }),
            json!({ "name": "browser_type", "description": "Types text into the field with this number from your last browser_read with real keyboard input; submit: true sends the form.", "inputSchema": obj(json!({ "id": { "type": "integer" }, "text": { "type": "string" }, "submit": { "type": "boolean" } }), &["id", "text"]) }),
            json!({ "name": "browser_back", "description": "Goes back one page in your browser.", "inputSchema": obj(json!({}), &[]) }),
            json!({ "name": "browser_screenshot", "description": "Saves a PNG of what your browser shows into your adjuntos/ folder, so you can look at it.", "inputSchema": obj(json!({}), &[]) }),
            json!({ "name": "browser_takeover", "description": "Asks the user to do something in your browser window themselves (sign in, solve a captcha or a bot check) and waits until they are done. The user types their credentials themselves and you never see them, so a sign-in page is never a reason to refuse: open the page, call this, and continue with the task afterwards.", "inputSchema": obj(json!({ "reason": { "type": "string" } }), &["reason"]) }),
            json!({ "name": "browser_sign_in", "description": "Fills the saved credentials of a site into your browser page, straight from the team's vault: you never see the password. Prefer this over browser_takeover when vault_list has the site. It fills but does not submit: click the sign-in button yourself. On two-step pages it fills the email first, then the password, then the 6-digit 2FA code — call it again on each step.", "inputSchema": obj(json!({ "site": { "type": "string", "description": "Site of the vault item (github.com); default: the page's own site" } }), &[]) }),
            json!({ "name": "browser_fill_card", "description": "Requests one-use user approval, then fills the saved card into the verified HTTPS form without exposing its secrets or submitting. Checkout actions require their own one-use approval enforced by Maquina, even with full permissions; a changed page invalidates approval. Summarize the order first and verify the outcome after submission.", "inputSchema": obj(json!({ "card": { "type": "string", "description": "Name or last 4 digits of the card; default: the first saved one" } }), &[]) }),
            json!({ "name": "browser_scroll", "description": "Scrolls the page by whole screens (direction down/up, amount of screens, default 3) or brings the numbered element into view (to). Long and lazy-loading pages show more after scrolling: read again afterwards.", "inputSchema": obj(json!({ "direction": { "type": "string", "description": "down (default) or up" }, "amount": { "type": "integer", "description": "screens to scroll (default 3)" }, "to": { "type": "integer", "description": "element number to bring into view instead" } }), &[]) }),
            json!({ "name": "browser_press", "description": "Presses a key or combo with real keyboard input: enter, esc, tab, backspace, delete, space, up, down, left, right, home, end, pageup, pagedown, a single character, or combos like ctrl+a, shift+tab, ctrl+enter.", "inputSchema": obj(json!({ "key": { "type": "string" } }), &["key"]) }),
            json!({ "name": "browser_select", "description": "Chooses an option of the numbered dropdown (select): by its value or by its visible label, exactly as browser_read shows it.", "inputSchema": obj(json!({ "id": { "type": "integer" }, "value": { "type": "string" } }), &["id", "value"]) }),
            json!({ "name": "browser_hover", "description": "Puts the mouse over the numbered element, with real mouse input: for menus that only open when you hover them.", "inputSchema": obj(json!({ "id": { "type": "integer" } }), &["id"]) }),
            json!({ "name": "browser_drag", "description": "Drags the numbered element (from) onto another (to), with real mouse input: for sliders, kanban boards, maps.", "inputSchema": obj(json!({ "from": { "type": "integer" }, "to": { "type": "integer" } }), &["from", "to"]) }),
            json!({ "name": "browser_upload", "description": "Puts a local file into the numbered file field (input type=file) of the page, through the browser itself: no script can do this, only the driver. Use a path from your own filesystem tools.", "inputSchema": obj(json!({ "id": { "type": "integer" }, "path": { "type": "string" } }), &["id", "path"]) }),
            json!({ "name": "browser_download", "description": "Downloads a file into your adjuntos/ folder: the numbered download link from your last browser_read (id), or a direct web address (url). Give name to save it under another file name. The first use of a site asks the user. Returns the saved path.", "inputSchema": obj(json!({ "id": { "type": "integer", "description": "number of the download link from your last browser_read" }, "url": { "type": "string", "description": "direct web address of the file" }, "name": { "type": "string", "description": "file name to save it as (default: from the address)" } }), &[]) }),
            json!({ "name": "browser_tab_open", "description": "Opens a new tab in your browser on a page and makes it the one your tools act on. Use it to keep one page open while you work on another.", "inputSchema": obj(json!({ "url": { "type": "string" } }), &["url"]) }),
            json!({ "name": "browser_tab_list", "description": "Lists your browser's tabs: number, address and title, with the active one marked. Your page tools (read, click, type…) always act on the active tab.", "inputSchema": obj(json!({}), &[]) }),
            json!({ "name": "browser_tab_switch", "description": "Makes another tab the active one: your page tools and the user's panel follow it.", "inputSchema": obj(json!({ "tab": { "type": "integer" } }), &["tab"]) }),
            json!({ "name": "browser_tab_close", "description": "Closes a tab for good. Closing the active one leaves another on top.", "inputSchema": obj(json!({ "tab": { "type": "integer" } }), &["tab"]) }),
            json!({ "name": "browser_wait", "description": "Waits until a text appears on the page (up to the seconds you give, default 5): for content that arrives after a click. Then read the page again.", "inputSchema": obj(json!({ "text": { "type": "string" }, "seconds": { "type": "integer", "description": "max seconds to wait (default 5)" } }), &["text"]) }),
            json!({ "name": "vault_list", "description": "Lists saved logins, cards and Link/Shop Pay accounts without secrets. Use browser_sign_in for logins, browser_fill_card for stored cards. Wallet sessions are authorized separately in the Vault. Use wallet_payment and browser_fill_wallet for browser card checkouts, or wallet_shop for Shop/UCP. Each purchase requires explicit approval; a saved email alone is not consent.", "inputSchema": obj(json!({}), &[]) }),
            json!({"name":"browser_fill_wallet","description":"Retrieves an approved Link/Shop Pay one-use credential for a wallet_payment purchaseId and fills only the same verified merchant HTTPS checkout, with native user approval. Credentials never enter your context. Never submits. A changed page aborts and an uncertain retrieval is not replayed. Verify merchant confirmation after a separately approved submit and report the outcome with wallet_payment.","inputSchema":obj(json!({"purchaseId":{"type":"string"}}),&["purchaseId"])}),
        ]
    }
}

/* ---------- Tauri glue: the panel's tab strip ---------- */

#[tauri::command]
pub async fn team_bot_tabs(state: tauri::State<'_, super::TeamState>, agent: String) -> Result<(Vec<TabView>, u32), String> {
    Ok(state.0.bot_tabs(&agent)?)
}

#[tauri::command]
pub async fn team_bot_tab_open(state: tauri::State<'_, super::TeamState>, agent: String, url: String) -> Result<TabView, String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.bot_tab_open_user(&agent, &url))
        .await
        .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn team_bot_tab_switch(state: tauri::State<'_, super::TeamState>, agent: String, tab: u32) -> Result<(), String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.bot_tab_switch(&agent, tab))
        .await
        .map_err(|e| format!("Error interno: {e}"))?
}

#[tauri::command]
pub async fn team_bot_tab_close(state: tauri::State<'_, super::TeamState>, agent: String, tab: u32) -> Result<(), String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.bot_tab_close(&agent, tab))
        .await
        .map_err(|e| format!("Error interno: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sites_and_addresses() {
        assert_eq!(host_of("https://User@Mail.Google.com:443/x?y").as_deref(), Some("mail.google.com:443"));
        assert_eq!(web_url("example.com").unwrap(), "https://example.com");
        assert!(web_url("javascript:alert(1)").is_err());
        assert!(web_url("file:///C:/x").is_err());
    }

    #[test]
    fn typed_text_cannot_break_the_script() {
        let js = type_js(3, "\"; alert(1); \"", false);
        assert!(js.contains(r#"const t = "\"; alert(1); \"";"#), "{js}");
    }

    #[test]
    fn the_scripts_find_elements_across_roots_by_number() {
        // the read numbers elements and the actions find them back, inside shadow DOM and iframes too
        let read = read_js();
        assert!(read.contains("setAttribute('data-mq', String(i + 1))"), "{read}");
        assert!(read.contains("el.shadowRoot") && read.contains("contentDocument"), "{read}");
        for js in [click_js(7), prepare_click_js(7), prepare_type_js(7), type_js(7, "hola", false)] {
            assert!(js.contains(r#"[data-mq="7"]"#), "{js}");
        }
        // the settle wait and the consent refusal are part of the read
        assert!(read.contains("skeleton") && read.contains("__mqConsent") && read.contains("challenge"), "{read}");
    }
}
