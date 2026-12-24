use serde::{Deserialize, Serialize};
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Serialize, Clone)]
pub struct CliAgentInfo {
    pub id: String,
    pub name: String,
    pub command: String,
    pub installed: bool,
    pub version: String,
    pub description: String,
}

fn check_binary(bin: &str) -> (bool, String) {
    let mut cmd = if cfg!(target_os = "windows") {
        let mut c = Command::new("where.exe");
        c.arg(bin);
        c
    } else {
        let mut c = Command::new("which");
        c.arg(bin);
        c
    };

    cmd.stdin(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    match cmd.output() {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let first_line = stdout
                .lines()
                .next()
                .unwrap_or("Instalado")
                .trim()
                .to_string();
            (true, first_line)
        }
        _ => (false, "No detectado en PATH".to_string()),
    }
}

#[tauri::command]
pub async fn detect_installed_cli_agents() -> Vec<CliAgentInfo> {
    let candidates = vec![
        (
            "claude",
            "Claude Code",
            "claude",
            "Agente autónomo oficial de Anthropic en terminal",
        ),
        (
            "gemini",
            "Gemini CLI",
            "gemini",
            "Agente de terminal de Google Gemini",
        ),
        (
            "codex",
            "OpenAI Codex CLI",
            "codex",
            "Agente de código de OpenAI en terminal",
        ),
        (
            "aider",
            "Aider AI Pair Programmer",
            "aider",
            "Pair programming con Git automático en consola",
        ),
        (
            "ollama",
            "Ollama Local LLM",
            "ollama",
            "Ejecutor de modelos locales (Llama, Qwen, DeepSeek)",
        ),
        (
            "gh",
            "GitHub CLI + Copilot",
            "gh",
            "Herramienta oficial de GitHub para PRs, Issues y agentes",
        ),
    ];

    // `where.exe`/`which` spawns block the thread they run on: keep them off the async workers.
    tauri::async_runtime::spawn_blocking(move || {
        candidates
            .into_iter()
            .map(|(id, name, cmd, desc)| {
                let (installed, version) = check_binary(cmd);
                CliAgentInfo {
                    id: id.to_string(),
                    name: name.to_string(),
                    command: cmd.to_string(),
                    installed,
                    version,
                    description: desc.to_string(),
                }
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[derive(Deserialize, Serialize, Clone)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// The Messages API requires the conversation to start with a user turn and to alternate roles, but the
/// UI history may begin with an assistant greeting or contain consecutive turns (e.g. after an error).
fn anthropic_conversation(messages: Vec<ChatMessage>) -> Vec<serde_json::Value> {
    let mut merged: Vec<(String, String)> = Vec::new();
    for m in messages.into_iter().filter(|m| m.role != "system") {
        let role = if m.role == "assistant" { "assistant" } else { "user" }.to_string();
        if merged.is_empty() && role == "assistant" {
            continue;
        }
        match merged.last_mut() {
            Some((last_role, content)) if *last_role == role => {
                content.push_str("\n\n");
                content.push_str(&m.content);
            }
            _ => merged.push((role, m.content)),
        }
    }
    merged
        .into_iter()
        .map(|(role, content)| serde_json::json!({ "role": role, "content": content }))
        .collect()
}

/// A reply plus the token counts the provider reported (absent when it does not say).
#[derive(serde::Serialize, Debug)]
pub struct ChatCompletion {
    pub text: String,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

fn tokens(v: &serde_json::Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|k| v.get(*k).and_then(|n| n.as_u64()))
}

#[tauri::command]
pub async fn ai_chat_completion(
    provider: String,
    endpoint: String,
    api_key: String,
    model: String,
    messages: Vec<ChatMessage>,
    protocol: Option<String>,
) -> Result<ChatCompletion, String> {
    let mut endpoint = endpoint;
    let wire = if let Some(protocol) = protocol {
        if Api::parse(&protocol).is_none() { return Err("Protocolo no soportado".into()); }
        if endpoint.trim().is_empty() { endpoint = crate::provider_catalog::endpoint(crate::provider_catalog::find(&provider).map(|p| p.base_url.as_str()).unwrap_or(""), &protocol, &model)?; }
        format!("protocol:{protocol}")
    } else { provider };
    complete(&wire, &endpoint, &api_key, &model, messages).await
}

/// One shared HTTP client for every chat call: reqwest keeps a connection pool, so reusing it
/// avoids a fresh client build plus a TCP+TLS handshake on every message. Cloning is free (Arc).
fn chat_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                // Local models can take a while to load and answer
                .timeout(std::time::Duration::from_secs(180))
                // reqwest strips `Authorization` on cross-host redirects but would forward `x-api-key`:
                // never follow redirects with credentials attached.
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| format!("Error creando cliente HTTP: {e}"))
        })
        .clone()
}

/// One chat call to a provider; shared by the Director chat and the team's API bots.
pub(crate) async fn complete(
    provider: &str,
    endpoint: &str,
    api_key: &str,
    model: &str,
    messages: Vec<ChatMessage>,
) -> Result<ChatCompletion, String> {
    let (provider, endpoint, model) = (provider.to_string(), endpoint.to_string(), model.to_string());
    let client = chat_client()?;

    let key = api_key.trim();
    let (api, url) = route(&client, &provider, &endpoint, &model, key).await?;

    let parsed_url: reqwest::Url = url
        .parse()
        .map_err(|e| format!("Endpoint inválido '{url}': {e}"))?;
    if !matches!(parsed_url.scheme(), "http" | "https") || !parsed_url.username().is_empty() || parsed_url.password().is_some() {
        return Err(format!(
            "Esquema de endpoint no permitido: '{}'",
            parsed_url.scheme()
        ));
    }

    match api {
        Api::Messages => send_messages(&client, &provider, &url, key, &model, messages).await,
        Api::Responses => send_responses(&client, &provider, &url, key, &model, messages).await,
        Api::GenerateContent => send_generate_content(&client, &provider, &url, key, &model, messages).await,
        Api::Cohere => send_cohere(&client, &url, key, &model, messages).await,
        Api::Bedrock => send_bedrock(&client, &url, key, messages).await,
        Api::ChatCompletions => {
            match send_chat(&client, &provider, &url, key, &model, &messages).await {
                // Some OpenAI models (the codex and pro ones) only exist on the Responses API
                Err(e) if provider == "openai" && endpoint.trim().is_empty() && e.contains("v1/responses") => {
                    send_responses(&client, &provider, "https://api.openai.com/v1/responses", key, &model, messages).await
                }
                other => other,
            }
        }
    }
}

/// The wire protocols a model can speak.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Api {
    ChatCompletions,
    Messages,
    Responses,
    GenerateContent,
    Cohere,
    Bedrock,
}

impl Api {
    fn parse(s: &str) -> Option<Api> {
        match s {
            "chat-completions" => Some(Api::ChatCompletions),
            "messages" => Some(Api::Messages),
            "responses" => Some(Api::Responses),
            "generate-content" => Some(Api::GenerateContent),
            "vertex" => Some(Api::GenerateContent),
            "azure" => Some(Api::ChatCompletions),
            "compatible-endpoint" => Some(Api::ChatCompletions),
            "cohere" => Some(Api::Cohere),
            "bedrock" => Some(Api::Bedrock),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Api::ChatCompletions => "chat-completions",
            Api::Messages => "messages",
            Api::Responses => "responses",
            Api::GenerateContent => "generate-content",
            Api::Cohere => "cohere",
            Api::Bedrock => "bedrock",
        }
    }
}

/// A model a provider offers.
#[derive(Serialize, Clone)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    /// Protocol the model speaks (only OpenCode mixes several)
    pub api: String,
}

const OPENCODE_MODELS: &str = "https://opencode.ai/inference/v1/models";
const GEMINI_BASE: &str = "https://generativelanguage.googleapis.com/v1beta";
const DEEPSEEK_BASE: &str = "https://api.deepseek.com";

/// OpenCode model id -> (protocol, base url), learnt from its model list
fn opencode_routes() -> &'static std::sync::Mutex<std::collections::HashMap<String, (Api, String)>> {
    static ROUTES: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (Api, String)>>> =
        std::sync::OnceLock::new();
    ROUTES.get_or_init(Default::default)
}

fn http_client(secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(secs))
        // never follow redirects with credentials attached
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Error creando cliente HTTP: {e}"))
}

/// Sends a request and returns the status with the body as JSON (or as a plain string when it is not JSON).
async fn send_json(req: reqwest::RequestBuilder) -> Result<(reqwest::StatusCode, serde_json::Value), String> {
    let res = req.send().await.map_err(|e| format!("Error de conexión: {e}"))?;
    let status = res.status();
    let text = res.text().await.map_err(|e| format!("Error leyendo la respuesta: {e}"))?;
    let json = serde_json::from_str(&text).unwrap_or(serde_json::Value::String(text));
    Ok((status, json))
}

fn api_error(status: reqwest::StatusCode, json: &serde_json::Value) -> String {
    format!("Error API ({status}): {json}")
}

/// Which protocol and URL a request goes to.
async fn route(client: &reqwest::Client, provider: &str, endpoint: &str, model: &str, key: &str) -> Result<(Api, String), String> {
    let custom = endpoint.trim();
    if !custom.is_empty() {
        let protocol = crate::provider_catalog::protocol(provider);
        let api = Api::parse(protocol).unwrap_or(Api::ChatCompletions);
        let url = if custom.contains("{model}") { crate::provider_catalog::endpoint(custom, protocol, model)? } else { custom.to_string() };
        return Ok((api, url));
    }
    Ok(match provider {
        "ollama" => (Api::ChatCompletions, "http://localhost:11434/v1/chat/completions".to_string()),
        "lmstudio" => (Api::ChatCompletions, "http://localhost:1234/v1/chat/completions".to_string()),
        "openrouter" => (Api::ChatCompletions, "https://openrouter.ai/api/v1/chat/completions".to_string()),
        "anthropic" => (Api::Messages, "https://api.anthropic.com/v1/messages".to_string()),
        "gemini" => (Api::GenerateContent, format!("{GEMINI_BASE}/models/{model}:generateContent")),
        "deepseek" => (Api::ChatCompletions, format!("{DEEPSEEK_BASE}/chat/completions")),
        "opencode" => {
            let known = |m: &str| opencode_routes().lock().unwrap_or_else(|e| e.into_inner()).get(m).cloned();
            let mut found = known(model);
            if found.is_none() {
                // first use since the app started: learn the routes from the model list
                let _ = opencode_models(client, key).await;
                found = known(model);
            }
            match found {
                Some((Api::Messages, base)) => (Api::Messages, format!("{base}/messages")),
                Some((Api::Responses, base)) => (Api::Responses, format!("{base}/responses")),
                Some((Api::GenerateContent, base)) => (Api::GenerateContent, format!("{base}/models/{model}:generateContent")),
                Some((Api::ChatCompletions, base)) => (Api::ChatCompletions, format!("{base}/chat/completions")),
                Some((Api::Cohere, base)) => (Api::Cohere, format!("{base}/chat")),
                Some((Api::Bedrock, base)) => (Api::Bedrock, crate::provider_catalog::endpoint(&base, "bedrock", model)?),
                None => (Api::ChatCompletions, "https://opencode.ai/inference/openai/v1/chat/completions".to_string()),
            }
        }
        _ => {
            let definition = crate::provider_catalog::find(provider).ok_or_else(|| format!("Proveedor desconocido: {provider}"))?;
            let api = Api::parse(&definition.protocol).ok_or_else(|| "Configura un endpoint compatible en Ajustes → IA".to_string())?;
            (api, crate::provider_catalog::endpoint(&definition.base_url, &definition.protocol, model)?)
        },
    })
}

fn system_text(messages: &[ChatMessage]) -> String {
    messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Anthropic Messages API (also what OpenCode exposes for its Claude models)
async fn send_messages(
    client: &reqwest::Client,
    provider: &str,
    url: &str,
    key: &str,
    model: &str,
    messages: Vec<ChatMessage>,
) -> Result<ChatCompletion, String> {
    let body = serde_json::json!({
        "model": model,
        "max_tokens": 2048,
        "system": system_text(&messages),
        "messages": anthropic_conversation(messages)
    });
    let mut req = client
        .post(url)
        .header("x-api-key", key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json");
    if provider == "opencode" {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    let (status, json) = send_json(req.json(&body)).await?;
    if !status.is_success() {
        return Err(api_error(status, &json));
    }

    // The reply is a list of blocks (text, thinking, tool_use...): concatenate every text block
    let text = json["content"]
        .as_array()
        .map(|blocks| blocks.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join(""))
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "Sin respuesta de texto".to_string());
    let usage = &json["usage"];
    Ok(ChatCompletion {
        text,
        input_tokens: tokens(usage, &["input_tokens"]),
        output_tokens: tokens(usage, &["output_tokens"]),
    })
}

/// OpenAI Responses API (GPT-5 family, codex models; also what OpenCode exposes for them)
async fn send_responses(
    client: &reqwest::Client,
    provider: &str,
    url: &str,
    key: &str,
    model: &str,
    messages: Vec<ChatMessage>,
) -> Result<ChatCompletion, String> {
    let input: Vec<serde_json::Value> = anthropic_conversation(messages.clone());
    let mut body = serde_json::json!({ "model": model, "input": input });
    let system = system_text(&messages);
    if !system.is_empty() {
        body["instructions"] = serde_json::Value::String(system);
    }
    let mut req = client.post(url).header("content-type", "application/json");
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    let _ = provider;
    let (status, json) = send_json(req.json(&body)).await?;
    if !status.is_success() {
        return Err(api_error(status, &json));
    }

    let mut text = String::new();
    for item in json["output"].as_array().into_iter().flatten() {
        for part in item["content"].as_array().into_iter().flatten() {
            if let Some(t) = part["text"].as_str() {
                text.push_str(t);
            }
        }
    }
    if text.is_empty() {
        text = json["output_text"].as_str().unwrap_or("Sin respuesta de texto").to_string();
    }
    let usage = &json["usage"];
    Ok(ChatCompletion {
        text,
        input_tokens: tokens(usage, &["input_tokens"]),
        output_tokens: tokens(usage, &["output_tokens"]),
    })
}

/// Google generateContent (Gemini models through OpenCode)
async fn send_generate_content(
    client: &reqwest::Client,
    provider: &str,
    url: &str,
    key: &str,
    _model: &str,
    messages: Vec<ChatMessage>,
) -> Result<ChatCompletion, String> {
    let system = system_text(&messages);
    let contents: Vec<serde_json::Value> = anthropic_conversation(messages)
        .into_iter()
        .map(|m| {
            let role = if m["role"] == "assistant" { "model" } else { "user" };
            serde_json::json!({ "role": role, "parts": [{ "text": m["content"] }] })
        })
        .collect();
    let mut body = serde_json::json!({ "contents": contents });
    if !system.is_empty() {
        body["systemInstruction"] = serde_json::json!({ "parts": [{ "text": system }] });
    }
    let mut req = client.post(url).header("content-type", "application/json");
    if crate::provider_catalog::protocol(provider) != "vertex" { req = req.header("x-goog-api-key", key); }
    // Google itself reads only x-goog-api-key and rejects a bearer that is not an OAuth token; gateways want the bearer
    if provider != "gemini" && crate::provider_catalog::protocol(provider) != "generate-content" {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    let (status, json) = send_json(req.json(&body)).await?;
    if !status.is_success() {
        return Err(api_error(status, &json));
    }

    let text = json["candidates"][0]["content"]["parts"]
        .as_array()
        .map(|parts| parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join(""))
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "Sin respuesta de texto".to_string());
    let usage = &json["usageMetadata"];
    Ok(ChatCompletion {
        text,
        input_tokens: tokens(usage, &["promptTokenCount"]),
        output_tokens: tokens(usage, &["candidatesTokenCount"]),
    })
}

async fn send_cohere(client: &reqwest::Client, url: &str, key: &str, model: &str, messages: Vec<ChatMessage>) -> Result<ChatCompletion, String> {
    let (status, json) = send_json(client.post(url).bearer_auth(key).json(&serde_json::json!({"model":model,"messages":messages}))).await?;
    if !status.is_success() { return Err(api_error(status, &json)); }
    let text = json["message"]["content"].as_array().into_iter().flatten().filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join("");
    Ok(ChatCompletion { text, input_tokens: tokens(&json["usage"]["tokens"], &["input_tokens"]), output_tokens: tokens(&json["usage"]["tokens"], &["output_tokens"]) })
}

async fn send_bedrock(client: &reqwest::Client, url: &str, key: &str, messages: Vec<ChatMessage>) -> Result<ChatCompletion, String> {
    let system = system_text(&messages);
    let turns: Vec<serde_json::Value> = anthropic_conversation(messages).into_iter().map(|turn| serde_json::json!({"role":turn["role"],"content":[{"text":turn["content"]}]})).collect();
    let mut body = serde_json::json!({"messages":turns});
    if !system.is_empty() { body["system"] = serde_json::json!([{"text":system}]); }
    let (status, json) = send_json(client.post(url).bearer_auth(key).json(&body)).await?;
    if !status.is_success() { return Err(api_error(status, &json)); }
    let text = json["output"]["message"]["content"].as_array().into_iter().flatten().filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join("");
    Ok(ChatCompletion { text, input_tokens: tokens(&json["usage"], &["inputTokens"]), output_tokens: tokens(&json["usage"], &["outputTokens"]) })
}

/// OpenAI-compatible chat completions (Ollama /v1/chat/completions, LM Studio, OpenRouter, OpenAI, OpenCode)
async fn send_chat(
    client: &reqwest::Client,
    provider: &str,
    url: &str,
    key: &str,
    model: &str,
    messages: &[ChatMessage],
) -> Result<ChatCompletion, String> {
    // Newer models only accept their default temperature and answer 400 otherwise: retry without it
    let mut last = String::new();
    for temperature in [Some(0.3), None] {
        let mut body = serde_json::json!({ "model": model, "messages": messages });
        if let Some(t) = temperature {
            body["temperature"] = serde_json::json!(t);
        }
        let mut req = client.post(url).header("content-type", "application/json");
        if !key.is_empty() {
            req = if crate::provider_catalog::protocol(provider) == "azure" { req.header("api-key", key) } else { req.header("Authorization", format!("Bearer {key}")) };
        }
        if provider == "openrouter" {
            req = req
                .header("HTTP-Referer", "https://maquina.local")
                .header("X-Title", "Maquina Spatial Workspace");
        }
        let (status, json) = send_json(req.json(&body)).await.map_err(|e| format!("{e} ({url})"))?;
        if !status.is_success() {
            last = api_error(status, &json);
            if temperature.is_some() && status == reqwest::StatusCode::BAD_REQUEST && last.contains("temperature") {
                continue;
            }
            return Err(last);
        }

        let content = json["choices"][0]["message"]["content"]
            .as_str()
            .or_else(|| json["message"]["content"].as_str())
            .unwrap_or("Sin contenido en la respuesta")
            .to_string();

        // OpenAI-style providers say prompt/completion, Ollama's native shape says *_eval_count
        let usage = &json["usage"];
        return Ok(ChatCompletion {
            text: content,
            input_tokens: tokens(usage, &["prompt_tokens", "input_tokens"]).or_else(|| tokens(&json, &["prompt_eval_count"])),
            output_tokens: tokens(usage, &["completion_tokens", "output_tokens"]).or_else(|| tokens(&json, &["eval_count"])),
        });
    }
    Err(last)
}

/// OpenCode's model list; as a side effect remembers which protocol and base URL each model uses.
async fn opencode_models(client: &reqwest::Client, key: &str) -> Result<Vec<ModelInfo>, String> {
    let mut req = client.get(OPENCODE_MODELS);
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    let (status, json) = send_json(req).await?;
    if !status.is_success() {
        return Err(api_error(status, &json));
    }
    let mut learnt = std::collections::HashMap::new();
    let mut out = Vec::new();
    for m in json["data"].as_array().into_iter().flatten() {
        let Some(id) = m["id"].as_str() else { continue };
        let Some((api, spec)) = m["api"]
            .as_object()
            .and_then(|o| o.iter().find_map(|(k, v)| Api::parse(k).map(|a| (a, v))))
        else {
            continue;
        };
        let base = spec["base_url"].as_str().unwrap_or("").trim_end_matches('/').to_string();
        learnt.insert(id.to_string(), (api, base));
        out.push(ModelInfo {
            id: id.to_string(),
            name: m["name"].as_str().unwrap_or(id).to_string(),
            api: api.name().to_string(),
        });
    }
    *opencode_routes().lock().unwrap_or_else(|e| e.into_inner()) = learnt;
    Ok(out)
}

/// Families that are not text chat models: listing them would only lead to errors.
fn is_chat_model_id(id: &str) -> bool {
    const NOT_CHAT: [&str; 14] = [
        "embedding", "whisper", "tts", "dall-e", "moderation", "transcribe", "davinci", "babbage", "image", "realtime", "audio", "sora",
        "search-preview", "computer-use",
    ];
    !NOT_CHAT.iter().any(|w| id.contains(w))
}

fn plain_models(json: &serde_json::Value, keep: impl Fn(&str) -> bool) -> Vec<ModelInfo> {
    json["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m["id"].as_str()?;
            keep(id).then(|| ModelInfo {
                id: id.to_string(),
                name: m["display_name"].as_str().or_else(|| m["name"].as_str()).unwrap_or(id).to_string(),
                api: Api::ChatCompletions.name().to_string(),
            })
        })
        .collect()
}

/// Gemini models that can chat ("models/gemini-…" ids that support generateContent).
fn gemini_models(json: &serde_json::Value) -> Vec<ModelInfo> {
    json["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| {
            m["supportedGenerationMethods"].as_array().map(|a| a.iter().any(|x| x == "generateContent")).unwrap_or(false)
        })
        .filter_map(|m| {
            let id = m["name"].as_str()?.strip_prefix("models/")?;
            is_chat_model_id(id).then(|| ModelInfo {
                id: id.to_string(),
                name: m["displayName"].as_str().unwrap_or(id).to_string(),
                api: Api::GenerateContent.name().to_string(),
            })
        })
        .collect()
}

async fn compatible_models(client: &reqwest::Client, provider: &str, endpoint: &str, key: &str, protocol: Option<&str>) -> Result<Vec<ModelInfo>, String> {
    let definition = crate::provider_catalog::find(provider);
    let wire = protocol.unwrap_or_else(|| crate::provider_catalog::protocol(provider));
    let base = if endpoint.trim().is_empty() { definition.map(|p| p.base_url.as_str()).unwrap_or("") } else { endpoint.trim() };
    let fallback = || definition.map(|p| p.models.iter().map(|m| ModelInfo { id: m.id.clone(), name: m.name.clone(), api: wire.to_string() }).collect::<Vec<_>>()).unwrap_or_default();
    if base.is_empty() || ["bedrock", "vertex"].contains(&wire) {
        let models = fallback();
        return if models.is_empty() { Err("Este proveedor no ofrece una lista de modelos; introduce su ID de modelo".into()) } else { Ok(models) };
    }
    let mut url: reqwest::Url = base.parse().map_err(|_| "Endpoint inválido".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() { return Err("Usa un endpoint HTTP o HTTPS sin credenciales en la URL".into()); }
    let mut path = url.path().trim_end_matches('/').to_string();
    if wire == "generate-content" { if let Some((prefix, _)) = path.split_once("/models/") { path = prefix.into(); } }
    for suffix in ["/chat/completions", "/messages", "/responses", "/chat"] { if let Some(prefix) = path.strip_suffix(suffix) { path = prefix.into(); break; } }
    if !path.ends_with("/models") { path.push_str("/models"); }
    url.set_path(&path);
    let mut req = client.get(url);
    if wire == "messages" { req = req.header("x-api-key", key).header("anthropic-version", "2023-06-01"); }
    else if wire == "azure" { req = req.header("api-key", key); }
    else if wire == "generate-content" { req = req.header("x-goog-api-key", key); }
    else if !key.is_empty() { req = req.bearer_auth(key); }
    let (status, json) = send_json(req).await?;
    if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::METHOD_NOT_ALLOWED { return Ok(fallback()); }
    if !status.is_success() { return Err(api_error(status, &json)); }
    if wire == "generate-content" { return Ok(gemini_models(&json)); }
    if wire == "cohere" {
        return Ok(json["models"].as_array().into_iter().flatten().filter_map(|m| { let id=m["name"].as_str().or_else(||m["id"].as_str())?; Some(ModelInfo{id:id.into(),name:id.into(),api:wire.into()}) }).collect());
    }
    Ok(plain_models(&json, |_| true))
}

/// Every model the provider offers right now, read from the provider itself.
#[tauri::command]
pub async fn ai_list_models(provider: String, endpoint: String, api_key: String, protocol: Option<String>) -> Result<Vec<ModelInfo>, String> {
    let client = http_client(20)?;
    let key = api_key.trim();
    let bearer = |req: reqwest::RequestBuilder| if key.is_empty() { req } else { req.header("Authorization", format!("Bearer {key}")) };

    if !endpoint.trim().is_empty() {
        let mut models = compatible_models(&client, &provider, &endpoint, key, protocol.as_deref()).await?;
        models.sort_by_key(|model| model.id.to_lowercase()); models.dedup_by(|a,b|a.id==b.id); return Ok(models);
    }

    let mut models = match provider.as_str() {
        "opencode" => opencode_models(&client, key).await?,
        "openai" => {
            let (status, json) = send_json(bearer(client.get("https://api.openai.com/v1/models"))).await?;
            if !status.is_success() {
                return Err(api_error(status, &json));
            }
            plain_models(&json, is_chat_model_id)
        }
        "gemini" => {
            let (status, json) = send_json(client.get(format!("{GEMINI_BASE}/models?pageSize=1000")).header("x-goog-api-key", key)).await?;
            if !status.is_success() {
                return Err(api_error(status, &json));
            }
            gemini_models(&json)
        }
        "deepseek" => {
            let (status, json) = send_json(bearer(client.get(format!("{DEEPSEEK_BASE}/models")))).await?;
            if !status.is_success() {
                return Err(api_error(status, &json));
            }
            plain_models(&json, |_| true)
        }
        "openrouter" => {
            let (status, json) = send_json(bearer(client.get("https://openrouter.ai/api/v1/models"))).await?;
            if !status.is_success() {
                return Err(api_error(status, &json));
            }
            plain_models(&json, |_| true)
        }
        "anthropic" => {
            let mut all = Vec::new();
            let mut after: Option<String> = None;
            for _ in 0..10 {
                let mut url = "https://api.anthropic.com/v1/models?limit=1000".to_string();
                if let Some(id) = &after {
                    url.push_str(&format!("&after_id={id}"));
                }
                let (status, json) = send_json(
                    client
                        .get(&url)
                        .header("x-api-key", key)
                        .header("anthropic-version", "2023-06-01"),
                )
                .await?;
                if !status.is_success() {
                    return Err(api_error(status, &json));
                }
                all.extend(plain_models(&json, |_| true).into_iter().map(|mut m| {
                    m.api = Api::Messages.name().to_string();
                    m
                }));
                match (json["has_more"].as_bool(), json["last_id"].as_str()) {
                    (Some(true), Some(last)) => after = Some(last.to_string()),
                    _ => break,
                }
            }
            all
        }
        "ollama" | "lmstudio" => {
            let default = if provider == "ollama" {
                "http://localhost:11434/v1/chat/completions"
            } else {
                "http://localhost:1234/v1/chat/completions"
            };
            let chat = if endpoint.trim().is_empty() { default } else { endpoint.trim() };
            let base = chat.trim_end_matches('/');
            let url = format!("{}/models", base.strip_suffix("/chat/completions").unwrap_or(base));
            let parsed: reqwest::Url = url.parse().map_err(|e| format!("Endpoint inválido '{url}': {e}"))?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err(format!("Esquema de endpoint no permitido: '{}'", parsed.scheme()));
            }
            let (status, json) = send_json(bearer(client.get(&url))).await.map_err(|e| format!("{e}: ¿está {provider} en marcha?"))?;
            if !status.is_success() {
                return Err(api_error(status, &json));
            }
            plain_models(&json, |_| true)
        }
        other => compatible_models(&client, other, &endpoint, key, protocol.as_deref()).await?,
    };

    models.sort_by_key(|a| a.id.to_lowercase());
    models.dedup_by(|a, b| a.id == b.id);
    Ok(models)
}


#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.to_string(),
            content: content.to_string(),
        }
    }

    #[test]
    fn unknown_provider_does_not_default_to_openai() {
        let client = http_client(2).unwrap();
        assert!(tauri::async_runtime::block_on(route(&client, "unknown-provider", "", "model", "fake-key")).is_err());
    }

    #[test]
    fn cohere_and_bedrock_have_native_wire_formats() {
        let (base, seen) = serve(vec![(200, r#"{"message":{"content":[{"type":"text","text":"cohere reply"}]},"usage":{"tokens":{"input_tokens":3,"output_tokens":4}}}"#)]);
        let reply = tauri::async_runtime::block_on(complete("protocol:cohere", &format!("{base}/v2/chat"), "fake-key", "model", vec![msg("user","hello")])).unwrap();
        assert_eq!(reply.text,"cohere reply"); assert_eq!(reply.input_tokens,Some(3));
        assert!(seen.lock().unwrap()[0].to_lowercase().contains("authorization: bearer fake-key"));
        let (base, seen) = serve(vec![(200, r#"{"output":{"message":{"content":[{"text":"bedrock reply"}]}},"usage":{"inputTokens":5,"outputTokens":6}}"#)]);
        let reply = tauri::async_runtime::block_on(complete("protocol:bedrock", &format!("{base}/model/m/converse"), "fake-key", "m", vec![msg("system","rules"),msg("user","hello")])).unwrap();
        assert_eq!(reply.text,"bedrock reply"); assert_eq!(reply.output_tokens,Some(6));
        assert!(seen.lock().unwrap()[0].contains("\"system\":[{\"text\":\"rules\"}]"));
    }

    #[test]
    fn azure_uses_its_api_key_header_with_a_custom_resource() {
        let (base, seen) = serve(vec![(200, r#"{"choices":[{"message":{"content":"azure reply"}}]}"#)]);
        let reply = tauri::async_runtime::block_on(complete("protocol:azure", &format!("{base}/openai/v1/chat/completions"), "fake-key", "deployment", vec![msg("user","hello")])).unwrap();
        assert_eq!(reply.text,"azure reply");
        let request=seen.lock().unwrap()[0].to_lowercase(); assert!(request.contains("api-key: fake-key")); assert!(!request.contains("authorization:"));
    }

    #[test]
    fn model_lists_honor_overridden_hosts_instead_of_the_provider_default() {
        let (base, seen)=serve(vec![(200,r#"{"data":[{"id":"private-model"}]}"#)]);
        let models=tauri::async_runtime::block_on(ai_list_models("openai".into(),format!("{base}/v1/chat/completions"),"private-key".into(),None)).unwrap();
        assert_eq!(models[0].id,"private-model");
        let request=seen.lock().unwrap()[0].clone();assert!(request.starts_with("GET /v1/models "));assert!(request.to_lowercase().contains("authorization: bearer private-key"));
    }

    #[test]
    fn anthropic_history_starts_with_user_and_alternates() {
        let out = anthropic_conversation(vec![
            msg("system", "sys"),
            msg("assistant", "welcome"),
            msg("user", "a"),
            msg("user", "b"),
            msg("assistant", "c"),
        ]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["role"], "user");
        assert_eq!(out[0]["content"], "a\n\nb");
        assert_eq!(out[1]["role"], "assistant");
    }

    /// Reads the public model lists from the network, so it only runs on demand.
    #[test]
    #[ignore]
    fn lists_public_models() {
        for provider in ["opencode", "openrouter"] {
            let models = tauri::async_runtime::block_on(ai_list_models(provider.to_string(), String::new(), String::new(), None)).unwrap();
            println!("{provider}: {} models, first {:?}", models.len(), models.first().map(|m| (&m.id, &m.api)));
            assert!(models.len() > 10);
        }
        let routes = opencode_routes().lock().unwrap();
        assert_eq!(routes.get("glm-5.2").map(|r| r.0), Some(Api::ChatCompletions));
        assert_eq!(routes.get("claude-sonnet-5").map(|r| r.0), Some(Api::Messages));
        assert_eq!(routes.get("gpt-5").map(|r| r.0), Some(Api::Responses));
        assert_eq!(routes.get("gemini-3-flash").map(|r| r.0), Some(Api::GenerateContent));
    }

    // ---- the four wire protocols, against a tiny local server that plays the provider -------------------------------

    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    /// Serves the given (status, body) answers one connection at a time and records every raw request it receives.
    fn serve(answers: Vec<(u16, &'static str)>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for (status, body) in answers {
                let Ok((mut sock, _)) = listener.accept() else { return };
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = sock.read(&mut buf).unwrap_or(0);
                    raw.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&raw).to_string();
                    if let Some(head_end) = text.find("\r\n\r\n") {
                        let len = text
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                            .unwrap_or(0);
                        if raw.len() >= head_end + 4 + len || n == 0 {
                            break;
                        }
                    } else if n == 0 {
                        break;
                    }
                }
                log.lock().unwrap().push(String::from_utf8_lossy(&raw).to_string());
                let reply = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                let _ = sock.write_all(reply.as_bytes());
            }
        });
        (url, seen)
    }

    fn two_messages() -> Vec<ChatMessage> {
        vec![msg("system", "Eres el Director."), msg("user", "hola"), msg("assistant", "buenas"), msg("user", "abre un navegador")]
    }

    #[test]
    fn chat_completions_retries_without_temperature_when_the_model_refuses_it() {
        let (url, seen) = serve(vec![
            (400, r#"{"error":{"message":"Unsupported value: 'temperature' does not support 0.3 with this model."}}"#),
            (200, r#"{"choices":[{"message":{"content":"hecho"}}],"usage":{"prompt_tokens":7,"completion_tokens":3}}"#),
        ]);
        let client = http_client(10).unwrap();
        let r = tauri::async_runtime::block_on(send_chat(&client, "openai", &format!("{url}/v1/chat/completions"), "sk-test", "gpt-5", &two_messages())).unwrap();
        assert_eq!(r.text, "hecho");
        assert_eq!((r.input_tokens, r.output_tokens), (Some(7), Some(3)));
        let reqs = seen.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].contains("\"temperature\""), "first try sends it");
        assert!(!reqs[1].contains("\"temperature\""), "the retry does not");
        assert!(reqs[1].to_lowercase().contains("authorization: bearer sk-test"));
    }

    #[test]
    fn anthropic_messages_carry_the_key_the_system_prompt_and_alternate_roles() {
        let (url, seen) = serve(vec![(200, r#"{"content":[{"type":"thinking","text":"x"},{"type":"text","text":"listo"}],"usage":{"input_tokens":11,"output_tokens":4}}"#)]);
        let client = http_client(10).unwrap();
        let r = tauri::async_runtime::block_on(send_messages(&client, "anthropic", &format!("{url}/v1/messages"), "sk-ant", "claude-sonnet-5-5", two_messages())).unwrap();
        assert_eq!(r.text, "xlisto");
        assert_eq!(r.input_tokens, Some(11));
        let req = seen.lock().unwrap()[0].clone();
        assert!(req.to_lowercase().contains("x-api-key: sk-ant"));
        assert!(req.to_lowercase().contains("anthropic-version: 2023-06-01"));
        assert!(req.contains("\"system\":\"Eres el Director.\""));
        assert!(!req.contains("\"role\":\"system\""));
    }

    #[test]
    fn responses_api_reads_output_blocks() {
        let (url, seen) = serve(vec![(200, r#"{"output":[{"type":"reasoning","content":[]},{"type":"message","content":[{"type":"output_text","text":"ok "},{"type":"output_text","text":"gpt"}]}],"usage":{"input_tokens":5,"output_tokens":2}}"#)]);
        let client = http_client(10).unwrap();
        let r = tauri::async_runtime::block_on(send_responses(&client, "openai", &format!("{url}/v1/responses"), "sk-x", "gpt-5.5", two_messages())).unwrap();
        assert_eq!(r.text, "ok gpt");
        let req = seen.lock().unwrap()[0].clone();
        assert!(req.contains("\"instructions\":\"Eres el Director.\""));
        assert!(req.contains("\"input\""));
    }

    #[test]
    fn google_generate_content_maps_roles_and_reads_parts() {
        let (url, seen) = serve(vec![(200, r#"{"candidates":[{"content":{"parts":[{"text":"hola "},{"text":"gemini"}]}}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":2}}"#)]);
        let client = http_client(10).unwrap();
        let r = tauri::async_runtime::block_on(send_generate_content(&client, "opencode", &format!("{url}/v1beta/models/gemini-3-flash:generateContent"), "key", "gemini-3-flash", two_messages())).unwrap();
        assert_eq!(r.text, "hola gemini");
        assert_eq!(r.output_tokens, Some(2));
        let req = seen.lock().unwrap()[0].clone();
        assert!(req.to_lowercase().contains("x-goog-api-key: key"));
        assert!(req.contains("\"role\":\"model\""));
        assert!(req.contains("\"systemInstruction\""));
    }

    #[test]
    fn a_provider_error_reaches_the_user_with_its_message() {
        let (url, _) = serve(vec![(401, r#"{"error":{"message":"Invalid API key"}}"#)]);
        let client = http_client(10).unwrap();
        let err = tauri::async_runtime::block_on(send_chat(&client, "openai", &format!("{url}/v1/chat/completions"), "bad", "gpt-4o", &two_messages())).unwrap_err();
        assert!(err.contains("401") && err.contains("Invalid API key"), "{err}");
    }
}
