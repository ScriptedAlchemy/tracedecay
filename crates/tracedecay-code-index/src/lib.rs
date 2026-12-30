//! TraceDecay language extraction and code-index kernel.
//!
//! This crate owns intake validation, the language registry, extraction,
//! per-file evidence and immutable generation building. Callers supply captured
//! files and select grammar tiers; this crate never reads a checkout.
//!
//! Contract constructors in this tree validate canonical identities built
//! from controlled formats; the `expect` on those constructor calls documents
//! the canonical-by-construction invariant and can never fail in practice.
#![allow(clippy::expect_used)]

pub mod blood;
pub mod chunks;
pub mod extract;
pub mod generations;
pub mod intake;
pub mod languages;
pub mod lineage;
mod observe;
pub mod parallelism;
pub mod production;
mod stored;

pub use stored::StoredFile;
pub use tracedecay_code_extraction::ImportNamespaceV1;
