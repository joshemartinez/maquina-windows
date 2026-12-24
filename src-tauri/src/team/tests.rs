//! Queue, delegation and approval behaviour, with a fake CLI so no real agent runs.

use super::runner::{Runner, TurnEvent, TurnOutput, TurnSpec};
use super::store::{MsgKind, Paths, Profile};
use super::*;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

/// An in-memory credential store for tests: entries share one store by service and user, like the
/// real platform store, so a secret written through one entry is read by the next. The platform
/// store is not reachable from every session a test may run in (a CI or service session has no
/// Windows logon session); the real one stays covered on demand by
/// `the_vault_roundtrip_in_the_real_credential_store`.
mod test_credential_store {
    use keyring::credential::{Credential, CredentialApi, CredentialBuilderApi, CredentialPersistence};
    use keyring::{Error, Result};
    use std::any::Any;
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    fn store() -> &'static Mutex<HashMap<(String, String), Vec<u8>>> {
        static STORE: OnceLock<Mutex<HashMap<(String, String), Vec<u8>>>> = OnceLock::new();
        STORE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    struct TestCredential {
        service: String,
        user: String,
    }

    impl CredentialApi for TestCredential {
        fn set_secret(&self, secret: &[u8]) -> Result<()> {
            store().lock().unwrap().insert((self.service.clone(), self.user.clone()), secret.to_vec());
            Ok(())
        }
        fn get_secret(&self) -> Result<Vec<u8>> {
            store().lock().unwrap().get(&(self.service.clone(), self.user.clone())).cloned().ok_or(Error::NoEntry)
        }
        fn delete_credential(&self) -> Result<()> {
            if store().lock().unwrap().remove(&(self.service.clone(), self.user.clone())).is_some() {
                Ok(())
            } else {
                Err(Error::NoEntry)
            }
        }
        fn as_any(&self) -> &dyn Any {
            self
        }
    }

    struct TestBuilder;

    impl CredentialBuilderApi for TestBuilder {
        fn build(&self, _target: Option<&str>, service: &str, user: &str) -> Result<Box<Credential>> {
            Ok(Box::new(TestCredential { service: service.into(), user: user.into() }))
        }
        fn as_any(&self) -> &dyn Any {
            self
        }
        fn persistence(&self) -> CredentialPersistence {
            CredentialPersistence::ProcessOnly
        }
    }

    /// Makes every `keyring::Entry` of this process use the shared in-memory store.
    pub fn install() {
        keyring::set_default_credential_builder(Box::new(TestBuilder));
    }
}

/// Answers every turn with a scripted reply; may call team tools mid-turn like a real agent would.
struct FakeRunner {
    team: StdMutex<Option<std::sync::Weak<Team>>>,
    prompts: StdMutex<Vec<(String, String)>>,
    /// (agent, handoff) of every turn
    handoffs: StdMutex<Vec<(String, String)>>,
    /// (token, the caller it belonged to during the turn)
    tokens: StdMutex<Vec<(String, Option<String>)>>,
    /// turns running right now, and the most seen at once
    running: StdMutex<(usize, usize)>,
}

impl Runner for FakeRunner {
    fn run(&self, spec: &TurnSpec, events: &mut dyn FnMut(TurnEvent)) -> Result<TurnOutput, String> {
        let team = self.team.lock().unwrap().as_ref().and_then(|w| w.upgrade()).expect("team alive");
        let p = &spec.prompt;
        if p.contains("Summarize the earlier part of the Maquina channel") {
            return Ok(TurnOutput { text: "RESUMEN: se decidió usar Rust".into(), session_id: None, context: 0, window: 0 });
        }
        // a channel's lead deciding who answers: no session, no tools
        if p.contains("You route one message") {
            assert!(spec.profile.session_id.is_none() && spec.token.is_empty());
            let ids = if p.contains("ROUTE_BOTH") { r#"["worker-1","helper-2"]"# } else { r#"["helper-2"]"# };
            return Ok(TurnOutput { text: format!("{{\"agentIds\": {ids}}}"), session_id: None, context: 0, window: 0 });
        }
        self.prompts.lock().unwrap().push((spec.profile.id.clone(), spec.prompt.clone()));
        self.handoffs.lock().unwrap().push((spec.profile.id.clone(), spec.handoff.clone()));
        self.tokens.lock().unwrap().push((spec.token.clone(), team.agent_for_token(&spec.token)));
        events(TurnEvent::Progress("pensando".into()));
        if p.contains("SWITCH_RUNTIME_DURING_TURN") {
            let mut profile = spec.profile.clone();
            profile.cli = "codex".into();
            team.save(profile).unwrap();
            return Ok(TurnOutput { text: "old provider finished".into(), session_id: Some("old-claude-session".into()), context: 0, window: 0 });
        }
        if p.contains("WF_MODEL") {
            return Ok(TurnOutput { text: spec.profile.model.clone(), session_id: Some("workflow-model-session".into()), context: 0, window: 0 });
        }
        if spec.profile.id == "worker-1" && p.contains("WF_ATTACH") {
            let caller = team.agent_for_token(&spec.token).unwrap();
            let result = team.call_tool(&caller, "attach_file", &json!({ "path": "workflow-report.txt" })).unwrap();
            assert_eq!(result["isError"], false, "{result}");
        }
        if p.contains("WF_PERMISSION") {
            let allowed = spec.approver.as_ref().expect("workflow turns keep the bot's approver")("Bash", &json!({ "command": "echo workflow" }));
            return if allowed {
                Ok(TurnOutput { text: "permiso recibido".into(), session_id: Some("workflow-permission-session".into()), context: 0, window: 0 })
            } else {
                Err("permiso denegado".into())
            };
        }
        if p.contains("SLOW") {
            {
                let mut r = self.running.lock().unwrap();
                r.0 += 1;
                r.1 = r.1.max(r.0);
            }
            std::thread::sleep(Duration::from_millis(300));
            self.running.lock().unwrap().0 -= 1;
        }
        if spec.profile.id == "worker-1" && p.contains("ASSIGN") && !p.contains("Answer from") {
            let caller = team.agent_for_token(&spec.token).unwrap();
            let r = team.call_tool(&caller, "channel_assign", &json!({ "to": "helper-2", "text": "revisa la parte B" })).unwrap();
            assert_eq!(r["isError"], false, "{r}");
            return Ok(TurnOutput { text: "Le pedí la parte B a Helper".into(), session_id: Some(format!("s-{}", spec.profile.id)), context: 0, window: 0 });
        }
        if p.contains("QUIET_RUN") || p.contains("BROKEN_RUN") {
            let caller = team.agent_for_token(&spec.token).unwrap();
            let (tool, args) = if p.contains("QUIET_RUN") { ("routine_no_update", json!({})) } else { ("routine_report_failure", json!({ "reason": "sin acceso" })) };
            let r = team.call_tool(&caller, tool, &args).unwrap();
            assert_eq!(r["isError"], false, "{r}");
            return Ok(TurnOutput { text: "Nada nuevo".into(), session_id: Some("s-routine".into()), context: 0, window: 0 });
        }
        if p.contains("LIMITED") && spec.profile.cli == "claude" {
            return Err("You've hit your usage limit · resets 5pm".into());
        }
        if p.contains("LIMITED") && spec.profile.cli == "codex" {
            return Ok(TurnOutput { text: "hecho por codex".into(), session_id: Some("s-codex".into()), context: 0, window: 0 });
        }
        if p.contains("BIGCTX") && spec.profile.session_id.is_some() {
            return Err("prompt is too long: 210000 tokens > 200000 maximum".into());
        }
        if p.contains("NEW_RULES") {
            let caller = team.agent_for_token(&spec.token).unwrap();
            let r = team.call_tool(&caller, "update_instructions", &json!({ "instructions": "Responde siempre en inglés" })).unwrap();
            assert_eq!(r["isError"], false, "{r}");
        }
        if p.contains("SPAWN_THREAD") {
            let caller = team.agent_for_token(&spec.token).unwrap();
            let r = team.call_tool(&caller, "start_task", &json!({ "title": "Investigar", "text": "investiga X" })).unwrap();
            assert_eq!(r["isError"], false, "{r}");
        }
        if p.contains("DELEGATE") {
            let r = team.call_tool(&spec.profile.id, "team_send", &json!({ "to": "worker-1", "text": "haz la parte A" })).unwrap();
            assert_eq!(r["isError"], false, "{r}");
            return Ok(TurnOutput { text: "Encargado a Worker".into(), session_id: Some("s-dir".into()), context: 0, window: 0 });
        }
        if p.contains("ASK") {
            let caller = team.agent_for_token(&spec.token).unwrap_or_else(|| spec.profile.id.clone());
            let r = team.call_tool(&caller, "user_ask", &json!({ "question": "¿Rojo o azul?", "options": ["Rojo", "Azul"] })).unwrap();
            return Ok(TurnOutput { text: r["content"][0]["text"].as_str().unwrap().to_string(), session_id: None, context: 0, window: 0 });
        }
        if p.contains("STEER_TOOL") || p.contains("STEER_LATE") || p.contains("STEER_NOW") {
            let now = p.contains("STEER_NOW");
            let text = if p.contains("STEER_TOOL") { "usa el rojo" } else if now { "para y usa Rust" } else { "y añade tests" };
            team.steer("worker-1", "", text, now).unwrap();
            if p.contains("STEER_TOOL") {
                let caller = team.agent_for_token(&spec.token).unwrap();
                let r = team.call_tool(&caller, "team_members", &json!({})).unwrap();
                let all = r["content"].to_string();
                assert!(all.contains("usa el rojo") && all.contains("while you were working"), "{all}");
                return Ok(TurnOutput { text: "hecho en rojo".into(), session_id: Some("s-steer".into()), context: 0, window: 0 });
            }
            return Ok(TurnOutput { text: "terminé lo de antes".into(), session_id: Some("s-steer".into()), context: 0, window: 0 });
        }
        if p.contains("TABLE_WORK") {
            let caller = team.agent_for_token(&spec.token).unwrap();
            let call = |name: &str, args: Value| team.call_tool(&caller, name, &args).unwrap();
            let r = call("table_create", json!({ "name": "Clientes", "columns": [{ "name": "Nombre" }, { "name": "Gasto", "kind": "number" }, { "name": "Activo", "kind": "bool" }] }));
            assert_eq!(r["isError"], false, "{r}");
            let r = call("table_insert", json!({ "table": "clientes", "rows": [{ "Nombre": "Ana", "Gasto": "120,5", "Activo": "sí" }, { "Nombre": "Luis", "Gasto": 80 }] }));
            assert_eq!(r["isError"], false, "{r}");
            let r = call("table_insert", json!({ "table": "Clientes", "rows": [{ "Ciudad": "Madrid" }] }));
            assert_eq!(r["isError"], true, "unknown columns are refused: {r}");
            let r = call("table_read", json!({ "table": "Clientes", "sort": "Gasto", "desc": true }));
            let text = r["content"][0]["text"].as_str().unwrap().to_string();
            assert!(text.contains("\"total\":2") && text.find("Ana").unwrap() < text.find("Luis").unwrap(), "{text}");
            return Ok(TurnOutput { text: "tabla lista".into(), session_id: None, context: 0, window: 0 });
        }
        if p.contains("SETUP_EXT") {
            let caller = team.agent_for_token(&spec.token).unwrap();
            let r = team.call_tool(&caller, "mcp_add", &json!({ "name": "gh", "command": "npx", "args": ["-y", "server-github"], "env": { "GITHUB_TOKEN": "s3cret" }, "reason": "issues" })).unwrap();
            assert_eq!(r["isError"], false, "{r}");
            let r = team.call_tool(&caller, "mcp_add", &json!({ "name": "prohibido", "url": "https://x.example/mcp" })).unwrap();
            assert_eq!(r["isError"], true, "{r}");
            let r = team.call_tool(&caller, "skill_save", &json!({ "name": "informes", "description": "Cuando pidan un informe", "instructions": "1. Reúne datos" })).unwrap();
            assert_eq!(r["isError"], false, "{r}");
            return Ok(TurnOutput { text: "listo".into(), session_id: None, context: 0, window: 0 });
        }
        if p.contains("CTX_USE") {
            return Ok(TurnOutput { text: "ok".into(), session_id: Some("s-ctx".into()), context: 50_000, window: 0 });
        }
        if p.contains("FENCE_VIEW") {
            let text = "Aquí tienes:
```maquina-view Ventas
<h1>Ventas</h1><script>1</script>
```
Listo.";
            return Ok(TurnOutput { text: text.into(), session_id: None, context: 0, window: 0 });
        }
        if p.contains("TOOL_VIEW") {
            let caller = team.agent_for_token(&spec.token).unwrap();
            let r = team.call_tool(&caller, "show_view", &json!({ "html": "<html><head><title>Mapa</title></head><body>m</body></html>" })).unwrap();
            assert_eq!(r["isError"], false, "{r}");
            let r = team.call_tool(&caller, "show_view", &json!({ "title": "x" })).unwrap();
            assert_eq!(r["isError"], true, "{r}");
            return Ok(TurnOutput { text: "Mira la vista".into(), session_id: None, context: 0, window: 0 });
        }
        if p.contains("MARKET_CARD") {
            let caller=team.agent_for_token(&spec.token).unwrap();
            let quote:crate::market_data::MarketQuote=serde_json::from_value(json!({
                "symbol":"AAPL","name":"Apple Inc.","kind":"equity","currency":"USD","price":101.0,
                "change":1.0,"changePercent":1.0,"changePeriod":"session","previousClose":100.0,"high":103.0,"low":99.0,"volume":5000.0,
                "exchange":"NasdaqGS","marketState":"closed","quotedAt":1700000100000u64,"fetchedAt":1700000200000u64,
                "source":"Yahoo Finance","sourceUrl":"https://finance.yahoo.com/quote/AAPL/","unit":null,"points":[{"at":1700000100000u64,"value":101.0}]
            })).unwrap();
            for _ in 0..2 {let summary=team.queue_market_quote(&caller,quote.clone()).unwrap();assert!(!summary.contains("points"));}
            return Ok(TurnOutput{text:"Cotización consultada".into(),session_id:None,context:0,window:0});
        }
        if p.contains("FAIL") {
            return Err("boom".into());
        }
        Ok(TurnOutput { text: format!("hecho: {}", p.lines().last().unwrap_or("")), session_id: Some(format!("s-{}", spec.profile.id)), context: 0, window: 0 })
    }
}

struct Harness {
    team: Arc<Team>,
    runner: Arc<FakeRunner>,
    events: Arc<StdMutex<Vec<(String, Value)>>>,
    root: std::path::PathBuf,
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn harness() -> Harness {
    harness_with_hook(|_, _, _| {})
}

#[test]
fn marketplace_catalog_profiles_and_full_engineering_bundle_are_native_compatible() {
    let h = harness();
    let catalog: Value = serde_json::from_str(include_str!("../../../public/marketplace/catalog.json")).unwrap();
    for entry in catalog["entries"].as_array().unwrap().iter().filter(|v| v["kind"] == "agent") {
        let saved = h.team.save(Profile {
            name: entry["name"].as_str().unwrap().into(),
            title: entry["title"].as_str().unwrap().into(),
            description: entry["description"].as_str().unwrap().into(),
            instructions: entry["instructions"].as_str().unwrap().into(),
            cli: "codex".into(),
            avatar: Some(entry["avatar"].clone()),
            ..Profile::default()
        });
        assert!(saved.is_ok(), "{}: {:?}", entry["slug"], saved.err());
    }
    let bundle: Value = serde_json::from_str(include_str!("../../../public/marketplace/bundles/engineering-toolkit.json")).unwrap();
    let files = bundle["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().to_string(), f["content"].as_str().unwrap().to_string())).collect();
    h.team.marketplace_package("worker-1", "engineering-toolkit", Some(files)).unwrap();
    assert_eq!(h.team.skills("worker-1").len(), 53);
    let skill = h.team.skills("worker-1").into_iter().find(|s| s.name == "engineering-root-cause").unwrap();
    assert!(skill.instructions.contains("Maquina"));
    assert!(h.root.join("worker-1/workspace/.claude/skills/engineering-toolkit/NOTICE.md").is_file());
    let duplicate = h.team.duplicate("worker-1").unwrap();
    assert!(h.root.join(&duplicate.profile.id).join("workspace/.claude/skills/engineering-toolkit/NOTICE.md").is_file(), "duplicating a marketplace bot must retain package references and licenses");
    h.team.marketplace_package("worker-1", "engineering-toolkit", None).unwrap();
    assert!(h.team.skills("worker-1").is_empty());
}

#[test]
fn marketplace_probe_performs_a_real_stdio_handshake_without_a_provider_account() {
    let h = harness();
    let script = h.root.join("probe-server.cjs");
    std::fs::write(&script, r#"
const readline=require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
  const msg=JSON.parse(line);
  if(msg.method==='initialize') console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}}));
  if(msg.method==='tools/list') console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{tools:[{name:'first',inputSchema:{type:'object'}},{name:'second',inputSchema:{type:'object'}}]}}));
});
"#).unwrap();
    h.team.mcp_save("worker-1", extensions::McpServer { name: "probe-fixture".into(), command: "node".into(), args: vec![script.to_string_lossy().into_owned()], enabled: true, ..Default::default() }, Default::default()).unwrap();
    assert_eq!(h.team.marketplace_probe("worker-1", "probe-fixture").unwrap(), 2);
    h.team.mcp_toggle("worker-1", "probe-fixture", false).unwrap();
    assert!(h.team.marketplace_probe("worker-1", "probe-fixture").is_err());
}

fn harness_with_hook(hook: impl Fn(&str, &Value, &Arc<Team>) + Send + Sync + 'static) -> Harness {
    let root = std::env::temp_dir().join(format!("maquina-team-{}", uuid::Uuid::new_v4().simple()));
    let events = Arc::new(StdMutex::new(vec![]));
    let ev = events.clone();
    let weak = Arc::new(StdMutex::new(std::sync::Weak::<Team>::new()));
    let target = weak.clone();
    let emit: Emit = Arc::new(move |name, payload| {
        ev.lock().unwrap().push((name.to_string(), payload.clone()));
        let team = target.lock().unwrap().upgrade();
        if let Some(team) = team {
            hook(name, &payload, &team);
        }
    });
    let runner = Arc::new(FakeRunner {
        team: StdMutex::new(None),
        prompts: StdMutex::new(vec![]),
        handoffs: StdMutex::new(vec![]),
        tokens: StdMutex::new(vec![]),
        running: StdMutex::new((0, 0)),
    });
    // the team starts empty now; these tests use a coordinator bot with the Director's id
    seed_director(&root);
    let team = Team::new(Paths::new(root.clone()), runner.clone(), emit, Arc::new(|| Ok(1)));
    *weak.lock().unwrap() = Arc::downgrade(&team);
    *runner.team.lock().unwrap() = Some(Arc::downgrade(&team));
    team.save(Profile { id: "worker-1".into(), name: "Worker".into(), title: "Hace cosas".into(), ..Profile::default() }).unwrap();
    Harness { team, runner, events, root }
}

#[test]
fn regression_stop_before_job_setup_is_not_lost() {
    let h = harness_with_hook(|event, payload, team| {
        if event == "team-message" && payload["kind"] == "in" {
            team.stop("worker-1", None);
        }
    });
    h.team.send_user("worker-1", "cancelar antes de arrancar", None).unwrap();
    wait_until("cancelled turn finished", || idle(&h.team));
    assert!(h.runner.prompts.lock().unwrap().is_empty(), "a cancelled job must not invoke the runner");
    assert_eq!(h.team.messages("worker-1", "", None).last().unwrap().kind, MsgKind::Error);
}

#[test]
fn regression_a_request_can_be_answered_as_soon_as_it_is_emitted() {
    let answer = Arc::new(StdMutex::new(None));
    let result = answer.clone();
    let h = harness_with_hook(move |event, payload, team| {
        if event == "team-request" {
            *result.lock().unwrap() = Some(team.answer(payload["id"].as_str().unwrap(), json!({ "text": "Azul" })));
        }
    });
    h.team.send_user("worker-1", "ASK", None).unwrap();
    wait_until("request emitted", || answer.lock().unwrap().is_some());
    let result = answer.lock().unwrap().take().unwrap();
    if result.is_err() {
        // Clean up the old implementation's blocked runner before reporting the regression.
        wait_until("pending request registered", || !h.team.requests().is_empty());
        h.team.stop("worker-1", None);
    }
    wait_until("question answered", || idle(&h.team));
    assert!(result.is_ok(), "the UI received a request that the backend cannot answer: {result:?}");
    assert!(h.team.requests().is_empty());
    assert!(h.team.messages("worker-1", "", None).last().unwrap().text.contains("Azul"));
}

#[test]
fn regression_stopped_success_does_not_continue_a_routine_flow() {
    let h = harness_with_hook(|event, _, team| {
        if event == "team-progress" {
            team.stop("worker-1", None);
        }
    });
    let r = h.team.routine_save(Routine {
        owner: "worker-1".into(), name: "Cancelada".into(), instruction: "revisa".into(),
        schedule: Schedule::Manual, then: vec![DIRECTOR_ID.into()], ..Routine::default()
    }).unwrap().routine;
    h.team.routine_fire(&r.id, "test").unwrap();
    wait_until("stopped routine finished", || idle(&h.team));
    assert_eq!(last_run(&h, &r.id).status, "interrupted");
    assert!(h.team.messages(DIRECTOR_ID, "", None).is_empty(), "stopping must not dispatch the next bot");
    assert_eq!(h.team.messages("worker-1", "", None).last().unwrap().kind, MsgKind::Error);
}

#[test]
fn regression_channel_routine_reserves_run_before_posting() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let attempted = Arc::new(AtomicBool::new(false));
    let rejected = Arc::new(AtomicBool::new(false));
    let (a, r) = (attempted.clone(), rejected.clone());
    let h = harness_with_hook(move |event, payload, team| {
        if event == "team-channel-message" {
            if let Some(id) = payload["author"].as_str().and_then(|s| s.strip_prefix("routine:")) {
                if !a.swap(true, Ordering::SeqCst) {
                    r.store(team.routine_fire(id, "test").is_err(), Ordering::SeqCst);
                }
            }
        }
    });
    let c = h.team.channel_save(channels::Channel {
        name: "Rutinas".into(), members: vec!["worker-1".into()], ..channels::Channel::default()
    }).unwrap().channel;
    let r = h.team.routine_save(Routine {
        owner_kind: "channel".into(), owner: c.id.clone(), name: "Avisar".into(),
        instruction: "hola".into(), schedule: Schedule::Manual, ..Routine::default()
    }).unwrap().routine;
    h.team.routine_fire(&r.id, "test").unwrap();
    wait_until("channel done", || idle(&h.team));
    assert!(attempted.load(Ordering::SeqCst));
    assert!(rejected.load(Ordering::SeqCst), "an overlapping trigger must see the reserved run");
    assert_eq!(h.team.routine_runs(&r.id).len(), 1);
    assert_eq!(h.team.channel_messages(&c.id, None).iter().filter(|m| m.author.starts_with("routine:")).count(), 1);
}

fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
    let start = Instant::now();
    while !f() {
        assert!(start.elapsed() < Duration::from_secs(5), "timed out waiting for: {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn idle(team: &Team) -> bool {
    !team.busy()
}

#[test]
fn changing_provider_during_a_turn_does_not_restore_the_old_session() {
    let h = harness();
    h.team.send_user("worker-1", "SWITCH_RUNTIME_DURING_TURN", None).unwrap();
    wait_until("provider switch finished", || idle(&h.team));
    let agents = h.team.list();
    let worker = agents.iter().find(|a| a.profile.id == "worker-1").unwrap();
    assert_eq!(worker.profile.cli, "codex");
    assert_eq!(worker.profile.session_id, None);
}

/// A coordinator bot with the Director's id, made the way older versions made it by themselves
fn seed_director(root: &std::path::Path) {
    let paths = Paths::new(root.to_path_buf());
    let mut profiles = paths.load_profiles();
    if !profiles.iter().any(|p| p.id == DIRECTOR_ID) {
        profiles.insert(0, Profile::director());
        paths.save_profiles(&profiles).unwrap();
    }
}

#[test]
fn a_new_team_starts_empty() {
    let root = std::env::temp_dir().join(format!("maquina-team-empty-{}", uuid::Uuid::new_v4().simple()));
    let team = Team::new(Paths::new(root.clone()), Arc::new(super::runner::CliRunner), Arc::new(|_, _| {}), Arc::new(|| Ok(1)));
    assert!(team.list().is_empty(), "no built-in bot");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn the_director_can_be_deleted_like_any_bot() {
    let h = harness();
    assert_eq!(h.team.list()[0].profile.id, DIRECTOR_ID);
    h.team.delete(DIRECTOR_ID).unwrap();
    assert!(!h.team.list().iter().any(|a| a.profile.id == DIRECTOR_ID));
    assert!(h.team.agent_for_token("nope").is_none());
}

#[test]
fn the_built_in_director_is_retired_once_and_its_folder_kept() {
    let root = std::env::temp_dir().join(format!("maquina-team-retire-{}", uuid::Uuid::new_v4().simple()));
    seed_director(&root);
    let paths = Paths::new(root.clone());
    paths.save_profiles(&[Profile::director(), Profile { id: "mine-1".into(), name: "Mío".into(), ..Profile::default() }]).unwrap();
    paths.ensure_dirs(DIRECTOR_ID).unwrap();
    std::fs::write(paths.state(DIRECTOR_ID).join("messages.jsonl"), "{}
").unwrap();

    super::store::retire_builtin_director(&paths);
    let left: Vec<String> = paths.load_profiles().into_iter().map(|p| p.id).collect();
    assert_eq!(left, vec!["mine-1".to_string()], "only the user's own bots stay");
    assert!(!root.join(DIRECTOR_ID).exists());
    let kept = std::fs::read_dir(root.join(".removed")).unwrap().count();
    assert_eq!(kept, 1, "the Director's folder is kept aside, not deleted");

    // a Director the user makes later (same id) is never taken away again
    paths.save_profiles(&[Profile::director()]).unwrap();
    super::store::retire_builtin_director(&paths);
    assert_eq!(paths.load_profiles().len(), 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_user_message_runs_one_turn_and_keeps_the_session() {
    let h = harness();
    h.team.send_user("worker-1", "hola", None).unwrap();
    wait_until("turn done", || idle(&h.team));
    let log = h.team.messages("worker-1", "", None);
    assert_eq!(log.iter().map(|m| m.kind).collect::<Vec<_>>(), vec![MsgKind::In, MsgKind::Out]);
    assert_eq!(log[1].text, "hecho: hola");
    assert_eq!(log[1].to, "user");
    let saved = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap();
    assert_eq!(saved.profile.session_id.as_deref(), Some("s-worker-1"));
    // the instruction file was written for the CLI
    let brief = std::fs::read_to_string(h.team.paths.workspace("worker-1").join("CLAUDE.md")).unwrap();
    assert!(brief.contains("Worker") && brief.contains("`director` **Director**"));
    assert!(h.events.lock().unwrap().iter().any(|(n, v)| n == "team-progress" && v["text"] == "pensando"));
}

#[test]
fn delegation_delivers_the_reply_back_to_the_sender() {
    let h = harness();
    h.team.send_user(DIRECTOR_ID, "DELEGATE", None).unwrap();
    wait_until("chain done", || idle(&h.team) && h.team.messages(DIRECTOR_ID, "", None).len() >= 5);

    let worker = h.team.messages("worker-1", "", None);
    assert_eq!(worker[0].from, DIRECTOR_ID);
    assert!(worker[0].expects_reply);
    assert_eq!(worker[0].depth, 1);
    assert_eq!(worker[1].kind, MsgKind::Out);

    // director: user msg, sent to worker, own answer, worker's reply, answer to that reply. The worker may answer
    // before the director's first turn is logged, so only the first two lines have a fixed order.
    let dir = h.team.messages(DIRECTOR_ID, "", None);
    let kinds: Vec<_> = dir.iter().map(|m| (m.kind, m.from.as_str())).collect();
    assert_eq!(&kinds[..2], &[(MsgKind::In, "user"), (MsgKind::Sent, DIRECTOR_ID)]);
    assert_eq!(kinds.iter().filter(|k| **k == (MsgKind::Out, DIRECTOR_ID)).count(), 2, "{kinds:?}");
    let reply = dir.iter().find(|m| m.kind == MsgKind::In && m.from == "worker-1").expect("worker's reply");
    assert_eq!(reply.text, "hecho: haz la parte A");
    assert!(reply.reply_to.is_some());
    assert_eq!(dir.last().unwrap().kind, MsgKind::Out);
    // the director saw who answered
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.iter().any(|(a, p)| a == DIRECTOR_ID && p.contains("reply from teammate Worker (`worker-1`)")));
    assert!(prompts.iter().any(|(a, p)| a == "worker-1" && p.contains("your final answer this turn is sent back")));
}

#[test]
fn a_failed_turn_is_logged_and_reported_to_the_waiting_sender() {
    let h = harness();
    let r = h.team.call_tool(DIRECTOR_ID, "team_send", &json!({ "to": "Worker", "text": "FAIL" })).unwrap();
    assert_eq!(r["isError"], false, "names work as well as ids");
    wait_until("failure handled", || idle(&h.team) && h.team.messages(DIRECTOR_ID, "", None).len() >= 3);
    assert_eq!(h.team.messages("worker-1", "", None)[1].kind, MsgKind::Error);
    let dir = h.team.messages(DIRECTOR_ID, "", None);
    assert!(dir.iter().any(|m| m.kind == MsgKind::In && m.text.contains("No pude terminar tu encargo: boom")));
}

#[test]
fn team_send_rejects_unknown_targets_self_and_runaway_chains() {
    let h = harness();
    assert_eq!(h.team.call_tool(DIRECTOR_ID, "team_send", &json!({ "to": "nadie", "text": "x" })).unwrap()["isError"], true);
    assert_eq!(h.team.call_tool(DIRECTOR_ID, "team_send", &json!({ "to": DIRECTOR_ID, "text": "x" })).unwrap()["isError"], true);
    assert_eq!(h.team.call_tool(DIRECTOR_ID, "team_send", &json!({ "to": "worker-1", "text": "  " })).unwrap()["isError"], true);
    {
        let mut d = h.team.data.lock();
        let mut deep = Message::new(DIRECTOR_ID, "worker-1", DIRECTOR_ID, MsgKind::In, "x");
        deep.depth = MAX_DEPTH;
        d.working.insert(lane(DIRECTOR_ID, ""), deep);
    }
    let r = h.team.call_tool(DIRECTOR_ID, "team_send", &json!({ "to": "worker-1", "text": "otra vez" })).unwrap();
    assert_eq!(r["isError"], true);
    h.team.data.lock().working.clear();
    assert!(h.team.call_tool(DIRECTOR_ID, "not_a_team_tool", &json!({})).is_none());
}

#[test]
fn user_ask_waits_for_the_answer() {
    let h = harness();
    h.team.send_user("worker-1", "ASK", None).unwrap();
    wait_until("question open", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    assert_eq!((req.kind, req.agent_id.as_str(), req.options.len()), ("ask", "worker-1", 2));
    assert_eq!(h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().status, "waiting");
    h.team.answer(&req.id, json!({ "text": "Azul" })).unwrap();
    wait_until("turn done", || idle(&h.team));
    assert_eq!(h.team.messages("worker-1", "", None)[1].text, "El usuario respondió: Azul");
    assert!(h.team.answer(&req.id, json!({})).is_err(), "answered requests are closed");
}

#[test]
fn stopping_cancels_open_questions() {
    let h = harness();
    h.team.send_user("worker-1", "ASK", None).unwrap();
    wait_until("question open", || !h.team.requests().is_empty());
    h.team.stop("worker-1", None);
    wait_until("turn done", || idle(&h.team));
    assert!(h.team.requests().is_empty());
    // The fake CLI returns normally, but Stop must still win over its late answer.
    let log = h.team.messages("worker-1", "", None);
    assert!(log.iter().any(|m| m.kind == MsgKind::Error && m.text == "Detenido por el usuario"), "{log:?}");
    assert!(!log.iter().any(|m| m.kind == MsgKind::Out), "{log:?}");
}

#[test]
fn permission_check_asks_and_can_allow_always() {
    let h = harness();
    let team = h.team.clone();
    let call = move || team.call_tool("worker-1", "permission_check", &json!({ "tool_name": "Bash", "input": { "command": "ls" } })).unwrap();
    let c1 = call.clone();
    let t = std::thread::spawn(move || c1());
    wait_until("approval open", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    assert_eq!((req.kind, req.tool.as_deref()), ("approve", Some("Bash")));
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    let r: Value = serde_json::from_str(t.join().unwrap()["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(r["behavior"], "allow");
    assert_eq!(r["updatedInput"]["command"], "ls");
    // remembered: no second question
    let again: Value = serde_json::from_str(call()["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(again["behavior"], "allow");

    let team = h.team.clone();
    let t = std::thread::spawn(move || team.call_tool("worker-1", "permission_check", &json!({ "tool_name": "Write", "input": {} })).unwrap());
    wait_until("second approval", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    h.team.answer(&req.id, json!({ "allow": false })).unwrap();
    let r: Value = serde_json::from_str(t.join().unwrap()["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(r["behavior"], "deny");
}

#[test]
fn manual_memories_persist_and_reach_the_next_turn() {
    let h = harness();
    let memory = h.team.remember("worker-1", "  Prefiere respuestas breves\ncon ejemplos  ").unwrap();
    assert_eq!(memory.text, "Prefiere respuestas breves\ncon ejemplos");
    assert!(memory.at > 0);
    assert_eq!(h.team.paths.memories("worker-1"), vec![memory.clone()]);
    assert!(h.team.memories(DIRECTOR_ID).is_empty());

    let reopened = Team::new(Paths::new(h.root.clone()), h.runner.clone(), Arc::new(|_, _| {}), Arc::new(|| Ok(1)));
    assert_eq!(reopened.memories("worker-1"), vec![memory.clone()]);
    h.team.send_user("worker-1", "hola", None).unwrap();
    wait_until("manual memory read by the bot", || idle(&h.team));
    let instructions = std::fs::read_to_string(h.team.paths.workspace("worker-1").join("AGENTS.md")).unwrap();
    for line in memory.text.lines() {
        assert!(instructions.contains(line), "The next turn is missing {line}");
    }
    h.team.forget("worker-1", &memory.id).unwrap();
    assert!(h.team.paths.memories("worker-1").is_empty());
}

#[test]
fn manual_memories_validate_and_share_duplicates_with_the_bot() {
    let h = harness();
    assert!(h.team.remember("worker-1", " \n\t ").is_err());
    assert!(h.team.remember("worker-1", &"a".repeat(2001)).is_err());
    assert!(h.team.remember("unknown-bot", "no guardar").is_err());
    assert!(h.team.remember("../outside", "no guardar").is_err());
    assert!(h.team.memories("worker-1").is_empty());
    let memory = h.team.remember("worker-1", "Usa pnpm").unwrap();
    let same = h.team.remember("worker-1", " usa PNPM ").unwrap();
    assert_eq!(same, memory);
    let tool = h.team.call_tool("worker-1", "memory_save", &json!({ "text": "Usa pnpm" })).unwrap();
    assert!(tool["content"][0]["text"].as_str().unwrap().starts_with("Ya estaba"));
    assert_eq!(h.team.memories("worker-1").len(), 1);

    let full = (0..300).map(|i| store::Memory { id: i.to_string(), text: format!("Dato {i}"), at: 1 }).collect::<Vec<_>>();
    h.team.paths.save_memories("worker-1", &full).unwrap();
    assert!(h.team.remember("worker-1", "Un dato más").is_err());
    assert_eq!(h.team.remember("worker-1", "Dato 0").unwrap().id, "0");
    assert_eq!(h.team.memories("worker-1").len(), 300);
}

#[test]
fn manual_memories_do_not_overwrite_parallel_saves() {
    let h = harness();
    let workers = (0..12).map(|i| {
        let team = h.team.clone();
        std::thread::spawn(move || team.remember("worker-1", &format!("Dato {i}")))
    }).collect::<Vec<_>>();
    for worker in workers {
        worker.join().unwrap().unwrap();
    }
    assert_eq!(h.team.memories("worker-1").len(), 12);
}

#[test]
fn memories_save_search_and_forget() {
    let h = harness();
    let saved = h.team.call_tool("worker-1", "memory_save", &json!({ "text": "Usa pnpm en Maquina" })).unwrap();
    let id = saved["content"][0]["text"].as_str().unwrap().split(['[', ']']).nth(1).unwrap().to_string();
    let dup = h.team.call_tool("worker-1", "memory_save", &json!({ "text": "usa PNPM en maquina" })).unwrap();
    assert!(dup["content"][0]["text"].as_str().unwrap().starts_with("Ya estaba"));
    let found = h.team.call_tool("worker-1", "memory_search", &json!({ "query": "PNPM maquina" })).unwrap();
    assert!(found["content"][0]["text"].as_str().unwrap().contains(&id));
    let none = h.team.call_tool("worker-1", "memory_search", &json!({ "query": "yarn" })).unwrap();
    assert_eq!(none["content"][0]["text"], "Nada guardado coincide");
    // other agents do not see it
    assert!(h.team.memories(DIRECTOR_ID).is_empty());
    assert_eq!(h.team.call_tool("worker-1", "memory_forget", &json!({ "id": id })).unwrap()["isError"], false);
    assert!(h.team.memories("worker-1").is_empty());
}

/// Routes MCP calls from real CLIs to a team, with no terminals.
struct TeamHost(Arc<Team>);

impl crate::mcp::Host for TeamHost {
    fn terminals(&self) -> Vec<(String, String, String, String, bool)> {
        vec![]
    }
    fn read_terminal(&self, _id: &str) -> Option<String> {
        None
    }
    fn write_terminal(&self, _id: &str, _data: &str) -> Result<(), String> {
        Err("sin terminales".into())
    }
    fn ui_action(&self, _action: Value) {}
    fn agent_for_token(&self, token: &str) -> Option<String> {
        self.0.agent_for_token(token)
    }
    fn team_tool(&self, agent: &str, name: &str, args: &Value) -> Option<Value> {
        self.0.call_tool(agent, name, args)
    }
}

/// Real Claude Code (signed in) delegating through the real MCP server. Run with `cargo test -- --ignored real_claude`.
#[test]
#[ignore]
fn real_claude_director_delegates_and_gets_the_reply() {
    let root = std::env::temp_dir().join(format!("maquina-team-e2e-{}", uuid::Uuid::new_v4().simple()));
    let port = Arc::new(StdMutex::new(0u16));
    let port_fn = port.clone();
    let emit: Emit = Arc::new(|name, payload| {
        if name == "team-progress" || name == "team-message" {
            println!("[{name}] {payload}");
        }
    });
    seed_director(&root);
    let team = Team::new(Paths::new(root.clone()), Arc::new(super::runner::CliRunner), emit, Arc::new(move || Ok(*port_fn.lock().unwrap())));
    *port.lock().unwrap() = crate::mcp::serve_for_tests(Arc::new(TeamHost(team.clone())));
    let mut director = team.list().remove(0).profile;
    director.model = "haiku".into();
    team.save(director).unwrap();
    team.save(Profile { id: "worker-1".into(), name: "Worker".into(), title: "Responde preguntas cortas".into(), model: "haiku".into(), ..Profile::default() })
        .unwrap();

    team.send_user(DIRECTOR_ID, "Pídele a Worker (worker-1) con team_send que conteste solo con la palabra PLATANO. Cuando llegue su respuesta, dime exactamente qué contestó.", None).unwrap();
    let start = Instant::now();
    loop {
        let log = team.messages(DIRECTOR_ID, "", None);
        let replied = log.iter().any(|m| m.kind == MsgKind::In && m.from == "worker-1");
        if replied && !team.busy() {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(300), "no terminó: {log:#?}");
        std::thread::sleep(Duration::from_millis(500));
    }
    let log = team.messages(DIRECTOR_ID, "", None);
    for m in &log {
        println!("{:?} {} -> {}: {}", m.kind, m.from, m.to, m.text);
    }
    assert!(log.iter().any(|m| m.kind == MsgKind::Sent && m.to == "worker-1"));
    let last = log.last().unwrap();
    assert!(last.kind == MsgKind::Out && last.to == "user" && last.text.to_uppercase().contains("PLATANO"), "{last:?}");
    assert!(team.list().iter().all(|a| a.profile.session_id.is_some()), "both kept a session");
    let _ = std::fs::remove_dir_all(root);
}

/// Real Claude Code asking for a shell command: the approval must reach the user through permission_check.
#[test]
#[ignore]
fn real_claude_asks_before_running_a_command() {
    let root = std::env::temp_dir().join(format!("maquina-team-e2e-{}", uuid::Uuid::new_v4().simple()));
    let port = Arc::new(StdMutex::new(0u16));
    let port_fn = port.clone();
    seed_director(&root);
    let team = Team::new(Paths::new(root.clone()), Arc::new(super::runner::CliRunner), Arc::new(|_, _| {}), Arc::new(move || Ok(*port_fn.lock().unwrap())));
    *port.lock().unwrap() = crate::mcp::serve_for_tests(Arc::new(TeamHost(team.clone())));
    team.save(Profile { id: "worker-1".into(), name: "Worker".into(), model: "haiku".into(), ..Profile::default() }).unwrap();
    // `echo` counts as harmless and runs without asking; running node does not
    team.send_user("worker-1", "Ejecuta exactamente este comando con Bash: node -e \"console.log('maquina-ok')\" y dime su salida exacta.", None).unwrap();

    let start = Instant::now();
    let mut approved = vec![];
    while team.busy() || approved.is_empty() {
        for r in team.requests() {
            println!("request: {} {:?} {:?}", r.kind, r.tool, r.input);
            approved.push(r.tool.clone().unwrap_or_default());
            team.answer(&r.id, json!({ "allow": true })).unwrap();
        }
        assert!(start.elapsed() < Duration::from_secs(300), "no terminó");
        std::thread::sleep(Duration::from_millis(300));
    }
    let log = team.messages("worker-1", "", None);
    println!("{:#?}", log.last());
    assert!(approved.iter().any(|t| t == "Bash" || t == "PowerShell"), "{approved:?}");
    assert!(log.last().unwrap().text.contains("maquina-ok"));
    let _ = std::fs::remove_dir_all(root);
}

/// A real ACP agent end to end: process, session, prompt, answer, and the session resumed by the next turn. The
/// program comes from `MAQUINA_ACP_CMD` (default `opencode acp`). Run with `cargo test -- --ignored real_acp`.
#[test]
#[ignore]
fn real_acp_agent_answers_and_resumes_its_session() {
    let root = std::env::temp_dir().join(format!("maquina-acp-e2e-{}", uuid::Uuid::new_v4().simple()));
    let port = Arc::new(StdMutex::new(0u16));
    let port_fn = port.clone();
    let emit: Emit = Arc::new(|name, payload| {
        if name == "team-progress" {
            println!("[{name}] {payload}");
        }
    });
    seed_director(&root);
    let team = Team::new(Paths::new(root.clone()), Arc::new(super::runner::CliRunner), emit, Arc::new(move || Ok(*port_fn.lock().unwrap())));
    *port.lock().unwrap() = crate::mcp::serve_for_tests(Arc::new(TeamHost(team.clone())));
    let command = std::env::var("MAQUINA_ACP_CMD").unwrap_or_else(|_| "opencode acp".into());
    let model = std::env::var("MAQUINA_ACP_MODEL").unwrap_or_else(|_| "default".into());
    team.save(Profile { id: "acp-1".into(), name: "Acp".into(), cli: "acp".into(), custom_command: command, model, permission: "full".into(), ..Profile::default() }).unwrap();

    let ask = |text: &str| {
        team.send_user("acp-1", text, None).unwrap();
        let start = Instant::now();
        loop {
            let log = team.messages("acp-1", "", None);
            if !team.busy() && log.last().map(|m| m.kind != MsgKind::In).unwrap_or(false) {
                return log.last().unwrap().clone();
            }
            assert!(start.elapsed() < Duration::from_secs(300), "no terminó: {log:#?}");
            std::thread::sleep(Duration::from_millis(300));
        }
    };
    let first = ask("Responde solo con la palabra PLATANO, sin nada más.");
    println!("{:?}: {}", first.kind, first.text);
    assert_eq!(first.kind, MsgKind::Out, "{}", first.text);
    assert!(first.text.to_uppercase().contains("PLATANO"));
    let session = team.list().into_iter().find(|a| a.profile.id == "acp-1").unwrap().profile.session_id;
    assert!(session.is_some(), "the ACP session was kept");
    let second = ask("¿Qué palabra me dijiste antes? Responde solo con ella.");
    println!("{:?}: {}", second.kind, second.text);
    assert!(second.text.to_uppercase().contains("PLATANO"), "the next turn resumed the session (or got the handoff)");
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn a_turn_token_names_its_thread_and_dies_with_the_turn() {
    let h = harness();
    h.team.send_user("worker-1", "hola", None).unwrap();
    wait_until("turn done", || idle(&h.team));
    let (token, caller) = h.runner.tokens.lock().unwrap()[0].clone();
    assert_eq!(caller.as_deref(), Some("worker-1/main"));
    assert!(h.team.agent_for_token(&token).is_none());
    h.team.delete("worker-1").unwrap();
    assert!(!h.team.paths.workspace("worker-1").exists());
    assert_eq!(h.team.list().len(), 1);
}

fn add_helper(h: &Harness) {
    h.team.save(Profile { id: "helper-2".into(), name: "Helper".into(), title: "Revisa".into(), ..Profile::default() }).unwrap();
}

#[test]
fn side_threads_run_beside_the_main_chat_and_keep_their_own_session() {
    let h = harness();
    h.team.send_user("worker-1", "SLOW principal", None).unwrap();
    let a = h.team.send_user("worker-1", "SLOW hilo uno", Some("new")).unwrap();
    let b = h.team.send_user("worker-1", "SLOW hilo dos", Some("new")).unwrap();
    assert!(!a.thread.is_empty() && a.thread != b.thread);
    wait_until("all done", || idle(&h.team));
    assert_eq!(h.runner.running.lock().unwrap().1, 3, "three lanes ran at once");
    let threads = h.team.threads(Some("worker-1"));
    assert_eq!(threads.len(), 2);
    assert_eq!(threads[0].thread.title, "SLOW hilo uno");
    assert_eq!(h.team.messages("worker-1", &a.thread, None).iter().map(|m| m.kind).collect::<Vec<_>>(), vec![MsgKind::In, MsgKind::Out]);
    assert_eq!(h.team.messages("worker-1", "", None).len(), 2, "the main chat keeps only its own messages");
    // a second message in a thread resumes that thread's session, not the main one
    h.team.send_user("worker-1", "otra", Some(&a.thread)).unwrap();
    wait_until("done", || idle(&h.team));
    let saved = h.team.threads(Some("worker-1")).into_iter().find(|t| t.thread.id == a.thread).unwrap();
    assert_eq!(saved.thread.session_id.as_deref(), Some("s-worker-1"));
    assert!(saved.thread.last_reply_at > 0);
}

#[test]
fn the_task_limit_holds_extra_threads_in_the_queue() {
    let h = harness();
    let mut p = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    p.task_limit = 1;
    h.team.save(p).unwrap();
    h.team.send_user("worker-1", "SLOW uno", Some("new")).unwrap();
    h.team.send_user("worker-1", "SLOW dos", Some("new")).unwrap();
    wait_until("done", || idle(&h.team));
    assert_eq!(h.runner.running.lock().unwrap().1, 1);
}

#[test]
fn a_paused_queue_waits_and_its_messages_can_be_cancelled_or_moved() {
    let h = harness();
    h.team.set_paused("worker-1", true).unwrap();
    let a = h.team.send_user("worker-1", "primero", None).unwrap();
    let b = h.team.send_user("worker-1", "segundo", None).unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(h.team.queue("worker-1").len(), 2, "nothing starts while paused");
    assert!(h.team.messages("worker-1", "", None).is_empty(), "a queued message is not in the chat yet");
    // the queue is on disk
    assert_eq!(h.team.paths.queue("worker-1").len(), 2);
    h.team.queue_cancel("worker-1", &a.id).unwrap();
    let moved = h.team.queue_to_thread("worker-1", &b.id).unwrap();
    assert_eq!(moved.status, "queued");
    h.team.set_paused("worker-1", false).unwrap();
    wait_until("done", || idle(&h.team));
    assert!(h.team.messages("worker-1", "", None).is_empty());
    let log = h.team.messages("worker-1", &moved.thread.id, None);
    assert_eq!(log[1].text, "hecho: segundo");
    assert!(h.team.paths.queue("worker-1").is_empty());
}

#[test]
fn a_queue_left_on_disk_runs_after_a_restart() {
    let h = harness();
    h.team.set_paused("worker-1", true).unwrap();
    h.team.send_user("worker-1", "pendiente", None).unwrap();
    let team = Team::new(Paths::new(h.root.clone()), h.runner.clone(), Arc::new(|_, _| {}), Arc::new(|| Ok(1)));
    *h.runner.team.lock().unwrap() = Some(Arc::downgrade(&team));
    assert_eq!(team.queue("worker-1").len(), 1);
    team.set_paused("worker-1", false).unwrap();
    wait_until("done", || idle(&team));
    assert_eq!(team.messages("worker-1", "", None)[1].text, "hecho: pendiente");
}

#[test]
fn threads_rename_archive_restore_and_delete() {
    let h = harness();
    let m = h.team.send_user("worker-1", "algo", Some("new")).unwrap();
    wait_until("done", || idle(&h.team));
    h.team.rename_thread("worker-1", &m.thread, "Mi hilo").unwrap();
    h.team.archive_thread("worker-1", &m.thread, true).unwrap();
    let t = &h.team.threads(Some("worker-1"))[0];
    assert!(t.thread.archived && t.thread.title == "Mi hilo" && t.thread.title_source == "user");
    // a message to an archived thread brings it back
    h.team.send_user("worker-1", "más", Some(&m.thread)).unwrap();
    wait_until("done", || idle(&h.team));
    assert!(!h.team.threads(Some("worker-1"))[0].thread.archived);
    h.team.delete_thread("worker-1", &m.thread).unwrap();
    assert!(h.team.threads(Some("worker-1")).is_empty());
    assert!(h.team.messages("worker-1", &m.thread, None).is_empty());
}

#[test]
fn a_branch_copies_the_conversation_and_hands_it_to_its_first_turn() {
    let h = harness();
    h.team.send_user("worker-1", "uno", None).unwrap();
    wait_until("done", || idle(&h.team));
    h.team.send_user("worker-1", "dos", None).unwrap();
    wait_until("done", || idle(&h.team));
    let main = h.team.messages("worker-1", "", None);
    let first_answer = main.iter().find(|m| m.kind == MsgKind::Out).unwrap();
    assert!(h.team.branch_thread("worker-1", "", &main[0].id).is_err(), "only from an answer");
    let branch = h.team.branch_thread("worker-1", "", &first_answer.id).unwrap();
    assert_eq!(branch.thread.title, "uno");
    assert_eq!(branch.thread.branch.as_ref().unwrap().source_message, first_answer.id);
    assert_eq!(branch.thread.branch.as_ref().unwrap().copied, 2);
    let copy = h.team.messages("worker-1", &branch.thread.id, None);
    assert_eq!(copy.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), vec!["uno", "hecho: uno"]);
    h.team.send_user("worker-1", "tres", Some(&branch.thread.id)).unwrap();
    wait_until("done", || idle(&h.team));
    let (_, handoff) = h.runner.handoffs.lock().unwrap().last().cloned().unwrap();
    assert!(handoff.contains("User: uno") && handoff.contains("You: hecho: uno") && !handoff.contains("dos"), "{handoff}");
}

#[test]
fn an_agent_can_start_a_side_thread_of_its_own() {
    let h = harness();
    h.team.send_user("worker-1", "SPAWN_THREAD", None).unwrap();
    wait_until("done", || idle(&h.team) && h.team.threads(Some("worker-1")).iter().any(|t| t.thread.last_reply_at > 0));
    let t = &h.team.threads(Some("worker-1"))[0];
    assert_eq!((t.thread.title.as_str(), t.thread.started_by.as_str(), t.thread.title_source.as_str()), ("Investigar", "worker-1", "agent"));
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.iter().any(|(_, p)| p.starts_with("[Maquina · a side thread you started")));
}

fn channel(h: &Harness, lead: Option<&str>) -> String {
    add_helper(h);
    let c = h
        .team
        .channel_save(channels::Channel {
            name: "Producto".into(),
            purpose: "Lanzar la web".into(),
            members: vec!["worker-1".into(), "helper-2".into()],
            lead: lead.map(str::to_string),
            ..channels::Channel::default()
        })
        .unwrap();
    c.channel.id
}

fn wait_channel(h: &Harness, id: &str, n: usize) -> Vec<channels::ChannelMessage> {
    wait_until("channel replies", || idle(&h.team) && h.team.channel_messages(id, None).iter().filter(|m| m.kind == "message" && m.author != "user").count() >= n);
    h.team.channel_messages(id, None)
}

#[test]
fn a_mention_sends_a_channel_message_to_that_member_only() {
    let h = harness();
    let id = channel(&h, None);
    h.team.channel_send(&id, "@Helper revisa el logo", vec![], None, vec![]).unwrap();
    let log = wait_channel(&h, &id, 1);
    let reply = log.iter().find(|m| m.author == "helper-2").expect("helper answered");
    assert_eq!(reply.reply_to.as_deref(), Some(log[0].id.as_str()));
    assert!(!log.iter().any(|m| m.author == "worker-1"));
    let tasks = h.team.channel_tasks(&id);
    assert_eq!((tasks.len(), tasks[0].status.as_str()), (1, "done"));
    // the member's turn ran in its channel thread, with the channel's packet
    let prompts = h.runner.prompts.lock().unwrap();
    let (_, p) = prompts.iter().find(|(a, _)| a == "helper-2").unwrap();
    assert!(p.contains("channel \"Producto\"") && p.contains("Lanzar la web") && p.contains("@Helper revisa el logo"));
    assert!(h.team.messages("helper-2", "", None).is_empty(), "the member's own chat stays clean");
    assert_eq!(h.team.messages("helper-2", &store::channel_thread_id(&id), None).len(), 2);
}

#[test]
fn without_a_lead_an_unaddressed_message_waits_for_one() {
    let h = harness();
    let id = channel(&h, None);
    h.team.channel_send(&id, "¿quién se encarga?", vec![], None, vec![]).unwrap();
    let log = h.team.channel_messages(&id, None);
    assert!(log.iter().any(|m| m.kind == "note" && m.text.contains("no tiene líder")));
    assert!(h.team.channel_tasks(&id).is_empty());
    // choosing a lead routes the waiting request
    let mut c = h.team.channels()[0].channel.clone();
    c.lead = Some("worker-1".into());
    h.team.channel_save(c).unwrap();
    let log = wait_channel(&h, &id, 1);
    assert!(log.iter().any(|m| m.author == "helper-2" && m.kind == "message"), "{log:#?}");
}

#[test]
fn the_lead_routes_and_the_routing_shows() {
    let h = harness();
    let id = channel(&h, Some("worker-1"));
    h.team.channel_send(&id, "ROUTE_BOTH opinad del plan", vec![], None, vec![]).unwrap();
    let log = wait_channel(&h, &id, 2);
    assert!(log.iter().any(|m| m.kind == "note" && m.author == "worker-1" && m.text.contains("Helper")));
    assert_eq!(h.team.channel_tasks(&id).len(), 2);
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.iter().any(|(a, p)| a == "worker-1" && p.contains("Other members answer this same request on their own: Helper")));
}

#[test]
fn a_member_assigns_work_and_gets_the_answer_as_a_follow_up() {
    let h = harness();
    let id = channel(&h, None);
    h.team.channel_send(&id, "@Worker ASSIGN prepara el plan", vec![], None, vec![]).unwrap();
    let log = wait_channel(&h, &id, 4);
    let authors: Vec<&str> = log.iter().filter(|m| m.kind == "message").map(|m| m.author.as_str()).collect();
    // user, worker's assignment, worker's first answer, helper's answer, worker's follow-up answer
    assert_eq!(authors.iter().filter(|a| **a == "helper-2").count(), 1, "{authors:?}");
    assert!(authors.iter().filter(|a| **a == "worker-1").count() >= 3, "{authors:?}");
    let tasks = h.team.channel_tasks(&id);
    let child = tasks.iter().find(|t| t.owner == "helper-2").unwrap();
    assert_eq!(child.requester, "worker-1");
    assert!(child.parent.is_some());
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.iter().any(|(a, p)| a == "helper-2" && p.contains("Request from teammate Worker")));
    assert!(prompts.iter().any(|(a, p)| a == "worker-1" && p.contains("Answer from Helper")));
}

#[test]
fn a_stopped_channel_task_continues_or_is_reassigned() {
    let h = harness();
    let id = channel(&h, None);
    h.team.set_paused("helper-2", true).unwrap();
    h.team.channel_send(&id, "@Helper haz esto", vec![], None, vec![]).unwrap();
    let task = h.team.channel_tasks(&id)[0].clone();
    assert_eq!(task.status, "queued");
    h.team.channel_task_action(&id, &task.id, "stop", None).unwrap();
    assert_eq!(h.team.channel_tasks(&id)[0].status, "stopped");
    assert!(h.team.queue("helper-2").is_empty());
    h.team.channel_task_action(&id, &task.id, "reassign", Some("worker-1")).unwrap();
    let log = wait_channel(&h, &id, 1);
    assert!(log.iter().any(|m| m.author == "worker-1" && m.kind == "message"));
    assert!(log.iter().any(|m| m.kind == "note" && m.text.contains("reasignada")));
    assert_eq!(h.team.channel_tasks(&id)[0].status, "done");
    assert!(h.team.channel_task_action(&id, &task.id, "continue", None).is_err(), "a finished task does not continue");
}

#[test]
fn agents_post_to_channels_from_their_own_chat() {
    let h = harness();
    let id = channel(&h, None);
    let listed = h.team.call_tool("worker-1", "list_channels", &json!({})).unwrap();
    assert!(listed["content"][0]["text"].as_str().unwrap().contains("Producto"));
    let r = h.team.call_tool("worker-1", "send_to_channel", &json!({ "channel": "Producto", "text": "revisad el copy", "to": ["helper-2"] })).unwrap();
    assert_eq!(r["isError"], false, "{r}");
    let log = wait_channel(&h, &id, 2);
    assert_eq!(log[0].author, "worker-1");
    assert!(log.iter().any(|m| m.author == "helper-2"));
    let tasks = h.team.channel_tasks(&id);
    assert_eq!(tasks[0].requester, "worker-1");
}

#[test]
fn archiving_a_channel_stops_it_and_refuses_new_messages() {
    let h = harness();
    let id = channel(&h, None);
    h.team.set_paused("helper-2", true).unwrap();
    h.team.channel_send(&id, "@Helper algo", vec![], None, vec![]).unwrap();
    h.team.channel_archive(&id, true).unwrap();
    assert_eq!(h.team.channel_tasks(&id)[0].status, "stopped");
    assert!(h.team.channel_send(&id, "@Helper otra", vec![], None, vec![]).is_err());
    assert!(h.team.channel_delete(&id).is_ok());
    assert!(h.team.channels().is_empty());
}

use super::routines::{Routine, Schedule};

fn routine(h: &Harness, instruction: &str, run_in: &str) -> String {
    h.team
        .routine_save(Routine {
            owner: "worker-1".into(),
            name: "Resumen".into(),
            instruction: instruction.into(),
            schedule: Schedule::Interval { minutes: 30 },
            run_in: run_in.into(),
            ..Routine::default()
        })
        .unwrap()
        .routine
        .id
}

fn last_run(h: &Harness, id: &str) -> super::routines::RoutineRun {
    h.team.routine_runs(id).remove(0)
}

fn wait_run(h: &Harness, id: &str) -> super::routines::RoutineRun {
    wait_until("routine run ended", || idle(&h.team) && h.team.routine_runs(id).first().map(|r| !matches!(r.status.as_str(), "queued" | "running")).unwrap_or(false));
    last_run(h, id)
}

#[test]
fn a_due_routine_runs_in_the_chat_with_a_fresh_session() {
    let h = harness();
    let id = routine(&h, "resume el día", "chat");
    let next = h.team.routines(None)[0].routine.next_run.unwrap();
    h.team.routines_tick(next - 1);
    assert!(h.team.routine_runs(&id).is_empty(), "not due yet");
    h.team.routines_tick(next + 1);
    let run = wait_run(&h, &id);
    assert_eq!((run.status.as_str(), run.source.as_str(), run.thread.as_str()), ("succeeded", "schedule", ""));
    assert_eq!(run.summary, "hecho: resume el día");
    let log = h.team.messages("worker-1", "", None);
    assert_eq!(log[0].from, format!("routine:{id}"));
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.last().unwrap().1.starts_with("[Maquina · a run of your routine «Resumen»]"));
    drop(prompts);
    // the run's session is not kept as the chat's
    let p = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    assert_eq!(p.session_id, None);
    assert!(h.team.routines(None)[0].routine.next_run.unwrap() > next, "the schedule moved on");
}

#[test]
fn a_quiet_run_in_its_thread_stays_folded() {
    let h = harness();
    let id = routine(&h, "QUIET_RUN mira el correo", "thread");
    h.team.routine_fire(&id, "schedule").unwrap();
    let run = wait_run(&h, &id);
    assert_eq!(run.status, "quiet");
    let t = h.team.threads(Some("worker-1")).into_iter().find(|t| t.thread.routine_id.as_deref() == Some(id.as_str())).unwrap();
    assert_eq!(t.thread.title, "Resumen");
    assert_eq!(t.thread.last_reply_at, 0, "a quiet answer is not unread");
    assert_eq!(t.thread.session_id, None);
    let log = h.team.messages("worker-1", &t.thread.id, None);
    assert!(log.last().unwrap().quiet);
    // the same thread is used again; a test run is never quiet
    h.team.routine_fire(&id, "test").unwrap();
    let run = wait_run(&h, &id);
    assert_eq!((run.status.as_str(), run.thread.as_str()), ("succeeded", t.thread.id.as_str()));
    assert_eq!(h.team.threads(Some("worker-1")).len(), 1);
}

#[test]
fn a_run_can_report_failure_and_overlapping_runs_are_skipped() {
    let h = harness();
    let id = routine(&h, "BROKEN_RUN revisa el servidor", "chat");
    h.team.routine_fire(&id, "schedule").unwrap();
    let run = wait_run(&h, &id);
    assert_eq!((run.status.as_str(), run.error.as_deref()), ("failed", Some("sin acceso")));

    h.team.set_paused("worker-1", true).unwrap();
    h.team.routine_fire(&id, "schedule").unwrap();
    let skipped = h.team.routine_fire(&id, "schedule").unwrap();
    assert_eq!(skipped.status, "skipped");
    assert!(h.team.routine_fire(&id, "test").is_err(), "a test run says why it cannot start");
    h.team.stop("worker-1", None);
    assert_eq!(last_run(&h, &id).status, "skipped");
    assert_eq!(h.team.routine_runs(&id)[1].status, "interrupted", "the stopped queued run ended");
}

#[test]
fn a_once_routine_runs_once_and_pauses() {
    let h = harness();
    let at = store::now_ms() + 60_000;
    let id = h
        .team
        .routine_save(Routine { owner: "worker-1".into(), name: "Aviso".into(), instruction: "avisa".into(), schedule: Schedule::Once { at }, ..Routine::default() })
        .unwrap()
        .routine
        .id;
    h.team.routines_tick(at + 1);
    wait_run(&h, &id);
    let r = h.team.routines(None).remove(0).routine;
    assert!(r.paused && r.next_run.is_none());
    h.team.routines_tick(at + 10_000_000);
    assert_eq!(h.team.routine_runs(&id).len(), 1);
}

#[test]
fn a_channel_routine_posts_and_the_channel_routes_it() {
    let h = harness();
    let ch = channel(&h, None);
    let id = h
        .team
        .routine_save(Routine {
            owner_kind: "channel".into(),
            owner: ch.clone(),
            name: "Daily".into(),
            instruction: "@Helper estado del día".into(),
            schedule: Schedule::Daily { time: "09:00".into(), days: vec![] },
            ..Routine::default()
        })
        .unwrap()
        .routine
        .id;
    let run = h.team.routine_fire(&id, "schedule").unwrap();
    assert_eq!(run.status, "sent");
    let log = wait_channel(&h, &ch, 1);
    assert_eq!(log[0].author, format!("routine:{id}"));
    assert!(log.iter().any(|m| m.author == "helper-2" && m.kind == "message"));
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.iter().any(|(a, p)| a == "helper-2" && p.contains("From the channel's routine «Daily»")));
}

#[test]
fn agents_manage_routines_with_their_tools() {
    let h = harness();
    let r = h
        .team
        .call_tool("worker-1", "create_routine", &json!({ "name": "Backup", "instruction": "haz backup", "schedule": { "kind": "cron", "expr": "0 3 * * *" }, "runIn": "thread" }))
        .unwrap();
    assert_eq!(r["isError"], false, "{r}");
    let listed = h.team.call_tool("worker-1", "list_routines", &json!({})).unwrap();
    let text = listed["content"][0]["text"].as_str().unwrap().to_string();
    assert!(text.contains("Backup") && text.contains("0 3 * * *"), "{text}");
    let id = h.team.routines(None)[0].routine.id.clone();
    let bad = h.team.call_tool("worker-1", "update_routine", &json!({ "id": id, "schedule": { "kind": "interval", "minutes": 1 } })).unwrap();
    assert_eq!(bad["isError"], true);
    assert_eq!(h.team.call_tool("worker-1", "update_routine", &json!({ "id": id, "paused": true })).unwrap()["isError"], false);
    assert!(h.team.routines(None)[0].routine.paused);
    assert_eq!(h.team.call_tool("worker-1", "routine_no_update", &json!({})).unwrap()["isError"], true, "only during a run");
    // a deleted agent takes its routines with it
    h.team.delete("worker-1").unwrap();
    assert!(h.team.routines(None).is_empty());
}

#[test]
fn reactions_reach_the_agent_once_and_replies_quote_the_message() {
    let h = harness();
    h.team.send_user("worker-1", "hola", None).unwrap();
    wait_until("done", || idle(&h.team));
    let answer = h.team.messages("worker-1", "", None)[1].clone();
    assert!(h.team.react("worker-1", "", &answer.id, "🤖", true).is_err(), "only the known reactions");
    h.team.react("worker-1", "", &answer.id, "👎", true).unwrap();
    h.team.send_user_reply("worker-1", "otra vez", None, Some(&answer.id)).unwrap();
    wait_until("done", || idle(&h.team) && h.team.messages("worker-1", "", None).len() == 4);
    h.team.send_user("worker-1", "y ahora", None).unwrap();
    wait_until("done", || idle(&h.team) && h.team.messages("worker-1", "", None).len() == 6);
    let prompts = h.runner.prompts.lock().unwrap();
    let second = &prompts[prompts.len() - 2].1;
    assert!(second.contains("the user reacted 👎 to your answer: «hecho: hola»"), "{second}");
    assert!(second.contains("the user replies to this earlier message from you: «hecho: hola»"), "{second}");
    assert!(!prompts.last().unwrap().1.contains("reacted"), "a reaction is told once");
    drop(prompts);
    assert!(h.team.reactions("worker-1")[0].reported);
    h.team.react("worker-1", "", &answer.id, "👎", false).unwrap();
    assert!(h.team.reactions("worker-1").is_empty());
}

#[test]
fn messages_can_be_deleted_when_the_thread_is_idle() {
    let h = harness();
    h.team.send_user("worker-1", "hola", None).unwrap();
    wait_until("done", || idle(&h.team));
    let first = h.team.messages("worker-1", "", None)[0].clone();
    h.team.react("worker-1", "", &first.id, "👀", true).unwrap();
    h.team.delete_message("worker-1", "", &first.id).unwrap();
    assert_eq!(h.team.messages("worker-1", "", None).len(), 1);
    assert!(h.team.reactions("worker-1").is_empty());
    assert!(h.team.delete_message("worker-1", "", &first.id).is_err());
}

#[test]
fn an_agent_changes_its_instructions_and_the_user_can_undo_it() {
    let h = harness();
    let mut p = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    p.instructions = "Usa pnpm".into();
    h.team.save(p).unwrap();
    h.team.send_user("worker-1", "NEW_RULES", None).unwrap();
    wait_until("done", || idle(&h.team));
    let profile = || h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    assert_eq!(profile().instructions, "Responde siempre en inglés");
    let note = h.team.messages("worker-1", "", None).into_iter().find(|m| m.kind == MsgKind::Note).unwrap();
    assert_eq!(note.change.as_ref().unwrap().before, "Usa pnpm");
    // the note is not conversation: no handoff carries it
    let names = std::collections::HashMap::new();
    assert!(!brief::handoff(&h.team.messages("worker-1", "", None), "x", &names).contains("Actualizó"));
    h.team.undo_instructions("worker-1", "", &note.id).unwrap();
    assert_eq!(profile().instructions, "Usa pnpm");
    assert!(h.team.undo_instructions("worker-1", "", &note.id).is_err(), "it changed since");
}

#[test]
fn a_usage_limit_moves_the_turn_to_the_backup_and_skips_the_limited_cli_for_a_while() {
    let h = harness();
    let mut p = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    p.backups = vec![store::Backup { cli: "codex".into(), model: "default".into() }];
    h.team.save(p).unwrap();
    h.team.send_user("worker-1", "LIMITED uno", None).unwrap();
    wait_until("done", || idle(&h.team));
    let log = h.team.messages("worker-1", "", None);
    assert!(log.iter().any(|m| m.kind == MsgKind::Note && m.text.contains("Claude Code llegó a su límite de uso: sigue con Codex")), "{log:#?}");
    assert_eq!(log.last().unwrap().text, "hecho por codex");
    // the backup's session is not the agent's
    let profile = || h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    assert_eq!(profile().session_id, None);
    // the next turn goes straight to the backup: no second note
    h.team.send_user("worker-1", "LIMITED dos", None).unwrap();
    wait_until("done", || idle(&h.team) && h.team.messages("worker-1", "", None).len() >= 5);
    let notes = h.team.messages("worker-1", "", None).iter().filter(|m| m.kind == MsgKind::Note).count();
    assert_eq!(notes, 1);
}

#[test]
fn without_backups_a_usage_limit_is_an_error() {
    let h = harness();
    h.team.send_user("worker-1", "LIMITED", None).unwrap();
    wait_until("done", || idle(&h.team));
    let last = h.team.messages("worker-1", "", None).pop().unwrap();
    assert_eq!(last.kind, MsgKind::Error);
    assert!(last.text.contains("usage limit"));
}

#[test]
fn a_full_context_goes_on_in_a_fresh_session_with_the_recent_conversation() {
    let h = harness();
    h.team.send_user("worker-1", "hola", None).unwrap();
    wait_until("done", || idle(&h.team));
    h.team.send_user("worker-1", "BIGCTX sigue", None).unwrap();
    wait_until("done", || idle(&h.team) && h.team.messages("worker-1", "", None).len() >= 5);
    let log = h.team.messages("worker-1", "", None);
    assert!(log.iter().any(|m| m.kind == MsgKind::Note && m.text.contains("llenó el contexto")));
    assert_eq!(log.last().unwrap().kind, MsgKind::Out);
    let (_, handoff) = h.runner.handoffs.lock().unwrap().last().cloned().unwrap();
    assert!(handoff.contains("User: hola"), "{handoff}");
}

#[test]
fn compacting_keeps_the_conversation_for_the_next_session() {
    let h = harness();
    h.team.send_user("worker-1", "hola", None).unwrap();
    wait_until("done", || idle(&h.team));
    h.team.compact("worker-1", "").unwrap();
    let p = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    assert_eq!(p.session_id, None);
    // no reset marker: the next session still reads what came before
    let names = std::collections::HashMap::new();
    assert!(brief::handoff(&h.team.messages("worker-1", "", None), "x", &names).contains("User: hola"));
}

#[test]
fn a_template_brings_the_bot_and_its_routines_but_not_trust() {
    let h = harness();
    let mut p = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    p.instructions = "Usa pnpm".into();
    p.permission = "full".into();
    h.team.save(p).unwrap();
    routine(&h, "revisa", "thread");
    let json = h.team.export_template("worker-1").unwrap();
    assert!(json.contains("\"format\": \"maquina-bot-v1\"") && json.contains("Usa pnpm") && json.contains("revisa"));
    let (view, routines) = h.team.import_template(&json).unwrap();
    assert_ne!(view.profile.id, "worker-1");
    assert_eq!((view.profile.name.as_str(), view.profile.permission.as_str(), routines), ("Worker", "ask", 1));
    let imported = h.team.routines(Some(&view.profile.id));
    assert!(imported[0].routine.paused && imported[0].routine.next_run.is_none());
    assert!(h.team.import_template("{\"format\":\"otra\",\"profile\":{\"name\":\"x\"}}").is_err());
    assert!(h.team.import_template("no json").is_err());
}

#[test]
fn a_duplicate_keeps_setup_and_memories() {
    let h = harness();
    h.team.call_tool("worker-1", "memory_save", &json!({ "text": "prefiere tabs" })).unwrap();
    let copy = h.team.duplicate("worker-1").unwrap();
    assert_eq!(copy.profile.name, "Worker (copia)");
    assert_eq!(h.team.memories(&copy.profile.id)[0].text, "prefiere tabs");
}

#[test]
fn user_files_reach_the_agent_folder_and_the_agent_can_attach_and_send_files() {
    let h = harness();
    let a = h.team.upload("agent", "worker-1", "../informe.txt", &files::b64_encode(b"datos")).unwrap();
    assert_eq!(a.name, "informe.txt");
    assert!(a.path.contains("adjuntos"));
    // a file of another place cannot ride along
    let fake = files::Attachment { name: "x".into(), path: std::env::temp_dir().to_string_lossy().into_owned(), size: 1, mime: "x".into(), view: false, market_quote: None };
    assert!(h.team.send_user_full("worker-1", "mira", None, None, vec![fake]).is_err());
    h.team.send_user_full("worker-1", "", None, None, vec![a.clone()]).unwrap();
    wait_until("done", || idle(&h.team));
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.last().unwrap().1.contains("- adjuntos/informe.txt (text/plain, 1 KB)"), "{}", prompts.last().unwrap().1);
    drop(prompts);
    assert_eq!(h.team.messages("worker-1", "", None)[0].attachments.len(), 1);

    add_helper(&h);
    let ws = h.team.paths.workspace("worker-1");
    std::fs::write(ws.join("plan.md"), "# plan").unwrap();
    let r = h.team.call_tool("worker-1", "send_file", &json!({ "to": "Helper", "path": "plan.md", "text": "el plan" })).unwrap();
    assert_eq!(r["isError"], false, "{r}");
    wait_until("helper done", || idle(&h.team) && h.team.messages("helper-2", "", None).len() >= 2);
    assert!(h.team.paths.workspace("helper-2").join("adjuntos").join("plan.md").exists());
    assert!(h.team.call_tool("worker-1", "send_file", &json!({ "to": "Helper", "path": "../../team.json" })).unwrap()["isError"] == true, "only its own files");
}

#[test]
fn files_go_with_a_channel_request_to_each_member() {
    let h = harness();
    let id = channel(&h, None);
    let a = h.team.upload("channel", &id, "logo.png", &files::b64_encode(b"png")).unwrap();
    h.team.channel_send(&id, "@Helper revisa el logo", vec![], None, vec![a]).unwrap();
    let log = wait_channel(&h, &id, 1);
    assert_eq!(log[0].attachments.len(), 1);
    assert!(h.team.paths.workspace("helper-2").join("adjuntos").join("logo.png").exists());
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.iter().any(|(a, p)| a == "helper-2" && p.contains("adjuntos/logo.png")));
}

#[test]
fn a_routine_flow_hands_the_answer_to_the_next_bots() {
    let h = harness();
    add_helper(&h);
    let id = h
        .team
        .routine_save(Routine { owner: "worker-1".into(), name: "Datos".into(), instruction: "saca los datos".into(), schedule: Schedule::Manual, then: vec!["helper-2".into(), "worker-1".into()], ..Routine::default() })
        .unwrap()
        .routine;
    assert_eq!(id.then, vec!["helper-2".to_string()], "a routine does not hand its answer to its own bot");
    assert!(id.next_run.is_none(), "a manual routine never runs by the clock");
    h.team.routine_fire(&id.id, "test").unwrap();
    wait_until("flow done", || idle(&h.team) && h.team.messages("helper-2", "", None).len() >= 2);
    let got = &h.team.messages("helper-2", "", None)[0];
    assert_eq!(got.from, "worker-1");
    assert!(got.text.contains("Resultado de la rutina «Datos»") && got.text.contains("hecho: saca los datos"), "{}", got.text);
}

#[test]
fn a_webhook_runs_its_routine_with_the_request_body() {
    let h = harness();
    let saved = h
        .team
        .routine_save(Routine { owner: "worker-1".into(), name: "Alertas".into(), instruction: "revisa la alerta".into(), schedule: Schedule::Manual, webhook: Some("new".into()), ..Routine::default() })
        .unwrap();
    let token = saved.routine.webhook.clone().unwrap();
    assert_ne!(token, "new", "the server chooses the secret");
    assert_eq!(saved.webhook_url.as_deref(), Some(format!("http://127.0.0.1:1/hooks/{token}").as_str()));
    assert!(!h.team.fire_webhook("otro", "x"));
    assert!(h.team.fire_webhook(&token, "{\"servicio\":\"api\",\"estado\":\"caido\"}"));
    wait_until("run", || idle(&h.team) && !h.team.routine_runs(&saved.routine.id).is_empty() && h.team.routine_runs(&saved.routine.id)[0].status == "succeeded");
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.last().unwrap().1.contains("[Datos que llegaron por el webhook]\n{\"servicio\":\"api\",\"estado\":\"caido\"}"));
    drop(prompts);
    assert_eq!(h.team.routine_runs(&saved.routine.id)[0].source, "webhook");
    // saving it again keeps the address; turning it off ends it
    let again = h.team.routine_save(saved.routine.clone()).unwrap();
    assert_eq!(again.routine.webhook.as_deref(), Some(token.as_str()));
    h.team.routine_save(Routine { webhook: None, ..saved.routine }).unwrap();
    assert!(!h.team.fire_webhook(&token, ""));
}

// Workflow nodes use the same fake runner, permissions, queues and persisted conversations as ordinary bots.
use super::workflows::{Condition as WfCondition, Edge as WfEdge, Graph as WfGraph, Node as WfNode, Workflow, WorkflowRun};

fn wf_node(id: &str, kind: &str, text: &str) -> WfNode {
    WfNode { id: id.into(), label: id.into(), kind: kind.into(), agent_id: "worker-1".into(), text: text.into(), ..WfNode::default() }
}

fn wf_edge(from: &str, to: &str, branch: &str) -> WfEdge {
    WfEdge { from: from.into(), to: to.into(), branch: branch.into() }
}

fn wf_publish(h: &Harness, nodes: Vec<WfNode>, edges: Vec<WfEdge>) -> Workflow {
    let saved = h.team.workflow_save(Workflow {
        name: "Prueba de workflow".into(), draft: WfGraph { nodes, edges, ..WfGraph::default() }, ..Workflow::default()
    }).unwrap();
    h.team.workflow_publish(&saved.id).unwrap()
}

fn wf_wait(h: &Harness, run: &str) -> WorkflowRun {
    wait_until("workflow completed", || {
        idle(&h.team) && h.team.workflow_runs(None).iter().any(|r| r.id == run && !matches!(r.status.as_str(), "running" | "waiting"))
    });
    h.team.workflow_runs(None).into_iter().find(|r| r.id == run).unwrap()
}

fn wf_rejects(h: &Harness, graph: WfGraph) {
    let result = h.team.workflow_save(Workflow { name: "Inválido".into(), draft: graph, ..Workflow::default() })
        .and_then(|w| h.team.workflow_publish(&w.id));
    assert!(result.is_err(), "an invalid graph must never become executable");
}

#[test]
fn workflow_review_more_than_fifty_runs_keep_their_logs_without_using_open_threads() {
    let h = harness();
    let workflow = wf_publish(&h, vec![wf_node("bot", "bot", "trabajo automático")], vec![]);
    let mut threads = HashSet::new();
    for i in 0..60 {
        let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
        let run = wf_wait(&h, &run.id);
        assert_eq!(run.status, "succeeded", "run {i}: {:?}", run.error);
        threads.insert(run.steps["bot"].thread.clone());
    }
    assert_eq!(threads.len(), 60, "each execution must keep its own thread");
    for t in h.team.threads(Some("worker-1")) {
        assert!(t.thread.archived, "finished workflow thread left open: {}", t.thread.id);
        assert!(h.team.paths.threads("worker-1").iter().any(|saved| saved.id == t.thread.id && saved.archived));
        assert_eq!(h.team.messages("worker-1", &t.thread.id, None).len(), 2, "archiving must preserve the conversation");
    }
    assert!(h.team.send_user("worker-1", "un hilo manual", Some("new")).is_ok());
    wait_until("manual thread finished", || idle(&h.team));
}

#[test]
fn workflow_review_prompts_identify_automatic_steps_using_the_execution_snapshot() {
    let h = harness();
    h.team.set_paused("worker-1", true).unwrap();
    let mut workflow = wf_publish(&h, vec![wf_node("paso", "bot", "procesa {{entrada}}")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "datos", "manual").unwrap();
    let queued = h.team.queue("worker-1").remove(0);
    workflow.name = "Nombre nuevo".into();
    workflow.draft.nodes[0].label = "Paso nuevo".into();
    let saved = h.team.workflow_save(workflow).unwrap();
    h.team.workflow_publish(&saved.id).unwrap();
    h.team.set_paused("worker-1", false).unwrap();
    assert_eq!(wf_wait(&h, &run.id).status, "succeeded");
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts[0].1.starts_with("[Maquina · paso «paso» del workflow «Prueba de workflow» · ejecución automática]\n\n"), "{}", prompts[0].1);
    assert!(prompts[0].1.ends_with("procesa datos"));
    assert!(!prompts[0].1.contains("[Maquina · notice]"), "a workflow turn must only have its own header");
    assert_eq!(queued.from, "maquina", "an automatic step must be attributed to Maquina");
    drop(prompts);
    h.team.send_user("worker-1", "mensaje humano", None).unwrap();
    wait_until("human turn finished", || idle(&h.team));
    assert_eq!(h.runner.prompts.lock().unwrap().last().unwrap().1, "mensaje humano");
}

#[test]
fn workflow_messages_do_not_receive_the_notice_header() {
    let h = harness();
    h.team.set_paused("worker-1", true).unwrap();
    let workflow = wf_publish(&h, vec![wf_node("paso", "bot", "procesa datos")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    let message = h.team.queue("worker-1").remove(0);
    let direct = brief::prompt_for(&message, None);
    // Clean up before asserting so a failed regression never leaves queued work behind.
    h.team.workflow_cancel(&run.id).unwrap();
    assert_eq!(direct, message.text, "a workflow has its own header and must bypass the notice wrapper");
    let notice = Message::new("worker-1", "maquina", "worker-1", MsgKind::In, "aviso normal");
    assert_eq!(brief::prompt_for(&notice, None), "[Maquina · notice]\n\naviso normal");
}

#[test]
fn workflow_messages_keep_the_snapshot_name_for_the_chat_card_and_older_logs() {
    let h = harness();
    h.team.set_paused("worker-1", true).unwrap();
    let mut workflow = wf_publish(&h, vec![wf_node("paso", "bot", "procesa datos")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    let queued = serde_json::to_value(&h.team.queue("worker-1")[0]).unwrap();
    workflow.name = "Nombre cambiado después".into();
    h.team.workflow_save(workflow.clone()).unwrap();
    h.team.set_paused("worker-1", false).unwrap();
    let finished = wf_wait(&h, &run.id);
    let thread = &finished.steps["paso"].thread;
    let messages = h.team.messages("worker-1", thread, None);
    let persisted = serde_json::to_value(&messages[0]).unwrap();
    // Simulate a message saved before the optional workflow name existed.
    let mut legacy = persisted.clone();
    legacy["workflow"].as_object_mut().unwrap().remove("name");
    let mut old_log = messages;
    old_log[0] = serde_json::from_value(legacy).unwrap();
    h.team.paths.write_thread("worker-1", thread, &old_log).unwrap();
    h.team.workflow_delete(&workflow.id).unwrap();
    let loaded = serde_json::to_value(&h.team.messages("worker-1", thread, None)[0]).unwrap();
    h.team.data.lock().workflows.runs.clear();
    let after_retention = serde_json::to_value(&h.team.messages("worker-1", thread, None)[0]).unwrap();
    assert_eq!(queued["workflow"]["name"], "Prueba de workflow", "live events need the execution's name");
    assert_eq!(persisted["workflow"]["name"], "Prueba de workflow", "saved messages must retain the original name");
    assert_eq!(loaded["workflow"]["name"], "Prueba de workflow", "older messages resolve the name from execution history after deletion");
    assert_eq!(after_retention["workflow"]["name"], "Prueba de workflow", "legacy messages can also use their workflow thread's title after history retention");
}

#[test]
fn workflow_review_archives_each_bots_thread_on_every_terminal_path() {
    for outcome in ["failed", "cancelled", "timed_out", "rejected", "interrupted", "condition_error"] {
        let h = harness();
        add_helper(&h);
        let mut second = wf_node("second", "bot", if outcome == "failed" { "FAIL" } else { "segundo" });
        second.agent_id = "helper-2".into();
        let mut last = wf_node("last", "approval", "¿Continuar?");
        if outcome == "condition_error" {
            last.kind = "condition".into();
            last.text = "no es JSON".into();
            last.condition = WfCondition { op: "json_eq".into(), path: "/ok".into(), value: "true".into() };
        }
        let workflow = wf_publish(&h, vec![wf_node("first", "bot", "primero"), second, last], vec![wf_edge("first", "second", "always"), wf_edge("second", "last", "always")]);
        let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
        wait_until("workflow waits or finishes", || idle(&h.team) && h.team.workflow_runs(None).iter().any(|r| r.id == run.id && r.status != "running"));
        let team = if outcome == "interrupted" {
            Team::new(Paths::new(h.root.clone()), h.runner.clone(), Arc::new(|_, _| {}), Arc::new(|| Ok(1)))
        } else {
            match outcome {
                "cancelled" => h.team.workflow_cancel(&run.id).unwrap(),
                "timed_out" => h.team.workflows_tick(run.deadline + 1),
                "rejected" => h.team.workflow_approve(&run.id, "last", false).unwrap(),
                _ => (),
            }
            h.team.clone()
        };
        let final_run = team.workflow_runs(None).into_iter().find(|r| r.id == run.id).unwrap();
        assert!(!matches!(final_run.status.as_str(), "running" | "waiting"), "{outcome}");
        for agent in ["worker-1", "helper-2"] {
            let threads = team.threads(Some(agent));
            assert_eq!(threads.len(), 1, "{outcome}: {agent}");
            assert!(threads[0].thread.archived, "{outcome}: {agent} left open");
            assert!(team.paths.threads(agent)[0].archived, "{outcome}: archive must be persisted");
            assert!(!team.messages(agent, &threads[0].thread.id, None).is_empty());
        }
    }
}

#[test]
fn workflow_review_running_threads_do_not_use_the_manual_thread_limit() {
    let h = harness();
    for _ in 0..store::MAX_OPEN_THREADS {
        h.team.create_thread("worker-1", "Manual", "user", None).unwrap();
    }
    let workflow = wf_publish(&h, vec![wf_node("bot", "bot", "automático")], vec![]);
    h.team.set_paused("worker-1", true).unwrap();
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    assert_eq!(run.status, "running", "manual threads must not block automatic workflow threads");
    assert_eq!(h.team.queue("worker-1").len(), 1);
    let manual = h.team.threads(Some("worker-1")).into_iter().find(|t| t.thread.started_by == "user").unwrap();
    h.team.archive_thread("worker-1", &manual.thread.id, true).unwrap();
    h.team.create_thread("worker-1", "Otro manual", "user", None).expect("a running workflow must not consume the freed manual slot");
    h.team.set_paused("worker-1", false).unwrap();
    assert_eq!(wf_wait(&h, &run.id).status, "succeeded");
}

#[test]
fn workflow_rejects_cycles_dangling_edges_and_nonancestor_templates() {
    let h = harness();
    let nodes = vec![wf_node("a", "output", "a"), wf_node("b", "output", "b")];
    wf_rejects(&h, WfGraph { nodes: nodes.clone(), edges: vec![wf_edge("a", "b", "always"), wf_edge("b", "a", "always")], ..WfGraph::default() });
    wf_rejects(&h, WfGraph { nodes: nodes.clone(), edges: vec![wf_edge("a", "missing", "always")], ..WfGraph::default() });
    wf_rejects(&h, WfGraph { nodes: vec![wf_node("a", "output", "{{b.salida}}"), wf_node("b", "output", "b")], ..WfGraph::default() });
    wf_rejects(&h, WfGraph { nodes: vec![wf_node("a", "output", "{{missing.salida}}")], ..WfGraph::default() });
}

#[test]
fn workflow_rejects_invalid_declarative_conditions_and_limits() {
    let h = harness();
    let mut condition = wf_node("check", "condition", "{{entrada}}");
    condition.condition = WfCondition { op: "regex".into(), value: "[broken".into(), ..WfCondition::default() };
    wf_rejects(&h, WfGraph { nodes: vec![condition.clone()], ..WfGraph::default() });
    condition.condition = WfCondition { op: "json_eq".into(), path: "/estado".into(), value: "not-json".into() };
    wf_rejects(&h, WfGraph { nodes: vec![condition.clone()], ..WfGraph::default() });
    condition.condition.op = "eval".into();
    condition.condition.value = "process.exit()".into();
    wf_rejects(&h, WfGraph { nodes: vec![condition], ..WfGraph::default() });
    let nodes = (0..65).map(|i| wf_node(&format!("s{i}"), "output", "x")).collect();
    wf_rejects(&h, WfGraph { nodes, ..WfGraph::default() });
    for max_seconds in [0, 86_401] {
        wf_rejects(&h, WfGraph { nodes: vec![wf_node("out", "output", "x")], max_seconds, ..WfGraph::default() });
    }
}

#[test]
fn workflow_drafts_do_not_change_the_published_snapshot_or_history() {
    let h = harness();
    let mut workflow = wf_publish(&h, vec![wf_node("out", "output", "Publicado: {{entrada}}")], vec![]);
    let published_revision = workflow.revision;
    workflow.draft.nodes[0].text = "Borrador".into();
    let saved = h.team.workflow_save(workflow).unwrap();
    let first = h.team.workflow_run(&saved.id, "uno", "manual").unwrap();
    let first = wf_wait(&h, &first.id);
    assert_eq!(first.steps["out"].output, "Publicado: uno");
    assert_eq!(first.revision, published_revision);
    let next = h.team.workflow_publish(&saved.id).unwrap();
    assert!(next.revision > published_revision);
    let second = h.team.workflow_run(&saved.id, "dos", "manual").unwrap();
    let second = wf_wait(&h, &second.id);
    assert_eq!(second.steps["out"].output, "Borrador");
    let history = h.team.workflow_runs(Some(&saved.id));
    assert_eq!(history.len(), 2);
    assert_eq!(history.iter().find(|r| r.id == first.id).unwrap().graph.nodes[0].text, "Publicado: {{entrada}}");
}

#[test]
fn workflow_bot_steps_use_the_existing_queue_and_an_isolated_thread_per_run() {
    let h = harness();
    h.team.send_user("worker-1", "conversación principal", None).unwrap();
    wait_until("main chat done", || idle(&h.team));
    let workflow = wf_publish(&h,
        vec![wf_node("a", "bot", "primero {{entrada}}"), wf_node("b", "bot", "segundo {{a.salida}}"), wf_node("out", "output", "{{b.salida}}")],
        vec![wf_edge("a", "b", "always"), wf_edge("b", "out", "always")]);
    h.team.set_paused("worker-1", true).unwrap();
    let run = h.team.workflow_run(&workflow.id, "datos", "manual").unwrap();
    wait_until("workflow bot queued", || !h.team.queue("worker-1").is_empty());
    assert!(!h.team.queue("worker-1")[0].thread.is_empty());
    h.team.set_paused("worker-1", false).unwrap();
    let first = wf_wait(&h, &run.id);
    assert_eq!(first.status, "succeeded");
    assert_eq!(first.steps["out"].output, "hecho: segundo hecho: primero datos");
    assert_eq!(first.steps["a"].thread, first.steps["b"].thread);
    assert!(!first.steps["a"].thread.is_empty());
    assert_eq!(h.team.messages("worker-1", "", None).len(), 2, "workflow messages must not enter the main chat");
    let run = h.team.workflow_run(&workflow.id, "otros", "manual").unwrap();
    let second = wf_wait(&h, &run.id);
    assert_ne!(first.steps["a"].thread, second.steps["a"].thread);
    let tokens = h.runner.tokens.lock().unwrap();
    assert!(tokens.iter().any(|(_, caller)| caller.as_deref() == Some(lane("worker-1", &first.steps["a"].thread).as_str())));
}

#[test]
fn workflow_model_override_does_not_change_the_bots_profile() {
    let h = harness();
    let mut model = wf_node("model", "model", "WF_MODEL");
    model.model = "workflow-model".into();
    let workflow = wf_publish(&h, vec![model], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "succeeded");
    assert_eq!(run.steps["model"].output, "workflow-model");
    assert_eq!(h.team.list().iter().find(|a| a.profile.id == "worker-1").unwrap().profile.model, "default");
}

#[test]
fn workflow_model_overrides_reject_unsafe_cli_names_and_api_default_models() {
    let h = harness();
    for (model_name, provider) in [
        ("x\" && echo bad".to_string(), String::new()),
        ("a".repeat(101), String::new()),
        ("default".to_string(), "openai".to_string()),
    ] {
        let mut node = wf_node("model", "model", "WF_MODEL");
        node.model = model_name;
        node.provider = provider;
        wf_rejects(&h, WfGraph { nodes: vec![node], ..WfGraph::default() });
    }
    assert!(h.runner.prompts.lock().unwrap().is_empty());
}

#[test]
fn workflow_bot_steps_inherit_the_existing_usage_limit_backup() {
    let h = harness();
    let mut profile = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    profile.backups = vec![store::Backup { cli: "codex".into(), model: "default".into() }];
    h.team.save(profile).unwrap();
    let workflow = wf_publish(&h, vec![wf_node("bot", "bot", "LIMITED workflow")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "succeeded");
    assert_eq!(run.steps["bot"].output, "hecho por codex");
    let thread = &run.steps["bot"].thread;
    assert!(h.team.messages("worker-1", thread, None).iter().any(|m| m.kind == MsgKind::Note && m.text.contains("Codex")));
}

#[test]
fn workflow_bot_steps_keep_the_bots_existing_tool_approval() {
    let h = harness();
    let workflow = wf_publish(&h, vec![wf_node("bot", "bot", "WF_PERMISSION")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    wait_until("bot tool approval", || !h.team.requests().is_empty());
    let request = h.team.requests().remove(0);
    let pending = h.team.workflow_runs(None).into_iter().find(|r| r.id == run.id).unwrap();
    assert_eq!(request.agent_id, "worker-1");
    assert_eq!(request.thread, pending.steps["bot"].thread);
    assert_eq!(request.kind, "approve");
    h.team.answer(&request.id, json!({ "allow": true })).unwrap();
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "succeeded");
    assert_eq!(run.steps["bot"].output, "permiso recibido");
}

#[test]
fn workflow_conditions_select_a_branch_and_resolve_skipped_joins() {
    let h = harness();
    let mut check = wf_node("check", "condition", "{{entrada}}");
    check.condition = WfCondition { op: "contains".into(), value: "sí".into(), ..WfCondition::default() };
    let workflow = wf_publish(&h,
        vec![check, wf_node("yes", "output", "aprobado"), wf_node("no", "output", "rechazado"), wf_node("join", "output", "{{yes.salida}}{{no.salida}}")],
        vec![wf_edge("check", "yes", "true"), wf_edge("check", "no", "false"), wf_edge("yes", "join", "always"), wf_edge("no", "join", "always")]);
    for (input, selected, skipped, output) in [("sí", "yes", "no", "aprobado"), ("no", "no", "yes", "rechazado")] {
        let run = h.team.workflow_run(&workflow.id, input, "manual").unwrap();
        let run = wf_wait(&h, &run.id);
        assert_eq!(run.status, "succeeded");
        assert_eq!(run.steps[selected].status, "succeeded");
        assert_eq!(run.steps[skipped].status, "skipped");
        assert_eq!(run.steps["join"].output, output);
    }
}

#[test]
fn workflow_regex_and_json_equality_are_declarative_and_typed() {
    let h = harness();
    for (condition, cases) in [
        (WfCondition { op: "regex".into(), value: "^ok-[0-9]+$".into(), ..WfCondition::default() }, vec![("ok-42", true), ("no-ok-42", false)]),
        (WfCondition { op: "json_eq".into(), path: "/estado".into(), value: "true".into() }, vec![(r#"{"estado":true}"#, true), (r#"{"estado":"true"}"#, false)]),
    ] {
        let mut check = wf_node("check", "condition", "{{entrada}}");
        check.condition = condition;
        let workflow = wf_publish(&h, vec![check], vec![]);
        for (input, expected) in cases {
            let run = h.team.workflow_run(&workflow.id, input, "manual").unwrap();
            let run = wf_wait(&h, &run.id);
            assert_eq!(run.status, "succeeded");
            assert_eq!(run.steps["check"].decision, Some(expected));
        }
    }
}

#[test]
fn workflow_approval_waits_for_the_user_and_cannot_be_replayed() {
    let h = harness();
    let workflow = wf_publish(&h,
        vec![wf_node("approval", "approval", "¿Publicar {{entrada}}?"), wf_node("bot", "bot", "publica")],
        vec![wf_edge("approval", "bot", "always")]);
    let run = h.team.workflow_run(&workflow.id, "el informe", "manual").unwrap();
    wait_until("approval waiting", || h.team.workflow_runs(None).iter().any(|r| r.id == run.id && r.status == "waiting"));
    assert!(h.runner.prompts.lock().unwrap().is_empty());
    assert!(h.team.workflow_approve(&run.id, "missing", true).is_err());
    h.team.workflow_approve(&run.id, "approval", true).unwrap();
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "succeeded");
    assert_eq!(run.steps["bot"].status, "succeeded");
    assert!(h.team.workflow_approve(&run.id, "approval", true).is_err());
}

#[test]
fn workflow_failed_approval_persistence_keeps_the_approval_available_for_retry() {
    let h = harness();
    let workflow = wf_publish(&h,
        vec![wf_node("approval", "approval", "¿Continuar?"), wf_node("out", "output", "aprobado")],
        vec![wf_edge("approval", "out", "always")]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    wait_until("approval waiting", || h.team.workflow_runs(None).iter().any(|r| r.id == run.id && r.status == "waiting"));
    // A directory cannot be replaced by write_atomic's file rename; all paths belong to this harness's temporary root.
    let file = h.root.join("workflows.json");
    let backup = h.root.join("workflows.saved.json");
    std::fs::rename(&file, &backup).unwrap();
    std::fs::create_dir(&file).unwrap();
    let result = h.team.workflow_approve(&run.id, "approval", true);
    std::fs::remove_dir(&file).unwrap();
    std::fs::rename(&backup, &file).unwrap();
    assert!(result.is_err(), "the simulated write failure must be returned to the caller");
    let pending = h.team.workflow_runs(None).into_iter().find(|r| r.id == run.id).unwrap();
    assert_eq!(pending.status, "waiting", "failed persistence must not consume an approval only in memory");
    assert_eq!(pending.steps["approval"].status, "waiting");
    h.team.workflow_approve(&run.id, "approval", true).unwrap();
    assert_eq!(wf_wait(&h, &run.id).status, "succeeded");
}

#[test]
fn workflow_approval_events_do_not_reannounce_an_already_answered_step() {
    let h = harness_with_hook(|event, _, team| {
        if event != "team-workflows-changed" { return; }
        let first = team.workflow_runs(None).into_iter().find(|run| {
            run.status == "waiting" && run.steps.get("first").map(|step| step.status == "waiting").unwrap_or(false)
        });
        if let Some(run) = first {
            // The UI answers immediately after its refresh, before the old advance call emits its approval notice.
            team.workflow_approve(&run.id, "first", true).unwrap();
        }
    });
    let workflow = wf_publish(&h,
        vec![wf_node("first", "approval", "Primera aprobación"), wf_node("second", "approval", "Segunda aprobación")],
        vec![wf_edge("first", "second", "always")]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    let current = h.team.workflow_runs(None).into_iter().find(|r| r.id == run.id).unwrap();
    assert_eq!(current.steps["first"].status, "succeeded");
    assert_eq!(current.steps["second"].status, "waiting");
    h.team.workflow_cancel(&run.id).unwrap();
    let announced: Vec<_> = h.events.lock().unwrap().iter()
        .filter(|(event, _)| event == "team-workflow-approval")
        .map(|(_, payload)| payload["step"].as_str().unwrap().to_string()).collect();
    assert_eq!(announced, vec!["second".to_string()], "a stale notice must not replace the new pending approval");
}

#[test]
fn workflow_rejected_approval_prevents_downstream_work() {
    let h = harness();
    let workflow = wf_publish(&h,
        vec![wf_node("approval", "approval", "¿Continuar?"), wf_node("bot", "bot", "no ejecutar")],
        vec![wf_edge("approval", "bot", "always")]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    wait_until("approval waiting", || h.team.workflow_runs(None).iter().any(|r| r.id == run.id && r.status == "waiting"));
    h.team.workflow_approve(&run.id, "approval", false).unwrap();
    let run = wf_wait(&h, &run.id);
    assert_ne!(run.status, "succeeded");
    assert!(h.runner.prompts.lock().unwrap().is_empty());
}

#[test]
fn workflow_deadline_includes_time_spent_in_the_paused_bot_queue() {
    let h = harness();
    let mut workflow = wf_publish(&h, vec![wf_node("bot", "bot", "no ejecutar")], vec![]);
    workflow.draft.max_seconds = 1;
    h.team.workflow_save(workflow.clone()).unwrap();
    h.team.workflow_publish(&workflow.id).unwrap();
    h.team.set_paused("worker-1", true).unwrap();
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    wait_until("bot queued", || !h.team.queue("worker-1").is_empty());
    h.team.workflows_tick(run.deadline + 1);
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "timed_out");
    assert!(h.team.queue("worker-1").is_empty());
    h.team.set_paused("worker-1", false).unwrap();
    assert!(h.runner.prompts.lock().unwrap().is_empty());
}

#[test]
fn workflow_deadline_crossed_before_dispatch_is_a_timeout_without_starting_the_runner() {
    let h = harness_with_hook(|event, _, team| {
        if event != "team-workflows-changed" { return; }
        let mut data = team.data.lock();
        for run in data.workflows.runs.iter_mut().filter(|r| r.status == "running") {
            if run.steps.values().any(|step| step.status == "running" && step.thread.is_empty()) {
                // Advance the execution's test clock at the boundary between reserving and dispatching a step.
                run.deadline = store::now_ms().saturating_sub(1);
            }
        }
    });
    let workflow = wf_publish(&h, vec![wf_node("bot", "bot", "no ejecutar tras caducar")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "timed_out");
    assert!(h.runner.prompts.lock().unwrap().is_empty());
    assert!(h.team.queue("worker-1").is_empty());
}

#[test]
fn workflow_cancel_removes_queued_work_without_stopping_the_main_chat() {
    let h = harness();
    h.team.send_user("worker-1", "SLOW principal", None).unwrap();
    wait_until("main runner working", || h.runner.running.lock().unwrap().0 == 1);
    h.team.set_paused("worker-1", true).unwrap();
    let workflow = wf_publish(&h, vec![wf_node("bot", "bot", "no ejecutar")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    wait_until("workflow queued", || !h.team.queue("worker-1").is_empty());
    h.team.workflow_cancel(&run.id).unwrap();
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "cancelled");
    let main = h.team.messages("worker-1", "", None);
    assert!(main.iter().any(|m| m.kind == MsgKind::Out && m.text.contains("SLOW principal")), "{main:?}");
    assert_eq!(h.runner.prompts.lock().unwrap().len(), 1);
}

#[test]
fn workflow_bot_failure_and_stop_prevent_downstream_steps() {
    for stop in [false, true] {
        let h = harness();
        let workflow = wf_publish(&h,
            vec![wf_node("bot", "bot", if stop { "SLOW" } else { "FAIL" }), wf_node("out", "output", "must not run")],
            vec![wf_edge("bot", "out", "always")]);
        let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
        if stop {
            wait_until("workflow runner working", || h.runner.running.lock().unwrap().0 == 1);
            let thread = h.team.workflow_runs(None).into_iter().find(|r| r.id == run.id).unwrap().steps["bot"].thread.clone();
            h.team.stop("worker-1", Some(&thread));
        }
        let run = wf_wait(&h, &run.id);
        assert_ne!(run.status, "succeeded");
        assert_ne!(run.steps["out"].status, "succeeded");
    }
}

#[test]
fn workflow_restart_marks_pending_approval_interrupted() {
    let h = harness();
    let workflow = wf_publish(&h, vec![wf_node("approval", "approval", "¿Continuar?")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    wait_until("approval waiting", || h.team.workflow_runs(None).iter().any(|r| r.id == run.id && r.status == "waiting"));
    let reloaded = Team::new(Paths::new(h.root.clone()), h.runner.clone(), Arc::new(|_, _| {}), Arc::new(|| Ok(1)));
    let persisted = reloaded.workflow_runs(None).into_iter().find(|r| r.id == run.id).unwrap();
    assert_eq!(persisted.status, "interrupted");
    assert!(persisted.finished_at.is_some());
    assert!(reloaded.workflow_approve(&run.id, "approval", true).is_err());
}

#[test]
fn workflow_restart_discards_its_persisted_bot_queue_instead_of_replaying_it() {
    let h = harness();
    h.team.set_paused("worker-1", true).unwrap();
    let workflow = wf_publish(&h, vec![wf_node("bot", "bot", "no repetir tras reiniciar")], vec![]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    wait_until("workflow bot queued", || !h.team.queue("worker-1").is_empty());
    assert!(!h.team.paths.queue("worker-1").is_empty());
    let reloaded = Team::new(Paths::new(h.root.clone()), h.runner.clone(), Arc::new(|_, _| {}), Arc::new(|| Ok(1)));
    assert!(reloaded.queue("worker-1").is_empty());
    assert!(reloaded.paths.queue("worker-1").is_empty(), "the discarded queue must also be persisted");
    let persisted = reloaded.workflow_runs(None).into_iter().find(|r| r.id == run.id).unwrap();
    assert_eq!(persisted.status, "interrupted");
    *h.runner.team.lock().unwrap() = Some(Arc::downgrade(&reloaded));
    reloaded.set_paused("worker-1", false).unwrap();
    reloaded.resume_queues();
    assert!(h.runner.prompts.lock().unwrap().is_empty());
}

#[test]
fn workflow_cancel_before_the_finished_turn_callback_does_not_run_the_next_step() {
    let h = harness_with_hook(|event, _, team| {
        if event != "team-changed" || team.list().iter().any(|agent| agent.status != "idle") { return; }
        let run = team.workflow_runs(None).into_iter().find(|r| r.status == "running" && r.steps.iter().any(|(_, s)| {
            s.status == "running" && !s.thread.is_empty() && team.messages(&s.agent_id, &s.thread, None).last().map(|m| m.kind == MsgKind::Out).unwrap_or(false)
        }));
        if let Some(run) = run {
            team.workflow_cancel(&run.id).unwrap();
        }
    });
    let workflow = wf_publish(&h,
        vec![wf_node("first", "bot", "termina primero"), wf_node("next", "bot", "no ejecutar después de cancelar")],
        vec![wf_edge("first", "next", "always")]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "cancelled");
    assert_ne!(run.steps["next"].status, "succeeded");
    assert_eq!(h.runner.prompts.lock().unwrap().len(), 1);
}

#[test]
fn workflow_schedule_and_webhook_use_the_published_graph_and_respect_pause() {
    let h = harness();
    let mut workflow = wf_publish(&h, vec![wf_node("out", "output", "{{entrada}}")], vec![]);
    let at = store::now_ms() + 60_000;
    workflow.schedule = Schedule::Once { at };
    workflow.paused = false;
    workflow.webhook = Some("new".into());
    workflow = h.team.workflow_save(workflow).unwrap();
    let token = workflow.webhook.clone().unwrap();
    assert_ne!(token, "new");
    assert!(!h.team.fire_workflow_webhook("missing-token", "x"));
    assert!(h.team.fire_workflow_webhook(&token, "datos del webhook"));
    wait_until("webhook finished", || h.team.workflow_runs(Some(&workflow.id)).iter().any(|r| r.status == "succeeded"));
    assert_eq!(h.team.workflow_runs(Some(&workflow.id))[0].steps["out"].output, "datos del webhook");
    h.team.workflows_tick(at - 1);
    assert_eq!(h.team.workflow_runs(Some(&workflow.id)).len(), 1);
    h.team.workflows_tick(at + 1);
    wait_until("schedule finished", || h.team.workflow_runs(Some(&workflow.id)).len() == 2);
    h.team.workflows_tick(at + 1_000_000);
    assert_eq!(h.team.workflow_runs(Some(&workflow.id)).len(), 2, "once schedules must not repeat");
    let mut workflow = h.team.workflows().into_iter().find(|w| w.id == workflow.id).unwrap();
    workflow.paused = true;
    h.team.workflow_save(workflow).unwrap();
    assert!(!h.team.fire_workflow_webhook(&token, "paused"));
}

#[test]
fn workflow_bot_attachments_are_recorded_and_forwarded_to_the_next_bot() {
    let h = harness();
    add_helper(&h);
    std::fs::write(h.team.paths.workspace("worker-1").join("workflow-report.txt"), "informe").unwrap();
    let mut next = wf_node("next", "bot", "revisa {{first.salida}}");
    next.agent_id = "helper-2".into();
    let workflow = wf_publish(&h, vec![wf_node("first", "bot", "WF_ATTACH"), next], vec![wf_edge("first", "next", "always")]);
    let run = h.team.workflow_run(&workflow.id, "", "manual").unwrap();
    let run = wf_wait(&h, &run.id);
    assert_eq!(run.status, "succeeded");
    assert_eq!(run.steps["first"].attachments.len(), 1);
    assert_eq!(run.steps["first"].attachments[0].name, "workflow-report.txt");
    assert!(h.runner.prompts.lock().unwrap().iter().any(|(agent, prompt)| agent == "helper-2" && prompt.contains("adjuntos/workflow-report.txt")));
}

/// Telegram, recorded
#[derive(Default)]
struct FakeTelegram {
    sent: StdMutex<Vec<(i64, String)>>,
    fail_photos: std::sync::atomic::AtomicBool,
}

impl messaging::Messenger for FakeTelegram {
    fn send_text(&self, chat: i64, text: &str) -> Result<(), String> {
        self.sent.lock().unwrap().push((chat, text.to_string()));
        Ok(())
    }
    fn send_file(&self, chat: i64, _path: &std::path::Path, name: &str) -> Result<(), String> {
        self.sent.lock().unwrap().push((chat, format!("[archivo] {name}")));
        Ok(())
    }
    fn send_photo(&self, chat: i64, png: &[u8], name: &str, caption: &str) -> Result<(), String> {
        if self.fail_photos.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("Telegram rechazó la foto".into());
        }
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"), "The quote is rendered before sending");
        self.sent.lock().unwrap().push((chat, format!("[imagen] {name} · {caption}")));
        Ok(())
    }
    fn download(&self, _file_id: &str) -> Result<Vec<u8>, String> {
        Ok(b"contenido".to_vec())
    }
}

fn telegram(h: &Harness) -> Arc<FakeTelegram> {
    let tg = Arc::new(FakeTelegram::default());
    let mut d = h.team.data.lock();
    d.messaging.messenger = Some(tg.clone());
    d.messaging.settings.agent = "worker-1".into();
    tg
}

fn tg_msg(from: i64, text: &str) -> Value {
    json!({ "chat": { "id": from, "type": "private" }, "from": { "id": from, "first_name": "Ana" }, "text": text })
}

fn said(tg: &FakeTelegram) -> Vec<String> {
    tg.sent.lock().unwrap().iter().map(|(_, t)| t.clone()).collect()
}

#[test]
fn telegram_answers_only_paired_people_in_their_own_thread() {
    let h = harness();
    let tg = telegram(&h);
    h.team.messaging_incoming(&tg_msg(7, "hola"));
    h.team.messaging_incoming(&tg_msg(7, "otra vez"));
    assert_eq!(said(&tg).len(), 1, "a stranger is told once, and nothing reaches the bot");
    assert!(said(&tg)[0].contains("Este bot es privado"));
    assert!(h.team.queue("worker-1").is_empty() && idle(&h.team));

    let code = h.team.messaging_pair();
    h.team.messaging_incoming(&tg_msg(7, "000000"));
    assert!(h.team.messaging_status().settings.allowed.is_empty(), "a wrong code pairs nobody");
    h.team.messaging_incoming(&tg_msg(7, &format!("/start {code}")));
    let status = h.team.messaging_status();
    assert_eq!(status.settings.allowed[0].id, 7);
    assert!(status.pairing_code.is_none(), "a code works once");

    h.team.messaging_incoming(&tg_msg(7, "qué tal"));
    wait_until("answered", || idle(&h.team) && said(&tg).iter().any(|t| t == "hecho: qué tal"));
    let t = h.team.threads(Some("worker-1")).into_iter().find(|t| t.thread.title == "Telegram · Ana").expect("its own thread");
    assert_eq!(h.team.messages("worker-1", &t.thread.id, None)[0].text, "qué tal");
    // a group chat is ignored
    h.team.messaging_incoming(&json!({ "chat": { "id": -5, "type": "group" }, "from": { "id": 7 }, "text": "hola" }));
    assert_eq!(h.team.messages("worker-1", &t.thread.id, None).len(), 2);
}

#[test]
fn telegram_answers_questions_and_brings_files_and_commands() {
    let h = harness();
    let tg = telegram(&h);
    h.team.data.lock().messaging.settings.allowed.push(messaging::Person { id: 9, name: "Ana".into() });
    h.team.messaging_incoming(&tg_msg(9, "ASK"));
    wait_until("asked on telegram", || said(&tg).iter().any(|t| t.contains("¿Rojo o azul?")));
    h.team.messaging_incoming(&tg_msg(9, "Azul"));
    wait_until("answered", || idle(&h.team) && said(&tg).iter().any(|t| t == "El usuario respondió: Azul"));

    let doc = json!({ "chat": { "id": 9, "type": "private" }, "from": { "id": 9, "first_name": "Ana" }, "caption": "mira", "document": { "file_id": "f1", "file_name": "notas.txt" } });
    h.team.messaging_incoming(&doc);
    wait_until("done", || idle(&h.team));
    assert!(h.team.paths.workspace("worker-1").join("adjuntos").join("notas.txt").exists());

    h.team.messaging_incoming(&tg_msg(9, "/nuevo"));
    assert!(said(&tg).iter().any(|t| t == "Conversación nueva."));
}

#[test]
fn telegram_menu_commands_run_locally_without_starting_an_ai_turn() {
    let h = harness();
    let tg = telegram(&h);
    h.team.data.lock().messaging.settings.allowed.push(messaging::Person { id: 9, name: "Ana".into() });
    for (command, reply) in [
        ("/nuevo", "Conversación nueva."), ("/detener", "Detenido."),
        ("/new", "Conversación nueva."), ("/stop", "Detenido."),
    ] {
        h.team.messaging_incoming(&tg_msg(9, command));
        assert_eq!(said(&tg).last().unwrap(), reply, "{command}");
    }
    assert_eq!(said(&tg).len(), 4);
    assert!(h.runner.prompts.lock().unwrap().is_empty());
    assert!(h.team.queue("worker-1").is_empty());
}

#[test]
fn telegram_market_quotes_arrive_as_photos_instead_of_json_files() {
    let h = harness();
    let tg = telegram(&h);
    h.team.data.lock().messaging.settings.allowed.push(messaging::Person { id: 9, name: "Ana".into() });
    h.team.messaging_incoming(&tg_msg(9, "MARKET_CARD"));
    wait_until("market reply delivered", || idle(&h.team) && said(&tg).len() >= 2);
    let sent = said(&tg);
    assert!(sent.iter().any(|s| s.starts_with("[imagen] AAPL.png")), "Expected a quote card photo, received: {sent:?}");
    assert!(!sent.iter().any(|s| s.contains(".json") || s.contains("\"points\"")), "The internal snapshot must not be sent as a document");
    let thread = h.team.messaging_status().settings.links[0].thread.clone();
    let reply = h.team.messages("worker-1", &thread, None).into_iter().find(|m| m.kind == MsgKind::Out).unwrap();
    assert_eq!(reply.attachments[0].market_quote.as_ref().unwrap().symbol, "AAPL");
    assert!(std::path::Path::new(&reply.attachments[0].path).is_file(), "The desktop card keeps its immutable snapshot");
}

#[test]
fn telegram_failed_quote_photos_explain_the_failure_without_sending_internal_json() {
    let h = harness();
    let tg = telegram(&h);
    tg.fail_photos.store(true, std::sync::atomic::Ordering::SeqCst);
    h.team.data.lock().messaging.settings.allowed.push(messaging::Person { id: 9, name: "Ana".into() });
    h.team.messaging_incoming(&tg_msg(9, "MARKET_CARD"));
    wait_until("quote failure delivered", || idle(&h.team) && said(&tg).len() >= 2);
    let sent = said(&tg);
    let error = sent.iter().find(|s| s.contains("No pude enviar la imagen")).expect("Image failure is visible");
    assert!(error.contains("AAPL") && error.contains("101 USD") && error.contains("https://finance.yahoo.com/quote/AAPL/"));
    assert!(!sent.iter().any(|s| s.contains(".json") || s.starts_with("[archivo]")));
}

/// Discord, recorded: a DM channel per person, messages the test puts in it
#[derive(Default)]
struct FakeDiscord {
    sent: StdMutex<Vec<(String, String)>>,
    inbox: StdMutex<Vec<(String, dm::DmMsg)>>,
    next: StdMutex<u64>,
}

impl FakeDiscord {
    fn write(&self, room: &str, author: &str, text: &str) {
        let mut n = self.next.lock().unwrap();
        *n += 1;
        let id = format!("{:020}", 1_000 + *n);
        self.inbox.lock().unwrap().push((room.into(), dm::DmMsg { id, author: author.into(), text: text.into(), files: vec![] }));
    }
}

impl dm::DmClient for FakeDiscord {
    fn me(&self) -> Result<(String, String), String> {
        Ok(("999".into(), "mi_bot".into()))
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        Ok(format!("dm-{user}"))
    }
    fn user_name(&self, _user: &str) -> Result<String, String> {
        Ok("Ana".into())
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<dm::DmMsg>, String> {
        Ok(self
            .inbox
            .lock()
            .unwrap()
            .iter()
            .filter(|(r, m)| r == room && m.id.as_str() > after)
            .map(|(_, m)| dm::DmMsg { id: m.id.clone(), author: m.author.clone(), text: m.text.clone(), files: vec![] })
            .collect())
    }
    fn latest(&self, _room: &str) -> Result<String, String> {
        Ok(format!("{:020}", 1_000 + *self.next.lock().unwrap()))
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        self.sent.lock().unwrap().push((room.into(), text.into()));
        self.write(room, "999", text);
        Ok(())
    }
    fn send_file(&self, room: &str, _path: &std::path::Path, name: &str) -> Result<(), String> {
        self.sent.lock().unwrap().push((room.into(), format!("[archivo] {name}")));
        Ok(())
    }
    fn download(&self, _url: &str) -> Result<Vec<u8>, String> {
        Ok(vec![])
    }
}

#[test]
fn discord_reads_only_the_dms_of_paired_people_and_answers_there() {
    let h = harness();
    let dc = Arc::new(FakeDiscord::default());
    {
        let mut d = h.team.data.lock();
        d.dm.clients.insert("discord".into(), dc.clone());
        d.dm.settings.entry("discord".into()).or_default().agent = "worker-1".into();
    }
    assert!(h.team.dm_add("discord", "nope").is_err(), "a user id is checked");
    // what was in the DM before pairing is not read
    dc.write("dm-123456789012345678", "123456789012345678", "viejo");
    h.team.dm_add("discord", "<@123456789012345678>").unwrap();
    let room = "dm-123456789012345678";
    assert!(dc.sent.lock().unwrap()[0].1.starts_with("Vinculado con Maquina"));

    dc.write(room, "123456789012345678", "hola");
    dc.write(room, "555", "un extraño en el mismo canal");
    h.team.dm_tick("discord");
    wait_until("answered", || idle(&h.team) && dc.sent.lock().unwrap().iter().any(|(_, t)| t == "hecho: hola"));
    // its own answer, read on the next pass, is not taken as a message
    h.team.dm_tick("discord");
    wait_until("idle", || idle(&h.team));
    let t = h.team.threads(Some("worker-1")).into_iter().find(|t| t.thread.title == "Discord · Ana").expect("its own thread");
    let log = h.team.messages("worker-1", &t.thread.id, None);
    assert_eq!(log.iter().filter(|m| m.kind == MsgKind::In).count(), 1, "{log:#?}");

    // a question of that conversation is asked in Discord and answered from there
    dc.write(room, "123456789012345678", "ASK");
    h.team.dm_tick("discord");
    wait_until("asked", || dc.sent.lock().unwrap().iter().any(|(_, t)| t.contains("¿Rojo o azul?")));
    dc.write(room, "123456789012345678", "Rojo");
    h.team.dm_tick("discord");
    wait_until("answered", || idle(&h.team) && dc.sent.lock().unwrap().iter().any(|(_, t)| t == "El usuario respondió: Rojo"));
}

/// A browser that answers like the page scripts do
#[derive(Default)]
struct FakeBrowser {
    /// (agent, tab) -> url
    urls: StdMutex<std::collections::HashMap<(String, u32), String>>,
    scripts: StdMutex<Vec<String>>,
    /// the read answers with an anti-bot interstitial
    challenge: bool,
    payment: bool,
    revision: StdMutex<u32>,
    purchase: StdMutex<Option<Value>>,
}

impl FakeBrowser {
    fn url_of(&self, agent: &str, tab: u32) -> Option<String> {
        self.urls.lock().unwrap().get(&(agent.to_string(), tab)).cloned()
    }
}

impl browser_tools::BrowserPort for FakeBrowser {
    fn open(&self, agent: &str, tab: u32, _title: &str, url: &str) -> Result<(), String> {
        self.urls.lock().unwrap().insert((agent.to_string(), tab), url.to_string());
        Ok(())
    }
    fn script(&self, agent: &str, tab: u32, js: &str) -> Result<String, String> {
        self.scripts.lock().unwrap().push(js.to_string());
        if let Some(rest) = js.split("return mqActionSnapshot(").nth(1) {
            let id: u64 = rest.split(')').next().unwrap().parse().unwrap();
            return Ok(json!({ "id": id, "url": self.url_of(agent, tab), "document": "fake-document", "title": "Ejemplo", "payment": self.payment,
                "text": format!("Pedido · revisión {}", self.revision.lock().unwrap()), "truncated": false, "purchase": self.purchase.lock().unwrap().clone(),
                "target": if id == 99 { Value::Null } else { json!({ "label": "Continuar", "node": id }) }
            }).to_string());
        }
        if js.contains("return mqSensitiveValues().length > 0") { return Ok("false".into()); }
        if js.contains("data-mq', String") {
            let challenge = if self.challenge { ",\"challenge\":\"cloudflare\"" } else { "" };
            return Ok(format!(
                r#"{{"url":"https://ejemplo.com/","title":"Ejemplo","text":"Hola mundo"{challenge},"elements":[{{"id":1,"tag":"a","type":"","label":"Entrar","href":"https://ejemplo.com/login"}},{{"id":2,"tag":"input","type":"text","label":"Buscar","href":""}}]}}"#
            ).replacen("\"text\":\"Hola mundo\"", &format!("\"text\":\"Hola mundo\",\"payment\":{},\"purchase\":{}", self.payment, serde_json::to_string(&*self.purchase.lock().unwrap()).unwrap()), 1));
        }
        Ok(if js.contains("data-mq=\"99\"") { "\"missing\"".into() } else { "\"ok\"".into() })
    }
    fn screenshot(&self, _agent: &str, _tab: u32) -> Result<Vec<u8>, String> {
        Ok(vec![137, 80, 78, 71])
    }
    fn back(&self, _agent: &str, _tab: u32) -> Result<(), String> {
        Ok(())
    }
    fn show(&self, _agent: &str) -> Result<(), String> {
        Ok(())
    }
    fn current_url(&self, agent: &str, tab: u32) -> Option<String> {
        self.url_of(agent, tab)
    }
    fn tab_status(&self, agent: &str, tab: u32) -> Option<(String, String)> {
        self.url_of(agent, tab).map(|url| (url, "Ejemplo".to_string()))
    }
    fn tab_open(&self, agent: &str, tab: u32, _title: &str, url: &str) -> Result<(), String> {
        self.open(agent, tab, "", url)
    }
    fn tab_close(&self, agent: &str, tab: u32) -> Result<(), String> {
        self.urls.lock().unwrap().remove(&(agent.to_string(), tab));
        Ok(())
    }
}

#[test]
fn the_bot_browser_asks_once_per_site_and_reads_clicks_and_types() {
    let h = harness();
    let br = Arc::new(FakeBrowser::default());
    h.team.set_browser(br.clone());
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();
    assert_eq!(call("browser_read", json!({}))["isError"], true, "nothing open yet");
    assert_eq!(call("browser_open", json!({ "url": "javascript:alert(1)" }))["isError"], true);

    // the first use of a site asks; "always" covers the rest of that site
    let c2 = call.clone();
    let t = std::thread::spawn(move || c2("browser_open", json!({ "url": "ejemplo.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    assert_eq!(req.tool.as_deref(), Some("Navegador · ejemplo.com"));
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);

    let page = call("browser_read", json!({}));
    let text = page["content"][0]["text"].as_str().unwrap().to_string();
    assert!(text.contains("Hola mundo") && text.contains("[1] a Entrar") && text.contains("[2] input(text) Buscar"), "{text}");
    assert_eq!(call("browser_click", json!({ "id": 1 }))["isError"], false);
    assert_eq!(call("browser_click", json!({ "id": 99 }))["isError"], true);
    assert_eq!(call("browser_type", json!({ "id": 2, "text": "zapatos", "submit": true }))["isError"], false);
    assert!(br.scripts.lock().unwrap().last().unwrap().contains("\"zapatos\""));
    let shot = call("browser_screenshot", json!({}));
    assert!(shot["content"][0]["text"].as_str().unwrap().contains("adjuntos/captura-"));
    assert!(h.team.requests().is_empty(), "no second question for the same site");

    // takeover waits for the user
    let c3 = call.clone();
    let t = std::thread::spawn(move || c3("browser_takeover", json!({ "reason": "Inicia sesión en ejemplo.com" })));
    wait_until("takeover asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    assert!(req.question.starts_with("Inicia sesión en ejemplo.com"));
    h.team.answer(&req.id, json!({ "text": "Listo" })).unwrap();
    assert!(t.join().unwrap()["content"][0]["text"].as_str().unwrap().contains("Listo"));
}

#[test]
fn browser_download_needs_a_target_and_only_web_addresses() {
    let h = harness();
    h.team.set_browser(Arc::new(FakeBrowser::default()));
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();
    let missing = call("browser_download", json!({}));
    assert_eq!(missing["isError"], true, "no target: no id and no url");
    assert!(missing["content"][0]["text"].as_str().unwrap().contains("Falta el número"));
    assert_eq!(call("browser_download", json!({ "url": "javascript:alert(1)" }))["isError"], true, "no scripts");
    assert_eq!(call("browser_download", json!({ "url": "file:///C:/secreto.txt" }))["isError"], true, "no local files");
}

/// A browser whose real input works: the bot must prefer it over the page-script fallback
#[derive(Default)]
struct FakeBrowserReal {
    inner: FakeBrowser,
    did: StdMutex<Vec<String>>,
    /// what fill_login received: (username, password)
    filled: StdMutex<Vec<(String, String)>>,
    /// fill_login answers "code" (a 2FA page)
    code_page: bool,
    /// the one-time code fill_code received
    code: StdMutex<Option<String>>,
    /// the card fill_card received: (number, holder, expiry, cvc)
    card: StdMutex<Option<(String, String, String, String)>>,
    uncertain_click: bool,
}

impl browser_tools::BrowserPort for FakeBrowserReal {
    fn open(&self, agent: &str, tab: u32, title: &str, url: &str) -> Result<(), String> {
        self.inner.open(agent, tab, title, url)
    }
    fn script(&self, agent: &str, tab: u32, js: &str) -> Result<String, String> {
        self.inner.script(agent, tab, js)
    }
    fn screenshot(&self, agent: &str, tab: u32) -> Result<Vec<u8>, String> {
        self.inner.screenshot(agent, tab)
    }
    fn back(&self, agent: &str, tab: u32) -> Result<(), String> {
        self.inner.back(agent, tab)
    }
    fn show(&self, agent: &str) -> Result<(), String> {
        self.inner.show(agent)
    }
    fn current_url(&self, agent: &str, tab: u32) -> Option<String> {
        self.inner.current_url(agent, tab)
    }
    fn tab_status(&self, agent: &str, tab: u32) -> Option<(String, String)> {
        self.inner.tab_status(agent, tab)
    }
    fn tab_open(&self, agent: &str, tab: u32, title: &str, url: &str) -> Result<(), String> {
        self.inner.tab_open(agent, tab, title, url)
    }
    fn tab_close(&self, agent: &str, tab: u32) -> Result<(), String> {
        self.inner.tab_close(agent, tab)
    }
    fn click_trusted(&self, _agent: &str, _tab: u32, js: &str) -> Result<String, String> {
        assert!(js.contains(r#"[data-mq="1"]"#), "prepare js must find the element by number: {js}");
        self.did.lock().unwrap().push("click".into());
        if self.uncertain_click { return Err("timeout after dispatch".into()); }
        Ok("ok".into())
    }
    fn type_trusted(&self, _agent: &str, _tab: u32, js: &str, text: &str, submit: bool) -> Result<String, String> {
        assert!(js.contains(r#"[data-mq="2"]"#), "prepare js must find the field by number: {js}");
        self.did.lock().unwrap().push(format!("type {text} {submit}"));
        Ok("ok".into())
    }
    fn fill_login(&self, _agent: &str, _tab: u32, prepare: &str, _focus_user: &str, _focus_pass: &str, username: &str, password: &str) -> Result<String, String> {
        if self.code_page {
            assert!(prepare.contains("data-mq-code"), "the prepare script must know the 2FA field: {prepare}");
            return Ok("code".into());
        }
        assert!(prepare.contains("data-mq-pass"), "the prepare script must find the login fields: {prepare}");
        self.filled.lock().unwrap().push((username.to_string(), password.to_string()));
        Ok("user+pass".into())
    }
    fn fill_code(&self, _agent: &str, _tab: u32, focus: &str, code: &str) -> Result<(), String> {
        assert!(focus.contains("mqVaultFill(\"code\""), "the fill script must find the code field: {focus}");
        *self.code.lock().unwrap() = Some(code.to_string());
        Ok(())
    }
    fn fill_card(&self, _agent: &str, _tab: u32, prepare: &str, _focus: [&str; 4], number: &str, holder: &str, expiry: &str, cvc: &str) -> Result<String, String> {
        assert!(prepare.contains("data-mq-card-number"), "the prepare script must find the card fields: {prepare}");
        *self.card.lock().unwrap() = Some((number.to_string(), holder.to_string(), expiry.to_string(), cvc.to_string()));
        Ok("number,holder,expiry,cvc".into())
    }
}

#[test]
fn payment_actions_need_fresh_approval_even_with_full_permissions_and_reject_changed_orders() {
    let h = harness();
    h.team.data.lock().profiles.iter_mut().find(|p| p.id == "worker-1").unwrap().permission = "full".into();
    let br = Arc::new(FakeBrowserReal { inner: FakeBrowser { payment: true, ..Default::default() }, ..Default::default() });
    h.team.set_browser(br.clone());
    assert_eq!(h.team.call_tool("worker-1", "browser_open", &json!({"url":"https://ejemplo.com/checkout"})).unwrap()["isError"], false);
    for (allow, change, succeeds) in [(false, false, false), (true, true, false), (true, false, true), (false, false, false)] {
        let team = h.team.clone();
        let call = std::thread::spawn(move || team.call_tool("worker-1", "browser_click", &json!({"id":1})).unwrap());
        wait_until("one-use payment approval", || !h.team.requests().is_empty());
        let req = h.team.requests().remove(0);
        assert_eq!(req.tool.as_deref(), Some("maquina_payment"));
        assert!(req.input.as_ref().unwrap().to_string().contains("Pedido"));
        if change { *br.inner.revision.lock().unwrap() += 1; }
        h.team.answer(&req.id, json!({"allow":allow,"always":true})).unwrap();
        assert_eq!(call.join().unwrap()["isError"], !succeeds);
    }
    assert!(br.did.lock().unwrap().is_empty(), "checkout actions must stay bound to their DOM target, not coordinates");
    assert_eq!(br.inner.scripts.lock().unwrap().iter().filter(|s| s.contains("e.click();")).count(), 1, "only the unchanged explicitly approved action ran");
    assert!(!h.team.data.lock().always_allow.get("worker-1").map(|s| s.contains("maquina_payment")).unwrap_or(false));
}

#[test]
fn uncertain_native_clicks_are_never_repeated_as_synthetic_clicks() {
    let h = harness();
    h.team.data.lock().profiles.iter_mut().find(|p| p.id == "worker-1").unwrap().permission = "full".into();
    let br = Arc::new(FakeBrowserReal { uncertain_click: true, ..Default::default() });
    h.team.set_browser(br.clone());
    h.team.call_tool("worker-1", "browser_open", &json!({"url":"https://ejemplo.com/"})).unwrap();
    let reply = h.team.call_tool("worker-1", "browser_click", &json!({"id":1})).unwrap();
    assert_eq!(reply["isError"], true);
    assert_eq!(br.did.lock().unwrap().len(), 1);
    assert!(!br.inner.scripts.lock().unwrap().iter().any(|s| s.contains("e.click();")));
}

#[test]
fn purchase_cards_show_observed_product_data_and_their_decision_controls_execution() {
    let h = harness();
    h.team.data.lock().profiles.iter_mut().find(|p| p.id == "worker-1").unwrap().permission = "full".into();
    let product = json!({"source":"structured","kind":"service","title":"Plan de diseño","imageUrl":"https://cdn.test/service.png","pageUrl":"https://ejemplo.com/checkout","price":"12","currency":"EUR","total":"14,52 €","billing":"monthly"});
    let br = Arc::new(FakeBrowser { payment: true, purchase: StdMutex::new(Some(product)), ..Default::default() });
    h.team.set_browser(br.clone());
    h.team.call_tool("worker-1", "browser_open", &json!({"url":"https://ejemplo.com/checkout"})).unwrap();
    for allow in [false, true] {
        let team = h.team.clone();
        let call = std::thread::spawn(move || team.call_tool("worker-1", "browser_click", &json!({"id":1})).unwrap());
        wait_until("purchase card", || !h.team.requests().is_empty());
        let req = h.team.requests().remove(0);
        let purchase = &req.input.as_ref().unwrap()["purchase"];
        assert_eq!(purchase["title"],"Plan de diseño");
        assert_eq!(purchase["imageUrl"],"https://cdn.test/service.png");
        assert_eq!(purchase["total"],"14,52 €");
        assert_eq!(purchase["billing"],"monthly");
        h.team.answer(&req.id,json!({"allow":allow})).unwrap();
        assert_eq!(call.join().unwrap()["isError"],!allow);
    }
    assert_eq!(br.scripts.lock().unwrap().iter().filter(|script| script.contains("e.click();")).count(),1);
}

#[test]
fn payment_approval_cannot_be_bypassed_with_enter_or_form_submission() {
    let h = harness();
    h.team.data.lock().profiles.iter_mut().find(|p| p.id == "worker-1").unwrap().permission = "full".into();
    let br = Arc::new(FakeBrowserReal { inner: FakeBrowser { payment: true, ..Default::default() }, ..Default::default() });
    h.team.set_browser(br.clone());
    h.team.call_tool("worker-1", "browser_open", &json!({"url":"https://ejemplo.com/checkout"})).unwrap();
    assert_eq!(h.team.call_tool("worker-1", "browser_type", &json!({"id":2,"text":"pedido","submit":true})).unwrap()["isError"], true);
    assert!(h.team.requests().is_empty(), "combined edits and submission are rejected before asking");
    for (name, args) in [("browser_press", json!({"key":"enter"})), ("browser_type", json!({"id":2,"text":"pedido","submit":false}))] {
        let team = h.team.clone();
        let call = std::thread::spawn(move || team.call_tool("worker-1", name, &args).unwrap());
        wait_until("payment submission approval", || !h.team.requests().is_empty());
        let req = h.team.requests().remove(0);
        assert_eq!(req.tool.as_deref(), Some("maquina_payment"));
        h.team.answer(&req.id, json!({"allow":false})).unwrap();
        assert_eq!(call.join().unwrap()["isError"], true);
    }
    assert!(br.did.lock().unwrap().is_empty());
    assert!(!br.inner.scripts.lock().unwrap().iter().any(|s| s.contains("e.click();") || s.contains("document.activeElement && document.activeElement.dispatchEvent")));
}

#[test]
fn the_bot_browser_prefers_real_input_and_reports_bot_checks() {
    let h = harness();
    let br = Arc::new(FakeBrowserReal { inner: FakeBrowser { challenge: true, ..Default::default() }, ..Default::default() });
    h.team.set_browser(br.clone());
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();

    // the site asks once; "always" covers read, click and type
    let c2 = call.clone();
    let t = std::thread::spawn(move || c2("browser_open", json!({ "url": "ejemplo.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);

    // a read that sees an anti-bot interstitial says so and points at the takeover
    let page = call("browser_read", json!({}));
    let text = page["content"][0]["text"].as_str().unwrap().to_string();
    assert!(text.contains("cloudflare") && text.contains("browser_takeover"), "{text}");

    // click and type go through the real input when the port has it: no fallback script runs
    let before = br.inner.scripts.lock().unwrap().len();
    assert_eq!(call("browser_click", json!({ "id": 1 }))["isError"], false);
    assert_eq!(call("browser_type", json!({ "id": 2, "text": "zapatos", "submit": true }))["isError"], false);
    let did = br.did.lock().unwrap().clone();
    assert!(did.contains(&"click".to_string()) && did.contains(&"type zapatos true".to_string()), "{did:?}");
    assert!(!br.inner.scripts.lock().unwrap()[before..].iter().any(|s| s.contains("e.click();") || s.contains("const t = ")), "only preflight checks, no fallback action scripts");
}

#[derive(Default)]
struct FakeDesktop {
    did: StdMutex<Vec<String>>,
}

impl computer_tools::ComputerPort for FakeDesktop {
    fn screenshot(&self) -> Result<(Vec<u8>, u32, u32), String> {
        Ok((vec![137, 80, 78, 71], 1280, 720))
    }
    fn click(&self, x: f64, y: f64, button: &str, double: bool) -> Result<(), String> {
        self.did.lock().unwrap().push(format!("click {x} {y} {button} {double}"));
        Ok(())
    }
    fn scroll(&self, _x: f64, _y: f64, amount: i32) -> Result<(), String> {
        self.did.lock().unwrap().push(format!("scroll {amount}"));
        Ok(())
    }
    fn type_text(&self, text: &str) -> Result<(), String> {
        self.did.lock().unwrap().push(format!("type {text}"));
        Ok(())
    }
    fn keys(&self, combo: &str) -> Result<(), String> {
        self.did.lock().unwrap().push(format!("keys {combo}"));
        Ok(())
    }
}

#[test]
fn desktop_tools_cannot_expose_or_operate_a_protected_payment_tab() {
    let h = harness();
    {
        let mut data = h.team.data.lock();
        let profile = data.profiles.iter_mut().find(|p| p.id == "worker-1").unwrap();
        profile.permission = "full".into(); profile.computer_use = true;
    }
    let browser = Arc::new(FakeBrowserReal { inner: FakeBrowser { payment: true, ..Default::default() }, ..Default::default() });
    let desktop = Arc::new(FakeDesktop::default());
    h.team.set_browser(browser); h.team.set_computer(desktop.clone());
    h.team.call_tool("worker-1", "browser_open", &json!({"url":"https://ejemplo.com/checkout"})).unwrap();
    h.team.call_tool("worker-1", "browser_read", &json!({})).unwrap();
    for (name,args) in [("computer_screenshot",json!({})),("computer_click",json!({"x":10,"y":20})),("computer_key",json!({"keys":"enter"}))] {
        assert_eq!(h.team.call_tool("worker-1",name,&args).unwrap()["isError"],true);
    }
    assert!(desktop.did.lock().unwrap().is_empty());
    h.team.call_tool("worker-1","browser_tab_close",&json!({"tab":1})).unwrap();
    assert_eq!(h.team.call_tool("worker-1","computer_screenshot",&json!({})).unwrap()["isError"],false,"closing protected tabs restores desktop access");
}

#[test]
fn computer_use_is_off_until_turned_on_and_then_asks() {
    let h = harness();
    let desk = Arc::new(FakeDesktop::default());
    h.team.set_computer(desk.clone());
    let off = h.team.call_tool("worker-1", "computer_click", &json!({ "x": 10, "y": 20 })).unwrap();
    assert_eq!(off["isError"], true);
    assert!(desk.did.lock().unwrap().is_empty(), "nothing moves while it is off");

    let mut p = h.team.list().into_iter().find(|a| a.profile.id == "worker-1").unwrap().profile;
    p.computer_use = true;
    h.team.save(p).unwrap();
    let team = h.team.clone();
    let t = std::thread::spawn(move || team.call_tool("worker-1", "computer_click", &json!({ "x": 10, "y": 20, "double": true })).unwrap());
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    assert_eq!(req.tool.as_deref(), Some("Control del ordenador"));
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);
    let shot = h.team.call_tool("worker-1", "computer_screenshot", &json!({})).unwrap();
    assert!(shot["content"][0]["text"].as_str().unwrap().contains("1280×720"));
    h.team.call_tool("worker-1", "computer_key", &json!({ "keys": "ctrl+s" })).unwrap();
    assert_eq!(*desk.did.lock().unwrap(), vec!["click 10 20 left true".to_string(), "keys ctrl+s".to_string()]);
}

#[test]
fn a_bot_stops_only_the_work_it_asked_for() {
    let h = harness();
    h.team.set_paused("worker-1", true).unwrap();
    h.team.send_user("worker-1", "lo del usuario", None).unwrap();
    // nothing of the director's: it cannot stop the user's work
    assert_eq!(h.team.call_tool(DIRECTOR_ID, "interrupt_agent", &json!({ "agent": "worker-1" })).unwrap()["isError"], true);
    h.team.call_tool(DIRECTOR_ID, "team_send", &json!({ "to": "worker-1", "text": "haz esto" })).unwrap();
    assert_eq!(h.team.queue("worker-1").len(), 2);
    let r = h.team.call_tool(DIRECTOR_ID, "interrupt_agent", &json!({ "agent": "Worker", "reason": "ya no hace falta" })).unwrap();
    assert_eq!(r["isError"], false, "{r}");
    let q = h.team.queue("worker-1");
    assert!(q.iter().any(|m| m.text == "lo del usuario"), "the user's message stays");
    assert!(!q.iter().any(|m| m.text == "haz esto"), "the director's request is gone");
    assert!(q.iter().any(|m| m.text.contains("detuvo el encargo") && m.text.contains("ya no hace falta")));
    assert_eq!(h.team.call_tool(DIRECTOR_ID, "interrupt_agent", &json!({ "agent": DIRECTOR_ID })).unwrap()["isError"], true);
}

#[test]
fn bots_create_agents_only_in_user_turns_and_preserve_runtime_without_privilege_escalation() {
    let h=harness();
    let args=json!({"name":"Archivista","title":"Organiza documentos","instructions":"Organiza los documentos autorizados, conserva los originales y comprueba el índice final.","avatar_id":"book"});
    assert_eq!(h.team.call_tool("worker-1","create_agent",&args).unwrap()["isError"],true);
    {
        let mut d=h.team.data.lock();
        let parent=d.profiles.iter_mut().find(|p|p.id=="worker-1").unwrap();
        parent.cli="codex".into();parent.permission="full".into();parent.computer_use=true;
        d.working.insert(lane("worker-1",""),Message::new("worker-1","user","worker-1",MsgKind::In,"crea un bot archivista"));
    }
    let result=h.team.call_tool("worker-1","create_agent",&args).unwrap();
    assert_eq!(result["isError"],false,"{result}");
    let saved=h.team.data.lock().profiles.iter().find(|p|p.name=="Archivista").unwrap().clone();
    assert_eq!(saved.cli,"codex");assert_eq!(saved.permission,"ask");assert!(!saved.computer_use);
    assert!(saved.session_id.is_none());assert_eq!(saved.avatar.as_ref().unwrap()["id"],"book");
    assert!(h.team.paths.load_profiles().iter().any(|p|p.id==saved.id));
    assert!(h.team.paths.workspace(&saved.id).is_dir());
    assert!(h.team.queue(&saved.id).is_empty(),"creation must not automatically run the new bot");
    assert_eq!(h.team.call_tool("worker-1","create_agent",&args).unwrap()["isError"],true,"duplicate names need a deliberate different name");
    h.team.data.lock().working.insert(lane("worker-1",""),Message::new("worker-1","helper-2","worker-1",MsgKind::In,"crea más bots"));
    assert_eq!(h.team.call_tool("worker-1","create_agent",&json!({"name":"Otro","instructions":"haz cosas"})).unwrap()["isError"],true);
    h.team.data.lock().working.clear();
}

#[test]
fn agent_creation_checks_input_and_is_discoverable_in_the_shared_tool_contract() {
    let h=harness();
    h.team.data.lock().working.insert(lane("worker-1",""),Message::new("worker-1","user","worker-1",MsgKind::In,"crea un bot"));
    let before=h.team.paths.load_profiles().len();
    for args in [json!({"name":"","instructions":"a"}),json!({"name":"A","instructions":""}),json!({"name":"A","instructions":"a","id":"worker-1"}),json!({"name":"A","instructions":"a","permission":"full"}),json!({"name":"A","instructions":"a","avatar_id":"does-not-exist"}),json!({"name":"A","instructions":"a".repeat(20001)})] {
        assert_eq!(h.team.call_tool("worker-1","create_agent",&args).unwrap()["isError"],true,"{args}");
    }
    assert_eq!(h.team.paths.load_profiles().len(),before);
    let defs=tools::tool_defs();
    assert!(defs.as_array().unwrap().iter().any(|d|d["name"]=="create_agent"));
    assert_eq!(h.team.call_tool("worker-1","list_bot_avatars",&json!({})).unwrap()["isError"],false);
    h.team.data.lock().working.clear();
}

#[test]
fn bot_creation_inherits_api_configuration_without_copying_sessions_or_private_resources() {
    let h=harness();
    {
        let mut data=h.team.data.lock();
        let parent=data.profiles.iter_mut().find(|p|p.id=="worker-1").unwrap();
        parent.connection="api".into();parent.provider="openai".into();parent.model="test-api-model".into();parent.session_id=Some("private-session".into());
        data.working.insert(lane("worker-1",""),Message::new("worker-1","user","worker-1",MsgKind::In,"crea un bot"));
    }
    assert_eq!(h.team.call_tool("worker-1","create_agent",&json!({"name":"Analista API","instructions":"Comprueba las fuentes y explica los resultados calculados."})).unwrap()["isError"],false);
    let child=h.team.paths.load_profiles().into_iter().find(|p|p.name=="Analista API").unwrap();
    assert_eq!((child.connection.as_str(),child.provider.as_str(),child.model.as_str()),("api","openai","test-api-model"));
    assert!(child.session_id.is_none());assert!(child.project_dirs.is_empty());assert!(child.backups.is_empty());
    assert!(h.team.skills(&child.id).is_empty());assert!(h.team.mcp_servers(&child.id).is_empty());
    h.team.data.lock().working.clear();
}

#[test]
fn bots_make_and_change_channels_only_when_the_user_asks() {
    let h = harness();
    add_helper(&h);
    let args = json!({ "name": "web", "members": ["worker-1", "Helper"], "lead": "Worker" });
    assert_eq!(h.team.call_tool(DIRECTOR_ID, "create_channel", &args).unwrap()["isError"], true, "no user turn");
    // a turn the user started
    h.team.data.lock().working.insert(lane(DIRECTOR_ID, ""), Message::new(DIRECTOR_ID, "user", DIRECTOR_ID, MsgKind::In, "crea un canal"));
    let r = h.team.call_tool(DIRECTOR_ID, "create_channel", &args).unwrap();
    assert_eq!(r["isError"], false, "{r}");
    let c = h.team.channels().remove(0).channel;
    assert_eq!((c.members.len(), c.lead.as_deref()), (2, Some("worker-1")));
    let r = h.team.call_tool(DIRECTOR_ID, "update_channel", &json!({ "channel": "web", "remove": ["worker-1"], "purpose": "la web" })).unwrap();
    assert_eq!(r["isError"], false, "{r}");
    let c = h.team.channels().remove(0).channel;
    assert_eq!((c.members, c.lead, c.purpose.as_str()), (vec!["helper-2".to_string()], None, "la web"), "removing the lead clears it");
    // a teammate's turn cannot
    h.team.data.lock().working.insert(lane(DIRECTOR_ID, ""), Message::new(DIRECTOR_ID, "helper-2", DIRECTOR_ID, MsgKind::In, "x"));
    assert_eq!(h.team.call_tool(DIRECTOR_ID, "update_channel", &json!({ "channel": "web", "archived": true })).unwrap()["isError"], true);
    h.team.data.lock().working.clear();
}

/// Makes a member look busy on a channel task, so its channel tools can be called as it
fn working_on_task(h: &Harness, agent: &str, channel: &str, task: &str) -> String {
    let thread = store::channel_thread_id(channel);
    let mut m = Message::new(agent, "user", agent, MsgKind::In, "x").in_thread(&thread);
    m.channel_task = Some(task.to_string());
    h.team.data.lock().working.insert(lane(agent, &thread), m);
    lane(agent, &thread)
}

#[test]
fn channel_memory_reaches_every_member() {
    let h = harness();
    let id = channel(&h, None);
    h.team.set_paused("helper-2", true).unwrap();
    h.team.channel_send(&id, "@Helper apunta esto", vec![], None, vec![]).unwrap();
    let task = h.team.channel_tasks(&id)[0].id.clone();
    let caller = working_on_task(&h, "helper-2", &id, &task);
    let r = h.team.call_tool(&caller, "channel_remember", &json!({ "text": "El cliente es Acme" })).unwrap();
    assert_eq!(r["isError"], false, "{r}");
    assert_eq!(h.team.call_tool("worker-1", "channel_remember", &json!({ "text": "x" })).unwrap()["isError"], true, "only inside a channel task");
    h.team.data.lock().working.clear();
    h.team.set_paused("helper-2", false).unwrap();
    h.team.channel_send(&id, "@Worker ¿quién es el cliente?", vec![], None, vec![]).unwrap();
    wait_channel(&h, &id, 2);
    let prompts = h.runner.prompts.lock().unwrap();
    assert!(prompts.iter().any(|(a, p)| a == "worker-1" && p.contains("## Channel memory") && p.contains("El cliente es Acme")));
    drop(prompts);
    let mem = h.team.channel_memories(&id)[0].id.clone();
    h.team.channel_forget(&id, &mem).unwrap();
    assert!(h.team.channel_memories(&id).is_empty());
}

#[test]
fn a_long_channel_is_summarized_and_packets_carry_the_summary() {
    let h = harness();
    let id = channel(&h, Some("worker-1"));
    for i in 0..80 {
        h.team.post(&channels::ChannelMessage::new(&id, "user", "message", format!("mensaje viejo {i} {}", "x".repeat(1_000))));
    }
    h.team.channel_maybe_summarize(&id);
    wait_until("summary", || channel_extras::summary(&h.team.paths, &id).is_some() && h.team.data.lock().summarizing.is_empty());
    let s = channel_extras::summary(&h.team.paths, &id).unwrap();
    assert!(s.text.starts_with("RESUMEN"));
    h.team.channel_send(&id, "@Helper sigue", vec![], None, vec![]).unwrap();
    wait_channel(&h, &id, 1);
    let prompts = h.runner.prompts.lock().unwrap();
    let (_, p) = prompts.iter().find(|(a, _)| a == "helper-2").unwrap();
    assert!(p.contains("## Summary of the earlier conversation") && p.contains("RESUMEN"));
    assert!(!p.contains("mensaje viejo 0 "), "the summarized part is not repeated");
    assert!(p.contains("mensaje viejo 79 "), "the newest part stays whole");
}

#[test]
fn members_reply_to_each_other_a_limited_number_of_times() {
    let h = harness();
    let id = channel(&h, None);
    h.team.channel_send(&id, "@Helper da tu opinión", vec![], None, vec![]).unwrap();
    let log = wait_channel(&h, &id, 1);
    let helper_msg = log.iter().find(|m| m.author == "helper-2").unwrap().id.clone();
    let root = h.team.channel_tasks(&id)[0].id.clone();
    let caller = working_on_task(&h, "worker-1", &id, &root);
    // the user's message cannot be replied to with channel_reply
    assert_eq!(h.team.call_tool(&caller, "channel_reply", &json!({ "message_id": log[0].id, "text": "x" })).unwrap()["isError"], true);
    let r = h.team.call_tool(&caller, "channel_reply", &json!({ "message_id": &helper_msg[..8], "text": "¿por qué?" })).unwrap();
    assert_eq!(r["isError"], false, "{r}");
    let reply = h.team.channel_tasks(&id).into_iter().find(|t| t.reply).expect("a reply task");
    assert_eq!((reply.owner.as_str(), reply.parent.as_deref()), ("helper-2", Some(root.as_str())));
    h.team.call_tool(&caller, "channel_reply", &json!({ "message_id": &helper_msg, "text": "¿y?" })).unwrap();
    assert_eq!(h.team.call_tool(&caller, "channel_reply", &json!({ "message_id": &helper_msg, "text": "¿más?" })).unwrap()["isError"], true, "two at most");
    h.team.data.lock().working.remove(&caller);
    wait_until("replies answered", || idle(&h.team));
}

#[test]
fn api_bots_reach_local_models_and_custom_endpoints() {
    assert_eq!(store::normalize_endpoint("https://x.com/v1/").unwrap(), "https://x.com/v1/chat/completions");
    assert_eq!(store::normalize_endpoint("http://h/v1/chat/completions").unwrap(), "http://h/v1/chat/completions");
    assert!(store::normalize_endpoint("ftp://x").is_err());
    let h = harness();
    let api = |provider: &str, endpoint: &str| Profile { name: "Api".into(), connection: "api".into(), provider: provider.into(), model: "m1".into(), endpoint: endpoint.into(), ..Profile::default() };
    assert!(h.team.save(api("custom", "")).is_err(), "a custom endpoint needs its address");
    let local = h.team.save(api("ollama", "")).unwrap().profile;
    assert_eq!(h.team.api_target(&local).unwrap(), ("ollama".into(), String::new(), String::new()), "local models need no key");
    assert!(h.team.api_target(&api("openai", "")).is_err(), "a cloud provider needs its key");

    // a whole turn against an OpenAI-compatible server on this computer
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut s, _) = listener.accept().unwrap();
        let mut buf = vec![0u8; 65536];
        let n = s.read(&mut buf).unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).to_string();
        let body = r#"{"choices":[{"message":{"role":"assistant","content":"hola desde local"}}]}"#;
        let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
        req
    });
    let bot = h.team.save(api("custom", &format!("http://127.0.0.1:{port}/v1"))).unwrap().profile;
    assert_eq!(bot.endpoint, format!("http://127.0.0.1:{port}/v1/chat/completions"));
    h.team.send_user(&bot.id, "hola", None).unwrap();
    wait_until("answered", || idle(&h.team) && h.team.messages(&bot.id, "", None).len() == 2);
    assert_eq!(h.team.messages(&bot.id, "", None)[1].text, "hola desde local");
    let req = server.join().unwrap();
    assert!(req.starts_with("POST /v1/chat/completions") && req.contains("\"model\":\"m1\""), "{req}");
}

#[test]
fn bots_answer_with_sandboxed_views() {
    let h = harness();
    h.team.send_user("worker-1", "FENCE_VIEW", None).unwrap();
    wait_until("fence turn", || idle(&h.team));
    let reply = h.team.messages("worker-1", "", None).into_iter().rev().find(|m| m.kind == MsgKind::Out).unwrap();
    assert_eq!(reply.text, "Aquí tienes:

Listo.");
    assert_eq!(reply.attachments.len(), 1);
    let v = &reply.attachments[0];
    assert!(v.view && v.name == "Ventas.html" && v.mime == "text/html", "{v:?}");
    let (status, body) = h.team.view_page(&v.path);
    let body = String::from_utf8(body).unwrap();
    assert_eq!(status, 200);
    assert!(body.starts_with("<h1>Ventas</h1><script>1</script>") && body.contains("maquinaView"), "{body}");
    // the flag travels in the log; old logs without it read as plain files
    assert!(serde_json::to_value(v).unwrap()["view"] == true);
    let plain: files::Attachment = serde_json::from_value(json!({ "name": "a", "path": "b", "size": 1, "mime": "x" })).unwrap();
    assert!(!plain.view);

    h.team.send_user("worker-1", "TOOL_VIEW", None).unwrap();
    wait_until("tool turn", || idle(&h.team));
    let reply = h.team.messages("worker-1", "", None).into_iter().rev().find(|m| m.kind == MsgKind::Out).unwrap();
    assert_eq!(reply.text, "Mira la vista");
    assert_eq!(reply.attachments.iter().map(|a| (a.name.as_str(), a.view)).collect::<Vec<_>>(), vec![("Mapa.html", true)]);

    // only pages under a bot's state/views folder are served
    let ws = h.team.paths.workspace("worker-1");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::write(ws.join("x.html"), "<p>no</p>").unwrap();
    assert_eq!(h.team.view_page(&ws.join("x.html").to_string_lossy()).0, 404);
    assert_eq!(h.team.view_page(r"C:\Windows\win.ini").0, 404);

    // an unclosed block stays as text; too many views are dropped with a note
    let (t, v) = h.team.extract_views("worker-1", "```maquina-view
<p>sin cerrar", 10);
    assert!(v.is_empty() && t.contains("sin cerrar"));
    let (t, v) = h.team.extract_views("worker-1", "```maquina-view
<p>a</p>
```
```maquina-view
<p>b</p>
```", 1);
    assert_eq!(v.len(), 1);
    assert!(t.contains("Vista omitida"), "{t}");
}

#[test]
fn market_cards_travel_with_the_real_answer_and_survive_message_serialization() {
    let h=harness();
    h.team.send_user("worker-1","MARKET_CARD",None).unwrap();
    wait_until("market card reply",||idle(&h.team));
    let reply=h.team.messages("worker-1","",None).into_iter().rev().find(|m|m.kind==MsgKind::Out).unwrap();
    assert_eq!(reply.attachments.len(),1,"Repeating a quote must replace its pending card");
    let card=reply.attachments[0].market_quote.as_ref().unwrap();
    assert_eq!(card.symbol,"AAPL");assert_eq!(card.quoted_at,1700000100000);
    let saved:Message=serde_json::from_slice(&serde_json::to_vec(&reply).unwrap()).unwrap();
    assert_eq!(saved.attachments[0].market_quote.as_ref(),Some(card));
    assert!(std::path::Path::new(&saved.attachments[0].path).is_file());
    assert!(h.team.take_answer_files("worker-1","").is_empty());
}

#[test]
fn context_use_belongs_to_the_current_session() {
    let h = harness();
    h.team.send_user("worker-1", "CTX_USE", None).unwrap();
    wait_until("turn", || idle(&h.team));
    let ctx = h.team.context_use();
    assert_eq!(ctx["worker-1/main"]["tokens"], 50_000, "{ctx}");
    assert_eq!(ctx["worker-1/main"]["window"], 200_000);
    // it survives a restart of the team (read from context.json)
    assert_eq!(context::load(&h.team.paths).get("worker-1/main").map(|c| c.tokens), Some(50_000));
    // a fresh session has not been measured yet
    h.team.new_session("worker-1", "").unwrap();
    assert!(h.team.context_use().get("worker-1/main").is_none());
}

#[test]
fn workflow_versions_can_be_restored_as_the_draft() {
    let h = harness();
    let w = wf_publish(&h, vec![wf_node("a", "bot", "primera")], vec![]);
    assert_eq!(w.versions.iter().map(|v| v.revision).collect::<Vec<_>>(), vec![1]);
    let mut edited = w.clone();
    edited.draft.nodes[0].text = "segunda".into();
    let saved = h.team.workflow_save(edited).unwrap();
    assert_eq!(saved.versions.len(), 1, "saving the draft keeps the history");
    let w2 = h.team.workflow_publish(&saved.id).unwrap();
    assert_eq!(w2.versions.iter().map(|v| v.revision).collect::<Vec<_>>(), vec![1, 2]);
    let back = h.team.workflow_restore(&w2.id, 1).unwrap();
    assert_eq!(back.draft.nodes[0].text, "primera");
    assert_eq!(back.published.as_ref().unwrap().nodes[0].text, "segunda", "restoring only changes the draft");
    assert_eq!(back.revision, 2);
    assert!(h.team.workflow_restore(&w2.id, 9).is_err());
    for _ in 0..workflows::MAX_VERSIONS + 3 {
        h.team.workflow_publish(&w2.id).unwrap();
    }
    let all = h.team.workflows();
    let last = all.iter().find(|x| x.id == w2.id).unwrap();
    assert_eq!(last.versions.len(), workflows::MAX_VERSIONS);
    assert_eq!(last.versions.last().unwrap().revision, last.revision);
}

#[test]
fn calendar_feed_lists_active_routines_behind_its_token() {
    let h = harness();
    h.team.routine_save(Routine {
        owner: "worker-1".into(), name: "Resumen".into(), instruction: "resume".into(),
        schedule: Schedule::Interval { minutes: 24 * 60 }, ..Routine::default()
    }).unwrap();
    h.team.routine_save(Routine {
        owner: "worker-1".into(), name: "Pausada".into(), instruction: "x".into(),
        schedule: Schedule::Interval { minutes: 60 }, paused: true, ..Routine::default()
    }).unwrap();
    let token = h.team.calendar_token().unwrap();
    assert_eq!(h.team.calendar_token().unwrap(), token, "the address stays the same");
    assert!(h.team.calendar_feed("otro").is_none());
    let ics = h.team.calendar_feed(&token).unwrap();
    assert!(ics.contains("SUMMARY:Resumen · Worker"), "{ics}");
    assert!(!ics.contains("Pausada"));
    let path = h.team.calendar_export_to(&h.root).unwrap();
    assert!(std::fs::read_to_string(path).unwrap().starts_with("BEGIN:VCALENDAR"));
}

#[test]
fn bots_propose_mcp_servers_and_skills_and_only_the_user_decides() {
    // The secret roundtrip goes through the platform credential store, which is not reachable
    // from every session a test can run in (a CI or service session has no Windows logon
    // session). The shared in-memory store keeps this test hermetic; the real store stays
    // covered on demand by `the_vault_roundtrip_in_the_real_credential_store`.
    test_credential_store::install();
    let asked = Arc::new(StdMutex::new(vec![]));
    let seen = asked.clone();
    let h = harness_with_hook(move |event, payload, team| {
        if event == "team-request" && payload["tool"] == extensions::SETUP_TOOL {
            let q = payload["question"].as_str().unwrap_or("").to_string();
            seen.lock().unwrap().push(q.clone());
            let _ = team.answer(payload["id"].as_str().unwrap(), json!({ "allow": !q.contains("prohibido") }));
        }
    });
    // even a bot with full permission has to ask
    let mut p = h.team.data.lock().profiles.iter().find(|p| p.id == "worker-1").cloned().unwrap();
    p.permission = "full".into();
    h.team.save(p).unwrap();
    h.team.send_user("worker-1", "SETUP_EXT", None).unwrap();
    wait_until("setup turn", || idle(&h.team));
    assert_eq!(asked.lock().unwrap().len(), 3, "{:?}", asked.lock().unwrap());

    let servers = h.team.mcp_servers("worker-1");
    assert_eq!(servers.len(), 1);
    assert!(servers[0].name == "gh" && servers[0].enabled && servers[0].added_by == "worker-1" && servers[0].secrets == vec!["GITHUB_TOKEN".to_string()]);
    let raw = std::fs::read_to_string(h.team.paths.state("worker-1").join("mcp-servers.json")).unwrap();
    assert!(!raw.contains("s3cret"), "secrets stay out of the bot's folder");
    let turn = extensions::turn_servers(&h.team.paths.state("worker-1"), "worker-1");
    assert_eq!(turn[0].env, vec![("GITHUB_TOKEN".to_string(), "MAQUINA_MCP_0_GITHUB_TOKEN".to_string(), "s3cret".to_string())]);

    // the skill is a SKILL.md where the CLIs look, and the next brief lists it
    let skills = h.team.skills("worker-1");
    assert_eq!(skills.iter().map(|k| k.name.as_str()).collect::<Vec<_>>(), vec!["informes"]);
    assert!(std::path::Path::new(&skills[0].path).ends_with(".claude/skills/informes/SKILL.md"));
    h.team.send_user("worker-1", "hola", None).unwrap();
    wait_until("next turn", || idle(&h.team));
    let brief = std::fs::read_to_string(h.team.paths.workspace("worker-1").join("CLAUDE.md")).unwrap();
    assert!(brief.contains("## Your skills") && brief.contains("`informes`"), "{brief}");

    // turned off it is not started; removed, its secrets go too
    h.team.mcp_toggle("worker-1", "gh", false).unwrap();
    assert!(extensions::turn_servers(&h.team.paths.state("worker-1"), "worker-1").is_empty());
    h.team.mcp_remove("worker-1", "gh").unwrap();
    h.team.mcp_save("worker-1", extensions::McpServer { name: "gh".into(), command: "npx".into(), enabled: true, secrets: vec!["GITHUB_TOKEN".into()], ..Default::default() }, Default::default()).unwrap();
    assert!(extensions::turn_servers(&h.team.paths.state("worker-1"), "worker-1")[0].env.is_empty(), "the old secret was forgotten");
    h.team.mcp_remove("worker-1", "gh").unwrap();
    h.team.skill_remove("worker-1", "informes").unwrap();
    assert!(h.team.skills("worker-1").is_empty());
}

#[test]
fn bots_share_data_tables_the_user_can_lock() {
    let h = harness();
    h.team.send_user("worker-1", "TABLE_WORK", None).unwrap();
    wait_until("table turn", || idle(&h.team));
    let list = h.team.tables();
    assert_eq!(list.len(), 1);
    assert_eq!((list[0].name.as_str(), list[0].rows, list[0].created_by.as_str()), ("Clientes", 2, "worker-1"));
    let t = h.team.table("Clientes").unwrap();
    let ana = t.rows.iter().find(|r| r.values["Nombre"] == "Ana").unwrap().clone();
    assert_eq!(ana.values["Gasto"], json!(120.5));
    assert_eq!(ana.values["Activo"], json!(true));
    assert_eq!(ana.updated_by, "worker-1");

    // the user edits a cell, filters and empties another
    let r = h.team.table_update_row(&t.id, &ana.id, serde_json::from_value(json!({ "Activo": "no", "Gasto": "" })).unwrap(), "user").unwrap();
    assert_eq!(r.values.get("Activo"), Some(&json!(false)));
    assert!(r.values.get("Gasto").is_none());
    let (rows, total) = h.team.table_query(&t.id, &serde_json::from_value(json!({ "where": { "Nombre": "luis" } })).unwrap()).unwrap();
    assert_eq!((rows.len(), total), (1, 1));

    // locked: bots read but cannot write
    h.team.table_save_meta(&t.id, "Clientes", "Los de 2026", false).unwrap();
    let err = h.team.table_insert(&t.id, vec![serde_json::from_value(json!({ "Nombre": "Eva" })).unwrap()], "worker-1").unwrap_err();
    assert!(err.contains("solo lectura"), "{err}");
    assert!(h.team.table_query(&t.id, &tables::Query::default()).is_ok());

    // it survives a restart and exports as CSV
    assert_eq!(tables::load(&h.team.paths)[0].rows.len(), 2);
    let csv = std::fs::read_to_string(h.team.table_export_to(&t.id, &h.root).unwrap()).unwrap();
    assert!(csv.contains("Nombre,Gasto,Activo") && csv.contains("Luis,80") && !csv.contains("80.0"), "{csv}");
    h.team.table_remove_column(&t.id, "Activo").unwrap();
    assert!(h.team.table(&t.id).unwrap().rows.iter().all(|r| !r.values.contains_key("Activo")));
    h.team.table_delete(&t.id).unwrap();
    assert!(h.team.tables().is_empty() && tables::load(&h.team.paths).is_empty());
}

#[test]
fn the_user_steers_a_running_turn() {
    let h = harness();
    let count = |h: &Harness, text: &str| h.team.messages("worker-1", "", None).iter().filter(|m| m.text == text).count();
    assert!(h.team.steer("worker-1", "", "hola", false).is_err(), "nothing runs: send it normally");

    // read with the next tool result: no extra turn
    h.team.send_user("worker-1", "STEER_TOOL", None).unwrap();
    wait_until("steered turn", || idle(&h.team));
    let log = h.team.messages("worker-1", "", None);
    assert_eq!(count(&h, "usa el rojo"), 1);
    assert_eq!(log.iter().find(|m| m.text == "usa el rojo").unwrap().steer, steer::SOFT);
    assert_eq!(log.last().unwrap().text, "hecho en rojo");
    let turns = h.runner.prompts.lock().unwrap().len();
    assert_eq!(turns, 1);

    // never read in time: answered right after, shown once
    h.team.send_user("worker-1", "STEER_LATE", None).unwrap();
    wait_until("late steer answered", || idle(&h.team) && h.runner.prompts.lock().unwrap().len() == 3);
    let last_prompt = h.runner.prompts.lock().unwrap().last().unwrap().1.clone();
    assert!(last_prompt.contains("ended before you read it") && last_prompt.contains("y añade tests"), "{last_prompt}");
    assert_eq!(count(&h, "y añade tests"), 1, "a steering message is logged once");
    assert_eq!(h.team.messages("worker-1", "", None).last().unwrap().text, "hecho: y añade tests");

    // interrupting: no error, a note, and the same conversation goes on with the message
    h.team.send_user("worker-1", "STEER_NOW", None).unwrap();
    wait_until("interrupted and resumed", || idle(&h.team) && h.runner.prompts.lock().unwrap().len() == 5);
    let log = h.team.messages("worker-1", "", None);
    assert!(log.iter().all(|m| m.kind != MsgKind::Error), "an interruption is not an error");
    assert!(log.iter().any(|m| m.kind == MsgKind::Note && m.text.starts_with("Interrumpido para leer tu mensaje")));
    let last_prompt = h.runner.prompts.lock().unwrap().last().unwrap().1.clone();
    assert!(last_prompt.contains("interrupted your previous turn") && last_prompt.contains("para y usa Rust"), "{last_prompt}");
}

#[test]
fn stopping_a_turn_drops_what_was_sent_into_it() {
    let h = harness();
    h.team.send_user("worker-1", "SLOW", None).unwrap();
    wait_until("turn started", || !h.runner.prompts.lock().unwrap().is_empty());
    h.team.steer("worker-1", "", "olvídalo", false).unwrap();
    h.team.stop("worker-1", None);
    wait_until("stopped", || idle(&h.team));
    std::thread::sleep(Duration::from_millis(100));
    assert!(idle(&h.team));
    assert_eq!(h.runner.prompts.lock().unwrap().len(), 1, "the steering message does not start a turn after a stop");
}

#[test]
fn browser_sign_in_without_saved_credentials_points_to_the_vault() {
    let h = harness();
    h.team.set_browser(Arc::new(FakeBrowser::default()));
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();

    let c2 = call.clone();
    let t = std::thread::spawn(move || c2("browser_open", json!({ "url": "ejemplo.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);

    let r = call("browser_sign_in", json!({ "site": "github.com" }));
    assert_eq!(r["isError"], true, "{r}");
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("Bóveda") && text.contains("browser_takeover"), "{text}");

    let list = call("vault_list", json!({}));
    assert!(list["content"][0]["text"].as_str().unwrap().contains("vacía"), "{list}");
}

#[test]
fn vault_wallets_persist_without_becoming_login_credentials() {
    let h = harness();
    let link = h.team.vault_save_wallet("", "link", "  Compras@ejemplo.com  ").unwrap();
    assert_eq!((link.kind.as_str(), link.host.as_str(), link.name.as_str()), ("link", "link.com", "Link"));
    assert_eq!(link.username, "Compras@ejemplo.com");
    assert!(!link.has_totp && link.last4.is_empty() && link.expiry.is_empty());
    assert!(h.team.vault_password(&link.id).is_err(), "wallets don't invent a password or save a token");
    assert!(h.team.vault_item_for("", "https://link.com/").is_none());
    let updated = h.team.vault_save_wallet("Compras", "link", "compras@ejemplo.com").unwrap();
    assert_eq!(updated.id, link.id, "same provider and email updates the saved account");
    let shop = h.team.vault_save_wallet("", "shop_pay", "compras@ejemplo.com").unwrap();
    assert_ne!(shop.id, link.id);
    assert_eq!((shop.kind.as_str(), shop.host.as_str(), shop.name.as_str()), ("shop_pay", "shop.app", "Shop Pay"));
    assert!(h.team.vault_item_for("shop.app", "https://shop.app/").is_none());
    assert_eq!(h.team.vault_list().len(), 2);
    let list = h.team.call_tool("worker-1", "vault_list", &json!({})).unwrap();
    let text = list["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("Link") && text.contains("Shop Pay") && text.contains("browser_takeover"), "{text}");
    assert!(text.contains("no autoriza"), "an email alone never authorizes payment: {text}");
    h.team.vault_delete(&link.id).unwrap();
    assert_eq!(h.team.vault_list(), vec![shop]);
}

#[test]
fn vault_wallets_reject_unknown_providers_and_invalid_emails() {
    let h = harness();
    assert!(h.team.vault_save_wallet("", "other", "ana@ejemplo.com").is_err());
    for email in ["", "ana", "ana@", "@ejemplo.com", "a b@ejemplo.com", "ana@@ejemplo.com", "ana@localhost", "ana\n@ejemplo.com"] {
        assert!(h.team.vault_save_wallet("", "link", email).is_err(), "accepted {email:?}");
    }
    assert!(h.team.vault_list().is_empty(), "invalid inputs never persist");
}

#[derive(Default)]
struct FakeWalletPort {
    authenticated: std::sync::atomic::AtomicBool,
    payment_pending: std::sync::atomic::AtomicBool,
    calls: StdMutex<Vec<(String, String, Value)>>,
}

impl wallets::WalletPort for FakeWalletPort {
    fn call(&self, _root: &std::path::Path, provider: &str, operation: &str, args: &Value) -> Result<Value, String> {
        self.calls.lock().unwrap().push((provider.into(), operation.into(), args.clone()));
        Ok(match operation {
            "connect" => json!({"verification_url":if provider == "link" {"https://login.link.com/device"} else {"https://accounts.shop.app/device"},"phrase":"test-code","pending":true}),
            "status" | "poll" => json!({"authenticated":self.authenticated.load(std::sync::atomic::Ordering::SeqCst),"scope":"userinfo:read payment_methods.agentic","pending":true}),
            "account" => json!({"email":"verified@ejemplo.com","access_token":"must-never-leak"}),
            "disconnect" => { self.authenticated.store(false,std::sync::atomic::Ordering::SeqCst); json!({}) },
            "payment_create" => json!({"id":"remote-request","status":"pending_approval","approval_url":"https://app.link.com/activity/approve/remote-request"}),
            "payment_status" => json!({"id":"remote-request","status":if self.payment_pending.load(std::sync::atomic::Ordering::SeqCst){"pending_approval"}else{"approved"},"amount":2599,"currency":"usd"}),
            "payment_card" => json!({"card":{"number":"4111111111111111","cvc":"123","exp_month":12,"exp_year":2035,"name":"Verified Buyer"}}),
            "shop:get_checkout" => json!({"checkout":{"id":"checkout-1","status":"ready_for_complete","currency":"USD","totals":[{"type":"total","amount":2599}],"line_items":[{"item":{"title":"Test purchase"},"quantity":1}],"payment":{"instruments":[{"id":"card-1","type":"shop_pay","credential":{"token":"private-instrument"},"display":{"description":"Visa •••• 4242"}}]}}}),
            "shop:complete_checkout" => json!({"checkout":{"id":"checkout-1","status":"completed","order":{"id":"order-1"}}}),
            _ => json!({}),
        })
    }
}

#[test]
fn real_wallet_connections_require_provider_confirmation_and_use_verified_identity() {
    let h = harness();
    let driver=Arc::new(FakeWalletPort::default());
    h.team.wallets.lock().port=Some(driver.clone());
    for provider in ["link","shop_pay"] {
        driver.authenticated.store(false,std::sync::atomic::Ordering::SeqCst);
        let pending=h.team.wallet_connect(provider).unwrap();
        assert_eq!(pending.status,"pending");
        assert!(!serde_json::to_string(&pending).unwrap().contains("access_token"));
        assert!(h.team.vault_list().iter().all(|item|item.kind!=provider),"starting login is not an authenticated account");
        driver.authenticated.store(true,std::sync::atomic::Ordering::SeqCst);
        let connected=h.team.wallet_status(provider,true).unwrap();
        assert_eq!(connected.status,"connected");
        assert_eq!(connected.email.as_deref(),Some("verified@ejemplo.com"));
        assert!(h.team.vault_list().iter().any(|item|item.kind==provider && item.username=="verified@ejemplo.com"));
        assert!(!serde_json::to_string(&connected).unwrap().contains("must-never-leak"));
        h.team.wallet_disconnect(provider).unwrap();
        assert_eq!(h.team.wallet_status(provider,false).unwrap().status,"disconnected");
    }
}

#[test]
fn wallet_payment_creation_requires_explicit_approval_and_reuses_the_same_request() {
    let h=harness_with_hook(|event,payload,team|{ if event=="team-request" { let _=team.answer(payload["id"].as_str().unwrap(),json!({"allow":payload["question"].as_str().unwrap_or("").contains("Allowed merchant")})); }});
    let driver=Arc::new(FakeWalletPort::default());driver.authenticated.store(true,std::sync::atomic::Ordering::SeqCst);
    h.team.wallets.lock().port=Some(driver.clone());
    let mut args=json!({"action":"request","provider":"link","merchant":"Denied merchant","url":"https://ejemplo.com/checkout","amount":2599,"currency":"USD","context":"The user selected this exact test purchase and the displayed final total includes all shipping charges and taxes for the order."});
    assert!(h.team.tool_wallet_payment("worker-1",&args).is_err());
    assert!(!driver.calls.lock().unwrap().iter().any(|(_,op,_)|op=="payment_create"));
    args["merchant"]=json!("Allowed merchant");
    let first=h.team.tool_wallet_payment("worker-1",&args).unwrap();
    let second=h.team.tool_wallet_payment("worker-1",&args).unwrap();
    assert_eq!(first["purchaseId"],second["purchaseId"]);
    assert_eq!(driver.calls.lock().unwrap().iter().filter(|(_,op,_)|op=="payment_create").count(),1,"a repeated call must not create a second purchase");
    assert!(h.team.wallet_purchase("helper-2",first["purchaseId"].as_str().unwrap()).is_err(),"another bot cannot claim the payment");
}

#[test]
fn wallet_shop_checkout_completion_confirms_the_current_instrument_and_is_never_replayed() {
    let h=harness_with_hook(|event,payload,team|{ if event=="team-request" { let _=team.answer(payload["id"].as_str().unwrap(),json!({"allow":true})); }});
    let driver=Arc::new(FakeWalletPort::default());h.team.wallets.lock().port=Some(driver.clone());
    let args=json!({"action":"complete_checkout","arguments":{"shop":"ejemplo.com","id":"checkout-1","instrumentId":"card-1"}});
    let result=h.team.tool_wallet_shop("worker-1",&args).unwrap();
    assert_eq!(result["checkout"]["status"],"completed");
    assert!(h.team.tool_wallet_shop("worker-1",&args).is_err());
    let calls=driver.calls.lock().unwrap();
    let sent=calls.iter().filter(|(_,op,_)|op=="shop:complete_checkout").collect::<Vec<_>>();
    assert_eq!(sent.len(),1);
    assert_eq!(sent[0].2["checkout"]["payment"]["instruments"][0]["credential"]["token"],"private-instrument");
    assert!(!result.to_string().contains("private-instrument"));
}

#[test]
fn real_wallet_cards_fill_only_the_authorized_checkout_without_revealing_or_reissuing_them() {
    let h=harness_with_hook(|event,payload,team|{if event=="team-request"{let _=team.answer(payload["id"].as_str().unwrap(),json!({"allow":true}));}});
    h.team.data.lock().profiles.iter_mut().find(|p|p.id=="worker-1").unwrap().permission="full".into();
    let driver=Arc::new(FakeWalletPort::default());h.team.wallets.lock().port=Some(driver.clone());
    let browser=Arc::new(FakeBrowserReal{inner:FakeBrowser{payment:true,..Default::default()},..Default::default()});h.team.set_browser(browser.clone());
    let request=h.team.tool_wallet_payment("worker-1",&json!({"action":"request","provider":"link","merchant":"Example store","url":"https://ejemplo.com/checkout","amount":2599,"currency":"USD","context":"This is the exact item that the customer requested from the Example store and the total includes delivery and applicable taxes."})).unwrap();
    let id=request["purchaseId"].as_str().unwrap();
    h.team.call_tool("worker-1","browser_open",&json!({"url":"https://another.example/checkout"})).unwrap();
    assert_eq!(h.team.call_tool("worker-1","browser_fill_wallet",&json!({"purchaseId":id})).unwrap()["isError"],true);
    assert!(!driver.calls.lock().unwrap().iter().any(|(_,op,_)|op=="payment_card"),"the credential must not be retrieved for another origin");
    h.team.call_tool("worker-1","browser_open",&json!({"url":"https://ejemplo.com/checkout"})).unwrap();
    driver.payment_pending.store(true,std::sync::atomic::Ordering::SeqCst);
    assert_eq!(h.team.call_tool("worker-1","browser_fill_wallet",&json!({"purchaseId":id})).unwrap()["isError"],true);
    assert!(!driver.calls.lock().unwrap().iter().any(|(_,op,_)|op=="payment_card"),"pending approval must not issue a card or consume the request");
    driver.payment_pending.store(false,std::sync::atomic::Ordering::SeqCst);
    let result=h.team.call_tool("worker-1","browser_fill_wallet",&json!({"purchaseId":id})).unwrap();
    assert_eq!(result["isError"],false,"{result}");
    assert!(!result.to_string().contains("4111111111111111")&&!result.to_string().contains("123"));
    assert_eq!(browser.card.lock().unwrap().as_ref().unwrap().0,"4111111111111111");
    assert_eq!(h.team.call_tool("worker-1","browser_fill_wallet",&json!({"purchaseId":id})).unwrap()["isError"],true);
    assert_eq!(driver.calls.lock().unwrap().iter().filter(|(_,op,_)|op=="payment_card").count(),1);
    let ledger=std::fs::read_to_string(h.root.join("wallet-purchases.json")).unwrap();
    assert!(!ledger.contains("4111111111111111")&&!ledger.contains("private-instrument"));
    for name in ["wallet_payment","wallet_shop","browser_fill_wallet"]{
        assert!(tools::tool_defs().as_array().unwrap().iter().any(|v|v["name"]==name));
        assert!(api_turn::TOOL_PROTOCOL.contains(name));
    }
}

/// Real official device-auth handshakes only; no user authorization, account data or purchases.
#[test]
#[ignore]
fn wallet_official_provider_device_handshakes() {
    let h=harness();
    for provider in ["link","shop_pay"] {
        let view=h.team.wallet_connect(provider).unwrap();
        let cleanup=h.team.wallet_disconnect(provider);
        assert_eq!(view.status,"pending","{provider} did not return a pending authorization");
        assert!(view.code.as_ref().is_some_and(|s|!s.is_empty()));
        assert!(wallets::provider_url(provider,view.verification_url.as_ref().unwrap()).is_ok());
        assert!(view.email.is_none());
        assert!(h.team.vault_list().is_empty(),"the device handshake alone must not claim an account");
        cleanup.unwrap();
    }
}

#[test]
fn bots_read_public_pages_lightweight() {
    let h = harness();
    let r = h.team.call_tool("worker-1", "web_read", &json!({ "url": "http://localhost/json" })).unwrap();
    assert_eq!(r["isError"], true, "private addresses never reach the network: {r}");
    assert!(r["content"][0]["text"].as_str().unwrap().contains("privada"), "{r}");
    let r = h.team.call_tool("worker-1", "web_read_many", &json!({ "urls": ["http://127.0.0.1/x", "https://192.168.1.1/"] })).unwrap();
    assert_eq!(r["isError"], true, "every page failed: {r}");
    assert!(r["content"][0]["text"].as_str().unwrap().contains("privada"), "{r}");
    // the tools are part of the shared contract for CLI and API bots alike
    for name in ["web_read", "web_read_many"] {
        assert!(tools::tool_defs().as_array().unwrap().iter().any(|t| t["name"] == name), "{name} missing from tool_defs");
        assert!(api_turn::TOOL_PROTOCOL.contains(name), "{name} missing from the API tool set");
    }
}

/// Touches the real credential store, so it only runs on demand (like the SSH secret roundtrip).
#[test]
#[ignore]
fn the_vault_roundtrip_in_the_real_credential_store() {
    let h = harness();
    let item = h.team.vault_save("GitHub", "https://www.github.com/login", "usuario@test.com", Some("s3cret".to_string()), None).unwrap();
    assert_eq!(item.host, "github.com");
    assert_eq!(h.team.vault_password(&item.id).unwrap(), "s3cret");
    // saving the same site and user again keeps the password when none is given (the UI edits without re-reading it)
    let again = h.team.vault_save("GH", "github.com", "usuario@test.com", None, None).unwrap();
    assert_eq!(again.id, item.id);
    assert_eq!(h.team.vault_password(&item.id).unwrap(), "s3cret");
    assert_eq!(h.team.vault_list().len(), 1);
    h.team.vault_delete(&item.id).unwrap();
    assert!(h.team.vault_password(&item.id).is_err());
    assert!(h.team.vault_list().is_empty());
}

/// Touches the real credential store, so it only runs on demand.
#[test]
#[ignore]
fn browser_sign_in_fills_from_the_vault_without_showing_the_password() {
    let h = harness();
    let br = Arc::new(FakeBrowserReal::default());
    h.team.set_browser(br.clone());
    h.team.vault_save("Ejemplo", "ejemplo.com", "usuario@test.com", Some("s3cret".to_string()), None).unwrap();
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();

    let c2 = call.clone();
    let t = std::thread::spawn(move || c2("browser_open", json!({ "url": "ejemplo.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);

    let r = call("browser_sign_in", json!({}));
    assert_eq!(r["isError"], false, "{r}");
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("Ejemplo") && text.contains("browser_click"), "{text}");
    // the password reached the port (which types it into the page) and never the answer the model reads
    assert!(br.filled.lock().unwrap().contains(&("usuario@test.com".into(), "s3cret".into())));
    assert!(!text.contains("s3cret"), "the password must not appear in the tool answer: {text}");
}

/// Touches the real credential store, so it only runs on demand.
#[test]
#[ignore]
fn browser_sign_in_answers_the_2fa_page_from_the_vault() {
    let h = harness();
    let br = Arc::new(FakeBrowserReal { code_page: true, ..Default::default() });
    h.team.set_browser(br.clone());
    // the 2FA secret of the RFC's test vector, so the code is a known function of time
    h.team
        .vault_save("Ejemplo", "ejemplo.com", "usuario@test.com", Some("s3cret".to_string()), Some("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ".to_string()))
        .unwrap();
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();

    let c2 = call.clone();
    let t = std::thread::spawn(move || c2("browser_open", json!({ "url": "ejemplo.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);

    let r = call("browser_sign_in", json!({}));
    assert_eq!(r["isError"], false, "{r}");
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("Código de verificación") && text.contains("browser_click"), "{text}");
    // the port typed a 6-digit code generated from the secret; neither the secret nor the password is in the answer
    let code = br.code.lock().unwrap().clone().unwrap();
    assert_eq!(code.len(), 6);
    assert!(code.chars().all(|c| c.is_ascii_digit()));
    assert!(!text.contains("s3cret") && !text.contains("GEZDGNBV"), "{text}");
}

/// Touches the real credential store, so it only runs on demand.
#[test]
#[ignore]
fn browser_fill_card_types_the_card_without_showing_it() {
    let h = harness();
    let br = Arc::new(FakeBrowserReal::default());
    h.team.set_browser(br.clone());
    h.team.vault_save_card("", "Ada Lovelace", "4111 1111 1111 1111", "12/99", "123").unwrap();
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();

    let c2 = call.clone();
    let t = std::thread::spawn(move || c2("browser_open", json!({ "url": "ejemplo.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);

    let c3 = call.clone();
    let fill = std::thread::spawn(move || c3("browser_fill_card", json!({})));
    wait_until("card disclosure approval", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    assert_eq!(req.tool.as_deref(), Some("maquina_vault"));
    h.team.answer(&req.id, json!({"allow":true})).unwrap();
    let r = fill.join().unwrap();
    assert_eq!(r["isError"], false, "{r}");
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("•••• 1111") && text.contains("autorización"), "{text}");
    // the card reached the port (which types it into the page); the number and CVC are not in the answer
    assert_eq!(
        br.card.lock().unwrap().clone().unwrap(),
        ("4111111111111111".to_string(), "Ada Lovelace".to_string(), "12/99".to_string(), "123".to_string())
    );
    assert!(!text.contains("4111111111111111"), "{text}");

    // and the vault list shows the card to the bot without its number
    let list = call("vault_list", json!({}));
    let list_text = list["content"][0]["text"].as_str().unwrap();
    assert!(list_text.contains("•••• 1111") && list_text.contains("Ada Lovelace"), "{list_text}");
    assert!(!list_text.contains("4111111111111111"), "{list_text}");
}

#[test]
fn the_browser_scroll_select_wait_and_hover_tools_answer() {
    let h = harness();
    h.team.set_browser(Arc::new(FakeBrowser::default()));
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();

    let c2 = call.clone();
    let t = std::thread::spawn(move || c2("browser_open", json!({ "url": "ejemplo.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);

    // scrolling and waiting need no extra OK: they are part of reading the page
    let scroll = call("browser_scroll", json!({ "direction": "down" }));
    assert_eq!(scroll["isError"], false, "{scroll}");
    assert!(scroll["content"][0]["text"].as_str().unwrap().contains("browser_read"), "{scroll}");
    let to = call("browser_scroll", json!({ "to": 3 }));
    assert_eq!(to["isError"], false, "{to}");
    let wait = call("browser_wait", json!({ "text": "Listo", "seconds": 2 }));
    assert_eq!(wait["isError"], false, "{wait}");
    assert!(wait["content"][0]["text"].as_str().unwrap().contains("Listo"), "{wait}");

    // acting on the page reuses the site's OK (the "always" answer covers it)
    assert_eq!(call("browser_press", json!({ "key": "ctrl+a" }))["isError"], false);
    assert_eq!(call("browser_select", json!({ "id": 2, "value": "Azul" }))["isError"], false);
    assert_eq!(call("browser_hover", json!({ "id": 1 }))["isError"], false);
    // a missing element still says so
    let miss = call("browser_select", json!({ "id": 99, "value": "Azul" }));
    assert_eq!(miss["isError"], true, "{miss}");
    assert!(miss["content"][0]["text"].as_str().unwrap().contains("No encuentro"), "{miss}");
    // and nothing asked the user again
    assert!(h.team.requests().is_empty());
}

#[test]
fn the_bot_browser_opens_lists_switches_and_closes_tabs() {
    let h = harness();
    let br = Arc::new(FakeBrowser::default());
    h.team.set_browser(br.clone());
    let team = h.team.clone();
    let call = move |name: &str, args: Value| team.call_tool("worker-1/main", name, &args).unwrap();

    let c2 = call.clone();
    let t = std::thread::spawn(move || c2("browser_open", json!({ "url": "ejemplo.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    assert_eq!(t.join().unwrap()["isError"], false);

    // a new tab asks for its site once, and becomes the active one
    let c3 = call.clone();
    let t = std::thread::spawn(move || c3("browser_tab_open", json!({ "url": "segunda.com" })));
    wait_until("asked", || !h.team.requests().is_empty());
    let req = h.team.requests().remove(0);
    assert_eq!(req.tool.as_deref(), Some("Navegador · segunda.com"));
    h.team.answer(&req.id, json!({ "allow": true, "always": true })).unwrap();
    let opened = t.join().unwrap();
    assert_eq!(opened["isError"], false, "{opened}");
    assert!(opened["content"][0]["text"].as_str().unwrap().contains("Pestaña 2"), "{opened}");

    // the list shows both, with the active one marked
    let list = call("browser_tab_list", json!({}));
    let text = list["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("ejemplo.com") && text.contains("segunda.com") && text.contains("[2] * "), "{text}");
    let (views, active) = h.team.bot_tabs("worker-1").unwrap();
    assert_eq!((views.len(), active), (2, 2), "tab 2 is on top");

    // switching puts tab 1 back on top; a missing tab says so
    assert_eq!(call("browser_tab_switch", json!({ "tab": 1 }))["isError"], false);
    assert_eq!(h.team.bot_tabs("worker-1").unwrap().1, 1);
    let miss = call("browser_tab_switch", json!({ "tab": 9 }));
    assert_eq!(miss["isError"], true, "{miss}");

    // closing a tab leaves another on top; the window is gone
    assert_eq!(call("browser_tab_close", json!({ "tab": 2 }))["isError"], false);
    assert_eq!(h.team.bot_tabs("worker-1").unwrap().1, 1);
    assert!(br.url_of("worker-1", 2).is_none(), "tab 2's window is closed");
    // and closing the last one starts over: the next browser_open opens tab 1 again
    assert_eq!(call("browser_tab_close", json!({ "tab": 1 }))["isError"], false);
    let (views, active) = h.team.bot_tabs("worker-1").unwrap();
    assert_eq!((views.len(), active), (0, 1), "no windows left; the state starts over at tab 1");
}
