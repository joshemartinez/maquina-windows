//! Lectura ligera de páginas públicas para los bots: descarga y convierte a Markdown sin abrir
//! el navegador. Inspirado en la lectura rápida de Obscura, pero nativo de Maquina: reusa las
//! reglas de direcciones web del navegador y no ejecuta la página, solo lee su texto.

use super::Team;
use serde_json::{json, Value};
use std::io::Read;
use std::time::Duration;

/// Lo más largo que puede ser una dirección pedida
const MAX_URL: usize = 2_000;
/// Lo más que se descarga de una página
const MAX_BYTES: usize = 2_000_000;
/// Lo más que se devuelve al bot (caracteres de Markdown)
const MAX_MD: usize = 20_000;
/// Lo que se devuelve por página cuando se leen varias a la vez
const MAX_MD_MANY: usize = 6_000;
/// Cuántas páginas lee `web_read_many` a la vez
pub const MANY_MAX: usize = 10;

const PRIVATE_MSG: &str = "Es una dirección privada de esta red; web_read solo lee páginas públicas. Para esa página usa el navegador (browser_open), que te pedirá permiso.";

/// Una página descargada, lista para convertir.
pub struct Page {
    /// La dirección final, tras las redirecciones que hubo
    pub url: String,
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

/* ---------- direcciones ---------- */

/// Valida una dirección de página pública: http(s), sin credenciales de usuario, puertos
/// estándar y sin direcciones privadas literales (localhost y redes internas).
pub(super) fn public_url(url: &str) -> Result<String, String> {
    let raw = url.trim();
    if raw.is_empty() || raw.len() > MAX_URL || raw.chars().any(char::is_whitespace) {
        return Err("Dirección no válida".into());
    }
    let lower = raw.to_lowercase();
    if ["javascript:", "data:", "file:", "vbscript:", "about:", "blob:"].iter().any(|s| lower.starts_with(s)) {
        return Err("Solo direcciones http(s)".into());
    }
    let full = if raw.contains("://") { raw.to_string() } else { format!("https://{raw}") };
    let parsed = reqwest::Url::parse(&full).map_err(|_| "Dirección no válida".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Solo direcciones http(s)".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("La dirección no puede llevar usuario ni contraseña".into());
    }
    match parsed.port() {
        None => {}
        Some(80) | Some(443) => {}
        Some(_) => return Err("Solo los puertos 80 y 443".into()),
    }
    let host = parsed.host_str().ok_or("Dirección sin dominio")?.to_lowercase();
    if is_private_host(&host) {
        return Err(PRIVATE_MSG.into());
    }
    Ok(parsed.to_string())
}

/// Un nombre de dominio (o IP literal) pertenece a una red privada.
fn is_private_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    let lower = h.to_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        return true;
    }
    for tail in [".local", ".internal", ".home", ".lan", ".localdomain", ".intranet", ".corp", ".kubernetes", ".test", ".invalid"] {
        if lower.ends_with(tail) {
            return true;
        }
    }
    if lower.contains(':') {
        return match lower.parse::<std::net::Ipv6Addr>() {
            Ok(ip) => private_v6(&ip),
            Err(_) => true,
        };
    }
    match numeric_host_v4(&lower) {
        Some(v) => private_u32(v),
        None => false,
    }
}

/// Direcciones solo de dígitos y puntos, con el significado amplio de los números de IP
/// («127.1» es 127.0.0.1); None cuando el nombre no es una dirección numérica.
fn numeric_host_v4(h: &str) -> Option<u32> {
    let parts: Vec<&str> = h.split('.').collect();
    if !(1..=4).contains(&parts.len()) {
        return None;
    }
    let mut nums = Vec::new();
    for p in &parts {
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        nums.push(p.parse::<u32>().ok()?);
    }
    let last = nums.pop().unwrap();
    if last > 0xFF_FF_FF {
        return None;
    }
    let mut value: u32 = 0;
    for n in &nums {
        value = (value << 8) | n;
    }
    let shift = 8 * (4 - nums.len());
    if shift >= 32 {
        value = last;
    } else {
        value = (value << shift) | last;
    }
    Some(value)
}

fn private_u32(v: u32) -> bool {
    let [a, b, _, _] = v.to_be_bytes();
    matches!(a, 0 | 10 | 127) || (a == 169 && b == 254) || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168) || (a == 198 && (b == 18 || b == 19)) || a >= 224
}

fn private_v4(ip: &std::net::Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified() || ip.is_broadcast() || ip.is_documentation() || (a == 100 && (64..=127).contains(&b)) || a >= 224
}

fn private_v6(ip: &std::net::Ipv6Addr) -> bool {
    let s = ip.segments();
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
        || (s[0] & 0xffc0) == 0xfe80 // link local fe80::/10
        || ip.to_ipv4().map(|v4| private_v4(&v4)).unwrap_or(false)
}

/// Un host es público cuando su nombre (literal o ya resuelto por DNS) no cae en redes privadas.
fn host_is_public(host: &str, port: u16) -> Result<(), String> {
    if is_private_host(host) {
        return Err(PRIVATE_MSG.into());
    }
    use std::net::ToSocketAddrs;
    let addrs: Vec<_> = (host, port).to_socket_addrs().map_err(|_| "No se pudo resolver el dominio".to_string())?.collect();
    if addrs.is_empty() {
        return Err("No se pudo resolver el dominio".into());
    }
    for a in addrs {
        let private = match a.ip() {
            std::net::IpAddr::V4(v4) => private_v4(&v4),
            std::net::IpAddr::V6(v6) => private_v6(&v6),
        };
        if private {
            return Err("El dominio apunta a una dirección privada de esta red".into());
        }
    }
    Ok(())
}

/* ---------- HTML → Markdown ---------- */

/// El título de la página, limpio; vacío si no lo hay.
pub(super) fn page_title(html: &str) -> String {
    let Some(i) = html.to_lowercase().find("<title") else { return String::new() };
    let Some(open_end) = html[i..].find('>') else { return String::new() };
    let body = &html[i + open_end + 1..];
    let end = body.to_lowercase().find("</title").unwrap_or(body.len());
    decode_entities(&body[..end]).split_whitespace().collect::<Vec<_>>().join(" ")
}

/// HTML → Markdown. `base` resuelve los enlaces e imágenes relativos.
pub(super) fn html_to_markdown(html: &str, base: &str) -> String {
    let mut m = Md::new(base);
    let mut rest = html;
    while let Some(i) = rest.find('<') {
        m.text(&rest[..i]);
        let after = &rest[i + 1..];
        if after.starts_with("!--") {
            match after.find("-->") {
                Some(j) => rest = &after[j + 3..],
                None => break,
            }
            continue;
        }
        if after.starts_with('!') {
            match after.find('>') {
                Some(j) => rest = &after[j + 1..],
                None => break,
            }
            continue;
        }
        let Some(close) = after.find('>') else { break };
        m.tag(&after[..close]);
        rest = &after[close + 1..];
    }
    m.text(rest);
    m.finish()
}

/// Un valor de atributo de una etiqueta (`href`, `src`, `alt`…), si está. Busca sin distinguir
/// mayúsculas pero devuelve el valor original, tal como está escrito.
fn attr_of(tag: &str, name: &str) -> Option<String> {
    let hay = tag.as_bytes();
    let needle = name.as_bytes();
    let mut from = 0;
    while from + needle.len() <= hay.len() {
        let i = (from..=hay.len() - needle.len()).find(|&i| hay[i..i + needle.len()].eq_ignore_ascii_case(needle))?;
        let before_ok = i == 0 || !(hay[i - 1].is_ascii_alphanumeric() || hay[i - 1] == b'-' || hay[i - 1] == b'_');
        let mut j = i + needle.len();
        while j < hay.len() && hay[j].is_ascii_whitespace() {
            j += 1;
        }
        if before_ok && j < hay.len() && hay[j] == b'=' {
            let mut k = j + 1;
            while k < hay.len() && hay[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < hay.len() && (hay[k] == b'"' || hay[k] == b'\'') {
                let quote = hay[k];
                let start = k + 1;
                let end = hay[start..].iter().position(|&b| b == quote)? + start;
                return Some(tag[start..end].to_string());
            }
            let start = k;
            let end = hay[start..].iter().position(|b| b.is_ascii_whitespace()).map(|p| start + p).unwrap_or(hay.len());
            return if end > start { Some(tag[start..end].to_string()) } else { Some(String::new()) };
        }
        from = i + needle.len();
    }
    None
}

/// Resuelve un enlace o imagen contra la dirección de la página.
fn resolve(base: &str, href: &str) -> String {
    let href = href.trim();
    let lower = href.to_lowercase();
    if href.is_empty() || lower.starts_with("javascript:") || lower.starts_with("data:") {
        return String::new();
    }
    match reqwest::Url::parse(base).and_then(|b| b.join(href)) {
        Ok(u) => u.to_string(),
        Err(_) => href.to_string(),
    }
}

/// Los espacios que un texto suelto deja a cada lado del trozo con contenido.
fn spaces_around(tail: &str, trimmed: &str) -> (usize, usize) {
    (tail.len() - tail.trim_start().len(), tail.trim_start().len() - trimmed.len())
}

enum ListKind {
    Ul,
    Ol(u32),
}

struct Row {
    cells: Vec<String>,
    cur: String,
    header: bool,
}

/// El conversor: recorre etiquetas y va escribiendo Markdown.
struct Md<'a> {
    out: String,
    base: &'a str,
    /// etiquetas cuyo contenido se tira entero (script, style, svg…)
    skip: Vec<String>,
    list: Vec<ListKind>,
    pre: usize,
    inline_pos: Vec<usize>,
    link: Option<String>,
    pending_break: bool,
    pending_prefix: Option<String>,
    row: Option<Row>,
}

impl<'a> Md<'a> {
    fn new(base: &'a str) -> Self {
        Self {
            out: String::new(),
            base,
            skip: vec![],
            list: vec![],
            pre: 0,
            inline_pos: vec![],
            link: None,
            pending_break: false,
            pending_prefix: None,
            row: None,
        }
    }

    /// A dónde va el texto: a la salida o, dentro de una celda, a la celda.
    fn sink(&mut self) -> &mut String {
        match &mut self.row {
            Some(r) => &mut r.cur,
            None => &mut self.out,
        }
    }

    /// Un salto de párrafo pendiente; no rompe un prefijo recién pedido («> », «# »).
    fn block(&mut self) {
        if self.pending_prefix.is_none() && self.row.is_none() {
            self.pending_break = true;
        }
    }

    fn flush_break(&mut self) {
        while self.out.ends_with(' ') {
            self.out.pop();
        }
        if self.out.is_empty() {
            return;
        }
        if self.out.ends_with("\n\n") {
            return;
        }
        if self.out.ends_with('\n') {
            self.out.push('\n');
        } else {
            self.out.push_str("\n\n");
        }
    }

    /// Aplica lo pendiente antes de escribir contenido: salto y prefijo.
    fn start_content(&mut self) {
        if self.row.is_none() {
            if self.pending_break {
                self.flush_break();
                self.pending_break = false;
            }
        }
        if let Some(p) = self.pending_prefix.take() {
            self.sink().push_str(&p);
        }
    }

    fn text(&mut self, raw: &str) {
        if !self.skip.is_empty() || raw.is_empty() {
            return;
        }
        let decoded = decode_entities(raw);
        if self.pre > 0 {
            self.sink().push_str(&decoded);
            return;
        }
        // colapsa las corridas de espacios; conserva un espacio de frontera cuando lo había
        let mut t = String::new();
        let mut ws = false;
        for c in decoded.chars() {
            if c.is_whitespace() {
                ws = true;
            } else {
                if ws && !t.is_empty() {
                    t.push(' ');
                }
                ws = false;
                t.push(c);
            }
        }
        if ws && !t.is_empty() {
            t.push(' ');
        }
        if t.is_empty() {
            return;
        }
        self.start_content();
        let sink = self.sink();
        if raw.starts_with(char::is_whitespace) && !sink.is_empty() && !sink.ends_with(' ') && !sink.ends_with('\n') {
            sink.push(' ');
        }
        sink.push_str(&t);
    }

    /// Envía lo escrito desde `pos` con `wrap` («**», «_», «`») o como enlace.
    fn wrap_tail(&mut self, wrap: Option<&str>) {
        let Some(pos) = self.inline_pos.pop() else { return };
        let tail = self.sink()[pos..].to_string();
        let trimmed = tail.trim();
        if trimmed.is_empty() {
            return;
        }
        let (lead, trail) = spaces_around(&tail, trimmed);
        let href = self.link.take().unwrap_or_default();
        let url = resolve(self.base, &href);
        let sink = self.sink();
        sink.truncate(pos);
        sink.push_str(&" ".repeat(lead));
        match wrap {
            Some(w) => {
                sink.push_str(w);
                sink.push_str(trimmed);
                sink.push_str(w);
            }
            None => {
                if url.is_empty() {
                    sink.push_str(trimmed);
                } else {
                    sink.push_str(&format!("[{trimmed}]({url})"));
                }
            }
        }
        sink.push_str(&" ".repeat(trail));
    }

    /// Marca dónde empieza un formato en línea, para envolverlo al cerrar.
    fn open_inline(&mut self) {
        let pos = self.sink().len();
        self.inline_pos.push(pos);
    }

    fn emit_row(&mut self) {
        if let Some(r) = self.row.take() {
            self.flush_break();
            self.out.push_str(&format!("| {} |\n", r.cells.join(" | ")));
            if r.header {
                self.out.push_str(&format!("|{}|\n", " --- |".repeat(r.cells.len())));
            }
            self.pending_break = true;
        }
    }

    fn tag(&mut self, src: &str) {
        let closing = src.starts_with('/');
        let name: String = src.trim_start_matches('/').chars().take_while(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase();
        if name.is_empty() {
            return;
        }
        // dentro de algo que se tira, solo cuenta su etiqueta de cierre
        if let Some(top) = self.skip.last() {
            if closing && top == &name {
                self.skip.pop();
                self.block();
            } else if !closing && top == &name {
                self.skip.push(name); // anidación (svg dentro de svg)
            }
            return;
        }
        match name.as_str() {
            "script" | "style" | "noscript" | "svg" | "iframe" | "canvas" | "template" | "object" | "embed" | "audio" | "video" | "head" | "select" | "textarea" | "math" => {
                if !closing {
                    self.skip.push(name);
                }
            }
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                if closing {
                    self.block();
                } else {
                    self.block();
                    self.pending_break = true;
                    self.pending_prefix = Some(format!("{} ", "#".repeat(name[1..].parse::<usize>().unwrap_or(1))));
                }
            }
            "blockquote" => {
                if closing {
                    self.block();
                } else {
                    self.block();
                    self.pending_break = true;
                    self.pending_prefix = Some("> ".into());
                }
            }
            "ul" => {
                if closing {
                    self.list.pop();
                } else {
                    self.list.push(ListKind::Ul);
                }
                self.block();
            }
            "ol" => {
                if closing {
                    self.list.pop();
                } else {
                    self.list.push(ListKind::Ol(0));
                }
                self.block();
            }
            "li" => {
                self.block();
                if !closing {
                    let prefix = match self.list.last_mut() {
                        Some(ListKind::Ol(n)) => {
                            *n += 1;
                            format!("{}. ", n)
                        }
                        _ => "- ".to_string(),
                    };
                    self.pending_break = true;
                    self.pending_prefix = Some(prefix);
                }
            }
            "pre" => {
                if closing {
                    self.pre = self.pre.saturating_sub(1);
                    self.out.push_str("\n```\n");
                    self.pending_break = true;
                } else {
                    self.flush_break();
                    self.out.push_str("```\n");
                    self.pre += 1;
                }
            }
            "code" => {
                if self.pre == 0 {
                    if closing {
                        self.wrap_tail(Some("`"));
                    } else {
                        self.open_inline();
                    }
                }
            }
            "b" | "strong" => {
                if closing {
                    self.wrap_tail(Some("**"));
                } else {
                    self.open_inline();
                }
            }
            "i" | "em" => {
                if closing {
                    self.wrap_tail(Some("_"));
                } else {
                    self.open_inline();
                }
            }
            "a" => {
                if closing {
                    self.wrap_tail(None);
                } else {
                    self.link = attr_of(src, "href");
                    self.open_inline();
                }
            }
            "img" => {
                if !closing {
                    let alt = attr_of(src, "alt").map(|a| decode_entities(&a)).unwrap_or_default();
                    let url = attr_of(src, "src").map(|s| resolve(self.base, &s)).unwrap_or_default();
                    if !url.is_empty() {
                        self.start_content();
                        self.sink().push_str(&format!("![{alt}]({url})"));
                    }
                }
            }
            "br" => {
                self.start_content();
                self.sink().push('\n');
            }
            "hr" => {
                self.flush_break();
                self.out.push_str("---");
                self.pending_break = true;
            }
            "tr" => {
                if closing {
                    self.emit_row();
                } else {
                    self.row = Some(Row { cells: vec![], cur: String::new(), header: false });
                }
            }
            "td" | "th" => {
                if let Some(r) = &mut self.row {
                    if closing {
                        r.cells.push(r.cur.trim().to_string());
                        r.cur.clear();
                    } else if name == "th" {
                        r.header = true;
                    }
                }
            }
            "table" => {
                if closing {
                    self.row = None;
                }
                self.block();
            }
            _ => self.block(),
        }
    }

    fn finish(mut self) -> String {
        self.flush_break();
        while self.out.ends_with('\n') {
            self.out.pop();
        }
        self.out
    }
}

/* ---------- entidades ---------- */

fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let b: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] != '&' {
            out.push(b[i]);
            i += 1;
            continue;
        }
        let mut j = i + 1;
        let mut name = String::new();
        while j < b.len() && j - i <= 12 && b[j] != ';' && b[j] != '&' {
            name.push(b[j]);
            j += 1;
        }
        if j < b.len() && b[j] == ';' && !name.is_empty() {
            let decoded = match name.strip_prefix('#') {
                Some(num) => numeric_entity(num),
                None => named_entity(&name.to_lowercase()),
            };
            if let Some(c) = decoded {
                out.push(c);
                i = j + 1;
                continue;
            }
        }
        out.push('&');
        i += 1;
    }
    out
}

fn numeric_entity(num: &str) -> Option<char> {
    let v = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
        u32::from_str_radix(hex, 16).ok()?
    } else {
        num.parse::<u32>().ok()?
    };
    char::from_u32(v)
}

fn named_entity(n: &str) -> Option<char> {
    Some(match n {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        "hellip" => '…',
        "mdash" => '—',
        "ndash" => '–',
        "lsquo" => '‘',
        "rsquo" => '’',
        "ldquo" => '“',
        "rdquo" => '”',
        "laquo" => '«',
        "raquo" => '»',
        "bull" => '•',
        "middot" => '·',
        "copy" => '©',
        "reg" => '®',
        "trade" => '™',
        "deg" => '°',
        "plusmn" => '±',
        "times" => '×',
        "divide" => '÷',
        "minus" => '−',
        "frac12" => '½',
        "frac14" => '¼',
        "frac34" => '¾',
        "sup2" => '²',
        "sup3" => '³',
        "micro" => 'µ',
        "para" => '¶',
        "sect" => '§',
        "dagger" => '†',
        "permil" => '‰',
        "larr" => '←',
        "rarr" => '→',
        "uarr" => '↑',
        "darr" => '↓',
        "harr" => '↔',
        "euro" => '€',
        "pound" => '£',
        "yen" => '¥',
        "cent" => '¢',
        "ensp" => '\u{2002}',
        "emsp" => '\u{2003}',
        "thinsp" => '\u{2009}',
        "aacute" => 'á',
        "eacute" => 'é',
        "iacute" => 'í',
        "oacute" => 'ó',
        "uacute" => 'ú',
        "agrave" => 'à',
        "egrave" => 'è',
        "igrave" => 'ì',
        "ograve" => 'ò',
        "ugrave" => 'ù',
        "ntilde" => 'ñ',
        "ccedil" => 'ç',
        "auml" => 'ä',
        "euml" => 'ë',
        "iuml" => 'ï',
        "ouml" => 'ö',
        "uuml" => 'ü',
        "aring" => 'å',
        "oslash" => 'ø',
        "aelig" => 'æ',
        "szlig" => 'ß',
        "acirc" => 'â',
        "ecirc" => 'ê',
        "icirc" => 'î',
        "ocirc" => 'ô',
        "ucirc" => 'û',
        _ => return None,
    })
}

/* ---------- el pipeline ---------- */

/// El pipeline completo de una página: validar → descargar → convertir → recortar. `fetch`
/// existe para que los tests prueben el pipeline sin red.
pub(super) fn read_page(url: &str, mut fetch: impl FnMut(&str) -> Result<Page, String>) -> Result<String, String> {
    read_page_capped(url, &mut fetch, MAX_MD)
}

fn read_page_capped(url: &str, fetch: &mut dyn FnMut(&str) -> Result<Page, String>, cap: usize) -> Result<String, String> {
    let url = public_url(url)?;
    let page = fetch(&url).map_err(|e| format!("No se pudo leer {url}: {e}"))?;
    let kind = page.content_type.split(';').next().unwrap_or("").trim().to_lowercase();
    if !["text/html", "text/plain", "application/xhtml+xml"].contains(&kind.as_str()) {
        return Err(format!("La dirección no es una página de texto ({})", if kind.is_empty() { "tipo desconocido" } else { &kind }));
    }
    let mut out = format!("<{}> · HTTP {} · {}\n\n", page.url, page.status, page.content_type);
    if kind == "text/plain" {
        out.push_str(page.body.trim());
    } else {
        let title = page_title(&page.body);
        if !title.is_empty() {
            out.push_str(&format!("# {}\n\n", title));
        }
        out.push_str(&html_to_markdown(&page.body, &page.url));
    }
    if out.chars().count() > cap {
        out = out.chars().take(cap).collect::<String>() + "\n\n(página recortada; pide secciones concretas si necesitas el resto)";
    }
    Ok(out)
}

/// Varias páginas a la vez, cada una con su resultado; un fallo no tira las demás.
pub(super) fn read_pages(urls: &[String], fetch: impl Fn(&str) -> Result<Page, String> + Send + Sync + 'static) -> Result<String, String> {
    if urls.is_empty() {
        return Err("Dame al menos una dirección".into());
    }
    if urls.len() > MANY_MAX {
        return Err(format!("Como mucho {MANY_MAX} direcciones por llamada"));
    }
    let fetch = std::sync::Arc::new(fetch);
    let mut threads = Vec::with_capacity(urls.len());
    for u in urls {
        let u = u.clone();
        let f = fetch.clone();
        threads.push(std::thread::spawn(move || read_page_capped(&u, &mut move |x| f(x), MAX_MD_MANY)));
    }
    let mut out = String::new();
    let mut ok = 0usize;
    for (i, t) in threads.into_iter().enumerate() {
        let result = t.join().map_err(|_| "Error interno leyendo las páginas".to_string())?;
        out.push_str(&format!("\n\n## {}\n\n", urls[i]));
        match result {
            Ok(text) => {
                ok += 1;
                out.push_str(&text);
            }
            Err(e) => out.push_str(&e),
        }
    }
    if ok == 0 {
        return Err(format!("Ninguna página se pudo leer. Detalle por dirección:{out}"));
    }
    Ok(format!("Leídas {ok} de {} páginas. Detalle por dirección:{out}", urls.len()))
}

/* ---------- la descarga real ---------- */

/// Descarga real: resuelve el nombre, rechaza las redes privadas (también tras cada
/// redirección) y trae la página con límites de tiempo y tamaño.
fn fetch(url: &str) -> Result<Page, String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "Dirección no válida".to_string())?;
    let host = parsed.host_str().ok_or("Dirección sin dominio")?.to_string();
    let port = parsed.port_or_known_default().unwrap_or(80);
    host_is_public(&host, port)?;
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(7))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("Demasiadas redirecciones");
            }
            let url = attempt.url();
            let host = match url.host_str() {
                Some(h) => h.to_string(),
                None => return attempt.error("La redirección no tiene dominio"),
            };
            if let Err(e) = host_is_public(&host, url.port_or_known_default().unwrap_or(80)) {
                return attempt.error(format!("La redirección lleva fuera de la web pública: {e}"));
            }
            attempt.follow()
        }))
        .user_agent("Maquina/0.1 web-read")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(url).send().map_err(|e| format!("No se pudo conectar: {e}"))?;
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        return Err(format!("El sitio respondió {status}"));
    }
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_BYTES {
            return Err(format!("La página pesa {} MB y el máximo es {} MB", len / (1024 * 1024), MAX_BYTES / (1024 * 1024)));
        }
    }
    let full = resp.url().to_string();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let mut bytes = Vec::new();
    resp.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes).map_err(|e| format!("Se cortó la descarga: {e}"))?;
    if bytes.len() > MAX_BYTES {
        return Err(format!("La página pasa de {} MB y se detuvo a medias", MAX_BYTES / (1024 * 1024)));
    }
    let body = decode_body(&bytes, &content_type);
    Ok(Page { url: full, status, content_type, body })
}

/// El texto de la página según el juego de caracteres que declara.
fn decode_body(bytes: &[u8], content_type: &str) -> String {
    let header = content_type.to_lowercase();
    let charset = header.split(';').find_map(|p| p.trim().strip_prefix("charset=")).unwrap_or("utf-8");
    if charset.starts_with("iso-8859-1") || charset == "latin1" || charset == "windows-1252" {
        bytes.iter().map(|&b| b as char).collect()
    } else if charset.starts_with("utf-16") {
        String::from_utf16_lossy(&bytes.chunks(2).map(|c| u16::from_le_bytes([c[0], *c.get(1).unwrap_or(&0)])).collect::<Vec<_>>())
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/* ---------- las herramientas del equipo ---------- */

impl Team {
    pub(super) fn tool_web_read(&self, url: &str) -> Result<String, String> {
        read_page(url, fetch)
    }

    pub(super) fn tool_web_read_many(&self, urls: &[String]) -> Result<String, String> {
        read_pages(urls, fetch)
    }

    pub(super) fn web_read_tool_defs() -> Vec<Value> {
        vec![
            json!({
                "name": "web_read",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true },
                "description": "Reads a public web page and returns its content as Markdown, without opening the browser: much faster and lighter than browser_open for pages you only need to read (articles, documentation, listings, search results). Does not run the page's JavaScript and cannot log in: for interactive pages, logins or anything visual use your browser tools instead. Refuses private addresses of the local network.",
                "inputSchema": { "type": "object", "properties": { "url": { "type": "string", "minLength": 1, "maxLength": 2000 } }, "required": ["url"], "additionalProperties": false }
            }),
            json!({
                "name": "web_read_many",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true },
                "description": "Reads several public web pages in parallel (up to 10) and returns each one's content as Markdown under its address. Same behavior and limits as web_read; a page that fails does not stop the rest. Use it for research and comparisons across several sources.",
                "inputSchema": { "type": "object", "properties": { "urls": { "type": "array", "items": { "type": "string", "minLength": 1, "maxLength": 2000 }, "minItems": 1, "maxItems": 10 } }, "required": ["urls"], "additionalProperties": false }
            }),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_pages_pass_and_private_addresses_are_refused() {
        assert_eq!(public_url("https://example.com/a?b=1").unwrap(), "https://example.com/a?b=1");
        assert_eq!(public_url("example.com/noticia").unwrap(), "https://example.com/noticia", "sin esquema se sobrentiende https");
        // el puerto por defecto explícito vale; la URL se normaliza igual
        assert_eq!(public_url("http://example.com:80/x").unwrap(), "http://example.com/x");
        for bad in [
            "http://localhost/", "http://127.0.0.1/", "http://127.1/", "http://10.0.0.1/", "http://192.168.1.1/",
            "http://172.16.0.1/", "http://172.31.9.9/", "http://0.0.0.0/", "http://169.254.1.1/", "http://[::1]/",
            "http://[fe80::1]/", "http://[fc00::1]/", "https://intranet.internal/", "https://app.local/",
            "https://nas.home/", "https://printer.lan/", "http://user:pass@example.com/", "ftp://example.com/",
            "javascript:alert(1)", "file:///c:/x", "https://example.com:8080/", "https://example.com:9222/",
            "", "   ", "https://example.com/\nHeader: x",
        ] {
            assert!(public_url(bad).is_err(), "{bad} debe rechazarse");
        }
    }

    #[test]
    fn html_becomes_readable_markdown() {
        let html = r#"<html><head><title>Página</title><style>h1{color:red}</style></head>
<body><script>alert("no")</script><noscript>activa js</noscript>
<h1>Hola</h1><p>Texto con <b>negrita</b>, <i>cursiva</i> y un <a href="/docs/a">enlace</a>.</p>
<ul><li>uno</li><li>dos</li></ul><ol><li>primero</li><li>segundo</li></ol>
<img src="pic.png" alt="Una foto">
</body></html>"#;
        let md = html_to_markdown(html, "https://example.com/dir/pagina");
        assert!(md.contains("# Hola"), "{md}");
        assert!(md.contains("**negrita**"), "{md}");
        assert!(md.contains("_cursiva_"), "{md}");
        assert!(md.contains("[enlace](https://example.com/docs/a)"), "una ruta que empieza en / es desde el origen: {md}");
        assert!(md.contains("- uno"), "{md}");
        assert!(md.contains("1. primero"), "{md}");
        assert!(md.contains("![Una foto](https://example.com/dir/pic.png)"), "{md}");
        assert!(!md.contains("alert"), "{md}");
        assert!(!md.contains("color:red"), "{md}");
        assert!(!md.contains("activa js"), "{md}");
    }

    #[test]
    fn entities_numbers_and_code_survive() {
        let md = html_to_markdown(
            "<p>a &amp; b &lt;c&gt; &#65;&#x42; caf&eacute; &hellip;</p><pre><code>if (x) { }</code></pre><blockquote><p>Cita</p></blockquote>",
            "https://x.test/",
        );
        assert!(md.contains("a & b <c> AB café …"), "{md}");
        assert!(md.contains("```\nif (x) { }\n```"), "{md}");
        assert!(md.contains("> Cita"), "{md}");
    }

    #[test]
    fn whitespace_collapses_and_blocks_separate() {
        let md = html_to_markdown("<div>  uno   dos\n\n  tres </div><p>siguente</p><h2>Sección</h2>", "https://x.test/");
        assert!(md.contains("uno dos tres"), "{md}");
        assert!(md.contains("\n\nsiguente\n"), "{md}");
        assert!(md.contains("## Sección"), "{md}");
    }

    #[test]
    fn tables_become_pipe_rows() {
        let md = html_to_markdown(
            "<table><tr><th>Nombre</th><th>Edad</th></tr><tr><td>Ana</td><td>30</td></tr></table>",
            "https://x.test/",
        );
        assert!(md.contains("| Nombre | Edad |"), "{md}");
        assert!(md.contains("| Ana | 30 |"), "{md}");
    }

    #[test]
    fn titles_are_extracted_and_cleaned() {
        assert_eq!(page_title("<html><head><title>  Mi &amp; página  </title></head></html>"), "Mi & página");
        assert_eq!(page_title("<p>sin título</p>"), "");
    }

    #[test]
    fn read_page_validates_fetches_and_caps() {
        let page = |body: String| {
            Ok(Page {
                url: "https://example.com/final".into(),
                status: 200,
                content_type: "text/html; charset=utf-8".into(),
                body,
            })
        };
        let out = read_page("https://example.com", |u| {
            assert_eq!(u, "https://example.com/", "la dirección se normaliza antes de descargar");
            page("<h1>Hola</h1><p>Cuerpo</p>".into())
        })
        .unwrap();
        assert!(out.contains("<https://example.com/final> · HTTP 200 · text/html"), "{out}");
        assert!(out.contains("# Hola"), "{out}");
        assert!(out.contains("Cuerpo"), "{out}");

        // las direcciones privadas se rechazan antes de tocar la red
        let mut called = false;
        assert!(read_page("http://localhost/x", |_| {
            called = true;
            Err("no".into())
        })
        .is_err());
        assert!(!called, "una dirección privada no debe llegar a descargarse");

        // una imagen no es una página de texto
        let err = read_page("https://example.com/x.png", |_| {
            Ok(Page { url: "https://example.com/x.png".into(), status: 200, content_type: "image/png".into(), body: String::new() })
        })
        .unwrap_err();
        assert!(err.contains("texto"), "{err}");

        // las páginas largas se recortan con aviso
        let long = format!("<p>{}</p>", "palabra ".repeat(40_000));
        let out = read_page("https://example.com", |_| page(long.clone())).unwrap();
        assert!(out.chars().count() < MAX_MD + 2_000, "el resultado no se recortó: {}", out.chars().count());
        assert!(out.contains("recortada"), "{out}");
    }

    #[test]
    fn read_page_reports_fetch_errors() {
        let err = read_page("https://example.com", |_| Err("El sitio respondió 404".into())).unwrap_err();
        assert!(err.contains("404"), "{err}");
    }

    #[test]
    fn several_pages_in_parallel_keep_each_result_separate() {
        let out = read_pages(
            &["https://example.com/a".into(), "http://localhost/x".into(), "https://example.com/b".into()],
            |u| {
                Ok(Page {
                    url: u.to_string(),
                    status: 200,
                    content_type: "text/html".into(),
                    body: format!("<h1>{}</h1>", if u.ends_with("/a") { "A" } else { "B" }),
                })
            },
        )
        .unwrap();
        assert!(out.contains("## https://example.com/a"), "{out}");
        assert!(out.contains("# A"), "{out}");
        assert!(out.contains("# B"), "{out}");
        assert!(out.contains("privada"), "la privada explica su fallo: {out}");

        assert!(read_pages(&[], |_| unreachable!()).is_err());
        let many: Vec<String> = (0..=MANY_MAX).map(|i| format!("https://example.com/{i}")).collect();
        assert!(read_pages(&many, |_| unreachable!()).is_err(), "más de {MANY_MAX} se rechaza antes de descargar");
    }

    /// Necesita red: lee una página pública real de ejemplo.
    #[test]
    #[ignore]
    fn reads_a_real_public_page() {
        let out = read_page("https://example.com", fetch).unwrap();
        assert!(out.contains("HTTP 200"), "{out}");
        assert!(out.contains("Example Domain"), "{out}");
    }
}
