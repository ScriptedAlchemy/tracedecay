//! What a parse says about its file, and which rows are declarations.

/// Parse outcome; bounded traversal or extraction caps propagate as partial.
/// Extraction never invents successful structure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ParseOutcomeV1 {
    Complete,
    Partial { reason: String },
    NotRead { reason: String },
}

/// The largest source that is parsed whole. Blood cuts a longer one.
pub const MAX_EXTRACTION_SOURCE_BYTES: usize = 1024 * 1024;

pub fn is_declaration_kind(kind: &str) -> bool {
    !matches!(
        kind,
        "file" | "use" | "annotation_usage" | "include" | "decorator" | "export"
    )
}

#[cfg(test)]
mod tests;
