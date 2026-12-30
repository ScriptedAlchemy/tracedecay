//! Module binding evidence in file order. Each string ends at an exclusive
//! byte offset in `words`, including empty fields and unused trailing fields.

use tracedecay_code_extraction::{ImportModuleKindV1, ImportNamespaceV1, ImportReexportScopeV1};

use super::resolution_view::{ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use crate::chunks::CodeIndexImportEvidenceV1;

pub(super) type Charge<'a> = dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), Error> + 'a;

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
