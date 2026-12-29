//! A single position-preserving retry for syntax outside the bundled grammars.
//! Substitute tokens only for parsing. Extractors still read the author's bytes.
use tree_sitter::Tree;

use crate::incremental::ParseError;

mod c;
mod cpp;
mod fortran;
mod macros;
mod typescript;

#[derive(Clone, Copy)]
pub(crate) enum Grammar {
    C,
    Cpp,
    Elixir,
    ObjectiveC,
    TypeScript,
    Fortran,
    Kotlin,
    Markdown,
    Perl,
    Python,
    Ruby,
    Other,
}

impl Grammar {
    pub(crate) fn for_key(key: &str) -> Self {
        match key {
            "c" => Self::C,
            "cpp" => Self::Cpp,
            "objc" => Self::ObjectiveC,
            "elixir" => Self::Elixir,
            "typescript" | "tsx" => Self::TypeScript,
            "fortran" => Self::Fortran,
            "kotlin" => Self::Kotlin,
            "markdown" => Self::Markdown,
            "perl" => Self::Perl,
            "python" => Self::Python,
            "ruby" => Self::Ruby,
            _ => Self::Other,
        }
    }

    pub(crate) fn retry(
        self,
        source: &str,
        tree: Tree,
        parse: impl FnOnce(&str) -> Result<Tree, ParseError>,
    ) -> Result<(Tree, bool), ParseError> {
        // Finding a node's parent recurses once per level above it, so a repair
        // may only read a tree within the limit.
        if !tree.root_node().has_error()
            || matches!(
                self,
                Self::Elixir
                    | Self::ObjectiveC
                    | Self::Kotlin
                    | Self::Markdown
                    | Self::Perl
                    | Self::Python
                    | Self::Ruby
                    | Self::Other
            )
            || crate::depth::is_too_deep(&tree)?
        {
            return Ok((tree, false));
        }
        let mut output = source.as_bytes().to_vec();
        let changed = match self {
            Self::C => c::repair(source, &tree, &mut output),
            Self::Cpp => {
                let wrappers = macros::repair(source, &tree, &mut output);
                cpp::repair(source, &tree, &mut output) || wrappers
            }
            Self::TypeScript => typescript::repair(source, &tree, &mut output),
            Self::Fortran => fortran::repair(source, &tree, &mut output),
            _ => false,
        };
        // Only ASCII substitutions are safe. Preserve every UTF-8 boundary
        // and line ending, including CRLF, for citations and source edits.
        if changed
            && source.bytes().zip(&output).all(|(a, &b)| {
                a == b
                    || (a.is_ascii()
                        && b.is_ascii()
                        && !matches!(a, b'\r' | b'\n')
                        && !matches!(b, b'\r' | b'\n'))
            })
            && let Ok(candidate) = std::str::from_utf8(&output)
        {
            let repaired = parse(candidate)?;
            if !repaired.root_node().has_error()
                || (matches!(self, Self::Cpp)
                    && unchanged_damaged_suffix(&tree, &repaired, source, candidate))
            {
                return Ok((repaired, true));
            }
        }
        Ok((tree, false))
    }
}

// An unrelated error later in the file must not attach a namespace marker
// to the next declaration. Keep the corrected prefix only if all remaining
// damaged top-level items match the original suffix and coverage stays partial.
fn unchanged_damaged_suffix(
    original: &Tree,
    repaired: &Tree,
    source: &str,
    candidate: &str,
) -> bool {
    let Some(last_edit) = source
        .bytes()
        .zip(candidate.bytes())
        .rposition(|(a, b)| a != b)
    else {
        return false;
    };
    let before = original.root_node();
    let after = repaired.root_node();
    let mut old_cursor = before.walk();
    let mut new_cursor = after.walk();
    let mut original_errors = before
        .children(&mut old_cursor)
        .filter(|n| n.has_error() && n.start_byte() > last_edit);
    for item in after.children(&mut new_cursor).filter(|n| n.has_error()) {
        let Some(old) = original_errors.next() else {
            return false;
        };
        if old.kind_id() != item.kind_id() || old.byte_range() != item.byte_range() {
            return false;
        }
    }
    original_errors.next().is_none()
        && crate::parsed_extraction::syntax_recovery(repaired).unrecovered_sites > 0
}
