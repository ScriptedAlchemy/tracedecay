//! Complexity metrics for a tree-sitter function body.

use thiserror::Error;
use tracedecay_domain::ComplexityAnalysisV1;
use tree_sitter::{Node as TsNode, TreeCursor, ffi::TSTreeCursor};

/// Nodes one body walk may visit before it stops and reports itself
/// incomplete. Every visited node counts, so the bound is the work performed.
pub const TRAVERSAL_BUDGET: usize = 500_000;

/// Profile IDs in the Blood ABI are independent of enabled grammar features.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum ComplexityProfile {
    Rust = 1,
    Java = 2,
    Go = 3,
    Python = 4,
    TypeScript = 5,
    C = 6,
    Cpp = 7,
    Kotlin = 8,
    Scala = 9,
    Dart = 10,
    CSharp = 11,
    Pascal = 12,
    Php = 13,
    Ruby = 14,
    Swift = 15,
    Bash = 16,
    Lua = 17,
    Zig = 18,
    Nix = 19,
    PowerShell = 20,
    Perl = 21,
    Objc = 22,
    Fortran = 23,
    Qbasic = 24,
    R = 25,
    Julia = 26,
    Ocaml = 27,
    Fsharp = 28,
    Vbnet = 29,
}

/// Complexity metrics extracted from a function body.
///
/// When `analysis` is not [`ComplexityAnalysisV1::Complete`], every counter is
/// a lower bound over the nodes the walk reached before its budget ran out.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ComplexityMetrics {
    pub branches: u32,
    pub loops: u32,
    pub returns: u32,
    pub max_nesting: u32,
    /// Number of unsafe blocks/statements.
    pub unsafe_blocks: u32,
    /// Number of unchecked/force-unwrap calls or assertions.
    pub unchecked_calls: u32,
    /// Number of assertion calls (assert, `debug_assert`, assertEquals, etc.).
    pub assertions: u32,
    /// Whether the walk covered the whole body.
    pub analysis: ComplexityAnalysisV1,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ComplexityError {
    #[error("Blood complexity walker trapped ({0})")]
    Trap(i32),
    #[error("Blood complexity walk failed (status {0})")]
    Failed(u32),
}

unsafe extern "C" {
    fn td_complexity(
        cursor: *mut TSTreeCursor,
        profile: u32,
        source: *const u8,
        source_len: usize,
        budget: u64,
        output: *mut u32,
        output_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

pub fn count_complexity(
    node: TsNode<'_>,
    profile: ComplexityProfile,
    source: &[u8],
) -> Result<ComplexityMetrics, ComplexityError> {
    count_complexity_bounded(node, profile, source, TRAVERSAL_BUDGET)
}

/// Counts up to `budget` descendants. An exhausted walk returns partial counts.
/// Pass an empty source slice to skip name-based matching.
pub fn count_complexity_bounded(
    node: TsNode<'_>,
    profile: ComplexityProfile,
    source: &[u8],
    budget: usize,
) -> Result<ComplexityMetrics, ComplexityError> {
    let mut output = [0u32; 7];
    let mut cursor = node.walk().into_raw();
    // SAFETY: Blood borrows the tree cursor and both slices for this call only.
    // Rust retains ownership of the cursor even when the walk traps.
    let (status, trap) = unsafe {
        let status = td_complexity(
            &mut cursor,
            profile as u32,
            source.as_ptr(),
            source.len(),
            budget as u64,
            output.as_mut_ptr(),
            output.len(),
        );
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(cursor));
        (status, trap)
    };
    if trap != 0 {
        return Err(ComplexityError::Trap(trap));
    }
    decode_metrics(output, status)
}

pub(crate) fn decode_metrics(
    output: [u32; 7],
    status: u32,
) -> Result<ComplexityMetrics, ComplexityError> {
    let analysis = match status {
        1 => ComplexityAnalysisV1::Complete,
        2 => ComplexityAnalysisV1::TraversalBudgetExhausted,
        other => return Err(ComplexityError::Failed(other)),
    };
    let [
        branches,
        loops,
        returns,
        max_nesting,
        unsafe_blocks,
        unchecked_calls,
        assertions,
    ] = output;
    Ok(ComplexityMetrics {
        branches,
        loops,
        returns,
        max_nesting,
        unsafe_blocks,
        unchecked_calls,
        assertions,
        analysis,
    })
}

macro_rules! body_complexity {
    ($state:ident, $node:expr, $profile:ident) => {
        match $crate::complexity::count_complexity(
            $node,
            $crate::complexity::ComplexityProfile::$profile,
            $state.source,
        ) {
            Ok(metrics) => metrics,
            Err(error) => {
                $state.errors.push(error.to_string());
                return;
            }
        }
    };
}

pub(crate) use body_complexity;
