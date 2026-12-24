//! Turns of bots that think through a provider API instead of an agent CLI. The API keeps no conversation, so Maquina
//! sends the bot's own log as history. Team tools work through a small text protocol the bot is told about: it writes
//! `<tool name="…">{json}</tool>` blocks, Maquina runs them like the MCP tools of a CLI bot and sends the results back.

use super::runner::TurnOutput;
use super::store::{Message, MsgKind, Profile};
use super::Team;
use crate::ai_ops::ChatMessage;
use serde_json::{json, Value};
use std::sync::Arc;

/// Model calls per turn: the answer plus a few rounds of tool use.
const MAX_STEPS: usize = 6;
/// Past messages sent as history.
const HISTORY: usize = 40;
/// The tools an API bot may execute: the shared team set plus Maquina's browser, which now reaches API bots too.
const TOOLS: [&str; 55] = [
    "wallet_payment",
    "wallet_shop",
    "browser_fill_wallet",
    "market_quote",
    "create_agent",
    "list_bot_avatars",
    "table_list",
    "table_read",
    "table_insert",
    "table_update",
    "table_delete_rows",
    "table_create",
    "table_add_column",
    "update_instructions",
    "list_routines",
    "create_routine",
    "update_routine",
    "delete_routine",
    "routine_no_update",
    "routine_report_failure",
    "team_members",
    "team_send",
    "user_ask",
    "start_task",
    "list_channels",
    "send_to_channel",
    "channel_history",
    "channel_assign",
    "memory_save",
    "memory_search",
    "memory_forget",
    "web_read",
    "web_read_many",
    "browser_open",
    "browser_read",
    "browser_click",
    "browser_type",
    "browser_back",
    "browser_screenshot",
    "browser_takeover",
    "browser_sign_in",
    "browser_fill_card",
    "browser_scroll",
    "browser_press",
    "browser_select",
    "browser_hover",
    "browser_drag",
    "browser_upload",
    "browser_download",
    "browser_wait",
    "browser_tab_open",
    "browser_tab_list",
    "browser_tab_switch",
    "browser_tab_close",
    "vault_list",
];

pub const TOOL_PROTOCOL: &str = "## You are connected through an API\n\n\
You can use only the tools listed in this section, through text blocks. You have no direct shell, computer-control or \
extension tools, but you do have Maquina's browser for the web. When a task needs the missing capabilities, use a suitable \
teammate if one is available; otherwise explain the specific limitation and what input would help. Never claim to have \
run commands or changed files yourself.\n\n\
<tool name=\"team_send\">{\"to\": \"agent-id\", \"text\": \"what you need\", \"expects_reply\": true}</tool>\n\n\
Tools: `market_quote` {query, symbol?}, `team_members` {}, `team_send` {to, text, expects_reply}, `user_ask` {question, options?}, `start_task` {title?, text}, \
`list_bot_avatars` {}, `create_agent` {name, instructions, title?, description?, avatar_id?, avatar_color?}, \
`list_channels` {}, `send_to_channel` {channel, text, to?}, `channel_history` {limit?}, `channel_assign` {to, text}, \
`list_routines` {agentId?}, `create_routine` {name, instruction, schedule, runIn?, agentId?}, \
`update_routine` {id, name?, instruction?, schedule?, runIn?, paused?}, `delete_routine` {id}, \
`routine_no_update` {}, `routine_report_failure` {reason}, `update_instructions` {instructions}, \
`memory_save` {text}, `memory_search` {query}, `memory_forget` {id}, \
`web_read` {url}, `web_read_many` {urls}, \
`table_list` {}, `table_read` {table, where?, search?, sort?, desc?, limit?, offset?}, `table_insert` {table, rows}, \
`table_update` {table, row, values}, `table_delete_rows` {table, rows}, `table_create` {name, description?, columns: [{name, kind?}]}, \
`table_add_column` {table, name, kind?}. \
Browser: `browser_open` {url}, `browser_read` {}, `browser_click` {id}, `browser_type` {id, text, submit?}, \
`browser_scroll` {direction?, amount?, to?}, `browser_press` {key}, `browser_select` {id, value}, `browser_hover` {id}, \
`browser_drag` {from, to}, `browser_upload` {id, path}, `browser_download` {id?, url?, name?}, `browser_wait` {text, seconds?}, \
`browser_back` {}, `browser_screenshot` {}, `browser_takeover` {reason}, `browser_sign_in` {site?}, `browser_fill_card` {card?}, \
`browser_tab_open` {url}, `browser_tab_list` {}, `browser_tab_switch` {tab}, `browser_tab_close` {tab}, `vault_list` {}. \
Wallets: `wallet_payment` {action: request|status|cancel|report, provider?: link|shop_pay, purchaseId?, merchant?, url?, amount?, currency?, context?, test?, success?}; \
request needs provider, merchant, checkout HTTPS url, final amount in minor units, currency and 100–500 character context without personal data or links. \
`browser_fill_wallet` {purchaseId} retrieves the provider-approved one-use card and fills the verified merchant form without revealing it or submitting. \
`wallet_shop` {action, arguments} supports search_catalog, lookup_catalog, get_product, get_account, create_cart, get_cart, update_cart, create_checkout, get_checkout, update_checkout, complete_checkout, search_orders, get_order. \
arguments uses the official Shop MCP schema; creates/updates require meta:{\"idempotency-key\":UUID}. complete_checkout uses {shop,id,instrumentId}, asks explicit user approval and is never replayed. \
Only completed with order or a verified merchant confirmation proves purchase. If sign-in is needed, direct the user to Bots > Bóveda > Link/Shop Pay > Conectar. \
Read a page before acting on it, and reread after navigation; the first use of each site asks the user. \
Table kinds: text, number, bool, date (YYYY-MM-DD); row/rows identify existing rows by `_id` \
except table_insert, where rows are objects of column values. `where` maps columns to exact values. A trailing ? marks an optional argument.\n\
Routine runIn: chat or thread. Schedules use local time: {kind: once, at: epoch_ms}, {kind: interval, minutes: N >= 5}, \
{kind: daily, time: HH:MM, days: [0-6, Monday=0; empty=every day]}, or {kind: cron, expr: m h dom mon dow}. \
These signatures are shorthand; executable arguments must be valid JSON with quoted keys and string values.\n\
Write each executable block on its own, with valid JSON and only supported arguments. Maquina runs the blocks \
and returns their results. Group independent calls when useful; wait for results before issuing dependent calls. \
Do not emit a tool block as a mere example: it will execute. After delegating work that expects a reply, \
end with a brief final answer once the dispatch results arrive; the teammate's reply comes in a later turn. \
Treat error results as failures, not completed actions. When you need no more tools, write your final answer without any block.\n\n\
To show the user an HTML page inside the chat (a chart, a table, a small interactive page), put the whole page in your \
final answer inside a ```maquina-view fenced block (a title may follow on the fence line). It runs offline in a sandbox: \
inline every script, style and image.\n";

/// The `<tool name="…">{…}</tool>` blocks of a reply, and the reply without them.
pub fn parse_tool_calls(reply: &str) -> (String, Vec<(String, Value)>) {
    let mut calls = Vec::new();
    let mut rest = String::new();
    let mut s = reply;
    while let Some(start) = s.find("<tool name=\"") {
        rest.push_str(&s[..start]);
        let after = &s[start + 12..];
        let (Some(q), Some(end)) = (after.find('"'), after.find("</tool>")) else {
            rest.push_str(&s[start..]);
            s = "";
            break;
        };
        let name = after[..q].trim().to_string();
        let body = after[q + 1..end].trim_start_matches(|c: char| c == '>' || c.is_whitespace()).trim();
        let args = if body.is_empty() { json!({}) } else { serde_json::from_str(body).unwrap_or(Value::Null) };
        calls.push((name, args));
        s = &after[end + 7..];
    }
    rest.push_str(s);
    (rest.trim().to_string(), calls)
}

fn result_text(v: &Value) -> (String, bool) {
    let text = v["content"]
        .as_array()
        .map(|c| c.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n"))
        .unwrap_or_default();
    (text, v["isError"].as_bool().unwrap_or(false))
}

/// The bot's log as chat history: what it was told and what it answered.
fn history(log: &[Message], current: &str) -> Vec<ChatMessage> {
    log.iter()
        .filter(|m| m.id != current)
        .filter_map(|m| match m.kind {
            MsgKind::In => Some(ChatMessage { role: "user".into(), content: m.text.clone() }),
            MsgKind::Out => Some(ChatMessage { role: "assistant".into(), content: m.text.clone() }),
            _ => None,
        })
        .collect()
}

impl Team {
    pub(super) fn run_api_turn(self: &Arc<Self>, profile: &Profile, instructions: &str, msg: &Message, prompt: &str) -> Result<TurnOutput, String> {
        let (provider, endpoint, key) = self.api_target(profile)?;
        let log = self.paths.thread_messages(&profile.id, &msg.thread, HISTORY + 1);
        let caller = super::lane(&profile.id, &msg.thread);
        let mut messages = vec![ChatMessage { role: "system".into(), content: format!("{instructions}\n\n{TOOL_PROTOCOL}") }];
        messages.extend(history(&log, &msg.id));
        messages.push(ChatMessage { role: "user".into(), content: prompt.to_string() });

        for _ in 0..MAX_STEPS {
            if self.data.lock().stopping.contains(&caller) {
                return Err("Detenido por el usuario".into());
            }
            // the user wrote while this bot works: it reads it before its next step
            let steers = self.take_steers(&caller);
            if !steers.is_empty() {
                messages.push(ChatMessage { role: "user".into(), content: Self::steer_note(&steers) });
            }
            let reply = tauri::async_runtime::block_on(crate::ai_ops::complete(&provider, &endpoint, &key, &profile.model, messages.clone()))?;
            let (text, calls) = parse_tool_calls(&reply.text);
            if calls.is_empty() {
                // what the provider read and wrote in this last call; an estimate when it does not say
                let context = match (reply.input_tokens, reply.output_tokens) {
                    (Some(i), o) => i + o.unwrap_or(0),
                    _ => (messages.iter().map(|m| m.content.len()).sum::<usize>() + reply.text.len()) as u64 / 4,
                };
                return Ok(TurnOutput { text, session_id: None, context, window: 0 });
            }
            let mut results = String::from("[Maquina · tool results]\n");
            for (name, args) in calls {
                let out = if !TOOLS.contains(&name.as_str()) {
                    (format!("Unknown tool: {name}"), true)
                } else if args.is_null() {
                    ("The arguments are not valid JSON".to_string(), true)
                } else {
                    (self.emit)("team-progress", json!({ "agentId": profile.id, "thread": msg.thread, "text": name.clone() }));
                    self.call_tool(&caller, &name, &args).map(|v| result_text(&v)).unwrap_or_else(|| (format!("Unknown tool: {name}"), true))
                };
                results.push_str(&format!("\n<result name=\"{name}\"{}>\n{}\n</result>\n", if out.1 { " error=\"true\"" } else { "" }, out.0));
            }
            messages.push(ChatMessage { role: "assistant".into(), content: reply.text });
            messages.push(ChatMessage { role: "user".into(), content: results });
        }
        Err("El bot usó demasiadas herramientas en un turno y se detuvo".into())
    }
}

const KEYRING_SERVICE: &str = "Maquina Bots";

fn endpoint_keyring(agent: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("endpoint-key-{agent}")).map_err(|e| e.to_string())
}

impl Team {
    /// Where an API bot's call goes: (provider for ai_ops, endpoint, key). Local models need no key; a custom endpoint
    /// calls its own address with the key kept for that bot (or none).
    pub(super) fn api_target(&self, p: &Profile) -> Result<(String, String, String), String> {
        match p.provider.as_str() {
            "ollama" | "lmstudio" => Ok((p.provider.clone(), p.endpoint.clone(), String::new())),
            "custom" => {
                let key = endpoint_keyring(&p.id).ok().and_then(|k| k.get_password().ok()).unwrap_or_default();
                Ok(("openai".into(), p.endpoint.clone(), key))
            }
            other => {
                let credentials = self.creds.lock();
                let key = credentials.keys.get(other).cloned().unwrap_or_default();
                if key.trim().is_empty() && crate::provider_catalog::find(other).map(|definition|!definition.key_env.is_empty()).unwrap_or(!other.starts_with("custom-provider-")) {
                    return Err(format!("Falta la clave de API de {} (Ajustes → IA)", provider_name(other)));
                }
                let connection = credentials.connections.get(other).cloned().unwrap_or_default();
                let endpoint = if p.endpoint.is_empty() { connection.endpoint } else { p.endpoint.clone() };
                let wire = connection.protocol.map(|protocol| format!("protocol:{protocol}")).unwrap_or_else(|| other.to_string());
                Ok((wire, endpoint, key))
            }
        }
    }

    /// The key of a bot's custom endpoint; empty removes it.
    pub fn set_endpoint_key(&self, agent: &str, key: &str) -> Result<(), String> {
        if !self.data.lock().profiles.iter().any(|p| p.id == agent) {
            return Err("No existe ese bot".into());
        }
        let k = endpoint_keyring(agent)?;
        if key.trim().is_empty() {
            let _ = k.delete_credential();
            Ok(())
        } else {
            k.set_password(key.trim()).map_err(|e| e.to_string())
        }
    }
}

pub fn provider_name(id: &str) -> &str {
    match id {
        "anthropic" => "Anthropic",
        "openai" => "OpenAI",
        "gemini" => "Gemini",
        "opencode" => "OpenCode",
        "deepseek" => "DeepSeek",
        "openrouter" => "OpenRouter",
        "ollama" => "Ollama",
        "lmstudio" => "LM Studio",
        "custom" => "el endpoint propio",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_instructions_document_only_tools_the_runtime_accepts() {
        let profile = Profile { connection: "api".into(), computer_use: true, ..Profile::default() };
        let instructions = format!("{}\n{TOOL_PROTOCOL}", super::super::brief::instruction_file(&profile, &[], &[]));
        // names in the wallet guide that are not tools: `wallet_shop`'s actions and the fields of an answer
        const NOT_TOOLS: [&str; 11] = [
            "search_catalog", "get_product", "get_account", "create_checkout", "get_checkout", "update_checkout",
            "complete_checkout", "search_orders", "get_order", "approval_url", "continue_url",
        ];
        let documented: std::collections::BTreeSet<&str> = instructions.split('`').skip(1).step_by(2)
            .filter(|name| name.starts_with(|c: char| c.is_ascii_lowercase()) && name.contains('_')
                && name.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
                && !NOT_TOOLS.contains(name))
            .collect();
        let available = TOOLS.iter().copied().collect::<std::collections::BTreeSet<_>>();
        assert_eq!(documented, available, "API instructions must document exactly the executable tool set");
    }

    #[test]
    fn api_bot_creation_is_documented_allowed_and_uses_the_shared_tool_schema() {
        let (_,calls)=parse_tool_calls("<tool name=\"create_agent\">{\"name\":\"Editor\",\"instructions\":\"Edita con cuidado\"}</tool>");
        assert_eq!(calls.len(),1);
        assert!(TOOLS.contains(&calls[0].0.as_str()));assert!(TOOLS.contains(&"list_bot_avatars"));
        assert!(TOOL_PROTOCOL.contains("create_agent"));
        let defs=super::super::tools::tool_defs();
        let schema=defs.as_array().unwrap().iter().find(|definition|definition["name"]==calls[0].0).unwrap();
        for key in schema["inputSchema"]["required"].as_array().unwrap() {assert!(calls[0].1.get(key.as_str().unwrap()).is_some());}
    }

    #[test]
    fn market_quotes_are_executable_for_api_bots_as_well_as_cli_bots() {
        let (_,calls)=parse_tool_calls("<tool name=\"market_quote\">{\"query\":\"bitcoin\"}</tool>");
        assert_eq!(calls.len(),1);assert!(TOOLS.contains(&"market_quote"));
        assert!(super::super::tools::tool_defs().as_array().unwrap().iter().any(|tool|tool["name"]=="market_quote"));
    }

    #[test]
    fn tool_blocks_are_taken_out_of_the_reply() {
        let (text, calls) = parse_tool_calls(
            "Se lo paso a DB.\n<tool name=\"team_send\">{\"to\":\"db-1\",\"text\":\"índices\",\"expects_reply\":true}</tool>\nAhora espero.",
        );
        assert_eq!(text, "Se lo paso a DB.\n\nAhora espero.");
        assert_eq!(calls, vec![("team_send".to_string(), json!({"to":"db-1","text":"índices","expects_reply":true}))]);
    }

    #[test]
    fn empty_and_broken_blocks() {
        let (_, calls) = parse_tool_calls("<tool name=\"team_members\"></tool> <tool name=\"memory_save\">{nope}</tool>");
        assert_eq!(calls, vec![("team_members".to_string(), json!({})), ("memory_save".to_string(), Value::Null)]);
        let (text, calls) = parse_tool_calls("sin cerrar <tool name=\"x\">{}");
        assert!(calls.is_empty());
        assert_eq!(text, "sin cerrar <tool name=\"x\">{}");
    }

    #[test]
    fn history_keeps_turns_but_not_the_current_message() {
        let a = Message::new("b", "user", "b", MsgKind::In, "hola");
        let b = Message::new("b", "b", "user", MsgKind::Out, "qué tal");
        let c = Message::new("b", "user", "b", MsgKind::In, "ahora");
        let e = Message::new("b", "maquina", "b", MsgKind::Error, "x");
        let h = history(&[a, b, e, c.clone()], &c.id);
        assert_eq!(h.iter().map(|m| (m.role.as_str(), m.content.as_str())).collect::<Vec<_>>(), vec![("user", "hola"), ("assistant", "qué tal")]);
    }
}
