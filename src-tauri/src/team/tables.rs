//! Shared data tables: small typed tables every bot can read and (unless the user locks a table) write, and the user
//! sees and edits in Bots → Tablas. A customer list, an inventory, a tracker of anything the team keeps track of.
//! Each table is one JSON file in `tables/`, kept in memory while the app runs.

use super::store::{now_ms, write_atomic, Paths};
use super::{parse_caller, Team};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};

pub const MAX_TABLES: usize = 50;
pub const MAX_COLUMNS: usize = 40;
pub const MAX_ROWS: usize = 10_000;
const MAX_CELL: usize = 10_000;
const MAX_BYTES: usize = 10 * 1024 * 1024;
/// Rows a bot gets in one read
const READ_LIMIT: usize = 200;
pub const KINDS: [&str; 4] = ["text", "number", "bool", "date"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Column {
    pub name: String,
    /// text, number, bool or date
    pub kind: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Row {
    pub id: String,
    /// column name -> value (a missing column is empty)
    pub values: Map<String, Value>,
    pub created_at: u64,
    pub updated_at: u64,
    /// "user" or the bot that changed it last
    pub updated_by: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Table {
    pub id: String,
    pub name: String,
    pub description: String,
    pub columns: Vec<Column>,
    pub rows: Vec<Row>,
    /// Whether bots may change it (they can always read it)
    pub bots_write: bool,
    pub created_by: String,
    pub created_at: u64,
    pub updated_at: u64,
}

impl Default for Table {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            description: String::new(),
            columns: vec![],
            rows: vec![],
            bots_write: true,
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TableSummary {
    pub id: String,
    pub name: String,
    pub description: String,
    pub columns: Vec<Column>,
    pub rows: usize,
    pub bots_write: bool,
    pub created_by: String,
    pub updated_at: u64,
}

impl Table {
    fn summary(&self) -> TableSummary {
        TableSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            columns: self.columns.clone(),
            rows: self.rows.len(),
            bots_write: self.bots_write,
            created_by: self.created_by.clone(),
            updated_at: self.updated_at,
        }
    }

    fn column(&self, name: &str) -> Option<&Column> {
        self.columns.iter().find(|c| c.name.eq_ignore_ascii_case(name.trim()))
    }

    /// Values as they are stored: known columns, typed; null or "" clears a cell.
    fn clean(&self, input: &Map<String, Value>) -> Result<Map<String, Value>, String> {
        let mut out = Map::new();
        for (k, v) in input {
            let col = self.column(k).ok_or_else(|| format!("La tabla «{}» no tiene la columna «{k}»", self.name))?;
            if let Some(v) = coerce(&col.kind, v).map_err(|e| format!("«{}»: {e}", col.name))? {
                out.insert(col.name.clone(), v);
            } else {
                out.insert(col.name.clone(), Value::Null);
            }
        }
        Ok(out)
    }
}

/// A value for a column of this kind; Ok(None) for an empty cell.
fn coerce(kind: &str, v: &Value) -> Result<Option<Value>, String> {
    if v.is_null() || v.as_str().map(|s| s.trim().is_empty()).unwrap_or(false) {
        return Ok(None);
    }
    match kind {
        "number" => {
            let n = match v {
                Value::Number(n) => n.as_f64(),
                Value::String(s) => s.trim().replace(',', ".").parse::<f64>().ok(),
                _ => None,
            };
            let n = n.filter(|n| n.is_finite()).ok_or("debe ser un número")?;
            // whole numbers stay whole: 80, not 80.0
            let num = if n.fract() == 0.0 && n.abs() < 1e15 { serde_json::Number::from(n as i64) } else { serde_json::Number::from_f64(n).ok_or("debe ser un número")? };
            Ok(Some(Value::Number(num)))
        }
        "bool" => match v {
            Value::Bool(b) => Ok(Some(Value::Bool(*b))),
            Value::Number(n) => Ok(Some(Value::Bool(n.as_f64().unwrap_or(0.0) != 0.0))),
            Value::String(s) => match s.trim().to_lowercase().as_str() {
                "true" | "sí" | "si" | "yes" | "1" | "x" => Ok(Some(Value::Bool(true))),
                "false" | "no" | "0" => Ok(Some(Value::Bool(false))),
                _ => Err("debe ser sí o no".into()),
            },
            _ => Err("debe ser sí o no".into()),
        },
        "date" => {
            let s = v.as_str().ok_or("debe ser una fecha AAAA-MM-DD")?.trim();
            let ok = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
                || chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M").is_ok()
                || chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").is_ok();
            if ok {
                Ok(Some(Value::String(s.replace(' ', "T"))))
            } else {
                Err("debe ser una fecha AAAA-MM-DD (o AAAA-MM-DDTHH:MM)".into())
            }
        }
        _ => {
            let s = match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            if s.chars().count() > MAX_CELL {
                return Err(format!("como mucho {MAX_CELL} caracteres"));
            }
            Ok(Some(Value::String(s)))
        }
    }
}

fn check_columns(cols: Vec<Column>) -> Result<Vec<Column>, String> {
    if cols.len() > MAX_COLUMNS {
        return Err(format!("Como mucho {MAX_COLUMNS} columnas"));
    }
    let mut out: Vec<Column> = vec![];
    for c in cols {
        let name = c.name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() || name.chars().count() > 60 {
            return Err("Cada columna necesita un nombre de hasta 60 caracteres".into());
        }
        if out.iter().any(|x| x.name.eq_ignore_ascii_case(&name)) {
            return Err(format!("La columna «{name}» está repetida"));
        }
        let kind = if c.kind.is_empty() { "text".to_string() } else { c.kind.to_lowercase() };
        if !KINDS.contains(&kind.as_str()) {
            return Err(format!("Tipo de columna desconocido: {kind} (text, number, bool o date)"));
        }
        out.push(Column { name, kind });
    }
    Ok(out)
}

fn dir(paths: &Paths) -> PathBuf {
    paths.root.join("tables")
}

pub(super) fn load(paths: &Paths) -> Vec<Table> {
    let mut list: Vec<Table> = std::fs::read_dir(dir(paths))
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
        .filter_map(|e| serde_json::from_slice::<Table>(&std::fs::read(e.path()).ok()?).ok())
        .filter(|t| !t.id.is_empty())
        .collect();
    list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    list
}

fn persist(paths: &Paths, t: &Table) -> Result<(), String> {
    let raw = serde_json::to_vec(t).map_err(|e| e.to_string())?;
    if raw.len() > MAX_BYTES {
        return Err(format!("La tabla superaría {} MB", MAX_BYTES / 1024 / 1024));
    }
    std::fs::create_dir_all(dir(paths)).map_err(|e| e.to_string())?;
    write_atomic(&dir(paths).join(format!("{}.json", t.id)), &raw)
}

fn short_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..10].to_string()
}

/// Orders two cells: empty last, numbers by value, the rest as text.
fn cmp_cells(a: Option<&Value>, b: Option<&Value>) -> Ordering {
    match (a.filter(|v| !v.is_null()), b.filter(|v| !v.is_null())) {
        (None, None) => Ordering::Equal,
        (None, _) => Ordering::Greater,
        (_, None) => Ordering::Less,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64().unwrap_or(0.0).total_cmp(&y.as_f64().unwrap_or(0.0)),
        (Some(x), Some(y)) => cell_text(x).to_lowercase().cmp(&cell_text(y).to_lowercase()),
    }
}

fn cell_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(true) => "sí".into(),
        Value::Bool(false) => "no".into(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// A CSV field, quoted when it needs it.
fn csv(s: &str) -> String {
    if s.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Query {
    /// column -> value: rows whose cell equals it (text without case)
    #[serde(rename = "where")]
    pub filter: Map<String, Value>,
    /// rows where any cell contains this text
    pub search: String,
    pub sort: String,
    pub desc: bool,
    pub limit: usize,
    pub offset: usize,
}

impl Team {
    fn tables_changed(&self, id: &str) {
        (self.emit)("team-tables-changed", json!({ "id": id }));
    }

    /// The table named by id or by name (a bot may use either).
    fn find_table(list: &[Table], key: &str) -> Option<usize> {
        let key = key.trim();
        list.iter().position(|t| t.id == key).or_else(|| list.iter().position(|t| t.name.eq_ignore_ascii_case(key)))
    }

    /// Changes one table under the lock and saves it; `by` is "user" or a bot.
    fn edit_table<T>(&self, key: &str, by: &str, f: impl FnOnce(&mut Table) -> Result<T, String>) -> Result<T, String> {
        let (id, out) = {
            let mut d = self.data.lock();
            let i = Self::find_table(&d.tables, key).ok_or_else(|| format!("No hay ninguna tabla «{key}»"))?;
            if by != "user" && !d.tables[i].bots_write {
                return Err(format!("La tabla «{}» es de solo lectura para los bots", d.tables[i].name));
            }
            let mut t = d.tables[i].clone();
            let out = f(&mut t)?;
            t.updated_at = now_ms();
            persist(&self.paths, &t)?;
            let id = t.id.clone();
            d.tables[i] = t;
            (id, out)
        };
        self.tables_changed(&id);
        Ok(out)
    }

    pub fn tables(&self) -> Vec<TableSummary> {
        self.data.lock().tables.iter().map(Table::summary).collect()
    }

    pub fn table(&self, key: &str) -> Result<Table, String> {
        let d = self.data.lock();
        Self::find_table(&d.tables, key).map(|i| d.tables[i].clone()).ok_or_else(|| format!("No hay ninguna tabla «{key}»"))
    }

    pub fn table_create(&self, name: &str, description: &str, columns: Vec<Column>, by: &str) -> Result<Table, String> {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() || name.chars().count() > 80 {
            return Err("La tabla necesita un nombre de hasta 80 caracteres".into());
        }
        let columns = check_columns(columns)?;
        if columns.is_empty() {
            return Err("La tabla necesita al menos una columna".into());
        }
        let t = {
            let mut d = self.data.lock();
            if d.tables.len() >= MAX_TABLES {
                return Err(format!("Como mucho {MAX_TABLES} tablas"));
            }
            if d.tables.iter().any(|t| t.name.eq_ignore_ascii_case(&name)) {
                return Err(format!("Ya hay una tabla «{name}»"));
            }
            let now = now_ms();
            let t = Table {
                id: format!("tb-{}", short_id()),
                name,
                description: description.trim().chars().take(1000).collect(),
                columns,
                created_by: by.to_string(),
                created_at: now,
                updated_at: now,
                ..Table::default()
            };
            persist(&self.paths, &t)?;
            d.tables.push(t.clone());
            d.tables.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
            t
        };
        self.tables_changed(&t.id);
        Ok(t)
    }

    /// Name, description and whether bots may change it (the user's settings of a table).
    pub fn table_save_meta(&self, id: &str, name: &str, description: &str, bots_write: bool) -> Result<TableSummary, String> {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() || name.chars().count() > 80 {
            return Err("La tabla necesita un nombre de hasta 80 caracteres".into());
        }
        if self.data.lock().tables.iter().any(|t| t.id != id && t.name.eq_ignore_ascii_case(&name)) {
            return Err(format!("Ya hay una tabla «{name}»"));
        }
        self.edit_table(id, "user", |t| {
            t.name = name;
            t.description = description.trim().chars().take(1000).collect();
            t.bots_write = bots_write;
            Ok(t.summary())
        })
    }

    pub fn table_add_column(&self, key: &str, column: Column, by: &str) -> Result<Column, String> {
        self.edit_table(key, by, |t| {
            let mut cols = t.columns.clone();
            cols.push(column);
            t.columns = check_columns(cols)?;
            Ok(t.columns.last().cloned().unwrap_or_default())
        })
    }

    /// Removes a column and its cells (the user only).
    pub fn table_remove_column(&self, id: &str, name: &str) -> Result<(), String> {
        self.edit_table(id, "user", |t| {
            let before = t.columns.len();
            t.columns.retain(|c| c.name != name);
            if t.columns.len() == before {
                return Err("Esa columna ya no existe".into());
            }
            if t.columns.is_empty() {
                return Err("La tabla necesita al menos una columna".into());
            }
            for r in t.rows.iter_mut() {
                r.values.remove(name);
            }
            Ok(())
        })
    }

    pub fn table_delete(&self, id: &str) -> Result<(), String> {
        {
            let mut d = self.data.lock();
            let i = d.tables.iter().position(|t| t.id == id).ok_or("Esa tabla ya no existe")?;
            let _ = std::fs::remove_file(dir(&self.paths).join(format!("{id}.json")));
            d.tables.remove(i);
        }
        self.tables_changed(id);
        Ok(())
    }

    pub fn table_insert(&self, key: &str, rows: Vec<Map<String, Value>>, by: &str) -> Result<Vec<Row>, String> {
        if rows.is_empty() {
            return Err("No hay filas que añadir".into());
        }
        self.edit_table(key, by, |t| {
            if t.rows.len() + rows.len() > MAX_ROWS {
                return Err(format!("La tabla no puede pasar de {MAX_ROWS} filas"));
            }
            let now = now_ms();
            let mut added = vec![];
            for r in &rows {
                let mut values = t.clean(r)?;
                values.retain(|_, v| !v.is_null());
                added.push(Row { id: short_id(), values, created_at: now, updated_at: now, updated_by: by.to_string() });
            }
            t.rows.extend(added.iter().cloned());
            Ok(added)
        })
    }

    /// Changes some cells of a row; null or "" empties a cell.
    pub fn table_update_row(&self, key: &str, row: &str, values: Map<String, Value>, by: &str) -> Result<Row, String> {
        self.edit_table(key, by, |t| {
            let clean = t.clean(&values)?;
            let r = t.rows.iter_mut().find(|r| r.id == row).ok_or_else(|| format!("No hay ninguna fila «{row}»"))?;
            for (k, v) in clean {
                if v.is_null() {
                    r.values.remove(&k);
                } else {
                    r.values.insert(k, v);
                }
            }
            r.updated_at = now_ms();
            r.updated_by = by.to_string();
            Ok(r.clone())
        })
    }

    pub fn table_delete_rows(&self, key: &str, ids: &[String], by: &str) -> Result<usize, String> {
        self.edit_table(key, by, |t| {
            let before = t.rows.len();
            t.rows.retain(|r| !ids.contains(&r.id));
            Ok(before - t.rows.len())
        })
    }

    /// Matching rows (a page of them) and how many match in all.
    pub fn table_query(&self, key: &str, q: &Query) -> Result<(Vec<Row>, usize), String> {
        let t = self.table(key)?;
        let filter = t.clean(&q.filter)?;
        let search = q.search.trim().to_lowercase();
        let mut rows: Vec<Row> = t
            .rows
            .into_iter()
            .filter(|r| {
                filter.iter().all(|(k, want)| match (r.values.get(k), want) {
                    (None, Value::Null) => true,
                    (Some(have), Value::String(w)) => cell_text(have).eq_ignore_ascii_case(w),
                    (Some(have), w) => have == w,
                    _ => false,
                })
            })
            .filter(|r| search.is_empty() || r.values.values().any(|v| cell_text(v).to_lowercase().contains(&search)))
            .collect();
        if !q.sort.is_empty() {
            let col = t.columns.iter().find(|c| c.name.eq_ignore_ascii_case(&q.sort)).map(|c| c.name.clone()).ok_or_else(|| format!("No existe la columna «{}»", q.sort))?;
            rows.sort_by(|a, b| {
                let o = cmp_cells(a.values.get(&col), b.values.get(&col));
                if q.desc {
                    o.reverse()
                } else {
                    o
                }
            });
        }
        let total = rows.len();
        let limit = if q.limit == 0 { usize::MAX } else { q.limit };
        Ok((rows.into_iter().skip(q.offset).take(limit).collect(), total))
    }

    /// Saves a table as CSV in `dir`; returns the file's path.
    pub fn table_export_to(&self, id: &str, dir: &Path) -> Result<String, String> {
        let t = self.table(id)?;
        let mut s = String::from("\u{feff}");
        s.push_str(&t.columns.iter().map(|c| csv(&c.name)).collect::<Vec<_>>().join(","));
        s.push_str("\r\n");
        for r in &t.rows {
            s.push_str(&t.columns.iter().map(|c| csv(&r.values.get(&c.name).map(cell_text).unwrap_or_default())).collect::<Vec<_>>().join(","));
            s.push_str("\r\n");
        }
        let name = super::files::safe_name(&format!("{}.csv", t.name));
        let path = dir.join(name);
        std::fs::write(&path, s).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    }

    /* ---------- tools ---------- */

    pub(super) fn tool_table(&self, caller: &str, name: &str, args: &Value) -> Result<String, String> {
        let (agent, _) = parse_caller(caller);
        let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let table = s("table");
        let obj = |k: &str| args.get(k).and_then(Value::as_object).cloned().unwrap_or_default();
        let show = |r: &Row| {
            let mut o = r.values.clone();
            o.insert("_id".into(), Value::String(r.id.clone()));
            Value::Object(o)
        };
        match name {
            "table_list" => {
                let list: Vec<Value> = self
                    .tables()
                    .iter()
                    .map(|t| json!({ "id": t.id, "name": t.name, "description": t.description, "columns": t.columns, "rows": t.rows, "botsCanWrite": t.bots_write }))
                    .collect();
                Ok(if list.is_empty() { "There are no tables yet.".into() } else { serde_json::to_string(&list).unwrap_or_default() })
            }
            "table_create" => {
                let columns: Vec<Column> = serde_json::from_value(args.get("columns").cloned().unwrap_or(Value::Null)).map_err(|_| "`columns`: a list of {name, kind}".to_string())?;
                let t = self.table_create(&s("name"), &s("description"), columns, agent)?;
                Ok(format!("Table «{}» created (id {}).", t.name, t.id))
            }
            "table_read" => {
                let mut q: Query = serde_json::from_value(args.clone()).unwrap_or_default();
                q.limit = if q.limit == 0 { 50 } else { q.limit.min(READ_LIMIT) };
                let (rows, total) = self.table_query(&table, &q)?;
                let shown: Vec<Value> = rows.iter().map(show).collect();
                Ok(json!({ "total": total, "offset": q.offset, "rows": shown }).to_string())
            }
            "table_insert" => {
                let rows: Vec<Map<String, Value>> = match args.get("rows") {
                    Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_object().cloned()).collect(),
                    _ => vec![],
                };
                if rows.len() > 500 {
                    return Err("Como mucho 500 filas por llamada".into());
                }
                let added = self.table_insert(&table, rows, agent)?;
                Ok(format!("{} row(s) added: {}", added.len(), added.iter().map(|r| r.id.as_str()).collect::<Vec<_>>().join(", ")))
            }
            "table_update" => {
                let r = self.table_update_row(&table, &s("row"), obj("values"), agent)?;
                Ok(format!("Row updated: {}", show(&r)))
            }
            "table_delete_rows" => {
                let ids: Vec<String> = args.get("rows").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
                let n = self.table_delete_rows(&table, &ids, agent)?;
                Ok(format!("{n} row(s) deleted."))
            }
            "table_add_column" => {
                let c = self.table_add_column(&table, Column { name: s("name"), kind: s("kind") }, agent)?;
                Ok(format!("Column «{}» ({}) added.", c.name, c.kind))
            }
            _ => Err(format!("Unknown tool: {name}")),
        }
    }

    pub(super) fn table_tool_defs() -> Vec<Value> {
        let obj = |props: Value, required: Value| json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false });
        let column = json!({ "type": "object", "properties": { "name": { "type": "string" }, "kind": { "type": "string", "enum": KINDS } }, "required": ["name"] });
        vec![
            json!({ "name": "table_list", "description": "Lists the team's shared data tables with their columns.", "inputSchema": obj(json!({}), json!([])) }),
            json!({
                "name": "table_create",
                "description": "Creates a shared data table for the team (a list of customers, an inventory, a tracker). Column kinds: text, number, bool, date (YYYY-MM-DD).",
                "inputSchema": obj(json!({ "name": { "type": "string" }, "description": { "type": "string" }, "columns": { "type": "array", "items": column } }), json!(["name", "columns"]))
            }),
            json!({
                "name": "table_read",
                "description": "Reads rows of a table (by id or name). `where`: column -> exact value; `search`: text in any cell; `sort` + `desc`; `limit` (max 200) and `offset`. Each row has its `_id`.",
                "inputSchema": obj(json!({
                    "table": { "type": "string" }, "where": { "type": "object" }, "search": { "type": "string" }, "sort": { "type": "string" },
                    "desc": { "type": "boolean" }, "limit": { "type": "integer" }, "offset": { "type": "integer" }
                }), json!(["table"]))
            }),
            json!({ "name": "table_insert", "description": "Adds rows to a table: a list of objects, column -> value.", "inputSchema": obj(json!({ "table": { "type": "string" }, "rows": { "type": "array", "items": { "type": "object" } } }), json!(["table", "rows"])) }),
            json!({ "name": "table_update", "description": "Changes cells of one row (`row` is its _id); null or \"\" empties a cell.", "inputSchema": obj(json!({ "table": { "type": "string" }, "row": { "type": "string" }, "values": { "type": "object" } }), json!(["table", "row", "values"])) }),
            json!({ "name": "table_delete_rows", "description": "Deletes rows by their _id.", "inputSchema": obj(json!({ "table": { "type": "string" }, "rows": { "type": "array", "items": { "type": "string" } } }), json!(["table", "rows"])) }),
            json!({ "name": "table_add_column", "description": "Adds a column to a table.", "inputSchema": obj(json!({ "table": { "type": "string" }, "name": { "type": "string" }, "kind": { "type": "string", "enum": KINDS } }), json!(["table", "name"])) }),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_follow_their_column() {
        assert_eq!(coerce("number", &json!("1,5")).unwrap(), Some(json!(1.5)));
        assert!(coerce("number", &json!("mucho")).is_err());
        assert_eq!(coerce("number", &json!("80")).unwrap(), Some(json!(80)));
        assert_eq!(coerce("bool", &json!("Sí")).unwrap(), Some(json!(true)));
        assert_eq!(coerce("date", &json!("2026-11-05")).unwrap(), Some(json!("2026-11-05")));
        assert_eq!(coerce("date", &json!("2026-11-05 09:30")).unwrap(), Some(json!("2026-11-05T09:30")));
        assert!(coerce("date", &json!("mañana")).is_err());
        assert_eq!(coerce("text", &json!(42)).unwrap(), Some(json!("42")));
        assert_eq!(coerce("text", &json!("")).unwrap(), None);
        assert!(check_columns(vec![Column { name: "a".into(), kind: "text".into() }, Column { name: "A".into(), kind: "text".into() }]).is_err());
        assert!(check_columns(vec![Column { name: "a".into(), kind: "money".into() }]).is_err());
        assert_eq!(csv("a,\"b\""), "\"a,\"\"b\"\"\"");
    }
}
