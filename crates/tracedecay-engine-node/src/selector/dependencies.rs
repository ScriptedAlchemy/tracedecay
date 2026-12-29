//! Borrow sealed import evidence and translate Blood's selected slots back
//! to source spans and names for the public graph.
use std::collections::HashMap;

use napi::Result;
use tracedecay_code_index::ImportNamespaceV1;

use super::Render;
use crate::declarations::Anchor;
use crate::traversal::{Evidence, Graph, ImportFact, Node};
use crate::{Control, blood, facts, native_error};

#[repr(C)]
struct Dependency {
    source: u64,
    target: u64,
    module: bool,
    forwards: bool,
}

unsafe extern "C" {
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

impl<'a> Render<'a, '_> {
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
        graph.join_imports(&mut rows, modules, self.control)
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
