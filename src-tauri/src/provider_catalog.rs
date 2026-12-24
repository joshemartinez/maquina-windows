use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String, pub name: String, pub protocol: String, pub base_url: String,
    #[serde(default)] pub key_env: Vec<String>,
    #[serde(default)] pub models: Vec<Model>,
}
#[derive(Clone, Deserialize)]
pub struct Model { pub id: String, pub name: String }
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection { #[serde(default)] pub endpoint: String, #[serde(default)] pub protocol: Option<String> }

pub fn all() -> &'static Vec<Provider> {
    static CATALOG: std::sync::OnceLock<Vec<Provider>> = std::sync::OnceLock::new();
    CATALOG.get_or_init(|| serde_json::from_str(include_str!("../../src/data/providerCatalog.json")).expect("bundled provider catalog"))
}
pub fn find(id: &str) -> Option<&'static Provider> { all().iter().find(|p| p.id == id) }
pub fn supported_id(id: &str) -> bool {
    find(id).is_some() || id == "custom" || (id.starts_with("custom-provider-") && id.len() < 100 && id.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'))
}
pub fn protocol(id: &str) -> &str {
    id.strip_prefix("protocol:").unwrap_or_else(|| find(id).map(|p| p.protocol.as_str()).unwrap_or("chat-completions"))
}
pub fn endpoint(base: &str, protocol: &str, model: &str) -> Result<String, String> {
    if base.trim().is_empty() { return Err("Configura el endpoint de este proveedor en Ajustes → IA".into()); }
    let mut base = base.trim().trim_end_matches('/').to_string();
    let encoded: String = model.bytes().map(|c| if c.is_ascii_alphanumeric() || b"-_.~".contains(&c) { (c as char).to_string() } else { format!("%{c:02X}") }).collect();
    if base.contains("{model}") { base = base.replace("{model}", &encoded); }
    else {
        let split = base.find(['?', '#']).unwrap_or(base.len());
        let path = base[..split].trim_end_matches('/');
        let suffix = &base[split..];
        if !["/chat/completions", "/messages", "/responses", "/converse", ":generateContent"].iter().any(|tail| path.ends_with(tail)) && !(protocol == "cohere" && path.ends_with("/chat")) {
        let tail: String = match protocol {
            "messages" => "/messages".into(), "responses" => "/responses".into(),
            "generate-content" | "vertex" => format!("/models/{encoded}:generateContent"),
            "bedrock" => format!("/model/{encoded}/converse"), "cohere" => "/chat".into(),
            _ => "/chat/completions".into(),
        };
        base = format!("{path}{tail}{suffix}");
        }
    }
    let parsed: reqwest::Url = base.parse().map_err(|_| "Endpoint inválido".to_string())?;
    if !matches!(parsed.scheme(), "https" | "http") || !parsed.username().is_empty() || parsed.password().is_some() { return Err("Usa un endpoint HTTP o HTTPS sin credenciales en la URL".into()); }
    Ok(base)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn catalog_has_own_endpoints_and_unique_ids() {
        let ids: std::collections::HashSet<_> = all().iter().map(|p| &p.id).collect();
        assert_eq!(ids.len(), all().len()); assert!(all().len() > 200);
        assert!(find("groq").unwrap().base_url.contains("groq.com"));
        assert!(!supported_id("untrusted-unknown"));
    }
    #[test] fn complete_urls_and_model_templates_are_preserved() {
        assert_eq!(endpoint("https://api.test/v1/chat/completions", "chat-completions", "m").unwrap(), "https://api.test/v1/chat/completions");
        assert_eq!(endpoint("https://api.test/{model}/converse", "bedrock", "vendor/model").unwrap(), "https://api.test/vendor%2Fmodel/converse");
        assert_eq!(endpoint("https://api.test/deployment?api-version=2025-01-01", "azure", "m").unwrap(), "https://api.test/deployment/chat/completions?api-version=2025-01-01");
        assert!(endpoint("file:///secret", "messages", "m").is_err());
        assert!(endpoint("https://secret@api.test", "messages", "m").is_err());
    }
}
