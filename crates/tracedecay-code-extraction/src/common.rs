//! File identity, spans and traversal state shared by language extractors.
//!
//! Adapters with language-specific state share the file root with those
//! using [`ExtractionState`] so their containment edges use the same keys.

use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use thiserror::Error;
use tracedecay_domain::{ELIDED_CALL_TEXT, bounded_call_name};
use tree_sitter::{Node as TsNode, Tree, TreeCursor, ffi::TSTreeCursor};

use crate::complexity::ComplexityMetrics;
use crate::types::{
    ComplexityAnalysisV1, Edge, EdgeKind, ExtractionResult, Node, NodeKind, UnresolvedRef,
    Visibility, generate_node_id, generate_node_id_at,
};

/// Preserve member qualification even when the receiver is a long expression.
/// A bare method could incorrectly bind to a local function of the same name.
pub(crate) fn member_call(receiver: &str, method: &str) -> String {
    let receiver = if receiver.len() > 128 {
        ELIDED_CALL_TEXT
    } else {
        receiver
    };
    format!("{receiver}.{method}")
}

/// Seconds since the Unix epoch, stamped on every emitted node as `updated_at`.
pub(crate) fn unix_timestamp_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Traversal state shared by the extractors. `language` holds what only one
/// language tracks.
pub(crate) struct ExtractionState<'s, L = ()> {
    pub(crate) nodes: Vec<Node>,
    pub(crate) edges: Vec<Edge>,
    pub(crate) unresolved_refs: Vec<UnresolvedRef>,
    pub(crate) errors: Vec<String>,
    /// Stack of (name, `node_id`) for building qualified names and parent edges.
    pub(crate) node_stack: Vec<(String, String)>,
    pub(crate) file_path: String,
    /// Borrowed for the whole walk. Copying it made every changed-region walk
    /// of one small item pay for the full file.
    pub(crate) source: &'s [u8],
    pub(crate) timestamp: u64,
    /// Depth of enclosing type bodies, for languages whose functions become
    /// methods inside one.
    pub(crate) class_depth: usize,
    pub(crate) language: L,
}

impl<'s, L> ExtractionState<'s, L> {
    pub(crate) fn new(file_path: &str, source: &'s str) -> Self
    where
        L: Default,
    {
        Self::with_language(file_path, source, L::default())
    }

    pub(crate) fn with_language(file_path: &str, source: &'s str, language: L) -> Self {
        Self {
            nodes: Vec::new(),
            edges: Vec::new(),
            unresolved_refs: Vec::new(),
            errors: Vec::new(),
            node_stack: Vec::new(),
            file_path: file_path.to_string(),
            source: source.as_bytes(),
            timestamp: unix_timestamp_secs(),
            class_depth: 0,
            language,
        }
    }

    /// Adds the file root and opens its frame, so top-level items have a
    /// parent for qualified names and containment.
    pub(crate) fn open_file(&mut self, source: &str, tree: &Tree) {
        let file_node = file_node(&self.file_path, source, tree, self.timestamp);
        self.node_stack
            .push((self.file_path.clone(), file_node.id.clone()));
        self.nodes.push(file_node);
    }

    /// A public declaration spanning `node` in the innermost open frame, with
    /// no signature, docstring or complexity. Callers override what differs.
    pub(crate) fn declaration(
        &self,
        kind: NodeKind,
        name: impl Into<String>,
        node: TsNode<'_>,
    ) -> Node {
        let name = name.into();
        let start = node.start_position();
        let end = node.end_position();
        Node {
            id: local_node_id(&self.file_path, self.source, &kind, &name, node),
            kind,
            qualified_name: format!("{}::{}", self.qualified_prefix(), name),
            name,
            file_path: self.file_path.clone(),
            start_line: start.row as u32,
            attrs_start_line: start.row as u32,
            end_line: end.row as u32,
            start_column: start.column as u32,
            end_column: end.column as u32,
            signature: None,
            docstring: None,
            visibility: Visibility::Pub,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: self.timestamp,
            parent_id: None,
        }
    }

    /// [`Self::declaration`] for a callable whose body was measured.
    pub(crate) fn measured_declaration(
        &self,
        kind: NodeKind,
        name: impl Into<String>,
        node: TsNode<'_>,
        metrics: ComplexityMetrics,
    ) -> Node {
        Node {
            branches: metrics.branches,
            loops: metrics.loops,
            returns: metrics.returns,
            max_nesting: metrics.max_nesting,
            unsafe_blocks: metrics.unsafe_blocks,
            unchecked_calls: metrics.unchecked_calls,
            assertions: metrics.assertions,
            complexity_analysis: metrics.analysis,
            ..self.declaration(kind, name, node)
        }
    }

    /// Adds `declaration` under the innermost open frame.
    pub(crate) fn push_declaration(&mut self, declaration: Node) {
        if let Some((_, parent_id)) = self.node_stack.last() {
            self.edges.push(Edge {
                source: parent_id.clone(),
                target: declaration.id.clone(),
                kind: EdgeKind::Contains,
                line: Some(declaration.start_line),
            });
        }
        self.nodes.push(declaration);
    }

    /// Records that `from_node_id` names `name` at `site`, to be bound later.
    pub(crate) fn push_reference(
        &mut self,
        from_node_id: &str,
        name: impl Into<String>,
        kind: EdgeKind,
        site: TsNode<'_>,
    ) {
        let start = site.start_position();
        self.push_reference_at(
            from_node_id,
            name,
            kind,
            start.row as u32,
            start.column as u32,
            None,
        );
    }

    pub(crate) fn push_reference_at(
        &mut self,
        from_node_id: impl Into<String>,
        name: impl Into<String>,
        kind: EdgeKind,
        line: u32,
        column: u32,
        argument_count: Option<u32>,
    ) {
        self.unresolved_refs.push(UnresolvedRef {
            from_node_id: from_node_id.into(),
            reference_name: name.into(),
            reference_kind: kind,
            line,
            column,
            file_path: self.file_path.clone(),
            unmodeled_import: None,
            argument_count,
        });
    }

    /// Adds the use of annotation `name` at `node` on the declaration
    /// `target_id`, and a reference to the annotation's own definition.
    pub(crate) fn push_annotation(
        &mut self,
        name: String,
        signature: String,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        let usage = Node {
            qualified_name: format!("{}::@{}", self.qualified_prefix(), name),
            signature: Some(signature),
            visibility: Visibility::Private,
            ..self.declaration(NodeKind::AnnotationUsage, name.as_str(), node)
        };
        self.push_reference(&usage.id, name, EdgeKind::Annotates, node);
        self.edges.push(Edge {
            source: usage.id.clone(),
            target: target_id.to_string(),
            kind: EdgeKind::Annotates,
            line: Some(usage.start_line),
        });
        self.nodes.push(usage);
    }

    /// Builds the final `ExtractionResult` from the accumulated state.
    pub(crate) fn into_result(self, start: Instant) -> ExtractionResult {
        ExtractionResult {
            nodes: self.nodes,
            edges: self.edges,
            unresolved_refs: self.unresolved_refs,
            errors: self.errors,
            duration_ms: start.elapsed().as_millis() as u64,
        }
    }

    /// Returns the current qualified name prefix from the node stack.
    ///
    /// The file root is pushed onto `node_stack` as the first frame when
    /// extraction begins, so iterating the stack already yields the file
    /// path as the leading segment.
    pub(crate) fn qualified_prefix(&self) -> String {
        self.node_stack
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>()
            .join("::")
    }

    /// The file is the parent of top-level items while its frame is active.
    pub(crate) fn parent_node_id(&self) -> Option<&str> {
        self.node_stack.last().map(|(_, id)| id.as_str())
    }

    /// The source text of `node`. It borrows the source, not `self`, so callers
    /// can hold it while they change the state.
    pub(crate) fn node_text(&self, node: TsNode<'_>) -> &'s str {
        node.utf8_text(self.source).unwrap_or("<invalid utf8>")
    }

    /// Source from the start of `node` up to `end_byte`. Callers pass a body
    /// child's start, so a large body is neither borrowed nor copied.
    pub(crate) fn text_before(&self, node: TsNode<'_>, end_byte: usize) -> &'s str {
        let start = node.start_byte();
        let end = end_byte.min(self.source.len()).max(start);
        std::str::from_utf8(&self.source[start..end]).unwrap_or("<invalid utf8>")
    }
}

/// The canonical `File` root shared by every tree-sitter adapter.
///
/// Its identity is the line-zero file key, while its end span uses the same
/// `str::lines` row convention as every language extractor. `updated_at` is
/// the timestamp already minted for the traversal state so the root and all
/// nodes emitted in one extraction share one observation time.
pub(crate) fn file_node(file_path: &str, source: &str, tree: &Tree, updated_at: u64) -> Node {
    file_node_with_id_and_end_line(
        file_path,
        generate_node_id(file_path, &NodeKind::File, file_path, 0),
        file_end_line(source, tree),
        updated_at,
    )
}

/// Adapters can reuse the line-zero ID already computed for containment
/// edges. An unparsed document can supply its span without a tree.
pub(crate) fn file_node_with_id_and_end_line(
    file_path: &str,
    id: String,
    end_line: u32,
    updated_at: u64,
) -> Node {
    Node {
        id,
        kind: NodeKind::File,
        name: file_path.to_string(),
        qualified_name: file_path.to_string(),
        file_path: file_path.to_string(),
        start_line: 0,
        attrs_start_line: 0,
        end_line,
        start_column: 0,
        end_column: 0,
        signature: None,
        docstring: None,
        visibility: Visibility::Pub,
        is_async: false,
        branches: 0,
        loops: 0,
        returns: 0,
        max_nesting: 0,
        unsafe_blocks: 0,
        unchecked_calls: 0,
        assertions: 0,
        complexity_analysis: ComplexityAnalysisV1::Complete,
        updated_at,
        parent_id: None,
    }
}

/// The file frame gives top-level items a parent for qualified names and
/// containment. [`crate::parsed_extraction`] selects the children to visit
/// and orders the result for both full and changed-region reads.
pub(crate) fn extract_root_children<L: Default>(
    file_path: &str,
    source: &str,
    tree: &Tree,
    scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    mut visit: impl FnMut(&mut ExtractionState<'_, L>, TsNode<'_>),
) -> crate::parsed_extraction::ParsedExtraction {
    let start = Instant::now();
    let mut state = ExtractionState::new(file_path, source);
    state.open_file(source, tree);

    let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
        visit(&mut state, child);
    });

    crate::parsed_extraction::ParsedExtraction::complete(state.into_result(start), scope, metrics)
}

/// Gets the text of a tree-sitter node from the source.
fn node_text(source: &[u8], node: TsNode<'_>) -> String {
    node.utf8_text(source)
        .unwrap_or("<invalid utf8>")
        .to_string()
}

/// `end_line` of the file root: the zero-based index of the file's last line
/// under the `str::lines` convention every extractor has always used, i.e.
/// `source.lines().count().saturating_sub(1)`. `lines` yields one line per
/// `\n` plus an unterminated tail, so the value is the newline count, minus one
/// when the source ends in `\n`.
///
/// The newline count is read off the parsed tree instead of rescanning the
/// source, which kept a changed-region walk of one tiny item paying for the
/// whole file. Tree-sitter advances a row only on `\n`, and the root node ends
/// at the EOF token, whose padding carries all trailing trivia, so
/// `root.end_position().row` is the file's newline count. Any bytes past the
/// root (none for a complete parse) are counted directly so the value is exact
/// even for a grammar whose root stops short. Composite adapters hand in their
/// mask, which preserves every `\n` byte and the length of the real source.
pub(crate) fn file_end_line(source: &str, tree: &Tree) -> u32 {
    let root = tree.root_node();
    let covered = root.end_byte().min(source.len());
    let newlines = root.end_position().row
        + source.as_bytes()[covered..]
            .iter()
            .filter(|byte| **byte == b'\n')
            .count();
    newlines.saturating_sub(usize::from(source.ends_with('\n'))) as u32
}

/// [`file_end_line`] for a source Tree-sitter produced no tree for; the only
/// path left is the scan.
#[cfg(any(
    feature = "lang-lean",
    feature = "lang-markdown",
    feature = "lang-quint",
    feature = "lang-toml",
    test
))]
pub(crate) fn unparsed_file_end_line(source: &str) -> u32 {
    source.lines().count().saturating_sub(1) as u32
}

/// Mints the extraction-local ID for the construct rooted at `node`.
///
/// Every edge and unresolved reference an extractor emits while visiting the
/// construct is keyed by this ID, so two constructs must never share one. A
/// construct that begins its line (only blanks precede it) keeps the line-keyed
/// [`generate_node_id`], leaving indentation and one-construct lines
/// identity-neutral; a construct preceded by other source on its line also
/// carries its start column, which distinguishes `impl A { fn run() {} } impl
/// B { fn run() {} }` before relation endpoints are bound.
pub(crate) fn local_node_id(
    file_path: &str,
    source: &[u8],
    kind: &NodeKind,
    name: &str,
    node: TsNode<'_>,
) -> String {
    let start = node.start_position();
    let line = start.row as u32;
    if begins_line(source, node) {
        generate_node_id(file_path, kind, name, line)
    } else {
        generate_node_id_at(file_path, kind, name, line, start.column as u32)
    }
}

/// The `(start_line, start_column)` where a declaration's own syntax begins,
/// past the leading `prefix_kinds` children (annotations, decorators,
/// attribute lists) and comments, including those inside a leading `modifiers`
/// node. `node`'s own start row is its `attrs_start_line`, as a Rust item is
/// kept apart from its preceding attributes.
pub(crate) fn declaration_start(node: TsNode<'_>, prefix_kinds: &[&str]) -> (u32, u32) {
    let is_prefix = |child: &TsNode<'_>| child.is_extra() || prefix_kinds.contains(&child.kind());
    let mut cursor = node.walk();
    let mut start = node.start_position();
    for child in node.children(&mut cursor) {
        if is_prefix(&child) {
            continue;
        }
        if child.kind() == "modifiers" {
            let mut modifiers = child.walk();
            match child.children(&mut modifiers).find(|m| !is_prefix(m)) {
                Some(modifier) => start = modifier.start_position(),
                None => continue,
            }
        } else {
            start = child.start_position();
        }
        break;
    }
    (start.row as u32, start.column as u32)
}

/// Whether only blanks precede `node` on its first line.
fn begins_line(source: &[u8], node: TsNode<'_>) -> bool {
    let start_byte = node.start_byte().min(source.len());
    let line_start = source[..start_byte]
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |newline| newline + 1);
    source[line_start..start_byte]
        .iter()
        .all(|byte| matches!(byte, b' ' | b'\t' | b'\r'))
}

/// The owner of one module-scope statement's calls, and its `Contains` edge
/// from the file. The statement runs when the module loads, inside no named
/// symbol, so it becomes a `<module>` init block the way a Java static
/// initializer owns its block. Callers add it only when the statement has
/// calls, leaving call-free statements to the file's unowned chunks.
pub(crate) fn module_scope_init_block(
    file_path: &str,
    source: &[u8],
    file_node_id: &str,
    statement: TsNode<'_>,
    updated_at: u64,
) -> (Node, Edge) {
    const NAME: &str = "<module>";
    let start = statement.start_position();
    let end = statement.end_position();
    let id = local_node_id(file_path, source, &NodeKind::InitBlock, NAME, statement);
    let text = node_text(source, statement);
    let node = Node {
        id: id.clone(),
        kind: NodeKind::InitBlock,
        name: NAME.to_owned(),
        qualified_name: format!("{file_path}::{NAME}"),
        file_path: file_path.to_owned(),
        start_line: start.row as u32,
        attrs_start_line: start.row as u32,
        end_line: end.row as u32,
        start_column: start.column as u32,
        end_column: end.column as u32,
        signature: text.lines().next().map(|line| line.trim().to_owned()),
        docstring: None,
        visibility: Visibility::Private,
        is_async: false,
        branches: 0,
        loops: 0,
        returns: 0,
        max_nesting: 0,
        unsafe_blocks: 0,
        unchecked_calls: 0,
        assertions: 0,
        complexity_analysis: ComplexityAnalysisV1::Complete,
        updated_at,
        parent_id: None,
    };
    let edge = Edge {
        source: file_node_id.to_owned(),
        target: id,
        kind: EdgeKind::Contains,
        line: Some(start.row as u32),
    };
    (node, edge)
}

/// Strip comment markers from a single C-style comment text: `//` and `///`
/// line comments and `/* ... */` block comments.
pub(crate) fn clean_c_comment(comment: &str) -> String {
    let trimmed = comment.trim();
    // Longer prefix first so `///` is not stripped as `//`.
    for prefix in ["///", "//"] {
        if let Some(stripped) = trimmed.strip_prefix(prefix) {
            return stripped.strip_prefix(' ').unwrap_or(stripped).to_string();
        }
    }
    if trimmed.starts_with("/*") && trimmed.ends_with("*/") {
        let inner = &trimmed[2..trimmed.len() - 2];
        inner
            .lines()
            .map(|line| {
                let l = line.trim();
                l.strip_prefix("* ")
                    .or_else(|| l.strip_prefix('*'))
                    .unwrap_or(l)
            })
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string()
    } else {
        trimmed.to_string()
    }
}

/// Extract a docstring from the run of `comment` siblings immediately
/// preceding `node`, cleaning each comment with `clean`.
///
/// A comment belongs to the run only when it starts its own line and no blank
/// line separates it from what follows, so a trailing `} // namespace x` or a
/// detached section banner never documents the next declaration.
pub(crate) fn docstring_from_preceding_comments(
    source: &[u8],
    node: TsNode<'_>,
    clean: fn(&str) -> String,
) -> Option<String> {
    let mut comments = Vec::new();
    let mut following_row = node.start_position().row;
    let mut current = node.prev_named_sibling();
    while let Some(sibling) = current {
        // Some grammars end a line comment after its newline, at column 0.
        let end = sibling.end_position();
        let last_row = if end.column == 0 && end.row > sibling.start_position().row {
            end.row - 1
        } else {
            end.row
        };
        let adjacent = last_row + 1 >= following_row;
        if sibling.kind() != "comment" || !adjacent || !begins_line(source, sibling) {
            break;
        }
        comments.push(node_text(source, sibling));
        following_row = sibling.start_position().row;
        current = sibling.prev_named_sibling();
    }
    if comments.is_empty() {
        return None;
    }
    // Comments are collected in reverse order (closest first).
    comments.reverse();
    let cleaned: Vec<String> = comments.iter().map(|c| clean(c)).collect();
    let result = cleaned.join("\n").trim().to_string();
    if result.is_empty() {
        None
    } else {
        Some(result)
    }
}

/// Extract a docstring from the run of `#` comment siblings immediately
/// preceding `node`.
#[cfg(feature = "lang-bash")]
pub(crate) fn docstring_from_hash_comments(source: &[u8], node: TsNode<'_>) -> Option<String> {
    let mut comments: Vec<String> = Vec::new();
    let mut prev = node.prev_named_sibling();
    while let Some(prev_node) = prev {
        if prev_node.kind() == "comment" {
            let text = node_text(source, prev_node);
            let stripped = text.trim_start_matches('#').trim().to_string();
            comments.push(stripped);
            prev = prev_node.prev_named_sibling();
        } else {
            break;
        }
    }
    if comments.is_empty() {
        return None;
    }
    // Comments were collected in reverse order; reverse them back.
    comments.reverse();
    Some(comments.join("\n"))
}

/// The full identifier lexeme around `identifier`.
///
/// The BASIC grammars lex `_` inside a name as an error token, splitting
/// `MAX_RETRIES` into sibling fragments and sometimes dropping text, so the
/// name is recovered from source by extending the node over adjacent
/// identifier characters. Type suffixes (`$`, `%`) and member access (`.`)
/// stay outside the lexeme.
#[cfg(any(
    feature = "lang-gwbasic",
    feature = "lang-msbasic2",
    feature = "lang-qbasic"
))]
pub(crate) fn basic_identifier_text<'s>(source: &'s [u8], identifier: TsNode<'_>) -> &'s str {
    let is_ident = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    let mut start = identifier.start_byte().min(source.len());
    let mut end = identifier.end_byte().min(source.len());
    while start > 0 && is_ident(source[start - 1]) {
        start -= 1;
    }
    while end < source.len() && is_ident(source[end]) {
        end += 1;
    }
    std::str::from_utf8(&source[start..end]).unwrap_or("<invalid utf8>")
}

unsafe extern "C" {
    fn td_call_expressions(
        cursor: *mut TSTreeCursor,
        context: *mut c_void,
        emit: unsafe extern "C" fn(*mut c_void, u32, u32, u32, u32) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Debug, Error)]
enum CallWalkError {
    #[error("Blood call expression walk failed (status {status}, trap {trap})")]
    Walk { status: u32, trap: i32 },
    #[error("Invalid callee byte range {start}..{end}")]
    InvalidSpan { start: u32, end: u32 },
    #[error("Call expression callback panicked")]
    CallbackPanicked,
}

struct CallSites<'a, 's, L> {
    state: &'a mut ExtractionState<'s, L>,
    fn_node_id: &'a str,
    failure: Option<CallWalkError>,
}

unsafe extern "C" fn emit_call<L>(
    context: *mut c_void,
    line: u32,
    column: u32,
    start: u32,
    end: u32,
) -> u32 {
    // SAFETY: Blood returns the exclusive context to the matching callback synchronously.
    let Some(sites) = (unsafe { context.cast::<CallSites<'_, '_, L>>().as_mut() }) else {
        return 0;
    };
    if sites.failure.is_some() {
        return 0;
    }
    let Some(name) = sites
        .state
        .source
        .get(start as usize..end as usize)
        .and_then(|bytes| std::str::from_utf8(bytes).ok())
    else {
        sites.failure = Some(CallWalkError::InvalidSpan { start, end });
        return 0;
    };
    if catch_unwind(AssertUnwindSafe(|| {
        sites.state.push_reference_at(
            sites.fn_node_id,
            bounded_call_name(name),
            EdgeKind::Calls,
            line,
            column,
            None,
        );
    }))
    .is_err()
    {
        sites.failure = Some(CallWalkError::CallbackPanicked);
        return 0;
    }
    1
}

impl<L> ExtractionState<'_, L> {
    pub(crate) fn extract_call_expression_sites(&mut self, node: TsNode<'_>, fn_node_id: &str) {
        let before = self.unresolved_refs.len();
        let mut sites = CallSites {
            state: self,
            fn_node_id,
            failure: None,
        };
        let mut cursor = node.walk().into_raw();
        // SAFETY: Blood only borrows the cursor and context during this walk.
        // Rust reclaims the cursor even if the walk traps.
        let (status, trap) = unsafe {
            let status = td_call_expressions(
                &mut cursor,
                std::ptr::from_mut(&mut sites).cast(),
                emit_call::<L>,
            );
            let trap = blood_last_trap_code();
            drop(TreeCursor::from_raw(cursor));
            (status, trap)
        };
        let error = match (status, trap, sites.failure) {
            (1, 0, None) => return,
            (_, 0, Some(error)) => error,
            _ => CallWalkError::Walk { status, trap },
        };
        self.unresolved_refs.truncate(before);
        self.errors.push(error.to_string());
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use tree_sitter::{Parser, Tree};

    use super::{
        ExtractionState, extract_root_children, file_end_line, file_node,
        file_node_with_id_and_end_line, unparsed_file_end_line,
    };
    use crate::{
        LanguageRegistry,
        incremental::ParseChangedRange,
        parsed_extraction::{ParsedExtractionDisposition, ParsedExtractionScope},
        ts_provider,
    };
    use tracedecay_domain::{ComplexityAnalysisV1, NodeKind, Visibility, generate_node_id};

    /// Sources on which a raw newline count and `str::lines` disagree: empty,
    /// terminated, unterminated, blank-only, repeated trailing blank lines,
    /// bare `\r`, CRLF, and multi-byte text.
    const LINE_ENDING_SHAPES: &[&str] = &[
        "",
        "\n",
        "\n\n",
        "\r",
        "\r\n",
        " \n\t\n",
        "x",
        "x\n",
        "x\n\n",
        "x\n\n\n",
        "x\ny",
        "x\ny\n",
        "x\r\ny",
        "x\r\ny\r\n",
        "x\r\ny\r\n\r\n",
        "x\ry\n",
        "é\n界",
        "é\n界\n",
        "é\r\n界\r\n",
        "x // é界\ny\n",
    ];

    /// Grammars with distinct end-of-input behaviour: plain lexers (`rust`,
    /// `cpp`), an indentation scanner that synthesizes tokens at EOF
    /// (`python`), the grammar composite adapters parse their masks with
    /// (`typescript`), the Markdown block grammar, and `cobol`, whose external
    /// scanner skips the sequence-number area and used to spin at EOF on every
    /// shape here shorter than six columns (#1104). Grammars a feature set
    /// does not link are skipped; the caller decides whether that is vacuous.
    /// Degenerate inputs are not fed to every bundled grammar because an
    /// external scanner that never terminates on them cannot be interrupted by
    /// any parse deadline.
    fn linked_grammar_keys() -> Vec<&'static str> {
        ["rust", "cpp", "python", "typescript", "markdown", "cobol"]
            .into_iter()
            .filter(|key| ts_provider::try_language(key).is_ok())
            .collect()
    }

    fn parse(grammar_key: &str, source: &str) -> Tree {
        let mut parser = Parser::new();
        parser
            .set_language(&ts_provider::try_language(grammar_key).expect("registered grammar"))
            .expect("configure parser");
        parser.parse(source, None).expect("parse")
    }

    #[test]
    fn stale_callee_span_rolls_back_only_the_current_walk() {
        let source = "void a() { keep(); } void b() { discard(); ";
        let tree = parse("c", &format!("{source}missing(); }}"));
        let root = tree.root_node();
        let mut state = ExtractionState::<()>::new("calls.c", source);
        state.extract_call_expression_sites(root.named_child(0).unwrap(), "a");
        assert!(state.errors.is_empty());
        assert_eq!(state.unresolved_refs[0].reference_name, "keep");

        state.extract_call_expression_sites(root.named_child(1).unwrap(), "b");
        assert_eq!(state.errors.len(), 1);
        assert_eq!(state.unresolved_refs.len(), 1);
        assert_eq!(state.unresolved_refs[0].from_node_id, "a");
    }

    #[test]
    fn file_node_preserves_identity_span_timestamp_and_defaults() {
        let source = "fn first() {}\r\nfn second() {}\r\n";
        let tree = parse("rust", source);
        let node = file_node("root.rs", source, &tree, 123_456);

        assert_eq!(
            node.id,
            generate_node_id("root.rs", &NodeKind::File, "root.rs", 0)
        );
        assert_eq!(node.kind, NodeKind::File);
        assert_eq!(node.name, "root.rs");
        assert_eq!(node.qualified_name, "root.rs");
        assert_eq!(node.file_path, "root.rs");
        assert_eq!((node.start_line, node.start_column), (0, 0));
        assert_eq!(node.attrs_start_line, 0);
        assert_eq!((node.end_line, node.end_column), (1, 0));
        assert_eq!(node.visibility, Visibility::Pub);
        assert_eq!(node.updated_at, 123_456);
        assert_eq!(node.parent_id, None);
        assert_eq!(node.complexity_analysis, ComplexityAnalysisV1::Complete);
    }

    #[test]
    fn precomputed_file_root_preserves_the_supplied_edge_key_and_span() {
        let source = "fn first() {}\r\nfn second() {}\r\n";
        let tree = parse("rust", source);
        let mut expected = file_node("root.rs", source, &tree, 123_456);
        expected.id = "precomputed-edge-key".to_owned();
        expected.end_line = 42;
        let root = file_node_with_id_and_end_line("root.rs", expected.id.clone(), 42, 123_456);
        assert_eq!(root, expected);
    }

    #[test]
    fn extract_root_children_visits_root_items_in_order_under_the_file_frame() {
        let source = "fn first() {}\n\nfn second() {}\n";
        let tree = parse("rust", source);
        let mut seen = Vec::new();

        let extracted = extract_root_children::<()>(
            "root.rs",
            source,
            &tree,
            ParsedExtractionScope::FullDocument,
            |state, child| {
                assert_eq!(state.node_stack.len(), 1);
                seen.push((
                    state.parent_node_id().map(str::to_owned),
                    state.qualified_prefix(),
                    child.kind().to_owned(),
                    child.byte_range(),
                ));
            },
        );

        let file = extracted
            .result
            .nodes
            .first()
            .expect("file root is canonicalized first");
        assert_eq!(file.parent_id, None);
        let file_id = file.id.clone();
        assert_eq!(
            extracted.disposition,
            ParsedExtractionDisposition::FullDocument
        );
        assert_eq!(extracted.metrics.visited_top_level_nodes, 2);
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().all(|(parent, prefix, _, _)| {
            parent.as_deref() == Some(file_id.as_str()) && prefix == "root.rs"
        }));
        assert_eq!(
            seen.iter()
                .map(|(_, _, kind, _)| kind.as_str())
                .collect::<Vec<_>>(),
            vec!["function_item", "function_item"]
        );
        let expected_bytes: usize = seen
            .iter()
            .map(|(_, _, _, range)| range.end - range.start)
            .sum();
        assert_eq!(extracted.metrics.visited_bytes, expected_bytes);
    }

    #[test]
    fn extract_root_children_limits_changed_regions_to_intersecting_root_items() {
        let source = "fn untouched() {}\n\nfn edited() {}\n";
        let tree = parse("rust", source);
        let root = tree.root_node();
        let edited = root
            .children(&mut root.walk())
            .find(|node| {
                node.kind() == "function_item" && source[node.byte_range()].contains("edited")
            })
            .expect("edited root item");
        let region = ParseChangedRange {
            start_byte: edited.start_byte() + 1,
            end_byte: edited.end_byte() - 1,
            start_position: edited.start_position().into(),
            end_position: edited.end_position().into(),
        };
        let mut visited = Vec::new();

        let extracted = extract_root_children::<()>(
            "root.rs",
            source,
            &tree,
            ParsedExtractionScope::ChangedRegions(&[region]),
            |_, child| visited.push(child.byte_range()),
        );

        assert_eq!(
            extracted.disposition,
            ParsedExtractionDisposition::ChangedRegions
        );
        assert_eq!(extracted.metrics.visited_top_level_nodes, 1);
        assert_eq!(
            extracted.metrics.visited_bytes,
            edited.end_byte() - edited.start_byte()
        );
        assert_eq!(visited, vec![edited.byte_range()]);
        assert_eq!(extracted.result.nodes.len(), 1);
        assert_eq!(extracted.result.nodes[0].kind, NodeKind::File);
    }

    #[test]
    fn extract_root_children_emits_only_the_root_for_a_blank_document() {
        let source = "\n";
        let tree = parse("rust", source);

        let extracted = extract_root_children::<()>(
            "root.rs",
            source,
            &tree,
            ParsedExtractionScope::FullDocument,
            |_, _| {},
        );

        assert_eq!(
            extracted.disposition,
            ParsedExtractionDisposition::FullDocument
        );
        assert_eq!(extracted.metrics.visited_top_level_nodes, 0);
        assert_eq!(extracted.metrics.visited_bytes, 0);
        assert_eq!(extracted.result.nodes.len(), 1);
        assert_eq!(extracted.result.nodes[0].kind, NodeKind::File);
        assert_eq!(extracted.result.nodes[0].end_line, 0);
    }

    #[test]
    fn file_end_line_matches_the_lines_convention_for_every_line_ending_shape() {
        let keys = linked_grammar_keys();
        assert!(
            !keys.is_empty() || ts_provider::try_language("rust").is_err(),
            "a build with a grammar bundle must exercise at least one grammar"
        );
        for key in keys {
            for source in LINE_ENDING_SHAPES {
                let tree = parse(key, source);
                assert_eq!(
                    file_end_line(source, &tree),
                    unparsed_file_end_line(source),
                    "{key}: {source:?}"
                );
            }
        }
    }

    /// The tree-derived value must equal the source scan for every checked-in
    /// extraction fixture, through the grammar its extractor really selects,
    /// and the root must end at EOF so no trailing bytes are ever rescanned.
    /// Composite adapters are checked against both the real source and the
    /// mask their retained tree was parsed from.
    #[test]
    fn file_end_line_matches_the_lines_convention_for_every_checked_in_fixture() {
        let registry = LanguageRegistry::new();
        let mut checked = Vec::new();
        for directory in ["../../tests/fixtures", "fixtures"] {
            let mut entries = std::fs::read_dir(Path::new(directory))
                .unwrap_or_else(|error| panic!("{directory}: {error}"))
                .map(|entry| entry.expect("fixture entry").path())
                .filter(|path| path.is_file())
                .collect::<Vec<_>>();
            entries.sort();
            for path in entries {
                let name = path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .expect("fixture file name");
                let Some(extractor) = registry.extractor_for_file(name) else {
                    continue;
                };
                let key = extractor.retained_grammar_key(name);
                if ts_provider::try_language(&key).is_err() {
                    continue;
                }
                let source = std::fs::read_to_string(&path).expect("read fixture");
                let mask = extractor.prepare_parse_source(&source);
                let tree = parse(&key, &mask);
                let expected = unparsed_file_end_line(&source);
                assert_eq!(
                    tree.root_node().end_byte(),
                    source.len(),
                    "{name}: the {key} root must end at EOF"
                );
                assert_eq!(file_end_line(&source, &tree), expected, "{name}");
                assert_eq!(file_end_line(&mask, &tree), expected, "{name} (mask)");
                checked.push(name.to_owned());
            }
        }
        assert!(
            !checked.is_empty() || ts_provider::try_language("rust").is_err(),
            "a build with a grammar bundle must exercise the fixtures"
        );
    }
}
