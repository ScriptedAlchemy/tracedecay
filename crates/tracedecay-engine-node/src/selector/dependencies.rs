//! Borrow sealed import evidence and translate Blood's selected slots back
//! to source spans and names for the public graph.
use napi::Result;
use tracedecay_code_index::ImportNamespaceV1;

use super::Render;
use crate::facts;
use crate::traversal::{Graph, ImportFact};

impl<'a> Render<'a, '_> {
    pub(super) fn add_imports(&mut self, graph: &mut Graph<'a>, modules: bool) -> Result<()> {
        let index = self.index;
        let imports = index.sealed.imports();
        if imports.is_empty() {
            return Ok(());
        }
        let file_slot = |path: &str| {
            index
                .file(path)
                .filter(|&id| index.admitted_file(id))
                .map_or(0, |id| id + 1)
        };
        let mut rows = Vec::with_capacity(imports.len());
        for import in facts::imports(index, self.prepared, true, self.control)? {
            let import = import?;
            self.result.unresolved_imports |= import.target_path.is_none();
            let row = import.row;
            rows.push(ImportFact {
                source: file_slot(&row.logical_path),
                file: import.target_path.map_or(0, file_slot),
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
}
