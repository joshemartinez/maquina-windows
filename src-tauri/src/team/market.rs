//! Native financial cards share the existing answer-attachment path, including channels and side threads.
use super::{files, lane, parse_caller, Team};
use crate::market_data::{self, MarketQuote};
use serde_json::{json, Value};

impl Team {
    pub(super) fn queue_market_quote(
        &self,
        caller: &str,
        quote: MarketQuote,
    ) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        let key = lane(agent, thread);
        let mut data = self.data.lock();
        let pending = data.answer_files.entry(key).or_default();
        let replace = pending.iter().position(|a| {
            a.market_quote
                .as_ref()
                .map(|q| q.symbol == quote.symbol)
                .unwrap_or(false)
        });
        if pending.len() >= files::MAX_PER_MESSAGE && replace.is_none() {
            return Err("Como mucho 10 archivos, vistas y cotizaciones por respuesta.".into());
        }
        let bytes = serde_json::to_vec(&quote).map_err(|_| "No se pudo guardar la cotización.")?;
        let mut attachment = files::store(
            &self
                .paths
                .state(agent)
                .join("market")
                .join(super::store::now_ms().to_string()),
            &format!("{}.json", files::safe_name(&quote.symbol)),
            &bytes,
        )?;
        // Return only the relevant summary to the model; the chart and complete snapshot go directly to the UI.
        let summary = json!({"symbol":quote.symbol,"name":quote.name,"kind":quote.kind,"price":quote.price,"currency":quote.currency,
            "change":quote.change,"changePercent":quote.change_percent,"changePeriod":quote.change_period,"unit":quote.unit,
            "quotedAt":quote.quoted_at,"marketState":quote.market_state,"source":quote.source,"sourceUrl":quote.source_url,
            "card":"La tarjeta se mostrará automáticamente con tu respuesta. No la recrees en HTML ni afirmes que los datos son en tiempo real."});
        attachment.market_quote = Some(quote);
        if let Some(index) = replace {
            pending[index] = attachment;
        } else {
            pending.push(attachment);
        }
        Ok(summary.to_string())
    }

    pub(super) fn tool_market_quote(
        &self,
        caller: &str,
        query: &str,
        symbol: &str,
    ) -> Result<String, String> {
        self.queue_market_quote(
            caller,
            if symbol.is_empty() {
                market_data::quote(query)?
            } else {
                market_data::quote_symbol(symbol)?
            },
        )
    }

    pub(super) fn market_tool_defs() -> Vec<Value> {
        vec![json!({
            "name":"market_quote",
            "annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":true},
            "description":"Obtains an observed market quote and automatically shows a native price card with your answer. Use for any user asking an asset price: stocks, crypto, ETFs, indices, futures or FX. Pass one name or exact Yahoo Finance symbol (e.g. bitcoin, NVDA, AAPL, ^GSPC, GC=F). Unknown names are searched; ambiguous names return candidates to disambiguate. Price, currency, time, instrument and change come from the source, may be delayed and must not be invented. Gold/oil aliases identify futures, not spot. Call once per requested asset; do not create an HTML replacement or repeat the call to draw the card.",
        "inputSchema":{"type":"object","properties":{"query":{"type":"string","minLength":1,"maxLength":100},"symbol":{"type":"string","minLength":1,"maxLength":40,"description":"Exact provider symbol; bypasses name aliases when explicitly selecting a listing, e.g. the ETF BTC rather than Bitcoin."}},"required":["query"],"additionalProperties":false}
        })]
    }
}
