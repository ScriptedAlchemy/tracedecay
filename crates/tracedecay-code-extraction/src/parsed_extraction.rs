//! Canonical extraction over a parser-owned Tree-sitter tree.
//!
//! Language adapters receive an already parsed tree plus an explicit traversal
//! scope. Only embedded grammars parse additional ranges. Changed traversal is
//! rooted at complete top-level syntax nodes so language state and qualified
//! names remain stable; the shared retained-document owner merges the returned
//! delta with its prior canonical rows.

mod recovery;

pub use recovery::syntax_recovery;

use std::collections::HashMap;

use tracedecay_domain::{ExtractionResult, NodeKind};

use crate::ExtractionArtifactV1;
use crate::incremental::{ParseChangedRange, ParsePoint};

#[derive(Clone, Copy, Debug)]
pub enum ParsedExtractionScope<'a> {
    FullDocument,
    ChangedRegions(&'a [ParseChangedRange]),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParsedExtractionResetReason {
    ChangedRootIdentity,
    CompositeGrammar,
    FullReplacement,
    LanguageChanged,
    MissingPriorExtraction,
    MultilineEdit,
    ModuleBindingsChanged,
    PartialParse,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParsedExtractionDisposition {
    FullDocument,
    ChangedRegions,
    Reset { reason: ParsedExtractionResetReason },
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ParsedTraversalMetrics {
    pub visited_top_level_nodes: usize,
    pub visited_bytes: usize,
}

#[derive(Debug)]
pub struct ParsedExtraction {
    pub result: ExtractionResult,
    pub disposition: ParsedExtractionDisposition,
    pub metrics: ParsedTraversalMetrics,
}

/// Structured artifact extracted from one parser-owned tree traversal.
#[derive(Debug)]
pub struct ParsedExtractionArtifactV1 {
    pub artifact: ExtractionArtifactV1,
    pub disposition: ParsedExtractionDisposition,
    pub metrics: ParsedTraversalMetrics,
}

impl ParsedExtractionArtifactV1 {
    pub(crate) fn complete(
        mut artifact: ExtractionArtifactV1,
        scope: ParsedExtractionScope<'_>,
        metrics: ParsedTraversalMetrics,
    ) -> Self {
        let disposition = match scope {
            ParsedExtractionScope::FullDocument => ParsedExtractionDisposition::FullDocument,
            ParsedExtractionScope::ChangedRegions(_) => ParsedExtractionDisposition::ChangedRegions,
        };
        crate::observe::measure_emit(|| artifact.canonicalize_order());
        Self {
            artifact,
            disposition,
            metrics,
        }
    }

    pub(crate) fn reset(
        mut artifact: ExtractionArtifactV1,
        reason: ParsedExtractionResetReason,
        source_bytes: usize,
    ) -> Self {
        crate::observe::measure_emit(|| artifact.canonicalize_order());
        Self {
            artifact,
            disposition: ParsedExtractionDisposition::Reset { reason },
            metrics: ParsedTraversalMetrics {
                visited_top_level_nodes: 0,
                visited_bytes: source_bytes,
            },
        }
    }
}

impl ParsedExtraction {
    pub fn complete(
        mut result: ExtractionResult,
        scope: ParsedExtractionScope<'_>,
        metrics: ParsedTraversalMetrics,
    ) -> Self {
        let disposition = match scope {
            ParsedExtractionScope::FullDocument => ParsedExtractionDisposition::FullDocument,
            ParsedExtractionScope::ChangedRegions(_) => ParsedExtractionDisposition::ChangedRegions,
        };
        crate::observe::measure_emit(|| result.canonicalize_order());
        Self {
            result,
            disposition,
            metrics,
        }
    }

    pub fn reset(
        mut result: ExtractionResult,
        reason: ParsedExtractionResetReason,
        source_bytes: usize,
    ) -> Self {
        crate::observe::measure_emit(|| result.canonicalize_order());
        Self {
            result,
            disposition: ParsedExtractionDisposition::Reset { reason },
            metrics: ParsedTraversalMetrics {
                visited_top_level_nodes: 0,
                visited_bytes: source_bytes,
            },
        }
    }
}

pub(crate) fn merge_changed_extraction(
    previous: &ExtractionResult,
    mut delta: ExtractionResult,
    removed: &HashMap<&str, usize>,
) -> Option<ExtractionResult> {
    if !previous.errors.is_empty() || !delta.errors.is_empty() {
        return None;
    }

    let mut merged = previous.clone();
    merged
        .nodes
        .retain(|node| node.kind != NodeKind::File && !removed.contains_key(node.id.as_str()));
    merged.edges.retain(|edge| {
        !removed.contains_key(edge.source.as_str()) && !removed.contains_key(edge.target.as_str())
    });
    merged
        .unresolved_refs
        .retain(|reference| !removed.contains_key(reference.from_node_id.as_str()));
    merged.errors.clear();

    merged.nodes.append(&mut delta.nodes);
    merged.edges.append(&mut delta.edges);
    merged.unresolved_refs.append(&mut delta.unresolved_refs);
    merged.errors.append(&mut delta.errors);
    merged.duration_ms = delta.duration_ms;
    // `ParsedExtraction::complete` canonicalizes row order for every
    // extraction path, so the merge only restores set membership here.
    merged.sanitize();
    Some(merged)
}

/// One place where a parser-owned tree departs from its grammar.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SyntaxRecoverySiteKindV1 {
    /// Source the parser could not attach to grammar structure.
    Error,
    /// A zero-width token the parser inserted in order to continue.
    Missing { token: String },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyntaxRecoverySiteV1 {
    pub kind: SyntaxRecoverySiteKindV1,
    pub start_byte: usize,
    pub end_byte: usize,
    pub start: ParsePoint,
}

/// How one tree recovered from source its grammar cannot derive.
///
/// A missing statement terminator is the only recovery that can leave symbol
/// coverage complete. The parser inserts it at zero width, so the tree is the
/// parse of the source with that terminator spelled out: no byte leaves
/// grammar structure, and the token opens or closes no scope. Statement-like
/// macros (`FOREACH(x) { .. }`) produce exactly this shape. The block after
/// such a statement still needs an owner for its calls, so a terminator
/// counts only inside an extracted callable; see [`Self::first_unaccounted`].
/// Every other inserted token can close a scope early or stand in for a name,
/// and an error region can swallow whole declarations, so both leave symbol
/// coverage partial.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SyntaxRecoveryV1 {
    /// Positions of inserted statement terminators, in source order.
    pub inserted_terminators: Vec<(usize, ParsePoint)>,
    /// Outermost error regions plus every other inserted token.
    pub unrecovered_sites: usize,
    /// The earliest unrecovered site in source order.
    pub first_unrecovered: Option<SyntaxRecoverySiteV1>,
}
