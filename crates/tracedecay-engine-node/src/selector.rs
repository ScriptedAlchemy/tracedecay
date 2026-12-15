//! Bounded project-code reads over the retained sealed generation.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::chunks::CodeIndexUnresolvedReferenceV1;
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_code_index::{is_test_file, is_test_marker};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, RelationEdgeKindV1, SnapshotFileDispositionV1, SourceSpan,
    SymbolOccurrenceId,
};

use crate::capture::{PreparedFile, SourceWindow};
use crate::facts::{self, File, Reference, Relation, Symbol};
use crate::{Control, native_error};

const MAX_TEST_OCCURRENCE_PAIRS: u64 = 256 * 1024;
const VISIT_LIMIT: usize = 2000;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Operation {
    Status,
    Symbols,
    Callers,
}

pub(crate) struct Query {
    pub operation: Operation,
    pub path: Option<String>,
    pub name: Option<String>,
    pub line: Option<u32>,
    pub limit: usize,
    pub depth: u32,
}

#[napi(object, object_from_js = false)]
#[derive(Clone)]
pub struct Summary {
    pub nodes: u32,
    pub edges: u32,
    pub files: u32,
    pub pending: u32,
    pub indexed_languages: Vec<String>,
    pub unverified: bool,
}

#[napi(object, object_from_js = false)]
pub struct Selection {
    pub summary: Summary,
    pub state: String,
    // Matched callers use symbols[0] as both the selection and the first node.
    // For ambiguous selections these rows are candidates only.
    pub symbols: Vec<Symbol>,
    pub files: Vec<File>,
    pub relations: Vec<Relation>,
    pub unresolved: Vec<Reference>,
    pub guessed_references: u32,
    pub has_guesses: bool,
    pub truncated: bool,
}

struct Source<'a> {
    bytes: &'a [u8],
    lines: Vec<usize>,
    window: Option<&'a SourceWindow>,
}

impl Source<'_> {
    fn contains(&self, span: SourceSpan) -> bool {
        self.window.is_none_or(|w| {
            span.end_byte <= u64::from(w.prefix_bytes)
                || (span.start_byte >= u64::from(w.sanitized_bytes - w.suffix_bytes)
                    && span.end_byte <= u64::from(w.sanitized_bytes))
        })
    }

    // A wholly unchanged source window has the same line and column in both
    // texts. The worker later converts its offsets against the checkout bytes.
    fn display(&self, row: &LineageSymbolRecordV1, span: SourceSpan) -> Option<Display> {
        let first = *self.lines.get(row.start_line as usize)?;
        let last = *self
            .lines
            .get((row.start_line + row.line_span).checked_sub(1)? as usize)?;
        let after_last = self
            .lines
            .get((row.start_line + row.line_span) as usize)
            .copied();
        let mut start = first.max(span.start_byte as usize);
        let mut end = after_last
            .unwrap_or(self.bytes.len())
            .min(span.end_byte as usize);
        let space = |byte| matches!(byte, b' ' | 9..=13);
        while start < end && space(*self.bytes.get(start)?) {
            start += 1;
        }
        while end > start && space(*self.bytes.get(end - 1)?) {
            end -= 1;
        }
        if start >= end
            || start
                >= *self
                    .lines
                    .get(row.start_line as usize + 1)
                    .unwrap_or(&usize::MAX)
            || end < last
            || after_last.is_some_and(|line| end >= line)
            || row.simple_name.encode_utf16().count() > 512
            || row.qualified_name.encode_utf16().count() > 2048
        {
            return None;
        }
        Some(Display::Site { start, after_last })
    }
}

// A sanitized span remains valid for facts and impact even when the checkout
// changed there. Only unchanged windows can participate in project selection.
enum Display {
    OutsideWindow,
    Unrenderable,
    Site {
        start: usize,
        after_last: Option<usize>,
    },
}

struct AnchoredSymbol {
    file: usize,
    span: SourceSpan,
    display: Display,
}

impl AnchoredSymbol {
    fn renderable(&self) -> bool {
        matches!(self.display, Display::Site { .. })
    }

    fn has_site(&self, span: SourceSpan) -> bool {
        let Display::Site { start, after_last } = self.display else {
            return false;
        };
        span.start_byte > self.span.start_byte
            && span.end_byte < self.span.end_byte
            && span.start_byte as usize > start
            && after_last.is_none_or(|end| (span.start_byte as usize) < end)
    }
}

pub(crate) struct GenerationIndex {
    // Keep file, symbol and reference ordinals with the generation they address.
    pub(crate) sealed: CodeIndexPublishedGenerationV1,
    // Only dense generations need conservative candidates in place of full attribution.
    pub(crate) limited_test_roots: Option<Vec<bool>>,
    files: Vec<(u32, bool)>,
    anchors: Vec<Option<AnchoredSymbol>>,
    bound: Vec<bool>,
    summary: Summary,
}

impl GenerationIndex {
    pub(crate) fn prepare(
        sealed: CodeIndexPublishedGenerationV1,
        prepared: &BTreeMap<String, PreparedFile>,
        control: &Control,
    ) -> Result<Self> {
        let snapshot = &sealed.snapshot().files;
        if snapshot.len() != prepared.len() {
            return Err(native_error(
                "sealed file count differs from the prepared roster",
            ));
        }
        let mut paths = HashMap::new();
        let mut sources = Vec::with_capacity(snapshot.len());
        let mut files = Vec::with_capacity(snapshot.len());
        let mut indexed_languages = BTreeSet::new();
        let mut unverified = false;
        let mut present = 0;
        for (index, row) in snapshot.iter().enumerate() {
            control.checkpoint()?;
            let view = prepared
                .get(&row.logical_path)
                .filter(|view| &view.file == row)
                .ok_or_else(|| native_error("sealed file differs from the prepared roster"))?;
            let mut source = None;
            if row.disposition == SnapshotFileDispositionV1::Present {
                present += 1;
                let language = row
                    .language
                    .as_ref()
                    .ok_or_else(|| native_error("missing file language"))?;
                indexed_languages.insert(language.to_string());
                paths.insert(
                    &row.file_occurrence_id,
                    (index, is_test_file(&row.logical_path)),
                );
                unverified |= !view.unchanged;
                let window = view.window.as_ref();
                if view.unchanged || window.is_some() {
                    let bytes = view
                        .captured
                        .as_ref()
                        .ok_or_else(|| native_error("missing captured source"))?
                        .sanitized_bytes
                        .as_ref();
                    let mut lines = vec![0];
                    lines.extend(
                        bytes
                            .iter()
                            .enumerate()
                            .filter_map(|(i, b)| (*b == b'\n').then_some(i + 1)),
                    );
                    source = Some(Source {
                        bytes,
                        lines,
                        window,
                    });
                }
            }
            files.push((view.rank, source.is_some()));
            sources.push(source);
        }
        let mut spans = HashMap::new();
        let mut roots = HashSet::new();
        for chunk in sealed.chunks().chunks() {
            control.checkpoint()?;
            let anchor = &chunk.anchor;
            if let Some(id) = &anchor.symbol_occurrence_id {
                let &(file, test_file) = paths
                    .get(&anchor.file_occurrence_id)
                    .ok_or_else(|| native_error("missing sealed file"))?;
                if test_file {
                    roots.insert(id);
                }
                let (_, span) = spans.entry(id).or_insert((file, anchor.source_span));
                span.start_byte = span.start_byte.min(anchor.source_span.start_byte);
                span.end_byte = span.end_byte.max(anchor.source_span.end_byte);
            }
        }
        let symbols = &sealed.symbols().symbols;
        let mut anchors = Vec::with_capacity(symbols.len());
        let mut markers = HashSet::new();
        for symbol in symbols {
            control.checkpoint()?;
            if is_test_marker(symbol) {
                markers.insert(&symbol.occurrence);
            }
            anchors.push(spans.get(&symbol.occurrence).map(|&(file, span)| {
                let display = match &sources[file] {
                    Some(source) if source.contains(span) => source
                        .display(symbol, span)
                        .unwrap_or(Display::Unrenderable),
                    _ => Display::OutsideWindow,
                };
                AnchoredSymbol {
                    file,
                    span,
                    display,
                }
            }));
        }
        // Release per-line source offsets before allocating the edge index.
        drop(sources);
        drop(spans);
        drop(paths);
        let mut bound_keys = HashSet::new();
        for edge in sealed.edges() {
            control.checkpoint()?;
            bound_keys.insert((&edge.from_occurrence, edge.kind, edge.evidence_span));
            if edge.kind == RelationEdgeKindV1::Annotates && markers.contains(&edge.from_occurrence)
            {
                roots.insert(&edge.to_occurrence);
            }
        }
        let mut pending = 0;
        let mut bound = Vec::new();
        for (_, row) in sealed.unresolved_references() {
            control.checkpoint()?;
            let is_bound =
                bound_keys.contains(&(&row.from_occurrence, row.kind, row.evidence_span));
            pending += u32::from(!is_bound);
            bound.push(is_bound);
        }
        drop(bound_keys);
        // Each root may reach every symbol. Budget and report the same candidates.
        let pairs = (roots.len() as u64).saturating_mul(symbols.len() as u64);
        let limited_test_roots = if pairs > MAX_TEST_OCCURRENCE_PAIRS {
            let mut flags = Vec::with_capacity(symbols.len());
            for symbol in symbols {
                control.checkpoint()?;
                flags.push(roots.contains(&symbol.occurrence));
            }
            Some(flags)
        } else {
            None
        };
        let summary = Summary {
            nodes: u32::try_from(symbols.len()).map_err(native_error)?,
            edges: u32::try_from(sealed.edges().len()).map_err(native_error)?,
            files: present,
            pending,
            indexed_languages: indexed_languages.into_iter().collect(),
            unverified,
        };
        Ok(Self {
            limited_test_roots,
            sealed,
            files,
            anchors,
            bound,
            summary,
        })
    }

    pub(crate) fn retained_bytes(&self) -> u64 {
        self.sealed.retained_bytes().saturating_add(
            (self.files.capacity() * std::mem::size_of::<(u32, bool)>()
                + self.anchors.capacity() * std::mem::size_of::<Option<AnchoredSymbol>>()
                + self.bound.capacity()
                + self.limited_test_roots.as_ref().map_or(0, Vec::capacity)
                + self.summary.indexed_languages.capacity() * std::mem::size_of::<String>()
                + self
                    .summary
                    .indexed_languages
                    .iter()
                    .map(String::capacity)
                    .sum::<usize>()) as u64,
        )
    }

    pub(crate) fn location(&self, index: usize) -> Option<(&str, SourceSpan)> {
        let anchor = self.anchors[index].as_ref()?;
        Some((
            &self.sealed.snapshot().files[anchor.file].logical_path,
            anchor.span,
        ))
    }

    fn selectable(&self, index: usize) -> Option<&AnchoredSymbol> {
        self.anchors[index]
            .as_ref()
            .filter(|anchor| !matches!(anchor.display, Display::OutsideWindow))
    }

    pub(crate) fn unbound<'a>(
        &'a self,
        control: &'a Control,
    ) -> impl Iterator<Item = Result<&'a CodeIndexUnresolvedReferenceV1>> {
        self.sealed
            .unresolved_references()
            .zip(&self.bound)
            .filter_map(move |((_, row), &bound)| {
                control
                    .checkpoint()
                    .map(|()| (!bound).then_some(row))
                    .transpose()
            })
    }

    pub(crate) fn ordinal(&self, id: &SymbolOccurrenceId) -> Option<usize> {
        self.sealed
            .symbols()
            .symbols
            .binary_search_by(|row| row.occurrence.cmp(id))
            .ok()
    }

    pub(crate) fn select(&self, query: &Query, control: &Control) -> Result<Selection> {
        let result = Selection {
            summary: self.summary.clone(),
            state: "unavailable".to_owned(),
            symbols: Vec::new(),
            files: Vec::new(),
            relations: Vec::new(),
            unresolved: Vec::new(),
            guessed_references: 0,
            has_guesses: false,
            truncated: false,
        };
        if query.operation == Operation::Status {
            return Ok(Selection {
                state: "not-required".to_owned(),
                ..result
            });
        }
        let sealed = &self.sealed;
        let files = &sealed.snapshot().files;
        let focus = query
            .path
            .as_ref()
            .and_then(|path| files.iter().position(|row| &row.logical_path == path));
        if !self.files.iter().any(|&(_, admitted)| admitted)
            || query.path.is_some() && !focus.is_some_and(|i| self.files[i].1)
        {
            return Ok(result);
        }
        let symbols = &sealed.symbols().symbols;
        let mut top = BTreeSet::new();
        let mut total = 0;
        for (index, row) in symbols.iter().enumerate() {
            control.checkpoint()?;
            let Some(anchor) = self.selectable(index) else {
                continue;
            };
            if matches!(
                row.kind.as_str(),
                "file" | "use" | "annotation_usage" | "include" | "decorator" | "export"
            ) || focus.is_some_and(|file| file != anchor.file)
                || query
                    .name
                    .as_ref()
                    .is_some_and(|name| row.simple_name != *name && row.qualified_name != *name)
                || query.line.is_some_and(|line| {
                    line <= row.start_line || line > row.start_line + row.line_span
                })
            {
                continue;
            }
            total += 1;
            top.insert((
                self.files[anchor.file].0,
                row.start_line,
                anchor.span.start_byte,
                index,
            ));
            if top.len() > query.limit {
                top.pop_last();
            }
        }
        let candidates = top.iter().map(|&(_, _, _, id)| id);
        let mut render = Render {
            index: self,
            limit: query.limit,
            result,
            ids: HashSet::new(),
            paths: HashSet::new(),
        };
        render.result.truncated = total > query.limit;
        if query.operation == Operation::Symbols {
            render.result.state = "not-required".to_owned();
            if let Some(file) = focus {
                render.add_file(file)?;
            }
            for id in candidates {
                render.add(id)?;
            }
        } else if total == 0 {
            render.result.state = "not-found".to_owned();
        } else {
            if candidates.clone().any(|id| {
                self.selectable(id)
                    .is_none_or(|anchor| !anchor.renderable())
            }) {
                return Ok(render.result);
            }
            for id in candidates {
                render.add(id)?;
            }
            if total == 1 {
                render.result.state = "matched".to_owned();
                let id = *render
                    .ids
                    .iter()
                    .next()
                    .ok_or_else(|| native_error("missing selected occurrence"))?;
                render.callers(id, query.depth, control)?;
            } else {
                render.result.state = "ambiguous".to_owned();
            }
        }
        Ok(render.result)
    }
}

struct Render<'a> {
    index: &'a GenerationIndex,
    limit: usize,
    result: Selection,
    ids: HashSet<usize>,
    paths: HashSet<usize>,
}

impl Render<'_> {
    fn add_file(&mut self, file: usize) -> Result<()> {
        if self.paths.insert(file) {
            self.result
                .files
                .push(facts::file(&self.index.sealed.snapshot().files[file])?);
        }
        Ok(())
    }

    fn add(&mut self, index: usize) -> Result<bool> {
        if self.ids.contains(&index) {
            return Ok(true);
        }
        let anchor = self
            .index
            .selectable(index)
            .ok_or_else(|| native_error("missing symbol anchor"))?;
        if self.ids.len() >= self.limit || !anchor.renderable() {
            self.result.truncated = true;
            return Ok(false);
        }
        let path = &self.index.sealed.snapshot().files[anchor.file].logical_path;
        let row = &self.index.sealed.symbols().symbols[index];
        let mut symbol = facts::symbol(row, path, anchor.span, false);
        symbol.signature = symbol
            .signature
            .filter(|value| value.encode_utf16().count() <= 2048);
        self.ids.insert(index);
        self.result.symbols.push(symbol);
        self.add_file(anchor.file)?;
        Ok(true)
    }

    fn connect(&mut self, source: usize, target: usize) -> Result<bool> {
        if self.result.relations.len() >= self.limit {
            self.result.truncated = true;
            return Ok(false);
        }
        Ok(self.add(source)? && self.add(target)?)
    }

    fn callers(&mut self, id: usize, depth: u32, control: &Control) -> Result<()> {
        let index = self.index;
        let sealed = &index.sealed;
        let mut incoming = HashMap::<usize, Vec<(usize, &CanonicalRelationEdgeV1)>>::new();
        for edge in sealed.edges() {
            control.checkpoint()?;
            if edge.kind != RelationEdgeKindV1::Calls
                || depth == 1 && edge.to_occurrence != sealed.symbols().symbols[id].occurrence
            {
                continue;
            }
            if let (Some(source), Some(target)) = (
                index.ordinal(&edge.from_occurrence),
                index.ordinal(&edge.to_occurrence),
            ) && index.selectable(source).is_some()
                && index.selectable(target).is_some()
            {
                incoming.entry(target).or_default().push((source, edge));
            }
        }
        let mut visited = HashSet::from([id]);
        let mut frontier = vec![id];
        'walk: for _ in 0..depth {
            let mut following = Vec::new();
            for target in frontier {
                let Some(mut edges) = incoming.remove(&target) else {
                    continue;
                };
                control.checkpoint()?;
                edges.sort_unstable_by_key(|&(source, edge)| {
                    self.index.anchors[source].as_ref().map(|anchor| {
                        let symbol = &sealed.symbols().symbols[source];
                        (
                            self.index.files[anchor.file].0,
                            sealed.snapshot().files[anchor.file].logical_path.as_str(),
                            edge.evidence_span,
                            anchor.span,
                            symbol.qualified_name.as_str(),
                            symbol.kind.as_str(),
                            edge.authority,
                        )
                    })
                });
                for (source, edge) in edges {
                    control.checkpoint()?;
                    if self.result.relations.len() == self.limit {
                        self.result.truncated = true;
                        break 'walk;
                    }
                    if self.connect(source, target)? {
                        self.result.relations.push(facts::relation(edge)?);
                    }
                    if visited.insert(source) {
                        if visited.len() > VISIT_LIMIT {
                            self.result.truncated = true;
                            break 'walk;
                        }
                        following.push(source);
                    }
                }
            }
            if following.is_empty() {
                break;
            }
            frontier = following;
        }
        self.references(id, control)
    }

    fn rust(&self, index: usize) -> bool {
        self.index.selectable(index).is_some_and(|anchor| {
            self.index.sealed.snapshot().files[anchor.file]
                .language
                .as_ref()
                .is_some_and(|lang| lang.as_str() == "rust")
        })
    }

    fn references(&mut self, id: usize, control: &Control) -> Result<()> {
        let index = self.index;
        let sealed = &index.sealed;
        let symbols = &sealed.symbols().symbols;
        let method = &symbols[id];
        let mut owner = None;
        if method.kind == "method" && self.rust(id) {
            let mut unique = true;
            for (i, row) in symbols.iter().enumerate() {
                control.checkpoint()?;
                if i != id
                    && index.selectable(i).is_some()
                    && row.kind == "method"
                    && row.simple_name == method.simple_name
                {
                    unique = false;
                    break;
                }
            }
            if unique {
                owner = method
                    .qualified_name
                    .rsplit("::")
                    .nth(1)
                    .and_then(receiver_name);
            }
        }
        let mut guesses = Vec::new();
        // The qualifier is only a name-based hint. Guessed calls never enter
        // the incoming edge list, even at depths greater than one.
        let method_suffix = format!(".{}", method.simple_name);
        let owner_suffix = owner.as_ref().map(|owner| format!("_{owner}"));
        let possible = |reference: &CodeIndexUnresolvedReferenceV1| {
            owner
                .as_ref()
                .zip(owner_suffix.as_ref())
                .is_some_and(|(owner, suffix)| {
                    reference.kind == RelationEdgeKindV1::Calls
                        && reference.reference_name.encode_utf16().count() <= 512
                        && reference
                            .reference_name
                            .strip_suffix(&method_suffix)
                            .is_some_and(|receiver| receiver == owner || receiver.ends_with(suffix))
                })
        };
        let is_guess = |row: &CodeIndexUnresolvedReferenceV1, source: usize, this: &Render<'_>| {
            possible(row)
                && this.rust(source)
                && this
                    .index
                    .selectable(source)
                    .is_some_and(|anchor| anchor.has_site(row.evidence_span))
        };
        if owner.is_some() {
            for row in index.unbound(control) {
                let row = row?;
                if let Some(source) = index.ordinal(&row.from_occurrence)
                    && is_guess(row, source, self)
                {
                    self.result.has_guesses = true;
                    if self.connect(source, id)? {
                        self.result.relations.push(Relation {
                            source: row.from_occurrence.to_string(),
                            target: method.occurrence.to_string(),
                            kind: row.kind.as_str().to_owned(),
                            authority: "heuristic_candidate".to_owned(),
                            start_byte: row.evidence_span.start_byte as u32,
                            end_byte: row.evidence_span.end_byte as u32,
                            name: Some(row.reference_name.clone()),
                        });
                    } else {
                        break;
                    }
                }
            }
        }
        let mut others = Vec::new();
        let mut other_count = 0;
        for row in index.unbound(control) {
            let row = row?;
            let Some(source) = index
                .ordinal(&row.from_occurrence)
                .filter(|source| self.ids.contains(source))
            else {
                continue;
            };
            if is_guess(row, source, self) {
                if guesses.len() == self.limit {
                    self.result.truncated = true;
                    break;
                }
                guesses.push(facts::reference(row));
            } else {
                // The previous renderer checks the limit before rejecting
                // rows with no usable token site.
                other_count += 1;
                if others.len() < self.limit {
                    let usable = row.reference_name.encode_utf16().count() <= 512
                        && index
                            .selectable(source)
                            .is_some_and(|anchor| anchor.has_site(row.evidence_span));
                    if usable {
                        others.push((other_count, row));
                    }
                }
            }
        }
        let remaining = self.limit - guesses.len();
        let used = others.len().min(remaining);
        if used == remaining
            && other_count
                > others
                    .iter()
                    .take(used)
                    .next_back()
                    .map_or(0, |entry| entry.0)
        {
            self.result.truncated = true;
        }
        self.result.guessed_references = guesses.len() as u32;
        guesses.extend(
            others
                .into_iter()
                .take(remaining)
                .map(|(_, row)| facts::reference(row)),
        );
        self.result.unresolved = guesses;
        Ok(())
    }
}

fn receiver_name(value: &str) -> Option<String> {
    let mut name = String::new();
    let mut previous: Option<char> = None;
    for ch in value.chars() {
        if ch.is_ascii_uppercase()
            && previous.is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        {
            name.push('_');
        }
        name.push(ch);
        previous = Some(ch);
    }
    let name = name.to_lowercase();
    (name.starts_with(|c: char| c.is_ascii_lowercase())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'))
    .then_some(name)
}
