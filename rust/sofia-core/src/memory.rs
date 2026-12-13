//! Small deterministic memory index for Sofia's Rust Core.
//!
//! This module is a foundation, not a replacement for Sofia's persistent memory
//! backend. It indexes caller-supplied records in process and provides bounded,
//! lexical retrieval without embedding/model calls.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const MAX_MEMORY_ID_BYTES: usize = 128;
pub const MAX_MEMORY_TEXT_BYTES: usize = 32 * 1024;
pub const MAX_MEMORY_RECORDS: usize = 100_000;
pub const MAX_QUERY_BYTES: usize = 8 * 1024;
pub const MAX_RESULTS: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MemoryRecord {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MemoryHit {
    pub id: String,
    pub text: String,
    pub score: f64,
    pub matched_terms: Vec<String>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MemoryError {
    pub message: String,
}

#[derive(Debug, Default, Clone)]
pub struct MemoryIndex {
    records: HashMap<String, MemoryRecord>,
    inverted: HashMap<String, HashSet<String>>,
}

impl MemoryIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    /// Insert or replace a record after validating bounded input.
    pub fn upsert(&mut self, record: MemoryRecord) -> Result<(), MemoryError> {
        validate_record(&record)?;

        if !self.records.contains_key(&record.id) && self.records.len() >= MAX_MEMORY_RECORDS {
            return Err(MemoryError { message: format!("memory record limit ({MAX_MEMORY_RECORDS}) reached") });
        }

        if let Some(previous) = self.records.remove(&record.id) {
            self.remove_from_index(&previous);
        }

        self.add_to_index(&record);
        self.records.insert(record.id.clone(), record);
        Ok(())
    }

    pub fn remove(&mut self, id: &str) -> bool {
        if let Some(record) = self.records.remove(id) {
            self.remove_from_index(&record);
            true
        } else {
            false
        }
    }

    /// Lexical retrieval using inverse-document-frequency weighting and term
    /// frequency normalization. This does not infer semantic similarity.
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<MemoryHit>, MemoryError> {
        if query.trim().is_empty() || query.len() > MAX_QUERY_BYTES {
            return Err(MemoryError { message: format!("query must be non-empty and at most {MAX_QUERY_BYTES} bytes") });
        }
        if limit == 0 || limit > MAX_RESULTS {
            return Err(MemoryError { message: format!("limit must be between 1 and {MAX_RESULTS}") });
        }

        let terms = tokenize(query);
        if terms.is_empty() {
            return Ok(Vec::new());
        }

        let mut scores: HashMap<String, (f64, HashSet<String>)> = HashMap::new();
        let total_docs = self.records.len().max(1) as f64;

        for term in terms {
            let Some(ids) = self.inverted.get(&term) else { continue };
            let idf = ((total_docs + 1.0) / (ids.len() as f64 + 1.0)).ln() + 1.0;

            for id in ids {
                if let Some(record) = self.records.get(id) {
                    let term_count = tokenize(&record.text)
                        .into_iter()
                        .chain(record.tags.iter().flat_map(|tag| tokenize(tag)))
                        .filter(|token| token == &term)
                        .count() as f64;
                    let normalized_tf = term_count / (1.0 + term_count);
                    let entry = scores.entry(id.clone()).or_insert_with(|| (0.0, HashSet::new()));
                    entry.0 += idf * normalized_tf;
                    entry.1.insert(term.clone());
                }
            }
        }

        let mut hits: Vec<MemoryHit> = scores.into_iter().filter_map(|(id, (score, matched))| {
            self.records.get(&id).map(|record| MemoryHit {
                id,
                text: record.text.clone(),
                score,
                matched_terms: {
                    let mut terms: Vec<String> = matched.into_iter().collect();
                    terms.sort();
                    terms
                },
                tags: record.tags.clone(),
            })
        }).collect();

        hits.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
        hits.truncate(limit);
        Ok(hits)
    }

    fn add_to_index(&mut self, record: &MemoryRecord) {
        for term in tokenize(&record.text) {
            self.inverted.entry(term).or_default().insert(record.id.clone());
        }
        for tag in &record.tags {
            for term in tokenize(tag) {
                self.inverted.entry(term).or_default().insert(record.id.clone());
            }
        }
    }

    fn remove_from_index(&mut self, record: &MemoryRecord) {
        for term in tokenize(&record.text).into_iter().chain(record.tags.iter().flat_map(|tag| tokenize(tag))) {
            if let Some(ids) = self.inverted.get_mut(&term) {
                ids.remove(&record.id);
                if ids.is_empty() {
                    self.inverted.remove(&term);
                }
            }
        }
    }
}

fn validate_record(record: &MemoryRecord) -> Result<(), MemoryError> {
    if record.id.trim().is_empty() || record.id.len() > MAX_MEMORY_ID_BYTES {
        return Err(MemoryError { message: format!("id must be non-empty and at most {MAX_MEMORY_ID_BYTES} bytes") });
    }
    if record.text.trim().is_empty() || record.text.len() > MAX_MEMORY_TEXT_BYTES {
        return Err(MemoryError { message: format!("text must be non-empty and at most {MAX_MEMORY_TEXT_BYTES} bytes") });
    }
    if record.tags.iter().any(|tag| tag.trim().is_empty() || tag.len() > 256) {
        return Err(MemoryError { message: "tags must be non-empty and at most 256 bytes".to_string() });
    }
    Ok(())
}

fn tokenize(text: &str) -> Vec<String> {
    text.split(|character: char| !character.is_alphanumeric())
        .filter(|part| part.chars().count() >= 2)
        .map(str::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str, text: &str, tags: Vec<&str>) -> MemoryRecord {
        MemoryRecord { id: id.to_string(), text: text.to_string(), tags: tags.into_iter().map(str::to_string).collect() }
    }

    #[test]
    fn finds_matching_memory_and_returns_terms() {
        let mut index = MemoryIndex::new();
        index.upsert(record("m1", "Sofia uses Rust for safe execution", vec!["runtime"])).unwrap();
        index.upsert(record("m2", "Sofia stores user preferences", vec!["memory"])).unwrap();
        let hits = index.search("rust execution", 5).unwrap();
        assert_eq!(hits[0].id, "m1");
        assert_eq!(hits[0].matched_terms, vec!["execution", "rust"]);
    }

    #[test]
    fn supports_upsert_without_stale_terms() {
        let mut index = MemoryIndex::new();
        index.upsert(record("m1", "old alpha memory", vec![])).unwrap();
        index.upsert(record("m1", "new beta memory", vec![])).unwrap();
        assert!(index.search("alpha", 5).unwrap().is_empty());
        assert_eq!(index.search("beta", 5).unwrap()[0].id, "m1");
        assert_eq!(index.len(), 1);
    }

    #[test]
    fn removes_record_and_index_entries() {
        let mut index = MemoryIndex::new();
        index.upsert(record("m1", "unique phrase", vec![])).unwrap();
        assert!(index.remove("m1"));
        assert!(!index.remove("m1"));
        assert!(index.search("unique", 5).unwrap().is_empty());
    }

    #[test]
    fn orders_equal_scores_deterministically() {
        let mut index = MemoryIndex::new();
        index.upsert(record("b", "shared keyword", vec![])).unwrap();
        index.upsert(record("a", "shared keyword", vec![])).unwrap();
        let hits = index.search("keyword", 5).unwrap();
        assert_eq!(hits[0].id, "a");
        assert_eq!(hits[1].id, "b");
    }

    #[test]
    fn rejects_invalid_query_and_limit() {
        let index = MemoryIndex::new();
        assert!(index.search(" ", 5).is_err());
        assert!(index.search("valid", 0).is_err());
        assert!(index.search("valid", MAX_RESULTS + 1).is_err());
    }

    #[test]
    fn searches_tags_as_well_as_text() {
        let mut index = MemoryIndex::new();
        index.upsert(record("m1", "user profile", vec!["project Sofia"])).unwrap();
        assert_eq!(index.search("sofia", 5).unwrap()[0].id, "m1");
    }
}
