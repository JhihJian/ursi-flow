use anyhow::{bail, Result};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, Row, ToSql};
use std::path::Path;
use std::time::Duration;
use todo_core::{Project, Status, Task};

use crate::resolver::{resolve_project_id, UNKNOWN_PROJECT_ID, UNKNOWN_PROJECT_NAME};

const TASK_FIELDS: [&str; 20] = [
    "id",
    "title",
    "creator",
    "created_at",
    "priority",
    "tags",
    "parent_id",
    "pre_id",
    "due",
    "status",
    "assignee",
    "blocked_reason",
    "result",
    "artifacts",
    "log",
    "started_at",
    "finished_at",
    "content",
    "project_id",
    "updated_at",
];

const PROJECT_FIELDS: [&str; 6] = [
    "id",
    "name",
    "description",
    "path",
    "created_at",
    "updated_at",
];

struct Columns {
    fields: Vec<&'static str>,
}

impl Columns {
    fn load(conn: &Connection, table: &str, wanted: &[&'static str]) -> Result<Self> {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let existing = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<std::result::Result<Vec<String>, rusqlite::Error>>()?;

        if existing.is_empty() {
            bail!("Todo database is missing '{table}' table");
        }

        let fields = wanted
            .iter()
            .copied()
            .filter(|f| existing.iter().any(|col| col == f))
            .collect();
        Ok(Self { fields })
    }

    fn has(&self, field: &str) -> bool {
        self.fields.contains(&field)
    }

    fn select_list(&self) -> String {
        self.fields.join(", ")
    }
}

fn opt_text(columns: &Columns, row: &Row<'_>, field: &str) -> rusqlite::Result<Option<String>> {
    if columns.has(field) {
        row.get(field)
    } else {
        Ok(None)
    }
}

fn opt_datetime(
    columns: &Columns,
    row: &Row<'_>,
    field: &str,
) -> rusqlite::Result<Option<DateTime<Utc>>> {
    match opt_text(columns, row, field)? {
        Some(raw) => DateTime::parse_from_rfc3339(&raw)
            .map(|dt| Some(dt.with_timezone(&Utc)))
            .map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            }),
        None => Ok(None),
    }
}

fn read_project(row: &Row<'_>, columns: &Columns) -> rusqlite::Result<Project> {
    Ok(Project {
        id: opt_text(columns, row, "id")?.unwrap_or_default(),
        name: opt_text(columns, row, "name")?.unwrap_or_default(),
        description: opt_text(columns, row, "description")?,
        path: opt_text(columns, row, "path")?,
        created_at: opt_datetime(columns, row, "created_at")?.unwrap_or_else(Utc::now),
        updated_at: opt_datetime(columns, row, "updated_at")?,
    })
}

fn insert_project(conn: &Connection, project: &Project, columns: &Columns) -> Result<()> {
    let mut names = Vec::new();
    let mut values: Vec<Box<dyn ToSql>> = Vec::new();

    for &field in &columns.fields {
        names.push(field);
        let value: Box<dyn ToSql> = match field {
            "id" => Box::new(project.id.clone()),
            "name" => Box::new(project.name.clone()),
            "description" => Box::new(project.description.clone()),
            "path" => Box::new(project.path.clone()),
            "created_at" => Box::new(project.created_at.to_rfc3339()),
            "updated_at" => Box::new(project.updated_at.map(|d| d.to_rfc3339())),
            _ => continue,
        };
        values.push(value);
    }

    let placeholders = vec!["?"; names.len()].join(", ");
    let sql = format!(
        "INSERT INTO projects ({}) VALUES ({})",
        names.join(", "),
        placeholders
    );
    let refs: Vec<&dyn ToSql> = values.iter().map(Box::as_ref).collect();
    conn.execute(&sql, refs.as_slice())?;
    Ok(())
}

fn insert_task(conn: &Connection, task: &Task, columns: &Columns) -> Result<()> {
    let mut names = Vec::new();
    let mut values: Vec<Box<dyn ToSql>> = Vec::new();

    for &field in &columns.fields {
        names.push(field);
        let value: Box<dyn ToSql> = match field {
            "id" => Box::new(task.id.clone()),
            "title" => Box::new(task.title.clone()),
            "creator" => Box::new(task.creator.to_string()),
            "created_at" => Box::new(task.created_at.to_rfc3339()),
            "priority" => Box::new(task.priority.to_string()),
            "tags" => Box::new(serde_json::to_string(&task.tags)?),
            "parent_id" => Box::new(task.parent_id.clone()),
            "pre_id" => Box::new(task.pre_id.clone()),
            "due" => Box::new(task.due.map(|d| d.to_rfc3339())),
            "status" => Box::new(task.status.to_string()),
            "assignee" => Box::new(task.assignee.as_ref().map(|a| a.to_string())),
            "blocked_reason" => Box::new(task.blocked_reason.clone()),
            "result" => Box::new(task.result.clone()),
            "artifacts" => Box::new(serde_json::to_string(&task.artifacts)?),
            "log" => Box::new(task.log.clone()),
            "started_at" => Box::new(task.started_at.map(|d| d.to_rfc3339())),
            "finished_at" => Box::new(task.finished_at.map(|d| d.to_rfc3339())),
            "content" => Box::new(task.content.clone()),
            "project_id" => Box::new(task.project_id.clone()),
            "updated_at" => Box::new(task.updated_at.map(|d| d.to_rfc3339())),
            _ => continue,
        };
        values.push(value);
    }

    let placeholders = vec!["?"; names.len()].join(", ");
    let sql = format!(
        "INSERT INTO tasks ({}) VALUES ({})",
        names.join(", "),
        placeholders
    );
    let refs: Vec<&dyn ToSql> = values.iter().map(Box::as_ref).collect();
    conn.execute(&sql, refs.as_slice())?;
    Ok(())
}

fn ensure_unknown_project(conn: &Connection, columns: &Columns) -> Result<String> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM projects WHERE id = ?1 OR name = ?2 ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END LIMIT 1",
            [UNKNOWN_PROJECT_ID, UNKNOWN_PROJECT_NAME],
            |row| row.get(0),
        )
        .ok();
    if let Some(id) = existing {
        return Ok(id);
    }

    let mut project = Project::new(UNKNOWN_PROJECT_ID, UNKNOWN_PROJECT_NAME);
    project.description = Some("Built-in project for unmatched tasks".to_string());
    insert_project(conn, &project, columns)?;
    Ok(project.id)
}

pub struct DoneOutcome {
    pub task_id: String,
    pub project_id: String,
    pub project_name: String,
}

pub fn create_done_task_local(
    db_path: &Path,
    project_name: Option<&str>,
    project_uri: &str,
    title: &str,
    record: &str,
    result: &str,
    home: Option<&str>,
) -> Result<DoneOutcome> {
    if !db_path.exists() {
        bail!("Local todo database not found: {}", db_path.display());
    }
    let conn = Connection::open(db_path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;

    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;

    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM projects ORDER BY created_at DESC",
        project_cols.select_list()
    ))?;
    let projects = stmt
        .query_map([], |row| read_project(row, &project_cols))?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    let mut resolved_id = resolve_project_id(&projects, project_name, project_uri, home);
    let resolved_name = if resolved_id == UNKNOWN_PROJECT_ID {
        resolved_id = ensure_unknown_project(&conn, &project_cols)?;
        UNKNOWN_PROJECT_NAME.to_string()
    } else {
        projects
            .iter()
            .find(|p| p.id == resolved_id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| resolved_id.clone())
    };

    let now = Utc::now();
    let mut task = Task::new(todo_core::generate_id(&conn)?, title);
    task.project_id = Some(resolved_id.clone());
    task.status = Status::Done;
    task.started_at = Some(now);
    task.finished_at = Some(now);
    task.log = Some(record.to_string());
    task.result = Some(result.to_string());

    insert_task(&conn, &task, &task_cols)?;

    Ok(DoneOutcome {
        task_id: task.id,
        project_id: resolved_id,
        project_name: resolved_name,
    })
}

pub fn check_local_health(db_path: &Path) -> Result<(i64, i64)> {
    if !db_path.exists() {
        bail!("Local todo database not found: {}", db_path.display());
    }
    let conn = Connection::open(db_path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    let project_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM projects", [], |row| row.get(0))?;
    let task_count: i64 = conn.query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get(0))?;
    Ok((project_count, task_count))
}
