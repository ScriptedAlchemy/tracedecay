//! Syntax recovery evidence from the parsed document.

mod recovery;

pub use recovery::syntax_recovery;

use crate::incremental::ParsePoint;

/// One place where a parser-owned tree departs from its grammar.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SyntaxRecoverySiteKindV1 {
    /// Source the parser could not attach to grammar structure.
    Error,
    /// A zero-width token the parser inserted in order to continue.
    Missing { token: String },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyntaxRecoverySiteV1 {
    pub kind: SyntaxRecoverySiteKindV1,
    pub start_byte: usize,
    pub end_byte: usize,
    pub start: ParsePoint,
}

/// How one tree recovered from source its grammar cannot derive.
///
/// A missing statement terminator is the only recovery that can leave symbol
/// coverage complete. The parser inserts it at zero width, so the tree is the
/// parse of the source with that terminator spelled out: no byte leaves
/// grammar structure, and the token opens or closes no scope. Statement-like
/// macros (`FOREACH(x) { .. }`) produce exactly this shape. The block after
/// such a statement still needs an owner for its calls, so a terminator
/// counts only inside an extracted callable; see [`Self::first_unaccounted`].
/// Every other inserted token can close a scope early or stand in for a name,
/// and an error region can swallow whole declarations, so both leave symbol
/// coverage partial.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SyntaxRecoveryV1 {
    /// Positions of inserted statement terminators, in source order.
    pub inserted_terminators: Vec<(usize, ParsePoint)>,
    /// Outermost error regions plus every other inserted token.
    pub unrecovered_sites: usize,
    /// The earliest unrecovered site in source order.
    pub first_unrecovered: Option<SyntaxRecoverySiteV1>,
}
