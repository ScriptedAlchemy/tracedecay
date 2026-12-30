//! Blood indexes retained documents and accounts for their lifetime. Rust
//! pins the Tree-sitter objects behind independent per-document locks.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use thiserror::Error;
use tracedecay_code_extraction::incremental::{
    ParseCompleteness, ParseDocumentIdentity, ParseError, ParseLimits, ParseReport,
    ParseResetReason, ParseReuse, RetainedParseDocument,
};
use tracedecay_code_extraction::parsed_extraction::{
    ParsedExtractionArtifactV1, ParsedExtractionDisposition,
};
use tracedecay_code_extraction::{ExtractionArtifactV1, LanguageExtractor};
use tracedecay_domain::ExtractorRevision;

unsafe extern "C" {
    fn td_parse_pool_open(
        documents: usize,
        bytes: usize,
        source: usize,
        handle: *mut u64,
        handle_len: usize,
    ) -> u32;
    fn td_parse_pool_drop(handle: u64);
    fn td_parse_pool_begin(
        handle: u64,
        kind: u32,
        scope: *const u8,
        scope_len: usize,
        document: *const u8,
        document_len: usize,
        worktree: *const u8,
        worktree_len: usize,
        path: *const u8,
        path_len: usize,
        bytes: usize,
        stats: *mut RetainedParsePoolStats,
        ticket: *mut u64,
        ticket_len: usize,
    ) -> u32;
    fn td_parse_pool_action(present: bool, same_language: bool, same_revision: bool) -> u32;
    fn td_parse_pool_finish(
        handle: u64,
        id: u64,
        result: *const ParseOutcome,
        result_len: usize,
        stats: *mut RetainedParsePoolStats,
        removed: *mut u64,
        removed_len: usize,
    ) -> u64;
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
    #[error("Blood retained parse pool could not open (status {status}, trap {trap})")]
    OpenFailed { status: u32, trap: i32 },
}

#[repr(C)]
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

#[repr(C)]
#[derive(Default)]
struct ParseOutcome {
    reuse: u32,
    extraction: u32,
    bytes: usize,
    partial: u64,
    changed: usize,
    micros: u64,
    nodes: usize,
    extracted: usize,
}

type Parsed = (ParseReport, Option<ParsedExtractionArtifactV1>);

impl ParseOutcome {
    fn from_result(result: &Result<Parsed, ParseError>, retained: Option<&RetainedEntry>) -> Self {
        let Ok((report, extraction)) = result else {
            return Self {
                bytes: retained.map_or(0, |entry| entry.document.retained_source_bytes()),
                ..Self::default()
            };
        };
        let mut outcome = Self {
            reuse: match report.reuse {
                ParseReuse::Initial => 1,
                ParseReuse::Incremental => 2,
                ParseReuse::Noop => 3,
                ParseReuse::Reset { .. } => 4,
            },
            bytes: report.metrics.source_bytes,
            partial: u64::from(matches!(
                report.completeness,
                ParseCompleteness::Partial { .. }
            )),
            changed: report.metrics.changed_bytes,
            micros: report.metrics.parse_elapsed.as_micros() as u64,
            ..Self::default()
        };
        if let Some(parsed) = extraction {
            outcome.extraction = match parsed.disposition {
                ParsedExtractionDisposition::FullDocument => 1,
                ParsedExtractionDisposition::ChangedRegions => 2,
                ParsedExtractionDisposition::Reset { .. } => 3,
            };
            outcome.nodes = parsed.metrics.visited_top_level_nodes;
            outcome.extracted = parsed.metrics.visited_bytes;
        }
        outcome
    }
}

struct RetainedEntry {
    document: RetainedParseDocument,
    artifact: Option<(ExtractorRevision, ExtractionArtifactV1)>,
}

fn pool_error(operation: &'static str, status: u64, trap: i32) -> ParseError {
    ParseError::RetainedPoolFailed {
        operation,
        status,
        trap,
    }
}

type TreePin = Arc<Mutex<Option<RetainedEntry>>>;

struct ParseTicket {
    id: u64,
    generation: Arc<()>,
}

#[derive(Default)]
struct RetainedParsePoolState {
    handle: u64,
    generation: Arc<()>,
    pins: HashMap<u64, TreePin>,
    removed: Vec<u64>,
    stats: RetainedParsePoolStats,
}

impl Drop for RetainedParsePoolState {
    fn drop(&mut self) {
        if self.handle != 0 {
            // SAFETY: the last pool owner holds the unique Blood handle.
            unsafe { td_parse_pool_drop(self.handle) };
        }
    }
}

impl RetainedParsePoolState {
    // A failed FFI transaction may have changed both the index and a tree.
    // Retire them together. Older callers must never publish into a fresh
    // handle, whose ticket numbers start over at one.
    fn invalidate(&mut self, operation: &'static str, status: u64, trap: i32) -> ParseError {
        let mut stats = std::mem::take(&mut self.stats);
        stats.retained_documents = 0;
        stats.retained_source_bytes = 0;
        stats.failed_parses = stats.failed_parses.saturating_add(1);
        *self = Self::default();
        self.stats = stats;
        pool_error(operation, status, trap)
    }

    fn open(&mut self, limits: RetainedParsePoolLimits) -> Result<(), RetainedParsePoolOpenError> {
        if self.handle != 0 {
            return Ok(());
        }
        let mut handle = 0;
        // SAFETY: the output word is exclusive and lives through the call.
        let (status, trap) = unsafe {
            let status = td_parse_pool_open(
                limits.max_documents,
                limits.max_total_source_bytes,
                limits.document.max_source_bytes,
                &mut handle,
                1,
            );
            (status, blood_last_trap_code())
        };
        match (status, trap) {
            (1, 0) if handle != 0 => {
                self.handle = handle;
                Ok(())
            }
            (2, 0) => Err(RetainedParsePoolOpenError::EmptyCapacity),
            _ => Err(RetainedParsePoolOpenError::OpenFailed { status, trap }),
        }
    }

    fn begin(
        &mut self,
        limits: RetainedParsePoolLimits,
        identity: Option<&ParseDocumentIdentity>,
        size: usize,
    ) -> Result<ParseTicket, ParseError> {
        self.open(limits).map_err(|error| match error {
            RetainedParsePoolOpenError::EmptyCapacity => pool_error("open", 2, 0),
            RetainedParsePoolOpenError::OpenFailed { status, trap } => {
                pool_error("open", u64::from(status), trap)
            }
        })?;
        let (kind, scope, document, worktree, path) = match identity {
            None => (0, "", "", "", ""),
            Some(ParseDocumentIdentity::Repository {
                project_id,
                repository_id,
                worktree_id,
                logical_path,
                ..
            }) => (
                if worktree_id.is_some() { 2 } else { 1 },
                project_id.as_str(),
                repository_id.as_str(),
                worktree_id.as_ref().map_or("", |id| id.as_str()),
                logical_path.as_str(),
            ),
            Some(ParseDocumentIdentity::SessionOverlay {
                scope_identity,
                document_identity,
                logical_path,
                ..
            }) => (
                3,
                scope_identity.as_str(),
                document_identity.as_str(),
                "",
                logical_path.as_str(),
            ),
        };
        let mut ticket = 0;
        // SAFETY: Blood copies the identity fields. The pool lock protects
        // the handle and stats, and the ticket is local to this call.
        let (status, trap) = unsafe {
            let status = td_parse_pool_begin(
                self.handle,
                kind,
                scope.as_ptr(),
                scope.len(),
                document.as_ptr(),
                document.len(),
                worktree.as_ptr(),
                worktree.len(),
                path.as_ptr(),
                path.len(),
                size,
                &mut self.stats,
                &mut ticket,
                1,
            );
            (status, blood_last_trap_code())
        };
        match (status, trap) {
            (1, 0) if identity.is_some() == (ticket != 0) => Ok(ParseTicket {
                id: ticket,
                generation: Arc::clone(&self.generation),
            }),
            (2, 0) => Err(ParseError::SourceTooLarge {
                size,
                limit: limits.max_total_source_bytes,
            }),
            _ => Err(self.invalidate("begin", u64::from(status), trap)),
        }
    }

    fn finish(
        &mut self,
        ticket: ParseTicket,
        result: &Result<Parsed, ParseError>,
        retained: Option<&RetainedEntry>,
    ) -> Result<(), ParseError> {
        if !Arc::ptr_eq(&ticket.generation, &self.generation) {
            return Err(ParseError::StaleReport);
        }
        let outcome = ParseOutcome::from_result(result, retained);
        let mut stats = self.stats.clone();
        self.removed.resize(self.pins.len(), 0);
        // SAFETY: Blood borrows the outcome and both disjoint outputs only
        // under the pool lock. A pin can be removed at most once.
        let (status, trap) = unsafe {
            let status = td_parse_pool_finish(
                self.handle,
                ticket.id,
                &outcome,
                1,
                &mut stats,
                self.removed.as_mut_ptr(),
                self.removed.len(),
            );
            (status, blood_last_trap_code())
        };
        if trap != 0 || status == 0 || status - 1 > self.removed.len() as u64 {
            return Err(self.invalidate("finish", status, trap));
        }
        for id in &self.removed[..(status - 1) as usize] {
            if self.pins.remove(id).is_none() {
                return Err(self.invalidate("release", status, trap));
            }
        }
        self.stats = stats;
        Ok(())
    }
}

/// The pool lock is released before acquiring any document lock. A caller
/// may finish on a detached pin while a new tree opens for the same path.
#[derive(Clone, Default)]
pub struct SharedRetainedParsePool {
    limits: RetainedParsePoolLimits,
    state: Arc<Mutex<RetainedParsePoolState>>,
}

impl SharedRetainedParsePool {
    pub fn new(limits: RetainedParsePoolLimits) -> Result<Self, RetainedParsePoolOpenError> {
        let pool = Self {
            limits,
            ..Self::default()
        };
        pool.lock().open(limits)?;
        Ok(pool)
    }

    fn lock(&self) -> MutexGuard<'_, RetainedParsePoolState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn parse(
        &self,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
    ) -> Result<ParseReport, ParseError> {
        self.parse_internal(identity, language_id, source, None, None)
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
            let (report, extraction) = self.parse_internal(
                identity,
                language_id,
                source,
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
        extraction: Option<(&dyn LanguageExtractor, &ExtractorRevision)>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<(ParseReport, Option<ParsedExtractionArtifactV1>), ParseError> {
        crate::observe::measure_hot_loop!("code_index.collect.parse", {
            let (ticket, pin) = {
                let mut state = self.lock();
                let ticket = state.begin(self.limits, Some(&identity), source.len())?;
                let pin = Arc::clone(state.pins.entry(ticket.id).or_default());
                (ticket, pin)
            };
            let prepared = extraction
                .map(|(extractor, _)| extractor.prepare_parse_source(source))
                .transpose();
            let mut slot = pin.lock().unwrap_or_else(PoisonError::into_inner);
            // A refused preparation still settles the ticket and keeps the tree.
            let result = prepared.and_then(|prepared| {
                self.parse_document(
                    &mut slot,
                    identity,
                    language_id,
                    source,
                    prepared.as_deref().unwrap_or(source),
                    extraction,
                    control,
                )
            });
            self.lock().finish(ticket, &result, slot.as_ref())?;
            result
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
            let ticket = self.lock().begin(self.limits, None, source.len())?;
            let grammar_key = extractor.retained_grammar_key(identity.logical_path());
            let result = extractor
                .prepare_parse_source(source)
                .and_then(|prepared| {
                    self.open_document(
                        identity,
                        language_id,
                        source,
                        &prepared,
                        Some(&grammar_key),
                        control,
                    )
                })
                .and_then(|(document, report)| {
                    let parsed = document.extract_canonical_artifact(extractor, &report, None)?;
                    Ok((report, Some(parsed)))
                });
            self.lock().finish(ticket, &result, None)?;
            let (report, parsed) = result?;
            Ok((report, parsed.ok_or(ParseError::ParseFailed)?))
        })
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
    fn parse_document(
        &self,
        slot: &mut Option<RetainedEntry>,
        identity: ParseDocumentIdentity,
        language_id: &str,
        source: &str,
        prepared_source: &str,
        extraction: Option<(&dyn LanguageExtractor, &ExtractorRevision)>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<Parsed, ParseError> {
        let grammar_key = extraction
            .map(|(extractor, _)| extractor.retained_grammar_key(identity.logical_path()));
        let same_language = slot
            .as_ref()
            .is_some_and(|entry| entry.document.language_id() == language_id);
        let previous = slot.as_ref().and_then(|entry| entry.artifact.as_ref());
        let same_revision = previous
            .zip(extraction)
            .is_some_and(|((revision, _), (_, next))| revision == next);
        // SAFETY: this export takes only scalar facts sampled under the document lock.
        let (action, trap) = unsafe {
            let action = td_parse_pool_action(slot.is_some(), same_language, same_revision);
            (action, blood_last_trap_code())
        };
        let report = match (action, trap) {
            (1 | 2, 0) => {
                let (document, mut report) = self.open_document(
                    identity,
                    language_id,
                    source,
                    prepared_source,
                    grammar_key.as_deref(),
                    control,
                )?;
                if action == 2 {
                    report.reuse = ParseReuse::Reset {
                        reason: ParseResetReason::LanguageChanged,
                    };
                }
                *slot = Some(RetainedEntry {
                    document,
                    artifact: None,
                });
                report
            }
            (3 | 4, 0) => {
                let entry = slot.as_mut().ok_or(ParseError::ParseFailed)?;
                match grammar_key {
                    Some(_) => entry.document.reparse_prepared_with_control(
                        identity,
                        source,
                        prepared_source,
                        control,
                    )?,
                    None => entry.document.reparse(identity, source)?,
                }
            }
            _ => return Err(pool_error("action", u64::from(action), trap)),
        };
        let entry = slot.as_mut().ok_or(ParseError::ParseFailed)?;
        let previous = entry.artifact.take();
        let Some((extractor, revision)) = extraction else {
            return Ok((report, None));
        };
        let prior = match action {
            4 => Some(&previous.as_ref().ok_or(ParseError::ParseFailed)?.1),
            _ => None,
        };
        let parsed = match entry
            .document
            .extract_canonical_artifact(extractor, &report, prior)
        {
            Ok(parsed) => parsed,
            Err(error) => {
                if action == 1 {
                    *slot = None;
                }
                return Err(error);
            }
        };
        entry.artifact = Some((revision.clone(), parsed.artifact.clone()));
        Ok((report, Some(parsed)))
    }

    pub fn stats(&self) -> RetainedParsePoolStats {
        self.lock().stats.clone()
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
    fn refused_finish_retires_mutated_trees_and_rejects_old_tickets_after_reopen() {
        let source = "fn a() {}";
        let pool = SharedRetainedParsePool::new(RetainedParsePoolLimits {
            max_total_source_bytes: source.len(),
            ..RetainedParsePoolLimits::default()
        })
        .expect("valid limits");
        pool.parse(identity(), "rust", source).expect("cold tree");
        let (ticket, late, pin) = {
            let mut state = pool.lock();
            let ticket = state
                .begin(pool.limits, Some(&identity()), source.len())
                .expect("reparse");
            let late = state
                .begin(pool.limits, Some(&identity()), source.len())
                .expect("concurrent caller");
            let pin = Arc::clone(&state.pins[&ticket.id]);
            (ticket, late, pin)
        };
        // The document limit permits this mutation, but the real Blood
        // finish must refuse a charge larger than the pool allowance.
        let mut slot = pin.lock().expect("tree");
        let report = slot
            .as_mut()
            .expect("retained document")
            .document
            .reparse(identity(), "fn larger() {}")
            .expect("document fits its own limit");
        let result = Ok((report, None));
        assert_eq!(
            pool.lock().finish(ticket, &result, slot.as_ref()),
            Err(ParseError::RetainedPoolFailed {
                operation: "finish",
                status: 0,
                trap: 0,
            })
        );
        drop(slot);
        assert_eq!(Arc::strong_count(&pin), 1);
        let stats = pool.stats();
        assert_eq!(stats.retained_documents, 0);
        assert_eq!(stats.retained_source_bytes, 0);
        assert_eq!(stats.initial_parses, 1);
        assert_eq!(stats.failed_parses, 1);

        let fresh = pool.parse(identity(), "rust", source).expect("new pool");
        assert_eq!(fresh.reuse, ParseReuse::Initial);
        let before = pool.stats();
        assert_eq!(
            pool.lock().finish(late, &result, None),
            Err(ParseError::StaleReport)
        );
        assert_eq!(pool.stats(), before);
        let reused = pool.parse(identity(), "rust", source).expect("fresh tree");
        assert_eq!(reused.reuse, ParseReuse::Noop);
    }

    #[test]
    fn source_refusal_preserves_the_tree_and_unretained_work_only_updates_counters() {
        let source = "fn a() {}";
        let pool = SharedRetainedParsePool::new(RetainedParsePoolLimits {
            max_documents: 1,
            max_total_source_bytes: source.len(),
            ..RetainedParsePoolLimits::default()
        })
        .expect("valid limits");
        pool.parse(identity(), "rust", source).expect("cold tree");
        let rejected = pool.parse(identity(), "rust", "fn larger() {}");
        assert_eq!(
            rejected,
            Err(ParseError::SourceTooLarge {
                size: "fn larger() {}".len(),
                limit: source.len(),
            })
        );
        let (_, parsed) = pool
            .parse_and_extract_artifact_unretained_with_control(
                identity(),
                "rust",
                "fn b() {}",
                &tracedecay_code_extraction::RustExtractor,
                None,
            )
            .expect("unretained extraction");
        assert_eq!(
            parsed.disposition,
            ParsedExtractionDisposition::FullDocument
        );
        let report = pool
            .parse(identity(), "rust", source)
            .expect("unchanged tree");
        assert_eq!(report.reuse, ParseReuse::Noop);
        let stats = pool.stats();
        assert_eq!(stats.failed_parses, 1);
        assert_eq!(stats.initial_parses, 2);
        assert_eq!(stats.full_extractions, 1);
        assert_eq!(stats.retained_source_bytes, source.len());
        assert_eq!(stats.retained_documents, 1);
        assert_eq!(stats.evicted_documents, 0);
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
                .pins
                .values()
                .next()
                .cloned()
                .expect("retained document");
            entry
                .lock()
                .expect("retained entry lock")
                .as_mut()
                .expect("retained tree")
                .artifact
                .as_mut()
                .expect("retained artifact")
                .1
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
