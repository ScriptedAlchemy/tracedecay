//! Memory charges for the tables that cross-file resolution builds.
use std::collections::HashMap;
use std::hash::Hash;
use std::mem::size_of;

use super::CodeIndexProductionErrorV1;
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
