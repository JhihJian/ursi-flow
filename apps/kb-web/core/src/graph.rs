use std::collections::{BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::{compare_ids, extract_mentions, parse_id, Card, IdLookup};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardLinks {
    pub refs: Vec<String>,
    pub mentions: Vec<String>,
    pub cited_by: Vec<String>,
    pub superseded_by: Option<String>,
    pub supersedes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphError {
    pub code: &'static str,
    pub target: String,
    pub message: String,
}

#[derive(Debug, Clone)]
pub enum GraphMutation<'a> {
    Insert(&'a Card),
    Supersede { id: &'a str, by: &'a str },
}

/// In-memory directed card graph with O(1) link lookup and O(1) incremental axiom checks.
#[derive(Debug, Clone, Default)]
pub struct CardGraph {
    cards: HashMap<String, Card>,
    mentions_of: HashMap<String, Vec<String>>,
    cited_by: HashMap<String, BTreeSet<String>>,
    supersedes: HashMap<String, BTreeSet<String>>,
    // Union-Find by size for O(log N) / amortized O(1) supersede cycle detection without mutating `&self`.
    uf_parent: HashMap<String, String>,
    uf_size: HashMap<String, usize>,
    component_terminal: HashMap<String, String>,
}

impl IdLookup for CardGraph {
    fn contains_id(&self, id: &str) -> bool {
        self.cards.contains_key(id)
    }
}

impl CardGraph {
    pub fn new() -> Self {
        Self::default()
    }

    /// Cold-start full graph construction and full-graph invariant verification.
    pub fn from_cards(cards: Vec<Card>) -> (Self, Vec<GraphError>) {
        let mut graph = Self::new();
        let mut errors = Vec::new();

        for card in cards {
            if parse_id(&card.id).is_none() {
                errors.push(GraphError {
                    code: "E_INVALID_ID",
                    target: card.id.clone(),
                    message: format!("非法知识卡编号: {}", card.id),
                });
                continue;
            }
            if graph.cards.contains_key(&card.id) {
                errors.push(GraphError {
                    code: "E_DUPLICATE_ID",
                    target: card.id.clone(),
                    message: format!("知识卡编号重复: {}", card.id),
                });
                continue;
            }
            let id = card.id.clone();
            let mentions = extract_mentions(&card.body);
            graph.mentions_of.insert(id.clone(), mentions);
            graph.uf_parent.insert(id.clone(), id.clone());
            graph.uf_size.insert(id.clone(), 1);
            graph.component_terminal.insert(id.clone(), id.clone());
            graph.cards.insert(id, card);
        }

        // Populate reverse indexes and check references/supersede cycles.
        let ids: Vec<String> = {
            let mut v: Vec<String> = graph.cards.keys().cloned().collect();
            v.sort_by(|a, b| compare_ids(a, b));
            v
        };

        for id in &ids {
            let card = graph.cards.get(id).unwrap().clone();
            let mentions = graph.mentions_of.get(id).cloned().unwrap_or_default();

            for r in &card.refs {
                if r == id {
                    errors.push(GraphError {
                        code: "E_SELF_REF",
                        target: id.clone(),
                        message: format!("卡片 {id} 的 refs 不能引用自身"),
                    });
                } else if !graph.cards.contains_key(r) {
                    errors.push(GraphError {
                        code: "E_BROKEN_REF",
                        target: id.clone(),
                        message: format!("卡片 {id} 的 refs 引用了不存在的卡片 {r}"),
                    });
                } else {
                    graph
                        .cited_by
                        .entry(r.clone())
                        .or_default()
                        .insert(id.clone());
                }
            }

            for m in &mentions {
                if m == id {
                    errors.push(GraphError {
                        code: "E_SELF_REF",
                        target: id.clone(),
                        message: format!("卡片 {id} 正文中的 [[{id}]] 不能引用自身"),
                    });
                } else if !graph.cards.contains_key(m) {
                    errors.push(GraphError {
                        code: "E_BROKEN_REF",
                        target: id.clone(),
                        message: format!("卡片 {id} 正文中的 [[{m}]] 引用了不存在的卡片"),
                    });
                } else {
                    graph
                        .cited_by
                        .entry(m.clone())
                        .or_default()
                        .insert(id.clone());
                }
            }

            if let Some(sup) = &card.superseded_by {
                if sup == id {
                    errors.push(GraphError {
                        code: "E_SELF_REF",
                        target: id.clone(),
                        message: format!("卡片 {id} 不能被自身取代"),
                    });
                } else if !graph.cards.contains_key(sup) {
                    errors.push(GraphError {
                        code: "E_BROKEN_REF",
                        target: id.clone(),
                        message: format!("卡片 {id} 的 supersededBy 指向了不存在的卡片 {sup}"),
                    });
                } else {
                    graph
                        .supersedes
                        .entry(sup.clone())
                        .or_default()
                        .insert(id.clone());
                    let r_id = graph.uf_find_mut(id);
                    let r_sup = graph.uf_find_mut(sup);
                    if r_id == r_sup {
                        errors.push(GraphError {
                            code: "E_SUPERSEDE_CYCLE",
                            target: id.clone(),
                            message: format!("检测到取代环路: {id} -> {sup}"),
                        });
                    } else {
                        graph.union_supersede(r_id, r_sup);
                    }
                }
            }
        }

        (graph, errors)
    }

    pub fn cards(&self) -> &HashMap<String, Card> {
        &self.cards
    }

    pub fn get(&self, id: &str) -> Option<&Card> {
        self.cards.get(id)
    }

    pub fn len(&self) -> usize {
        self.cards.len()
    }

    pub fn is_empty(&self) -> bool {
        self.cards.is_empty()
    }

    /// Full check on all cards in the graph (useful on cold start).
    pub fn check_all(&self) -> Vec<GraphError> {
        let cards: Vec<Card> = self.cards.values().cloned().collect();
        let (_, errs) = Self::from_cards(cards);
        errs
    }

    /// Strictly O(1) lookup of forward and reverse links for a card.
    pub fn links(&self, id: &str) -> Option<CardLinks> {
        let card = self.cards.get(id)?;
        let mentions = self.mentions_of.get(id).cloned().unwrap_or_default();
        let mut cited: Vec<String> = self
            .cited_by
            .get(id)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default();
        cited.sort_by(|a, b| compare_ids(a, b));

        let mut supersedes: Vec<String> = self
            .supersedes
            .get(id)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default();
        supersedes.sort_by(|a, b| compare_ids(a, b));

        Some(CardLinks {
            refs: card.refs.clone(),
            mentions,
            cited_by: cited,
            superseded_by: card.superseded_by.clone(),
            supersedes,
        })
    }

    /// Strictly O(1) incremental axiom check for a single mutation (no full-table scan).
    pub fn check_graph(&self, mutation: &GraphMutation<'_>) -> Vec<GraphError> {
        let mut errors = Vec::new();
        match mutation {
            GraphMutation::Insert(card) => {
                if parse_id(&card.id).is_none() {
                    errors.push(GraphError {
                        code: "E_INVALID_ID",
                        target: card.id.clone(),
                        message: format!("非法知识卡编号: {}", card.id),
                    });
                }
                if self.cards.contains_key(&card.id) {
                    errors.push(GraphError {
                        code: "E_DUPLICATE_ID",
                        target: card.id.clone(),
                        message: format!("知识卡编号 {} 已存在", card.id),
                    });
                }
                for r in &card.refs {
                    if r == &card.id {
                        errors.push(GraphError {
                            code: "E_SELF_REF",
                            target: card.id.clone(),
                            message: format!("卡片 {} 的 refs 不能引用自身", card.id),
                        });
                    } else if !self.cards.contains_key(r) {
                        errors.push(GraphError {
                            code: "E_BROKEN_REF",
                            target: card.id.clone(),
                            message: format!("卡片 {} 的 refs 引用了不存在的卡片 {r}", card.id),
                        });
                    }
                }
                for m in extract_mentions(&card.body) {
                    if m == card.id {
                        errors.push(GraphError {
                            code: "E_SELF_REF",
                            target: card.id.clone(),
                            message: format!("卡片 {} 正文中的 [[{}]] 不能引用自身", card.id, m),
                        });
                    } else if !self.cards.contains_key(&m) {
                        errors.push(GraphError {
                            code: "E_BROKEN_REF",
                            target: card.id.clone(),
                            message: format!("卡片 {} 正文中的 [[{m}]] 引用了不存在的卡片", card.id),
                        });
                    }
                }
                if let Some(sup) = &card.superseded_by {
                    if sup == &card.id {
                        errors.push(GraphError {
                            code: "E_SELF_REF",
                            target: card.id.clone(),
                            message: format!("卡片 {} 不能被自身取代", card.id),
                        });
                    } else if !self.cards.contains_key(sup) {
                        errors.push(GraphError {
                            code: "E_BROKEN_REF",
                            target: card.id.clone(),
                            message: format!(
                                "卡片 {} 的 supersededBy 指向了不存在的卡片 {sup}",
                                card.id
                            ),
                        });
                    }
                }
            }
            GraphMutation::Supersede { id, by } => {
                if id == by {
                    errors.push(GraphError {
                        code: "E_SELF_REF",
                        target: (*id).to_string(),
                        message: format!("卡片 {id} 不能被自身取代"),
                    });
                    return errors;
                }
                match self.cards.get(*id) {
                    None => {
                        errors.push(GraphError {
                            code: "E_BROKEN_REF",
                            target: (*id).to_string(),
                            message: format!("待取代的卡片 {id} 不存在"),
                        });
                    }
                    Some(old) => {
                        if let Some(existing_by) = &old.superseded_by {
                            errors.push(GraphError {
                                code: "E_ALREADY_SUPERSEDED",
                                target: (*id).to_string(),
                                message: format!("卡片 {id} 已被 {existing_by} 取代，不能重复取代"),
                            });
                        }
                    }
                }
                if !self.cards.contains_key(*by) {
                    errors.push(GraphError {
                        code: "E_BROKEN_REF",
                        target: (*id).to_string(),
                        message: format!("取代卡片 {by} 不存在"),
                    });
                    return errors;
                }
                if let (Some(r_id), Some(r_by)) = (self.uf_find(id), self.uf_find(by)) {
                    if r_id == r_by || self.find_terminal(by).as_deref() == Some(*id) {
                        errors.push(GraphError {
                            code: "E_SUPERSEDE_CYCLE",
                            target: (*id).to_string(),
                            message: format!("操作 {id} -> {by} 将构成取代环路"),
                        });
                    }
                }
            }
        }
        errors
    }

    /// Like `check_graph(Insert)` but uses an external `IdLookup` (useful with `CountingLookup`).
    pub fn check_insert_with_lookup<S: IdLookup>(&self, existing: &S, card: &Card) -> Vec<GraphError> {
        let mut errors = Vec::new();
        if parse_id(&card.id).is_none() {
            errors.push(GraphError {
                code: "E_INVALID_ID",
                target: card.id.clone(),
                message: format!("非法知识卡编号: {}", card.id),
            });
        }
        if existing.contains_id(&card.id) {
            errors.push(GraphError {
                code: "E_DUPLICATE_ID",
                target: card.id.clone(),
                message: format!("知识卡编号 {} 已存在", card.id),
            });
        }
        for r in &card.refs {
            if r == &card.id {
                errors.push(GraphError {
                    code: "E_SELF_REF",
                    target: card.id.clone(),
                    message: format!("卡片 {} 的 refs 不能引用自身", card.id),
                });
            } else if !existing.contains_id(r) {
                errors.push(GraphError {
                    code: "E_BROKEN_REF",
                    target: card.id.clone(),
                    message: format!("卡片 {} 的 refs 引用了不存在的卡片 {r}", card.id),
                });
            }
        }
        for m in extract_mentions(&card.body) {
            if m == card.id {
                errors.push(GraphError {
                    code: "E_SELF_REF",
                    target: card.id.clone(),
                    message: format!("卡片 {} 正文中的 [[{}]] 不能引用自身", card.id, m),
                });
            } else if !existing.contains_id(&m) {
                errors.push(GraphError {
                    code: "E_BROKEN_REF",
                    target: card.id.clone(),
                    message: format!("卡片 {} 正文中的 [[{m}]] 引用了不存在的卡片", card.id),
                });
            }
        }
        errors
    }

    /// Inserts a validated card into the graph incrementally in O(1).
    pub fn insert_card(&mut self, card: Card) -> Result<(), Vec<GraphError>> {
        let errs = self.check_graph(&GraphMutation::Insert(&card));
        if !errs.is_empty() {
            return Err(errs);
        }
        let id = card.id.clone();
        let mentions = extract_mentions(&card.body);
        for r in &card.refs {
            self.cited_by.entry(r.clone()).or_default().insert(id.clone());
        }
        for m in &mentions {
            self.cited_by.entry(m.clone()).or_default().insert(id.clone());
        }
        self.uf_parent.insert(id.clone(), id.clone());
        self.uf_size.insert(id.clone(), 1);
        self.component_terminal.insert(id.clone(), id.clone());
        if let Some(sup) = &card.superseded_by {
            self.supersedes
                .entry(sup.clone())
                .or_default()
                .insert(id.clone());
            let r_id = self.uf_find_mut(&id);
            let r_sup = self.uf_find_mut(sup);
            self.union_supersede(r_id, r_sup);
        }
        self.mentions_of.insert(id.clone(), mentions);
        self.cards.insert(id, card);
        Ok(())
    }

    /// Marks `id` as superseded by `by` incrementally in O(1).
    pub fn supersede_card(&mut self, id: &str, by: &str) -> Result<(), Vec<GraphError>> {
        let errs = self.check_graph(&GraphMutation::Supersede { id, by });
        if !errs.is_empty() {
            return Err(errs);
        }
        if let Some(card) = self.cards.get_mut(id) {
            card.superseded_by = Some(by.to_string());
        }
        self.supersedes
            .entry(by.to_string())
            .or_default()
            .insert(id.to_string());
        let r_id = self.uf_find_mut(id);
        let r_by = self.uf_find_mut(by);
        self.union_supersede(r_id, r_by);
        Ok(())
    }

    /// Removes a card from the graph (used for isolated deletion simulation/execution).
    pub fn remove_card(&mut self, id: &str) -> Option<Card> {
        let card = self.cards.remove(id)?;
        let mentions = self.mentions_of.remove(id).unwrap_or_default();
        for r in &card.refs {
            if let Some(set) = self.cited_by.get_mut(r) {
                set.remove(id);
            }
        }
        for m in &mentions {
            if let Some(set) = self.cited_by.get_mut(m) {
                set.remove(id);
            }
        }
        if let Some(sup) = &card.superseded_by {
            if let Some(set) = self.supersedes.get_mut(sup) {
                set.remove(id);
            }
        }
        self.cited_by.remove(id);
        self.supersedes.remove(id);
        Some(card)
    }

    /// Resolves alias or direct card ID to canonical ID in O(1) / small scan over aliases.
    pub fn resolve_id(&self, id_or_alias: &str) -> Option<String> {
        if self.cards.contains_key(id_or_alias) {
            return Some(id_or_alias.to_string());
        }
        for (id, card) in &self.cards {
            if card.aliases.iter().any(|a| a == id_or_alias) {
                return Some(id.clone());
            }
        }
        None
    }

    pub fn existing_id_set(&self) -> HashSet<String> {
        self.cards.keys().cloned().collect()
    }

    /// Returns the terminal (active) card at the end of the `supersededBy` chain.
    pub fn find_terminal(&self, id: &str) -> Option<String> {
        let root = self.uf_find(id)?;
        self.component_terminal.get(&root).cloned()
    }

    fn uf_find(&self, id: &str) -> Option<String> {
        let mut cur = self.uf_parent.get(id)?;
        let mut cur_key = id;
        while cur != cur_key {
            cur_key = cur.as_str();
            cur = self.uf_parent.get(cur_key)?;
        }
        Some(cur_key.to_string())
    }

    fn uf_find_mut(&mut self, id: &str) -> String {
        let mut cur = id.to_string();
        let mut path = Vec::new();
        while let Some(parent) = self.uf_parent.get(&cur) {
            if parent == &cur {
                break;
            }
            path.push(cur.clone());
            cur = parent.clone();
        }
        for node in path {
            self.uf_parent.insert(node, cur.clone());
        }
        cur
    }

    fn union_supersede(&mut self, r_id: String, r_by: String) {
        if r_id == r_by {
            return;
        }
        let s_id = *self.uf_size.get(&r_id).unwrap_or(&1);
        let s_by = *self.uf_size.get(&r_by).unwrap_or(&1);
        let new_terminal = self
            .component_terminal
            .get(&r_by)
            .cloned()
            .unwrap_or_else(|| r_by.clone());

        if s_id < s_by {
            self.uf_parent.insert(r_id, r_by.clone());
            self.uf_size.insert(r_by.clone(), s_id + s_by);
            self.component_terminal.insert(r_by, new_terminal);
        } else {
            self.uf_parent.insert(r_by, r_id.clone());
            self.uf_size.insert(r_id.clone(), s_id + s_by);
            self.component_terminal.insert(r_id, new_terminal);
        }
    }
}
