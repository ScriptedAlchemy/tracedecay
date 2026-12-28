//! Borrow sealed import evidence and translate Blood's selected slots back
//! to source spans and names for the public graph.
use std::collections::HashMap;

use napi::Result;
use tracedecay_code_index::ImportNamespaceV1;

use super::Render;
use crate::declarations::Anchor;
use crate::traversal::{Edge, Evidence, Graph, Node};
use crate::{Control, blood, facts, native_error};

#[repr(C)]
#[derive(Default)]
struct ImportFact {
    source: usize,
    file: usize,
    symbol: usize,
    start: u64,
    units: usize,
    module_units: usize,
    statement: bool,
    public_binding: bool,
    type_only: bool,
    binding: bool,
    module: bool,
    forwards: bool,
    show_module: bool,
}

#[repr(C)]
struct Dependency {
    source: u64,
    target: u64,
    module: bool,
    forwards: bool,
}

unsafe extern "C" {
    fn td_join_imports(
        rows: *mut ImportFact,
        len: usize,
        anchors: *const Anchor,
        symbols: usize,
        modules: bool,
        context: u64,
        check: u64,
    ) -> bool;
    fn td_dependency_order(
        seed: u64,
        rows: *const Dependency,
        len: usize,
        anchors: *const Anchor,
        symbols: usize,
        ids: *mut usize,
        count: usize,
        context: u64,
        check: u64,
    ) -> usize;
}

impl<'a> Render<'a> {
    pub(super) fn add_imports(&mut self, graph: &mut Graph<'a>, modules: bool) -> Result<()> {
        let index = self.index;
        let imports = index.sealed.imports();
        if imports.is_empty() {
            return Ok(());
        }
        let files = index
            .sealed
            .snapshot()
            .files
            .iter()
            .enumerate()
            .filter(|(id, _)| index.admitted_file(*id))
            .map(|(id, row)| (row.logical_path.as_str(), id + 1))
            .collect::<HashMap<_, _>>();
        let mut rows = Vec::with_capacity(imports.len());
        for import in facts::imports(index, self.prepared, true, self.control)? {
            let import = import?;
            self.result.unresolved_imports |= import.target_path.is_none();
            let row = import.row;
            rows.push(ImportFact {
                source: files.get(row.logical_path.as_str()).copied().unwrap_or(0),
                file: import
                    .target_path
                    .and_then(|path| files.get(path))
                    .copied()
                    .unwrap_or(0),
                symbol: import
                    .target_symbol
                    .as_ref()
                    .and_then(|id| index.ordinal(id))
                    .map_or(0, |id| id + 1),
                start: import.statement.map_or(0, |span| span.start_byte),
                units: row
                    .imported_name
                    .as_deref()
                    .map_or(0, |name| name.encode_utf16().count()),
                module_units: row.module_specifier.encode_utf16().count(),
                statement: import.statement.is_some(),
                public_binding: row.is_public,
                type_only: row.namespace == ImportNamespaceV1::Type,
                ..ImportFact::default()
            });
        }
        let anchors = index.layout.anchor_slots();
        // SAFETY: the mutable rows are disjoint from retained generation data.
        let valid = blood::checked(unsafe {
            td_join_imports(
                rows.as_mut_ptr(),
                rows.len(),
                anchors.as_ptr(),
                anchors.len(),
                modules,
                self.control as *const Control as u64,
                blood::check_control as *const () as u64,
            )
        })?;
        self.control.checkpoint()?;
        if !valid {
            return Err(native_error("invalid import projection"));
        }
        for (fact, row) in rows.into_iter().zip(imports) {
            if fact.binding {
                graph.insert(Edge {
                    source: Node::File(fact.source - 1),
                    target: Node::Symbol(fact.symbol - 1),
                    evidence: Evidence::Import {
                        start: row.span.start_byte,
                        name: row.imported_name.as_deref(),
                        module: false,
                        forwards: fact.forwards,
                    },
                });
            }
            if fact.module {
                graph.insert(Edge {
                    source: Node::File(fact.source - 1),
                    target: Node::File(fact.file - 1),
                    evidence: Evidence::Import {
                        start: fact.start,
                        name: fact.show_module.then_some(row.module_specifier.as_str()),
                        module: true,
                        forwards: false,
                    },
                });
            }
        }
        Ok(())
    }

    pub(super) fn dependency_order(
        &self,
        graph: &Graph<'a>,
        seed: usize,
        mut ids: Vec<usize>,
    ) -> Result<Vec<usize>> {
        let rows = ids
            .iter()
            .map(|&id| {
                let edge = graph.edge(id);
                let (module, forwards) = match edge.evidence {
                    Evidence::Import {
                        module, forwards, ..
                    } => (module, forwards),
                    _ => (false, false),
                };
                Dependency {
                    source: edge.source.key(),
                    target: edge.target.key(),
                    module,
                    forwards,
                }
            })
            .collect::<Vec<_>>();
        let anchors = self.index.layout.anchor_slots();
        // SAFETY: the walk owns the writable permutation, separate from the evidence.
        let count = blood::checked(unsafe {
            td_dependency_order(
                Node::Symbol(seed).key(),
                rows.as_ptr(),
                rows.len(),
                anchors.as_ptr(),
                anchors.len(),
                ids.as_mut_ptr(),
                ids.len(),
                self.control as *const Control as u64,
                blood::check_control as *const () as u64,
            )
        })?;
        self.control.checkpoint()?;
        if count > ids.len() {
            return Err(native_error("invalid dependency projection"));
        }
        ids.truncate(count);
        Ok(ids)
    }
}
