use std::collections::BTreeMap;

use kb_core::{Card, ImplicitRelation};
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::error::{Issue, IssueCounts};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatus {
    pub location_uri: String,
    pub initialized: bool,
    pub head_sha: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardSummary {
    pub id: String,
    pub root: u64,
    pub stem: String,
    pub title: String,
    pub cues: Vec<String>,
    pub refs: Vec<String>,
    pub created: String,
    pub superseded_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardRef {
    pub id: String,
    pub title: String,
    pub superseded_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardLinksView {
    pub refs: Vec<CardRef>,
    pub mentions: Vec<CardRef>,
    pub cited_by: Vec<CardRef>,
    pub superseded_by: Option<CardRef>,
    pub supersedes: Vec<CardRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardListSnapshot {
    pub location_uri: String,
    pub initialized: bool,
    pub head_sha: Option<String>,
    pub cards: Vec<CardSummary>,
    pub issue_counts: IssueCounts,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardDetail {
    pub head_sha: Option<String>,
    pub card: Card,
    pub raw: String,
    pub congeners: Vec<CardRef>,
    pub adjacents: Vec<CardRef>,
    pub links: CardLinksView,
    pub issues: Vec<Issue>,
    pub facets: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub card: Card,
    pub score: f64,
    pub snippet: String,
    pub congeners: Vec<CardRef>,
    pub adjacents: Vec<CardRef>,
    pub links: CardLinksView,
    pub facets: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub head_sha: Option<String>,
    pub query: String,
    pub hits: Vec<SearchHit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub head_sha: Option<String>,
    pub issues: Vec<Issue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewCardDraft {
    pub title: String,
    #[serde(default)]
    pub cues: Vec<String>,
    #[serde(default)]
    pub refs: Vec<String>,
    pub body: String,
    #[serde(default)]
    pub created: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CommitOp {
    CreateCard {
        temp_id: Option<String>,
        relation: Option<ImplicitRelation>,
        card: NewCardDraft,
    },
    Supersede {
        id: String,
        by: String,
    },
    DeleteCard {
        id: String,
    },
    Plugin {
        op: String,
        payload: serde_json::Value,
    },
}

impl Serialize for CommitOp {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            CommitOp::CreateCard {
                temp_id,
                relation,
                card,
            } => {
                #[derive(Serialize)]
                #[serde(rename_all = "camelCase")]
                struct Helper<'a> {
                    op: &'static str,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    temp_id: &'a Option<String>,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    relation: &'a Option<ImplicitRelation>,
                    card: &'a NewCardDraft,
                }
                Helper {
                    op: "create_card",
                    temp_id,
                    relation,
                    card,
                }
                .serialize(serializer)
            }
            CommitOp::Supersede { id, by } => {
                #[derive(Serialize)]
                struct Helper<'a> {
                    op: &'static str,
                    id: &'a str,
                    by: &'a str,
                }
                Helper {
                    op: "supersede",
                    id,
                    by,
                }
                .serialize(serializer)
            }
            CommitOp::DeleteCard { id } => {
                #[derive(Serialize)]
                struct Helper<'a> {
                    op: &'static str,
                    id: &'a str,
                }
                Helper {
                    op: "delete_card",
                    id,
                }
                .serialize(serializer)
            }
            CommitOp::Plugin { op, payload } => {
                let mut map = match payload {
                    serde_json::Value::Object(m) => m.clone(),
                    _ => serde_json::Map::new(),
                };
                map.insert("op".to_string(), serde_json::Value::String(op.clone()));
                serde_json::Value::Object(map).serialize(serializer)
            }
        }
    }
}

impl<'de> Deserialize<'de> for CommitOp {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OpVisitor;
        impl<'de> Visitor<'de> for OpVisitor {
            type Value = CommitOp;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a commit op object with `op` field")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut access: M) -> Result<CommitOp, M::Error> {
                let mut map = serde_json::Map::new();
                while let Some((k, v)) = access.next_entry::<String, serde_json::Value>()? {
                    map.insert(k, v);
                }
                let op_val = map
                    .get("op")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| de::Error::missing_field("op"))?
                    .to_string();

                match op_val.as_str() {
                    "create_card" => {
                        #[derive(Deserialize)]
                        #[serde(rename_all = "camelCase")]
                        struct Helper {
                            #[serde(default)]
                            temp_id: Option<String>,
                            #[serde(default)]
                            relation: Option<ImplicitRelation>,
                            card: NewCardDraft,
                        }
                        let h: Helper = serde_json::from_value(serde_json::Value::Object(map))
                            .map_err(de::Error::custom)?;
                        Ok(CommitOp::CreateCard {
                            temp_id: h.temp_id,
                            relation: h.relation,
                            card: h.card,
                        })
                    }
                    "supersede" => {
                        #[derive(Deserialize)]
                        struct Helper {
                            id: String,
                            by: String,
                        }
                        let h: Helper = serde_json::from_value(serde_json::Value::Object(map))
                            .map_err(de::Error::custom)?;
                        Ok(CommitOp::Supersede { id: h.id, by: h.by })
                    }
                    "delete_card" => {
                        #[derive(Deserialize)]
                        struct Helper {
                            id: String,
                        }
                        let h: Helper = serde_json::from_value(serde_json::Value::Object(map))
                            .map_err(de::Error::custom)?;
                        Ok(CommitOp::DeleteCard { id: h.id })
                    }
                    _ => Ok(CommitOp::Plugin {
                        op: op_val,
                        payload: serde_json::Value::Object(map),
                    }),
                }
            }
        }
        deserializer.deserialize_map(OpVisitor)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitInput {
    #[serde(default)]
    pub base_sha: Option<String>,
    pub author: String,
    pub rationale: String,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub ops: Vec<CommitOp>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub status: String,
    pub dry_run: bool,
    pub head_sha: Option<String>,
    pub assigned_ids: BTreeMap<String, String>,
    pub issues: Vec<Issue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}
