//! Portable image of an immutable quote, using Maquina's bundled font and market icons.

use crate::market_data::MarketQuote;
use base64::{engine::general_purpose::STANDARD, Engine};
use include_dir::{include_dir, Dir};
use resvg::{tiny_skia, usvg};
use serde_json::Value;
use std::sync::{Arc, OnceLock};

static ICONS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../public/market-icons");
static FONT_DB: OnceLock<Arc<usvg::fontdb::Database>> = OnceLock::new();
static ICON_MANIFEST: OnceLock<Value> = OnceLock::new();

fn xml(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

fn text(svg: &mut String, x: f64, y: f64, size: u32, color: &str, value: &str) {
    svg.push_str(&format!("<text x=\"{x}\" y=\"{y}\" font-size=\"{size}\" fill=\"{color}\">{}</text>", xml(value)));
}

fn number(value: f64, max_decimals: usize) -> String {
    let mut raw = format!("{:.*}", max_decimals, value.abs());
    while raw.ends_with('0') && raw.split_once('.').is_some_and(|(_, d)| d.len() > 2) { raw.pop(); }
    let (whole, fraction) = raw.split_once('.').unwrap_or((&raw, "00"));
    let mut grouped = String::new();
    for (index, digit) in whole.chars().enumerate() {
        if index > 0 && (whole.len() - index) % 3 == 0 { grouped.push('.'); }
        grouped.push(digit);
    }
    format!("{}{grouped},{fraction}", if value < 0.0 { "-" } else { "" })
}

fn amount(quote: &MarketQuote, value: f64) -> String {
    let decimals = if value.abs() > 0.0 && value.abs() < 1.0 {
        (-(value.abs().log10().floor()) as usize + 5).clamp(2, 16)
    } else if quote.kind == "future" { 6 } else if quote.kind == "currency" { 5 } else { 2 };
    let currency = if quote.unit.as_deref() == Some("points") { "" } else {
        match quote.currency.as_str() { "USD" => "$", "EUR" => "€", "GBP" => "£", "JPY" | "CNY" => "¥", _ => "" }
    };
    format!("{}{currency}{}", if value < 0.0 { "-" } else { "" }, number(value.abs(), decimals))
}

fn compact(value: f64) -> String {
    for (threshold, suffix) in [(1e12, "bill."), (1e9, "mil M"), (1e6, "M"), (1e3, "mil")] {
        if value.abs() >= threshold { return format!("{} {suffix}", number(value / threshold, 2)); }
    }
    number(value, 2)
}

fn logo(quote: &MarketQuote) -> Option<&'static [u8]> {
    let manifest = ICON_MANIFEST.get_or_init(|| serde_json::from_str(include_str!("../../../public/market-icons/manifest.json")).expect("bundled market icon manifest"));
    let (group, symbol) = match quote.kind.as_str() {
        "crypto" => ("crypto", quote.symbol.split('-').next()?),
        "equity" => ("stocks", quote.symbol.as_str()),
        "index" => ("indices", quote.symbol.as_str()),
        _ => return None,
    };
    ICONS.get_file(manifest[group][symbol]["file"].as_str()?).map(|file| file.contents())
}

fn card_svg(quote: &MarketQuote) -> Result<String, String> {
    if !quote.price.is_finite() || quote.symbol.is_empty() || quote.name.is_empty()
        || [quote.change, quote.change_percent, quote.high, quote.low, quote.volume].iter().flatten().any(|n| !n.is_finite()) {
        return Err("La cotización no contiene valores válidos para dibujar la tarjeta.".into());
    }
    let stamp = i64::try_from(quote.quoted_at).ok().and_then(chrono::DateTime::from_timestamp_millis)
        .ok_or("La fecha de cotización no es válida.")?.format("%d/%m/%Y %H:%M UTC").to_string();
    let future = quote.kind == "future";
    let height = if future { 508 } else { 488 };
    let trend = quote.change_percent.or(quote.change);
    let color = match trend { Some(n) if n > 0.0 => "#52c99a", Some(n) if n < 0.0 => "#f17d7d", _ => "#a0a4ad" };
    let foreground = "#f1f1f4";
    let muted = "#a0a4ad";
    let mut svg = format!(r##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="440" height="{height}" viewBox="0 0 440 {height}" font-family="Geist">
        <defs><filter id="brand"><feColorMatrix type="matrix" values="-1 0 0 0 1 0 -1 0 0 1 0 0 -1 0 1 0 0 0 1 0"/></filter>
        <clipPath id="price-bounds"><rect x="24" y="87" width="326" height="47"/></clipPath></defs>
        <rect width="440" height="{height}" fill="#13151a"/>
        <rect x="0.5" y="0.5" width="439" height="{}" rx="14" fill="none" stroke="#30333a"/>
        <rect x="24" y="24" width="40" height="40" rx="10" fill="#101116" stroke="#30333a"/>
        "##, height - 1);
    if let Some(icon) = logo(quote) {
        let filter = if quote.kind == "equity" { " filter=\"url(#brand)\"" } else { "" };
        svg.push_str(&format!("<image x=\"30\" y=\"30\" width=\"28\" height=\"28\" xlink:href=\"data:image/svg+xml;base64,{}\"{filter}/>", STANDARD.encode(icon)));
    } else {
        svg.push_str("<path d=\"M32 53V36 M32 53H56 M36 48L42 41L48 45L55 35\" fill=\"none\" stroke=\"#a0a4ad\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>");
    }
    // Long provider names remain legible; the source symbol is always retained below.
    let name: String = quote.name.chars().take(36).collect();
    let name = if quote.name.chars().count() > 36 { format!("{name}…") } else { name };
    text(&mut svg, 76.0, 41.0, 14, foreground, &name);
    let kind = match quote.kind.as_str() { "crypto" => "Criptomoneda", "equity" => "Acción", "etf" => "ETF", "index" => "Índice", "future" => "Futuros", "currency" => "Divisas", "fund" => "Fondo de inversión", _ => "Activo" };
    text(&mut svg, 76.0, 60.0, 10, muted, &format!("{} · {kind}", quote.symbol));
    let price = amount(quote, quote.price);
    let price_size = if price.chars().count() > 16 { 24 } else { 34 };
    svg.push_str("<g clip-path=\"url(#price-bounds)\">");
    text(&mut svg, 24.0, 119.0, price_size, foreground, &price);
    svg.push_str("</g>");
    if quote.unit.as_deref() != Some("points") { text(&mut svg, 374.0, 117.0, 11, muted, &quote.currency); }
    if let Some(unit) = quote.unit.as_deref() {
        text(&mut svg, 24.0, 139.0, 10, muted, match unit { "troy-ounce" => "por onza troy", "barrel" => "por barril", "pound" => "por libra", "mmbtu" => "por MMBtu", "points" => "puntos", _ => "" });
    }
    let variation = match trend {
        None => "Variación no disponible".into(),
        Some(_) => {
            let percentage = quote.change_percent.map(|n| format!("{}{} %", if n > 0.0 { "+" } else { "" }, number(n, 2))).unwrap_or_else(|| "—".into());
            let change = quote.change.map(|n| format!("  ({}{})", if n > 0.0 { "+" } else { "" }, amount(quote, n))).unwrap_or_default();
            format!("{percentage}{change}")
        }
    };
    text(&mut svg, 24.0, 165.0, 12, color, &variation);
    if trend.is_some() { text(&mut svg, 24.0, 182.0, 10, muted, if quote.change_period == "24h" { "últimas 24 h" } else { "respecto al cierre anterior" }); }
    let points: Vec<_> = quote.points.iter().filter(|p| p.at > 0 && p.value.is_finite()).collect();
    let range = points.first().zip(points.last()).filter(|(first, last)| points.len() >= 2 && last.at > first.at);
    if let Some((first, last)) = range {
        let low = points.iter().map(|p| p.value).fold(f64::INFINITY, f64::min);
        let high = points.iter().map(|p| p.value).fold(f64::NEG_INFINITY, f64::max);
        let path = points.iter().enumerate().map(|(i, p)| {
            let x = 28.0 + (p.at.saturating_sub(first.at)) as f64 / (last.at - first.at) as f64 * 384.0;
            let y = if high == low { 244.0 } else { 284.0 - (p.value - low) / (high - low) * 72.0 };
            format!("{}{x:.2},{y:.2}", if i == 0 { "M" } else { "L" })
        }).collect::<Vec<_>>().join(" ");
        svg.push_str(&format!("<path id=\"price-series\" d=\"{path}\" fill=\"none\" stroke=\"{color}\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>"));
        text(&mut svg, 195.0, 307.0, 9, muted, "Sesión de la fuente · intervalos de 5 min");
    } else {
        text(&mut svg, 128.0, 250.0, 11, muted, "Serie de precios no disponible");
    }
    svg.push_str("<path d=\"M24 325H416 M24 385H416\" stroke=\"#30333a\"/>");
    for (x, label, value) in [
        (24.0, "Mín. sesión", quote.low.map(|n| amount(quote, n))),
        (160.0, "Máx. sesión", quote.high.map(|n| amount(quote, n))),
        (306.0, "Volumen", quote.volume.map(compact)),
    ] {
        text(&mut svg, x, 345.0, 10, muted, label);
        text(&mut svg, x, 367.0, 12, foreground, value.as_deref().unwrap_or("—"));
    }
    text(&mut svg, 24.0, 405.0, 9, foreground, match quote.market_state.as_str() { "continuous" => "Mercado continuo", "regular" => "Sesión abierta", _ => "Sesión cerrada" });
    svg.push_str("<g text-anchor=\"end\">");
    text(&mut svg, 416.0, 405.0, 9, muted, &quote.exchange);
    text(&mut svg, 416.0, 451.0, 10, muted, &quote.source);
    svg.push_str("</g>");
    text(&mut svg, 24.0, 433.0, 9, muted, "Última cotización");
    text(&mut svg, 24.0, 451.0, 10, foreground, &stamp);
    text(&mut svg, 24.0, 475.0, 9, muted, "Los datos pueden ser diferidos.");
    if future { text(&mut svg, 24.0, 495.0, 9, muted, "Contrato de futuros; no es precio spot."); }
    svg.push_str("</svg>");
    Ok(svg)
}

pub(super) fn render_png(quote: &MarketQuote) -> Result<Vec<u8>, String> {
    let svg = card_svg(quote)?;
    let fontdb = FONT_DB.get_or_init(|| {
        let mut db = usvg::fontdb::Database::new();
        db.load_font_data(include_bytes!("../../../src/assets/fonts/geist/Geist[wght].ttf").to_vec());
        db.set_sans_serif_family("Geist");
        Arc::new(db)
    });
    let options = usvg::Options { font_family: "Geist".into(), fontdb: fontdb.clone(), ..Default::default() };
    let tree = usvg::Tree::from_str(&svg, &options).map_err(|_| "No se pudo dibujar la tarjeta de cotización.")?;
    let size = tree.size().to_int_size();
    let mut image = tiny_skia::Pixmap::new(size.width() * 2, size.height() * 2).ok_or("No se pudo crear la imagen de cotización.")?;
    resvg::render(&tree, tiny_skia::Transform::from_scale(2.0, 2.0), &mut image.as_mut());
    image.encode_png().map_err(|_| "No se pudo guardar la imagen de cotización.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quote() -> MarketQuote {
        serde_json::from_value(serde_json::json!({
            "symbol":"BTC-USD","name":"Bitcoin USD","kind":"crypto","currency":"USD","price":73333.62,
            "change":-1429.281,"changePercent":-1.912,"changePeriod":"24h","previousClose":74762.901,
            "high":73799.33,"low":73264.47,"volume":28757174272.0,"exchange":"CCC","marketState":"continuous",
            "quotedAt":1794364614000u64,"fetchedAt":1794364616276u64,"source":"Yahoo Finance",
            "sourceUrl":"https://finance.yahoo.com/quote/BTC-USD/","unit":null,
            "points":[{"at":1794355200000u64,"value":73710.53},{"at":1794355500000u64,"value":73500.0},{"at":1794364614000u64,"value":73333.62}]
        })).unwrap()
    }

    #[test]
    fn quote_image_uses_the_snapshot_values_source_and_observation_time() {
        let q = quote();
        let svg = card_svg(&q).unwrap();
        for expected in ["Bitcoin USD", "BTC-USD", "73.333,62", "-1,91 %", "últimas 24 h", "Yahoo Finance", "11/11/2026", "UTC", "diferidos", "data:image/svg+xml;base64,"] {
            assert!(svg.contains(expected), "Missing {expected}");
        }
        assert_eq!(svg.matches("id=\"price-series\"").count(), 1);
        let bytes = render_png(&q).unwrap();
        let decoder = png::Decoder::new(std::io::Cursor::new(&bytes));
        let reader = decoder.read_info().unwrap();
        assert_eq!((reader.info().width, reader.info().height), (880, 976));
        assert!(bytes.len() < 10 * 1024 * 1024);
        let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.tmp/telegram-market-cards");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("bitcoin.png"), &bytes).unwrap();
    }

    #[test]
    fn missing_series_and_metrics_remain_unavailable_in_the_photo() {
        let mut q = quote();
        q.points.clear(); q.change = None; q.change_percent = None;
        q.high = None; q.low = None; q.volume = None;
        let svg = card_svg(&q).unwrap();
        assert!(svg.contains("Serie de precios no disponible"));
        assert!(svg.contains("Variación no disponible"));
        assert!(!svg.contains("id=\"price-series\""));
        assert!(render_png(&q).is_ok());
    }

    #[test]
    fn quote_image_preserves_small_prices_units_and_escapes_provider_text() {
        let mut q = quote();
        q.price = 0.00001234;
        assert!(card_svg(&q).unwrap().contains("0,00001234"));
        q.name = "Asset & Co <script>".into();
        q.kind = "future".into(); q.unit = Some("troy-ounce".into());
        let svg = card_svg(&q).unwrap();
        assert!(svg.contains("Asset &amp; Co &lt;script&gt;"));
        assert!(svg.contains("por onza troy") && svg.contains("no es precio spot"));
        q.price = f64::NAN;
        assert!(render_png(&q).is_err());
    }
}
