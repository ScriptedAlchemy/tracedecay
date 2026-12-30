//! Follow TypeScript imports, namespace members and reexports to their
//! defining symbols. Blood resolves module specifiers over the sealed files.
//! A missing project target leaves a coverage gap. External dependencies
//! contribute no project edges.

use std::collections::HashSet;
use std::sync::Arc;

use super::CodeIndexProductionErrorV1;
use super::resolution_view::{ResolutionFileFactsV1, ResolutionFileV1, SymbolsByNameV1};
use super::typescript_modules::{ModuleTargetV1, TypeScriptModuleIndexV1};
use crate::chunks::{
    CodeIndexImportEvidenceV1, is_module_constant, relation_target_kind_is_compatible,
};
use crate::lineage::LineageSymbolRecordV1;
use tracedecay_code_extraction::ImportNamespaceV1;
use tracedecay_domain::RelationEdgeKindV1;

/// Deepest `export … from` chain followed before a barrel cycle or an
/// unusually deep forwarding tree is treated as unresolved.
const MAX_REEXPORT_DEPTH: usize = 16;

/// One resolved import binding.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum ImportBindingOutcomeV1 {
    /// The exact defining symbol.
    Bound(usize, Arc<LineageSymbolRecordV1>),
    /// The specifier names a dependency outside the indexed project.
    External,
    /// The specifier names project code the seal cannot reach or that does
    /// not define the imported name; the call site is a disclosed gap.
    Unresolved,
    /// A member call on an imported value (an object or class), not on a
    /// module namespace; module resolution makes no claim about it.
    ValueMember,
}

/// What an exported name denotes when a member is read from it.
enum NamespaceTargetV1 {
    /// A module namespace (`import * as`, `export * as`).
    Module(usize),
    External,
    /// No namespace by that name.
    Missing,
}

impl TypeScriptModuleIndexV1 {
    /// The defining symbol behind `imported_name` in the module `binding`
    /// names, following `export … from` chains.
    pub(super) fn resolve_import_binding<'a, T>(
        &self,
        files: &'a [T],
        by_simple_name: &'a dyn SymbolsByNameV1,
        binding: &CodeIndexImportEvidenceV1,
        kind: RelationEdgeKindV1,
    ) -> Result<ImportBindingOutcomeV1, CodeIndexProductionErrorV1>
    where
        T: ResolutionFileV1,
    {
        let Some(imported_name) = binding.imported_name.as_deref() else {
            return Ok(ImportBindingOutcomeV1::Unresolved);
        };
        self.resolve_import_name(
            files,
            by_simple_name,
            &binding.logical_path,
            &binding.module_specifier,
            imported_name,
            kind,
        )
    }

    pub(super) fn resolve_import_name<T: ResolutionFileV1>(
        &self,
        files: &[T],
        by_simple_name: &dyn SymbolsByNameV1,
        logical_path: &str,
        module_specifier: &str,
        imported_name: &str,
        kind: RelationEdgeKindV1,
    ) -> Result<ImportBindingOutcomeV1, CodeIndexProductionErrorV1> {
        let target = match self.resolve_specifier(logical_path, module_specifier)? {
            ModuleTargetV1::File(index) => index,
            ModuleTargetV1::External => return Ok(ImportBindingOutcomeV1::External),
            ModuleTargetV1::Unresolved => return Ok(ImportBindingOutcomeV1::Unresolved),
        };
        self.exported_symbol(files, by_simple_name, target, imported_name, kind)
    }

    /// The defining symbol behind a member call through an imported module
    /// namespace: `ns.f()` for `import * as ns`, `ns.sub.f()` through
    /// `export * as sub`, and `sub.f()` for `import { sub }` of such a
    /// namespace. `members` is the dotted path after the import's local name.
    pub(super) fn resolve_member_call<'a, T>(
        &self,
        files: &'a [T],
        by_simple_name: &'a dyn SymbolsByNameV1,
        binding: &CodeIndexImportEvidenceV1,
        members: &str,
        kind: RelationEdgeKindV1,
    ) -> Result<ImportBindingOutcomeV1, CodeIndexProductionErrorV1>
    where
        T: ResolutionFileV1,
    {
        let Some(imported_name) = binding.imported_name.as_deref() else {
            return Ok(ImportBindingOutcomeV1::Unresolved);
        };
        let mut module =
            match self.resolve_specifier(&binding.logical_path, &binding.module_specifier)? {
                ModuleTargetV1::File(index) => index,
                ModuleTargetV1::External => return Ok(ImportBindingOutcomeV1::External),
                ModuleTargetV1::Unresolved => return Ok(ImportBindingOutcomeV1::Unresolved),
            };
        let (namespaces, member) = members.rsplit_once('.').unwrap_or(("", members));
        let namespaces = (imported_name != "*")
            .then_some(imported_name)
            .into_iter()
            .chain(namespaces.split('.').filter(|segment| !segment.is_empty()));
        for namespace in namespaces {
            let mut visited = HashSet::new();
            module = match self.namespace_export(
                files,
                by_simple_name,
                module,
                namespace,
                &mut visited,
                0,
            )? {
                NamespaceTargetV1::Module(next) => next,
                NamespaceTargetV1::External => return Ok(ImportBindingOutcomeV1::External),
                // `Uses` admits every symbol kind: any binding by that name is
                // a value whose members module resolution cannot see.
                NamespaceTargetV1::Missing => {
                    return Ok(
                        match self.exported_symbol(
                            files,
                            by_simple_name,
                            module,
                            namespace,
                            RelationEdgeKindV1::Uses,
                        )? {
                            ImportBindingOutcomeV1::Bound(..) => {
                                ImportBindingOutcomeV1::ValueMember
                            }
                            _ => ImportBindingOutcomeV1::Unresolved,
                        },
                    );
                }
            };
        }
        self.exported_symbol(files, by_simple_name, module, member, kind)
    }

    fn exported_symbol<'a, T>(
        &self,
        files: &'a [T],
        by_simple_name: &'a dyn SymbolsByNameV1,
        module: usize,
        name: &str,
        kind: RelationEdgeKindV1,
    ) -> Result<ImportBindingOutcomeV1, CodeIndexProductionErrorV1>
    where
        T: ResolutionFileV1,
    {
        let mut found = Vec::new();
        self.collect_exported_symbols(
            files,
            by_simple_name,
            module,
            name,
            kind,
            &mut HashSet::new(),
            0,
            &mut found,
        )?;
        found.sort_by_key(|(index, symbol)| (*index, symbol.occurrence.clone()));
        found.dedup_by(|left, right| left.1.occurrence == right.1.occurrence);
        Ok(match found.as_slice() {
            [(index, symbol)] => ImportBindingOutcomeV1::Bound(*index, Arc::clone(symbol)),
            _ => ImportBindingOutcomeV1::Unresolved,
        })
    }

    /// The module namespace `name` denotes as an export of `file_index`, with
    /// the precedence [`Self::collect_exported_symbols`] applies: an export
    /// clause, then a declaration (never a namespace), then `export *`.
    fn namespace_export<T>(
        &self,
        files: &[T],
        by_simple_name: &dyn SymbolsByNameV1,
        file_index: usize,
        name: &str,
        visited: &mut HashSet<(usize, String)>,
        depth: usize,
    ) -> Result<NamespaceTargetV1, CodeIndexProductionErrorV1>
    where
        T: ResolutionFileV1,
    {
        if depth > MAX_REEXPORT_DEPTH || !visited.insert((file_index, name.to_owned())) {
            return Ok(NamespaceTargetV1::Missing);
        }
        let file = files[file_index].binding()?;
        let public = || file.imports().iter().filter(|row| row.is_public);
        let mut forwarding = public()
            .filter(|row| !row.is_glob && row.local_name.as_deref() == Some(name))
            .collect::<Vec<_>>();
        if forwarding.is_empty() {
            if !defined_symbols(by_simple_name, file_index, name, RelationEdgeKindV1::Uses)?
                .is_empty()
            {
                return Ok(NamespaceTargetV1::Missing);
            }
            if name != "default" {
                forwarding.extend(public().filter(|row| row.is_glob));
            }
        }
        // A project namespace wins over an `export *` of an external package
        // that may or may not export the same name.
        let mut external = false;
        for binding in forwarding {
            let forwarded = if binding.is_glob {
                name
            } else {
                match binding.imported_name.as_deref() {
                    Some(imported) => imported,
                    None => continue,
                }
            };
            let resolved =
                match self.resolve_specifier(&binding.logical_path, &binding.module_specifier)? {
                    ModuleTargetV1::File(next) if forwarded == "*" && !binding.is_glob => {
                        NamespaceTargetV1::Module(next)
                    }
                    ModuleTargetV1::File(next) if next == file_index => self.local_namespace(
                        files,
                        by_simple_name,
                        file_index,
                        forwarded,
                        visited,
                        depth + 1,
                    )?,
                    ModuleTargetV1::File(next) => self.namespace_export(
                        files,
                        by_simple_name,
                        next,
                        forwarded,
                        visited,
                        depth + 1,
                    )?,
                    ModuleTargetV1::External => NamespaceTargetV1::External,
                    ModuleTargetV1::Unresolved => NamespaceTargetV1::Missing,
                };
            match resolved {
                NamespaceTargetV1::Module(_) => return Ok(resolved),
                NamespaceTargetV1::External => external = true,
                NamespaceTargetV1::Missing => {}
            }
        }
        Ok(if external {
            NamespaceTargetV1::External
        } else {
            NamespaceTargetV1::Missing
        })
    }

    /// The module namespace a same-module export clause forwards: the module
    /// a local `import * as name` names, or a namespace another module
    /// exports under the name a local import binds.
    fn local_namespace<T>(
        &self,
        files: &[T],
        by_simple_name: &dyn SymbolsByNameV1,
        file_index: usize,
        name: &str,
        visited: &mut HashSet<(usize, String)>,
        depth: usize,
    ) -> Result<NamespaceTargetV1, CodeIndexProductionErrorV1>
    where
        T: ResolutionFileV1,
    {
        let Some(binding) =
            unique_local_import(files[file_index].binding()?, name, RelationEdgeKindV1::Uses)
        else {
            return Ok(NamespaceTargetV1::Missing);
        };
        let Some(imported) = binding.imported_name.as_deref() else {
            return Ok(NamespaceTargetV1::Missing);
        };
        Ok(
            match self.resolve_specifier(&binding.logical_path, &binding.module_specifier)? {
                ModuleTargetV1::File(next) if imported == "*" => NamespaceTargetV1::Module(next),
                ModuleTargetV1::File(next) => {
                    self.namespace_export(files, by_simple_name, next, imported, visited, depth)?
                }
                ModuleTargetV1::External => NamespaceTargetV1::External,
                ModuleTargetV1::Unresolved => NamespaceTargetV1::Missing,
            },
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_exported_symbols<'a, T>(
        &self,
        files: &'a [T],
        by_simple_name: &'a dyn SymbolsByNameV1,
        file_index: usize,
        name: &str,
        kind: RelationEdgeKindV1,
        visited: &mut HashSet<(usize, String)>,
        depth: usize,
        found: &mut Vec<(usize, Arc<LineageSymbolRecordV1>)>,
    ) -> Result<(), CodeIndexProductionErrorV1>
    where
        T: ResolutionFileV1,
    {
        if depth > MAX_REEXPORT_DEPTH || !visited.insert((file_index, name.to_owned())) {
            return Ok(());
        }
        let file = files[file_index].binding()?;
        let public = || file.imports().iter().filter(|row| row.is_public);
        // An export clause naming `name` is the export itself; a same-named
        // declaration beside `export { a as name }` is a different binding.
        // Either one shadows whatever `export *` forwards, and `export *`
        // never forwards `default`.
        let mut forwarding = public()
            .filter(|row| !row.is_glob && row.local_name.as_deref() == Some(name))
            .collect::<Vec<_>>();
        if forwarding.is_empty() {
            let defined = defined_symbols(by_simple_name, file_index, name, kind)?;
            if !defined.is_empty() {
                found.extend(defined);
                return Ok(());
            }
            if name != "default" {
                forwarding.extend(public().filter(|row| row.is_glob));
            }
        }
        for binding in forwarding {
            let forwarded = if binding.is_glob {
                Some(name)
            } else {
                binding
                    .imported_name
                    .as_deref()
                    .filter(|imported| *imported != "*")
            };
            let Some(forwarded) = forwarded else {
                continue;
            };
            let ModuleTargetV1::File(next) =
                self.resolve_specifier(&binding.logical_path, &binding.module_specifier)?
            else {
                continue;
            };
            if next == file_index {
                self.collect_local_binding(
                    files,
                    by_simple_name,
                    file_index,
                    forwarded,
                    kind,
                    visited,
                    depth + 1,
                    found,
                )?;
            } else {
                self.collect_exported_symbols(
                    files,
                    by_simple_name,
                    next,
                    forwarded,
                    kind,
                    visited,
                    depth + 1,
                    found,
                )?;
            }
        }
        Ok(())
    }

    /// The module-scope binding `name` a same-module export clause forwards:
    /// a declaration in this file, or the module a local import names.
    #[allow(clippy::too_many_arguments)]
    fn collect_local_binding<'a, T>(
        &self,
        files: &'a [T],
        by_simple_name: &'a dyn SymbolsByNameV1,
        file_index: usize,
        name: &str,
        kind: RelationEdgeKindV1,
        visited: &mut HashSet<(usize, String)>,
        depth: usize,
        found: &mut Vec<(usize, Arc<LineageSymbolRecordV1>)>,
    ) -> Result<(), CodeIndexProductionErrorV1>
    where
        T: ResolutionFileV1,
    {
        let defined = defined_symbols(by_simple_name, file_index, name, kind)?;
        if !defined.is_empty() {
            found.extend(defined);
            return Ok(());
        }
        let Some(binding) = unique_local_import(files[file_index].binding()?, name, kind) else {
            return Ok(());
        };
        let Some(imported) = binding
            .imported_name
            .as_deref()
            .filter(|imported| *imported != "*")
        else {
            return Ok(());
        };
        if let ModuleTargetV1::File(next) =
            self.resolve_specifier(&binding.logical_path, &binding.module_specifier)?
        {
            self.collect_exported_symbols(
                files,
                by_simple_name,
                next,
                imported,
                kind,
                visited,
                depth,
                found,
            )?;
        }
        Ok(())
    }
}

fn defined_symbols(
    by_simple_name: &dyn SymbolsByNameV1,
    file_index: usize,
    name: &str,
    kind: RelationEdgeKindV1,
) -> Result<Vec<(usize, Arc<LineageSymbolRecordV1>)>, CodeIndexProductionErrorV1> {
    Ok(by_simple_name
        .get(name)?
        .into_iter()
        .flatten()
        .filter(|(index, symbol)| {
            *index == file_index
                && (relation_target_kind_is_compatible(kind, &symbol.kind)
                    || kind == RelationEdgeKindV1::Calls
                        && is_module_constant(&symbol.kind, &symbol.qualified_name))
        })
        .collect())
}

/// The one local (non-forwarding) import binding of `local_name` usable for
/// `relation`, or `None` when the file binds it zero or several times.
pub(super) fn unique_local_import<'a>(
    file: &'a dyn ResolutionFileFactsV1,
    local_name: &str,
    relation: RelationEdgeKindV1,
) -> Option<&'a CodeIndexImportEvidenceV1> {
    let mut matches = file.imports().iter().filter(|binding| {
        !binding.is_public
            && binding.local_name.as_deref() == Some(local_name)
            && match relation {
                // A type-only import cannot be called; a value import may
                // still be extended or used as a type.
                RelationEdgeKindV1::Calls => binding.namespace == ImportNamespaceV1::Value,
                _ => binding.namespace != ImportNamespaceV1::SideEffect,
            }
    });
    let binding = matches.next()?;
    matches.next().is_none().then_some(binding)
}
