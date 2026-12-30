//! What the resolution steps that are still Rust share.

use super::resolution_view::ResolutionMemoryChangeV1;
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};

pub(super) type Charge<'a> = dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), Error> + 'a;

pub(super) fn checkpoint_at(
    index: usize,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    if index.is_multiple_of(64) {
        checkpoint(control)?;
    }
    Ok(())
}

/// `(parent directory, file name)` of a project-relative path; the root's
/// parent is `""`.
pub(super) fn split_parent(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

/// Languages whose calls bind only through their own module rules.
pub(super) fn is_module_import_language(language: &str) -> bool {
    matches!(language, "python" | "go" | "java" | "ruby")
}

#[cfg(test)]
mod tests {
    use super::split_parent;

    #[test]
    fn split_parent_treats_root_files_as_children_of_the_empty_directory() {
        assert_eq!(split_parent("package.json"), ("", "package.json"));
        assert_eq!(split_parent("a/b/c.ts"), ("a/b", "c.ts"));
    }
}
