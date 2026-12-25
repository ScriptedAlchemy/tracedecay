//! Language extractor port (Plan 25 phase 3): `languages.rs` owns the
//! descriptors; this module owns the extractor contract
//! `LanguageExtractor::extract(&BoundCodeFileV1, &LanguageDescriptorV1,
//! &CancellationToken) -> Result<ExtractionBatchV1, ExtractionFailureV1>`.
//!
//! Extraction acquires one tree-sitter parser from the descriptor's pinned
//! grammar; the in-process `ast-grep-core` structural kernel shares that
//! pinned grammar and source generation. Parse errors and unsupported
//! constructs are preserved as evidence; extraction never invents successful
//! structure.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use tracedecay_code_extraction::{
    ExtractedImportEvidenceV1, ExtractedSchemaEvidenceV1, ExtractedTypeScriptTypeRowV1,
    ExtractionArtifactV1, SchemaEvidenceIssueV1, TypeScriptExtractor,
};
use tracedecay_domain::{
    CodeGenerationId, ComplexityAnalysisV1, ContentDigest, Edge, ExtractorRevision,
    FileOccurrenceId, GrammarRevision, LanguageDescriptorRevision, LanguageDescriptorV1,
    LanguageId, ManifestDigest, Node, SourceSpan, UnresolvedRef, ValidatedCodeFileV1, Visibility,
    canonical_sha256,
};

use super::{
    intake::{BoundCodeFileAuthorityV1, BoundCodeFileV1},
    languages::canonical_language_id,
};

const PARSER_IMPORT_ROWS_DIGEST_SEPARATOR: &str = "tracedecay.code-index-parser-import-rows.v1";

/// Binding spans identify individual imported names. File relationships also
/// need the whole statement, including multiline clauses and the terminator.
/// Keep these presentation spans separate from the sealed binding authority.
pub fn import_statements(source: &str, extension: &str) -> Result<Vec<SourceSpan>, String> {
    let tree = if extension.eq_ignore_ascii_case("py") {
        tracedecay_code_extraction::ts_provider::parse_extractor_source("python", "Python", source)?
    } else {
        TypeScriptExtractor::parse_source(source, extension)?
    };
    let root = tree.root_node();
    let mut cursor = root.walk();
    Ok(root
        .named_children(&mut cursor)
        .filter(|node| {
            matches!(node.kind(), "import_statement" | "import_from_statement") && !node.has_error()
        })
        .map(|node| SourceSpan {
            start_byte: node.start_byte() as u64,
            end_byte: node.end_byte() as u64,
        })
        .collect())
}

pub use tracedecay_code_extraction::syntax::{SyntaxRead, SyntaxRows};

/// Flat syntax rows for a file of `language`, from the grammar its extractor
/// uses. `None` when the registry has no grammar under that identity.
pub fn syntax_rows(
    source: &str,
    language: &LanguageId,
    max_nodes: usize,
    proceed: &dyn Fn() -> bool,
) -> Option<Result<SyntaxRead, String>> {
    let key = match language.as_str() {
        "csharp" => "c_sharp",
        key => key,
    };
    tracedecay_code_extraction::ts_provider::try_language(key).ok()?;
    Some(tracedecay_code_extraction::syntax::syntax_rows(
        key, source, max_nodes, proceed,
    ))
}

/// The output of one language extractor for one validated file. Identical
/// input, registry, and extractor revisions produce stable canonical rows
/// and digests on every supported host; parse errors and unsupported
/// constructs are preserved as evidence.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ExtractionBatchV1 {
    pub generation_id: CodeGenerationId,
    pub file_occurrence_id: FileOccurrenceId,
    pub language: LanguageId,
    pub descriptor_revision: LanguageDescriptorRevision,
    pub grammar_revision: GrammarRevision,
    pub extractor_revision: ExtractorRevision,
    pub content_digest: ContentDigest,
    pub parse_outcome: ParseOutcomeV1,
    pub parsed_ranges: Vec<SourceSpan>,
    pub error_ranges: Vec<SourceSpan>,
    pub unsupported_ranges: Vec<SourceSpan>,
    pub coverage: ExtractionCoverageV1,
    /// Digest of the canonical parser-emitted import rows before file
    /// occurrence binding. Downstream artifacts compare against this single
    /// parser authority instead of persisting a self-referential copy.
    pub parser_import_rows_digest: ManifestDigest,
    pub rows_digest: ManifestDigest,
}

/// Parse outcome; bounded traversal or extraction caps propagate as partial.
/// Extraction never invents successful structure.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(tag = "outcome", content = "detail", rename_all = "snake_case")]
pub enum ParseOutcomeV1 {
    Complete,
    Partial { reason: String },
    NotRead { reason: String },
}

/// Extraction coverage and ambiguity evidence. These are canonical raw
/// quantifier inputs; no universal quality score is defined here.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ExtractionCoverageV1 {
    pub parsed_bytes: u64,
    pub error_bytes: u64,
    pub unsupported_bytes: u64,
    pub symbols_extracted: u64,
    pub relations_extracted: u64,
    pub ambiguity_count: u64,
}

/// Why extraction failed (the typed error half of the [`LanguageExtractor`]
/// port result).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "failure", content = "detail", rename_all = "snake_case")]
pub enum ExtractionFailureV1 {
    GrammarUnavailable { language: LanguageId },
    ParseFailed { detail: String },
    Cancelled,
    TimedOut,
    IncompatibleDescriptor { detail: String },
}

/// Cancellation checkpoint for extraction (the code-index-local spelling of
/// the Plan 25 `CancellationToken`). Application adapts its cancellation
/// token to this port; extraction checks it at deterministic boundaries and
/// never publishes partial extraction or mutation state.
pub trait ExtractionCancellation {
    /// Whether cancellation was requested.
    fn is_cancelled(&self) -> bool;
}

/// A cancellation token that never fires; the default for synchronous
/// indexing drivers and tests.
pub struct NeverCancelled;

impl ExtractionCancellation for NeverCancelled {
    fn is_cancelled(&self) -> bool {
        false
    }
}

/// One canonical extraction batch paired with the parser rows that
/// produced it. The parser rows remain code-index-local so downstream
/// chunking can reuse them without widening the durable domain contract.
#[derive(Debug)]
pub struct ExtractedCodeFileV1 {
    authority: BoundCodeFileAuthorityV1,
    batch: ExtractionBatchV1,
    parse_artifact: ExtractionArtifactV1,
}

impl ExtractedCodeFileV1 {
    pub fn batch(&self) -> &ExtractionBatchV1 {
        &self.batch
    }

    /// Repository-relative logical path that authorized these parser rows.
    pub fn logical_path(&self) -> &str {
        &self.authority.logical_path
    }

    pub fn authority(&self) -> &BoundCodeFileAuthorityV1 {
        &self.authority
    }

    pub(crate) fn parse_artifact(&self) -> &ExtractionArtifactV1 {
        &self.parse_artifact
    }

    pub(crate) fn into_parts(
        self,
    ) -> (
        BoundCodeFileAuthorityV1,
        ExtractionBatchV1,
        ExtractionArtifactV1,
    ) {
        (self.authority, self.batch, self.parse_artifact)
    }

    /// Rebind carried extraction evidence onto a new generation-scoped file
    /// occurrence without re-parsing.
    ///
    /// The target file must share the original logical path and content digest
    /// that minted `rows_digest`. Identical bytes at a different path cannot
    /// reuse another file's parser rows.
    pub fn rebind_file_occurrence(
        &mut self,
        file: &BoundCodeFileV1,
    ) -> Result<(), ExtractionFailureV1> {
        self.batch = rebind_extraction_batch(&self.authority, &self.batch, file)?;
        Ok(())
    }
}

pub(crate) fn rebind_extraction_batch(
    authority: &BoundCodeFileAuthorityV1,
    batch: &ExtractionBatchV1,
    file: &BoundCodeFileV1,
) -> Result<ExtractionBatchV1, ExtractionFailureV1> {
    let target_authority = file.authority();
    if authority.project_id != target_authority.project_id
        || authority.repository_id != target_authority.repository_id
        || authority.logical_path != target_authority.logical_path
        || authority.content_digest != target_authority.content_digest
        || batch.content_digest != authority.content_digest
    {
        return Err(ExtractionFailureV1::IncompatibleDescriptor {
            detail:
                "extraction authority does not match target project, repository, path, or content"
                    .to_owned(),
        });
    }
    let target = file.validated_file();
    let mut rebound = batch.clone();
    rebound.generation_id = target.generation_id.clone();
    rebound.file_occurrence_id = target.file.file_occurrence_id.clone();
    Ok(rebound)
}

/// The language extractor contract (Plan 25). Language-specific logic stays
/// behind this small interface while identity, lineage, and output contracts
/// are shared.
pub trait LanguageExtractor {
    /// Extract one canonical batch and its parser rows from one bound
    /// file under one descriptor. Identical input, registry, and extractor
    /// revisions produce stable canonical rows and digests on every supported
    /// host.
    fn extract(
        &self,
        file: &BoundCodeFileV1,
        descriptor: &LanguageDescriptorV1,
        cancellation: &dyn ExtractionCancellation,
    ) -> Result<ExtractedCodeFileV1, ExtractionFailureV1>;
}

/// Domain separator for the canonical extraction-rows digest.
pub const EXTRACTION_ROWS_SEPARATOR: &str = "tracedecay.extraction-rows.v2";

/// Pinned maximum source prefix parsed by one extraction operation. Bytes
/// beyond the cap remain explicit unsupported evidence in the batch.
pub const MAX_EXTRACTION_SOURCE_BYTES: usize = 1024 * 1024;

/// The tree-sitter-backed extractor adapter. It reuses the established
/// `tracedecay_code_extraction` parser registry as the sole parser acquisition path
/// (Plan 25: duplicate parser acquisition paths are forbidden) and adapts its
/// rows into the canonical `ExtractionBatchV1` evidence contract.
///
/// Operational timestamps (`Node::updated_at`, `ExtractionResult::
/// duration_ms`) are excluded from the canonical rows digest, and rows are
/// canonically ordered before hashing, so identical input under
/// identical descriptor revisions produces identical digests.
pub struct TreeSitterExtractor {
    parsers: tracedecay_code_extraction::LanguageRegistry,
    /// Whether a build records the clone fingerprints of callable bodies.
    pub(crate) clone_bodies: bool,
}

/// Hints for choosing which files to seal. They carry no occurrence IDs,
/// source positions or relation evidence.
pub struct DeclarationNames {
    pub language: String,
    pub names: Vec<String>,
    pub partial: bool,
}

pub fn is_declaration_kind(kind: &str) -> bool {
    !matches!(
        kind,
        "file" | "use" | "annotation_usage" | "include" | "decorator" | "export"
    )
}

impl TreeSitterExtractor {
    /// Create the adapter over a freshly built extraction registry.
    pub fn new() -> Self {
        Self {
            parsers: tracedecay_code_extraction::LanguageRegistry::new(),
            clone_bodies: true,
        }
    }

    /// Use the same language dispatch and declaration kinds as symbol lookup.
    /// Names can prioritize a file, but only a sealed selection can cite it.
    pub(crate) fn declaration_names(&self, path: &str, source: &str) -> Option<DeclarationNames> {
        let parser = self.parsers.extractor_for_file(path)?;
        let result = parser.extract_declarations(path, source).result;
        let mut names = result
            .nodes
            .into_iter()
            .filter(|node| is_declaration_kind(node.kind.as_str()) && !node.name.is_empty())
            .map(|node| node.name)
            .collect::<Vec<_>>();
        names.sort_unstable();
        names.dedup();
        Some(DeclarationNames {
            language: canonical_language_id(parser.language_name()),
            names,
            partial: !result.errors.is_empty(),
        })
    }

    /// Resolve the parser for one file, falling back to the descriptor's
    /// declared extensions when the logical path carries no (recognized)
    /// extension.
    pub(crate) fn resolve_parser<'a>(
        &'a self,
        file: &ValidatedCodeFileV1,
        descriptor: &LanguageDescriptorV1,
    ) -> Option<&'a dyn tracedecay_code_extraction::LanguageExtractor> {
        if let Some(extractor) = self.parsers.extractor_for_file(&file.file.logical_path) {
            return Some(extractor);
        }
        descriptor.extensions.iter().find_map(|extension| {
            self.parsers
                .extractor_for_file(&format!("probe.{extension}"))
        })
    }

    pub(crate) fn extract_preparsed(
        &self,
        file: &BoundCodeFileV1,
        descriptor: &LanguageDescriptorV1,
        artifact: ExtractionArtifactV1,
        parsed_len: usize,
        cancellation: &dyn ExtractionCancellation,
    ) -> Result<ExtractedCodeFileV1, ExtractionFailureV1> {
        crate::observe::measure_hot_loop!("code_index.extract.incremental", {
            if cancellation.is_cancelled() {
                return Err(ExtractionFailureV1::Cancelled);
            }
            let authority = file.authority().clone();
            let file = file.validated_file();
            validate_descriptor(file, descriptor)?;
            let admitted_prefix = file
                .source_bytes
                .get(..parsed_len)
                .and_then(|bytes| std::str::from_utf8(bytes).ok());
            if admitted_prefix.is_none() {
                return Err(ExtractionFailureV1::ParseFailed {
                    detail: "retained parse prefix is not an admitted UTF-8 boundary".to_owned(),
                });
            }
            finish_extraction(
                authority,
                file,
                descriptor,
                artifact,
                parsed_len,
                parsed_len < file.source_bytes.len(),
                cancellation,
            )
        })
    }
}

impl Default for TreeSitterExtractor {
    fn default() -> Self {
        Self::new()
    }
}

// Canonical rows declare fields in byte-wise alphabetical key order so the
// borrowed DTO serializes byte-identically to the legacy serde_json::Value
// object (BTreeMap key order) the pinned rows digest was minted from.
#[derive(Serialize)]
struct CanonicalNodeRow<'a> {
    assertions: u32,
    attrs_start_line: u32,
    branches: u32,
    /// Omitted when complete, matching the extraction row, so complete rows
    /// keep their pinned digest bytes.
    #[serde(skip_serializing_if = "ComplexityAnalysisV1::is_complete")]
    complexity_analysis: ComplexityAnalysisV1,
    docstring: Option<&'a str>,
    end_column: u32,
    end_line: u32,
    file_path: &'a str,
    id: &'a str,
    is_async: bool,
    kind: &'a tracedecay_domain::NodeKind,
    loops: u32,
    max_nesting: u32,
    name: &'a str,
    parent_id: Option<&'a str>,
    qualified_name: &'a str,
    returns: u32,
    signature: Option<&'a str>,
    start_column: u32,
    start_line: u32,
    unchecked_calls: u32,
    unsafe_blocks: u32,
    visibility: &'a Visibility,
}

impl<'a> From<&'a Node> for CanonicalNodeRow<'a> {
    fn from(node: &'a Node) -> Self {
        Self {
            assertions: node.assertions,
            attrs_start_line: node.attrs_start_line,
            branches: node.branches,
            complexity_analysis: node.complexity_analysis,
            docstring: node.docstring.as_deref(),
            end_column: node.end_column,
            end_line: node.end_line,
            file_path: &node.file_path,
            id: &node.id,
            is_async: node.is_async,
            kind: &node.kind,
            loops: node.loops,
            max_nesting: node.max_nesting,
            name: &node.name,
            parent_id: node.parent_id.as_deref(),
            qualified_name: &node.qualified_name,
            returns: node.returns,
            signature: node.signature.as_deref(),
            start_column: node.start_column,
            start_line: node.start_line,
            unchecked_calls: node.unchecked_calls,
            unsafe_blocks: node.unsafe_blocks,
            visibility: &node.visibility,
        }
    }
}

/// Rows are canonically ordered by their serialized canonical form, matching
/// the legacy `sort_canonical_json` byte ordering exactly.
fn sort_canonical_rows<T: Serialize>(rows: &mut [T]) {
    rows.sort_by_cached_key(|row| serde_json::to_string(row).expect("canonical row serializes"));
}

#[derive(Serialize)]
struct CanonicalEdgeRow<'a> {
    kind: tracedecay_domain::EdgeKind,
    line: Option<u32>,
    source: &'a str,
    target: &'a str,
}

impl<'a> From<&'a Edge> for CanonicalEdgeRow<'a> {
    fn from(edge: &'a Edge) -> Self {
        Self {
            kind: edge.kind,
            line: edge.line,
            source: &edge.source,
            target: &edge.target,
        }
    }
}

#[derive(Serialize)]
struct CanonicalUnresolvedRefRow<'a> {
    column: u32,
    file_path: &'a str,
    from_node_id: &'a str,
    line: u32,
    reference_kind: tracedecay_domain::EdgeKind,
    reference_name: &'a str,
}

impl<'a> From<&'a UnresolvedRef> for CanonicalUnresolvedRefRow<'a> {
    fn from(reference: &'a UnresolvedRef) -> Self {
        Self {
            column: reference.column,
            file_path: &reference.file_path,
            from_node_id: &reference.from_node_id,
            line: reference.line,
            reference_kind: reference.reference_kind,
            reference_name: &reference.reference_name,
        }
    }
}

/// Canonical digest of the extraction rows. Operational timestamps are
/// omitted through borrowed DTOs and rows are canonically ordered by their
/// serialized canonical form before one payload serialization. The borrowed
/// form stays byte-identical to the legacy `serde_json::Value` canonicalization
/// the pinned digest identity was minted from.
fn rows_digest(
    file: &ValidatedCodeFileV1,
    descriptor: &LanguageDescriptorV1,
    artifact: &ExtractionArtifactV1,
) -> Result<ManifestDigest, ExtractionFailureV1> {
    let result = &artifact.result;
    let mut nodes = result
        .nodes
        .iter()
        .map(CanonicalNodeRow::from)
        .collect::<Vec<_>>();
    let mut edges = result
        .edges
        .iter()
        .map(CanonicalEdgeRow::from)
        .collect::<Vec<_>>();
    let mut unresolved = result
        .unresolved_refs
        .iter()
        .map(CanonicalUnresolvedRefRow::from)
        .collect::<Vec<_>>();
    let mut imports = artifact.imports.clone();
    let mut typescript_types = artifact.typescript_types.clone();
    crate::observe::measure_hot_loop!("code_index_rows_digest_sort", {
        sort_canonical_rows(&mut nodes);
        sort_canonical_rows(&mut edges);
        sort_canonical_rows(&mut unresolved);
        imports.sort();
        typescript_types.sort();
    });

    #[derive(Serialize)]
    struct RowsPayload<'a> {
        separator: &'static str,
        logical_path: &'a str,
        language: &'a str,
        descriptor_revision: &'a str,
        grammar_revision: &'a str,
        extractor_revision: &'a str,
        imports: Vec<ExtractedImportEvidenceV1>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        typescript_types: Vec<ExtractedTypeScriptTypeRowV1>,
        #[serde(skip_serializing_if = "Option::is_none")]
        schema_evidence: Option<&'a ExtractedSchemaEvidenceV1>,
        nodes: Vec<CanonicalNodeRow<'a>>,
        edges: Vec<CanonicalEdgeRow<'a>>,
        unresolved_refs: Vec<CanonicalUnresolvedRefRow<'a>>,
    }

    crate::observe::measure_hot_loop!(
        "code_index_rows_digest_hash",
        canonical_sha256(&RowsPayload {
            separator: EXTRACTION_ROWS_SEPARATOR,
            logical_path: &file.file.logical_path,
            language: descriptor.language.as_str(),
            descriptor_revision: descriptor.descriptor_revision.as_str(),
            grammar_revision: descriptor.grammar_revision.as_str(),
            extractor_revision: descriptor.extractor_revision.as_str(),
            imports,
            typescript_types,
            schema_evidence: artifact.schema_evidence.as_ref(),
            nodes,
            edges,
            unresolved_refs: unresolved,
        })
    )
    .map_err(|error| ExtractionFailureV1::ParseFailed {
        detail: format!("canonical rows digest failed: {error}"),
    })
}

pub(crate) fn parser_import_rows_digest(
    imports: &[ExtractedImportEvidenceV1],
) -> Result<ManifestDigest, ExtractionFailureV1> {
    crate::observe::measure_hot_loop!("code_index_parser_import_rows_digest", {
        let mut imports = imports.to_vec();
        imports.sort();
        canonical_sha256(&(PARSER_IMPORT_ROWS_DIGEST_SEPARATOR, imports.as_slice())).map_err(
            |error| ExtractionFailureV1::ParseFailed {
                detail: format!("canonical parser import rows digest failed: {error}"),
            },
        )
    })
}

impl LanguageExtractor for TreeSitterExtractor {
    fn extract(
        &self,
        file: &BoundCodeFileV1,
        descriptor: &LanguageDescriptorV1,
        cancellation: &dyn ExtractionCancellation,
    ) -> Result<ExtractedCodeFileV1, ExtractionFailureV1> {
        crate::observe::measure_hot_loop!("code_index.extract.full", {
            if cancellation.is_cancelled() {
                return Err(ExtractionFailureV1::Cancelled);
            }
            let authority = file.authority().clone();
            let file = file.validated_file();
            validate_descriptor(file, descriptor)?;

            let parser = self.resolve_parser(file, descriptor).ok_or({
                ExtractionFailureV1::GrammarUnavailable {
                    language: descriptor.language.clone(),
                }
            })?;
            if canonical_language_id(parser.language_name()) != descriptor.language.as_str() {
                return Err(ExtractionFailureV1::IncompatibleDescriptor {
                    detail: format!(
                        "descriptor {} resolved to a {} parser",
                        descriptor.language,
                        parser.language_name()
                    ),
                });
            }

            let source = std::str::from_utf8(&file.source_bytes).map_err(|error| {
                ExtractionFailureV1::ParseFailed {
                    detail: format!("source bytes are not valid UTF-8: {error}"),
                }
            })?;
            let parsed_len =
                crate::chunks::snap_down(source, source.len().min(MAX_EXTRACTION_SOURCE_BYTES));
            let extraction_source = &source[..parsed_len];
            let source_was_capped = parsed_len < source.len();

            let artifact = parser.extract_artifact(&file.file.logical_path, extraction_source);
            finish_extraction(
                authority,
                file,
                descriptor,
                artifact,
                parsed_len,
                source_was_capped,
                cancellation,
            )
        })
    }
}

fn validate_descriptor(
    file: &ValidatedCodeFileV1,
    descriptor: &LanguageDescriptorV1,
) -> Result<(), ExtractionFailureV1> {
    if let Some(declared) = &file.file.language
        && declared != &descriptor.language
    {
        return Err(ExtractionFailureV1::IncompatibleDescriptor {
            detail: format!(
                "file declares language {} but descriptor is {}",
                declared, descriptor.language
            ),
        });
    }
    Ok(())
}

/// One file may fill half of the 8 MiB facts transfer. The transfer itself
/// admits the smallest files first, so a large file cannot push out others.
const MAX_FILE_FACTS_BYTES: usize = 4 * 1024 * 1024;

/// Cut a file's facts to its budget, before any row is hashed, chunked or
/// resolved. Returns whether anything was left out.
///
/// Declarations come first in source order, each with the edge that says what
/// contains it, so a declaration never loses the one that encloses it. Other
/// edges, imports and then calls take what remains.
fn fit_file_budget(artifact: &mut ExtractionArtifactV1) -> bool {
    let declaration = |node: &tracedecay_domain::Node| {
        256 + node.file_path.len()
            + node.name.len()
            + node.qualified_name.len()
            + node.signature.as_ref().map_or(0, String::len)
    };
    let import = |row: &tracedecay_code_extraction::ExtractedImportEvidenceV1| {
        512 + row.logical_path.len()
            + row.module_specifier.len()
            + row.imported_name.as_ref().map_or(0, String::len)
    };
    let call = |row: &tracedecay_domain::UnresolvedRef| 256 + row.reference_name.len();
    let result = &artifact.result;
    let total = result.nodes.iter().map(declaration).sum::<usize>()
        + result.edges.len() * 256
        + artifact.imports.iter().map(import).sum::<usize>()
        + result.unresolved_refs.iter().map(call).sum::<usize>();
    if total <= MAX_FILE_FACTS_BYTES {
        return false;
    }

    let mut remaining = MAX_FILE_FACTS_BYTES;
    // Nothing follows the first row that does not fit, so what is kept is a
    // prefix of the file.
    let mut fits = |cost: usize| {
        let rest = remaining.checked_sub(cost);
        remaining = rest.unwrap_or(0);
        rest.is_some()
    };
    let result = &mut artifact.result;
    let mut declarations = result.nodes.iter().collect::<Vec<_>>();
    declarations.sort_by_key(|node| (node.start_line, node.start_column));
    let kept = declarations
        .into_iter()
        .take_while(|node| fits(declaration(node) + 256))
        .map(|node| node.id.clone())
        .collect::<HashSet<_>>();
    result.nodes.retain(|node| kept.contains(&node.id));
    result.edges.retain(|edge| {
        kept.contains(&edge.source)
            && kept.contains(&edge.target)
            && (edge.kind == tracedecay_domain::EdgeKind::Contains || fits(256))
    });
    artifact.imports.retain(|row| fits(import(row)));
    result
        .unresolved_refs
        .sort_by_key(|row| (row.line, row.column));
    result
        .unresolved_refs
        .retain(|row| kept.contains(&row.from_node_id) && fits(call(row)));
    result.canonicalize_order();
    artifact
        .clone_bodies
        .retain(|row| kept.contains(&row.symbol_occurrence_id));
    artifact
        .callable_arities
        .retain(|row| kept.contains(&row.node_id));
    artifact
        .go_method_sets
        .retain(|row| kept.contains(&row.node_id));
    artifact
        .typescript_types
        .retain(|row| kept.contains(&row.node_id));
    true
}

fn finish_extraction(
    authority: BoundCodeFileAuthorityV1,
    file: &ValidatedCodeFileV1,
    descriptor: &LanguageDescriptorV1,
    mut artifact: ExtractionArtifactV1,
    parsed_len: usize,
    source_was_capped: bool,
    cancellation: &dyn ExtractionCancellation,
) -> Result<ExtractedCodeFileV1, ExtractionFailureV1> {
    if fit_file_budget(&mut artifact) {
        artifact
            .result
            .errors
            .insert(0, "extracted facts exceed the per-file budget".to_owned());
    }
    if source_was_capped && let Some(evidence) = &mut artifact.schema_evidence {
        evidence.mark_partial(SchemaEvidenceIssueV1::SourceTruncated);
    }
    artifact.result.sanitize();
    if cancellation.is_cancelled() {
        return Err(ExtractionFailureV1::Cancelled);
    }

    let result = &artifact.result;

    let parse_outcome = match (source_was_capped, result.errors.first()) {
        (_, Some(reason)) if parsed_len == 0 => ParseOutcomeV1::NotRead {
            reason: reason.clone(),
        },
        (false, None) => ParseOutcomeV1::Complete,
        (true, None) => ParseOutcomeV1::Partial {
            reason: format!(
                "source byte cap {MAX_EXTRACTION_SOURCE_BYTES} reached; remaining bytes unsupported"
            ),
        },
        (was_capped, Some(first)) => {
            let first: String = first.chars().take(200).collect();
            let cap_reason = if was_capped {
                format!(
                    "; source byte cap {MAX_EXTRACTION_SOURCE_BYTES} reached; remaining bytes unsupported"
                )
            } else {
                String::new()
            };
            ParseOutcomeV1::Partial {
                reason: format!(
                    "{} extraction error(s); first: {first}{cap_reason}",
                    result.errors.len()
                ),
            }
        }
    };

    let file_len = file.source_bytes.len() as u64;
    let parsed_ranges = if parsed_len > 0 {
        vec![SourceSpan {
            start_byte: 0,
            end_byte: parsed_len as u64,
        }]
    } else {
        Vec::new()
    };
    let unsupported_ranges = if (parsed_len as u64) < file_len {
        vec![SourceSpan {
            start_byte: parsed_len as u64,
            end_byte: file_len,
        }]
    } else {
        Vec::new()
    };
    let coverage = ExtractionCoverageV1 {
        parsed_bytes: parsed_len as u64,
        error_bytes: 0,
        unsupported_bytes: file_len - parsed_len as u64,
        symbols_extracted: result.nodes.len() as u64,
        relations_extracted: result.edges.len() as u64,
        ambiguity_count: result.unresolved_refs.len() as u64,
    };
    let rows_digest = rows_digest(file, descriptor, &artifact)?;
    let parser_import_rows_digest = parser_import_rows_digest(&artifact.imports)?;

    Ok(ExtractedCodeFileV1 {
        authority,
        batch: ExtractionBatchV1 {
            generation_id: file.generation_id.clone(),
            file_occurrence_id: file.file.file_occurrence_id.clone(),
            language: descriptor.language.clone(),
            descriptor_revision: descriptor.descriptor_revision.clone(),
            grammar_revision: descriptor.grammar_revision.clone(),
            extractor_revision: descriptor.extractor_revision.clone(),
            content_digest: file.file.content_digest.clone(),
            parse_outcome,
            parsed_ranges,
            error_ranges: Vec::new(),
            unsupported_ranges,
            coverage,
            parser_import_rows_digest,
            rows_digest,
        },
        parse_artifact: artifact,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_domain::{
        CodeGenerationId, CodeSnapshotFileV1, CodeSnapshotV1, FileOccurrenceId, ProjectId,
        RepositoryId, SnapshotFileDispositionV1, UtcMicros, ValidatedCodeFileV1, WorktreeId,
    };

    use crate::intake::{CodeIndexIntake, SnapshotCodeIntake};
    use crate::languages::{LanguageRegistry, StaticLanguageRegistry};

    #[test]
    fn a_file_over_its_facts_budget_keeps_a_consistent_prefix() {
        let source = (0..6000)
            .map(|i| format!("export function caller{i}() {{ first{i}(); second{i}(); }}\n"))
            .collect::<String>();
        let parsers = tracedecay_code_extraction::LanguageRegistry::new();
        let parser = parsers.extractor_for_file("a.ts").expect("TypeScript");
        let mut artifact = parser.extract_artifact("a.ts", &source);
        let whole = artifact.clone();
        assert!(fit_file_budget(&mut artifact));

        let result = &artifact.result;
        let ids = result
            .nodes
            .iter()
            .map(|node| &node.id)
            .collect::<HashSet<_>>();
        assert!(
            result
                .edges
                .iter()
                .all(|edge| { ids.contains(&edge.source) && ids.contains(&edge.target) })
        );
        assert!(
            result
                .unresolved_refs
                .iter()
                .all(|row| ids.contains(&row.from_node_id))
        );
        assert!(
            artifact
                .clone_bodies
                .iter()
                .all(|row| ids.contains(&row.symbol_occurrence_id))
        );
        // Every declaration fits here, so only calls near the end are cut.
        assert_eq!(result.nodes.len(), whole.result.nodes.len());
        let last = result.unresolved_refs.iter().map(|row| row.line).max();
        assert!(last.is_some_and(|line| line > 100 && line < 5999));
        assert!(result.unresolved_refs.len() < whole.result.unresolved_refs.len());

        let mut small = parser.extract_artifact("a.ts", "export function one() { two(); }");
        let before = small.clone();
        assert!(!fit_file_budget(&mut small));
        assert_eq!(small.result.nodes.len(), before.result.nodes.len());
        assert_eq!(
            small.result.unresolved_refs.len(),
            before.result.unresolved_refs.len()
        );
    }

    struct AlwaysCancelled;

    impl ExtractionCancellation for AlwaysCancelled {
        fn is_cancelled(&self) -> bool {
            true
        }
    }

    fn validated_file(path: &str, bytes: &[u8]) -> BoundCodeFileV1 {
        validated_file_in_worktree(path, bytes, None)
    }

    fn validated_file_in_worktree(
        path: &str,
        bytes: &[u8],
        worktree: Option<WorktreeId>,
    ) -> BoundCodeFileV1 {
        let file = CodeSnapshotFileV1 {
            file_occurrence_id: FileOccurrenceId::new("file.fixture").expect("valid id"),
            logical_path: path.to_owned(),
            language: Some(tracedecay_domain::LanguageId::new("rust").expect("valid id")),
            content_digest: crate::chunks::content_digest(bytes),
            disposition: SnapshotFileDispositionV1::Present,
        };
        let intake = SnapshotCodeIntake::new(StaticLanguageRegistry::new(), UtcMicros(1_000_000));
        let capability = intake
            .admit(CodeSnapshotV1 {
                repository: RepositoryId::new("repo.fixture").expect("valid id"),
                worktree,
                reference: None,
                source_revision: None,
                content_identity: crate::chunks::content_digest(bytes),
                captured_at: UtcMicros(1_000_000),
                files: vec![file.clone()],
                omitted_sources: Vec::new(),
            })
            .expect("snapshot capability");
        intake
            .bind_file(
                &capability,
                &ProjectId::new("project.fixture").expect("valid project"),
                ValidatedCodeFileV1 {
                    generation_id: CodeGenerationId::new("generation.fixture").expect("valid id"),
                    file,
                    snapshot_digest: capability.snapshot().intake_digest.clone(),
                    source_bytes: bytes.to_vec(),
                },
            )
            .expect("bound file")
    }

    fn rust_descriptor() -> LanguageDescriptorV1 {
        StaticLanguageRegistry::new()
            .descriptor(&tracedecay_domain::LanguageId::new("rust").expect("valid id"))
            .expect("rust descriptor")
            .clone()
    }

    const RUST_SOURCE: &str = "use std::collections::HashMap;\n\n/// Doc.\npub fn alpha(x: u32) -> u32 {\n    x + 1\n}\n\nfn beta() {\n    let _ = alpha(1);\n}\n";

    #[test]
    fn identical_input_produces_identical_rows_digests() {
        let extractor = TreeSitterExtractor::new();
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        let first = extractor
            .extract(&file, &rust_descriptor(), &NeverCancelled)
            .expect("first extraction");
        let second = extractor
            .extract(&file, &rust_descriptor(), &NeverCancelled)
            .expect("second extraction");
        // Operational timestamps differ between runs; the canonical digest
        // must not.
        assert_eq!(first.batch().rows_digest, second.batch().rows_digest);
        assert_eq!(first.batch(), second.batch());
    }

    #[test]
    fn canonical_rows_digest_matches_pinned_identity() {
        let extractor = TreeSitterExtractor::new();
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        let descriptor = rust_descriptor();
        let extraction = extractor
            .extract(&file, &descriptor, &NeverCancelled)
            .expect("extraction succeeds");

        // extractor.rust.v8 records restricted `pub` re-export scope as a
        // typed value and no longer fabricates receiver types for method
        // initializers; v9 adds the clone-body token bound and v10 the byte
        // bound; v11 drops the bare method name of a dotted call and types
        // `self` from the enclosing impl or trait; v12 binds a receiver typed
        // by a type parameter with one trait bound to `Trait::method`; v13
        // retains parser-positioned receiver-call evidence; v14 extracts
        // item-list macro bodies and binds `#[cfg]` variants; v15 qualifies
        // calls through block-scoped `use` declarations; v16 qualifies calls
        // through inline-module and glob `use` declarations; v17 gives
        // `const`/`static` initializers their calls; v18 binds calls inside
        // macro arguments and in-file `self::`/`super::`/`crate::` paths; v19
        // spells `Self::f` calls by the enclosing type; v20 retains associated
        // owner uses and parser-positioned generic call paths; v21 rejects
        // non-callable struct targets; v22 bounds call names and parser work.
        // The revision is part of the batch identity, so the pinned digest
        // moves with it.
        assert_eq!(descriptor.extractor_revision.as_str(), "extractor.rust.v24");
        assert_eq!(
            extraction.batch().rows_digest.as_str(),
            "sha256:ab260cde2ace0baf500674a04059d9ad769fb71223e50162e048d8623e5e8a26"
        );
    }

    #[test]
    fn cancellation_is_checked_at_deterministic_boundaries() {
        let extractor = TreeSitterExtractor::new();
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        assert!(matches!(
            extractor.extract(&file, &rust_descriptor(), &AlwaysCancelled),
            Err(ExtractionFailureV1::Cancelled)
        ));
    }

    #[test]
    fn rebind_rejects_identical_bytes_at_a_different_logical_path() {
        let extractor = TreeSitterExtractor::new();
        let path_a = validated_file("src/a.rs", RUST_SOURCE.as_bytes());
        let mut extraction = extractor
            .extract(&path_a, &rust_descriptor(), &NeverCancelled)
            .expect("extraction for path A");
        let original_digest = extraction.batch().rows_digest.clone();
        let original_occurrence = extraction.batch().file_occurrence_id.clone();
        let path_b = validated_file("src/b.rs", RUST_SOURCE.as_bytes());

        assert!(matches!(
            extraction.rebind_file_occurrence(&path_b),
            Err(ExtractionFailureV1::IncompatibleDescriptor { .. })
        ));
        assert_eq!(extraction.batch().rows_digest, original_digest);
        assert_eq!(extraction.batch().file_occurrence_id, original_occurrence);
        assert_eq!(extraction.logical_path(), "src/a.rs");
    }

    #[test]
    fn rebind_allows_same_project_path_across_linked_worktrees() {
        let extractor = TreeSitterExtractor::new();
        let primary = validated_file_in_worktree(
            "src/lib.rs",
            RUST_SOURCE.as_bytes(),
            Some(WorktreeId::new("worktree.primary").expect("valid worktree")),
        );
        let linked = validated_file_in_worktree(
            "src/lib.rs",
            RUST_SOURCE.as_bytes(),
            Some(WorktreeId::new("worktree.linked").expect("valid worktree")),
        );
        let mut extraction = extractor
            .extract(&primary, &rust_descriptor(), &NeverCancelled)
            .expect("primary extraction");

        extraction
            .rebind_file_occurrence(&linked)
            .expect("same project, repository, path, and content may be physically reused");
        assert_eq!(
            extraction.batch().content_digest,
            linked.authority().content_digest
        );
    }

    #[test]
    fn unresolved_grammar_and_language_mismatch_are_typed_failures() {
        let extractor = TreeSitterExtractor::new();
        let descriptor = rust_descriptor();

        let mut unavailable = descriptor.clone();
        unavailable.extensions = vec!["unknownext".to_owned()];
        let unknown_extension = validated_file("src/data.unknownext", b"nothing");
        assert!(matches!(
            extractor.extract(&unknown_extension, &unavailable, &NeverCancelled),
            Err(ExtractionFailureV1::GrammarUnavailable {
                language
            }) if language == descriptor.language
        ));

        let python = StaticLanguageRegistry::new()
            .descriptor(&tracedecay_domain::LanguageId::new("python").expect("valid id"))
            .expect("python descriptor")
            .clone();
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        assert!(matches!(
            extractor.extract(&file, &python, &NeverCancelled),
            Err(ExtractionFailureV1::IncompatibleDescriptor { .. })
        ));
    }
}
