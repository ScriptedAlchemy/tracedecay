//! What the native crates still share: the graph of the extraction tests and
//! the host of Blood's process telemetry.

pub mod code_intelligence;
pub mod telemetry;

pub use code_intelligence::{
    Edge, EdgeKind, ExtractionResult, Node, NodeKind, SourceSpan, UnmodeledImportShapeV1,
    UnresolvedRef, Visibility, generate_node_id,
};
