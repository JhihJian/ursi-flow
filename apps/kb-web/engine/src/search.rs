use std::collections::HashMap;
use std::sync::Mutex;

use kb_core::Card;
use serde::{Deserialize, Serialize};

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
            // Unclosed <svg; stop before it to avoid crashing.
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
        // Strip tags inside [start..end] keeping text nodes separated by spaces.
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

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x3040..=0x30FF
            | 0xAC00..=0xD7AF
            | 0x20000..=0x2A6DF
    )
}

/// Tokenizes text into lowercased ASCII alphanumeric words plus CJK unigrams & adjacent bigrams.
pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        if !buf.is_empty() {
            out.push(std::mem::take(buf));
        }
    };

    let flush_cjk = |run: &mut Vec<char>, out: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        for &c in run.iter() {
            out.push(c.to_string());
        }
        for pair in run.windows(2) {
            let mut bg = String::with_capacity(8);
            bg.push(pair[0]);
            bg.push(pair[1]);
            out.push(bg);
        }
        run.clear();
    };

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            ascii_buf.push(ch.to_ascii_lowercase());
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_buf, &mut tokens);
            cjk_run.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, &mut tokens);
            flush_cjk(&mut cjk_run, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_buf, &mut tokens);
    flush_cjk(&mut cjk_run, &mut tokens);
    tokens
}

#[derive(Clone)]
struct FieldIndex {
    doc_freqs: HashMap<String, usize>,
    postings: HashMap<String, Vec<(usize, u32)>>,
    doc_lens: Vec<usize>,
    avg_dl: f64,
}

impl FieldIndex {
    fn build(field_tokens: &[Vec<String>]) -> Self {
        let mut doc_freqs: HashMap<String, usize> = HashMap::new();
        let mut postings: HashMap<String, Vec<(usize, u32)>> = HashMap::new();
        let mut doc_lens = Vec::with_capacity(field_tokens.len());
        let mut total_len = 0usize;

        for (doc_idx, toks) in field_tokens.iter().enumerate() {
            doc_lens.push(toks.len());
            total_len += toks.len();
            let mut tf_map: HashMap<&str, u32> = HashMap::new();
            for t in toks {
                *tf_map.entry(t.as_str()).or_insert(0) += 1;
            }
            for (term, tf) in tf_map {
                *doc_freqs.entry(term.to_string()).or_insert(0) += 1;
                postings
                    .entry(term.to_string())
                    .or_default()
                    .push((doc_idx, tf));
            }
        }

        let avg_dl = if field_tokens.is_empty() {
            0.0
        } else {
            total_len as f64 / field_tokens.len() as f64
        };

        Self {
            doc_freqs,
            postings,
            doc_lens,
            avg_dl,
        }
    }

    fn score_query(&self, query_terms: &[String], num_docs: usize, out_scores: &mut [f64], weight: f64) {
        if num_docs == 0 || self.avg_dl == 0.0 {
            return;
        }
        const K1: f64 = 1.2;
        const B: f64 = 0.75;
        let n = num_docs as f64;

        for term in query_terms {
            let Some(&df) = self.doc_freqs.get(term) else {
                continue;
            };
            let Some(plist) = self.postings.get(term) else {
                continue;
            };
            let idf = ((n - df as f64 + 0.5) / (df as f64 + 0.5) + 1.0).ln();
            for &(doc_idx, tf) in plist {
                let dl = self.doc_lens[doc_idx] as f64;
                let tf_f = tf as f64;
                let norm = tf_f * (K1 + 1.0) / (tf_f + K1 * (1.0 - B + B * (dl / self.avg_dl)));
                out_scores[doc_idx] += weight * idf * norm;
            }
        }
    }
}

struct CachedBm25 {
    head_sha: String,
    doc_ids: Vec<String>,
    superseded: Vec<bool>,
    snippets_source: Vec<String>,
    title_cues: FieldIndex,
    extra: FieldIndex,
    body: FieldIndex,
}

impl CachedBm25 {
    fn build(head_sha: String, docs: &[SearchDocument<'_>]) -> Self {
        let mut doc_ids = Vec::with_capacity(docs.len());
        let mut superseded = Vec::with_capacity(docs.len());
        let mut snippets_source = Vec::with_capacity(docs.len());
        let mut title_cues_toks = Vec::with_capacity(docs.len());
        let mut extra_toks = Vec::with_capacity(docs.len());
        let mut body_toks = Vec::with_capacity(docs.len());

        for doc in docs {
            doc_ids.push(doc.card.id.clone());
            superseded.push(doc.card.superseded_by.is_some());

            let mut tc_text = doc.card.title.clone();
            for cue in &doc.card.cues {
                tc_text.push(' ');
                tc_text.push_str(cue);
            }
            title_cues_toks.push(tokenize(&tc_text));
            extra_toks.push(tokenize(&doc.extra_text));

            let clean_body = strip_svg_tags_keep_text(&doc.card.body);
            body_toks.push(tokenize(&clean_body));
            snippets_source.push(if clean_body.trim().is_empty() {
                tc_text
            } else {
                clean_body
            });
        }

        Self {
            head_sha,
            doc_ids,
            superseded,
            snippets_source,
            title_cues: FieldIndex::build(&title_cues_toks),
            extra: FieldIndex::build(&extra_toks),
            body: FieldIndex::build(&body_toks),
        }
    }

    fn query(&self, query: &str, limit: usize) -> Vec<SearchMatch> {
        let q_terms = tokenize(query);
        if q_terms.is_empty() || self.doc_ids.is_empty() || limit == 0 {
            return Vec::new();
        }
        // Deduplicate query terms while preserving order for scoring stability.
        let mut unique_terms = Vec::with_capacity(q_terms.len());
        for t in q_terms {
            if !unique_terms.contains(&t) {
                unique_terms.push(t);
            }
        }

        let num_docs = self.doc_ids.len();
        let mut scores = vec![0.0f64; num_docs];
        self.title_cues.score_query(&unique_terms, num_docs, &mut scores, 3.0);
        self.extra.score_query(&unique_terms, num_docs, &mut scores, 2.0);
        self.body.score_query(&unique_terms, num_docs, &mut scores, 1.0);

        let mut ranked: Vec<(usize, f64)> = scores
            .into_iter()
            .enumerate()
            .filter(|&(_, s)| s > 0.0)
            .map(|(i, s)| {
                let adjusted = if self.superseded[i] { s * 0.5 } else { s };
                (i, adjusted)
            })
            .collect();

        ranked.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| kb_core::compare_ids(&self.doc_ids[a.0], &self.doc_ids[b.0]))
        });
        ranked.truncate(limit);

        ranked
            .into_iter()
            .map(|(idx, score)| SearchMatch {
                id: self.doc_ids[idx].clone(),
                score: (score * 100.0).round() / 100.0,
                snippet: make_snippet(&self.snippets_source[idx], query),
            })
            .collect()
    }
}

fn make_snippet(source: &str, query: &str) -> String {
    let compact: String = source.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return String::new();
    }
    let lower = compact.to_lowercase();
    let mut best_byte = None;
    for part in query.split_whitespace() {
        let p_lower = part.to_lowercase();
        if let Some(pos) = lower.find(&p_lower) {
            best_byte = Some(pos);
            break;
        }
    }
    let chars: Vec<(usize, char)> = compact.char_indices().collect();
    let total_chars = chars.len();
    let start_char = match best_byte {
        Some(byte_pos) => {
            let char_idx = chars
                .iter()
                .position(|&(b, _)| b >= byte_pos)
                .unwrap_or(0);
            char_idx.saturating_sub(24)
        }
        None => 0,
    };
    let end_char = (start_char + 120).min(total_chars);
    let start_byte = chars.get(start_char).map(|&(b, _)| b).unwrap_or(0);
    let end_byte = if end_char >= total_chars {
        compact.len()
    } else {
        chars[end_char].0
    };
    let mut snippet = compact[start_byte..end_byte].to_string();
    if start_char > 0 {
        snippet.insert_str(0, "...");
    }
    if end_char < total_chars {
        snippet.push_str("...");
    }
    snippet
}

/// Default high-performance in-memory inverted BM25 search provider cached by `head_sha`.
#[derive(Default)]
pub struct Bm25SearchProvider {
    cache: Mutex<Option<CachedBm25>>,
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
                .map_or(true, |c| c.head_sha != sha || c.doc_ids.len() != docs.len());
            if needs_rebuild {
                *guard = Some(CachedBm25::build(sha.to_string(), docs));
            }
            return guard.as_ref().unwrap().query(query, limit);
        }
        let ephemeral = CachedBm25::build(String::new(), docs);
        ephemeral.query(query, limit)
    }
}
