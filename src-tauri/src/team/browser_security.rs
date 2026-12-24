use serde_json::Value;

/// Secrets remain only in app memory, so reflected page text and errors can also be redacted.
#[derive(Default, Clone)]
pub(super) struct SecretRedactor {
    values: Vec<String>,
}

impl SecretRedactor {
    pub fn remember(&mut self, value: &str) {
        let escaped = serde_json::to_string(value).unwrap_or_default();
        let escaped = escaped.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(value);
        let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
        for variant in [value, escaped, &normalized] {
            if !variant.is_empty() && !self.values.iter().any(|v| v == variant) { self.values.push(variant.to_string()); }
        }
        self.values.sort_by_key(|v| std::cmp::Reverse(v.len()));
    }

    pub fn redact(&self, text: &str) -> String {
        let mut out = text.to_string();
        for value in &self.values {
            if value.len() >= 12 && value.bytes().all(|c| c.is_ascii_digit()) {
                let pattern = value.chars().map(|c| c.to_string()).collect::<Vec<_>>().join(r"[\s-]*");
                if let Ok(regex) = regex::Regex::new(&pattern) {
                    out = regex.replace_all(&out, "[protegido]").into_owned();
                }
            }
            out = out.replace(value, "[protegido]");
        }
        out
    }
}

/// A financial action always needs a fresh explicit approval, never a persistent tool grant.
pub(super) fn explicit_approval(answer: &Value) -> bool {
    answer.get("allow").and_then(Value::as_bool) == Some(true)
}

pub(super) fn secure_page(url: &str) -> bool {
    reqwest::Url::parse(url).map(|u| u.scheme() == "https" && u.host_str().is_some()
        && u.username().is_empty() && u.password().is_none() && u.port_or_known_default() == Some(443)).unwrap_or(false)
}

/// Normalize observed purchase data before it reaches the chat. Cached imagery is used only for a
/// product whose name still appears in the same merchant's order; totals always come from this page.
pub(super) fn purchase_preview(snapshot: &Value, cached: Option<&Value>, secrets: &SecretRedactor) -> Value {
    let current = &snapshot["purchase"];
    let normalize = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let page = snapshot["url"].as_str().unwrap_or("");
    let old = cached.filter(|item| {
        let title = item["title"].as_str().unwrap_or("");
        let same_origin = reqwest::Url::parse(item["pageUrl"].as_str().unwrap_or("")).ok()
            .zip(reqwest::Url::parse(page).ok()).map(|(a,b)| a.origin() == b.origin()).unwrap_or(false);
        same_origin && title.chars().count() >= 6 && normalize(snapshot["text"].as_str().unwrap_or("")).contains(&normalize(title))
    });
    let selected = if current["source"] == "structured" { current } else { old.unwrap_or(current) };
    let clean = |value: &Value, limit: usize| value.as_str().map(|text| secrets.redact(text).chars().filter(|c| !c.is_control()).take(limit).collect::<String>()).filter(|text| !text.trim().is_empty());
    let image = selected["imageUrl"].as_str().filter(|raw| secrets.redact(raw) == *raw).and_then(|raw| {
        if raw.len() <= 512_000 && regex::Regex::new(r"^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$").unwrap().is_match(raw) { return Some(raw.to_string()); }
        let mut url = reqwest::Url::parse(raw).ok()?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || raw.len() > 4096 { return None; }
        url.set_fragment(None); Some(url.to_string())
    });
    serde_json::json!({
        "kind": match selected["kind"].as_str() { Some("product") => "product", Some("service") => "service", _ => "order" },
        "title": clean(&selected["title"], 240).unwrap_or_else(|| "Pedido en el comercio".into()),
        "imageUrl": image, "pageUrl": page,
        "merchant": reqwest::Url::parse(page).ok().and_then(|url| url.host_str().map(str::to_string)),
        "price": clean(&selected["price"], 80), "currency": clean(&selected["currency"], 3),
        "total": clean(&current["total"], 100),
        "quantity": current["quantity"].as_u64().filter(|n| *n > 0 && *n < 100000),
        "billing": current["billing"].as_str().filter(|value| matches!(*value, "monthly" | "annual")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn secrets_and_formatted_card_numbers_are_removed_from_reflected_output() {
        let mut secrets = SecretRedactor::default();
        for secret in ["private-password", "4111111111111111", "829", "784512"] { secrets.remember(secret); }
        let text = secrets.redact("private-password 4111 1111-1111 1111 829 784512; total 29.90");
        for secret in ["private-password", "4111", "829", "784512"] { assert!(!text.contains(secret)); }
        assert!(text.contains("29.90"));
    }

    #[test]
    fn permissions_text_and_always_do_not_count_as_explicit_financial_approval() {
        for answer in [json!({"always":true}), json!({"allow":false,"always":true}), json!({"text":"sí"}), json!({"allow":"true"}), Value::Null] {
            assert!(!explicit_approval(&answer));
        }
        assert!(explicit_approval(&json!({"allow":true})));
    }

    #[test]
    fn secrets_require_https_without_userinfo_or_unexpected_ports() {
        assert!(secure_page("https://example.com/login"));
        for url in ["http://example.com/", "https://example.com:8443/", "https://user@example.com/", "file:///x", "data:text/html,secret"] { assert!(!secure_page(url), "{url}"); }
    }

    #[test]
    fn purchase_previews_keep_current_totals_and_match_cached_product_images_to_the_merchant() {
        let cached = json!({"kind":"product","title":"Auriculares de estudio","pageUrl":"https://shop.test/product","imageUrl":"https://cdn.test/product.png","price":"49.90","currency":"EUR"});
        let snapshot = json!({"url":"https://shop.test/checkout","text":"Auriculares de estudio · Total 59,90 €","purchase":{"source":"visible","title":"Tu pedido","total":"59,90 €"}});
        let preview = purchase_preview(&snapshot, Some(&cached), &SecretRedactor::default());
        assert_eq!(preview["imageUrl"], "https://cdn.test/product.png");
        assert_eq!(preview["total"], "59,90 €");
        assert_eq!(preview["merchant"], "shop.test");
        let mut other = snapshot.clone(); other["url"] = json!("https://other.test/checkout");
        assert!(purchase_preview(&other, Some(&cached), &SecretRedactor::default())["imageUrl"].is_null());
        let mut changed = snapshot.clone(); changed["text"] = json!("Otro producto");
        assert!(purchase_preview(&changed, Some(&cached), &SecretRedactor::default())["imageUrl"].is_null());
    }

    #[test]
    fn purchase_previews_reject_unsafe_images_and_redact_secrets() {
        let mut secrets = SecretRedactor::default(); secrets.remember("private-password");
        let snapshot = json!({"url":"https://shop.test/checkout","purchase":{"source":"structured","title":"Producto private-password","imageUrl":"javascript:alert(1)","total":"29,90 €"}});
        let preview = purchase_preview(&snapshot, None, &secrets);
        assert!(preview["imageUrl"].is_null());
        assert!(!preview.to_string().contains("private-password"));
    }
}
