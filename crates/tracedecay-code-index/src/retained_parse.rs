//! Bounded retained parse-tree pool for production code indexing.
//!
//! The leaf parser owns Tree-sitter state. This pool owns only checkout/
//! document partitioning, deterministic eviction, and aggregate operational
//! measurements. It is process-local and is never serialized with a code
//! generation.

use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Mutex, Weak},
    time::Instant,
};

use thiserror::Error;
use tracedecay_code_extraction::incremental::{
    ParseDocumentIdentity, ParseError, ParseLimits, ParseReport, ParseResetReason, ParseReuse,
    RetainedParseDocument,
};
use tracedecay_code_extraction::parsed_extraction::{
    ParsedExtractionArtifactV1, ParsedExtractionDisposition,
};
use tracedecay_code_extraction::{ExtractionArtifactV1, LanguageExtractor};
use tracedecay_domain::{ExtractorRevision, ManifestDigest, ProjectId, RepositoryId, WorktreeId};

unsafe extern "C" {
    fn td_plan_parse_evictions(
        costs: *const u64,
        costs_len: usize,
        incoming: usize,
        max_documents: usize,
        max_total_source_bytes: usize,
        count: *mut usize,
        count_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

const DEFAULT_MAX_RETAINED_DOCUMENTS: usize = 256;
const DEFAULT_MAX_RETAINED_SOURCE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RetainedParsePoolLimits {
    pub max_documents: usize,
    pub max_total_source_bytes: usize,
    pub document: ParseLimits,
}

impl Default for RetainedParsePoolLimits {
    fn default() -> Self {
        Self {
            max_documents: DEFAULT_MAX_RETAINED_DOCUMENTS,
            max_total_source_bytes: DEFAULT_MAX_RETAINED_SOURCE_BYTES,
            document: ParseLimits::default(),
        }
    }
}

#[derive(Clone, Debug, Error, Eq, PartialEq)]
pub enum RetainedParsePoolOpenError {
    #[error("retained parse pool limits must admit at least one document and one source byte")]
    EmptyCapacity,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RetainedParsePoolStats {
    pub retained_documents: usize,
    pub retained_source_bytes: usize,
    pub initial_parses: u64,
    pub incremental_parses: u64,
    pub noop_parses: u64,
    pub reset_parses: u64,
    pub partial_parses: u64,
    pub failed_parses: u64,
    pub evicted_documents: u64,
    /// Top-level extraction-range bytes reparsed through retained-tree reuse.
    /// Cold and reset work is reported by its distinct parse counters.
    pub changed_bytes: u64,
    pub parse_micros: u64,
    pub full_extractions: u64,
    pub incremental_extractions: u64,
    pub reset_extractions: u64,
    pub visited_top_level_nodes: u64,
    pub extracted_bytes: u64,
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum ParseDocumentKey {
    Repository {
        project_id: ProjectId,
        repository_id: RepositoryId,
        worktree_id: Option<WorktreeId>,
        logical_path: String,
    },
    SessionOverlay {
        scope_identity: ManifestDigest,
        document_identity: ManifestDigest,
        logical_path: String,
    },
}

impl ParseDocumentKey {
    fn for_identity(identity: &ParseDocumentIdentity) -> Self {
        match identity {
            ParseDocumentIdentity::Repository {
                project_id,
                repository_id,
                worktree_id,
                logical_path,
                ..
            } => Self::Repository {
                project_id: project_id.clone(),
                repository_id: repository_id.clone(),
                worktree_id: worktree_id.clone(),
                logical_path: logical_path.clone(),
            },
            ParseDocumentIdentity::SessionOverlay {
                scope_identity,
                document_identity,
                logical_path,
                ..
            } => Self::SessionOverlay {
                scope_identity: scope_identity.clone(),
                document_identity: document_identity.clone(),
                logical_path: logical_path.clone(),
            },
        }
    }
}

struct RetainedEntry {
    document: RetainedParseDocument,
    artifact: Option<ExtractionArtifactV1>,
    artifact_revision: Option<ExtractorRevision>,
}

#[derive(Default)]
struct RetainedParsePoolState {
    documents: BTreeMap<ParseDocumentKey, Arc<Mutex<RetainedEntry>>>,
    lru: VecDeque<(ParseDocumentKey, usize)>,
    stats: RetainedParsePoolStats,
    clear_epoch: u64,
    last_retained: Option<Instant>,
}

/// Cloneable production pool. Documents parse concurrently under per-document
/// locks; the map lock is held only for admission, eviction, and accounting.
#[derive(Clone)]
pub struct SharedRetainedParsePool {
    limits: RetainedParsePoolLimits,
    state: Arc<Mutex<RetainedParsePoolState>>,
    first_admissions: Arc<Mutex<BTreeMap<ParseDocumentKey, Weak<Mutex<()>>>>>,
}

impl Default for SharedRetainedParsePool {
    fn default() -> Self {
        Self::with_limits(RetainedParsePoolLimits::default())
    }
}

impl SharedRetainedParsePool {
    pub fn new(limits: RetainedParsePoolLimits) -> Result<Self, RetainedParsePoolOpenError> {
        if limits.max_documents == 0
            || limits.max_total_source_bytes == 0
            || limits.document.max_source_bytes == 0
        {
            return Err(RetainedParsePoolOpenError::EmptyCapacity);
        }
        Ok(Self::with_limits(limits))
    }

    fn with_limits(limits: RetainedParsePoolLimits) -> Self {
        Self {
            limits,
            state: Arc::new(Mutex::new(RetainedParsePoolState::default())),
            first_admissions: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    pub fn parse(
        &self,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
    ) -> Result<ParseReport, ParseError> {
        self.parse_internal(identity, language_id, source, source, None, None)
            .map(|(report, _)| report)
    }

    /// Parse and extract one full canonical artifact from the pool-owned tree.
    /// The retained artifact, including import bindings, is the previous-state
    /// authority for incremental merging, and it is reused only while the
    /// extractor revision is unchanged; this path never acquires a second
    /// parser.
    pub fn parse_and_extract_artifact_for_revision_with_control(
        &self,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
        extractor: &dyn LanguageExtractor,
        artifact_revision: &ExtractorRevision,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<(ParseReport, ParsedExtractionArtifactV1), ParseError> {
        crate::observe::measure_hot_loop!("code_index.collect.retained_artifact", {
            let prepared_source = extractor.prepare_parse_source(source);
            let (report, extraction) = self.parse_internal(
                identity,
                language_id,
                source,
                prepared_source.as_ref(),
                Some((extractor, artifact_revision)),
                control,
            )?;
            match extraction {
                Some(extraction) => Ok((report, extraction)),
                None => Err(ParseError::ParseFailed),
            }
        })
    }

    fn parse_internal(
        &self,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
        prepared_source: &str,
        extraction: Option<(&dyn LanguageExtractor, &ExtractorRevision)>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<(ParseReport, Option<ParsedExtractionArtifactV1>), ParseError> {
        let grammar_key = extraction
            .map(|(extractor, _)| extractor.retained_grammar_key(identity.logical_path()));
        let grammar_key = grammar_key.as_deref();
        crate::observe::measure_hot_loop!("code_index.collect.parse", {
            if source.len() > self.limits.max_total_source_bytes {
                self.record_failure();
                return Err(ParseError::SourceTooLarge {
                    size: source.len(),
                    limit: self.limits.max_total_source_bytes,
                });
            }
            let key = ParseDocumentKey::for_identity(&identity);
            let (existing, admission_epoch) = {
                let mut state = self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let existing = state.documents.get(&key).cloned();
                if existing.is_some() {
                    touch(&mut state.lru, &key);
                }
                (existing, state.clear_epoch)
            };

            match existing {
                Some(entry) => self.parse_existing(
                    key,
                    entry,
                    identity,
                    language_id,
                    source,
                    prepared_source,
                    grammar_key,
                    extraction,
                    control,
                ),
                None => {
                    // Serialize first admission per document. Unrelated documents
                    // parse concurrently; a second lookup after acquiring this
                    // key's gate keeps one retained tree for duplicate callers.
                    let first_admission = self.first_admission(&key);
                    let _first_admission_guard = first_admission
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let mut state = self
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if let Some(entry) = state.documents.get(&key).cloned() {
                        touch(&mut state.lru, &key);
                        drop(state);
                        return self.parse_existing(
                            key,
                            entry,
                            identity,
                            language_id,
                            source,
                            prepared_source,
                            grammar_key,
                            extraction,
                            control,
                        );
                    }
                    drop(state);
                    let opened = self.open_and_extract(
                        identity,
                        language_id,
                        source,
                        prepared_source,
                        grammar_key,
                        extraction.map(|(extractor, _)| extractor),
                        control,
                    );
                    let (document, report, parsed) = match opened {
                        Ok(opened) => opened,
                        Err(error) => {
                            self.record_failure_at(admission_epoch);
                            return Err(error);
                        }
                    };
                    let current_size = document.retained_source_bytes();
                    let entry = Arc::new(Mutex::new(RetainedEntry {
                        document,
                        artifact: parsed.as_ref().map(|parsed| parsed.artifact.clone()),
                        artifact_revision: extraction.map(|(_, revision)| revision.clone()),
                    }));
                    let mut state = self
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if state.clear_epoch == admission_epoch {
                        admit_document(&mut state, key, entry, current_size, self.limits)?;
                        record_success(&mut state.stats, &report, parsed.as_ref());
                    }
                    drop(state);
                    Ok((report, parsed))
                }
            }
        })
    }

    /// Parse and extract one full canonical artifact without retaining its
    /// tree. A full build parses every file once; its trees would only pay
    /// off for an increment that reparses the same document before eviction,
    /// which a pool bounded far below a repository's file count almost never
    /// sees, while holding them keeps each document's tree and parser alive.
    pub fn parse_and_extract_artifact_unretained_with_control(
        &self,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
        extractor: &dyn LanguageExtractor,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<(ParseReport, ParsedExtractionArtifactV1), ParseError> {
        crate::observe::measure_hot_loop!("code_index.collect.unretained_artifact", {
            if source.len() > self.limits.max_total_source_bytes {
                self.record_failure();
                return Err(ParseError::SourceTooLarge {
                    size: source.len(),
                    limit: self.limits.max_total_source_bytes,
                });
            }
            let prepared_source = extractor.prepare_parse_source(source);
            let grammar_key = extractor.retained_grammar_key(identity.logical_path());
            let opened = self.open_and_extract(
                identity,
                language_id,
                source,
                prepared_source.as_ref(),
                Some(grammar_key.as_str()),
                Some(extractor),
                control,
            );
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match opened {
                Ok((_, report, Some(extraction))) => {
                    record_success(&mut state.stats, &report, Some(&extraction));
                    Ok((report, extraction))
                }
                Ok((_, _, None)) => {
                    state.stats.failed_parses = state.stats.failed_parses.saturating_add(1);
                    Err(ParseError::ParseFailed)
                }
                Err(error) => {
                    state.stats.failed_parses = state.stats.failed_parses.saturating_add(1);
                    Err(error)
                }
            }
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn open_and_extract(
        &self,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
        prepared_source: &str,
        grammar_key: Option<&str>,
        extractor: Option<&dyn LanguageExtractor>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<
        (
            RetainedParseDocument,
            ParseReport,
            Option<ParsedExtractionArtifactV1>,
        ),
        ParseError,
    > {
        let (document, report) = self.open_document(
            identity,
            language_id,
            source,
            prepared_source,
            grammar_key,
            control,
        )?;
        let parsed = extractor
            .map(|extractor| document.extract_canonical_artifact(extractor, &report, None))
            .transpose()?;
        Ok((document, report, parsed))
    }

    fn open_document(
        &self,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
        prepared_source: &str,
        grammar_key: Option<&str>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<(RetainedParseDocument, ParseReport), ParseError> {
        match grammar_key {
            Some(grammar_key) => RetainedParseDocument::open_prepared_with_control(
                identity,
                language_id,
                grammar_key,
                source,
                prepared_source,
                self.limits.document,
                control,
            ),
            None => {
                RetainedParseDocument::open(identity, language_id, source, self.limits.document)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn parse_existing(
        &self,
        key: ParseDocumentKey,
        entry: Arc<Mutex<RetainedEntry>>,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
        prepared_source: &str,
        grammar_key: Option<&str>,
        extraction: Option<(&dyn LanguageExtractor, &ExtractorRevision)>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<(ParseReport, Option<ParsedExtractionArtifactV1>), ParseError> {
        let mut retained = entry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let language_changed = retained.document.language_id() != language_id;
        let report = if language_changed {
            self.open_document(
                identity,
                language_id,
                source,
                prepared_source,
                grammar_key,
                control,
            )
            .map(|(document, mut report)| {
                retained.document = document;
                report.reuse = ParseReuse::Reset {
                    reason: ParseResetReason::LanguageChanged,
                };
                report
            })
        } else {
            match grammar_key {
                Some(_) => retained.document.reparse_prepared_with_control(
                    identity,
                    source,
                    prepared_source,
                    control,
                ),
                None => retained.document.reparse(identity, source),
            }
        };
        let report = match report {
            Ok(report) => report,
            Err(error) => {
                drop(retained);
                self.record_failure();
                return Err(error);
            }
        };
        let extraction = match extraction {
            Some((extractor, artifact_revision)) => {
                let previous = if language_changed
                    || retained.artifact_revision.as_ref() != Some(artifact_revision)
                {
                    None
                } else {
                    retained.artifact.as_ref()
                };
                let extracted = retained
                    .document
                    .extract_canonical_artifact(extractor, &report, previous);
                match extracted {
                    Ok(extraction) => {
                        retained.artifact = Some(extraction.artifact.clone());
                        retained.artifact_revision = Some(artifact_revision.clone());
                        Some(extraction)
                    }
                    Err(error) => {
                        retained.artifact = None;
                        retained.artifact_revision = None;
                        drop(retained);
                        self.record_failure();
                        return Err(error);
                    }
                }
            }
            None => {
                retained.artifact = None;
                retained.artifact_revision = None;
                None
            }
        };
        let current_size = retained.document.retained_source_bytes();
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let is_still_retained = state
            .documents
            .get(&key)
            .is_some_and(|current| Arc::ptr_eq(current, &entry));
        if is_still_retained {
            admit_document(
                &mut state,
                key,
                Arc::clone(&entry),
                current_size,
                self.limits,
            )?;
        }
        record_success(&mut state.stats, &report, extraction.as_ref());
        drop(state);
        Ok((report, extraction))
    }

    pub fn stats(&self) -> RetainedParsePoolStats {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .stats
            .clone()
    }

    fn record_failure(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.stats.failed_parses = state.stats.failed_parses.saturating_add(1);
    }

    fn record_failure_at(&self, admission_epoch: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.clear_epoch == admission_epoch {
            state.stats.failed_parses = state.stats.failed_parses.saturating_add(1);
        }
    }

    fn first_admission(&self, key: &ParseDocumentKey) -> Arc<Mutex<()>> {
        let mut first_admissions = self
            .first_admissions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(admission) = first_admissions.get(key).and_then(Weak::upgrade) {
            return admission;
        }
        first_admissions.retain(|_, admission| admission.strong_count() != 0);
        let admission = Arc::new(Mutex::new(()));
        first_admissions.insert(key.clone(), Arc::downgrade(&admission));
        admission
    }
}

fn take_lru_entry(
    lru: &mut VecDeque<(ParseDocumentKey, usize)>,
    key: &ParseDocumentKey,
) -> Option<(ParseDocumentKey, usize)> {
    let position = lru.iter().position(|(candidate, _)| candidate == key)?;
    lru.remove(position)
}

fn touch(lru: &mut VecDeque<(ParseDocumentKey, usize)>, key: &ParseDocumentKey) {
    if let Some(entry) = take_lru_entry(lru, key) {
        lru.push_back(entry);
    }
}

fn admit_document(
    state: &mut RetainedParsePoolState,
    key: ParseDocumentKey,
    entry: Arc<Mutex<RetainedEntry>>,
    incoming: usize,
    limits: RetainedParsePoolLimits,
) -> Result<(), ParseError> {
    // A reparse has already changed the tree. On refusal, discard its stale
    // charge and entry together, leaving all other documents untouched.
    if let Some((_, previous)) = take_lru_entry(&mut state.lru, &key) {
        state.stats.retained_source_bytes -= previous;
    }
    let evict = match eviction_count(state, incoming, limits) {
        Ok(count) => count,
        Err(error) => {
            state.documents.remove(&key);
            state.stats.retained_documents = state.documents.len();
            state.stats.failed_parses = state.stats.failed_parses.saturating_add(1);
            return Err(error);
        }
    };
    for (candidate, bytes) in state.lru.drain(..evict) {
        // Outstanding Arc owners finish parsing but cannot reinsert an evicted tree.
        state.documents.remove(&candidate);
        state.stats.retained_source_bytes -= bytes;
        state.stats.evicted_documents = state.stats.evicted_documents.saturating_add(1);
    }
    state.documents.insert(key.clone(), entry);
    state.lru.push_back((key, incoming));
    state.stats.retained_source_bytes += incoming;
    state.stats.retained_documents = state.documents.len();
    state.last_retained = Some(Instant::now());
    Ok(())
}

fn eviction_count(
    state: &RetainedParsePoolState,
    incoming: usize,
    limits: RetainedParsePoolLimits,
) -> Result<usize, ParseError> {
    let available = limits
        .max_total_source_bytes
        .checked_sub(incoming)
        .ok_or(ParseError::ParseFailed)?;
    if state.lru.len() < limits.max_documents && state.stats.retained_source_bytes <= available {
        return Ok(0);
    }
    let costs = state
        .lru
        .iter()
        .map(|(_, bytes)| *bytes as u64)
        .collect::<Vec<_>>();
    let mut count = usize::MAX;
    // SAFETY: the slice and output word are live for this synchronous call.
    let (status, trap) = unsafe {
        let status = td_plan_parse_evictions(
            costs.as_ptr(),
            costs.len(),
            incoming,
            limits.max_documents,
            limits.max_total_source_bytes,
            &mut count,
            1,
        );
        (status, blood_last_trap_code())
    };
    if status != 1
        || trap != 0
        || count > costs.len()
        || costs.len() - count >= limits.max_documents
    {
        return Err(ParseError::ParseFailed);
    }
    let freed = state
        .lru
        .iter()
        .take(count)
        .map(|(_, bytes)| *bytes)
        .sum::<usize>();
    if state.stats.retained_source_bytes - freed > available {
        return Err(ParseError::ParseFailed);
    }
    Ok(count)
}

fn record_success(
    stats: &mut RetainedParsePoolStats,
    report: &ParseReport,
    extraction: Option<&ParsedExtractionArtifactV1>,
) {
    match report.reuse {
        ParseReuse::Initial => stats.initial_parses = stats.initial_parses.saturating_add(1),
        ParseReuse::Incremental => {
            stats.incremental_parses = stats.incremental_parses.saturating_add(1);
            stats.changed_bytes = stats
                .changed_bytes
                .saturating_add(report.metrics.changed_bytes as u64);
        }
        ParseReuse::Noop => stats.noop_parses = stats.noop_parses.saturating_add(1),
        ParseReuse::Reset { .. } => stats.reset_parses = stats.reset_parses.saturating_add(1),
    }
    if matches!(
        report.completeness,
        tracedecay_code_extraction::incremental::ParseCompleteness::Partial { .. }
    ) {
        stats.partial_parses = stats.partial_parses.saturating_add(1);
    }
    stats.parse_micros = stats
        .parse_micros
        .saturating_add(report.metrics.parse_elapsed.as_micros() as u64);
    if let Some(extraction) = extraction {
        match extraction.disposition {
            ParsedExtractionDisposition::FullDocument => {
                stats.full_extractions = stats.full_extractions.saturating_add(1);
            }
            ParsedExtractionDisposition::ChangedRegions => {
                stats.incremental_extractions = stats.incremental_extractions.saturating_add(1);
            }
            ParsedExtractionDisposition::Reset { .. } => {
                stats.reset_extractions = stats.reset_extractions.saturating_add(1);
            }
        }
        stats.visited_top_level_nodes = stats
            .visited_top_level_nodes
            .saturating_add(extraction.metrics.visited_top_level_nodes as u64);
        stats.extracted_bytes = stats
            .extracted_bytes
            .saturating_add(extraction.metrics.visited_bytes as u64);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_code_extraction::{
        LanguageRegistry, parsed_extraction::ParsedExtractionResetReason,
    };
    use tracedecay_domain::RepositoryDirtyStateV1;

    use tracedecay_domain::test_fixtures::id;

    fn identity() -> ParseDocumentIdentity {
        ParseDocumentIdentity::Repository {
            project_id: id("project.retained"),
            repository_id: id("repository.retained"),
            worktree_id: None,
            reference: None,
            commit: None,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
            logical_path: "src/lib.rs".to_owned(),
        }
    }

    #[test]
    fn extractor_revision_change_discards_retained_extraction_artifact() {
        let source = "mod inner { pub fn value() {} }\npub use inner::*;\n";
        let pool = SharedRetainedParsePool::default();
        let registry = LanguageRegistry::new();
        let extractor = registry
            .extractor_for_file("src/lib.rs")
            .expect("Rust extractor");
        let v3 = id::<ExtractorRevision>("extractor.rust.v3");
        let v4 = id::<ExtractorRevision>("extractor.rust.v4");

        pool.parse_and_extract_artifact_for_revision_with_control(
            identity(),
            "rust",
            source,
            extractor,
            &v3,
            None,
        )
        .expect("historical extraction");
        {
            let entry = pool
                .state
                .lock()
                .expect("retained pool lock")
                .documents
                .values()
                .next()
                .cloned()
                .expect("retained document");
            entry
                .lock()
                .expect("retained entry lock")
                .artifact
                .as_mut()
                .expect("retained artifact")
                .imports
                .clear();
        }

        let (_, extraction) = pool
            .parse_and_extract_artifact_for_revision_with_control(
                identity(),
                "rust",
                source,
                extractor,
                &v4,
                None,
            )
            .expect("current extraction");

        assert_eq!(
            extraction.disposition,
            ParsedExtractionDisposition::Reset {
                reason: ParsedExtractionResetReason::MissingPriorExtraction,
            }
        );
        assert!(
            extraction
                .artifact
                .imports
                .iter()
                .any(|row| row.is_public && row.is_glob),
            "current extraction must not inherit the stale import row set"
        );
    }
}
