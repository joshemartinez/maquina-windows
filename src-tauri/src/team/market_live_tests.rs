//! Opt-in integration: the installed Antigravity, real Maquina tool dispatch and public market data.
use super::*;
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

fn respond(mut stream: TcpStream, team: Arc<Team>, token: &str) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut bytes = Vec::new();
    let mut buffer = [0; 4096];
    let (head, body) = loop {
        let Ok(n) = stream.read(&mut buffer) else {
            return;
        };
        if n == 0 {
            return;
        }
        bytes.extend_from_slice(&buffer[..n]);
        if bytes.len() > 1_048_576 {
            return;
        }
        if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&bytes[..end]).to_string();
            let len = head
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .and_then(|s| s.trim().parse::<usize>().ok())
                })
                .unwrap_or(0);
            if bytes.len() >= end + 4 + len {
                break (head, bytes[end + 4..end + 4 + len].to_vec());
            }
        }
    };
    let auth = head.lines().any(|line| {
        line == format!("Authorization: Bearer {token}")
            || line == format!("authorization: Bearer {token}")
    });
    let (status, result) = if !auth {
        ("401 Unauthorized", None)
    } else if !head.starts_with("POST ") {
        ("405 Method Not Allowed", None)
    } else {
        let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let result = match request["method"].as_str().unwrap_or("") {
            "initialize" => {
                json!({"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"maquina","version":"0.1.0"}})
            }
            "tools/list" => json!({"tools":super::tools::tool_defs()}),
            "tools/call" => team
                .call_tool(
                    "market-live",
                    request["params"]["name"].as_str().unwrap_or(""),
                    &request["params"]["arguments"],
                )
                .unwrap_or(
                    json!({"isError":true,"content":[{"type":"text","text":"Unknown tool"}]}),
                ),
            _ => json!({}),
        };
        if request.get("id").is_none() {
            ("202 Accepted", None)
        } else {
            (
                "200 OK",
                Some(json!({"jsonrpc":"2.0","id":request["id"],"result":result})),
            )
        }
    };
    let body = result.map(|v| v.to_string()).unwrap_or_default();
    let _=write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
}

#[test]
#[ignore = "Uses the installed, signed-in Antigravity and Yahoo Finance; no purchases or user profile changes"]
fn antigravity_natural_bitcoin_request_produces_a_real_market_attachment() {
    live_quote_session(false);
}

#[test]
#[ignore = "Uses installed Antigravity and public market data in an isolated conversation"]
fn antigravity_legacy_session_gains_market_tools_on_acp_migration() {
    live_quote_session(true);
}

fn live_quote_session(legacy: bool) {
    let root = std::env::temp_dir().join(format!(
        "maquina-market-agy-live-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let paths = store::Paths::new(root.clone());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let listener = Arc::new(parking_lot::Mutex::new(listener));
    let rotating_listener = listener.clone();
    let team = Team::new(
        paths,
        Arc::new(runner::CliRunner),
        Arc::new(|_, _| {}),
        Arc::new(move || Ok(port)),
    );
    let profile = store::Profile {
        id: "market-live".into(),
        name: "Prueba de cotización".into(),
        cli: "antigravity".into(),
        model: "gemini-3.8-flash-medium".into(),
        ..Default::default()
    };
    team.save(profile.clone()).unwrap();
    team.paths.ensure_dirs(&profile.id).unwrap();
    let workspace = team.paths.workspace(&profile.id);
    let instructions = brief::instruction_file(&profile, &[], &[]);
    for file in ["AGENTS.md", "GEMINI.md", "CLAUDE.md"] {
        std::fs::write(workspace.join(file), &instructions).unwrap();
    }
    let token = super::new_token();
    let server_token = Arc::new(parking_lot::Mutex::new(token.clone()));
    let rotating_token = server_token.clone();
    let server_team = team.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let done = stop.clone();
    let server = std::thread::spawn(move || {
        while !done.load(Ordering::Relaxed) {
            let connection = listener.lock().accept();
            match connection {
                Ok((stream, _)) => {
                    let team = server_team.clone();
                    let token = server_token.lock().clone();
                    std::thread::spawn(move || respond(stream, team, &token));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5))
                }
                Err(_) => break,
            }
        }
    });
    let mut spec = runner::TurnSpec {
        profile,
        prompt: "dime el precio actual de bitcoin pls".into(),
        handoff: String::new(),
        workspace,
        state_dir: team.paths.state("market-live"),
        mcp_port: port,
        token,
        approver: None,
    };
    if legacy { spec.prompt = "Responde solo hola; no uses herramientas.".into(); }
    let first = if legacy { runner::antigravity_legacy_turn(&spec) } else { runner::CliRunner.run(&spec, &mut |_| {}) }.unwrap();
    let first_cards = team.take_answer_files("market-live", "");
    if !legacy { assert!(first_cards.iter().any(|a| a.market_quote.is_some()), "Fresh session did not use market_quote: {}", first.text); }
    // Production rotates the MCP bearer token for EVERY turn, not just on app restart.
    // A provider that restores its old MCP connection now has an expired token.
    spec.profile.session_id = first.session_id;
    spec.token = super::new_token();
    *rotating_token.lock() = spec.token.clone();
    let next_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    next_listener.set_nonblocking(true).unwrap();
    spec.mcp_port = next_listener.local_addr().unwrap().port();
    *rotating_listener.lock() = next_listener;
    spec.handoff = format!("[Earlier conversation]\nUser: {}\nAssistant: {}\n[End earlier conversation]\n", spec.prompt, first.text);
    spec.prompt = "dime el precio actual de bitcoin otra vez pls".into();
    let result = runner::CliRunner.run(&spec, &mut |_| {});
    stop.store(true, Ordering::Relaxed);
    server.join().unwrap();
    let answer = result.unwrap();
    let cards = team.take_answer_files("market-live", "");
    assert!(
        cards.iter().any(|a| a
            .market_quote
            .as_ref()
            .map(|q| q.symbol == "BTC-USD" && q.source == "Yahoo Finance" && q.price > 0.0)
            .unwrap_or(false)),
        "Natural prompt did not produce a real card: {}",
        answer.text
    );
    let receipt = json!({"passed":true,"runtime":"antigravity ACP","prompt":"dime el precio actual de bitcoin pls","marketAttachments":cards.iter().filter(|a|a.market_quote.is_some()).count(),"symbol":"BTC-USD"});
    if let Ok(path) = std::env::var("MAQUINA_MARKET_AGY_RECEIPT") {
        std::fs::write(path, receipt.to_string()).unwrap();
    }
    println!("{receipt}");
    // Keep this test's isolated conversation as evidence; it is outside the user's team directory.
}
