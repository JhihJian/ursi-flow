use std::collections::HashSet;

use luhmann_id::{allocate_id, neighbors, ImplicitRelation, Neighbors};
use rusqlite::Connection;

use crate::error::TodoError;

fn load_used_ids(conn: &Connection, table: &str) -> Result<HashSet<String>, TodoError> {
    let sql = format!("SELECT id FROM {table}");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut used = HashSet::new();
    for row in rows {
        used.insert(row?);
    }
    Ok(used)
}

/// Allocate a task ID using the two-segment Luhmann ID algebra (`D[A-Z]*[a-z]?`).
pub fn allocate_task_id(
    conn: &Connection,
    relation: Option<&ImplicitRelation>,
) -> Result<String, TodoError> {
    let used = load_used_ids(conn, "tasks")?;
    Ok(allocate_id(&used, relation)?)
}

/// Allocate a monotonic root Luhmann ID for a new project.
pub fn allocate_project_id(conn: &Connection) -> Result<String, TodoError> {
    let used = load_used_ids(conn, "projects")?;
    Ok(allocate_id(&used, None)?)
}

/// Default root ID allocation for tasks.
pub fn generate_id(conn: &Connection) -> Result<String, TodoError> {
    allocate_task_id(conn, None)
}

/// Retrieve O(1) implicit neighborhood (`congeners` and `adjacents`) for a task ID.
pub fn task_neighbors(conn: &Connection, id: &str) -> Result<Neighbors, TodoError> {
    let used = load_used_ids(conn, "tasks")?;
    if !used.contains(id) {
        return Err(TodoError::TaskNotFound(id.to_string()));
    }
    Ok(neighbors(&used, id)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);")
            .unwrap();
        conn
    }

    #[test]
    fn allocates_monotonic_and_relational_luhmann_ids() {
        let conn = setup_db();
        let id1 = generate_id(&conn).unwrap();
        assert_eq!(id1, "1");
        conn.execute("INSERT INTO tasks (id, title) VALUES (?1, 'root 1')", [&id1])
            .unwrap();

        let id1a = allocate_task_id(
            &conn,
            Some(&ImplicitRelation::Congener {
                target: id1.clone(),
            }),
        )
        .unwrap();
        assert_eq!(id1a, "1a");
        conn.execute("INSERT INTO tasks (id, title) VALUES (?1, 'sub 1a')", [&id1a])
            .unwrap();

        let id2 = allocate_task_id(
            &conn,
            Some(&ImplicitRelation::Adjacent {
                target: id1.clone(),
            }),
        )
        .unwrap();
        assert_eq!(id2, "2");
        conn.execute("INSERT INTO tasks (id, title) VALUES (?1, 'next 2')", [&id2])
            .unwrap();

        let id1_adj = allocate_task_id(
            &conn,
            Some(&ImplicitRelation::Adjacent {
                target: id1.clone(),
            }),
        )
        .unwrap();
        assert_eq!(id1_adj, "1A");
        conn.execute("INSERT INTO tasks (id, title) VALUES (?1, 'branch 1A')", [&id1_adj])
            .unwrap();

        let nb = task_neighbors(&conn, "1").unwrap();
        assert_eq!(nb.congeners, vec!["1a"]);
        assert_eq!(nb.adjacents, vec!["1A", "2"]);
    }
}
