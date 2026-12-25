//! Canonical extraction over a parser-owned Tree-sitter tree.
//!
//! Language adapters receive an already parsed tree plus an explicit traversal
//! scope. They never acquire a second parser on this path. Changed traversal is
//! rooted at complete top-level syntax nodes so language state and qualified
//! names remain stable; the shared retained-document owner merges the returned
//! delta with its prior canonical rows.

use std::collections::{BTreeSet, HashMap, HashSet};

use tracedecay_domain::{ExtractionResult, Node, NodeKind};
use tree_sitter::{Node as TreeSitterNode, Tree};

use crate::ExtractionArtifactV1;
use crate::incremental::{ParseChangedRange, ParseInputEdit, ParsePoint};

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
    pub(crate) fn with_conservative_clone_bodies(
        mut self,
        tree: &Tree,
        source: &str,
        language: &str,
        logical_path: &str,
    ) -> Self {
        crate::clone_body::attach_conservative_clone_bodies(
            &mut self.artifact,
            tree,
            source,
            language,
            logical_path,
        );
        self
    }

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

    pub(crate) fn from_parsed(parsed: ParsedExtraction) -> Self {
        Self {
            artifact: ExtractionArtifactV1::from_result(parsed.result),
            disposition: parsed.disposition,
            metrics: parsed.metrics,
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

/// Visit direct root children selected by one full or changed extraction
/// request. A top-level child is visited at most once even when ranges overlap.
pub(crate) fn visit_root_children<'t>(
    tree: &'t Tree,
    scope: ParsedExtractionScope<'_>,
    visit: impl FnMut(TreeSitterNode<'t>),
) -> ParsedTraversalMetrics {
    crate::observe::measure_query(|| visit_root_children_unmeasured(tree, scope, visit))
}

fn visit_root_children_unmeasured<'t>(
    tree: &'t Tree,
    scope: ParsedExtractionScope<'_>,
    mut visit: impl FnMut(TreeSitterNode<'t>),
) -> ParsedTraversalMetrics {
    let root = tree.root_node();
    let mut cursor = root.walk();
    if !cursor.goto_first_child() {
        return ParsedTraversalMetrics::default();
    }

    let mut selected = BTreeSet::new();
    loop {
        let child = cursor.node();
        let include = match scope {
            ParsedExtractionScope::FullDocument => true,
            ParsedExtractionScope::ChangedRegions(regions) => {
                regions.iter().any(|region| node_intersects(child, region))
            }
        };
        if include {
            selected.insert((child.start_byte(), child.end_byte()));
            visit(child);
        }
        if !cursor.goto_next_sibling() {
            break;
        }
    }

    ParsedTraversalMetrics {
        visited_top_level_nodes: selected.len(),
        visited_bytes: selected.into_iter().fold(0usize, |total, (start, end)| {
            total.saturating_add(end.saturating_sub(start))
        }),
    }
}

fn node_intersects(node: TreeSitterNode<'_>, region: &ParseChangedRange) -> bool {
    if region.start_byte == region.end_byte {
        node.start_byte() <= region.start_byte && node.end_byte() >= region.end_byte
    } else {
        node.start_byte() < region.end_byte && node.end_byte() > region.start_byte
    }
}

pub(crate) fn merge_changed_extraction(
    previous: &ExtractionResult,
    mut delta: ExtractionResult,
    edit: ParseInputEdit,
) -> Option<ExtractionResult> {
    if !previous.errors.is_empty() || !delta.errors.is_empty() {
        return None;
    }
    let removed = superseded_previous_nodes(previous, &delta, edit)?;

    let mut merged = previous.clone();
    merged
        .nodes
        .retain(|node| node.kind != NodeKind::File && !removed.contains(node.id.as_str()));
    merged.edges.retain(|edge| {
        !removed.contains(edge.source.as_str()) && !removed.contains(edge.target.as_str())
    });
    merged
        .unresolved_refs
        .retain(|reference| !removed.contains(reference.from_node_id.as_str()));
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

/// Ids of every previous row the delta supersedes: rows intersecting the edit,
/// rows sharing an id with a delta row, rows that start inside a re-extracted
/// top-level region (the delta's maximal spans, mapped back to the previous
/// source), and their descendants. Region coverage is what pairs a re-extracted
/// row with its predecessor: a same-line neighbour of the edit keeps its kind,
/// name, and line but not its column, so its id alone cannot pair them.
///
/// `None` when the delta carries no file row, i.e. it is not a canonical
/// changed-region extraction.
pub(crate) fn superseded_previous_nodes<'p>(
    previous: &'p ExtractionResult,
    delta: &ExtractionResult,
    edit: ParseInputEdit,
) -> Option<HashSet<&'p str>> {
    delta
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::File)?;
    let delta_ids = delta
        .nodes
        .iter()
        .filter(|node| node.kind != NodeKind::File)
        .map(|node| node.id.as_str())
        .collect::<HashSet<_>>();
    let regions = reextracted_regions(delta, edit);
    let mut children_by_parent = HashMap::<&str, Vec<&str>>::new();
    let mut removed = HashSet::<&str>::new();
    for node in &previous.nodes {
        if let Some(parent) = node.parent_id.as_deref() {
            children_by_parent
                .entry(parent)
                .or_default()
                .push(node.id.as_str());
        }
        let start = (node.start_line as usize, node.start_column as usize);
        if node.kind != NodeKind::File
            && (node_intersects_edit(node, edit.start_position, edit.old_end_position)
                || delta_ids.contains(node.id.as_str())
                || regions.iter().any(|(region_start, region_end)| {
                    *region_start <= start && start < *region_end
                }))
        {
            removed.insert(node.id.as_str());
        }
    }
    let mut pending = removed.iter().copied().collect::<Vec<_>>();
    while let Some(id) = pending.pop() {
        let Some(children) = children_by_parent.get(id) else {
            continue;
        };
        for child in children {
            if removed.insert(*child) {
                pending.push(*child);
            }
        }
    }
    Some(removed)
}

/// The delta's maximal non-file spans, the complete top-level syntax nodes it
/// re-extracted, as `(start, end)` positions in the previous source.
fn reextracted_regions(
    delta: &ExtractionResult,
    edit: ParseInputEdit,
) -> Vec<((usize, usize), (usize, usize))> {
    let mut spans = delta
        .nodes
        .iter()
        .filter(|node| node.kind != NodeKind::File)
        .map(|node| {
            (
                previous_position(node.start_line, node.start_column, edit),
                previous_position(node.end_line, node.end_column, edit),
            )
        })
        .collect::<Vec<_>>();
    // Outer spans first so a sweep keeps only the maximal ones.
    spans.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| right.1.cmp(&left.1)));
    let mut regions: Vec<((usize, usize), (usize, usize))> = Vec::new();
    for (start, end) in spans {
        match regions.last() {
            Some((_, region_end)) if start < *region_end => continue,
            _ => regions.push((start, end)),
        }
    }
    regions
}

/// Map a position in the edited source back to the previous source. Only
/// same-line edits reach the merge, so positions after the edit on its row
/// shift by the edit's column delta and every other position is unchanged.
fn previous_position(row: u32, column: u32, edit: ParseInputEdit) -> (usize, usize) {
    let (row, column) = (row as usize, column as usize);
    if row != edit.new_end_position.row || column < edit.new_end_position.column {
        return (row, column);
    }
    (
        row,
        column - edit.new_end_position.column + edit.old_end_position.column,
    )
}

pub(crate) fn node_intersects_edit(
    node: &tracedecay_domain::Node,
    edit_start: ParsePoint,
    old_edit_end: ParsePoint,
) -> bool {
    let node_start = (node.start_line as usize, node.start_column as usize);
    let node_end = (node.end_line as usize, node.end_column as usize);
    let edit_start = (edit_start.row, edit_start.column);
    let edit_end = (old_edit_end.row, old_edit_end.column);
    if edit_start == edit_end {
        node_start <= edit_start && edit_start < node_end
    } else {
        node_start < edit_end && edit_start < node_end
    }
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

impl SyntaxRecoveryV1 {
    /// The earliest site that can hide or misplace a declaration or a call
    /// owner, given the rows extracted from the same tree. `None` means every
    /// declaration the source spells is in `nodes` under its own parent.
    pub fn first_unaccounted(&self, nodes: &[Node]) -> Option<SyntaxRecoverySiteV1> {
        let terminator =
            self.first_unowned_terminator(nodes)
                .map(|(byte, start)| SyntaxRecoverySiteV1 {
                    kind: SyntaxRecoverySiteKindV1::Missing {
                        token: ";".to_owned(),
                    },
                    start_byte: byte,
                    end_byte: byte,
                    start,
                });
        match (&self.first_unrecovered, terminator) {
            (Some(site), Some(terminator)) if terminator.start_byte < site.start_byte => {
                Some(terminator)
            }
            (Some(site), _) => Some(site.clone()),
            (None, terminator) => terminator,
        }
    }

    /// The first terminator no extracted callable strictly encloses.
    fn first_unowned_terminator(&self, nodes: &[Node]) -> Option<(usize, ParsePoint)> {
        if self.inserted_terminators.is_empty() {
            return None;
        }
        let mut callables = nodes
            .iter()
            .filter(|node| node.kind.is_callable_kind())
            .map(|node| {
                (
                    (node.start_line as usize, node.start_column as usize),
                    (node.end_line as usize, node.end_column as usize),
                )
            })
            .collect::<Vec<_>>();
        callables.sort_unstable();
        // Terminators arrive in source order, so one sweep tracks the
        // furthest end among callables that start before each of them.
        let mut next = 0;
        let mut furthest_end = None;
        self.inserted_terminators
            .iter()
            .copied()
            .find(|(_, point)| {
                let point = (point.row, point.column);
                while let Some((start, end)) = callables.get(next).copied()
                    && start < point
                {
                    furthest_end = furthest_end.max(Some(end));
                    next += 1;
                }
                furthest_end.is_none_or(|end| end <= point)
            })
    }

    fn record(&mut self, node: TreeSitterNode<'_>, kind: SyntaxRecoverySiteKindV1) {
        self.unrecovered_sites += 1;
        self.first_unrecovered
            .get_or_insert_with(|| SyntaxRecoverySiteV1 {
                kind,
                start_byte: node.start_byte(),
                end_byte: node.end_byte(),
                start: node.start_position().into(),
            });
    }
}

/// Classify every error and inserted token in `tree`. The walk enters only
/// subtrees that contain an error and stops at the outermost error region.
pub fn syntax_recovery(tree: &Tree) -> SyntaxRecoveryV1 {
    let mut recovery = SyntaxRecoveryV1::default();
    let root = tree.root_node();
    if !root.has_error() {
        return recovery;
    }
    let mut cursor = root.walk();
    loop {
        let node = cursor.node();
        let descend = if node.is_error() {
            recovery.record(node, SyntaxRecoverySiteKindV1::Error);
            false
        } else if node.is_missing() {
            if node.kind() == ";" {
                recovery
                    .inserted_terminators
                    .push((node.start_byte(), node.start_position().into()));
            } else {
                let token = node.kind().to_owned();
                recovery.record(node, SyntaxRecoverySiteKindV1::Missing { token });
            }
            false
        } else {
            node.has_error()
        };
        if descend && cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return recovery;
            }
        }
    }
}
