use std::borrow::Cow;

use crate::grammar_limits::{Component, component_script};
use crate::incremental::ParseError;
use crate::item_extraction::extract_items;
use crate::parsed_extraction::{
    ParsedExtractionArtifactV1, ParsedExtractionDisposition, ParsedExtractionResetReason,
    ParsedExtractionScope,
};
use crate::{ExtractionArtifactV1, LanguageExtractor, ts_provider};
use tree_sitter::Tree;

unsafe extern "C" {
    fn td_ts_test_signature(signature: *const u8, len: usize) -> u32;
}

pub fn is_test_framework_call_signature(signature: &str) -> bool {
    // The predicate borrows the signature only for this call.
    unsafe { td_ts_test_signature(signature.as_ptr(), signature.len()) == 1 }
}

pub struct TypeScriptExtractor;

impl TypeScriptExtractor {
    /// Parse with the same grammar policy as graph and retained extraction.
    /// Grammar failures remain errors; callers must also inspect syntax errors
    /// on the returned tree when complete coverage is required. `path` may be
    /// a bare extension.
    pub fn parse_source(source: &str, path: &str) -> Result<Tree, String> {
        let key = ts_provider::grammar_key("TypeScript", path);
        let label = match key.as_str() {
            "tsx" => "TSX",
            "typescript" => "TypeScript",
            "javascript" => "JavaScript",
            other => other,
        };
        ts_provider::parse_extractor_source_with_labeled_lookup(&key, label, source)
    }
}

impl LanguageExtractor for TypeScriptExtractor {
    fn extensions(&self) -> &[&str] {
        &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]
    }

    fn language_name(&self) -> &'static str {
        "TypeScript"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1 {
        // A binding or write outside the changed region can invalidate receiver proofs.
        let mut result = extract_items(
            file_path,
            source,
            tree,
            ParsedExtractionScope::FullDocument,
            47,
        );
        if matches!(scope, ParsedExtractionScope::ChangedRegions(_)) {
            result.disposition = ParsedExtractionDisposition::Reset {
                reason: ParsedExtractionResetReason::ModuleBindingsChanged,
            };
        }
        result
    }

    fn extract_declarations(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        let Ok(tree) = Self::parse_source(source, file_path) else {
            return self.extract_artifact(file_path, source);
        };
        extract_items(
            file_path,
            source,
            &tree,
            ParsedExtractionScope::FullDocument,
            48,
        )
        .artifact
    }
}

macro_rules! component_extractor {
    ($extractor:ident, $component:ident, $extension:literal) => {
        /// Reads the TypeScript that a component embeds in its markup.
        pub struct $extractor;

        impl LanguageExtractor for $extractor {
            fn extensions(&self) -> &[&str] {
                &[$extension]
            }

            fn language_name(&self) -> &'static str {
                stringify!($component)
            }

            fn prepare_parse_source<'a>(
                &self,
                source: &'a str,
            ) -> Result<Cow<'a, str>, ParseError> {
                crate::observe::measure_language(|| component_script(Component::$component, source))
            }

            /// Only the script may supply text, so markup never reaches a row.
            fn extract_parsed_artifact_prepared(
                &self,
                file_path: &str,
                _source: &str,
                parsed_source: &str,
                tree: &Tree,
                scope: ParsedExtractionScope<'_>,
            ) -> ParsedExtractionArtifactV1 {
                TypeScriptExtractor.extract_parsed_artifact_prepared(
                    file_path,
                    parsed_source,
                    parsed_source,
                    tree,
                    scope,
                )
            }
        }
    };
}

component_extractor!(AstroExtractor, Astro, "astro");
component_extractor!(SvelteExtractor, Svelte, "svelte");

#[cfg(test)]
mod component_tests {
    use super::{AstroExtractor, SvelteExtractor};
    use crate::LanguageExtractor;

    #[test]
    fn a_component_keeps_its_script_at_the_original_bytes() {
        let script = "const résumé = \"界\";";
        let astro = format!("---\r\n{script}\r\n---\r\n<h1>界</h1>\r\n");
        let svelte = format!("<script lang=\"ts\">\r\n{script}\r\n</script>\r\n<h1>界</h1>\r\n");
        let cases: [(&dyn LanguageExtractor, &str); 2] =
            [(&AstroExtractor, &astro), (&SvelteExtractor, &svelte)];
        for (extractor, source) in cases {
            let prepared = extractor.prepare_parse_source(source).unwrap();
            assert_eq!(prepared.trim(), script);
            assert_eq!(prepared.find(script), source.find(script));
            assert_eq!(prepared.len(), source.len());
            let breaks = |text: &str| {
                text.match_indices(['\r', '\n'])
                    .map(|(at, _)| at)
                    .collect::<Vec<_>>()
            };
            assert_eq!(breaks(&prepared), breaks(source));
        }
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static SCOPE_LOOKUP_NODE_VISITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
mod value_use_tests {
    use super::TypeScriptExtractor;
    use crate::ExtractionArtifactV1;
    use crate::LanguageExtractor;
    use crate::types::EdgeKind;

    #[test]
    fn unfinished_namespace_keeps_existing_owners_and_reference_order() {
        let source = "export function keep() { emit(); }
import { render } from './view';
function draw(x: Widget) { render(x); }
namespace Pending";
        let result = TypeScriptExtractor
            .extract_artifact("edit.ts", source)
            .result;
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(result.nodes.iter().any(|node| node.name == "keep"));
        assert!(
            result
                .nodes
                .iter()
                .any(|node| node.name == "Pending" && node.signature.is_none())
        );
        let names = result
            .unresolved_refs
            .iter()
            .map(|r| r.reference_name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names, ["emit", "./view", "Widget", "render"]);
    }

    #[test]
    fn a_declaration_walk_finds_every_declaration_and_records_no_calls() {
        let source = r#"
import { run } from './run';
export const schema = z.object({ id: z.string() });
export class Store { read(id: string): Row { return this.rows.get(id); } rows = new Map(); }
export function outer() { function inner() { run(); } return inner(); }
interface Row { id: string; load(): void }
namespace Inner { run(); export const nested = () => run(); }
describe('a suite', () => { it('a case', () => { run(schema); }); });
run(schema);
"#;
        let names = |artifact: ExtractionArtifactV1| {
            artifact
                .result
                .nodes
                .into_iter()
                .map(|node| (node.kind, node.name, node.start_line))
                .collect::<Vec<_>>()
        };
        let walked = TypeScriptExtractor.extract_declarations("a.ts", source);
        let full = TypeScriptExtractor.extract_artifact("a.ts", source);
        let calls = |artifact: &ExtractionArtifactV1| artifact.result.unresolved_refs.len();
        assert!(calls(&walked) < calls(&full));
        let mut walked = names(walked);
        walked.sort_by(|a, b| (a.2, &a.1).cmp(&(b.2, &b.1)));
        let mut full = names(full);
        full.sort_by(|a, b| (a.2, &a.1).cmp(&(b.2, &b.1)));
        assert_eq!(walked, full);
    }

    #[test]
    fn callbacks_and_dispatch_tables_are_uses_without_call_claims() {
        let source = r#"
import { compare as byId } from './order';
import type { Absent } from './types';
const handlers = { render, layout: arrange, renderKey: 'render' };
function draw(rows, override) {
    rows.sort(byId).map(render);
    const layout = override ?? arrange;
    return <Button onClick={render} />;
}
function render() {}
const arrange = () => {};
function shadow(render, rows) { rows.map(render); }
function other(rows) { rows.map(unknown); rows.map(Absent); }
"#;
        let result = TypeScriptExtractor
            .extract_artifact("view.tsx", source)
            .result;
        let mut values: Vec<_> = result
            .unresolved_refs
            .iter()
            .filter(|r| r.reference_kind == EdgeKind::Uses)
            .map(|r| r.reference_name.as_str())
            .collect();
        values.sort_unstable();
        assert_eq!(
            values,
            [
                "./order", "./types", "arrange", "arrange", "byId", "render", "render", "render"
            ]
        );
        assert!(
            !result
                .unresolved_refs
                .iter()
                .any(|r| r.reference_kind == EdgeKind::Calls
                    && matches!(r.reference_name.as_str(), "render" | "arrange" | "byId"))
        );
    }
}

#[cfg(test)]
mod receiver_tests {
    use super::{SCOPE_LOOKUP_NODE_VISITS, TypeScriptExtractor};
    use crate::LanguageExtractor;
    use crate::TypeScriptTypeRowV1;

    fn repeated_receiver_walk(calls: usize, written: bool) -> usize {
        let mut source =
            String::from("class Worker { push(value: number) {} }\nexport function collect() { ");
        source.push_str(if written {
            "let receiver: Worker = new Worker(); "
        } else {
            "const receiver = new Worker(); "
        });
        for _ in 0..calls {
            source.push_str("if (true) { receiver.push(1); }");
        }
        if written {
            source.push_str("receiver = new Worker();");
        }
        source.push_str("}\n");
        SCOPE_LOOKUP_NODE_VISITS.with(|visits| visits.set(0));
        let artifact = TypeScriptExtractor.extract_artifact("repeated.ts", &source);
        let visits = SCOPE_LOOKUP_NODE_VISITS.with(|visits| visits.replace(0));
        assert!(
            artifact.result.errors.is_empty(),
            "{:?}",
            artifact.result.errors
        );
        assert_eq!(
            artifact
                .result
                .unresolved_refs
                .iter()
                .filter(|reference| reference.reference_name == "receiver.push")
                .count(),
            calls,
            "the extraction retains every source call site",
        );
        assert_eq!(
            artifact
                .typescript_types
                .iter()
                .filter(|row| matches!(row.row, TypeScriptTypeRowV1::ReceiverCall { .. }))
                .count(),
            if written { 0 } else { calls },
            "a write anywhere in the binding scope still refuses every receiver proof",
        );
        visits
    }

    #[test]
    fn repeated_receiver_scope_walks_grow_with_source_size() {
        for written in [false, true] {
            let small = repeated_receiver_walk(128, written);
            let large = repeated_receiver_walk(256, written);
            assert!(small > 0);
            assert!(
                large <= small * 3,
                "doubling receiver sites must not rescan the whole scope per call: {small} -> {large}, written={written}",
            );
        }
    }

    #[test]
    fn module_scope_walks_are_shared_by_every_declaration() {
        let visits = |count: usize| {
            let source = (0..count)
                .map(|i| format!("export const row{i} = z.lazy(() => row{i});\nexport function f{i}(): Row {{ return z.row(); }}\n"))
                .collect::<String>();
            SCOPE_LOOKUP_NODE_VISITS.with(|visits| visits.set(0));
            TypeScriptExtractor.extract_artifact("declarations.ts", &source);
            SCOPE_LOOKUP_NODE_VISITS.with(|visits| visits.replace(0))
        };
        let (small, large) = (visits(64), visits(128));
        assert!(small > 0);
        assert!(
            large <= small * 3,
            "doubling declarations must not rescan the module for each one: {small} -> {large}",
        );
    }

    fn distinct_receiver_walk(calls: usize, written: bool) -> usize {
        let mut source =
            String::from("class Worker { push(value: number) {} }\nexport function collect() { ");
        for index in 0..calls {
            if written && index == 0 {
                source.push_str("let receiver0: Worker = new Worker(); receiver0.push(1);");
            } else {
                source.push_str(&format!(
                    "const receiver{index} = new Worker(); receiver{index}.push(1);"
                ));
            }
        }
        if written {
            source.push_str("receiver0 = new Worker();");
        }
        source.push_str("}\n");
        SCOPE_LOOKUP_NODE_VISITS.with(|visits| visits.set(0));
        let artifact = TypeScriptExtractor.extract_artifact("distinct.ts", &source);
        let visits = SCOPE_LOOKUP_NODE_VISITS.with(|visits| visits.replace(0));
        assert!(
            artifact.result.errors.is_empty(),
            "{:?}",
            artifact.result.errors
        );
        assert_eq!(
            artifact
                .result
                .unresolved_refs
                .iter()
                .filter(|reference| reference.reference_name.ends_with(".push"))
                .count(),
            calls,
        );
        assert_eq!(
            artifact
                .typescript_types
                .iter()
                .filter(|row| matches!(row.row, TypeScriptTypeRowV1::ReceiverCall { .. }))
                .count(),
            calls - usize::from(written),
            "a write to one name must not erase proof for its peers",
        );
        visits
    }

    #[test]
    fn distinct_receiver_scope_walks_grow_with_source_size() {
        for written in [false, true] {
            let small = distinct_receiver_walk(128, written);
            let large = distinct_receiver_walk(256, written);
            assert!(small > 0);
            assert!(
                large <= small * 3,
                "doubling receiver names must not rescan the whole scope per name: {small} -> {large}, written={written}",
            );
        }
    }

    #[test]
    fn cached_receiver_scope_keeps_call_site_order_and_inner_shadows() {
        let source = "class Worker { push() {} }\nfunction run() { receiver.push(); const receiver = new Worker(); receiver.push(); { const receiver = unknownValue; receiver.push(); } receiver.push(); }";
        let artifact = TypeScriptExtractor.extract_artifact("scopes.ts", source);
        assert!(artifact.result.errors.is_empty());
        let sites = artifact
            .typescript_types
            .iter()
            .filter_map(|row| match row.row {
                TypeScriptTypeRowV1::ReceiverCall { span, .. } => Some(span.start_byte as usize),
                _ => None,
            })
            .collect::<Vec<_>>();
        let calls = source
            .match_indices("receiver.push")
            .map(|(start, _)| start)
            .collect::<Vec<_>>();
        assert_eq!(calls.len(), 4);
        assert_eq!(sites, vec![calls[1], calls[3]]);
    }
}

#[cfg(test)]
mod literal_tests {
    use crate::{LanguageExtractor, TypeScriptExtractor};

    fn decode(literal: &str) -> Result<Option<String>, String> {
        let source = format!("const value = require({literal});");
        let artifact = TypeScriptExtractor.extract_artifact("input.ts", &source);
        if let Some(error) = artifact.result.errors.into_iter().next() {
            assert!(
                error.starts_with("TypeScript import literal at "),
                "{error}"
            );
            assert!(artifact.imports.is_empty(), "{literal}");
            return Err(error);
        }
        Ok(artifact
            .imports
            .into_iter()
            .next()
            .map(|row| row.module_specifier))
    }

    #[test]
    fn parser_literals_decode_escapes_and_unicode_as_values() {
        for (literal, expected) in [
            (r#""./es\x63aped""#, "./escaped"),
            (r#"'./\u0063afé'"#, "./café"),
            (r#"'./quo\'ted'"#, "./quo'ted"),
            (r#""./back\\slash""#, "./back\\slash"),
            (r#""./\uD83D\uDE80""#, "./🚀"),
            (r#"`./\u{1F680}-lazy`"#, "./🚀-lazy"),
            (r#""./\u{D83D}\u{DE80}""#, "./🚀"),
            (r#""\0x""#, "\0x"),
            (r#""\b\t\n\v\f\r""#, "\u{8}\t\n\u{b}\u{c}\r"),
            (r#""\q\/\$""#, "q/$"),
            ("''", ""),
            ("``", ""),
        ] {
            assert_eq!(decode(literal), Ok(Some(expected.to_owned())), "{literal}");
        }
    }

    #[test]
    fn parser_literals_cook_line_continuations_and_template_newlines() {
        for newline in ["\n", "\r\n", "\r", "\u{2028}", "\u{2029}"] {
            let literal = format!("'./line\\{newline}continued'");
            assert_eq!(decode(&literal), Ok(Some("./linecontinued".to_owned())));
        }
        assert_eq!(
            decode("`first\r\nsecond\rthird`"),
            Ok(Some("first\nsecond\nthird".to_owned()))
        );
        assert_eq!(decode(r#"`\${name}`"#), Ok(Some("${name}".to_owned())));
    }

    #[test]
    fn substitutions_are_expressions_and_invalid_values_have_coverage_errors() {
        assert_eq!(decode("`./${name}`"), Ok(None));
        for literal in [
            r#"'./\uD800'"#,
            r#"'./\uDC00'"#,
            r#"'./\u{110000}'"#,
            r#"'./\056legacy'"#,
            r#"'./\08legacy'"#,
            r#"'./\09legacy'"#,
            r#"'./\8legacy'"#,
            r#"'./\9legacy'"#,
        ] {
            assert!(decode(literal).is_err(), "{literal}");
        }
    }
}
