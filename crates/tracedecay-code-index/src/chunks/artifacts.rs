//! Canonical parser-backed evidence retained for one indexed code file.
//!
//! Blood decides which defect a file reports first and how its rows move when
//! symbols are rebound. Rust lends typed rows by ordinal, compares them, and
//! turns each status into its typed error.

use std::{cmp::Ordering, collections::BTreeMap, sync::Arc};

use serde::{Deserialize, Serialize};
use tracedecay_code_extraction::{
    CallableArityV1, ExtractedImportEvidenceV1, ExtractedSchemaEvidenceV1, ExtractionArtifactV1,
    GoMethodSetRowV1, ImportModuleKindV1, ImportNamespaceV1, ImportReexportScopeV1,
    SchemaEvidenceLanguageV1, SchemaEvidenceStatusV1, TypeScriptTypeRowV1, import_module_kind,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeGenerationId, EdgeKind, FileOccurrenceId, RelationEdgeKindV1,
    SourceSpan, SymbolOccurrenceId, UnmodeledImportShapeV1, research::DomainError,
};

use super::{ChunkingFailureV1, CodeFileChunksV1, canonical_edge_key, symbol_occurrence_id};
use crate::extract::ExtractionBatchV1;
use crate::extract::parser_import_rows_digest;
use crate::lineage::LineageSymbolRecordV1;
use crate::noncanonical::{
    NonCanonicalCauseV1, NonCanonicalDetailKeyV1, NonCanonicalReasonCodeV1 as Reason,
    noncanonical_from_domain,
};

unsafe extern "C" {
    fn td_validate_artifact(
        counts: *const [usize; 10],
        counts_len: usize,
        rows: *const [u64; 3],
        rows_len: usize,
        context: usize,
        order: usize,
        fault: *mut usize,
        fault_len: usize,
    ) -> u32;
    fn td_schema_language(language: *const u8, language_len: usize, evidence: u32) -> u32;
    fn td_rebind_artifact(
        counts: *const usize,
        counts_len: usize,
        context: usize,
        order: usize,
        plan: *mut [usize; 3],
        plan_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn noncanonical(reason: Reason) -> ChunkingFailureV1 {
    ChunkingFailureV1::NonCanonicalIdentity(NonCanonicalCauseV1::new(reason))
}

fn from_domain(error: DomainError) -> ChunkingFailureV1 {
    ChunkingFailureV1::NonCanonicalIdentity(noncanonical_from_domain(error))
}

/// Type the export that just returned `status` on this thread. `identity`
/// re-derives the domain error of the row at fault.
fn artifact_result(
    status: u32,
    identity: impl FnOnce() -> Result<(), DomainError>,
) -> Result<(), ChunkingFailureV1> {
    // SAFETY: the accessor reads this thread's last completed Blood call.
    let trap = unsafe { blood_last_trap_code() };
    Err(noncanonical(match status {
        1 if trap == 0 => return Ok(()),
        2 => Reason::ImportUnordered,
        4 => Reason::ImportEmptyPathOrSpecifier,
        5 => Reason::ImportEmptySourceSpan,
        6 => Reason::ImportEmptyBindingName,
        7 => Reason::ImportAuthorityMismatch,
        8 => Reason::ImportNamespaceMismatch,
        9 => return Err(ChunkingFailureV1::GenerationMismatch),
        10 => Reason::ImportMultiFile,
        11 => Reason::ImportExceedsFileExtent,
        12 => Reason::SchemaUnordered,
        13 => Reason::SchemaStatusMismatch,
        14 => Reason::SchemaExceedsFileExtent,
        15 => Reason::LineageSymbolsUnordered,
        16 => Reason::LineageSymbolMissingChunk,
        17 => Reason::FileGraphNotCanonical,
        19 => Reason::UnresolvedReferenceEmptyName,
        20 => Reason::UnresolvedReferenceEmptySpan,
        21 => Reason::UnresolvedReferenceMissingAnchor,
        22 => Reason::UnresolvedReferencesUnordered,
        23 => Reason::SchemaMissingEvidence,
        24 => Reason::SchemaLanguageMismatch,
        25 => Reason::GraphRematerializeFailed,
        _ => {
            if matches!(status, 3 | 18) {
                identity().map_err(from_domain)?;
            }
            return Err(ChunkingFailureV1::Contract(format!(
                "Blood file artifact check refused (status {status}, trap {trap})"
            )));
        }
    }))
}

/// Pack observations from the lowest bit up.
fn bits(facts: &[bool]) -> u64 {
    facts
        .iter()
        .rev()
        .fold(0, |bits, &fact| bits << 1 | u64::from(fact))
}

/// One file-bound import binding observed directly by the language parser.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexImportEvidenceV1 {
    pub logical_path: String,
    pub file_occurrence_id: FileOccurrenceId,
    pub module_specifier: String,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    #[serde(default)]
    pub is_public: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reexport_scope: Option<ImportReexportScopeV1>,
    #[serde(default)]
    pub is_glob: bool,
    pub namespace: ImportNamespaceV1,
    pub module_kind: ImportModuleKindV1,
    pub span: SourceSpan,
    pub start_line: u32,
    pub start_column: u32,
}

impl CodeIndexImportEvidenceV1 {
    fn from_extracted(
        row: &ExtractedImportEvidenceV1,
        file_occurrence_id: &FileOccurrenceId,
    ) -> Self {
        Self {
            logical_path: row.logical_path.clone(),
            file_occurrence_id: file_occurrence_id.clone(),
            module_specifier: row.module_specifier.clone(),
            imported_name: row.imported_name.clone(),
            local_name: row.local_name.clone(),
            is_public: row.is_public,
            reexport_scope: row.reexport_scope.clone(),
            is_glob: row.is_glob,
            namespace: row.namespace,
            module_kind: row.module_kind,
            span: row.span,
            start_line: row.start_line,
            start_column: row.start_column,
        }
    }

    fn to_extracted(&self) -> ExtractedImportEvidenceV1 {
        ExtractedImportEvidenceV1 {
            logical_path: self.logical_path.clone(),
            module_specifier: self.module_specifier.clone(),
            imported_name: self.imported_name.clone(),
            local_name: self.local_name.clone(),
            is_public: self.is_public,
            reexport_scope: self.reexport_scope.clone(),
            is_glob: self.is_glob,
            namespace: self.namespace,
            module_kind: self.module_kind,
            span: self.span,
            start_line: self.start_line,
            start_column: self.start_column,
        }
    }

    /// Bits 8, 10 and 12 start the imported name, local name and side effect.
    fn facts(&self, document: &FileOccurrenceId, path: &str) -> [u64; 3] {
        let binding = |name: &Option<String>| match name.as_deref() {
            None => 0,
            Some("") => 1,
            Some("*") => 2,
            Some(_) => 3_u64,
        };
        let side_effect = self.namespace == ImportNamespaceV1::SideEffect;
        let facts = bits(&[
            self.file_occurrence_id.validate().is_ok(),
            !self.logical_path.is_empty(),
            !self.module_specifier.is_empty(),
            self.is_public,
            self.reexport_scope.is_some(),
            self.is_glob,
            self.file_occurrence_id == *document,
            self.logical_path == path,
        ]) | binding(&self.imported_name) << 8
            | binding(&self.local_name) << 10
            | u64::from(side_effect) << 12;
        [facts, self.span.start_byte, self.span.end_byte]
    }
}

/// One parser-observed reference the file's own symbol table could not bind.
/// Retained as typed evidence so generation sealing can resolve it against
/// the whole generation's symbol set, where a cross-file target may live.
/// Unqualified ubiquitous names are excluded. Rust receiver-dotted calls
/// remain as limitation evidence even when their receiver type cannot bind,
/// as do Python, Go, Java, and Ruby qualified calls the seal cannot bind.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexUnresolvedReferenceV1 {
    pub from_occurrence: SymbolOccurrenceId,
    pub reference_name: String,
    pub kind: RelationEdgeKindV1,
    /// Extraction-attested reference token span when the parser coordinates
    /// identify it; otherwise the referencing symbol's enclosing span.
    pub evidence_span: SourceSpan,
    /// The import shape the extractor could not model for this call site.
    /// While the reference stays unbound it is a disclosed caller gap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unmodeled_import: Option<UnmodeledImportShapeV1>,
    /// Arguments the call site passes, where the extractor counts them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argument_count: Option<u32>,
    /// The file defines more than one candidate the call site cannot choose
    /// between, so it is a disclosed caller gap and never binds cross-file.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ambiguous_local: bool,
}

impl CodeIndexUnresolvedReferenceV1 {
    fn facts(&self) -> [u64; 3] {
        let facts = bits(&[
            self.from_occurrence.validate().is_ok(),
            !self.reference_name.is_empty(),
            self.kind == RelationEdgeKindV1::Calls,
        ]);
        let span = self.evidence_span;
        [facts, span.start_byte, span.end_byte]
    }

    fn validate_identity(&self) -> Result<(), DomainError> {
        self.evidence_span.validate()?;
        self.from_occurrence.validate()
    }
}

/// Parser-backed evidence for one indexed file. The canonical relation rows
/// contain only relation kinds the graph contract can represent; everything
/// else remains a typed abstention rather than a synthetic edge.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeFileIndexArtifactsV1 {
    pub chunks: CodeFileChunksV1,
    /// `Arc`-shared with the generation's flattened symbol index; the wire
    /// form is the plain record.
    pub symbols: Vec<Arc<LineageSymbolRecordV1>>,
    pub edges: Vec<CanonicalRelationEdgeV1>,
    pub edge_abstentions: Vec<CodeIndexEdgeAbstentionV1>,
    pub imports: Vec<CodeIndexImportEvidenceV1>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_evidence: Option<ExtractedSchemaEvidenceV1>,
    /// References this file could not bind locally, canonically ordered.
    /// Generation sealing derives cross-file edges from these against the
    /// whole staged file set; they never bind within one file alone.
    #[serde(default)]
    pub unresolved_references: Vec<CodeIndexUnresolvedReferenceV1>,
    /// Declared parameter lists by symbol, canonically ordered; generation
    /// sealing binds a call only to an overload that accepts its arguments.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub callable_arities: Vec<CodeIndexCallableArityV1>,
    /// Go receiver and interface method-set rows by declaring symbol,
    /// canonically ordered; generation sealing derives `Implements` edges
    /// from them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub go_method_sets: Vec<CodeIndexGoMethodSetRowV1>,
    /// TypeScript receiver and callable-return evidence by owning symbol,
    /// canonically ordered; generation sealing resolves instance calls from
    /// it. Empty for every other language, so it does not change their bytes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub typescript_types: Vec<CodeIndexTypeScriptTypeRowV1>,
}

/// TypeScript type evidence bound to the owning generation's symbol.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexTypeScriptTypeRowV1 {
    pub occurrence: SymbolOccurrenceId,
    pub row: TypeScriptTypeRowV1,
}

/// One Go method-set row bound to its declaring symbol. `span` is that
/// symbol's declaration span, the evidence span of every edge and gap the
/// seal emits for it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexGoMethodSetRowV1 {
    pub occurrence: SymbolOccurrenceId,
    pub span: SourceSpan,
    pub row: GoMethodSetRowV1,
}

/// The declared parameter list of one callable symbol.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexCallableArityV1 {
    pub occurrence: SymbolOccurrenceId,
    pub arity: CallableArityV1,
}

/// Why one parser relation was not promoted into the canonical graph lane.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum CodeIndexEdgeAbstentionReasonV1 {
    MissingSymbolEndpoint,
    UnsupportedRelationKind,
}

/// A parser-observed edge that remains explicitly unavailable to graph
/// traversal. This preserves the raw limitation without inventing a
/// semantically stronger relation.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexEdgeAbstentionV1 {
    pub source_node_id: String,
    pub target_node_id: String,
    pub kind: EdgeKind,
    pub reason: CodeIndexEdgeAbstentionReasonV1,
}

impl CodeFileIndexArtifactsV1 {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn from_parser_artifact(
        chunks: CodeFileChunksV1,
        symbols: Vec<LineageSymbolRecordV1>,
        edges: Vec<CanonicalRelationEdgeV1>,
        edge_abstentions: Vec<CodeIndexEdgeAbstentionV1>,
        mut unresolved_references: Vec<CodeIndexUnresolvedReferenceV1>,
        callable_arities: Vec<CodeIndexCallableArityV1>,
        go_method_sets: Vec<CodeIndexGoMethodSetRowV1>,
        typescript_types: Vec<CodeIndexTypeScriptTypeRowV1>,
        artifact: &ExtractionArtifactV1,
        extraction: &ExtractionBatchV1,
    ) -> Result<Self, ChunkingFailureV1> {
        let mut imports = artifact
            .imports
            .iter()
            .map(|row| {
                CodeIndexImportEvidenceV1::from_extracted(row, &extraction.file_occurrence_id)
            })
            .collect::<Vec<_>>();
        imports.sort_by(canonical_import_order);
        let mut schema_evidence = artifact.schema_evidence.clone();
        if let Some(evidence) = &mut schema_evidence {
            evidence.issues.sort();
            evidence.issues.dedup();
            evidence.facts.sort();
            evidence.facts.dedup();
        }
        unresolved_references.sort();
        unresolved_references.dedup();
        let artifacts = Self {
            chunks,
            symbols: symbols.into_iter().map(Arc::new).collect(),
            edges,
            edge_abstentions,
            imports,
            schema_evidence,
            unresolved_references,
            callable_arities,
            go_method_sets,
            typescript_types,
        };
        artifacts.validate()?;
        artifacts.validate_generation_import_authority(extraction)?;
        Ok(artifacts)
    }

    /// Verify canonical structure without claiming parser-backed semantic
    /// identity. Generation restoration performs that stronger check against
    /// the persisted extraction batch through
    /// `Self::validate_generation_import_authority`.
    pub fn validate(&self) -> Result<(), ChunkingFailureV1> {
        self.chunks.validate()?;
        let evidence = self.schema_evidence.as_ref();
        let issues = evidence.map_or(0, |evidence| evidence.issues.len());
        let facts = evidence.map_or(&[][..], |evidence| &evidence.facts[..]);
        let schema = evidence.map_or(0, |evidence| {
            bits(&[
                true,
                !evidence.logical_path.is_empty(),
                evidence.status == SchemaEvidenceStatusV1::Complete,
                evidence.status == SchemaEvidenceStatusV1::Unsupported,
            ])
        });
        let document = &self.chunks.document.file_occurrence_id;
        let path = self
            .imports
            .first()
            .map_or("", |row| row.logical_path.as_str());
        let lend = |fact: bool, span: SourceSpan| [u64::from(fact), span.start_byte, span.end_byte];
        let chunks = self.chunks.chunks.iter().map(|chunk| &chunk.anchor);
        let chunks = chunks.map(|row| lend(row.symbol_occurrence_id.is_some(), row.source_span));
        let types = self.typescript_types.iter().map(|row| match &row.row {
            TypeScriptTypeRowV1::ReceiverCall { span, .. } => lend(true, *span),
            _ => [0; 3],
        });
        let rows = chunks
            .chain(self.imports.iter().map(|row| row.facts(document, path)))
            .chain(facts.iter().map(|fact| lend(false, fact.span())))
            .chain(self.unresolved_references.iter().map(|row| row.facts()))
            .chain(types)
            .collect::<Vec<_>>();
        // The field order of Blood's `ArtifactCounts`.
        let counts = [
            self.chunks.chunks.len(),
            self.imports.len(),
            facts.len(),
            self.unresolved_references.len(),
            self.typescript_types.len(),
            issues,
            self.symbols.len(),
            self.edges.len(),
            self.edge_abstentions.len(),
            schema as usize,
        ];
        let lent = LentRows {
            artifacts: self,
            next: &[],
        };
        let mut fault = 0;
        // SAFETY: the counts, rows and context outlive this synchronous call,
        // `fault` is one writable word, and Blood retains no pointer.
        let status = unsafe {
            td_validate_artifact(
                &counts,
                1,
                rows.as_ptr(),
                rows.len(),
                std::ptr::from_ref(&lent) as usize,
                order_rows as *const () as usize,
                &mut fault,
                1,
            )
        };
        let import = self.imports.get(fault).filter(|_| status == 3);
        let reference = self.unresolved_references.get(fault);
        artifact_result(status, || match (import, reference) {
            (Some(row), _) => row.file_occurrence_id.validate(),
            (None, Some(row)) => row.validate_identity(),
            (None, None) => Ok(()),
        })
    }

    pub(crate) fn validate_generation_import_authority(
        &self,
        extraction: &ExtractionBatchV1,
    ) -> Result<(), ChunkingFailureV1> {
        let language = extraction.language.as_str();
        if self
            .imports
            .iter()
            .any(|row| import_module_kind(language, &row.module_specifier) != Some(row.module_kind))
        {
            return Err(noncanonical(Reason::ImportModuleKindMismatch));
        }
        extraction
            .parser_import_rows_digest
            .validate()
            .map_err(from_domain)?;
        let mut parser_rows = self
            .imports
            .iter()
            .map(CodeIndexImportEvidenceV1::to_extracted)
            .collect::<Vec<_>>();
        let observed = parser_import_rows_digest(&mut parser_rows).map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(
                NonCanonicalCauseV1::new(Reason::ParserImportRowsDigest)
                    .with(NonCanonicalDetailKeyV1::Error, format!("{error:?}")),
            )
        })?;
        if observed != extraction.parser_import_rows_digest {
            return Err(noncanonical(Reason::ImportAuthorityMismatch));
        }
        validate_schema_evidence_language(language, &self.schema_evidence)
    }

    pub(crate) fn rematerialize_for_generation(
        &self,
        generation_id: CodeGenerationId,
        file_occurrence_id: FileOccurrenceId,
    ) -> Result<Self, ChunkingFailureV1> {
        self.validate()?;
        let next = self
            .symbols
            .iter()
            .map(|symbol| symbol_occurrence_id(&file_occurrence_id, &symbol.identity))
            .collect::<Result<Vec<_>, _>>()?;
        let occurrences = self
            .symbols
            .iter()
            .map(|symbol| symbol.occurrence.clone())
            .zip(next.iter().cloned())
            .collect::<BTreeMap<_, _>>();
        let chunks = self.chunks.rematerialize_for_generation(
            generation_id,
            file_occurrence_id.clone(),
            &occurrences,
        )?;
        let mut rebound = ReboundRows::plan(self, &next)?;
        let mut imports = self.imports.clone();
        for row in &mut imports {
            row.file_occurrence_id = file_occurrence_id.clone();
        }
        // Fields evaluate in the order the plan lists its tables.
        let result = Self {
            symbols: rebound.take(&self.symbols, |symbol, id, _| {
                if symbol.occurrence != id {
                    Arc::make_mut(symbol).occurrence = id;
                }
            })?,
            edges: rebound.take(&self.edges, |edge, from, to| {
                edge.from_occurrence = from;
                edge.to_occurrence = to.clone();
            })?,
            unresolved_references: rebound.take(&self.unresolved_references, |row, id, _| {
                row.from_occurrence = id
            })?,
            callable_arities: rebound
                .take(&self.callable_arities, |row, id, _| row.occurrence = id)?,
            go_method_sets: rebound.take(&self.go_method_sets, |row, id, _| row.occurrence = id)?,
            typescript_types: rebound
                .take(&self.typescript_types, |row, id, _| row.occurrence = id)?,
            chunks,
            edge_abstentions: self.edge_abstentions.clone(),
            imports,
            schema_evidence: self.schema_evidence.clone(),
        };
        result.validate()?;
        Ok(result)
    }
}

/// Rows lent to one synchronous export. `next` holds each symbol's occurrence
/// in the generation being rebound to, and is empty during validation.
struct LentRows<'a> {
    artifacts: &'a CodeFileIndexArtifactsV1,
    next: &'a [SymbolOccurrenceId],
}

impl LentRows<'_> {
    /// Relations 1 to 10 compare two rows of a table, 11 to 17 a row's symbol
    /// with a symbol row, and 18 two rebound symbols.
    fn compare(&self, relation: u32, left: usize, right: usize) -> Option<Ordering> {
        fn rows<T>(
            rows: &[T],
            (left, right): (usize, usize),
            order: impl Fn(&T, &T) -> Ordering,
        ) -> Option<Ordering> {
            Some(order(rows.get(left)?, rows.get(right)?))
        }
        let own = self.artifacts;
        let schema = own.schema_evidence.as_ref();
        let at = (left, right);
        let named = match relation {
            1 => return rows(&own.imports, at, canonical_import_order),
            2 => return rows(&schema?.issues, at, Ord::cmp),
            3 => return rows(&schema?.facts, at, Ord::cmp),
            4 => return rows(&own.symbols, at, |a, b| a.occurrence.cmp(&b.occurrence)),
            5 => {
                return rows(&own.edges, at, |a, b| {
                    canonical_edge_key(a).cmp(&canonical_edge_key(b))
                });
            }
            6 => return rows(&own.edge_abstentions, at, Ord::cmp),
            7 => return rows(&own.unresolved_references, at, Ord::cmp),
            8 => return rows(&own.callable_arities, at, Ord::cmp),
            9 => return rows(&own.go_method_sets, at, Ord::cmp),
            10 => return rows(&own.typescript_types, at, Ord::cmp),
            11 => {
                let chunk = own.chunks.chunks.get(left)?;
                chunk.anchor.symbol_occurrence_id.as_ref()?
            }
            12 => &own.edges.get(left)?.from_occurrence,
            13 => &own.edges.get(left)?.to_occurrence,
            14 => &own.unresolved_references.get(left)?.from_occurrence,
            15 => &own.callable_arities.get(left)?.occurrence,
            16 => &own.go_method_sets.get(left)?.occurrence,
            17 => &own.typescript_types.get(left)?.occurrence,
            18 => return rows(self.next, at, Ord::cmp),
            _ => return None,
        };
        Some(named.cmp(&own.symbols.get(right)?.occurrence))
    }
}

unsafe extern "C" fn order_rows(context: usize, relation: u32, left: usize, right: usize) -> u32 {
    // SAFETY: the export borrows this context until it returns.
    let rows = unsafe { &*(context as *const LentRows<'_>) };
    match rows.compare(relation, left, right) {
        Some(Ordering::Less) => 1,
        Some(Ordering::Greater) => 2,
        Some(Ordering::Equal) => 3,
        None => 0,
    }
}

/// Blood's plan for each rebound row: its prior ordinal, then the ordinals of
/// the symbols it names.
struct ReboundRows<'a> {
    plan: std::vec::IntoIter<[usize; 3]>,
    next: &'a [SymbolOccurrenceId],
}

impl<'a> ReboundRows<'a> {
    fn plan(
        artifacts: &CodeFileIndexArtifactsV1,
        next: &'a [SymbolOccurrenceId],
    ) -> Result<Self, ChunkingFailureV1> {
        let counts = [
            artifacts.symbols.len(),
            artifacts.edges.len(),
            artifacts.unresolved_references.len(),
            artifacts.callable_arities.len(),
            artifacts.go_method_sets.len(),
            artifacts.typescript_types.len(),
        ];
        let mut plan = vec![[usize::MAX; 3]; counts.iter().sum()];
        let lent = LentRows { artifacts, next };
        // SAFETY: the counts, context and disjoint plan outlive this
        // synchronous call, and Blood retains no pointer.
        let status = unsafe {
            td_rebind_artifact(
                counts.as_ptr(),
                counts.len(),
                std::ptr::from_ref(&lent) as usize,
                order_rows as *const () as usize,
                plan.as_mut_ptr(),
                plan.len(),
            )
        };
        artifact_result(status, || Ok(()))?;
        Ok(Self {
            plan: plan.into_iter(),
            next,
        })
    }

    /// Clone the next table's rows in planned order and bind their symbols.
    fn take<T: Clone>(
        &mut self,
        prior: &[T],
        bind: impl Fn(&mut T, SymbolOccurrenceId, &SymbolOccurrenceId),
    ) -> Result<Vec<T>, ChunkingFailureV1> {
        let next = self.next;
        self.plan
            .by_ref()
            .take(prior.len())
            .map(|[row, owner, target]| {
                let mut row = prior.get(row)?.clone();
                bind(&mut row, next.get(owner)?.clone(), next.get(target)?);
                Some(row)
            })
            .collect::<Option<_>>()
            .ok_or_else(|| ChunkingFailureV1::Contract("invalid Blood rebinding plan".into()))
    }
}

fn validate_schema_evidence_language(
    language: &str,
    evidence: &Option<ExtractedSchemaEvidenceV1>,
) -> Result<(), ChunkingFailureV1> {
    let evidence = evidence.as_ref().map_or(0, |row| match row.language {
        SchemaEvidenceLanguageV1::Protobuf => 1,
        SchemaEvidenceLanguageV1::Sql => 2,
    });
    // SAFETY: Blood borrows the language bytes only for this call.
    let status = unsafe { td_schema_language(language.as_ptr(), language.len(), evidence) };
    artifact_result(status, || Ok(()))
}

fn canonical_import_order(
    left: &CodeIndexImportEvidenceV1,
    right: &CodeIndexImportEvidenceV1,
) -> Ordering {
    fn key(row: &CodeIndexImportEvidenceV1) -> impl Ord + '_ {
        (
            row.span,
            row.start_line,
            row.start_column,
            &row.logical_path,
            &row.file_occurrence_id,
            &row.module_specifier,
            &row.imported_name,
            &row.local_name,
            (row.is_public, row.is_glob, row.namespace, row.module_kind),
        )
    }
    key(left).cmp(&key(right))
}

#[cfg(test)]
mod schema_evidence_tests {
    use super::*;

    #[test]
    fn rejects_schema_evidence_for_a_foreign_language() {
        let evidence = Some(ExtractedSchemaEvidenceV1 {
            logical_path: "src/lib.rs".to_owned(),
            language: SchemaEvidenceLanguageV1::Sql,
            status: SchemaEvidenceStatusV1::Complete,
            issues: Vec::new(),
            facts: Vec::new(),
        });

        assert_eq!(
            validate_schema_evidence_language("rust", &evidence),
            Err(noncanonical(Reason::SchemaLanguageMismatch))
        );
        assert_eq!(validate_schema_evidence_language("sql", &evidence), Ok(()));
    }
}
