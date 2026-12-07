use std::cmp::Ordering;
use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone)]
pub struct SearchField<'a> {
    pub text: &'a str,
    pub weight: f64,
}

#[derive(Debug, Clone)]
pub struct SearchDoc<'a> {
    pub id: &'a str,
    pub fields: Vec<SearchField<'a>>,
    pub snippet_source: &'a str,
    pub boost: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: String,
    pub score: f64,
    pub snippet: String,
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

    fn score_query(
        &self,
        query_terms: &[String],
        num_docs: usize,
        out_scores: &mut [f64],
        weight: f64,
    ) {
        if num_docs == 0 || self.avg_dl == 0.0 || weight == 0.0 {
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

pub struct Bm25Index {
    doc_ids: Vec<String>,
    boosts: Vec<f64>,
    snippets_source: Vec<String>,
    fields: Vec<(FieldIndex, f64)>,
}

impl Bm25Index {
    pub fn build(docs: &[SearchDoc<'_>]) -> Self {
        let num_docs = docs.len();
        let num_fields = docs.iter().map(|d| d.fields.len()).max().unwrap_or(0);

        let mut doc_ids = Vec::with_capacity(num_docs);
        let mut boosts = Vec::with_capacity(num_docs);
        let mut snippets_source = Vec::with_capacity(num_docs);
        let mut field_tokens: Vec<Vec<Vec<String>>> = vec![Vec::with_capacity(num_docs); num_fields];
        let mut field_weights: Vec<f64> = vec![1.0; num_fields];

        for doc in docs {
            doc_ids.push(doc.id.to_string());
            boosts.push(doc.boost);
            snippets_source.push(doc.snippet_source.to_string());
            for idx in 0..num_fields {
                if let Some(f) = doc.fields.get(idx) {
                    field_weights[idx] = f.weight;
                    field_tokens[idx].push(tokenize(f.text));
                } else {
                    field_tokens[idx].push(Vec::new());
                }
            }
        }

        let fields = field_tokens
            .into_iter()
            .zip(field_weights)
            .map(|(toks, w)| (FieldIndex::build(&toks), w))
            .collect();

        Self {
            doc_ids,
            boosts,
            snippets_source,
            fields,
        }
    }

    pub fn doc_count(&self) -> usize {
        self.doc_ids.len()
    }

    pub fn search(&self, query: &str, limit: usize) -> Vec<SearchHit> {
        self.search_with(query, limit, |a, b| a.cmp(b))
    }

    pub fn search_with<F>(&self, query: &str, limit: usize, tie_breaker: F) -> Vec<SearchHit>
    where
        F: Fn(&str, &str) -> Ordering,
    {
        let q_terms = tokenize(query);
        if q_terms.is_empty() || self.doc_ids.is_empty() || limit == 0 {
            return Vec::new();
        }
        let mut unique_terms = Vec::with_capacity(q_terms.len());
        for t in q_terms {
            if !unique_terms.contains(&t) {
                unique_terms.push(t);
            }
        }

        let num_docs = self.doc_ids.len();
        let mut scores = vec![0.0f64; num_docs];
        for (field_idx, weight) in &self.fields {
            field_idx.score_query(&unique_terms, num_docs, &mut scores, *weight);
        }

        let mut ranked: Vec<(usize, f64)> = scores
            .into_iter()
            .enumerate()
            .filter(|&(_, s)| s > 0.0)
            .map(|(i, s)| (i, s * self.boosts[i]))
            .collect();

        ranked.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(Ordering::Equal)
                .then_with(|| tie_breaker(&self.doc_ids[a.0], &self.doc_ids[b.0]))
        });
        ranked.truncate(limit);

        ranked
            .into_iter()
            .map(|(idx, score)| SearchHit {
                id: self.doc_ids[idx].clone(),
                score: (score * 100.0).round() / 100.0,
                snippet: make_snippet(&self.snippets_source[idx], query),
            })
            .collect()
    }
}

pub fn make_snippet(source: &str, query: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenize_supports_ascii_and_cjk_bigrams() {
        let toks = tokenize("ursi-id 邻域查询");
        assert!(toks.contains(&"ursi".to_string()));
        assert!(toks.contains(&"id".to_string()));
        assert!(toks.contains(&"邻域".to_string()));
        assert!(toks.contains(&"域查".to_string()));
    }

    #[test]
    fn weighted_bm25_ranks_title_above_body() {
        let docs = vec![
            SearchDoc {
                id: "1",
                fields: vec![
                    SearchField { text: "日常整理", weight: 3.0 },
                    SearchField { text: "讨论了邻域查询细节", weight: 1.0 },
                ],
                snippet_source: "讨论了邻域查询细节",
                boost: 1.0,
            },
            SearchDoc {
                id: "2",
                fields: vec![
                    SearchField { text: "实现邻域查询", weight: 3.0 },
                    SearchField { text: "补充单元测试", weight: 1.0 },
                ],
                snippet_source: "补充单元测试",
                boost: 1.0,
            },
        ];
        let index = Bm25Index::build(&docs);
        let hits = index.search("邻域查询", 5);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].id, "2");
    }
}
