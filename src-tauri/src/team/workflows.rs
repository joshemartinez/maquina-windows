//! Commercial, original workflow implementation. Bot/model turns use Team's existing queue and runner.
//! There is one active step per run; independent branches are resolved in graph order.
use super::files::Attachment;
use super::routines::{next_run, validate_schedule, Schedule};
use super::runner::TurnOutput;
use super::store::{self, now_ms, Message, MsgKind, Paths, Thread};
use super::{Data, Team};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const MAX_STEPS: usize = 64;
const MAX_TEXT: usize = 60_000;
const KEEP_RUNS: usize = 100;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Condition {
    pub op: String,
    pub value: String,
    pub path: String,
}
impl Default for Condition {
    fn default() -> Self {
        Self {
            op: "contains".into(),
            value: String::new(),
            path: String::new(),
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Node {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub agent_id: String,
    pub text: String,
    pub model: String,
    pub provider: String,
    pub condition: Condition,
    pub x: f64,
    pub y: f64,
}
impl Default for Node {
    fn default() -> Self {
        Self {
            id: String::new(),
            label: String::new(),
            kind: "bot".into(),
            agent_id: String::new(),
            text: String::new(),
            model: String::new(),
            provider: String::new(),
            condition: Condition::default(),
            x: 80.0,
            y: 80.0,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub branch: String,
}
impl Default for Edge {
    fn default() -> Self {
        Self {
            from: String::new(),
            to: String::new(),
            branch: "always".into(),
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub max_seconds: u64,
}
impl Default for Graph {
    fn default() -> Self {
        Self {
            nodes: vec![],
            edges: vec![],
            max_seconds: 1800,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Workflow {
    pub id: String,
    pub name: String,
    pub draft: Graph,
    pub published: Option<Graph>,
    pub revision: u32,
    pub schedule: Schedule,
    pub paused: bool,
    pub webhook: Option<String>,
    pub next_run: Option<u64>,
    #[serde(skip_deserializing)]
    pub webhook_url: Option<String>,
    /// Earlier publications, oldest first (the newest is the current one), at most `MAX_VERSIONS`
    pub versions: Vec<WorkflowVersion>,
}
/// One publication of a workflow, kept so the user can go back to it.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkflowVersion {
    pub revision: u32,
    pub graph: Graph,
    /// 0 for a publication made before versions were kept
    pub published_at: u64,
}
pub const MAX_VERSIONS: usize = 20;
impl Default for Workflow {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            draft: Graph::default(),
            published: None,
            revision: 0,
            schedule: Schedule::Manual,
            paused: true,
            webhook: None,
            next_run: None,
            webhook_url: None,
            versions: vec![],
        }
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StepRun {
    pub status: String,
    pub output: String,
    pub error: Option<String>,
    pub thread: String,
    pub agent_id: String,
    pub attachments: Vec<Attachment>,
    pub decision: Option<bool>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: String,
    pub workflow_id: String,
    pub name: String,
    pub revision: u32,
    pub graph: Graph,
    pub input: String,
    pub source: String,
    pub status: String,
    pub steps: HashMap<String, StepRun>,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub deadline: u64,
    pub error: Option<String>,
}
impl WorkflowRun {
    fn open(&self) -> bool {
        matches!(self.status.as_str(), "running" | "waiting")
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Job {
    pub run: String,
    pub step: String,
    /// Snapshot name for live chat cards and logs, even after the run leaves retained history.
    #[serde(default)]
    pub name: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct WorkflowData {
    version: u32,
    pub list: Vec<Workflow>,
    pub runs: Vec<WorkflowRun>,
}
fn persist(paths: &Paths, data: &WorkflowData) -> Result<(), String> {
    let raw = serde_json::to_vec(&data).map_err(|e| e.to_string())?;
    store::write_atomic(&paths.root.join("workflows.json"), &raw)
}
pub(super) fn load(paths: &Paths) -> WorkflowData {
    let path = paths.root.join("workflows.json");
    let mut data: WorkflowData = match std::fs::read(&path) {
        Ok(raw) => match serde_json::from_slice::<WorkflowData>(&raw) {
            Ok(d) if d.version <= 1 => d,
            _ => {
                let _ = std::fs::rename(
                    &path,
                    path.with_extension(format!("json.unreadable-{}", now_ms())),
                );
                WorkflowData::default()
            }
        },
        Err(_) => WorkflowData::default(),
    };
    for r in data.runs.iter_mut().filter(|r| r.open()) {
        end(r, "interrupted", "La app se cerró durante la ejecución");
    }
    let _ = persist(paths, &data);
    data
}

/// Called with Data locked. These threads belong to executions, not to the user's open-task quota.
/// Use started_by so cleanup also covers older executions removed from the bounded history.
pub(super) fn archive_finished_threads(
    paths: &Paths,
    d: &mut Data,
    run: Option<&str>,
) -> Result<bool, String> {
    let active: HashSet<_> = d
        .workflows
        .runs
        .iter()
        .filter(|r| r.open())
        .map(|r| r.id.as_str())
        .collect();
    let mut changed = false;
    for (agent, threads) in &mut d.threads {
        let mut dirty = false;
        for t in threads.iter_mut().filter(|t| !t.archived) {
            if let Some(id) = t.started_by.strip_prefix("workflow:") {
                if run.map(|run| run == id).unwrap_or(true) && !active.contains(id) {
                    t.archived = true;
                    dirty = true;
                }
            }
        }
        if dirty {
            paths.save_threads(agent, threads)?;
            changed = true;
        }
    }
    Ok(changed)
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 60
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
fn bounds(g: &Graph) -> Result<(), String> {
    if g.nodes.len() > MAX_STEPS || g.edges.len() > 256 {
        return Err("Un workflow admite hasta 64 pasos y 256 conexiones".into());
    }
    if !(1..=86_400).contains(&g.max_seconds) {
        return Err("El tiempo máximo debe estar entre 1 y 86400 segundos".into());
    }
    let mut ids = HashSet::new();
    for n in &g.nodes {
        if !valid_id(&n.id) || !ids.insert(&n.id) {
            return Err("Identificador de paso inválido o repetido".into());
        }
        if !["bot", "model", "condition", "approval", "output"].contains(&n.kind.as_str()) {
            return Err("Tipo de paso desconocido".into());
        }
        if n.text.len() > MAX_TEXT
            || n.label.len() > 200
            || n.condition.value.len() > 4000
            || n.condition.path.len() > 500
            || n.model.len() > 200
            || n.provider.len() > 80
            || n.agent_id.len() > 100
            || !n.x.is_finite()
            || !n.y.is_finite()
        {
            return Err("La configuración de un paso supera sus límites".into());
        }
    }
    Ok(())
}
fn refs(text: &str) -> Result<Vec<String>, String> {
    let mut out = vec![];
    let mut rest = text;
    while let Some(i) = rest.find("{{") {
        let after = &rest[i + 2..];
        let j = after.find("}}").ok_or("Plantilla sin cerrar")?;
        let key = after[..j].trim();
        if key != "entrada" {
            let id = key
                .strip_suffix(".salida")
                .filter(|id| valid_id(id))
                .ok_or("Usa {{entrada}} o {{paso.salida}}")?;
            out.push(id.to_string());
        }
        rest = &after[j + 2..];
    }
    Ok(out)
}
pub(super) fn validate_graph(g: &Graph) -> Result<(), String> {
    bounds(g)?;
    if g.nodes.is_empty() {
        return Err("Añade al menos un paso antes de publicar".into());
    }
    let ids: HashSet<&str> = g.nodes.iter().map(|n| n.id.as_str()).collect();
    let mut edges = HashSet::new();
    for e in &g.edges {
        if !ids.contains(e.from.as_str())
            || !ids.contains(e.to.as_str())
            || !edges.insert((&e.from, &e.to, &e.branch))
        {
            return Err("Conexión inválida o repetida".into());
        }
        let parent = g.nodes.iter().find(|n| n.id == e.from).unwrap();
        if !["always", "true", "false"].contains(&e.branch.as_str())
            || (e.branch != "always" && parent.kind != "condition")
        {
            return Err("Solo una condición puede tener conexiones sí/no".into());
        }
    }
    let mut ancestors: HashMap<String, HashSet<String>> = HashMap::new();
    while ancestors.len() < g.nodes.len() {
        let before = ancestors.len();
        for n in &g.nodes {
            if ancestors.contains_key(&n.id) {
                continue;
            }
            let parents: Vec<_> = g.edges.iter().filter(|e| e.to == n.id).collect();
            if parents.iter().any(|e| !ancestors.contains_key(&e.from)) {
                continue;
            }
            let mut set = HashSet::new();
            for e in parents {
                set.insert(e.from.clone());
                set.extend(ancestors[&e.from].iter().cloned());
            }
            ancestors.insert(n.id.clone(), set);
        }
        if before == ancestors.len() {
            return Err("El grafo contiene un ciclo".into());
        }
    }
    for n in &g.nodes {
        if n.kind == "model"
            && (n.model.trim().is_empty()
                || n.model.len() > 100
                || !n
                    .model
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._:/@-[]".contains(c))
                || (!n.provider.is_empty() && n.model == "default"))
        {
            return Err("Nombre de modelo no válido".into());
        }
        if refs(&n.text)?
            .iter()
            .any(|id| !ancestors[&n.id].contains(id))
        {
            return Err(
                "Las plantillas solo pueden leer la salida de pasos anteriores conectados".into(),
            );
        }
        if n.kind == "condition" {
            match n.condition.op.as_str() {
                "contains" => (),
                "regex" => {
                    safe_regex(&n.condition.value)?;
                }
                "json_eq" => {
                    serde_json::from_str::<Value>(&n.condition.value)
                        .map_err(|_| "El valor de comparación debe ser JSON válido")?;
                    if !n.condition.path.is_empty() && !n.condition.path.starts_with('/') {
                        return Err("El campo JSON debe ser una ruta como /estado".into());
                    }
                }
                _ => return Err("Condición desconocida".into()),
            }
        }
    }
    Ok(())
}
fn safe_regex(value: &str) -> Result<Regex, String> {
    regex::RegexBuilder::new(value)
        .size_limit(1_000_000)
        .build()
        .map_err(|e| format!("Expresión regular inválida: {e}"))
}
fn render(text: &str, r: &WorkflowRun) -> Result<String, String> {
    refs(text)?;
    let mut out = String::new();
    let mut rest = text;
    while let Some(i) = rest.find("{{") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 2..];
        let j = after.find("}}").ok_or("Plantilla sin cerrar")?;
        let key = after[..j].trim();
        if key == "entrada" {
            out.push_str(&r.input);
        } else {
            out.push_str(
                &r.steps
                    .get(key.strip_suffix(".salida").unwrap())
                    .ok_or("El paso de la plantilla no existe")?
                    .output,
            );
        }
        if out.len() > MAX_TEXT {
            return Err("La plantilla supera 60000 bytes".into());
        }
        rest = &after[j + 2..];
    }
    out.push_str(rest);
    if out.len() > MAX_TEXT {
        return Err("La plantilla supera 60000 bytes".into());
    }
    Ok(out)
}
fn evaluate(n: &Node, text: &str) -> Result<bool, String> {
    match n.condition.op.as_str() {
        "contains" => Ok(text.contains(&n.condition.value)),
        "regex" => Ok(safe_regex(&n.condition.value)?.is_match(text)),
        "json_eq" => {
            let json: Value = serde_json::from_str(text)
                .map_err(|_| "La entrada de la condición no es JSON válido")?;
            let value: Value = serde_json::from_str(&n.condition.value)
                .map_err(|_| "Comparación JSON inválida")?;
            Ok(json.pointer(&n.condition.path) == Some(&value))
        }
        _ => Err("Condición desconocida".into()),
    }
}
fn end(r: &mut WorkflowRun, status: &str, error: &str) {
    r.status = status.into();
    r.error = Some(error.into());
    r.finished_at = Some(now_ms());
    for s in r
        .steps
        .values_mut()
        .filter(|s| matches!(s.status.as_str(), "pending" | "running" | "waiting"))
    {
        s.status = "failed".into();
        s.error = Some(error.into());
    }
}

impl Team {
    fn workflows_changed(&self) {
        (self.emit)("team-workflows-changed", Value::Null);
    }
    fn workflow_view(&self, mut workflow: Workflow) -> Workflow {
        workflow.webhook_url = workflow.webhook.as_ref().and_then(|token| {
            (self.mcp_port)()
                .ok()
                .map(|port| format!("http://127.0.0.1:{port}/hooks/{token}"))
        });
        workflow
    }
    pub fn workflows(&self) -> Vec<Workflow> {
        let list = self.data.lock().workflows.list.clone();
        list.into_iter().map(|w| self.workflow_view(w)).collect()
    }
    pub fn workflow_runs(&self, id: Option<&str>) -> Vec<WorkflowRun> {
        self.data
            .lock()
            .workflows
            .runs
            .iter()
            .rev()
            .filter(|r| id.map(|id| r.workflow_id == id).unwrap_or(true))
            .cloned()
            .collect()
    }
    pub fn workflow_save(&self, mut workflow: Workflow) -> Result<Workflow, String> {
        workflow.name = workflow.name.trim().into();
        if workflow.name.is_empty() || workflow.name.len() > 200 {
            return Err("El nombre del workflow debe tener entre 1 y 200 bytes".into());
        }
        bounds(&workflow.draft)?;
        validate_schedule(&workflow.schedule)?;
        if workflow.webhook.is_some() {
            (self.mcp_port)()?;
        }
        {
            let mut d = self.data.lock();
            let mut data = d.workflows.clone();
            if workflow.id.is_empty() {
                if data.list.len() >= 200 {
                    return Err("Como mucho 200 workflows".into());
                }
                workflow.id = format!("wf-{}", uuid::Uuid::new_v4().simple());
                workflow.published = None;
                workflow.revision = 0;
                workflow.versions = vec![];
            } else {
                let old = data
                    .list
                    .iter()
                    .find(|w| w.id == workflow.id)
                    .ok_or("Ese workflow ya no existe")?;
                workflow.published = old.published.clone();
                workflow.revision = old.revision;
                workflow.versions = old.versions.clone();
                workflow.webhook = workflow
                    .webhook
                    .map(|_| old.webhook.clone().unwrap_or_else(super::new_token));
            }
            if workflow.webhook.is_some() && !data.list.iter().any(|w| w.id == workflow.id) {
                workflow.webhook = Some(super::new_token());
            }
            workflow.next_run = if workflow.paused || workflow.published.is_none() {
                None
            } else {
                next_run(&workflow.schedule, now_ms())
            };
            data.list.retain(|w| w.id != workflow.id);
            data.list.push(workflow.clone());
            data.version = 1;
            persist(&self.paths, &data)?;
            d.workflows = data;
        }
        self.workflows_changed();
        Ok(self.workflow_view(workflow))
    }
    pub fn workflow_publish(&self, id: &str) -> Result<Workflow, String> {
        let workflow = {
            let mut d = self.data.lock();
            let mut data = d.workflows.clone();
            let w = data
                .list
                .iter_mut()
                .find(|w| w.id == id)
                .ok_or("Ese workflow ya no existe")?;
            validate_graph(&w.draft)?;
            for n in w
                .draft
                .nodes
                .iter()
                .filter(|n| n.kind == "bot" || n.kind == "model")
            {
                if !d.profiles.iter().any(|p| p.id == n.agent_id) {
                    return Err("Selecciona un bot existente para cada paso de bot o modelo".into());
                }
                if n.kind == "model"
                    && (n.model.trim().is_empty()
                        || (!n.provider.is_empty()
                            && !store::API_PROVIDERS.contains(&n.provider.as_str())))
                {
                    return Err("Selecciona un modelo y un proveedor válido".into());
                }
            }
            // a publication from before versions were kept becomes the first of the history
            if let (true, Some(old)) = (w.versions.is_empty(), &w.published) {
                w.versions.push(WorkflowVersion { revision: w.revision, graph: old.clone(), published_at: 0 });
            }
            w.published = Some(w.draft.clone());
            w.revision = w
                .revision
                .checked_add(1)
                .ok_or("Demasiadas publicaciones")?;
            w.versions.push(WorkflowVersion { revision: w.revision, graph: w.draft.clone(), published_at: now_ms() });
            let extra = w.versions.len().saturating_sub(MAX_VERSIONS);
            w.versions.drain(..extra);
            w.next_run = if w.paused {
                None
            } else {
                next_run(&w.schedule, now_ms())
            };
            let w = w.clone();
            persist(&self.paths, &data)?;
            d.workflows = data;
            w
        };
        self.workflows_changed();
        Ok(self.workflow_view(workflow))
    }
    /// Puts an earlier publication back as the draft; it runs only once it is published again.
    pub fn workflow_restore(&self, id: &str, revision: u32) -> Result<Workflow, String> {
        let workflow = {
            let mut d = self.data.lock();
            let mut data = d.workflows.clone();
            let w = data.list.iter_mut().find(|w| w.id == id).ok_or("Ese workflow ya no existe")?;
            let v = w.versions.iter().find(|v| v.revision == revision).ok_or("Esa versión ya no existe")?;
            w.draft = v.graph.clone();
            let w = w.clone();
            persist(&self.paths, &data)?;
            d.workflows = data;
            w
        };
        self.workflows_changed();
        Ok(self.workflow_view(workflow))
    }
    pub fn workflow_delete(&self, id: &str) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            if d.workflows
                .runs
                .iter()
                .any(|r| r.workflow_id == id && r.open())
            {
                return Err("Detén la ejecución antes de borrar el workflow".into());
            }
            let mut data = d.workflows.clone();
            let before = data.list.len();
            data.list.retain(|w| w.id != id);
            if before == data.list.len() {
                return Err("Ese workflow ya no existe".into());
            }
            persist(&self.paths, &data)?;
            d.workflows = data;
        }
        self.workflows_changed();
        Ok(())
    }
    pub fn workflow_run(
        self: &Arc<Self>,
        id: &str,
        input: &str,
        source: &str,
    ) -> Result<WorkflowRun, String> {
        if input.len() > MAX_TEXT {
            return Err("La entrada supera 60000 bytes".into());
        }
        let run = {
            let mut d = self.data.lock();
            if d.closing {
                return Err("La app se está cerrando".into());
            }
            let w = d
                .workflows
                .list
                .iter()
                .find(|w| w.id == id)
                .ok_or("Ese workflow ya no existe")?;
            if source != "manual" && w.paused {
                return Err("El workflow está en pausa".into());
            }
            let graph = w
                .published
                .clone()
                .ok_or("Publica el workflow antes de ejecutarlo")?;
            validate_graph(&graph)?;
            if d.workflows
                .runs
                .iter()
                .any(|r| r.workflow_id == id && r.open())
            {
                return Err("Este workflow ya tiene una ejecución en marcha".into());
            }
            if d.workflows.runs.iter().filter(|r| r.open()).count() >= 20 {
                return Err("Como mucho 20 workflows en marcha".into());
            }
            let now = now_ms();
            let run = WorkflowRun {
                id: format!("wr-{}", uuid::Uuid::new_v4().simple()),
                workflow_id: id.into(),
                name: w.name.clone(),
                revision: w.revision,
                steps: graph
                    .nodes
                    .iter()
                    .map(|n| {
                        (
                            n.id.clone(),
                            StepRun {
                                status: "pending".into(),
                                ..StepRun::default()
                            },
                        )
                    })
                    .collect(),
                deadline: now.saturating_add(graph.max_seconds * 1000),
                graph,
                input: input.into(),
                source: source.into(),
                status: "running".into(),
                started_at: now,
                finished_at: None,
                error: None,
            };
            let mut data = d.workflows.clone();
            while data.runs.iter().filter(|r| r.workflow_id == id).count() >= KEEP_RUNS {
                let Some(i) = data
                    .runs
                    .iter()
                    .position(|r| r.workflow_id == id && !r.open())
                else {
                    break;
                };
                data.runs.remove(i);
            }
            data.runs.push(run.clone());
            persist(&self.paths, &data)?;
            d.workflows = data;
            run
        };
        self.workflows_changed();
        self.workflow_advance(&run.id);
        Ok(self
            .workflow_runs(Some(id))
            .into_iter()
            .find(|r| r.id == run.id)
            .unwrap_or(run))
    }
    /// Must be called with Data locked by deliver; prevents a cancelled run enqueueing a late step.
    pub(super) fn workflow_job_live(d: &Data, job: &Job) -> bool {
        d.workflows.runs.iter().any(|r| {
            r.id == job.run
                && r.open()
                && r.deadline > now_ms()
                && r.steps
                    .get(&job.step)
                    .map(|s| s.status == "running")
                    .unwrap_or(false)
        })
    }
    pub(super) fn workflow_model(d: &Data, job: &Job) -> Option<Node> {
        d.workflows
            .runs
            .iter()
            .find(|r| r.id == job.run)?
            .graph
            .nodes
            .iter()
            .find(|n| n.id == job.step && n.kind == "model")
            .cloned()
    }
    pub(super) fn workflow_prompt(&self, msg: &Message) -> Option<String> {
        let job = msg.workflow.as_ref()?;
        let d = self.data.lock();
        let run = d.workflows.runs.iter().find(|r| r.id == job.run)?;
        let node = run.graph.nodes.iter().find(|n| n.id == job.step)?;
        let label = if node.label.is_empty() {
            &node.id
        } else {
            &node.label
        };
        Some(format!(
            "[Maquina · paso «{label}» del workflow «{}» · ejecución automática]\n\n{}",
            run.name, msg.text
        ))
    }
    fn workflow_advance(self: &Arc<Self>, id: &str) {
        loop {
            let action: Option<(Node, String, Vec<Attachment>)> = {
                let mut d = self.data.lock();
                let Some(r) = d.workflows.runs.iter_mut().find(|r| r.id == id && r.open()) else {
                    return;
                };
                if r.deadline <= now_ms() {
                    drop(d);
                    let _ = self.workflow_end(
                        id,
                        "timed_out",
                        "Se agotó el tiempo máximo de ejecución",
                    );
                    return;
                }
                if r.steps
                    .values()
                    .any(|s| s.status == "running" || s.status == "waiting")
                {
                    return;
                }
                let node = r
                    .graph
                    .nodes
                    .iter()
                    .find(|n| {
                        r.steps[&n.id].status == "pending"
                            && r.graph.edges.iter().filter(|e| e.to == n.id).all(|e| {
                                matches!(r.steps[&e.from].status.as_str(), "succeeded" | "skipped")
                            })
                    })
                    .cloned();
                if let Some(n) = node {
                    let incoming: Vec<_> = r
                        .graph
                        .edges
                        .iter()
                        .filter(|e| e.to == n.id)
                        .cloned()
                        .collect();
                    let enabled = incoming.is_empty()
                        || incoming.iter().any(|e| {
                            let s = &r.steps[&e.from];
                            s.status == "succeeded"
                                && (e.branch == "always" || s.decision == Some(e.branch == "true"))
                        });
                    if !enabled {
                        r.steps.get_mut(&n.id).unwrap().status = "skipped".into();
                        None
                    } else {
                        let text = match render(&n.text, r) {
                            Ok(t) => t,
                            Err(e) => {
                                end(r, "failed", &e);
                                String::new()
                            }
                        };
                        if !r.open() {
                            None
                        } else {
                            let mut seen_files = HashSet::new();
                            let files = incoming
                                .iter()
                                .filter(|e| {
                                    let parent = &r.steps[&e.from];
                                    parent.status == "succeeded"
                                        && (e.branch == "always"
                                            || parent.decision == Some(e.branch == "true"))
                                })
                                .flat_map(|e| r.steps[&e.from].attachments.clone())
                                .filter(|a| seen_files.insert(a.path.clone()))
                                .collect::<Vec<_>>();
                            let s = r.steps.get_mut(&n.id).unwrap();
                            match n.kind.as_str() {
                                "bot" | "model" => {
                                    s.status = "running".into();
                                    Some((n, text, files))
                                }
                                "approval" => {
                                    s.status = "waiting".into();
                                    s.output = text;
                                    s.attachments = files;
                                    r.status = "waiting".into();
                                    Some((n, String::new(), vec![]))
                                }
                                "condition" => {
                                    match evaluate(&n, &text) {
                                        Ok(b) => {
                                            s.decision = Some(b);
                                            s.output = text;
                                            s.attachments = files;
                                            s.status = "succeeded".into();
                                        }
                                        Err(e) => end(r, "failed", &e),
                                    };
                                    None
                                }
                                _ => {
                                    s.status = "succeeded".into();
                                    s.output = text;
                                    s.attachments = files;
                                    None
                                }
                            }
                        }
                    }
                } else {
                    if r.steps
                        .values()
                        .all(|s| matches!(s.status.as_str(), "succeeded" | "skipped"))
                    {
                        r.status = "succeeded".into();
                        r.finished_at = Some(now_ms());
                    } else {
                        end(r, "failed", "No se puede avanzar en este grafo");
                    }
                    None
                }
            };
            // Persist before exposing approval or dispatching a bot. Never emit/deliver while locked.
            if let Err(e) = self.persist_workflow_progress(id) {
                let _ = self.workflow_end(id, "failed", &e);
                self.workflows_changed();
                return;
            }
            self.workflows_changed();
            match action {
                Some((n, _, _)) if n.kind == "approval" => {
                    let pending = {
                        let d = self.data.lock();
                        d.workflows.runs.iter().find(|r| r.id == id && r.status == "waiting" && r.steps.get(&n.id).map(|s| s.status == "waiting").unwrap_or(false)).map(|r| json!({"id": r.id, "step": n.id, "name": r.name, "question": r.steps[&n.id].output}))
                    };
                    if let Some(payload) = pending {
                        (self.emit)("team-workflow-approval", payload);
                    }
                    return;
                }
                Some((n, text, files)) => {
                    let result = self.workflow_dispatch(id, &n, &text, &files);
                    if let Err(e) = result {
                        let expired = self
                            .data
                            .lock()
                            .workflows
                            .runs
                            .iter()
                            .any(|r| r.id == id && r.deadline <= now_ms());
                        let (status, reason) = if expired {
                            ("timed_out", "Se agotó el tiempo máximo de ejecución")
                        } else {
                            ("failed", e.as_str())
                        };
                        let _ = self.workflow_end(id, status, reason);
                    }
                    return;
                }
                None => {
                    if !self
                        .data
                        .lock()
                        .workflows
                        .runs
                        .iter()
                        .any(|r| r.id == id && r.open())
                    {
                        return;
                    }
                }
            }
        }
    }
    fn persist_workflow_progress(&self, id: &str) -> Result<(), String> {
        let mut d = self.data.lock();
        let saved = persist(&self.paths, &d.workflows);
        if let Err(e) = &saved {
            if let Some(r) = d.workflows.runs.iter_mut().find(|r| r.id == id) {
                end(r, "failed", e);
            }
        }
        let archived = archive_finished_threads(&self.paths, &mut d, Some(id));
        drop(d);
        if matches!(archived, Ok(true)) {
            self.changed();
        }
        saved.and(archived.map(|_| ()))
    }
    fn workflow_dispatch(
        self: &Arc<Self>,
        id: &str,
        n: &Node,
        text: &str,
        files: &[Attachment],
    ) -> Result<(), String> {
        if files.len() > 10 {
            return Err("Como mucho 10 adjuntos por paso".into());
        }
        let (thread, name) = {
            let mut d = self.data.lock();
            let r = d
                .workflows
                .runs
                .iter()
                .find(|r| r.id == id && r.open())
                .ok_or("Ejecución detenida")?;
            if !d.profiles.iter().any(|p| p.id == n.agent_id) {
                return Err("El bot de este paso ya no existe".into());
            }
            let existing = r
                .steps
                .values()
                .find(|s| s.agent_id == n.agent_id && !s.thread.is_empty())
                .map(|s| s.thread.clone());
            let title = format!("{} · {}", r.name, &id[3..11]);
            let name = r.name.clone();
            let thread = if let Some(thread) = existing {
                thread
            } else {
                let list = d.threads.entry(n.agent_id.clone()).or_default();
                let now = now_ms();
                let tid = store::new_thread_id();
                list.push(Thread {
                    id: tid.clone(),
                    title,
                    created_at: now,
                    updated_at: now,
                    read_at: now,
                    started_by: format!("workflow:{id}"),
                    ..Thread::default()
                });
                self.paths.save_threads(&n.agent_id, list)?;
                tid
            };
            let r = d.workflows.runs.iter_mut().find(|r| r.id == id).unwrap();
            let s = r.steps.get_mut(&n.id).unwrap();
            s.thread = thread.clone();
            s.agent_id = n.agent_id.clone();
            persist(&self.paths, &d.workflows)?;
            (thread, name)
        };
        let mut msg = Message::new(
            &n.agent_id,
            "maquina",
            &n.agent_id,
            MsgKind::In,
            text,
        )
        .in_thread(&thread);
        msg.workflow = Some(Job {
            run: id.into(),
            step: n.id.clone(),
            name,
        });
        msg.attachments = self.give_files(&n.agent_id, files);
        if msg.attachments.len() != files.len() {
            return Err("No se pudieron copiar los adjuntos del paso anterior".into());
        }
        self.deliver(msg)
    }
    pub(super) fn workflow_turn_done(
        self: &Arc<Self>,
        msg: &Message,
        result: &Result<TurnOutput, String>,
        files: &[Attachment],
    ) {
        let Some(job) = &msg.workflow else { return };
        let advance = {
            let mut d = self.data.lock();
            let Some(r) = d
                .workflows
                .runs
                .iter_mut()
                .find(|r| r.id == job.run && r.open())
            else {
                return;
            };
            if r.deadline <= now_ms() {
                end(r, "timed_out", "Se agotó el tiempo máximo de ejecución");
                false
            } else if let Some(s) = r.steps.get_mut(&job.step).filter(|s| s.status == "running") {
                match result {
                    Ok(out) if out.text.len() <= MAX_TEXT => {
                        s.status = "succeeded".into();
                        s.output = out.text.clone();
                        s.attachments = files.to_vec();
                        true
                    }
                    Ok(_) => {
                        end(r, "failed", "La salida del paso supera 60000 bytes");
                        false
                    }
                    Err(e) => {
                        end(r, "failed", e);
                        false
                    }
                }
            } else {
                false
            }
        };
        let saved = self.persist_workflow_progress(&job.run).is_ok();
        self.workflows_changed();
        if advance && saved {
            self.workflow_advance(&job.run);
        }
    }
    pub(super) fn workflow_dropped(&self, msg: &Message, why: &str) {
        if let Some(job) = &msg.workflow {
            let _ = self.workflow_end(&job.run, "cancelled", why);
        }
    }
    fn workflow_end(&self, id: &str, status: &str, reason: &str) -> Result<(), String> {
        let (lanes, saved) = {
            let mut d = self.data.lock();
            let r = d
                .workflows
                .runs
                .iter_mut()
                .find(|r| r.id == id)
                .ok_or("Esa ejecución ya no existe")?;
            if !r.open() {
                return Ok(());
            }
            let lanes: Vec<_> = r
                .steps
                .values()
                .filter(|s| s.status == "running" && !s.thread.is_empty())
                .map(|s| (s.agent_id.clone(), s.thread.clone()))
                .collect();
            end(r, status, reason);
            let saved = persist(&self.paths, &d.workflows);
            let archived = archive_finished_threads(&self.paths, &mut d, Some(id));
            (lanes, saved.and(archived.map(|_| ())))
        };
        for (agent, thread) in lanes {
            self.stop(&agent, Some(&thread));
        }
        self.changed();
        self.workflows_changed();
        saved
    }
    pub fn workflow_cancel(&self, id: &str) -> Result<(), String> {
        self.workflow_end(id, "cancelled", "Workflow detenido por el usuario")
    }
    pub fn workflow_approve(
        self: &Arc<Self>,
        id: &str,
        step: &str,
        approved: bool,
    ) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            let mut data = d.workflows.clone();
            let r = data
                .runs
                .iter_mut()
                .find(|r| r.id == id && r.open())
                .ok_or("Esa ejecución ya no está en marcha")?;
            if r.deadline <= now_ms() {
                drop(d);
                self.workflow_end(id, "timed_out", "Se agotó el tiempo máximo de ejecución")?;
                return Err("La aprobación caducó".into());
            }
            let s = r
                .steps
                .get_mut(step)
                .filter(|s| s.status == "waiting")
                .ok_or("Esa aprobación ya no está pendiente")?;
            if approved {
                s.status = "succeeded".into();
                s.decision = Some(true);
                r.status = "running".into();
            } else {
                end(r, "cancelled", "El usuario rechazó la aprobación");
            }
            persist(&self.paths, &data)?;
            d.workflows = data;
            archive_finished_threads(&self.paths, &mut d, Some(id))?;
        }
        self.changed();
        self.workflows_changed();
        if approved {
            self.workflow_advance(id);
        }
        Ok(())
    }
    pub fn fire_workflow_webhook(self: &Arc<Self>, token: &str, body: &str) -> bool {
        let id = self
            .data
            .lock()
            .workflows
            .list
            .iter()
            .find(|w| !w.paused && w.webhook.as_deref() == Some(token))
            .map(|w| w.id.clone());
        id.map(|id| self.workflow_run(&id, body, "webhook").is_ok())
            .unwrap_or(false)
    }
    pub fn workflows_tick(self: &Arc<Self>, now: u64) {
        let (expired, due) = {
            let mut d = self.data.lock();
            if d.closing {
                return;
            }
            let expired = d
                .workflows
                .runs
                .iter()
                .filter(|r| r.open() && r.deadline <= now)
                .map(|r| r.id.clone())
                .collect::<Vec<_>>();
            let mut due = vec![];
            for w in &mut d.workflows.list {
                if !w.paused && w.next_run.map(|t| t <= now).unwrap_or(false) {
                    due.push(w.id.clone());
                    w.next_run = next_run(&w.schedule, now);
                    // Unlike a routine, do not pause before dispatching a once schedule.
                }
            }
            if !due.is_empty() && persist(&self.paths, &d.workflows).is_err() {
                due.clear();
            }
            (expired, due)
        };
        for id in expired {
            let _ = self.workflow_end(&id, "timed_out", "Se agotó el tiempo máximo de ejecución");
        }
        for id in due {
            let _ = self.workflow_run(&id, "", "schedule");
        }
    }
}

use super::{blocking, TeamState};
use tauri::State;
#[tauri::command]
pub async fn team_workflows(state: State<'_, TeamState>) -> Result<Vec<Workflow>, String> {
    Ok(state.0.workflows())
}
#[tauri::command]
pub async fn team_workflow_save(
    state: State<'_, TeamState>,
    workflow: Workflow,
) -> Result<Workflow, String> {
    let t = state.0.clone();
    blocking(move || t.workflow_save(workflow)).await?
}
#[tauri::command]
pub async fn team_workflow_publish(
    state: State<'_, TeamState>,
    id: String,
) -> Result<Workflow, String> {
    let t = state.0.clone();
    blocking(move || t.workflow_publish(&id)).await?
}
#[tauri::command]
pub async fn team_workflow_restore(state: State<'_, TeamState>, id: String, revision: u32) -> Result<Workflow, String> {
    let t = state.0.clone();
    blocking(move || t.workflow_restore(&id, revision)).await?
}
#[tauri::command]
pub async fn team_workflow_delete(state: State<'_, TeamState>, id: String) -> Result<(), String> {
    let t = state.0.clone();
    blocking(move || t.workflow_delete(&id)).await?
}
#[tauri::command]
pub async fn team_workflow_run(
    state: State<'_, TeamState>,
    id: String,
    input: String,
) -> Result<WorkflowRun, String> {
    let t = state.0.clone();
    blocking(move || t.workflow_run(&id, &input, "manual")).await?
}
#[tauri::command]
pub async fn team_workflow_runs(
    state: State<'_, TeamState>,
    id: Option<String>,
) -> Result<Vec<WorkflowRun>, String> {
    Ok(state.0.workflow_runs(id.as_deref()))
}
#[tauri::command]
pub async fn team_workflow_cancel(state: State<'_, TeamState>, id: String) -> Result<(), String> {
    let t = state.0.clone();
    blocking(move || t.workflow_cancel(&id)).await?
}
#[tauri::command]
pub async fn team_workflow_approve(
    state: State<'_, TeamState>,
    id: String,
    step: String,
    approved: bool,
) -> Result<(), String> {
    let t = state.0.clone();
    blocking(move || t.workflow_approve(&id, &step, approved)).await?
}
