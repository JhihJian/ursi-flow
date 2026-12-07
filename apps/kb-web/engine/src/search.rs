use std::sync::Mutex;

use bm25_search::{Bm25Index, SearchDoc, SearchField};
use kb_core::Card;
use serde::{Deserialize, Serialize};

pub use bm25_search::tokenize;

pub struct SearchDocument<'a> {
    pub card: &'a Card,
    pub extra_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub id: String,
    pub score: f64,
    pub snippet: String,
}

pub trait SearchProvider: Send + Sync {
    fn search(
        &self,
        head_sha: Option<&str>,
        docs: &[SearchDocument<'_>],
        query: &str,
        limit: usize,
    ) -> Vec<SearchMatch>;
}

/// Strips `<svg ...>...</svg>` blocks completely for length counting.
pub fn strip_svg_blocks_for_count(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut pos = 0;

    while let Some(rel_start) = lower[pos..].find("<svg") {
        let start = pos + rel_start;
        out.push_str(&input[pos..start]);
        if let Some(rel_end) = lower[start..].find("</svg>") {
            pos = start + rel_end + "</svg>".len();
        } else {
            pos = input.len();
            break;
        }
    }
    if pos < input.len() {
        out.push_str(&input[pos..]);
    }
    out
}

/// Strips `<svg ...>` / inner XML tags while preserving inner text for BM25 indexing.
pub fn strip_svg_tags_keep_text(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut pos = 0;

    while let Some(rel_start) = lower[pos..].find("<svg") {
        let start = pos + rel_start;
        out.push_str(&input[pos..start]);
        let end = match lower[start..].find("</svg>") {
            Some(rel_end) => start + rel_end + "</svg>".len(),
            None => input.len(),
        };
        let mut in_tag = false;
        for ch in input[start..end].chars() {
            if ch == '<' {
                in_tag = true;
                out.push(' ');
            } else if ch == '>' {
                in_tag = false;
                out.push(' ');
            } else if !in_tag {
                out.push(ch);
            }
        }
        pos = end;
    }
    if pos < input.len() {
        out.push_str(&input[pos..]);
    }
    out
}

struct CachedIndex {
    head_sha: String,
    index: Bm25Index,
}

fn build_bm25_index(docs: &[SearchDocument<'_>]) -> Bm25Index {
    let mut title_cues_buf = Vec::with_capacity(docs.len());
    let mut clean_bodies = Vec::with_capacity(docs.len());

    for doc in docs {
        let mut tc = doc.card.title.clone();
        for cue in &doc.card.cues {
            tc.push(' ');
            tc.push_str(cue);
        }
        title_cues_buf.push(tc);
        clean_bodies.push(strip_svg_tags_keep_text(&doc.card.body));
    }

    let search_docs: Vec<SearchDoc<'_>> = docs
        .iter()
        .enumerate()
        .map(|(i, doc)| {
            let snippet_source = if clean_bodies[i].trim().is_empty() {
                title_cues_buf[i].as_str()
            } else {
                clean_bodies[i].as_str()
            };
            SearchDoc {
                id: &doc.card.id,
                fields: vec![
                    SearchField {
                        text: &title_cues_buf[i],
                        weight: 3.0,
                    },
                    SearchField {
                        text: &doc.extra_text,
                        weight: 2.0,
                    },
                    SearchField {
                        text: &clean_bodies[i],
                        weight: 1.0,
                    },
                ],
                snippet_source,
                boost: if doc.card.superseded_by.is_some() {
                    0.5
                } else {
                    1.0
                },
            }
        })
        .collect();

    Bm25Index::build(&search_docs)
}

fn run_query(index: &Bm25Index, query: &str, limit: usize) -> Vec<SearchMatch> {
    index
        .search_with(query, limit, kb_core::compare_ids)
        .into_iter()
        .map(|h| SearchMatch {
            id: h.id,
            score: h.score,
            snippet: h.snippet,
        })
        .collect()
}

/// Default high-performance in-memory inverted BM25 search provider cached by `head_sha`.
#[derive(Default)]
pub struct Bm25SearchProvider {
    cache: Mutex<Option<CachedIndex>>,
}

impl Bm25SearchProvider {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SearchProvider for Bm25SearchProvider {
    fn search(
        &self,
        head_sha: Option<&str>,
        docs: &[SearchDocument<'_>],
        query: &str,
        limit: usize,
    ) -> Vec<SearchMatch> {
        if let Some(sha) = head_sha {
            let mut guard = self.cache.lock().unwrap();
            let needs_rebuild = guard
                .as_ref()
                .map_or(true, |c| c.head_sha != sha || c.index.doc_count() != docs.len());
            if needs_rebuild {
                *guard = Some(CachedIndex {
                    head_sha: sha.to_string(),
                    index: build_bm25_index(docs),
                });
            }
            return run_query(&guard.as_ref().unwrap().index, query, limit);
        }
        let ephemeral = build_bm25_index(docs);
        run_query(&ephemeral, query, limit)
    }
}
