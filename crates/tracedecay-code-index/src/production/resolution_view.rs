//! What cross-file resolution reads of a generation's files.
use std::collections::HashMap;
use std::hash::Hash;
use std::mem::size_of;
use std::sync::Arc;

use super::{CodeIndexProductionErrorV1, FileGenerationArtifactsV1};
use crate::chunks::{
    CodeIndexCallableArityV1, CodeIndexEdgeAbstentionV1, CodeIndexGoMethodSetRowV1,
    CodeIndexImportEvidenceV1, CodeIndexTypeScriptTypeRowV1, CodeIndexUnresolvedReferenceV1,
};
use crate::lineage::LineageSymbolRecordV1;
use tracedecay_domain::CanonicalRelationEdgeV1;

/// Changes in live representation bytes; the caller's construction guard is
/// the admission authority. Releases happen only after the old allocation dies.
#[derive(Clone, Copy, Debug)]
pub(super) enum ResolutionMemoryChangeV1 {
    Retain(usize),
    Release(usize),
}

impl ResolutionMemoryChangeV1 {
    pub(super) fn apply_to(self, live: usize) -> Result<usize, CodeIndexProductionErrorV1> {
        match self {
            Self::Retain(bytes) => live.checked_add(bytes),
            Self::Release(bytes) => live.checked_sub(bytes),
        }
        .ok_or_else(|| {
            CodeIndexProductionErrorV1::Contract(
                "resolution live-byte adjustment overflowed or underflowed".to_owned(),
            )
        })
    }

    pub(super) fn apply_with(
        self,
        live: &mut usize,
        retain: impl FnOnce(usize) -> Result<(), CodeIndexProductionErrorV1>,
    ) -> Result<(), CodeIndexProductionErrorV1> {
        let next = self.apply_to(*live)?;
        retain(next)?;
        *live = next;
        Ok(())
    }
}

fn allocation_error(error: std::collections::TryReserveError) -> CodeIndexProductionErrorV1 {
    CodeIndexProductionErrorV1::Contract(format!("resolution allocation failed: {error}"))
}

/// The pinned Global allocator's exact Vec capacity and SwissTable allocation
/// class are admitted in full beside the still-live old body. Settlement can
/// only release bytes; it cannot admit an allocation after it happened.
fn settle_replacement(
    before: usize,
    replacement: usize,
    actual: usize,
    charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<(), CodeIndexProductionErrorV1> {
    let unused = replacement.checked_sub(actual).ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract(
            "resolution allocation exceeded its admitted capacity class".to_owned(),
        )
    })?;
    let release = before.checked_add(unused).ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract("resolution release exceeds usize".to_owned())
    })?;
    charge(ResolutionMemoryChangeV1::Release(release))
}

pub(super) fn reserve_resolution_vec<T>(
    values: &mut Vec<T>,
    additional: usize,
    charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<(), CodeIndexProductionErrorV1> {
    let needed = values.len().checked_add(additional).ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract("resolution vector length overflowed".to_owned())
    })?;
    if needed <= values.capacity() {
        return Ok(());
    }
    let capacity = needed
        .max(values.capacity().checked_mul(2).ok_or_else(|| {
            CodeIndexProductionErrorV1::Contract("resolution vector capacity overflowed".to_owned())
        })?)
        .max(4);
    let before = values
        .capacity()
        .checked_mul(size_of::<T>())
        .ok_or_else(|| {
            CodeIndexProductionErrorV1::Contract("resolution vector bytes overflowed".to_owned())
        })?;
    let replacement = capacity.checked_mul(size_of::<T>()).ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract("resolution vector bytes overflowed".to_owned())
    })?;
    let _layout = std::alloc::Layout::array::<T>(capacity).map_err(|error| {
        CodeIndexProductionErrorV1::Contract(format!(
            "resolution vector layout is invalid: {error}"
        ))
    })?;
    charge(ResolutionMemoryChangeV1::Retain(replacement))?;
    if let Err(error) = values.try_reserve_exact(capacity - values.len()) {
        charge(ResolutionMemoryChangeV1::Release(replacement))?;
        return Err(allocation_error(error));
    }
    let actual = values
        .capacity()
        .checked_mul(size_of::<T>())
        .ok_or_else(|| {
            CodeIndexProductionErrorV1::Contract("resolution vector bytes overflowed".to_owned())
        })?;
    settle_replacement(before, replacement, actual, charge)
}

pub(super) fn reserve_resolution_map<K: Eq + Hash, V>(
    values: &mut HashMap<K, V>,
    charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<(), CodeIndexProductionErrorV1> {
    if values.len() < values.capacity() {
        return Ok(());
    }
    let requested = values.capacity().checked_add(1).ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract("resolution map capacity overflowed".to_owned())
    })?;
    let capacity = super::resident_bytes::hash_table_capacity::<(K, V)>(requested)?;
    let before = super::resident_bytes::hash_table_bytes::<(K, V)>(values.capacity());
    let replacement = super::resident_bytes::hash_table_bytes::<(K, V)>(capacity);
    charge(ResolutionMemoryChangeV1::Retain(replacement))?;
    if let Err(error) = values.try_reserve(capacity - values.len()) {
        charge(ResolutionMemoryChangeV1::Release(replacement))?;
        return Err(allocation_error(error));
    }
    let actual = super::resident_bytes::hash_table_bytes::<(K, V)>(values.capacity());
    settle_replacement(before, replacement, actual, charge)
}

pub(crate) trait ResolutionFileFactsV1: Send + Sync {
    fn logical_path(&self) -> &str;
    fn language(&self) -> &str;
    fn symbols(&self) -> &Vec<Arc<LineageSymbolRecordV1>>;
    fn imports(&self) -> &Vec<CodeIndexImportEvidenceV1>;
    fn unresolved_references(&self) -> &Vec<CodeIndexUnresolvedReferenceV1>;
    fn callable_arities(&self) -> &Vec<CodeIndexCallableArityV1>;
    fn go_method_sets(&self) -> &Vec<CodeIndexGoMethodSetRowV1>;
    fn typescript_types(&self) -> &Vec<CodeIndexTypeScriptTypeRowV1>;
    fn edges(&self) -> &Vec<CanonicalRelationEdgeV1>;
    fn edge_abstentions(&self) -> &Vec<CodeIndexEdgeAbstentionV1>;
}

impl ResolutionFileFactsV1 for FileGenerationArtifactsV1 {
    fn logical_path(&self) -> &str {
        &self.authority.logical_path
    }
    fn language(&self) -> &str {
        self.extraction.language.as_str()
    }
    fn symbols(&self) -> &Vec<Arc<LineageSymbolRecordV1>> {
        &self.artifacts.symbols
    }
    fn imports(&self) -> &Vec<CodeIndexImportEvidenceV1> {
        &self.artifacts.imports
    }
    fn unresolved_references(&self) -> &Vec<CodeIndexUnresolvedReferenceV1> {
        &self.artifacts.unresolved_references
    }
    fn callable_arities(&self) -> &Vec<CodeIndexCallableArityV1> {
        &self.artifacts.callable_arities
    }
    fn go_method_sets(&self) -> &Vec<CodeIndexGoMethodSetRowV1> {
        &self.artifacts.go_method_sets
    }
    fn typescript_types(&self) -> &Vec<CodeIndexTypeScriptTypeRowV1> {
        &self.artifacts.typescript_types
    }
    fn edges(&self) -> &Vec<CanonicalRelationEdgeV1> {
        &self.artifacts.edges
    }
    fn edge_abstentions(&self) -> &Vec<CodeIndexEdgeAbstentionV1> {
        &self.artifacts.edge_abstentions
    }
}

impl<T: ResolutionFileFactsV1 + ?Sized> ResolutionFileFactsV1 for Arc<T> {
    fn logical_path(&self) -> &str {
        ResolutionFileFactsV1::logical_path(self.as_ref())
    }
    fn language(&self) -> &str {
        ResolutionFileFactsV1::language(self.as_ref())
    }
    fn symbols(&self) -> &Vec<Arc<LineageSymbolRecordV1>> {
        ResolutionFileFactsV1::symbols(self.as_ref())
    }
    fn imports(&self) -> &Vec<CodeIndexImportEvidenceV1> {
        ResolutionFileFactsV1::imports(self.as_ref())
    }
    fn unresolved_references(&self) -> &Vec<CodeIndexUnresolvedReferenceV1> {
        ResolutionFileFactsV1::unresolved_references(self.as_ref())
    }
    fn callable_arities(&self) -> &Vec<CodeIndexCallableArityV1> {
        ResolutionFileFactsV1::callable_arities(self.as_ref())
    }
    fn go_method_sets(&self) -> &Vec<CodeIndexGoMethodSetRowV1> {
        ResolutionFileFactsV1::go_method_sets(self.as_ref())
    }
    fn typescript_types(&self) -> &Vec<CodeIndexTypeScriptTypeRowV1> {
        ResolutionFileFactsV1::typescript_types(self.as_ref())
    }
    fn edges(&self) -> &Vec<CanonicalRelationEdgeV1> {
        ResolutionFileFactsV1::edges(self.as_ref())
    }
    fn edge_abstentions(&self) -> &Vec<CodeIndexEdgeAbstentionV1> {
        ResolutionFileFactsV1::edge_abstentions(self.as_ref())
    }
}

impl<T: ResolutionFileFactsV1 + ?Sized> ResolutionFileFactsV1 for &T {
    fn logical_path(&self) -> &str {
        ResolutionFileFactsV1::logical_path(*self)
    }
    fn language(&self) -> &str {
        ResolutionFileFactsV1::language(*self)
    }
    fn symbols(&self) -> &Vec<Arc<LineageSymbolRecordV1>> {
        ResolutionFileFactsV1::symbols(*self)
    }
    fn imports(&self) -> &Vec<CodeIndexImportEvidenceV1> {
        ResolutionFileFactsV1::imports(*self)
    }
    fn unresolved_references(&self) -> &Vec<CodeIndexUnresolvedReferenceV1> {
        ResolutionFileFactsV1::unresolved_references(*self)
    }
    fn callable_arities(&self) -> &Vec<CodeIndexCallableArityV1> {
        ResolutionFileFactsV1::callable_arities(*self)
    }
    fn go_method_sets(&self) -> &Vec<CodeIndexGoMethodSetRowV1> {
        ResolutionFileFactsV1::go_method_sets(*self)
    }
    fn typescript_types(&self) -> &Vec<CodeIndexTypeScriptTypeRowV1> {
        ResolutionFileFactsV1::typescript_types(*self)
    }
    fn edges(&self) -> &Vec<CanonicalRelationEdgeV1> {
        ResolutionFileFactsV1::edges(*self)
    }
    fn edge_abstentions(&self) -> &Vec<CodeIndexEdgeAbstentionV1> {
        ResolutionFileFactsV1::edge_abstentions(*self)
    }
}

/// A file source can fail when its binding facts first load. The returned
/// facts belong to this one resolution operation, never a decoded file cache.
pub(crate) trait ResolutionFileV1: Sync {
    fn logical_path(&self) -> &str;
    fn language(&self) -> &str;
    fn binding(&self) -> Result<&dyn ResolutionFileFactsV1, CodeIndexProductionErrorV1>;
}

impl<T: ResolutionFileFactsV1> ResolutionFileV1 for T {
    fn logical_path(&self) -> &str {
        ResolutionFileFactsV1::logical_path(self)
    }
    fn language(&self) -> &str {
        ResolutionFileFactsV1::language(self)
    }
    fn binding(&self) -> Result<&dyn ResolutionFileFactsV1, CodeIndexProductionErrorV1> {
        Ok(self)
    }
}

/// Only receiver-gap disclosure needs name presence across languages.
pub(super) struct SymbolNames<'a>(Vec<&'a str>);

impl<'a> SymbolNames<'a> {
    pub(super) fn new<T: ResolutionFileV1>(
        files: &'a [T],
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        Self::new_charged(files, &mut |_| Ok(()))
    }

    pub(super) fn new_charged<T: ResolutionFileV1>(
        files: &'a [T],
        charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        let mut names = Vec::new();
        if files
            .iter()
            .any(|file| crate::chunks::is_typescript_family(file.language()))
        {
            for file in files {
                let symbols = file.binding()?.symbols();
                reserve_resolution_vec(&mut names, symbols.len(), charge)?;
                names.extend(symbols.iter().map(|s| s.simple_name.as_str()));
            }
            names.sort_unstable();
            names.dedup();
        }
        Ok(Self(names))
    }
    pub(super) fn contains(&self, name: &str) -> bool {
        self.0.binary_search(&name).is_ok()
    }
}
