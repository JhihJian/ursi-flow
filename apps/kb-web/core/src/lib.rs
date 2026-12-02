pub mod card;
pub mod graph;
pub mod id;

pub use card::{card_file_name, extract_mentions, format_card, parse_card, validate_file_name, Card};
pub use graph::{CardGraph, CardLinks, GraphError, GraphMutation};
pub use id::{
    allocate_id, compare_ids, neighbors, parse_id, CountingLookup, IdLookup, ImplicitRelation,
    Neighbors, ParsedId,
};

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

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for CoreError {}
