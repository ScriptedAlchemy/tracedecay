use tracedecay_code_extraction::{ImportModuleKindV1, ImportNamespaceV1};
use tracedecay_domain::RelationEdgeKindV1;

use super::binding_facts::{BindingFact, Charge, checkpoint_at, push_fact};
use super::resolution_view::{ResolutionFileFactsV1, ResolutionFileV1};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error};
use crate::chunks::relation_target_kind_is_compatible;

pub(super) fn needs_import_answers(file: &dyn ResolutionFileFactsV1, dependencies: bool) -> bool {
    dependencies || (file.language() == "go" && !file.go_method_sets().is_empty())
}

pub(super) fn pack_module_facts<T: ResolutionFileV1>(
    files: &[T],
    dependencies: bool,
    words: &mut Vec<u8>,
    facts: &mut Vec<BindingFact>,
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    let mut push = |tag, fields: [&str; 4], numbers| {
        push_fact(words, facts, tag, fields, numbers, charge, control)
    };
    for (index, file) in files.iter().enumerate() {
        checkpoint_at(index, control)?;
        let language = file.language();
        let code = match language {
            "python" => 1,
            "go" if !dependencies => 2,
            "java" if !dependencies => 3,
            "ruby" if !dependencies => 4,
            _ => continue,
        };
        let rows = file.binding()?;
        push(
            0,
            [file.logical_path(), "", "", ""],
            [index as u64, code, 0],
        )?;
        // Only Ruby needs caller identities to recover lexical nesting.
        let ruby = language == "ruby";
        let arities = rows.callable_arities();
        for symbol in rows.symbols() {
            let arity = arities
                .binary_search_by(|row| row.occurrence.cmp(&symbol.occurrence))
                .ok()
                .map(|i| arities[i].arity);
            let callable =
                relation_target_kind_is_compatible(RelationEdgeKindV1::Calls, &symbol.kind);
            push(
                1,
                [
                    if ruby { symbol.occurrence.as_str() } else { "" },
                    &symbol.simple_name,
                    &symbol.qualified_name,
                    &symbol.kind,
                ],
                [
                    u64::from(callable),
                    arity.map_or(u64::MAX, |a| u64::from(a.parameters)),
                    u64::from(arity.is_some_and(|a| a.variadic)),
                ],
            )?;
        }
        let emit = needs_import_answers(rows, dependencies);
        for binding in rows.imports() {
            let local = binding.local_name.as_deref();
            let imported = binding.imported_name.as_deref();
            let relative = binding.module_kind == ImportModuleKindV1::ProjectRelative;
            let flags = u64::from(local.is_some())
                | (u64::from(imported.is_some()) << 1)
                | (u64::from(binding.is_public) << 2)
                | (u64::from(binding.is_glob) << 3)
                | (u64::from(relative) << 4)
                | (u64::from(emit) << 5);
            let space = match binding.namespace {
                ImportNamespaceV1::Value => 0,
                ImportNamespaceV1::Type => 1,
                ImportNamespaceV1::SideEffect => 2,
            };
            push(
                2,
                [
                    local.unwrap_or(""),
                    imported.unwrap_or(""),
                    &binding.module_specifier,
                    "",
                ],
                [flags, space, 0],
            )?;
        }
        if dependencies {
            continue;
        }
        for reference in rows.unresolved_references() {
            let name = reference.reference_name.as_str();
            let path = if ruby {
                name.strip_prefix("::")
                    .unwrap_or(name)
                    .split('.')
                    .flat_map(|part| part.split("::"))
                    .all(identifier)
            } else {
                name.split('.').all(identifier)
            };
            let bare_gap = matches!(language, "java" | "ruby") && name.split("::").all(identifier);
            let flags = u64::from(reference.kind == RelationEdgeKindV1::Calls)
                | (u64::from(path) << 1)
                | (u64::from(bare_gap) << 2);
            push(
                3,
                [
                    if ruby {
                        reference.from_occurrence.as_str()
                    } else {
                        ""
                    },
                    name,
                    "",
                    "",
                ],
                [
                    reference.argument_count.map_or(u64::MAX, u64::from),
                    flags,
                    0,
                ],
            )?;
        }
    }
    Ok(())
}

fn identifier(segment: &str) -> bool {
    let body = segment.strip_suffix(['?', '!']).unwrap_or(segment);
    body.starts_with(|c: char| c.is_alphabetic() || c == '_')
        && body.chars().all(|c| c.is_alphanumeric() || c == '_')
}
