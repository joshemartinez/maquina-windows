//! Read-only market observations. Prices are obtained by the application, never supplied by a model.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::Read,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarketQuote {
    pub symbol: String,
    pub name: String,
    pub kind: String,
    pub currency: String,
    pub price: f64,
    pub change: Option<f64>,
    pub change_percent: Option<f64>,
    pub change_period: String,
    pub previous_close: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub volume: Option<f64>,
    pub exchange: String,
    pub market_state: String,
    pub quoted_at: u64,
    pub fetched_at: u64,
    pub source: String,
    pub source_url: String,
    pub unit: Option<String>,
    pub points: Vec<MarketPoint>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct MarketPoint {
    pub at: u64,
    pub value: f64,
}

fn normalized(query: &str) -> String {
    query
        .trim()
        .to_lowercase()
        .replace(['á', 'à'], "a")
        .replace('é', "e")
        .replace('í', "i")
        .replace('ó', "o")
        .replace('ú', "u")
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn known_symbol(query: &str) -> Option<&'static str> {
    Some(match normalized(query).as_str() {
        "bitcoin" | "btc" => "BTC-USD",
        "ethereum" | "ether" | "eth" => "ETH-USD",
        "solana" | "sol" => "SOL-USD",
        "dogecoin" | "doge" => "DOGE-USD",
        "xrp" | "ripple" => "XRP-USD",
        "cardano" | "ada" => "ADA-USD",
        "litecoin" | "ltc" => "LTC-USD",
        "binancecoin" | "bnb" => "BNB-USD",
        "tether" | "usdt" => "USDT-USD",
        "usdc" => "USDC-USD",
        "avalanche" | "avax" => "AVAX-USD",
        "polkadot" | "dot" => "DOT-USD",
        "chainlink" | "link" => "LINK-USD",
        "shibainu" | "shib" => "SHIB-USD",
        "nvidia" | "nvivia" | "nvda" => "NVDA",
        "apple" | "aapl" => "AAPL",
        "microsoft" | "msft" => "MSFT",
        "google" | "alphabet" | "googl" => "GOOGL",
        "amazon" | "amzn" => "AMZN",
        "tesla" | "tsla" => "TSLA",
        "meta" | "facebook" => "META",
        "netflix" | "nflx" => "NFLX",
        "amd" => "AMD",
        "intel" | "intc" => "INTC",
        "coinbase" | "coin" => "COIN",
        "spotify" | "spot" => "SPOT",
        "uber" => "UBER",
        "airbnb" | "abnb" => "ABNB",
        "oro" | "gold" | "orofuturos" => "GC=F",
        "plata" | "silver" => "SI=F",
        "petroleo" | "oil" | "wti" | "crudewti" | "petroleowti" => "CL=F",
        "brent" | "petroleobrent" => "BZ=F",
        "gasnatural" | "naturalgas" => "NG=F",
        "cobre" | "copper" => "HG=F",
        "trigo" | "wheat" => "ZW=F",
        "sp500" | "standardpoors500" | "sandp500" => "^GSPC",
        "nasdaq" | "nasdaqcomposite" => "^IXIC",
        "nasdaq100" => "^NDX",
        "dowjones" | "dow" => "^DJI",
        "russell2000" => "^RUT",
        "vix" => "^VIX",
        "ibex" | "ibex35" => "^IBEX",
        "dax" => "^GDAXI",
        "ftse100" => "^FTSE",
        "nikkei" | "nikkei225" => "^N225",
        "eurusd" => "EURUSD=X",
        "gbpusd" => "GBPUSD=X",
        "usdjpy" => "JPY=X",
        "usdmxn" => "MXN=X",
        _ => return None,
    })
}

fn valid_symbol(symbol: &str) -> bool {
    !symbol.is_empty()
        && symbol.len() <= 40
        && symbol.bytes().any(|c| c.is_ascii_alphanumeric())
        && symbol
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".^=-".contains(&c))
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite())
}
fn observed_text(value: &Value, limit: usize) -> String {
    value
        .as_str()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(limit)
        .collect()
}

fn parse_quote(value: &Value, expected: &str, now: u64) -> Result<MarketQuote, String> {
    let result = &value["chart"]["result"][0];
    let meta = &result["meta"];
    let symbol = meta["symbol"]
        .as_str()
        .filter(|s| valid_symbol(s) && s.eq_ignore_ascii_case(expected))
        .ok_or("La fuente no devolvió el instrumento solicitado.")?;
    let kind = match meta["instrumentType"].as_str().unwrap_or("") {
        "CRYPTOCURRENCY" => "crypto",
        "EQUITY" => "equity",
        "ETF" => "etf",
        "INDEX" => "index",
        "FUTURE" => "future",
        "CURRENCY" => "currency",
        "MUTUALFUND" => "fund",
        _ => return Err("La fuente no identifica el tipo de instrumento.".into()),
    };
    let price = finite(&meta["regularMarketPrice"])
        .filter(|p| *p > 0.0 || kind == "future")
        .ok_or("Precio no disponible en la fuente; no se ha creado una cotización.")?;
    let quoted_at = meta["regularMarketTime"]
        .as_u64()
        .and_then(|n| n.checked_mul(1000))
        .filter(|n| *n > 0 && *n <= now + 300_000)
        .ok_or("La fuente no proporciona una fecha válida para el precio.")?;
    let currency = meta["currency"]
        .as_str()
        .filter(|s| (3..=6).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphabetic()))
        .ok_or("La fuente no identifica la divisa del precio.")?
        .to_string();
    let previous_close =
        finite(&meta["previousClose"]).or_else(|| finite(&meta["chartPreviousClose"]));
    let provider_percent = finite(&meta["regularMarketChangePercent"]);
    // Crypto's rolling reference can differ from the first chart bar or the calendar-day close.
    let change_percent = provider_percent.or_else(|| {
        if kind == "crypto" {
            None
        } else {
            previous_close
                .filter(|p| *p != 0.0)
                .map(|p| (price - p) / p.abs() * 100.0)
        }
    });
    let change = finite(&meta["regularMarketChange"])
        .or_else(|| {
            (finite(&meta["fulldayPrice"]) == Some(price))
                .then(|| finite(&meta["fulldayChange"]))
                .flatten()
        })
        .or_else(|| {
            if kind == "crypto" {
                provider_percent
                    .filter(|p| *p > -100.0)
                    .map(|p| price - price / (1.0 + p / 100.0))
            } else {
                previous_close.map(|p| price - p)
            }
        });
    let period = &meta["currentTradingPeriod"];
    let active = |key: &str| {
        period[key]["start"]
            .as_u64()
            .zip(period[key]["end"].as_u64())
            .map(|(a, b)| now / 1000 >= a && now / 1000 < b)
            .unwrap_or(false)
    };
    let market_state = if kind == "crypto" {
        "continuous"
    } else if active("regular") {
        "regular"
    } else {
        "closed"
    };
    let unit = match symbol {
        "GC=F" | "SI=F" => Some("troy-ounce"),
        "CL=F" | "BZ=F" => Some("barrel"),
        "HG=F" => Some("pound"),
        "NG=F" => Some("mmbtu"),
        _ if kind == "index" => Some("points"),
        _ => None,
    }
    .map(str::to_string);
    let times = result["timestamp"].as_array().cloned().unwrap_or_default();
    let closes = result["indicators"]["quote"][0]["close"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut points = Vec::new();
    for (at, close) in times.iter().zip(&closes) {
        if let (Some(at), Some(value)) =
            (at.as_u64().and_then(|n| n.checked_mul(1000)), finite(close))
        {
            if at > 0
                && at <= quoted_at.min(now)
                && points
                    .last()
                    .map(|p: &MarketPoint| p.at < at)
                    .unwrap_or(true)
            {
                points.push(MarketPoint { at, value });
            }
        }
    }
    if points.len() > 160 {
        let step = points.len().div_ceil(159);
        let last = points.last().cloned().unwrap();
        points = points.into_iter().step_by(step).collect();
        if points.last() != Some(&last) {
            points.push(last);
        }
    }
    let mut url = reqwest::Url::parse("https://finance.yahoo.com/quote/").unwrap();
    url.path_segments_mut()
        .unwrap()
        .pop_if_empty()
        .push(symbol)
        .push("");
    let name = observed_text(&meta["longName"], 160);
    let short = observed_text(&meta["shortName"], 160);
    Ok(MarketQuote {
        symbol: symbol.into(),
        name: if !name.is_empty() {
            name
        } else if !short.is_empty() {
            short
        } else {
            symbol.into()
        },
        kind: kind.into(),
        currency,
        price,
        change: change.filter(|n| n.is_finite()),
        change_percent: change_percent.filter(|n| n.is_finite()),
        change_period: if kind == "crypto" && provider_percent.is_some() {
            "24h"
        } else {
            "session"
        }
        .into(),
        previous_close,
        high: finite(&meta["regularMarketDayHigh"]),
        low: finite(&meta["regularMarketDayLow"]),
        volume: finite(&meta["regularMarketVolume"]).filter(|n| *n >= 0.0),
        exchange: observed_text(&meta["fullExchangeName"], 100),
        market_state: market_state.into(),
        quoted_at,
        fetched_at: now,
        source: "Yahoo Finance".into(),
        source_url: url.into(),
        unit,
        points,
    })
}

fn get_json(path: &str, query: &[(&str, &str)]) -> Result<Value, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(7))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Maquina/0.1 market-data")
        .build()
        .map_err(|_| "No se pudo iniciar la conexión de cotizaciones.")?;
    let url = format!("https://query1.finance.yahoo.com{path}");
    let response = client.get(url).query(query).send().map_err(|_| {
        "No se pudo consultar Yahoo Finance. Comprueba tu conexión e inténtalo de nuevo."
    })?;
    if !response.status().is_success() {
        return Err(format!("Yahoo Finance no está disponible (HTTP {}). No se ha inventado ni sustituido el precio.",response.status().as_u16()));
    }
    let mut bytes = Vec::new();
    response
        .take(2_000_001)
        .read_to_end(&mut bytes)
        .map_err(|_| "No se pudo leer la cotización.")?;
    if bytes.len() > 2_000_000 {
        return Err("La respuesta de cotizaciones supera el límite permitido.".into());
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| "Yahoo Finance no devolvió datos de cotización válidos.".into())
}

fn select_symbol(query: &str, value: &Value) -> Result<String, String> {
    let candidates: Vec<_> = value["quotes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|q| {
            q["symbol"].as_str().map(valid_symbol).unwrap_or(false)
                && matches!(
                    q["quoteType"].as_str(),
                    Some(
                        "EQUITY"
                            | "ETF"
                            | "INDEX"
                            | "FUTURE"
                            | "CURRENCY"
                            | "CRYPTOCURRENCY"
                            | "MUTUALFUND"
                    )
                )
        })
        .take(8)
        .collect();
    let matches: Vec<_> = candidates
        .iter()
        .copied()
        .filter(|q| {
            q["symbol"]
                .as_str()
                .map(|s| s.eq_ignore_ascii_case(query))
                .unwrap_or(false)
                || ["shortname", "longname"].iter().any(|key| {
                    q[*key]
                        .as_str()
                        .map(|s| normalized(s) == normalized(query))
                        .unwrap_or(false)
                })
        })
        .collect();
    if matches.len() == 1 {
        return Ok(matches[0]["symbol"].as_str().unwrap().into());
    }
    if candidates.len() == 1 {
        return Ok(candidates[0]["symbol"].as_str().unwrap().into());
    }
    if candidates.is_empty() {
        return Err("No se encontró ese activo en Yahoo Finance. Comprueba su símbolo y bolsa; no todos los instrumentos están cubiertos.".into());
    }
    let options:Vec<_>=candidates.iter().map(|q|serde_json::json!({"symbol":q["symbol"],"name":q["longname"].as_str().or(q["shortname"].as_str()),"exchange":q["exchDisp"],"kind":q["quoteType"]})).collect();
    Err(format!("El nombre es ambiguo. Elige el instrumento y consulta su símbolo exacto; no sustituyas una acción por un ETF, futuro u otra bolsa: {}",serde_json::to_string(&options).unwrap_or_default()))
}

#[cfg(test)]
fn quote_with(
    query: &str,
    now: u64,
    fetch: impl Fn(&str, &[(&str, &str)]) -> Result<Value, String>,
) -> Result<MarketQuote, String> {
    quote_with_mode(query, now, false, fetch)
}

fn quote_with_mode(
    query: &str,
    now: u64,
    exact: bool,
    fetch: impl Fn(&str, &[(&str, &str)]) -> Result<Value, String>,
) -> Result<MarketQuote, String> {
    if query.chars().any(char::is_control) {
        return Err("El nombre del activo contiene caracteres no válidos.".into());
    }
    let query = query.trim().trim_start_matches('$');
    if query.is_empty() || query.chars().count() > 100 || query.chars().any(char::is_control) {
        return Err("Indica un activo o un símbolo de hasta 100 caracteres.".into());
    }
    let symbol = if exact {
        if !valid_symbol(query) {
            return Err("Símbolo de mercado no válido.".into());
        }
        query.to_string()
    } else if let Some(symbol) = known_symbol(query) {
        symbol.to_string()
    } else if valid_symbol(query) && query.bytes().all(|c| !c.is_ascii_lowercase()) {
        query.to_string()
    } else {
        select_symbol(
            query,
            &fetch(
                "/v1/finance/search",
                &[("q", query), ("quotesCount", "8"), ("newsCount", "0")],
            )?,
        )?
    };
    let mut url =
        reqwest::Url::parse("https://query1.finance.yahoo.com/v8/finance/chart/").unwrap();
    url.path_segments_mut()
        .unwrap()
        .pop_if_empty()
        .push(&symbol);
    parse_quote(
        &fetch(
            url.path(),
            &[
                ("range", "1d"),
                ("interval", "5m"),
                ("includePrePost", "false"),
            ],
        )?,
        &symbol,
        now,
    )
}

type QuoteCache = Mutex<HashMap<String, (Instant, MarketQuote)>>;
static CACHE: OnceLock<QuoteCache> = OnceLock::new();

pub fn quote(query: &str) -> Result<MarketQuote, String> {
    cached_quote(query, false)
}

pub fn quote_symbol(symbol: &str) -> Result<MarketQuote, String> {
    cached_quote(symbol, true)
}

fn cached_quote(query: &str, exact: bool) -> Result<MarketQuote, String> {
    if query.chars().any(char::is_control) || query.chars().count() > 100 {
        return Err("Nombre o símbolo de mercado no válido.".into());
    }
    let key = format!("{exact}:{}", query.trim().to_lowercase());
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((at, value)) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        if at.elapsed() < Duration::from_secs(20) {
            return Ok(value.clone());
        }
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let mut value = quote_with_mode(query, now, exact, get_json)?;
    value.fetched_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let mut entries = cache.lock().unwrap_or_else(|e| e.into_inner());
    entries.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(20));
    if entries.len() >= 128 {
        entries.clear();
    }
    entries.insert(key, (Instant::now(), value.clone()));
    Ok(value)
}

#[tauri::command]
pub async fn team_market_quote(query: String, exact: Option<bool>) -> Result<MarketQuote, String> {
    tauri::async_runtime::spawn_blocking(move || cached_quote(&query, exact.unwrap_or(false)))
        .await
        .map_err(|_| "No se pudo completar la consulta de cotización.".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chart(symbol: &str, kind: &str) -> Value {
        json!({"chart":{"error":null,"result":[{"meta":{
            "symbol":symbol,"instrumentType":kind,"currency":"USD","longName":"Observed asset",
            "regularMarketPrice":101.0,"regularMarketTime":1700000100,"previousClose":100.0,
            "regularMarketDayHigh":103.0,"regularMarketDayLow":99.0,"fullExchangeName":"Observed exchange",
            "currentTradingPeriod":{"regular":{"start":1700000000,"end":1700004000}}
        },"timestamp":[1700000000,1700000300,1700000600],"indicators":{"quote":[{"close":[100.0,null,101.0]}]}}]}})
    }

    #[test]
    fn aliases_cover_requested_assets_without_substituting_etfs_or_spot_prices() {
        for (query, expected) in [
            ("bitcoin", "BTC-USD"),
            ("ethereum", "ETH-USD"),
            ("nvivia", "NVDA"),
            ("NVIDIA", "NVDA"),
            ("apple", "AAPL"),
            ("oro", "GC=F"),
            ("petróleo", "CL=F"),
            ("sp500", "^GSPC"),
            ("S&P 500", "^GSPC"),
        ] {
            assert_eq!(known_symbol(query), Some(expected), "{query}");
        }
        assert_eq!(known_symbol("un activo inexistente"), None);
    }

    #[test]
    fn quotes_keep_provider_time_currency_and_actual_chart_points() {
        let quote = parse_quote(&chart("AAPL", "EQUITY"), "AAPL", 1700000200000).unwrap();
        assert_eq!(quote.price, 101.0);
        assert_eq!(quote.change, Some(1.0));
        assert_eq!(quote.change_percent, Some(1.0));
        assert_eq!(quote.quoted_at, 1700000100000);
        assert_eq!(quote.fetched_at, 1700000200000);
        assert_eq!(quote.market_state, "regular");
        assert_eq!(quote.currency, "USD");
        assert_eq!(
            quote.points.len(),
            1,
            "Future and null bars cannot appear in an observed chart"
        );
        assert!(quote
            .source_url
            .starts_with("https://finance.yahoo.com/quote/"));
    }

    #[test]
    fn crypto_changes_use_the_provider_reference_instead_of_the_chart_open() {
        let mut value = chart("BTC-USD", "CRYPTOCURRENCY");
        value["chart"]["result"][0]["meta"]["regularMarketChangePercent"] = json!(5.0);
        let quote = parse_quote(&value, "BTC-USD", 1700000200000).unwrap();
        assert_eq!(quote.change_percent, Some(5.0));
        assert_eq!(quote.change_period, "24h");
    }

    #[test]
    fn unavailable_or_wrong_assets_are_errors_not_zero_price_cards() {
        let mut missing = chart("AAPL", "EQUITY");
        missing["chart"]["result"][0]["meta"]["regularMarketPrice"] = Value::Null;
        for value in [
            missing,
            json!({"chart":{"result":null,"error":{"code":"Not Found"}}}),
            chart("MSFT", "EQUITY"),
        ] {
            assert!(parse_quote(&value, "AAPL", 1700000200000).is_err());
        }
    }

    #[test]
    fn instruments_keep_their_units_and_closed_market_is_explicit() {
        let gold = parse_quote(&chart("GC=F", "FUTURE"), "GC=F", 1700100000000).unwrap();
        assert_eq!(gold.kind, "future");
        assert_eq!(gold.unit.as_deref(), Some("troy-ounce"));
        assert_eq!(gold.market_state, "closed");
        let index = parse_quote(&chart("^GSPC", "INDEX"), "^GSPC", 1700000200000).unwrap();
        assert_eq!(index.unit.as_deref(), Some("points"));
    }

    #[test]
    fn names_and_symbols_are_resolved_without_choosing_an_ambiguous_listing() {
        let choices = json!({"quotes":[{"symbol":"ABC","quoteType":"EQUITY","shortname":"ABC Holdings","exchDisp":"NYSE"},{"symbol":"ABC.L","quoteType":"EQUITY","shortname":"ABC London","exchDisp":"London"}]});
        assert!(select_symbol("ABC group", &choices)
            .unwrap_err()
            .contains("ambiguo"));
        assert_eq!(select_symbol("ABC", &choices).unwrap(), "ABC");
        let quote = quote_with("New Company", 1700000200000, |path, query| {
            if path.contains("search") {
                assert!(query.contains(&("q", "New Company")));
                Ok(json!({"quotes":[{"symbol":"NEW.L","quoteType":"EQUITY"}]}))
            } else {
                assert_eq!(path, "/v8/finance/chart/NEW.L");
                Ok(chart("NEW.L", "EQUITY"))
            }
        })
        .unwrap();
        assert_eq!(quote.symbol, "NEW.L");
        for query in ["", "\nAAPL", &"x".repeat(101)] {
            assert!(quote_with(query, 1700000200000, |_, _| panic!(
                "Invalid input must not use the network"
            ))
            .is_err());
        }
        assert!(quote_with("AAPL", 1700000200000, |_, _| Err("offline".into())).is_err());
        let stock = quote_with_mode("BTC", 1700000200000, true, |path, _| {
            assert_eq!(path, "/v8/finance/chart/BTC");
            Ok(chart("BTC", "ETF"))
        })
        .unwrap();
        assert_eq!(
            stock.kind, "etf",
            "An explicit stock/ETF symbol must not be replaced by a crypto alias"
        );
    }

    #[test]
    #[ignore = "Explicit network smoke test; uses no keys, accounts or transactions"]
    fn live_requested_assets_return_real_quotes() {
        let mut quotes = Vec::new();
        for query in [
            "bitcoin", "ethereum", "nvivia", "apple", "oro", "petroleo", "sp500",
        ] {
            let observed = quote(query).unwrap_or_else(|e| panic!("{query}: {e}"));
            assert!(observed.price.is_finite() && observed.quoted_at > 0);
            quotes.push(observed);
        }
        if let Ok(path) = std::env::var("MAQUINA_MARKET_TEST_OUTPUT") {
            std::fs::write(path, serde_json::to_vec_pretty(&quotes).unwrap()).unwrap();
        }
    }
}
