use std::cell::Cell;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdError {
    pub code: &'static str,
    pub message: String,
}

impl IdError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for IdError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for IdError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedId {
    pub root: u64,
    pub stem: String,
    pub adj: String,
    pub cong: Option<char>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ImplicitRelation {
    Congener { target: String },
    Adjacent { target: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Neighbors {
    pub congeners: Vec<String>,
    pub adjacents: Vec<String>,
}

/// Parses a two-segment ursi-id strictly matching `^[1-9]\d*[A-Z]{0,2}[a-z]?$` in a single byte scan.
pub fn parse_id(id: &str) -> Option<ParsedId> {
    let bytes = id.as_bytes();
    if bytes.is_empty() || !(b'1'..=b'9').contains(&bytes[0]) {
        return None;
    }

    let mut i = 0;
    let mut root: u64 = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        let d = (bytes[i] - b'0') as u64;
        root = root.checked_mul(10)?.checked_add(d)?;
        i += 1;
    }

    let digits_end = i;
    while i < bytes.len() && bytes[i].is_ascii_uppercase() {
        i += 1;
    }
    let adj_end = i;
    if adj_end - digits_end > 2 {
        return None;
    }

    let cong = if i < bytes.len() && bytes[i].is_ascii_lowercase() {
        let ch = bytes[i] as char;
        i += 1;
        Some(ch)
    } else {
        None
    };

    if i != bytes.len() {
        return None;
    }

    Some(ParsedId {
        root,
        stem: id[..adj_end].to_string(),
        adj: id[digits_end..adj_end].to_string(),
        cong,
    })
}

/// Deterministic natural ordering of valid ursi-ids (falls back to lexical for invalid IDs).
pub fn compare_ids(a: &str, b: &str) -> Ordering {
    match (parse_id(a), parse_id(b)) {
        (Some(pa), Some(pb)) => pa
            .root
            .cmp(&pb.root)
            .then_with(|| pa.adj.cmp(&pb.adj))
            .then_with(|| pa.cong.cmp(&pb.cong)),
        _ => a.cmp(b),
    }
}

/// Allocates a monotonic, never-reused ID according to the two-segment ID algebra.
pub fn allocate_id(
    used_ids: &HashSet<String>,
    relation: Option<&ImplicitRelation>,
) -> Result<String, IdError> {
    match relation {
        None => {
            let max_root = used_ids
                .iter()
                .filter_map(|id| parse_id(id))
                .map(|p| p.root)
                .max()
                .unwrap_or(0);
            let next = max_root
                .checked_add(1)
                .ok_or_else(|| IdError::new("E_ID_OVERFLOW", "根编号溢出"))?;
            Ok(next.to_string())
        }
        Some(ImplicitRelation::Congener { target }) => {
            let parsed = parse_id(target)
                .ok_or_else(|| IdError::new("E_INVALID_ID", format!("非法目标编号: {target}")))?;
            let stem = &parsed.stem;
            let max_cong = used_ids
                .iter()
                .filter_map(|id| parse_id(id))
                .filter(|p| p.stem == *stem)
                .filter_map(|p| p.cong)
                .max();
            let next_char = match max_cong {
                None => 'a',
                Some('z') => {
                    return Err(IdError::new(
                        "E_CONGENER_EXHAUSTED",
                        format!("主干 {stem} 的同类实例后缀 a-z 已耗尽"),
                    ));
                }
                Some(c) => ((c as u8) + 1) as char,
            };
            Ok(format!("{stem}{next_char}"))
        }
        Some(ImplicitRelation::Adjacent { target }) => {
            let parsed = parse_id(target)
                .ok_or_else(|| IdError::new("E_INVALID_ID", format!("非法目标编号: {target}")))?;
            let stem = &parsed.stem;

            if parsed.adj.is_empty() {
                let next_num = parsed
                    .root
                    .checked_add(1)
                    .ok_or_else(|| IdError::new("E_ID_OVERFLOW", "根编号溢出"))?;
                let root_taken = used_ids
                    .iter()
                    .filter_map(|id| parse_id(id))
                    .any(|p| p.root == next_num);
                if !root_taken {
                    return Ok(next_num.to_string());
                }
            }

            if parsed.adj.len() >= 2 {
                return Err(IdError::new(
                    "E_ADJACENT_DEPTH_EXCEEDED",
                    format!("主干 {stem} 已达到最大相邻分支深度 2"),
                ));
            }

            let target_child_len = stem.len() + 1;
            let max_adj = used_ids
                .iter()
                .filter_map(|id| parse_id(id))
                .filter(|p| p.stem.len() == target_child_len && p.stem.starts_with(stem))
                .filter_map(|p| p.stem.as_bytes().last().copied())
                .map(|b| b as char)
                .max();

            let next_char = match max_adj {
                None => 'A',
                Some('Z') => {
                    return Err(IdError::new(
                        "E_ADJACENT_EXHAUSTED",
                        format!("主干 {stem} 的相邻分支后缀 A-Z 已耗尽"),
                    ));
                }
                Some(c) => ((c as u8) + 1) as char,
            };
            Ok(format!("{stem}{next_char}"))
        }
    }
}

/// Abstract O(1) membership lookup trait for strict complexity verification.
pub trait IdLookup {
    fn contains_id(&self, id: &str) -> bool;
}

impl IdLookup for HashSet<String> {
    fn contains_id(&self, id: &str) -> bool {
        self.contains(id)
    }
}

impl IdLookup for BTreeSet<String> {
    fn contains_id(&self, id: &str) -> bool {
        self.contains(id)
    }
}

impl<V> IdLookup for HashMap<String, V> {
    fn contains_id(&self, id: &str) -> bool {
        self.contains_key(id)
    }
}

impl<V> IdLookup for BTreeMap<String, V> {
    fn contains_id(&self, id: &str) -> bool {
        self.contains_key(id)
    }
}

impl<T: IdLookup + ?Sized> IdLookup for &T {
    fn contains_id(&self, id: &str) -> bool {
        (*self).contains_id(id)
    }
}

/// Counting wrapper for asserting strict O(1) lookup count bounds in tests.
pub struct CountingLookup<T> {
    inner: T,
    count: Cell<usize>,
}

impl<T> CountingLookup<T> {
    pub fn new(inner: T) -> Self {
        Self {
            inner,
            count: Cell::new(0),
        }
    }

    pub fn count(&self) -> usize {
        self.count.get()
    }

    pub fn reset(&self) {
        self.count.set(0);
    }

    pub fn inner(&self) -> &T {
        &self.inner
    }
}

impl<T: IdLookup> IdLookup for CountingLookup<T> {
    fn contains_id(&self, id: &str) -> bool {
        self.count.set(self.count.get() + 1);
        self.inner.contains_id(id)
    }
}

/// Strictly O(1) one-step implicit neighborhood retrieval (max 80 hash lookups).
pub fn neighbors<S: IdLookup>(existing_ids: &S, id: &str) -> Result<Neighbors, IdError> {
    let parsed = parse_id(id)
        .ok_or_else(|| IdError::new("E_INVALID_ID", format!("非法编号: {id}")))?;
    let stem = &parsed.stem;

    let mut congeners = Vec::new();
    let mut congener_set = HashSet::with_capacity(28);

    // 1. Congeners: stem itself + stem[a-z] (at most 27 lookups).
    if stem != id && existing_ids.contains_id(stem) {
        congeners.push(stem.clone());
        congener_set.insert(stem.clone());
    }
    let mut buf = String::with_capacity(stem.len() + 2);
    for c in 'a'..='z' {
        buf.clear();
        buf.push_str(stem);
        buf.push(c);
        if buf != id && existing_ids.contains_id(&buf) {
            congeners.push(buf.clone());
            congener_set.insert(buf.clone());
        }
    }

    let mut adjacents = Vec::new();
    let mut adj_set = HashSet::with_capacity(80);
    let mut push_adj = |cand: String| {
        if cand != id && !congener_set.contains(&cand) && adj_set.insert(cand.clone()) {
            adjacents.push(cand);
        }
    };

    // 2. Adjacents rule (1): root - 1 and root + 1 only for pure numeric roots (at most 2 lookups).
    if parsed.adj.is_empty() {
        if parsed.root > 1 {
            let prev = (parsed.root - 1).to_string();
            if prev != id && existing_ids.contains_id(&prev) {
                push_adj(prev);
            }
        }
        if let Some(next_root) = parsed.root.checked_add(1) {
            let next = next_root.to_string();
            if next != id && existing_ids.contains_id(&next) {
                push_adj(next);
            }
        }
    }

    // 3. Adjacents rule (2): predecessor stem (if adj non-empty), plus stem[A-Z] when adj depth < 2.
    if !parsed.adj.is_empty() {
        let pred = &stem[..stem.len() - 1];
        if pred != id && existing_ids.contains_id(pred) {
            push_adj(pred.to_string());
        }
    }
    if parsed.adj.len() < 2 {
        for c in 'A'..='Z' {
            buf.clear();
            buf.push_str(stem);
            buf.push(c);
            if buf != id && existing_ids.contains_id(&buf) {
                push_adj(buf.clone());
            }
        }
    }

    // 4. Adjacents rule (3): replace trailing uppercase letter in stem with A..Z.
    if !parsed.adj.is_empty() {
        let prefix = &stem[..stem.len() - 1];
        for c in 'A'..='Z' {
            buf.clear();
            buf.push_str(prefix);
            buf.push(c);
            if buf != id && existing_ids.contains_id(&buf) {
                push_adj(buf.clone());
            }
        }
    }

    congeners.sort_by(|a, b| compare_ids(a, b));
    adjacents.sort_by(|a, b| compare_ids(a, b));

    Ok(Neighbors {
        congeners,
        adjacents,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_and_allocate_ids() {
        assert!(parse_id("0").is_none());
        assert!(parse_id("32aB").is_none());
        assert!(parse_id("32ab").is_none());
        assert!(parse_id("32FAB").is_none());
        let p = parse_id("32Fa").unwrap();
        assert_eq!(p.root, 32);
        assert_eq!(p.stem, "32F");
        assert_eq!(p.adj, "F");
        assert_eq!(p.cong, Some('a'));

        let mut used = HashSet::new();
        assert_eq!(allocate_id(&used, None).unwrap(), "1");
        used.insert("1".into());
        assert_eq!(
            allocate_id(&used, Some(&ImplicitRelation::Adjacent { target: "1".into() })).unwrap(),
            "2"
        );
        used.insert("2".into());
        assert_eq!(
            allocate_id(&used, Some(&ImplicitRelation::Adjacent { target: "1".into() })).unwrap(),
            "1A"
        );
        assert_eq!(
            allocate_id(&used, Some(&ImplicitRelation::Congener { target: "1".into() })).unwrap(),
            "1a"
        );
        let err = allocate_id(&used, Some(&ImplicitRelation::Adjacent { target: "32FA".into() }))
            .unwrap_err();
        assert_eq!(err.code, "E_ADJACENT_DEPTH_EXCEEDED");
    }

    #[test]
    fn neighbors_o1_lookup_bound() {
        let mut ids = HashSet::new();
        for i in 1..=1000 {
            ids.insert(i.to_string());
        }
        ids.insert("32F".into());
        ids.insert("32Fa".into());
        ids.insert("32G".into());
        ids.insert("32FA".into());

        let counting = CountingLookup::new(&ids);
        let res = neighbors(&counting, "32F").unwrap();
        assert_eq!(res.congeners, vec!["32Fa"]);
        assert!(!res.adjacents.contains(&"31".to_string()));
        assert!(res.adjacents.contains(&"32".to_string()));
        assert!(!res.adjacents.contains(&"33".to_string()));
        assert!(res.adjacents.contains(&"32G".to_string()));
        assert!(res.adjacents.contains(&"32FA".to_string()));
        assert!(counting.count() <= 80);
    }
}
