pub mod card;
pub mod graph;

use std::collections::HashSet;

pub use card::{card_file_name, extract_mentions, format_card, parse_card, validate_file_name, Card};
pub use graph::{CardGraph, CardLinks, GraphError, GraphMutation};
pub use luhmann_id::{
    compare_ids, parse_id, CountingLookup, IdError, IdLookup, ImplicitRelation, Neighbors, ParsedId,
};

pub fn allocate_id(
    used_ids: &HashSet<String>,
    relation: Option<&ImplicitRelation>,
) -> Result<String, CoreError> {
    luhmann_id::allocate_id(used_ids, relation).map_err(CoreError::from)
}

pub fn neighbors<S: IdLookup>(existing_ids: &S, id: &str) -> Result<Neighbors, CoreError> {
    luhmann_id::neighbors(existing_ids, id).map_err(CoreError::from)
}

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreError {
    pub code: &'static str,
    pub message: String,
}

impl CoreError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<IdError> for CoreError {
    fn from(err: IdError) -> Self {
        Self {
            code: err.code,
            message: err.message,
        }
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for CoreError {}
