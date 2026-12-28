//! TypeScript/JavaScript module resolution over the sealed file set.
//!
//! Cross-file edges are recomputed from per-file artifacts whenever a
//! generation is sealed or restored, so this resolver reads nothing but those
//! artifacts: the indexed source paths, the `package.json` and `tsconfig`
//! pairs the JSON extractor exposes as `Const` symbols, and each file's
//! parser-attested import bindings. The rules are the ones `tsc` and bundlers
//! apply: relative specifiers with extension probing (`./foo.helpers` names
//! `foo.helpers.ts`), `.js` specifiers that name `.ts` sources, directory
//! `index` files, tsconfig `paths`/`baseUrl` aliases (with `extends`),
//! workspace packages by their manifest `name` (`exports`, `main`, `module`,
//! `types`, `source`, then the conventional `index`/`src/index`), and
//! `export … from` chains through barrels, including same-module
//! `export { a as b }` clauses and `export default <name>` that forward a
//! declaration or a local import (`export *` never forwards `default`),
//! CommonJS `require`/`module.exports`, published paths whose source tree is
//! declared by `babel src -d <out>` in `package.json` scripts or by a
//! tsconfig `rootDir`/`outDir` pair, and member calls through module
//! namespaces (`import * as ns`, `export * as ns`).
//!
//! A specifier that matches no alias and no workspace package is an external
//! dependency and binds nothing. A specifier that names a project module but
//! reaches no indexed file, or reaches one that does not define the imported
//! name, is a typed resolution gap: the seal binds no edge and the graph
//! discloses the affected call sites as unresolved so `callers` and
//! `file_dependents` report partial coverage instead of a complete empty list.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use serde_json::Value;
use tracedecay_code_extraction::ImportNamespaceV1;
use tracedecay_domain::{RelationEdgeKindV1, blank_json_comments};

use super::CodeIndexProductionErrorV1;
use super::resolution_view::ResolutionMemoryChangeV1;
use super::resolution_view::{ResolutionFileFactsV1, ResolutionFileV1, SymbolsByNameV1};
use crate::chunks::{
    CodeIndexImportEvidenceV1, is_module_constant, is_typescript_family,
    relation_target_kind_is_compatible,
};
use crate::lineage::LineageSymbolRecordV1;

/// Extension order tried for an extensionless specifier, matching `tsc` and
/// bundler resolution order.
const RESOLUTION_EXTENSIONS: [&str; 9] =
    ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "d.ts"];

/// Build-output directories a published manifest may name whose source lives
/// under `src/` with the same relative path.
const OUTPUT_DIRS: [&str; 7] = ["dist", "lib", "build", "out", "es", "esm", "cjs"];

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

/// One `compilerOptions.paths` rule anchored to its base directory.
struct AliasRuleV1 {
    prefix: String,
    suffix: String,
    wildcard: bool,
    /// Project-relative target templates (`*` kept for wildcard rules).
    targets: Vec<String>,
}

impl AliasRuleV1 {
    fn expand(&self, specifier: &str) -> Vec<String> {
        if !self.wildcard {
            return if specifier == self.prefix {
                self.targets.clone()
            } else {
                Vec::new()
            };
        }
        let Some(matched) = specifier
            .strip_prefix(self.prefix.as_str())
            .and_then(|rest| rest.strip_suffix(self.suffix.as_str()))
        else {
            return Vec::new();
        };
        self.targets
            .iter()
            .map(|target| target.replace('*', matched))
            .collect()
    }
}

#[derive(Default)]
struct TsConfigV1 {
    /// Directory of the config that declares `extends`, resolved lazily.
    extends: Vec<String>,
    aliases: Vec<AliasRuleV1>,
    base_url: Option<String>,
}

/// One declared compile mapping from a published tree to its indexed source.
///
/// `package.json` `files` / `main` / `exports` name published paths; they do
/// not say those paths were emitted from `src/`. Only an explicit compiler
/// mapping (`babel src -d .`, tsconfig `rootDir`/`outDir`) may rewrite a
/// missing relative specifier.
struct BuildMappingV1 {
    /// The manifest/tsconfig directory that declared the mapping. A package
    /// directory that does not contain it (a nested or sibling package) is a
    /// claim boundary: its own build decides which source emitted its files,
    /// so this mapping never rewrites them.
    dir: String,
    /// Project-relative source tree (`src`, `packages/pkg/src`).
    source_root: String,
    /// Project-relative output tree; empty means the package/tsconfig dir.
    output_root: String,
}

impl BuildMappingV1 {
    fn source_path(&self, published: &str) -> Option<String> {
        let remainder = if self.output_root.is_empty() {
            published.to_owned()
        } else if published == self.output_root {
            String::new()
        } else {
            published
                .strip_prefix(&self.output_root)?
                .strip_prefix('/')?
                .to_owned()
        };
        if remainder.is_empty() {
            Some(self.source_root.clone())
        } else if self.source_root.is_empty() {
            Some(remainder)
        } else {
            Some(format!("{}/{}", self.source_root, remainder))
        }
    }
}

struct NodePackageV1 {
    dir: String,
    /// Project-relative entry specifiers for the bare package name, in the
    /// order a resolver consults them.
    entries: Vec<String>,
    /// `exports` subpaths (`./utils`, `./*`) to their target templates.
    subpath_exports: Vec<(String, Vec<String>)>,
}

impl AliasRuleV1 {
    fn retained_heap_bytes(&self) -> usize {
        self.prefix
            .capacity()
            .saturating_add(self.suffix.capacity())
            .saturating_add(super::resident_bytes::vec_bytes(
                &self.targets,
                self.targets.capacity(),
                String::capacity,
            ))
    }
}
impl BuildMappingV1 {
    fn retained_heap_bytes(&self) -> usize {
        self.dir
            .capacity()
            .saturating_add(self.source_root.capacity())
            .saturating_add(self.output_root.capacity())
    }
}
impl NodePackageV1 {
    fn retained_heap_bytes(&self) -> usize {
        self.dir
            .capacity()
            .saturating_add(super::resident_bytes::vec_bytes(
                &self.entries,
                self.entries.capacity(),
                String::capacity,
            ))
            .saturating_add(super::resident_bytes::vec_bytes(
                &self.subpath_exports,
                self.subpath_exports.capacity(),
                |(path, rows)| {
                    path.capacity()
                        .saturating_add(super::resident_bytes::vec_bytes(
                            rows,
                            rows.capacity(),
                            String::capacity,
                        ))
                },
            ))
    }
}

/// Module facts for one sealed file set.
pub(super) struct TypeScriptModuleIndexV1 {
    /// Indexed TypeScript-family source paths.
    sources: HashMap<String, usize>,
    packages: Vec<NodePackageV1>,
    /// Manifest `name` to its package, absent when two manifests share one.
    by_package_name: HashMap<String, Option<usize>>,
    /// tsconfig directory to the merged rules of every `tsconfig*.json` and
    /// `jsconfig.json` beside it.
    tsconfigs: BTreeMap<String, TsConfigV1>,
    /// Declared published-to-source rewrites from package scripts and
    /// tsconfig `rootDir`/`outDir`. Longer output roots win.
    build_mappings: Vec<BuildMappingV1>,
}

impl TypeScriptModuleIndexV1 {
    pub(super) fn new<T>(files: &[T]) -> Result<Self, CodeIndexProductionErrorV1>
    where
        T: ResolutionFileV1,
    {
        Self::new_charged(files, &mut |_| Ok(()))
    }

    pub(super) fn new_charged<T: ResolutionFileV1>(
        files: &[T],
        charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        let mut sources = HashMap::new();
        let mut packages = Vec::new();
        let mut by_package_name: HashMap<String, Option<usize>> = HashMap::new();
        let mut tsconfigs: BTreeMap<String, TsConfigV1> = BTreeMap::new();
        let mut build_mappings = Vec::new();
        for (index, file) in files.iter().enumerate() {
            let path = file.logical_path();
            let language = file.language();
            if is_typescript_family(language) {
                super::resolution_view::reserve_resolution_map(&mut sources, charge)?;
                charge(ResolutionMemoryChangeV1::Retain(path.len()))?;
                sources.insert(path.to_owned(), index);
                continue;
            }
            if language != "json" {
                continue;
            }
            let (dir, name) = split_parent(path);
            if name == "package.json" {
                let (package_name, package) = node_package(dir, file.binding()?.symbols());
                if let Some(package_name) = package_name {
                    if !by_package_name.contains_key(&package_name) {
                        super::resolution_view::reserve_resolution_map(
                            &mut by_package_name,
                            charge,
                        )?;
                        charge(ResolutionMemoryChangeV1::Retain(package_name.capacity()))?;
                    }
                    by_package_name
                        .entry(package_name)
                        .and_modify(|slot| *slot = None)
                        .or_insert(Some(packages.len()));
                }
                super::resolution_view::reserve_resolution_vec(&mut packages, 1, charge)?;
                charge(ResolutionMemoryChangeV1::Retain(
                    package.retained_heap_bytes(),
                ))?;
                packages.push(package);
                let mappings = package_script_mappings(dir, file.binding()?.symbols());
                super::resolution_view::reserve_resolution_vec(
                    &mut build_mappings,
                    mappings.len(),
                    charge,
                )?;
                charge(ResolutionMemoryChangeV1::Retain(
                    mappings
                        .iter()
                        .map(BuildMappingV1::retained_heap_bytes)
                        .sum(),
                ))?;
                build_mappings.extend(mappings);
            } else if (name.starts_with("tsconfig") && name.ends_with(".json"))
                || name == "jsconfig.json"
            {
                let config = tsconfig(dir, file.binding()?.symbols());
                if let Some(mapping) = tsconfig_build_mapping(dir, file.binding()?.symbols()) {
                    super::resolution_view::reserve_resolution_vec(&mut build_mappings, 1, charge)?;
                    charge(ResolutionMemoryChangeV1::Retain(
                        mapping.retained_heap_bytes(),
                    ))?;
                    build_mappings.push(mapping);
                }
                if !tsconfigs.contains_key(dir) {
                    let before = super::resident_bytes::btree_bytes(
                        tsconfigs.len(),
                        std::mem::size_of::<(String, TsConfigV1)>(),
                    );
                    let after = super::resident_bytes::btree_bytes(
                        tsconfigs.len().saturating_add(1),
                        std::mem::size_of::<(String, TsConfigV1)>(),
                    );
                    charge(ResolutionMemoryChangeV1::Retain(
                        after.saturating_sub(before).saturating_add(dir.len()),
                    ))?;
                    tsconfigs.insert(dir.to_owned(), TsConfigV1::default());
                }
                let merged = tsconfigs.get_mut(dir).ok_or_else(|| {
                    CodeIndexProductionErrorV1::Contract(
                        "TypeScript config insertion lost its rows".to_owned(),
                    )
                })?;
                super::resolution_view::reserve_resolution_vec(
                    &mut merged.extends,
                    config.extends.len(),
                    charge,
                )?;
                charge(ResolutionMemoryChangeV1::Retain(
                    config.extends.iter().map(String::capacity).sum(),
                ))?;
                super::resolution_view::reserve_resolution_vec(
                    &mut merged.aliases,
                    config.aliases.len(),
                    charge,
                )?;
                charge(ResolutionMemoryChangeV1::Retain(
                    config
                        .aliases
                        .iter()
                        .map(AliasRuleV1::retained_heap_bytes)
                        .sum(),
                ))?;
                merged.extends.extend(config.extends);
                merged.aliases.extend(config.aliases);
                if merged.base_url.is_none() {
                    charge(ResolutionMemoryChangeV1::Retain(
                        config.base_url.as_ref().map_or(0, String::capacity),
                    ))?;
                    merged.base_url = config.base_url;
                }
            }
        }
        build_mappings.sort_by_key(|left| std::cmp::Reverse(left.output_root.len()));
        Ok(Self {
            sources,
            packages,
            by_package_name,
            tsconfigs,
            build_mappings,
        })
    }

    /// The file `specifier` names from `from_path`, or why it names none.
    pub(super) fn resolve_specifier(&self, from_path: &str, specifier: &str) -> ModuleTargetV1 {
        let specifier = specifier.split(['?', '#']).next().unwrap_or(specifier);
        if specifier.is_empty() {
            return ModuleTargetV1::Unresolved;
        }
        let (from_dir, _) = split_parent(from_path);
        if matches!(specifier, "." | "..")
            || specifier.starts_with("./")
            || specifier.starts_with("../")
        {
            let published = join_normalized(from_dir, specifier);
            return self
                .probe(&published)
                .or_else(|| self.probe_declared_build_source(&published))
                .map_or(ModuleTargetV1::Unresolved, ModuleTargetV1::File);
        }
        let mut names_project_code = false;
        if let Some(config_dir) = self.nearest_tsconfig_dir(from_dir) {
            let mut visited = HashSet::new();
            if let Some(found) =
                self.resolve_alias(config_dir, specifier, &mut visited, &mut names_project_code)
            {
                return ModuleTargetV1::File(found);
            }
        }
        if let Some((package, subpath)) = self.workspace_package(specifier) {
            names_project_code = true;
            if let Some(found) = self.resolve_package(package, subpath) {
                return ModuleTargetV1::File(found);
            }
        }
        if let Some(config_dir) = self.nearest_tsconfig_dir(from_dir) {
            let mut visited = HashSet::new();
            if let Some(found) = self.resolve_base_url(config_dir, specifier, &mut visited) {
                return ModuleTargetV1::File(found);
            }
        }
        if names_project_code {
            ModuleTargetV1::Unresolved
        } else {
            ModuleTargetV1::External
        }
    }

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
        let target = match self.resolve_specifier(logical_path, module_specifier) {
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
            match self.resolve_specifier(&binding.logical_path, &binding.module_specifier) {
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
                match self.resolve_specifier(&binding.logical_path, &binding.module_specifier) {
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
            match self.resolve_specifier(&binding.logical_path, &binding.module_specifier) {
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
                self.resolve_specifier(&binding.logical_path, &binding.module_specifier)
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
            self.resolve_specifier(&binding.logical_path, &binding.module_specifier)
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

    /// Rewrite a missing published path through a declared compiler mapping.
    /// `require("../../webpack")` after `babel src -d .` binds `src/webpack`;
    /// an undeclared `./foo` or `./dist/foo` stays unresolved.
    fn probe_declared_build_source(&self, published: &str) -> Option<usize> {
        for mapping in &self.build_mappings {
            // A published file inside a package the mapping's directory does
            // not sit in belongs to that package's own build: neither a root
            // `src -d .` reaching into a nested package nor a `src -d ..`
            // reaching into a sibling may rewrite it.
            if self.packages.iter().any(|package| {
                path_within(&package.dir, published) && !path_within(&package.dir, &mapping.dir)
            }) {
                continue;
            }
            let Some(source) = mapping.source_path(published) else {
                continue;
            };
            if source != published
                && let Some(found) = self.probe(&source)
            {
                return Some(found);
            }
        }
        None
    }

    /// Node/TypeScript file probing over the indexed set: the path itself, the
    /// TypeScript source behind a `.js` specifier, an added extension, then the
    /// directory `index`.
    fn probe(&self, candidate: &str) -> Option<usize> {
        if let Some(index) = self.sources.get(candidate) {
            return Some(*index);
        }
        if let Some((stem, extension)) = candidate.rsplit_once('.')
            && matches!(extension, "js" | "jsx" | "mjs" | "cjs")
            && !stem.ends_with('/')
        {
            for extension in ["ts", "tsx", "mts", "cts"] {
                if let Some(index) = self.sources.get(&format!("{stem}.{extension}")) {
                    return Some(*index);
                }
            }
        }
        for extension in RESOLUTION_EXTENSIONS {
            if let Some(index) = self.sources.get(&format!("{candidate}.{extension}")) {
                return Some(*index);
            }
        }
        let directory = candidate.trim_end_matches('/');
        for extension in RESOLUTION_EXTENSIONS {
            let index_file = if directory.is_empty() {
                format!("index.{extension}")
            } else {
                format!("{directory}/index.{extension}")
            };
            if let Some(index) = self.sources.get(&index_file) {
                return Some(*index);
            }
        }
        None
    }

    fn nearest_tsconfig_dir<'d>(&self, from_dir: &'d str) -> Option<&'d str> {
        let mut dir = from_dir;
        loop {
            if self.tsconfigs.contains_key(dir) {
                return Some(dir);
            }
            if dir.is_empty() {
                return None;
            }
            dir = split_parent(dir).0;
        }
    }

    fn resolve_alias(
        &self,
        config_dir: &str,
        specifier: &str,
        visited: &mut HashSet<String>,
        names_project_code: &mut bool,
    ) -> Option<usize> {
        if !visited.insert(config_dir.to_owned()) {
            return None;
        }
        let config = self.tsconfigs.get(config_dir)?;
        for rule in &config.aliases {
            for target in rule.expand(specifier) {
                *names_project_code = true;
                if let Some(found) = self.probe(&target) {
                    return Some(found);
                }
            }
        }
        for parent in &config.extends {
            if let Some(found) = self.resolve_alias(parent, specifier, visited, names_project_code)
            {
                return Some(found);
            }
        }
        None
    }

    fn resolve_base_url(
        &self,
        config_dir: &str,
        specifier: &str,
        visited: &mut HashSet<String>,
    ) -> Option<usize> {
        if !visited.insert(config_dir.to_owned()) {
            return None;
        }
        let config = self.tsconfigs.get(config_dir)?;
        if let Some(base) = &config.base_url
            && let Some(found) = self.probe(&join_normalized(base, specifier))
        {
            return Some(found);
        }
        for parent in &config.extends {
            if let Some(found) = self.resolve_base_url(parent, specifier, visited) {
                return Some(found);
            }
        }
        None
    }

    /// The workspace package whose `name` is the specifier or its `/`-bounded
    /// prefix, with the remaining subpath.
    fn workspace_package<'s>(&self, specifier: &'s str) -> Option<(&NodePackageV1, &'s str)> {
        let mut candidate = specifier;
        loop {
            if let Some(Some(index)) = self.by_package_name.get(candidate) {
                let subpath = specifier[candidate.len()..].trim_start_matches('/');
                return Some((&self.packages[*index], subpath));
            }
            let (head, _) = candidate.rsplit_once('/')?;
            candidate = head;
        }
    }

    fn resolve_package(&self, package: &NodePackageV1, subpath: &str) -> Option<usize> {
        if subpath.is_empty() {
            for entry in &package.entries {
                if let Some(found) = self.probe_package_path(&package.dir, entry) {
                    return Some(found);
                }
            }
            return self
                .probe(&package.dir)
                .or_else(|| self.probe(&join_normalized(&package.dir, "src")));
        }
        let export_key = format!("./{subpath}");
        for (pattern, targets) in &package.subpath_exports {
            let matched = match pattern.split_once('*') {
                Some((prefix, suffix)) => export_key
                    .strip_prefix(prefix)
                    .and_then(|rest| rest.strip_suffix(suffix)),
                None => (pattern == &export_key).then_some(""),
            };
            let Some(matched) = matched else {
                continue;
            };
            for target in targets {
                let target = target.replace('*', matched);
                if let Some(found) = self.probe_package_path(&package.dir, &target) {
                    return Some(found);
                }
            }
        }
        self.probe(&join_normalized(&package.dir, subpath))
            .or_else(|| {
                self.probe(&join_normalized(
                    &join_normalized(&package.dir, "src"),
                    subpath,
                ))
            })
    }

    /// A manifest entry relative to its package, or the `src/` source behind
    /// a build-output path (`./dist/index.js` is written by `./src/index.ts`).
    fn probe_package_path(&self, package_dir: &str, entry: &str) -> Option<usize> {
        if let Some(found) = self.probe(&join_normalized(package_dir, entry)) {
            return Some(found);
        }
        let trimmed = entry.trim_start_matches("./");
        let (head, rest) = trimmed.split_once('/')?;
        OUTPUT_DIRS
            .contains(&head)
            .then(|| self.probe(&join_normalized(&join_normalized(package_dir, "src"), rest)))
            .flatten()
    }
}

/// Where a specifier lands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ModuleTargetV1 {
    File(usize),
    External,
    Unresolved,
}

/// `child` lies under `parent` at a directory boundary; the project root
/// `""` contains every path.
fn path_within(parent: &str, child: &str) -> bool {
    parent.is_empty()
        || child == parent
        || (child.len() > parent.len()
            && child.starts_with(parent)
            && child.as_bytes()[parent.len()] == b'/')
}

/// `(parent directory, file name)` of a project-relative path; the root's
/// parent is `""`.
pub(super) fn split_parent(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

/// `base/relative` with `.` and `..` segments folded; a path that would climb
/// above the project root stays clamped at the root, so it can never name a
/// file outside the indexed set.
pub(super) fn join_normalized(base: &str, relative: &str) -> String {
    let mut segments: Vec<&str> = base.split('/').filter(|part| !part.is_empty()).collect();
    for part in relative.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            part => segments.push(part),
        }
    }
    segments.join("/")
}

/// The JSON value behind one top-level manifest pair the JSON extractor
/// exposed as a `Const` symbol.
fn pair_value(symbols: &[Arc<LineageSymbolRecordV1>], key: &str) -> Option<Value> {
    let symbol = symbols
        .iter()
        .find(|symbol| symbol.kind == "const" && symbol.simple_name == key)?;
    let signature = symbol.signature.as_deref()?;
    let object: Value =
        serde_json::from_str(&format!("{{{}}}", blank_json_comments(signature))).ok()?;
    object.get(key).cloned()
}

fn string_leaves(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(text) => out.push(text.clone()),
        Value::Array(items) => items.iter().for_each(|item| string_leaves(item, out)),
        Value::Object(fields) => fields.values().for_each(|field| string_leaves(field, out)),
        _ => {}
    }
}

fn node_package(
    dir: &str,
    symbols: &[Arc<LineageSymbolRecordV1>],
) -> (Option<String>, NodePackageV1) {
    let name = pair_value(symbols, "name")
        .as_ref()
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut entries = Vec::new();
    let mut subpath_exports = Vec::new();
    match pair_value(symbols, "exports") {
        Some(Value::Object(fields)) if fields.keys().any(|key| key.starts_with('.')) => {
            for (subpath, target) in &fields {
                let mut targets = Vec::new();
                string_leaves(target, &mut targets);
                if subpath == "." {
                    entries.extend(targets);
                } else if subpath.starts_with("./") {
                    subpath_exports.push((subpath.clone(), targets));
                }
            }
        }
        Some(other) => string_leaves(&other, &mut entries),
        None => {}
    }
    for key in ["main", "module", "types", "typings", "source", "browser"] {
        if let Some(Value::String(entry)) = pair_value(symbols, key) {
            entries.push(entry);
        }
    }
    (
        name,
        NodePackageV1 {
            dir: dir.to_owned(),
            entries,
            subpath_exports,
        },
    )
}

fn project_join(dir: &str, declared: &str) -> String {
    let declared = declared.trim_start_matches("./");
    if declared.is_empty() || declared == "." {
        dir.to_owned()
    } else {
        join_normalized(dir, declared)
    }
}

/// `babel src -d .` / `babel src --out-dir dist` as a shell command, not as
/// another command's arguments (`echo babel src -d dist`).
fn babel_src_to_out(script: &str) -> Option<(String, String)> {
    // Escapes, substitutions, and comments require shell interpretation;
    // only literal compiler commands declare a mapping here.
    if script
        .bytes()
        .any(|byte| matches!(byte, b'`' | b'\\' | b'$' | b'#'))
    {
        return None;
    }
    shell_simple_commands(script)?
        .into_iter()
        .find_map(babel_command_src_to_out)
}

/// Separators inside quotes remain arguments to their original command.
/// Keep each command byte-exact so quoted or concatenated compiler words
/// can fail closed without hiding an unrelated literal compiler command.
fn shell_simple_commands(script: &str) -> Option<Vec<&str>> {
    let bytes = script.as_bytes();
    let mut commands = Vec::new();
    let mut start = 0;
    let mut index = 0;
    let mut quote = None;
    while index < bytes.len() {
        if let Some(delimiter) = quote {
            if bytes[index] == delimiter {
                quote = None;
            }
            index += 1;
            continue;
        }
        if matches!(bytes[index], b'\'' | b'"') {
            quote = Some(bytes[index]);
            index += 1;
            continue;
        }
        let separator = match bytes[index] {
            b';' => 1,
            b'&' if bytes.get(index + 1) == Some(&b'&') => 2,
            b'&' => 1,
            b'|' if bytes.get(index + 1) == Some(&b'|') => 2,
            b'|' => 1,
            _ => 0,
        };
        if separator == 0 {
            index += 1;
            continue;
        }
        commands.push(script[start..index].trim());
        index += separator;
        start = index;
    }
    if quote.is_some() {
        return None;
    }
    commands.push(script[start..].trim());
    commands.retain(|command| !command.is_empty());
    Some(commands)
}

fn is_env_assignment(token: &str) -> bool {
    let Some((key, _)) = token.split_once('=') else {
        return false;
    };
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn is_babel_command_word(token: &str) -> bool {
    token == "babel" || token.ends_with("/babel")
}

/// Package-runner prefixes that exec a binary without making it the command
/// word (`npx babel`, `yarn babel`); runner flags such as `npx -y` sit
/// between them.
fn is_runner_word(token: &str) -> bool {
    matches!(token, "npx" | "yarn" | "pnpm" | "bun" | "bunx")
}

fn babel_command_src_to_out(command: &str) -> Option<(String, String)> {
    if command.contains(['\'', '"', '<', '>', '(', ')']) {
        return None;
    }
    let tokens: Vec<&str> = command.split_whitespace().collect();
    let mut index = 0;
    while index < tokens.len() && is_env_assignment(tokens[index]) {
        index += 1;
    }
    if let Some(runner) = tokens.get(index).filter(|token| is_runner_word(token)) {
        index += 1;
        while let Some(flag) = tokens.get(index).copied() {
            if !flag.starts_with('-') {
                break;
            }
            if *runner != "npx" || !matches!(flag, "-y" | "--yes" | "--no-install") {
                return None;
            }
            index += 1;
        }
    }
    let command_word = tokens.get(index)?;
    if !is_babel_command_word(command_word) {
        return None;
    }
    // Only options with known arity may precede or follow the source.
    // Unknown options cannot consume a positional directory by guesswork.
    let mut source = None;
    let mut output = None;
    let mut watch = false;
    let mut skip_initial_build = false;
    let mut verbose = false;
    let mut quiet = false;
    let mut index = index + 1;
    while index < tokens.len() {
        match tokens[index] {
            // `babel … --help` / `--version` print instead of compiling; no
            // output is produced and no mapping is declared.
            "--help" | "-h" | "--version" | "-V" => return None,
            "-d" | "--out-dir" => {
                if output.is_some() {
                    return None;
                }
                index += 1;
                output = tokens.get(index).copied();
            }
            // Commander consumes the next non-option word even when its
            // value is invalid; it cannot then serve as the source path.
            "--source-maps" | "-s" => {
                if let Some(value) = tokens
                    .get(index + 1)
                    .filter(|value| !value.starts_with('-'))
                {
                    if !matches!(*value, "true" | "false" | "1" | "0" | "inline" | "both") {
                        return None;
                    }
                    index += 1;
                }
            }
            "--compact" => {
                if let Some(value) = tokens
                    .get(index + 1)
                    .filter(|value| !value.starts_with('-'))
                {
                    if !matches!(*value, "auto" | "true" | "false" | "1" | "0") {
                        return None;
                    }
                    index += 1;
                }
            }
            "--presets"
            | "--plugins"
            | "--extensions"
            | "-x"
            | "--ignore"
            | "--only"
            | "--config-file"
            | "--env-name"
            | "--root-mode"
            | "--source-map-target"
            | "--source-file-name"
            | "--source-root"
            | "--filename" => {
                index += 1;
                if !tokens
                    .get(index)
                    .is_some_and(|value| !value.starts_with('-'))
                {
                    return None;
                }
            }
            // `--out-file`/`-o` writes one file and `--out-file-extension`
            // renames emitted paths; neither fits the directory mapping.
            "--watch" | "-w" => watch = true,
            "--skip-initial-build" => skip_initial_build = true,
            "--verbose" => verbose = true,
            "--quiet" => quiet = true,
            "--copy-files"
            | "-D"
            | "--no-copy-ignored"
            | "--no-babelrc"
            | "--delete-dir-on-start"
            | "--minified" => {}
            flag if flag.starts_with('-') => return None,
            token if source.is_none() => source = Some(token),
            _ => return None,
        }
        index += 1;
    }
    if (skip_initial_build && !watch) || (verbose && quiet) {
        return None;
    }
    match (source, output) {
        (Some(source), Some(output)) if !output.is_empty() && !output.starts_with('-') => {
            Some((source.to_owned(), output.to_owned()))
        }
        _ => None,
    }
}

fn package_script_mappings(
    dir: &str,
    symbols: &[Arc<LineageSymbolRecordV1>],
) -> Vec<BuildMappingV1> {
    let Some(Value::Object(scripts)) = pair_value(symbols, "scripts") else {
        return Vec::new();
    };
    scripts
        .values()
        .filter_map(Value::as_str)
        .filter_map(babel_src_to_out)
        .map(|(source, output)| BuildMappingV1 {
            dir: dir.to_owned(),
            source_root: project_join(dir, &source),
            output_root: project_join(dir, &output),
        })
        .collect()
}

fn tsconfig_build_mapping(
    dir: &str,
    symbols: &[Arc<LineageSymbolRecordV1>],
) -> Option<BuildMappingV1> {
    let options = pair_value(symbols, "compilerOptions")?;
    // A config that never emits JavaScript cannot declare a published tree:
    // `noEmit` type-checks only and `emitDeclarationOnly` writes just `.d.ts`.
    if ["noEmit", "emitDeclarationOnly"]
        .iter()
        .any(|key| options.get(key).and_then(Value::as_bool) == Some(true))
    {
        return None;
    }
    let root_dir = options.get("rootDir")?.as_str()?;
    let out_dir = options.get("outDir")?.as_str()?;
    Some(BuildMappingV1 {
        dir: dir.to_owned(),
        source_root: project_join(dir, root_dir),
        output_root: project_join(dir, out_dir),
    })
}

fn tsconfig(dir: &str, symbols: &[Arc<LineageSymbolRecordV1>]) -> TsConfigV1 {
    let mut config = TsConfigV1::default();
    let mut extends = Vec::new();
    if let Some(value) = pair_value(symbols, "extends") {
        string_leaves(&value, &mut extends);
    }
    // A base config named by package (`@tsconfig/node20/tsconfig.json`) lives
    // in `node_modules` and is never indexed; only relative bases resolve.
    config.extends = extends
        .iter()
        .filter(|base| base.starts_with('.'))
        .map(|base| split_parent(&join_normalized(dir, base)).0.to_owned())
        .collect();
    let options = pair_value(symbols, "compilerOptions");
    let base_url = options
        .as_ref()
        .and_then(|options| options.get("baseUrl"))
        .and_then(Value::as_str)
        .map(|base| join_normalized(dir, base));
    let alias_base = base_url.clone().unwrap_or_else(|| dir.to_owned());
    config.base_url = base_url;
    if let Some(Value::Object(paths)) = options.as_ref().and_then(|options| options.get("paths")) {
        for (pattern, targets) in paths {
            let mut leaves = Vec::new();
            string_leaves(targets, &mut leaves);
            let targets = leaves
                .iter()
                .map(|target| join_normalized(&alias_base, target))
                .collect();
            let (prefix, suffix, wildcard) = match pattern.split_once('*') {
                Some((prefix, suffix)) => (prefix.to_owned(), suffix.to_owned(), true),
                None => (pattern.clone(), String::new(), false),
            };
            config.aliases.push(AliasRuleV1 {
                prefix,
                suffix,
                wildcard,
                targets,
            });
        }
    }
    config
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

#[cfg(test)]
mod tests {
    use super::{AliasRuleV1, BuildMappingV1, babel_src_to_out, join_normalized, split_parent};

    #[test]
    fn join_normalized_folds_dots_and_clamps_at_the_root() {
        assert_eq!(
            join_normalized("packages/app/src", "../foo.helpers"),
            "packages/app/foo.helpers"
        );
        assert_eq!(join_normalized("src", "./lib"), "src/lib");
        assert_eq!(join_normalized("src", "../../escape"), "escape");
        assert_eq!(join_normalized("", "./index"), "index");
        assert_eq!(
            join_normalized("src", &join_normalized("manual/webpack", "../../webpack")),
            "src/webpack"
        );
    }

    #[test]
    fn split_parent_treats_root_files_as_children_of_the_empty_directory() {
        assert_eq!(split_parent("package.json"), ("", "package.json"));
        assert_eq!(split_parent("a/b/c.ts"), ("a/b", "c.ts"));
    }

    #[test]
    fn wildcard_alias_substitutes_the_matched_segment() {
        let rule = AliasRuleV1 {
            prefix: "@app/".to_owned(),
            suffix: String::new(),
            wildcard: true,
            targets: vec!["apps/web/src/*".to_owned()],
        };
        assert_eq!(
            rule.expand("@app/lib/x"),
            vec!["apps/web/src/lib/x".to_owned()]
        );
        assert!(rule.expand("@other/x").is_empty());
    }

    #[test]
    fn babel_src_to_out_reads_compile_and_chained_scripts() {
        assert_eq!(
            babel_src_to_out("babel src -d ."),
            Some(("src".to_owned(), ".".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("rm -rf webpack index.js; babel src -d .; echo done"),
            Some(("src".to_owned(), ".".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("babel src --out-dir dist"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(babel_src_to_out("BABEL_ENV=production yarn compile"), None);
        assert_eq!(babel_src_to_out("echo babel src -d dist"), None);
        assert_eq!(babel_src_to_out("printf babel src -d dist"), None);
        assert_eq!(
            babel_src_to_out("echo babel src -d dist && echo still not a compiler"),
            None
        );
        assert_eq!(
            babel_src_to_out("echo 'placeholder; babel src -d dist ;'"),
            None
        );
        assert_eq!(
            babel_src_to_out("babel --presets env src -d dist"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("babel src -d dist --copy-files"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("babel src -d dist && echo \"done\""),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(babel_src_to_out("npx --help babel src -d dist"), None);
        assert_eq!(babel_src_to_out("babel src lib -d dist"), None);
        assert_eq!(
            babel_src_to_out("NODE_ENV=production ./node_modules/.bin/babel src --out-dir dist"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("npx babel src -d dist"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("npx -y babel src --out-dir dist"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("yarn babel src -d dist"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(babel_src_to_out("echo npx babel src -d dist"), None);
    }

    #[test]
    fn babel_mapping_preserves_literal_unicode_paths_and_option_values() {
        assert_eq!(
            babel_src_to_out("babel --copy-files --presets env café -d généré && echo \"done\""),
            Some(("café".to_owned(), "généré".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("echo 'ignored; babel fake -d wrong' && babel src -d dist"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("babel src -d dist --source-maps --source-root ."),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        assert_eq!(
            babel_src_to_out("babel src --source-maps inline -d dist"),
            Some(("src".to_owned(), "dist".to_owned()))
        );
        for script in [
            "babel --source-maps inline src -d dist",
            "babel -s 1 src -d dist",
            "babel --compact auto src -d dist",
            "babel src -d dist --compact --minified",
            "babel src -d dist --watch --skip-initial-build",
            "babel src -d dist --skip-initial-build -w",
        ] {
            assert_eq!(
                babel_src_to_out(script),
                Some(("src".to_owned(), "dist".to_owned())),
                "script: {script}"
            );
        }
    }

    #[test]
    fn babel_mapping_refuses_ambiguous_shell_words_and_option_arity() {
        for script in [
            "\"ignored\"babel src -d dist",
            "babel 'other' src -d dist",
            "babel src -d dist && echo 'unfinished",
            "babel src -d dist > output.log",
            "npx --call babel src -d dist",
            "npx --version babel src -d dist",
            "babel --unknown env src -d dist",
            "babel --presets --copy-files src -d dist",
            "babel src -d first -d second",
            "babel src -d --copy-files",
            "babel --source-maps inline -d dist",
            "babel src -d dist --no-code",
            "babel src -d dist --out-file-extension .mjs",
            "babel src -o bundle.js",
            "babel --compact auto -d dist",
            "babel --source-maps src -d dist",
            "babel --source-maps invalid src -d dist",
            "babel --compact src -d dist",
            "babel src -d dist --source-maps invalid",
            "babel src -d dist --compact invalid",
            "babel src -d dist --root .",
            "babel src -d dist --copy-ignored",
            "babel src -d dist --no-compact",
            "babel src -d dist --skip-initial-build",
            "babel src -d dist --verbose --quiet",
        ] {
            assert_eq!(babel_src_to_out(script), None, "script: {script}");
        }
    }

    #[test]
    fn declared_mapping_rewrites_published_root_and_out_dir() {
        let root = BuildMappingV1 {
            dir: String::new(),
            source_root: "src".to_owned(),
            output_root: String::new(),
        };
        assert_eq!(root.source_path("webpack"), Some("src/webpack".to_owned()));
        let dist = BuildMappingV1 {
            dir: String::new(),
            source_root: "src".to_owned(),
            output_root: "dist".to_owned(),
        };
        assert_eq!(dist.source_path("dist/foo"), Some("src/foo".to_owned()));
        assert_eq!(dist.source_path("foo"), None);
    }
}
