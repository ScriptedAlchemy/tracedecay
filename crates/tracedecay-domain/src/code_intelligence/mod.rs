//! Storage-neutral, runtime/store-free code-intelligence contracts.
//!
//! These values are immutable logical records: no storage rows, no parser
//! acquisition, no runtime, no transport. Implementations live in
//! `crates/tracedecay-code-index`.

pub mod graph;
pub mod identity;
pub mod index;
pub mod language;
pub mod search;
pub mod token_grammar;

pub use graph::*;
pub use identity::*;
pub use index::*;
pub use language::*;
pub use search::*;
pub use token_grammar::*;
