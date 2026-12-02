//! 结构化数据文件的只读查询。

use std::time::Duration;

use rusqlite::{types::ValueRef, Connection, OpenFlags};

use crate::error::{ResourceError, Result};
use crate::path_guard::resolve_inside_root;
use crate::types::{SqlValue, SqliteQueryOutput};

pub fn sqlite_query(root: &str, segments: &[String], sql: &str, params: &[SqlValue]) -> Result<SqliteQueryOutput> {
    if sql.trim().is_empty() {
        return Err(ResourceError::bad_request("SQL 不能为空"));
    }
    let target = resolve_inside_root(root, segments)?.1;
    if !target.is_file() {
        return Err(ResourceError::bad_request("SQLite 目标必须是文件"));
    }
    let conn = Connection::open_with_flags(
        &target,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| ResourceError::io(500, format!("打开 SQLite 失败：{e}")))?;
    let _ = conn.busy_timeout(Duration::from_millis(2000));
    let _ = conn.pragma_update(None, "query_only", true);
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| ResourceError::bad_request(format!("SQL 语法或表错误：{e}")))?;
    let columns: Vec<String> = (0..stmt.column_count())
        .map(|i| stmt.column_name(i).unwrap_or("").to_string())
        .collect();
    let params: Vec<rusqlite::types::Value> = params
        .iter()
        .map(|p| match p {
            SqlValue::Null => rusqlite::types::Value::Null,
            SqlValue::Int(i) => rusqlite::types::Value::Integer(*i),
            SqlValue::Float(f) => rusqlite::types::Value::Real(*f),
            SqlValue::Text(s) => rusqlite::types::Value::Text(s.clone()),
            SqlValue::Blob(b) => rusqlite::types::Value::Blob(b.clone()),
        })
        .collect();
    let mut rows = stmt
        .query(rusqlite::params_from_iter(params.iter()))
        .map_err(|e| ResourceError::io(500, format!("执行 SQL 查询失败：{e}")))?;
    let mut out = Vec::new();
    while let Some(row) = rows
        .next()
        .map_err(|e| ResourceError::io(500, format!("读取 SQL 行失败：{e}")))?
    {
        let mut cells = Vec::with_capacity(columns.len());
        for i in 0..columns.len() {
            cells.push(match row.get_ref(i) {
                Ok(ValueRef::Null) => SqlValue::Null,
                Ok(ValueRef::Integer(n)) => SqlValue::Int(n),
                Ok(ValueRef::Real(f)) => SqlValue::Float(f),
                Ok(ValueRef::Text(bytes)) => SqlValue::Text(String::from_utf8_lossy(bytes).into_owned()),
                Ok(ValueRef::Blob(bytes)) => SqlValue::Blob(bytes.to_vec()),
                Err(_) => SqlValue::Null,
            });
        }
        out.push(cells);
    }
    Ok(SqliteQueryOutput { columns, rows: out })
}
