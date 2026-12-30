//! Module binding evidence in file order. Each string ends at an exclusive
//! byte offset in `words`, including empty fields and unused trailing fields.

use tracedecay_code_extraction::{
    ImportModuleKindV1, ImportNamespaceV1, ImportReexportScopeV1, TypeScriptReceiverV1,
    TypeScriptTypeRowV1,
};

use super::resolution_view::{ResolutionFileV1, ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use crate::chunks::{
    CodeIndexImportEvidenceV1, is_module_constant, is_typescript_family, relation_target_mask,
    typescript_member_call_path,
};

pub(super) type Charge<'a> = dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), Error> + 'a;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum BindingRequest {
    Imports,
    References,
}

pub(super) fn checkpoint_at(
    index: usize,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    if index.is_multiple_of(64) {
        checkpoint(control)?;
    }
    Ok(())
}

#[repr(C)]
pub(super) struct BindingFact {
    pub(super) tag: u64,
    pub(super) a: u64,
    pub(super) b: u64,
    pub(super) c: u64,
    pub(super) d: u64,
    pub(super) x: u64,
    pub(super) y: u64,
    pub(super) z: u64,
}

pub(super) fn push_fact(
    words: &mut Vec<u8>,
    facts: &mut Vec<BindingFact>,
    tag: u64,
    fields: [&str; 4],
    [x, y, z]: [u64; 3],
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    checkpoint_at(facts.len(), control)?;
    reserve_resolution_vec(facts, 1, charge)?;
    let mut ends = [0; 4];
    for (end, field) in ends.iter_mut().zip(fields) {
        reserve_resolution_vec(words, field.len(), charge)?;
        words.extend_from_slice(field.as_bytes());
        *end = words.len() as u64;
    }
    let [a, b, c, d] = ends;
    facts.push(BindingFact {
        tag,
        a,
        b,
        c,
        d,
        x,
        y,
        z,
    });
    Ok(())
}

pub(super) fn pack_import(
    row: &CodeIndexImportEvidenceV1,
    emit: bool,
    push: &mut impl FnMut(u64, [&str; 4], [u64; 3]) -> Result<(), Error>,
) -> Result<(), Error> {
    let local = row.local_name.as_deref();
    let imported = row.imported_name.as_deref();
    let (scope, module) = match row.reexport_scope.as_ref() {
        None => (0, ""),
        Some(ImportReexportScopeV1::Crate) => (1, ""),
        Some(ImportReexportScopeV1::SelfModule) => (2, ""),
        Some(ImportReexportScopeV1::Super) => (3, ""),
        Some(ImportReexportScopeV1::Module(module)) => (4, module.as_str()),
    };
    let flags = u64::from(local.is_some())
        | (u64::from(imported.is_some()) << 1)
        | (u64::from(row.is_public) << 2)
        | (u64::from(row.is_glob) << 3)
        | (u64::from(row.module_kind == ImportModuleKindV1::ProjectRelative) << 4)
        | (u64::from(emit) << 5);
    let space = match row.namespace {
        ImportNamespaceV1::Value => 0,
        ImportNamespaceV1::Type => 1,
        ImportNamespaceV1::SideEffect => 2,
    };
    push(
        2,
        [
            local.unwrap_or(""),
            imported.unwrap_or(""),
            &row.module_specifier,
            module,
        ],
        [flags, space, scope],
    )
}

pub(super) fn pack_typescript_facts<T: ResolutionFileV1>(
    files: &[T],
    request: BindingRequest,
    keys: &[(&str, &str)],
    words: &mut Vec<u8>,
    facts: &mut Vec<BindingFact>,
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    let query = |path: &str, specifier: &str| {
        keys.binary_search(&(path, specifier))
            .map(|index| index as u64)
            .map_err(|_| {
                Error::Contract(format!(
                    "missing TypeScript module query for {path:?}, {specifier:?}"
                ))
            })
    };
    let mut push = |tag, fields: [&str; 4], numbers| {
        push_fact(words, facts, tag, fields, numbers, charge, control)
    };
    for (index, file) in files.iter().enumerate() {
        checkpoint_at(index, control)?;
        if !is_typescript_family(file.language()) {
            continue;
        }
        let path = file.logical_path();
        let rows = file.binding()?;
        push(0, [path, "", "", ""], [index as u64, 0, 0])?;
        for symbol in rows.symbols() {
            push(
                1,
                [
                    symbol.occurrence.as_str(),
                    &symbol.simple_name,
                    &symbol.qualified_name,
                    &symbol.kind,
                ],
                [
                    relation_target_mask(&symbol.kind),
                    u64::from(is_module_constant(&symbol.kind, &symbol.qualified_name)),
                    u64::from(symbol.is_async),
                ],
            )?;
        }
        for binding in rows.imports() {
            let local = binding.local_name.as_deref();
            let imported = binding.imported_name.as_deref();
            let flags = u64::from(local.is_some())
                | (u64::from(imported.is_some()) << 1)
                | (u64::from(binding.is_public) << 2)
                | (u64::from(binding.is_glob) << 3)
                // The reference pass needs the import table but no per-import answers.
                | (u64::from(request == BindingRequest::Imports) << 4);
            let space = match binding.namespace {
                ImportNamespaceV1::Value => 0,
                ImportNamespaceV1::Type => 1,
                ImportNamespaceV1::SideEffect => 2,
            };
            let query_index = query(&binding.logical_path, &binding.module_specifier)?;
            push(
                2,
                [local.unwrap_or(""), imported.unwrap_or(""), "", ""],
                [query_index, flags, space],
            )?;
        }
        if request == BindingRequest::Imports {
            continue;
        }
        for row in rows.typescript_types() {
            let occurrence = row.occurrence.as_str();
            match &row.row {
                TypeScriptTypeRowV1::ReceiverCall { span, receiver } => {
                    let (tag, name, query_index) = match receiver {
                        TypeScriptReceiverV1::Named { name, constructor } => {
                            (if *constructor { 3 } else { 4 }, name, 0)
                        }
                        TypeScriptReceiverV1::AwaitedFactory { name } => (5, name, 0),
                        TypeScriptReceiverV1::ModuleExport {
                            module_specifier,
                            imported_name,
                        } => (6, imported_name, query(path, module_specifier)?),
                    };
                    push(
                        tag,
                        [occurrence, name, "", ""],
                        [span.start_byte, span.end_byte, query_index],
                    )?;
                }
                TypeScriptTypeRowV1::CallableReturn { name, promise } => {
                    push(7, [occurrence, name, "", ""], [u64::from(*promise), 0, 0])?;
                }
                TypeScriptTypeRowV1::InstanceMethod => {
                    push(8, [occurrence, "", "", ""], [0; 3])?;
                }
            }
        }
        for reference in rows.unresolved_references() {
            let name = reference.reference_name.as_str();
            let member = typescript_member_call_path(name).is_some();
            let kind = reference.kind as u64 | (u64::from(member) << 8);
            let span = reference.evidence_span;
            push(
                9,
                [reference.from_occurrence.as_str(), name, "", ""],
                [span.start_byte, span.end_byte, kind],
            )?;
        }
    }
    Ok(())
}
/// `(parent directory, file name)` of a project-relative path; the root's
/// parent is `""`.
pub(super) fn split_parent(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

/// Languages whose calls bind through this index.
pub(super) fn is_module_import_language(language: &str) -> bool {
    matches!(language, "python" | "go" | "java" | "ruby")
}

#[cfg(test)]
mod tests {
    use super::split_parent;

    #[test]
    fn split_parent_treats_root_files_as_children_of_the_empty_directory() {
        assert_eq!(split_parent("package.json"), ("", "package.json"));
        assert_eq!(split_parent("a/b/c.ts"), ("a/b", "c.ts"));
    }
}
