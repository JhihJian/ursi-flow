use std::any::Any;
use std::collections::{BTreeMap, BTreeSet, HashMap};

use kb_core::{validate_file_name, CardGraph};
use serde::{Deserialize, Serialize};

use crate::error::{EngineError, Issue};
use crate::location::is_kernel_reserved_file;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitIntercept {
    pub status: String,
    #[serde(default)]
    pub details: Option<serde_json::Value>,
}

pub struct PluginIndexContext<'a> {
    pub head_sha: Option<&'a str>,
    pub graph: &'a CardGraph,
    pub files: &'a BTreeMap<String, String>,
}

pub struct PluginValidateContext<'a> {
    pub graph: &'a CardGraph,
    pub files: &'a BTreeMap<String, String>,
    pub touched_cards: &'a BTreeSet<String>,
    pub touched_files: &'a BTreeSet<String>,
}

pub struct PluginCommitContext<'a> {
    pub author: &'a str,
    pub rationale: &'a str,
    pub base_sha: Option<&'a str>,
    pub graph: &'a CardGraph,
    pub assigned_ids: &'a BTreeMap<String, String>,
    pub touched_cards: &'a BTreeSet<String>,
    pub staged_writes: &'a BTreeMap<String, String>,
    pub staged_deletes: &'a BTreeSet<String>,
    pub raw_ops: &'a [serde_json::Value],
}

pub struct PluginOpContext<'a> {
    plugin_name: &'a str,
    plugin: &'a dyn KbPlugin,
    pub graph: &'a CardGraph,
    pub assigned_ids: &'a HashMap<String, String>,
    files: &'a mut BTreeMap<String, String>,
    existing_lower_names: &'a mut HashMap<String, String>,
    pub staged_writes: &'a mut BTreeMap<String, String>,
    pub staged_deletes: &'a mut BTreeSet<String>,
    pub touched_files: &'a mut BTreeSet<String>,
}

impl<'a> PluginOpContext<'a> {
    pub fn new(
        plugin_name: &'a str,
        plugin: &'a dyn KbPlugin,
        graph: &'a CardGraph,
        assigned_ids: &'a HashMap<String, String>,
        files: &'a mut BTreeMap<String, String>,
        existing_lower_names: &'a mut HashMap<String, String>,
        staged_writes: &'a mut BTreeMap<String, String>,
        staged_deletes: &'a mut BTreeSet<String>,
        touched_files: &'a mut BTreeSet<String>,
    ) -> Self {
        Self {
            plugin_name,
            plugin,
            graph,
            assigned_ids,
            files,
            existing_lower_names,
            staged_writes,
            staged_deletes,
            touched_files,
        }
    }

    pub fn resolve_id<'b>(&'b self, id_or_temp: &'b str) -> &'b str {
        self.assigned_ids
            .get(id_or_temp)
            .map(|s| s.as_str())
            .unwrap_or(id_or_temp)
    }

    pub fn get_file(&self, file_name: &str) -> Option<&str> {
        self.files.get(file_name).map(|s| s.as_str())
    }

    pub fn files(&self) -> &BTreeMap<String, String> {
        self.files
    }

    pub fn put_file(&mut self, file_name: &str, content: String) -> Result<(), EngineError> {
        self.check_write_permission(file_name)?;
        let lower = file_name.to_lowercase();
        if let Some(existing_name) = self.existing_lower_names.get(&lower) {
            if existing_name != file_name {
                return Err(EngineError::new(
                    "E_CASE_COLLISION",
                    format!("插件 {} 写入的文件 {file_name} 与现有文件 {existing_name} 存在大小写冲突", self.plugin_name),
                ));
            }
        }
        self.existing_lower_names
            .insert(lower, file_name.to_string());
        self.files.insert(file_name.to_string(), content.clone());
        self.staged_deletes.remove(file_name);
        self.staged_writes.insert(file_name.to_string(), content);
        self.touched_files.insert(file_name.to_string());
        Ok(())
    }

    pub fn delete_file(&mut self, file_name: &str) -> Result<(), EngineError> {
        self.check_write_permission(file_name)?;
        self.files.remove(file_name);
        self.existing_lower_names.remove(&file_name.to_lowercase());
        self.staged_writes.remove(file_name);
        self.staged_deletes.insert(file_name.to_string());
        self.touched_files.insert(file_name.to_string());
        Ok(())
    }

    fn check_write_permission(&self, file_name: &str) -> Result<(), EngineError> {
        validate_file_name(file_name)?;
        if is_kernel_reserved_file(file_name) {
            return Err(EngineError::new(
                "E_PLUGIN_NAMESPACE_VIOLATION",
                format!(
                    "插件 {} 禁止触碰内核保留文件: {file_name}",
                    self.plugin_name
                ),
            ));
        }
        if !self.plugin.owns_file(file_name) {
            return Err(EngineError::new(
                "E_PLUGIN_NAMESPACE_VIOLATION",
                format!(
                    "插件 {} 无权写入未认领的文件: {file_name}",
                    self.plugin_name
                ),
            ));
        }
        Ok(())
    }
}

pub trait KbPlugin: Send + Sync {
    fn name(&self) -> &str;

    fn owns_file(&self, file_name: &str) -> bool;

    fn index(&self, ctx: &PluginIndexContext<'_>) -> Result<Box<dyn Any + Send + Sync>, EngineError>;

    fn card_facet(&self, _index: &dyn Any, _card_id: &str) -> Option<serde_json::Value> {
        None
    }

    fn search_text(&self, _index: &dyn Any, _card_id: &str) -> Option<String> {
        None
    }

    fn delete_guard(&self, _index: &dyn Any, _card_id: &str) -> Vec<String> {
        Vec::new()
    }

    fn supported_ops(&self) -> &[&str] {
        &[]
    }

    fn apply_op(
        &self,
        _ctx: &mut PluginOpContext<'_>,
        op: &str,
        _payload: &serde_json::Value,
    ) -> Result<(), EngineError> {
        Err(EngineError::new(
            "E_UNKNOWN_OP",
            format!("插件 {} 不支持操作 {op}", self.name()),
        ))
    }

    fn validate(&self, _ctx: &PluginValidateContext<'_>) -> Vec<Issue> {
        Vec::new()
    }

    fn before_commit(&self, _ctx: &PluginCommitContext<'_>) -> Result<Option<CommitIntercept>, EngineError> {
        Ok(None)
    }

    fn guide_section(&self) -> Option<String> {
        None
    }

    fn as_any(&self) -> &dyn Any;
}
