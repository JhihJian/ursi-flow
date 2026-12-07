use anyhow::{bail, Result};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, Row, ToSql};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::str::FromStr;
use std::time::Duration;
use todo_core::{
    allocate_project_id, allocate_task_id, parse_id, search_tasks, task_neighbors, Creator,
    ImplicitRelation, Neighbors, Priority, Project, Status, Task, TaskSearchHit,
    TransitionContext,
};

use crate::ops::{
    build_merge_plan, build_reindex_plan, parse_clearable, resolve_opt_temp_id,
    resolve_project_filter, resolve_temp_id, validate_no_cycles, MergeOutcome, ReindexOutcome,
    SubmitOp, SubmitOutcome, SubmitPayload, TaskFilter, TaskUpdate,
};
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
    parent_id: Option<&str>,
    pre_id: Option<&str>,
) -> Result<DoneOutcome> {
    let conn = open_local_conn(db_path)?;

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

    if let Some(pid) = parent_id {
        ensure_task_exists(&conn, pid)?;
    }
    if let Some(pid) = pre_id {
        ensure_task_exists(&conn, pid)?;
    }

    let relation = if let Some(pid) = parent_id {
        parse_id(pid).map(|_| ImplicitRelation::Congener {
            target: pid.to_string(),
        })
    } else if let Some(pid) = pre_id {
        parse_id(pid).map(|_| ImplicitRelation::Adjacent {
            target: pid.to_string(),
        })
    } else {
        None
    };

    let now = Utc::now();
    let mut task = Task::new(allocate_task_id(&conn, relation.as_ref())?, title);
    task.project_id = Some(resolved_id.clone());
    task.parent_id = parent_id.map(str::to_string);
    task.pre_id = pre_id.map(str::to_string);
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

fn open_local_conn(db_path: &Path) -> Result<Connection> {
    if !db_path.exists() {
        bail!("Local todo database not found: {}", db_path.display());
    }
    let conn = Connection::open(db_path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    Ok(conn)
}

fn opt_json_vec(columns: &Columns, row: &Row<'_>, field: &str) -> rusqlite::Result<Vec<String>> {
    match opt_text(columns, row, field)? {
        Some(raw) if !raw.trim().is_empty() => {
            serde_json::from_str(&raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })
        }
        _ => Ok(Vec::new()),
    }
}

fn read_task(row: &Row<'_>, columns: &Columns) -> rusqlite::Result<Task> {
    let creator_raw = opt_text(columns, row, "creator")?.unwrap_or_else(|| "human".to_string());
    let creator = Creator::from_str(&creator_raw).unwrap_or(Creator::Human);
    let priority_raw = opt_text(columns, row, "priority")?.unwrap_or_else(|| "medium".to_string());
    let priority = Priority::from_str(&priority_raw).unwrap_or(Priority::Medium);
    let status_raw = opt_text(columns, row, "status")?.unwrap_or_else(|| "pending".to_string());
    let status = Status::from_str(&status_raw).unwrap_or(Status::Pending);
    let assignee = opt_text(columns, row, "assignee")?.and_then(|s| Creator::from_str(&s).ok());

    Ok(Task {
        id: opt_text(columns, row, "id")?.unwrap_or_default(),
        title: opt_text(columns, row, "title")?.unwrap_or_default(),
        content: opt_text(columns, row, "content")?,
        project_id: opt_text(columns, row, "project_id")?,
        creator,
        created_at: opt_datetime(columns, row, "created_at")?.unwrap_or_else(Utc::now),
        priority,
        tags: opt_json_vec(columns, row, "tags")?,
        parent_id: opt_text(columns, row, "parent_id")?,
        pre_id: opt_text(columns, row, "pre_id")?,
        due: opt_datetime(columns, row, "due")?,
        status,
        assignee,
        blocked_reason: opt_text(columns, row, "blocked_reason")?,
        result: opt_text(columns, row, "result")?,
        artifacts: opt_json_vec(columns, row, "artifacts")?,
        log: opt_text(columns, row, "log")?,
        started_at: opt_datetime(columns, row, "started_at")?,
        finished_at: opt_datetime(columns, row, "finished_at")?,
        updated_at: opt_datetime(columns, row, "updated_at")?,
    })
}

fn task_column_value(task: &Task, field: &str) -> Result<Option<Box<dyn ToSql>>> {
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
        _ => return Ok(None),
    };
    Ok(Some(value))
}

fn update_task_row(conn: &Connection, task: &Task, columns: &Columns) -> Result<()> {
    let mut assignments = Vec::new();
    let mut values: Vec<Box<dyn ToSql>> = Vec::new();
    for &field in &columns.fields {
        if field == "id" {
            continue;
        }
        if let Some(val) = task_column_value(task, field)? {
            assignments.push(format!("{field} = ?"));
            values.push(val);
        }
    }
    values.push(Box::new(task.id.clone()));
    let sql = format!("UPDATE tasks SET {} WHERE id = ?", assignments.join(", "));
    let refs: Vec<&dyn ToSql> = values.iter().map(Box::as_ref).collect();
    conn.execute(&sql, refs.as_slice())?;
    Ok(())
}

fn read_task_by_id(conn: &Connection, columns: &Columns, id: &str) -> Result<Task> {
    let sql = format!("SELECT {} FROM tasks WHERE id = ?", columns.select_list());
    conn.query_row(&sql, [id], |row| read_task(row, columns))
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => anyhow::anyhow!("Task not found: {id}"),
            other => anyhow::Error::new(other),
        })
}

fn read_all_projects(conn: &Connection, columns: &Columns) -> Result<Vec<Project>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM projects ORDER BY created_at DESC",
        columns.select_list()
    ))?;
    let projects = stmt
        .query_map([], |row| read_project(row, columns))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(projects)
}

fn read_all_tasks(conn: &Connection, columns: &Columns) -> Result<Vec<Task>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM tasks ORDER BY
            CASE WHEN status = 'done' THEN 1 ELSE 0 END,
            CASE WHEN status = 'done' THEN NULL
                 ELSE CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END
            END,
            CASE WHEN status = 'done' THEN NULL ELSE created_at END ASC,
            finished_at DESC",
        columns.select_list()
    ))?;
    let tasks = stmt
        .query_map([], |row| read_task(row, columns))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(tasks)
}

fn ensure_task_exists(conn: &Connection, id: &str) -> Result<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM tasks WHERE id = ?", [id], |r| {
        r.get(0)
    })?;
    if count == 0 {
        bail!("Referenced task not found: {id}");
    }
    Ok(())
}

fn ensure_project_exists(conn: &Connection, id: &str) -> Result<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM projects WHERE id = ?", [id], |r| {
        r.get(0)
    })?;
    if count == 0 {
        bail!("Project not found: {id}");
    }
    Ok(())
}

fn apply_task_update_in_conn(
    conn: &Connection,
    task_cols: &Columns,
    projects: &[Project],
    id: &str,
    update: &TaskUpdate,
) -> Result<Task> {
    let mut task = read_task_by_id(conn, task_cols, id)?;

    if let Some(title) = &update.title {
        let trimmed = title.trim();
        if trimmed.is_empty() {
            bail!("Task title cannot be empty");
        }
        task.title = trimmed.to_string();
    }
    if let Some(priority) = &update.priority {
        task.priority = priority.clone();
    }
    if let Some(project_opt) = &update.project_id {
        task.project_id = match project_opt {
            Some(raw) => {
                let resolved = resolve_project_filter(projects, raw).unwrap_or_else(|| raw.clone());
                ensure_project_exists(conn, &resolved)?;
                Some(resolved)
            }
            None => None,
        };
    }
    if let Some(parent_opt) = &update.parent_id {
        task.parent_id = match parent_opt {
            Some(pid) => {
                if pid == id {
                    bail!("parent_id cannot point at the task itself");
                }
                ensure_task_exists(conn, pid)?;
                Some(pid.clone())
            }
            None => None,
        };
    }
    if let Some(pre_opt) = &update.pre_id {
        task.pre_id = match pre_opt {
            Some(pid) => {
                if pid == id {
                    bail!("pre_id cannot point at the task itself");
                }
                ensure_task_exists(conn, pid)?;
                Some(pid.clone())
            }
            None => None,
        };
    }
    if let Some(status) = update.status.clone() {
        task.transition(
            status,
            TransitionContext {
                result: update.result.clone().flatten(),
                ..Default::default()
            },
        )?;
    }
    if let Some(log_opt) = &update.log {
        task.log = log_opt.clone();
    }
    if let Some(result_opt) = &update.result {
        task.result = result_opt.clone();
    }
    task.updated_at = Some(Utc::now());

    update_task_row(conn, &task, task_cols)?;
    Ok(task)
}

pub fn list_projects_local(db_path: &Path) -> Result<Vec<Project>> {
    let conn = open_local_conn(db_path)?;
    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    read_all_projects(&conn, &project_cols)
}

pub fn create_project_local(
    db_path: &Path,
    name: &str,
    path: Option<String>,
    description: Option<String>,
) -> Result<Project> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        bail!("Project name cannot be empty");
    }
    let conn = open_local_conn(db_path)?;
    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    let id = allocate_project_id(&conn)?;
    let mut project = Project::new(id, trimmed);
    project.path = path;
    project.description = description;
    insert_project(&conn, &project, &project_cols)?;
    Ok(project)
}

pub fn update_project_local(
    db_path: &Path,
    id: &str,
    name: Option<String>,
    path: Option<Option<String>>,
    description: Option<Option<String>>,
) -> Result<Project> {
    let conn = open_local_conn(db_path)?;
    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    let sql = format!("SELECT {} FROM projects WHERE id = ?", project_cols.select_list());
    let mut project = conn
        .query_row(&sql, [id], |row| read_project(row, &project_cols))
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => anyhow::anyhow!("Project not found: {id}"),
            other => anyhow::Error::new(other),
        })?;

    if let Some(n) = name {
        let trimmed = n.trim();
        if trimmed.is_empty() {
            bail!("Project name cannot be empty");
        }
        project.name = trimmed.to_string();
    }
    if let Some(p) = path {
        project.path = p;
    }
    if let Some(d) = description {
        project.description = d;
    }
    project.updated_at = Some(Utc::now());

    let mut assignments = Vec::new();
    let mut values: Vec<Box<dyn ToSql>> = Vec::new();
    for &field in &project_cols.fields {
        if field == "id" {
            continue;
        }
        let val: Box<dyn ToSql> = match field {
            "name" => Box::new(project.name.clone()),
            "description" => Box::new(project.description.clone()),
            "path" => Box::new(project.path.clone()),
            "created_at" => Box::new(project.created_at.to_rfc3339()),
            "updated_at" => Box::new(project.updated_at.map(|d| d.to_rfc3339())),
            _ => continue,
        };
        assignments.push(format!("{field} = ?"));
        values.push(val);
    }
    values.push(Box::new(project.id.clone()));
    let update_sql = format!("UPDATE projects SET {} WHERE id = ?", assignments.join(", "));
    let refs: Vec<&dyn ToSql> = values.iter().map(Box::as_ref).collect();
    conn.execute(&update_sql, refs.as_slice())?;
    Ok(project)
}

pub fn list_tasks_local(db_path: &Path, filter: &TaskFilter) -> Result<Vec<Task>> {
    let conn = open_local_conn(db_path)?;
    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    let projects = read_all_projects(&conn, &project_cols)?;
    let resolved_project = filter
        .project
        .as_deref()
        .and_then(|q| resolve_project_filter(&projects, q));

    let tasks = read_all_tasks(&conn, &task_cols)?;
    let filtered = tasks
        .into_iter()
        .filter(|t| {
            if let Some(pid) = &resolved_project {
                if t.project_id.as_deref() != Some(pid.as_str()) {
                    return false;
                }
            }
            if let Some(status) = &filter.status {
                if &t.status != status {
                    return false;
                }
            }
            true
        })
        .collect();
    Ok(filtered)
}

pub fn get_task_local(db_path: &Path, id: &str) -> Result<Task> {
    let conn = open_local_conn(db_path)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    read_task_by_id(&conn, &task_cols, id)
}

pub fn update_task_local(db_path: &Path, id: &str, update: &TaskUpdate) -> Result<Task> {
    let conn = open_local_conn(db_path)?;
    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    let projects = read_all_projects(&conn, &project_cols)?;
    apply_task_update_in_conn(&conn, &task_cols, &projects, id, update)
}

pub fn delete_tasks_local(db_path: &Path, ids: &[String]) -> Result<Vec<String>> {
    if ids.is_empty() {
        bail!("At least one task ID is required");
    }
    let mut conn = open_local_conn(db_path)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    let tx = conn.transaction()?;

    for id in ids {
        read_task_by_id(&tx, &task_cols, id)?;
    }

    for id in ids {
        if task_cols.has("parent_id") {
            tx.execute(
                "UPDATE tasks SET parent_id = NULL WHERE parent_id = ?",
                [id],
            )?;
        }
        if task_cols.has("pre_id") {
            tx.execute("UPDATE tasks SET pre_id = NULL WHERE pre_id = ?", [id])?;
        }
        tx.execute("DELETE FROM tasks WHERE id = ?", [id])?;
    }

    tx.commit()?;
    Ok(ids.to_vec())
}

pub fn merge_tasks_local(
    db_path: &Path,
    target_id: &str,
    source_ids: &[String],
    title: Option<String>,
    record: Option<String>,
    result: Option<String>,
    dry_run: bool,
) -> Result<MergeOutcome> {
    let mut conn = open_local_conn(db_path)?;
    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    let projects = read_all_projects(&conn, &project_cols)?;

    let tx = conn.transaction()?;
    let all_tasks = read_all_tasks(&tx, &task_cols)?;
    let plan = build_merge_plan(target_id, source_ids, &all_tasks, title, record, result)?;

    if !dry_run {
        let target_update = TaskUpdate {
            title: Some(plan.title.clone()),
            log: Some(plan.log.clone()),
            result: Some(plan.result.clone()),
            pre_id: plan.target_pre_id.clone(),
            ..Default::default()
        };
        apply_task_update_in_conn(&tx, &task_cols, &projects, &plan.target_id, &target_update)?;

        for redirect in &plan.redirects {
            let redirect_update = TaskUpdate {
                parent_id: redirect.parent_id.clone(),
                pre_id: redirect.pre_id.clone(),
                ..Default::default()
            };
            apply_task_update_in_conn(&tx, &task_cols, &projects, &redirect.task_id, &redirect_update)?;
        }

        for sid in &plan.source_ids {
            tx.execute("DELETE FROM tasks WHERE id = ?", [sid])?;
        }
        tx.commit()?;
    }

    Ok(MergeOutcome { dry_run, plan })
}

pub fn neighbors_task_local(db_path: &Path, id: &str) -> Result<Neighbors> {
    let conn = open_local_conn(db_path)?;
    Ok(task_neighbors(&conn, id)?)
}

pub fn search_tasks_local(
    db_path: &Path,
    query: &str,
    filter: &TaskFilter,
    limit: usize,
) -> Result<Vec<TaskSearchHit>> {
    let conn = open_local_conn(db_path)?;
    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    let projects = read_all_projects(&conn, &project_cols)?;
    let resolved_project = filter
        .project
        .as_deref()
        .and_then(|q| resolve_project_filter(&projects, q));

    let all_tasks = read_all_tasks(&conn, &task_cols)?;
    let all_ids: HashSet<String> = all_tasks.iter().map(|t| t.id.clone()).collect();
    let candidates: Vec<Task> = all_tasks
        .into_iter()
        .filter(|t| {
            if let Some(pid) = &resolved_project {
                if t.project_id.as_deref() != Some(pid.as_str()) {
                    return false;
                }
            }
            if let Some(status) = &filter.status {
                if &t.status != status {
                    return false;
                }
            }
            true
        })
        .collect();

    Ok(search_tasks(&candidates, &all_ids, query, limit.clamp(1, 50)))
}

pub fn submit_ops_local(
    db_path: &Path,
    payload: &SubmitPayload,
    dry_run: bool,
) -> Result<SubmitOutcome> {
    if payload.ops.is_empty() {
        bail!("ops list cannot be empty");
    }
    let mut conn = open_local_conn(db_path)?;
    let project_cols = Columns::load(&conn, "projects", &PROJECT_FIELDS)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    let projects = read_all_projects(&conn, &project_cols)?;

    let tx = conn.transaction()?;
    let mut assigned_ids: HashMap<String, String> = HashMap::new();
    let mut operations_applied = 0usize;

    for op in &payload.ops {
        match op {
            SubmitOp::Create {
                temp_id,
                title,
                status,
                priority,
                project,
                parent_id,
                pre_id,
                record,
                log,
                result,
            } => {
                let trimmed = title.trim();
                if trimmed.is_empty() {
                    bail!("Task title cannot be empty");
                }
                let resolved_parent = match parent_id {
                    Some(raw) => {
                        let pid = resolve_temp_id(raw, &assigned_ids)?;
                        ensure_task_exists(&tx, &pid)?;
                        Some(pid)
                    }
                    None => None,
                };
                let resolved_pre = match pre_id {
                    Some(raw) => {
                        let pid = resolve_temp_id(raw, &assigned_ids)?;
                        ensure_task_exists(&tx, &pid)?;
                        Some(pid)
                    }
                    None => None,
                };
                let relation = if let Some(pid) = &resolved_parent {
                    parse_id(pid).map(|_| ImplicitRelation::Congener { target: pid.clone() })
                } else if let Some(pid) = &resolved_pre {
                    parse_id(pid).map(|_| ImplicitRelation::Adjacent { target: pid.clone() })
                } else {
                    None
                };

                let new_id = allocate_task_id(&tx, relation.as_ref())?;
                let mut task = Task::new(new_id.clone(), trimmed);
                if let Some(proj) = project {
                    let pid = resolve_project_filter(&projects, proj).unwrap_or_else(|| proj.clone());
                    ensure_project_exists(&tx, &pid)?;
                    task.project_id = Some(pid);
                }
                if let Some(p) = priority {
                    task.priority = Priority::from_str(p).map_err(|e| anyhow::anyhow!("{e}"))?;
                }
                task.parent_id = resolved_parent;
                task.pre_id = resolved_pre;
                task.log = record.clone().or_else(|| log.clone());
                task.result = result.clone();

                if let Some(st) = status {
                    let target_status = Status::from_str(st).map_err(|e| anyhow::anyhow!("{e}"))?;
                    let now = Utc::now();
                    match target_status {
                        Status::Pending => {}
                        Status::InProgress => {
                            task.status = Status::InProgress;
                            task.started_at = Some(now);
                        }
                        Status::Done => {
                            if task.result.as_deref().map_or(true, |s| s.trim().is_empty()) {
                                bail!("result is required when creating a done task");
                            }
                            task.status = Status::Done;
                            task.started_at = Some(now);
                            task.finished_at = Some(now);
                        }
                    }
                }

                insert_task(&tx, &task, &task_cols)?;
                if let Some(tid) = temp_id {
                    if !tid.starts_with('$') {
                        bail!("tempId must start with '$': {tid}");
                    }
                    if assigned_ids.insert(tid.clone(), new_id).is_some() {
                        bail!("Duplicate tempId: {tid}");
                    }
                }
            }
            SubmitOp::Update {
                id,
                title,
                status,
                priority,
                project,
                parent_id,
                pre_id,
                record,
                log,
                result,
            } => {
                let target_id = resolve_temp_id(id, &assigned_ids)?;
                let mut upd = TaskUpdate {
                    title: title.clone(),
                    parent_id: resolve_opt_temp_id(parent_id, &assigned_ids)?,
                    pre_id: resolve_opt_temp_id(pre_id, &assigned_ids)?,
                    log: record.clone().or_else(|| log.clone()),
                    result: result.clone(),
                    ..Default::default()
                };
                if let Some(s) = status {
                    upd.status = Some(Status::from_str(s).map_err(|e| anyhow::anyhow!("{e}"))?);
                }
                if let Some(p) = priority {
                    upd.priority =
                        Some(Priority::from_str(p).map_err(|e| anyhow::anyhow!("{e}"))?);
                }
                if let Some(proj_opt) = project {
                    upd.project_id = Some(proj_opt.as_deref().and_then(parse_clearable));
                }
                apply_task_update_in_conn(&tx, &task_cols, &projects, &target_id, &upd)?;
            }
            SubmitOp::Merge {
                into,
                sources,
                title,
                record,
                log,
                result,
            } => {
                let target_id = resolve_temp_id(into, &assigned_ids)?;
                let mut resolved_sources = Vec::with_capacity(sources.len());
                for s in sources {
                    resolved_sources.push(resolve_temp_id(s, &assigned_ids)?);
                }
                let all_tasks = read_all_tasks(&tx, &task_cols)?;
                let plan = build_merge_plan(
                    &target_id,
                    &resolved_sources,
                    &all_tasks,
                    title.clone(),
                    record.clone().or_else(|| log.clone()),
                    result.clone(),
                )?;
                let target_update = TaskUpdate {
                    title: Some(plan.title.clone()),
                    log: Some(plan.log.clone()),
                    result: Some(plan.result.clone()),
                    pre_id: plan.target_pre_id.clone(),
                    ..Default::default()
                };
                apply_task_update_in_conn(&tx, &task_cols, &projects, &plan.target_id, &target_update)?;
                for redirect in &plan.redirects {
                    let redirect_update = TaskUpdate {
                        parent_id: redirect.parent_id.clone(),
                        pre_id: redirect.pre_id.clone(),
                        ..Default::default()
                    };
                    apply_task_update_in_conn(
                        &tx,
                        &task_cols,
                        &projects,
                        &redirect.task_id,
                        &redirect_update,
                    )?;
                }
                for sid in &plan.source_ids {
                    tx.execute("DELETE FROM tasks WHERE id = ?", [sid])?;
                }
            }
            SubmitOp::Rm { ids } => {
                for raw in ids {
                    let id = resolve_temp_id(raw, &assigned_ids)?;
                    read_task_by_id(&tx, &task_cols, &id)?;
                    if task_cols.has("parent_id") {
                        tx.execute("UPDATE tasks SET parent_id = NULL WHERE parent_id = ?", [&id])?;
                    }
                    if task_cols.has("pre_id") {
                        tx.execute("UPDATE tasks SET pre_id = NULL WHERE pre_id = ?", [&id])?;
                    }
                    tx.execute("DELETE FROM tasks WHERE id = ?", [&id])?;
                }
            }
        }
        operations_applied += 1;
    }

    let final_tasks = read_all_tasks(&tx, &task_cols)?;
    validate_no_cycles(&final_tasks)?;

    if !dry_run {
        tx.commit()?;
    }

    Ok(SubmitOutcome {
        dry_run,
        assigned_ids,
        operations_applied,
    })
}

pub fn reindex_tasks_local(db_path: &Path, dry_run: bool) -> Result<ReindexOutcome> {
    let mut conn = open_local_conn(db_path)?;
    let task_cols = Columns::load(&conn, "tasks", &TASK_FIELDS)?;
    let tx = conn.transaction()?;
    tx.pragma_update(None, "defer_foreign_keys", "ON")?;
    let tasks = read_all_tasks(&tx, &task_cols)?;
    let mappings = build_reindex_plan(&tasks)?;
    let total = mappings.len();

    if !dry_run && !mappings.is_empty() {
        let map: HashMap<&str, &str> = mappings
            .iter()
            .map(|m| (m.old_id.as_str(), m.new_id.as_str()))
            .collect();

        // 第一阶段：加临时前缀，避免旧 ID 与新 ID 重叠导致主键冲突，并更新 parent_id / pre_id。
        for task in &tasks {
            let new_id = map
                .get(task.id.as_str())
                .ok_or_else(|| anyhow::anyhow!("Missing reindex mapping for {}", task.id))?;
            let tmp_id = format!("__reindex_{new_id}");
            let new_parent = task
                .parent_id
                .as_deref()
                .and_then(|p| map.get(p).copied())
                .map(str::to_string);
            let new_pre = task
                .pre_id
                .as_deref()
                .and_then(|p| map.get(p).copied())
                .map(str::to_string);

            tx.execute(
                "UPDATE tasks SET id = ?1, parent_id = ?2, pre_id = ?3 WHERE id = ?4",
                rusqlite::params![tmp_id, new_parent, new_pre, task.id],
            )?;
        }

        // 第二阶段：去掉临时前缀，落定最终 ursi-id。
        for m in &mappings {
            let tmp_id = format!("__reindex_{}", m.new_id);
            tx.execute(
                "UPDATE tasks SET id = ?1 WHERE id = ?2",
                rusqlite::params![m.new_id, tmp_id],
            )?;
        }
        tx.commit()?;
    }

    Ok(ReindexOutcome {
        dry_run,
        total,
        mappings,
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
