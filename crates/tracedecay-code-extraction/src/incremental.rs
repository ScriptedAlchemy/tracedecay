//! Bounded retained Tree-sitter parsing shared by saved indexing and LSP overlays.
//!
//! The retained tree is an operational optimization only. Callers bind every
//! transition to either exact repository evidence or an opaque, exact LSP
//! session scope. Tree-sitter node identity never leaves this module and never
//! becomes code lineage or persisted generation identity.

use std::{
    ops::ControlFlow,
    time::{Duration, Instant},
};

use thiserror::Error;
use tracedecay_domain::{
    CommitId, ContentDigest, ManifestDigest, ProjectId, RefId, RepositoryDirtyStateV1,
    RepositoryId, TreeId, WorktreeId,
};
use tree_sitter::{InputEdit, Language, ParseOptions, Parser, Point, Tree};

use crate::parsed_extraction::{SyntaxRecoveryV1, syntax_recovery};
use crate::ts_provider;

mod extraction;
pub(crate) mod recovery;

/// Default per-document source bound. It matches the LSP overlay hard limit.
pub const DEFAULT_MAX_SOURCE_BYTES: usize = 2 * 1024 * 1024;
/// A malformed edit stream cannot make range reporting itself unbounded.
pub const DEFAULT_MAX_CHANGED_RANGES: usize = 256;
/// Default synchronous parse quantum. An admitted enclosing operation may resume
/// an expired quantum; standalone parsing stops at its cooperative deadline.
/// Cooperative means tree-sitter polls it between parse actions; a grammar
/// scanner that never returns from one call is outside its reach (#1104).
pub const DEFAULT_MAX_PARSE_TIME: Duration = Duration::from_millis(250);

/// Exact authority for source retained by one parser.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ParseDocumentIdentity {
    /// Saved or captured repository content with its complete observable Git
    /// identity. `None` commit/tree values truthfully represent an unborn or
    /// otherwise unavailable Git object; they are never fabricated.
    Repository {
        project_id: ProjectId,
        repository_id: RepositoryId,
        worktree_id: Option<WorktreeId>,
        reference: Option<RefId>,
        commit: Option<CommitId>,
        tree: Option<TreeId>,
        dirty: RepositoryDirtyStateV1,
        logical_path: String,
    },
    /// An unsaved LSP document. The LSP gateway owns the opaque scope and
    /// document digests plus version/content identity; this leaf neither
    /// widens them into repository identity nor persists them.
    SessionOverlay {
        scope_identity: ManifestDigest,
        document_identity: ManifestDigest,
        version: i64,
        content_digest: ContentDigest,
        logical_path: String,
    },
}

impl ParseDocumentIdentity {
    /// Whether two identities name successive states of the same authorized
    /// document. Revision, dirty state, version, and content may move; project,
    /// checkout/session scope, document, and logical path may not.
    pub fn identifies_same_document(&self, next: &Self) -> bool {
        match (self, next) {
            (
                Self::Repository {
                    project_id,
                    repository_id,
                    worktree_id,
                    logical_path,
                    ..
                },
                Self::Repository {
                    project_id: next_project,
                    repository_id: next_repository,
                    worktree_id: next_worktree,
                    logical_path: next_path,
                    ..
                },
            ) => {
                project_id == next_project
                    && repository_id == next_repository
                    && worktree_id == next_worktree
                    && logical_path == next_path
            }
            (
                Self::SessionOverlay {
                    scope_identity,
                    document_identity,
                    logical_path,
                    ..
                },
                Self::SessionOverlay {
                    scope_identity: next_scope,
                    document_identity: next_document,
                    logical_path: next_path,
                    ..
                },
            ) => {
                scope_identity == next_scope
                    && document_identity == next_document
                    && logical_path == next_path
            }
            _ => false,
        }
    }

    pub fn logical_path(&self) -> &str {
        match self {
            Self::Repository { logical_path, .. } | Self::SessionOverlay { logical_path, .. } => {
                logical_path
            }
        }
    }
}

/// Leaf-owned byte row/column point. Columns are bytes, matching Tree-sitter;
/// LSP UTF-16 conversion remains in the gateway.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParsePoint {
    pub row: usize,
    pub column: usize,
}

impl From<ParsePoint> for Point {
    fn from(point: ParsePoint) -> Self {
        Self::new(point.row, point.column)
    }
}

impl From<Point> for ParsePoint {
    fn from(point: Point) -> Self {
        Self {
            row: point.row,
            column: point.column,
        }
    }
}

/// One ordered edit expressed against the document state produced by the
/// preceding edit in the same batch.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParseInputEdit {
    pub start_byte: usize,
    pub old_end_byte: usize,
    pub new_end_byte: usize,
    pub start_position: ParsePoint,
    pub old_end_position: ParsePoint,
    pub new_end_position: ParsePoint,
}

impl From<ParseInputEdit> for InputEdit {
    fn from(edit: ParseInputEdit) -> Self {
        Self {
            start_byte: edit.start_byte,
            old_end_byte: edit.old_end_byte,
            new_end_byte: edit.new_end_byte,
            start_position: edit.start_position.into(),
            old_end_position: edit.old_end_position.into(),
            new_end_position: edit.new_end_position.into(),
        }
    }
}

/// One bounded Tree-sitter changed range.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParseChangedRange {
    pub start_byte: usize,
    pub end_byte: usize,
    pub start_position: ParsePoint,
    pub end_position: ParsePoint,
}

/// Resource bounds carried by a parser instance.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParseLimits {
    pub max_source_bytes: usize,
    pub max_changed_ranges: usize,
    pub max_parse_time: Duration,
}

impl Default for ParseLimits {
    fn default() -> Self {
        Self {
            max_source_bytes: DEFAULT_MAX_SOURCE_BYTES,
            max_changed_ranges: DEFAULT_MAX_CHANGED_RANGES,
            max_parse_time: DEFAULT_MAX_PARSE_TIME,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParseResetReason {
    FullReplacement,
    LanguageChanged,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParseReuse {
    Initial,
    Incremental,
    Noop,
    Reset { reason: ParseResetReason },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ParsePartialReason {
    SyntaxErrors,
    /// Part of the source lies past the nesting limit and was not read.
    NestedTooDeeply,
    ChangedRangesTruncated {
        returned: usize,
        total: usize,
    },
    ExtractionRangesTruncated {
        returned: usize,
        total: usize,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ParseCompleteness {
    Complete,
    Partial { reasons: Vec<ParsePartialReason> },
}

/// Direct operational instrumentation. Values describe work performed, not
/// product identity; no Tree-sitter node or allocation address is exposed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParseMetrics {
    pub source_bytes: usize,
    pub input_edit_count: usize,
    pub changed_bytes: usize,
    pub changed_range_count: usize,
    pub returned_changed_range_count: usize,
    pub extraction_range_count: usize,
    pub returned_extraction_range_count: usize,
    pub parse_elapsed: Duration,
    pub reused_prior_tree: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParseReport {
    pub reuse: ParseReuse,
    pub completeness: ParseCompleteness,
    /// Where the tree departs from its grammar. Coverage accounting reads
    /// this; parse reuse keeps treating any error tree as partial.
    pub syntax: SyntaxRecoveryV1,
    /// Raw structural differences reported by Tree-sitter.
    pub changed_ranges: Vec<ParseChangedRange>,
    /// Complete top-level syntax regions that safely bound canonical
    /// re-extraction. These include byte edits even when the grammar shape did
    /// not change and Tree-sitter returned no structural range.
    pub extraction_ranges: Vec<ParseChangedRange>,
    /// One exact minimal source edit spanning the supplied ordered batch.
    pub source_edit: Option<ParseInputEdit>,
    pub metrics: ParseMetrics,
    state_epoch: u64,
}

#[derive(Clone, Debug, Error, Eq, PartialEq)]
pub enum ParseError {
    #[error("no bundled Tree-sitter grammar is available for language {language_id}")]
    UnsupportedLanguage { language_id: String },
    #[error("source is {size} bytes, exceeding the retained parser limit of {limit}")]
    SourceTooLarge { size: usize, limit: usize },
    #[error("the edit batch does not describe the supplied source: {detail}")]
    InvalidEdit { detail: String },
    #[error("prepared parser source does not preserve original byte/newline positions")]
    PreparedSourceShapeMismatch,
    #[error("the next parse identity names another document")]
    IdentityMismatch,
    #[error("the parse report does not describe the retained document's current state")]
    StaleReport,
    #[error("Tree-sitter rejected the bundled grammar for {language_id}: {detail}")]
    GrammarRejected { language_id: String, detail: String },
    #[error("Tree-sitter parsing exceeded {limit:?}")]
    TimedOut { limit: Duration },
    #[error("parser work limit exceeded")]
    WorkLimit,
    #[error("Tree-sitter did not produce a syntax tree")]
    ParseFailed,
}

/// One session-local or indexing-owner-local retained parser and tree.
///
/// Updates are atomic: validation and parsing happen against cloned tree
/// state, and a failure leaves the prior source, identity, and tree intact.
pub struct RetainedParseDocument {
    identity: ParseDocumentIdentity,
    language_id: String,
    source: String,
    /// Masked parse text handed to Tree-sitter when it differs from `source`;
    /// `None` means the parse text is byte-identical to `source` (every plain
    /// grammar). Retaining only the divergent case avoids storing two
    /// identical full-source copies per document.
    parsed_source: Option<String>,
    /// Each parse takes a fresh parser: a retained parser keeps its parse
    /// stacks, which outweigh the tree (12.2 MB across 38 retained
    /// documents), and the retained tree alone carries incremental reuse.
    language: Language,
    grammar: recovery::Grammar,
    // A repaired tree was built from temporary bytes. Never apply raw edits
    // to it, even if an edit appears to be outside the repaired region.
    recovered: bool,
    /// Whether the tree leaves out source past the nesting limit.
    cut: Option<ParsePartialReason>,
    tree: Tree,
    limits: ParseLimits,
    state_epoch: u64,
}

/// One finished parse, after any repair and depth limit.
struct ParsedTree {
    tree: Tree,
    /// The tree was built from temporary bytes, not from the source itself.
    recovered: bool,
    cut: Option<ParsePartialReason>,
    elapsed: Duration,
}

/// `Some` only when the parse text diverges from `source`, so one document
/// never retains two identical full-source `String`s.
fn normalize_parsed_source(source: &str, parsed_source: String) -> Option<String> {
    (parsed_source != source).then_some(parsed_source)
}

impl RetainedParseDocument {
    pub fn open(
        identity: ParseDocumentIdentity,
        language_id: impl Into<String>,
        source: impl Into<String>,
        limits: ParseLimits,
    ) -> Result<(Self, ParseReport), ParseError> {
        let language_id = language_id.into();
        let source = source.into();
        let grammar_key = grammar_key(&language_id, identity.logical_path()).to_owned();
        Self::open_normalized(
            identity,
            language_id,
            grammar_key,
            source,
            None,
            limits,
            None,
        )
    }

    pub fn open_prepared(
        identity: ParseDocumentIdentity,
        language_id: impl Into<String>,
        grammar_key: impl Into<String>,
        source: impl Into<String>,
        parsed_source: impl Into<String>,
        limits: ParseLimits,
    ) -> Result<(Self, ParseReport), ParseError> {
        Self::open_prepared_with_control(
            identity,
            language_id,
            grammar_key,
            source,
            parsed_source,
            limits,
            None,
        )
    }

    /// Resume expired parse quanta while the enclosing operation remains admitted.
    /// The control is checked by Tree-sitter between parse actions and is never retained.
    pub fn open_prepared_with_control(
        identity: ParseDocumentIdentity,
        language_id: impl Into<String>,
        grammar_key: impl Into<String>,
        source: impl Into<String>,
        parsed_source: impl Into<String>,
        limits: ParseLimits,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<(Self, ParseReport), ParseError> {
        let source = source.into();
        let parsed_source = normalize_parsed_source(&source, parsed_source.into());
        Self::open_normalized(
            identity,
            language_id.into(),
            grammar_key.into(),
            source,
            parsed_source,
            limits,
            control,
        )
    }

    fn open_normalized(
        identity: ParseDocumentIdentity,
        language_id: String,
        grammar_key: String,
        source: String,
        parsed_source: Option<String>,
        limits: ParseLimits,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<(Self, ParseReport), ParseError> {
        ensure_source_bound(&source, limits)?;
        if let Some(parsed) = parsed_source.as_deref() {
            validate_prepared_source(&source, parsed)?;
        }
        let (language, mut parser) = crate::observe::measure_language(|| {
            let language = ts_provider::try_language(&grammar_key).map_err(|_| {
                ParseError::UnsupportedLanguage {
                    language_id: language_id.clone(),
                }
            })?;
            let parser = parser_for(&language_id, &language)?;
            Ok::<_, ParseError>((language, parser))
        })?;
        let parse_text = parsed_source.as_deref().unwrap_or(&source);
        let grammar = recovery::Grammar::for_key(&grammar_key);
        let parsed = parse_with_deadline(&mut parser, grammar, parse_text, None, limits, control)?;
        let changed_ranges = if source.is_empty() {
            Vec::new()
        } else {
            vec![ParseChangedRange {
                start_byte: 0,
                end_byte: source.len(),
                start_position: ParsePoint { row: 0, column: 0 },
                end_position: point_at(&source, source.len()),
            }]
        };
        let report = report_for(
            ParseReuse::Initial,
            &parsed,
            changed_ranges.clone(),
            changed_ranges,
            None,
            source.len(),
            0,
            false,
            limits.max_changed_ranges,
            1,
        );
        Ok((
            Self {
                identity,
                language_id,
                source,
                parsed_source,
                language,
                grammar,
                recovered: parsed.recovered,
                cut: parsed.cut,
                tree: parsed.tree,
                limits,
                state_epoch: 1,
            },
            report,
        ))
    }

    pub fn identity(&self) -> &ParseDocumentIdentity {
        &self.identity
    }

    pub fn language_id(&self) -> &str {
        &self.language_id
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    /// The text used for extraction before any temporary grammar repair: the mask
    /// for composite adapters, `source` itself for plain grammars.
    fn parsed_source_text(&self) -> &str {
        self.parsed_source.as_deref().unwrap_or(&self.source)
    }

    pub fn retained_source_bytes(&self) -> usize {
        self.source.len()
    }

    pub fn apply_edits(
        &mut self,
        next_identity: ParseDocumentIdentity,
        edits: &[ParseInputEdit],
        new_source: impl Into<String>,
    ) -> Result<ParseReport, ParseError> {
        self.apply_edits_normalized(next_identity, edits, new_source.into(), None, None, None)
    }

    pub fn apply_edits_prepared(
        &mut self,
        next_identity: ParseDocumentIdentity,
        edits: &[ParseInputEdit],
        new_source: impl Into<String>,
        new_parsed_source: impl Into<String>,
    ) -> Result<ParseReport, ParseError> {
        let new_source = new_source.into();
        let new_parsed_source = normalize_parsed_source(&new_source, new_parsed_source.into());
        self.apply_edits_normalized(
            next_identity,
            edits,
            new_source,
            new_parsed_source,
            None,
            None,
        )
    }

    fn apply_edits_normalized(
        &mut self,
        next_identity: ParseDocumentIdentity,
        edits: &[ParseInputEdit],
        new_source: String,
        new_parsed_source: Option<String>,
        source_edit: Option<ParseInputEdit>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<ParseReport, ParseError> {
        if !self.identity.identifies_same_document(&next_identity) {
            return Err(ParseError::IdentityMismatch);
        }
        ensure_source_bound(&new_source, self.limits)?;
        if let Some(parsed) = new_parsed_source.as_deref() {
            validate_prepared_source(&new_source, parsed)?;
        }
        validate_edits(self.source.len(), new_source.len(), edits)?;
        if edits.is_empty() {
            if self.source != new_source || self.parsed_source != new_parsed_source {
                return Err(ParseError::InvalidEdit {
                    detail: "an empty edit batch changed source bytes".to_owned(),
                });
            }
            self.identity = next_identity;
            self.state_epoch = self.state_epoch.saturating_add(1);
            return Ok(ParseReport {
                reuse: ParseReuse::Noop,
                completeness: completeness_for(&self.tree, self.cut.as_ref(), None, None),
                syntax: syntax_recovery(&self.tree),
                changed_ranges: Vec::new(),
                extraction_ranges: Vec::new(),
                source_edit: None,
                metrics: ParseMetrics {
                    source_bytes: self.source.len(),
                    input_edit_count: 0,
                    changed_bytes: 0,
                    changed_range_count: 0,
                    returned_changed_range_count: 0,
                    extraction_range_count: 0,
                    returned_extraction_range_count: 0,
                    parse_elapsed: Duration::ZERO,
                    reused_prior_tree: true,
                },
                state_epoch: self.state_epoch,
            });
        }

        if self.recovered {
            return self.replace_normalized(next_identity, new_source, new_parsed_source, control);
        }
        let source_edit = source_edit.unwrap_or_else(|| minimal_edit(&self.source, &new_source));
        let mut edited_tree = self.tree.clone();
        for edit in edits {
            edited_tree.edit(&(*edit).into());
        }
        let parse_text = new_parsed_source.as_deref().unwrap_or(&new_source);
        let parsed = parse_with_deadline(
            &mut parser_for(&self.language_id, &self.language)?,
            self.grammar,
            parse_text,
            Some(&edited_tree),
            self.limits,
            control,
        )?;
        if parsed.recovered {
            // The retry started from scratch and may change owners outside
            // the edit, so replace the entire extraction artifact too.
            return Ok(self.install_replacement(
                next_identity,
                new_source,
                new_parsed_source,
                parsed,
            ));
        }
        let (changed_ranges, extraction_ranges) = crate::observe::measure_change_ranges(|| {
            let changed_ranges = edited_tree
                .changed_ranges(&parsed.tree)
                .map(|range| ParseChangedRange {
                    start_byte: range.start_byte,
                    end_byte: range.end_byte,
                    start_position: range.start_point.into(),
                    end_position: range.end_point.into(),
                })
                .collect::<Vec<_>>();
            let extraction_ranges =
                extraction_ranges(&parsed.tree, &new_source, &source_edit, &changed_ranges);
            (changed_ranges, extraction_ranges)
        });
        let next_epoch = self.state_epoch.saturating_add(1);
        let report = report_for(
            ParseReuse::Incremental,
            &parsed,
            changed_ranges,
            extraction_ranges,
            Some(source_edit),
            new_source.len(),
            edits.len(),
            true,
            self.limits.max_changed_ranges,
            next_epoch,
        );
        self.identity = next_identity;
        self.source = new_source;
        self.parsed_source = new_parsed_source;
        self.tree = parsed.tree;
        self.state_epoch = next_epoch;
        Ok(report)
    }

    /// Compute one byte-exact minimal edit and incrementally parse saved source.
    pub fn reparse(
        &mut self,
        next_identity: ParseDocumentIdentity,
        new_source: impl Into<String>,
    ) -> Result<ParseReport, ParseError> {
        self.reparse_normalized(next_identity, new_source.into(), None, None)
    }

    pub fn reparse_prepared_with_control(
        &mut self,
        next_identity: ParseDocumentIdentity,
        new_source: impl Into<String>,
        new_parsed_source: impl Into<String>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<ParseReport, ParseError> {
        let new_source = new_source.into();
        let new_parsed_source = normalize_parsed_source(&new_source, new_parsed_source.into());
        self.reparse_normalized(next_identity, new_source, new_parsed_source, control)
    }

    fn reparse_normalized(
        &mut self,
        next_identity: ParseDocumentIdentity,
        new_source: String,
        new_parsed_source: Option<String>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<ParseReport, ParseError> {
        if self.source == new_source {
            if self.parsed_source != new_parsed_source {
                return self.replace_normalized(
                    next_identity,
                    new_source,
                    new_parsed_source,
                    control,
                );
            }
            return self.apply_edits_normalized(
                next_identity,
                &[],
                new_source,
                new_parsed_source,
                None,
                control,
            );
        }
        let edit = minimal_edit(&self.source, &new_source);
        self.apply_edits_normalized(
            next_identity,
            &[edit],
            new_source,
            new_parsed_source,
            Some(edit),
            control,
        )
    }

    /// Parse a whole-document replacement without consulting the prior tree.
    pub fn replace(
        &mut self,
        next_identity: ParseDocumentIdentity,
        new_source: impl Into<String>,
    ) -> Result<ParseReport, ParseError> {
        self.replace_normalized(next_identity, new_source.into(), None, None)
    }

    pub fn replace_prepared(
        &mut self,
        next_identity: ParseDocumentIdentity,
        new_source: impl Into<String>,
        new_parsed_source: impl Into<String>,
    ) -> Result<ParseReport, ParseError> {
        let new_source = new_source.into();
        let new_parsed_source = normalize_parsed_source(&new_source, new_parsed_source.into());
        self.replace_normalized(next_identity, new_source, new_parsed_source, None)
    }

    fn replace_normalized(
        &mut self,
        next_identity: ParseDocumentIdentity,
        new_source: String,
        new_parsed_source: Option<String>,
        control: Option<&dyn Fn() -> bool>,
    ) -> Result<ParseReport, ParseError> {
        if !self.identity.identifies_same_document(&next_identity) {
            return Err(ParseError::IdentityMismatch);
        }
        ensure_source_bound(&new_source, self.limits)?;
        if let Some(parsed) = new_parsed_source.as_deref() {
            validate_prepared_source(&new_source, parsed)?;
        }
        let parse_text = new_parsed_source.as_deref().unwrap_or(&new_source);
        let parsed = parse_with_deadline(
            &mut parser_for(&self.language_id, &self.language)?,
            self.grammar,
            parse_text,
            None,
            self.limits,
            control,
        )?;
        Ok(self.install_replacement(next_identity, new_source, new_parsed_source, parsed))
    }

    fn install_replacement(
        &mut self,
        next_identity: ParseDocumentIdentity,
        new_source: String,
        new_parsed_source: Option<String>,
        parsed: ParsedTree,
    ) -> ParseReport {
        let ranges = if new_source.is_empty() {
            Vec::new()
        } else {
            vec![ParseChangedRange {
                start_byte: 0,
                end_byte: new_source.len(),
                start_position: ParsePoint { row: 0, column: 0 },
                end_position: point_at(&new_source, new_source.len()),
            }]
        };
        let report = report_for(
            ParseReuse::Reset {
                reason: ParseResetReason::FullReplacement,
            },
            &parsed,
            ranges.clone(),
            ranges,
            None,
            new_source.len(),
            0,
            false,
            self.limits.max_changed_ranges,
            self.state_epoch.saturating_add(1),
        );
        self.identity = next_identity;
        self.source = new_source;
        self.parsed_source = new_parsed_source;
        self.tree = parsed.tree;
        self.recovered = parsed.recovered;
        self.cut = parsed.cut;
        self.state_epoch = report.state_epoch;
        report
    }
}

fn parser_for(language_id: &str, language: &Language) -> Result<Parser, ParseError> {
    let mut parser = Parser::new();
    parser
        .set_language(language)
        .map_err(|error| ParseError::GrammarRejected {
            language_id: language_id.to_owned(),
            detail: error.to_string(),
        })?;
    Ok(parser)
}

fn ensure_source_bound(source: &str, limits: ParseLimits) -> Result<(), ParseError> {
    if source.len() > limits.max_source_bytes {
        return Err(ParseError::SourceTooLarge {
            size: source.len(),
            limit: limits.max_source_bytes,
        });
    }
    Ok(())
}

fn validate_prepared_source(source: &str, prepared: &str) -> Result<(), ParseError> {
    let same_shape = source.len() == prepared.len()
        && source
            .bytes()
            .zip(prepared.bytes())
            .all(|(original, parsed)| (original == b'\n') == (parsed == b'\n'));
    if !same_shape {
        return Err(ParseError::PreparedSourceShapeMismatch);
    }
    Ok(())
}

/// Discovery and full extraction use the same work bound and repairs as indexing.
pub(crate) fn parse_fresh(
    parser: &mut Parser,
    key: &str,
    source: &str,
) -> Result<Tree, ParseError> {
    let limits = ParseLimits {
        max_parse_time: Duration::MAX,
        ..ParseLimits::default()
    };
    parse_with_deadline(
        parser,
        recovery::Grammar::for_key(key),
        source,
        None,
        limits,
        None,
    )
    .map(|parsed| parsed.tree)
}

fn parse_with_deadline(
    parser: &mut Parser,
    grammar: recovery::Grammar,
    source: &str,
    old_tree: Option<&Tree>,
    limits: ParseLimits,
    control: Option<&dyn Fn() -> bool>,
) -> Result<ParsedTree, ParseError> {
    let started = Instant::now();
    if matches!(grammar, recovery::Grammar::ObjectiveC)
        && crate::grammar_limits::objc_blocks_too_deep(source)
    {
        return Err(ParseError::WorkLimit);
    }
    // Elixir looks through the rest of a blank run at every newline. Skip only
    // complete leading blank lines, preserving the indentation of the first
    // token and the original byte and line coordinates. Ranges persist on a
    // reused parser, so restore the default even when parsing fails.
    let skip = if matches!(grammar, recovery::Grammar::Elixir) {
        let leading = source.len() - source.trim_start_matches([' ', '\t', '\r', '\n']).len();
        source[..leading].rfind('\n').map_or(0, |i| i + 1)
    } else {
        0
    };
    if skip > 0 {
        parser
            .set_included_ranges(&[tree_sitter::Range {
                start_byte: skip,
                start_point: point_at(source, skip).into(),
                end_byte: source.len(),
                end_point: point_at(source, source.len()).into(),
            }])
            .map_err(|_| ParseError::ParseFailed)?;
    }
    let result = crate::observe::measure_parse_file(|| {
        let fitted = crate::grammar_limits::fit(grammar, source);
        // The prior tree describes the author's bytes.
        let old_tree = old_tree.filter(|_| fitted.is_none());
        let (source, incomplete) = fitted
            .as_ref()
            .map_or((source, false), |fit| (fit.text.as_str(), fit.incomplete));
        // Share fuel across recovery, depth repairs and scheduling quanta.
        // Count scanner input refills too: one token can scan the file repeatedly
        // without returning to Tree-sitter's parser progress callback.
        let fuel = std::cell::Cell::new(4096 + source.len() / 2);
        let tree = parse_with_deadline_unmeasured(
            parser, source, old_tree, limits, control, started, &fuel,
        )?;
        let mut parse = |candidate: &str| {
            parse_with_deadline_unmeasured(parser, candidate, None, limits, control, started, &fuel)
        };
        let (tree, repaired) = grammar.retry(source, tree, &mut parse)?;
        let (tree, nested_too_deeply) = crate::depth::limit(source, tree, parse)?;
        // What an extractor will not find, although the tree has no error for it.
        let cut = if nested_too_deeply || incomplete {
            Some(ParsePartialReason::NestedTooDeeply)
        } else {
            (repaired && matches!(grammar, recovery::Grammar::Fortran))
                .then_some(ParsePartialReason::SyntaxErrors)
        };
        Ok(ParsedTree {
            tree,
            recovered: repaired || fitted.is_some() || cut.is_some(),
            cut,
            elapsed: started.elapsed(),
        })
    });
    if skip > 0 {
        parser
            .set_included_ranges(&[])
            .map_err(|_| ParseError::ParseFailed)?;
    }
    result
}

fn parse_with_deadline_unmeasured(
    parser: &mut Parser,
    source: &str,
    old_tree: Option<&Tree>,
    limits: ParseLimits,
    control: Option<&dyn Fn() -> bool>,
    started: Instant,
    fuel: &std::cell::Cell<usize>,
) -> Result<Tree, ParseError> {
    if limits.max_parse_time.is_zero()
        || (control.is_none() && started.elapsed() >= limits.max_parse_time)
    {
        return Err(ParseError::TimedOut {
            limit: limits.max_parse_time,
        });
    }
    let bytes = source.as_bytes();
    let exhausted = || {
        fuel.set(fuel.get().saturating_sub(1));
        fuel.get() == 0
    };
    loop {
        if control.is_some_and(|admitted| !admitted()) {
            parser.reset();
            return Err(ParseError::TimedOut {
                limit: limits.max_parse_time,
            });
        }
        let quantum_started = if control.is_some() {
            Instant::now()
        } else {
            started
        };
        let mut timed_out = false;
        let mut interrupted = false;
        let mut progress = |_: &tree_sitter::ParseState| {
            interrupted = control.is_some_and(|admitted| !admitted());
            timed_out = quantum_started.elapsed() >= limits.max_parse_time;
            if exhausted() || interrupted || timed_out {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        };
        let options = ParseOptions::new().progress_callback(&mut progress);
        let tree = parser.parse_with_options(
            &mut |offset, _| {
                if exhausted() {
                    return &bytes[..0];
                }
                let rest = bytes.get(offset..).unwrap_or(&[]);
                &rest[..rest.len().min(512)]
            },
            old_tree,
            Some(options),
        );
        // A scanner that saw synthetic EOF may still have returned a tree.
        if fuel.get() == 0 {
            parser.reset();
            return Err(ParseError::WorkLimit);
        }
        if let Some(tree) = tree {
            return Ok(tree);
        }
        if timed_out && !interrupted && control.is_some_and(|admitted| admitted()) {
            // Tree-sitter resumes its suspended parse with the same input and old
            // tree. Reset only on terminal failure, not between admitted quanta.
            std::thread::yield_now();
            continue;
        }
        parser.reset();
        return if timed_out || interrupted {
            Err(ParseError::TimedOut {
                limit: limits.max_parse_time,
            })
        } else {
            Err(ParseError::ParseFailed)
        };
    }
}

fn validate_edits(
    initial_len: usize,
    expected_len: usize,
    edits: &[ParseInputEdit],
) -> Result<(), ParseError> {
    let mut current_len = initial_len;
    for (index, edit) in edits.iter().enumerate() {
        if edit.start_byte > edit.old_end_byte
            || edit.old_end_byte > current_len
            || edit.new_end_byte < edit.start_byte
        {
            return Err(ParseError::InvalidEdit {
                detail: format!("edit {index} has byte bounds outside the evolving source"),
            });
        }
        let removed = edit.old_end_byte - edit.start_byte;
        let inserted = edit.new_end_byte - edit.start_byte;
        current_len = current_len
            .checked_sub(removed)
            .and_then(|value| value.checked_add(inserted))
            .ok_or_else(|| ParseError::InvalidEdit {
                detail: format!("edit {index} overflows source length"),
            })?;
    }
    if current_len != expected_len {
        return Err(ParseError::InvalidEdit {
            detail: format!(
                "ordered edits produce {current_len} bytes but supplied source has {expected_len}"
            ),
        });
    }
    Ok(())
}

fn minimal_edit(before: &str, after: &str) -> ParseInputEdit {
    let before_bytes = before.as_bytes();
    let after_bytes = after.as_bytes();
    let mut prefix = before_bytes
        .iter()
        .zip(after_bytes)
        .take_while(|(left, right)| left == right)
        .count();
    while !before.is_char_boundary(prefix) || !after.is_char_boundary(prefix) {
        prefix -= 1;
    }

    let available_before = before.len() - prefix;
    let available_after = after.len() - prefix;
    let mut suffix = before_bytes[prefix..]
        .iter()
        .rev()
        .zip(after_bytes[prefix..].iter().rev())
        .take(available_before.min(available_after))
        .take_while(|(left, right)| left == right)
        .count();
    while !before.is_char_boundary(before.len() - suffix)
        || !after.is_char_boundary(after.len() - suffix)
    {
        suffix -= 1;
    }

    let old_end = before.len() - suffix;
    let new_end = after.len() - suffix;
    ParseInputEdit {
        start_byte: prefix,
        old_end_byte: old_end,
        new_end_byte: new_end,
        start_position: point_at(before, prefix),
        old_end_position: point_at(before, old_end),
        new_end_position: point_at(after, new_end),
    }
}

fn point_at(source: &str, byte: usize) -> ParsePoint {
    let prefix = &source[..byte];
    let row = prefix.bytes().filter(|value| *value == b'\n').count();
    let column = prefix
        .rfind('\n')
        .map_or(prefix.len(), |line_start| prefix.len() - line_start - 1);
    ParsePoint { row, column }
}

fn extraction_ranges(
    tree: &Tree,
    source: &str,
    edit: &ParseInputEdit,
    structural: &[ParseChangedRange],
) -> Vec<ParseChangedRange> {
    if source.is_empty() {
        return Vec::new();
    }
    let mut seeds = structural.to_vec();
    seeds.push(ParseChangedRange {
        start_byte: edit.start_byte.min(source.len()),
        end_byte: edit.new_end_byte.min(source.len()),
        start_position: edit.start_position,
        end_position: edit.new_end_position,
    });
    let root = tree.root_node();
    let mut expanded = seeds
        .into_iter()
        .filter_map(|range| {
            let start = range.start_byte.min(source.len().saturating_sub(1));
            let end = range
                .end_byte
                .max(start.saturating_add(1))
                .min(source.len());
            let mut node = root.descendant_for_byte_range(start, end)?;
            while let Some(parent) = node.parent() {
                if parent.id() == root.id() {
                    break;
                }
                node = parent;
            }
            let mut region_start = node;
            while let Some(previous) = region_start.prev_named_sibling() {
                if !is_attached_leading_syntax(previous.kind()) {
                    break;
                }
                region_start = previous;
            }
            let mut region_end = node;
            while let Some(next) = region_end.next_named_sibling() {
                if next.start_position().row != region_end.end_position().row {
                    break;
                }
                region_end = next;
            }
            Some(ParseChangedRange {
                start_byte: region_start.start_byte(),
                end_byte: region_end.end_byte(),
                start_position: region_start.start_position().into(),
                end_position: region_end.end_position().into(),
            })
        })
        .collect::<Vec<_>>();
    expanded.sort_by_key(|range| (range.start_byte, range.end_byte));
    expanded.dedup_by(|left, right| {
        left.start_byte == right.start_byte && left.end_byte == right.end_byte
    });
    expanded
}

fn is_attached_leading_syntax(kind: &str) -> bool {
    matches!(
        kind,
        "annotation"
            | "attribute"
            | "attribute_item"
            | "block_comment"
            | "comment"
            | "decorator"
            | "line_comment"
            | "marker_annotation"
    )
}

#[allow(clippy::too_many_arguments)]
fn report_for(
    reuse: ParseReuse,
    parsed: &ParsedTree,
    mut changed_ranges: Vec<ParseChangedRange>,
    mut extraction_ranges: Vec<ParseChangedRange>,
    source_edit: Option<ParseInputEdit>,
    source_bytes: usize,
    input_edit_count: usize,
    reused_prior_tree: bool,
    max_changed_ranges: usize,
    state_epoch: u64,
) -> ParseReport {
    let total_ranges = changed_ranges.len();
    let total_extraction_ranges = extraction_ranges.len();
    let changed_truncated = (total_ranges > max_changed_ranges).then_some(total_ranges);
    let extraction_truncated =
        (total_extraction_ranges > max_changed_ranges).then_some(total_extraction_ranges);
    changed_ranges.truncate(max_changed_ranges);
    extraction_ranges.truncate(max_changed_ranges);
    let changed_bytes = extraction_ranges.iter().fold(0usize, |total, range| {
        total.saturating_add(range.end_byte.saturating_sub(range.start_byte))
    });
    ParseReport {
        reuse,
        completeness: completeness_for(
            &parsed.tree,
            parsed.cut.as_ref(),
            changed_truncated.map(|total| (changed_ranges.len(), total)),
            extraction_truncated.map(|total| (extraction_ranges.len(), total)),
        ),
        syntax: syntax_recovery(&parsed.tree),
        metrics: ParseMetrics {
            source_bytes,
            input_edit_count,
            changed_bytes,
            changed_range_count: total_ranges,
            returned_changed_range_count: changed_ranges.len(),
            extraction_range_count: total_extraction_ranges,
            returned_extraction_range_count: extraction_ranges.len(),
            parse_elapsed: parsed.elapsed,
            reused_prior_tree,
        },
        changed_ranges,
        extraction_ranges,
        source_edit,
        state_epoch,
    }
}

fn completeness_for(
    tree: &Tree,
    cut: Option<&ParsePartialReason>,
    changed_truncated: Option<(usize, usize)>,
    extraction_truncated: Option<(usize, usize)>,
) -> ParseCompleteness {
    let mut reasons = Vec::new();
    if tree.root_node().has_error() {
        reasons.push(ParsePartialReason::SyntaxErrors);
    }
    reasons.extend(cut.cloned());
    if let Some((returned, total)) = changed_truncated {
        reasons.push(ParsePartialReason::ChangedRangesTruncated { returned, total });
    }
    if let Some((returned, total)) = extraction_truncated {
        reasons.push(ParsePartialReason::ExtractionRangesTruncated { returned, total });
    }
    if reasons.is_empty() {
        ParseCompleteness::Complete
    } else {
        ParseCompleteness::Partial { reasons }
    }
}

fn grammar_key<'a>(language_id: &'a str, logical_path: &str) -> &'a str {
    match language_id {
        "astro" | "svelte" => "typescript",
        "c#" | "csharp" => "c_sharp",
        "c++" => "cpp",
        "f#" => "fsharp",
        "metal" => "cpp",
        "objective-c" => "objc",
        "quickbasic" => "qbasic",
        "javascriptreact" | "jsx" => "javascript",
        "typescript" => match logical_path.rsplit('.').next() {
            Some("tsx") => "tsx",
            Some("js" | "jsx") => "javascript",
            _ => "typescript",
        },
        "typescriptreact" => "tsx",
        _ => language_id,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "lang-objc")]
    #[test]
    fn objc_limits_open_blocks_but_ignores_comments_and_literals() {
        let grammar = ts_provider::try_language("objc").unwrap();
        let mut parser = parser_for("objc", &grammar).unwrap();
        let nested = "{-".repeat(5000);
        assert!(matches!(
            parse_fresh(&mut parser, "objc", &nested),
            Err(ParseError::WorkLimit)
        ));
        let source = format!("/* {nested} */\n// {nested}\nconst char *text = \"{nested}\";");
        let tree = parse_fresh(&mut parser, "objc", &source).unwrap();
        assert!(!tree.root_node().has_error());
        assert_eq!(tree.root_node().end_byte(), source.len());
    }

    #[cfg(feature = "lang-elixir")]
    #[test]
    fn elixir_blank_prefix_preserves_positions_and_does_not_survive_reuse() {
        let grammar = ts_provider::try_language("elixir").unwrap();
        let mut parser = parser_for("elixir", &grammar).unwrap();
        let prefix = "  \r\n".repeat(16_384);
        let source = format!("{prefix}  defmodule Tiny do end\n");
        let tree = parse_fresh(&mut parser, "elixir", &source).unwrap();
        let item = tree.root_node().named_child(0).unwrap();
        assert_eq!(item.start_byte(), prefix.len() + 2);
        assert_eq!(item.start_position(), Point::new(16_384, 2));
        let empty = parse_fresh(&mut parser, "elixir", &prefix).unwrap();
        assert_eq!(empty.root_node().named_child_count(), 0);
        let next = parse_fresh(&mut parser, "elixir", "defmodule Next do end").unwrap();
        assert_eq!(next.root_node().named_child(0).unwrap().start_byte(), 0);
    }

    #[cfg(any(feature = "medium-grammars", feature = "large-grammars"))]
    #[test]
    fn exhausted_scanner_input_cannot_publish_a_truncated_tree() {
        let grammar = ts_provider::try_language("rust").unwrap();
        let mut parser = parser_for("rust", &grammar).unwrap();
        let source = format!("/*{}*/ fn intact() {{}}", "x".repeat(4096));
        let fuel = std::cell::Cell::new(2);
        let parsed = parse_with_deadline_unmeasured(
            &mut parser,
            &source,
            None,
            ParseLimits::default(),
            Some(&|| true),
            Instant::now(),
            &fuel,
        );
        assert!(matches!(parsed, Err(ParseError::WorkLimit)));
        let tree = parse_fresh(&mut parser, "rust", &source).unwrap();
        assert_eq!(tree.root_node().end_byte(), source.len());
    }

    #[test]
    fn minimal_edit_is_confined_to_the_changed_token() {
        let before = "fn unchanged() {}\nfn edited() -> u32 { 1 }\n";
        let after = "fn unchanged() {}\nfn edited() -> u32 { 123 }\n";
        let edit = minimal_edit(before, after);

        assert_eq!(&before[edit.start_byte..edit.old_end_byte], "");
        assert_eq!(&after[edit.start_byte..edit.new_end_byte], "23");
        assert_eq!(edit.start_position, ParsePoint { row: 1, column: 22 });
        assert_eq!(edit.old_end_position, ParsePoint { row: 1, column: 22 });
        assert_eq!(edit.new_end_position, ParsePoint { row: 1, column: 24 });
    }
}
