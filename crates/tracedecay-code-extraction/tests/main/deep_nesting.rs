//! Every extractor walks syntax recursively. Generated code can nest deeper
//! than any stack, so a file has to lose its deepest part, not the process.

use crate::syntax_read::{SyntaxRead, read_syntax};
use tracedecay_code_extraction::LanguageRegistry;
use tracedecay_code_extraction::incremental::{ParseError, parse_and_extract};

/// The stack that Blood gives an indexing thread. At the nesting limit the Rust
/// extractor uses close to 3 MiB, more than a default thread has.
const INDEX_STACK_BYTES: usize = 16 * 1024 * 1024;
/// The nesting limit that Blood keeps every tree within.
const MAX_TREE_DEPTH: usize = 1_000;
const LEVELS: usize = 6_000;
const CUT: &str = "retained parse incomplete: [NestedTooDeeply]";

/// A quarter of the stack indexing gives a worker, to leave room to spare.
fn on_a_quarter_of_a_worker_stack<T: Send + 'static>(
    name: &str,
    work: impl FnOnce() -> T + Send + 'static,
) -> T {
    std::thread::Builder::new()
        .name(name.to_owned())
        .stack_size(INDEX_STACK_BYTES / 4)
        .spawn(work)
        .expect("test thread")
        .join()
        .expect("no extractor overflows its stack")
}

fn incomplete(source: &str) -> Option<String> {
    parse_and_extract(
        crate::extractor_for("src/deep.rs"),
        "rust",
        "src/deep.rs",
        source,
        0,
    )
    .expect("parse")
    .incomplete
}

/// Source around one deep expression, with a declaration after it.
fn frames() -> Vec<(&'static str, &'static str, &'static str)> {
    vec![
        ("rs", "fn deep() { let a = ", "; }\nfn after() { b(); }\n"),
        (
            "go",
            "package p\n\nfunc deep() { a := ",
            " }\n\nfunc after() { b() }\n",
        ),
        (
            "py",
            "def deep():\n    return ",
            "\n\ndef after():\n    b()\n",
        ),
        (
            "ts",
            "function deep() { return ",
            "; }\nfunction after() { b(); }\n",
        ),
        (
            "tsx",
            "function deep() { return ",
            "; }\nfunction after() { b(); }\n",
        ),
        (
            "js",
            "function deep() { return ",
            "; }\nfunction after() { b(); }\n",
        ),
        (
            "java",
            "class C { void deep() { int a = ",
            "; } void after() { b(); } }\n",
        ),
        (
            "cs",
            "class C { void deep() { int a = ",
            "; } void after() { b(); } }\n",
        ),
        (
            "scala",
            "object C {\n  def deep() = ",
            "\n  def after() = b()\n}\n",
        ),
        ("kt", "fun deep() { val a = ", " }\nfun after() { b() }\n"),
        (
            "swift",
            "func deep() { let a = ",
            " }\nfunc after() { b() }\n",
        ),
        (
            "dart",
            "int deep() { return ",
            "; }\nint after() { return b(); }\n",
        ),
        (
            "c",
            "int deep() { return ",
            "; }\nint after() { return b(); }\n",
        ),
        (
            "cpp",
            "int deep() { return ",
            "; }\nint after() { return b(); }\n",
        ),
        (
            "php",
            "<?php\nfunction deep() { return ",
            "; }\nfunction after() { b(); }\n",
        ),
        ("rb", "def deep\n  a = ", "\nend\n\ndef after\n  b\nend\n"),
        (
            "lua",
            "function deep() return ",
            " end\nfunction after() b() end\n",
        ),
    ]
}

fn parenthesized(levels: usize) -> String {
    format!("{}1{}", "(".repeat(levels), " + 1)".repeat(levels))
}

#[test]
fn a_deep_expression_costs_its_own_part_and_nothing_else() {
    for (extension, before, after) in frames() {
        let source = format!("{before}{}{after}", parenthesized(LEVELS));
        on_a_quarter_of_a_worker_stack(extension, move || {
            let path = format!("deep.{extension}");
            let registry = LanguageRegistry::new();
            let extractor = registry.extractor_for_file(&path).expect("extractor");
            let artifact = extractor.extract_artifact(&path, &source);
            let names = artifact
                .result
                .nodes
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>();
            assert!(
                names.contains(&"deep") && names.contains(&"after"),
                "{path}: {names:?}"
            );
            let last = artifact
                .result
                .nodes
                .iter()
                .find(|node| node.name == "after");
            let line = source[..source.find("after").expect("after")]
                .matches('\n')
                .count();
            assert_eq!(last.expect("after").start_line as usize, line, "{path}");
        });
    }
}

#[test]
fn a_long_scala_line_after_an_outdent_keeps_its_siblings() {
    let entries = "1,".repeat(6_000);
    let source = format!(
        "object C:\n  def helper() =\n    1\n  def wide() = List({entries}2)\n  def after() = 3\n"
    );
    let registry = LanguageRegistry::new();
    let extractor = registry.extractor_for_file("Wide.scala").expect("Scala");
    let result = extractor.extract_artifact("Wide.scala", &source).result;
    for name in ["helper", "wide", "after"] {
        assert!(
            result.nodes.iter().any(|node| node.name == name),
            "{name}: {:?}",
            result.errors
        );
    }
}

#[test]
fn a_parse_says_what_was_nested_too_deeply() {
    on_a_quarter_of_a_worker_stack("cut", || {
        let source = |inner: &str| format!("fn deep() {{ let a = {inner}; }}\nfn after() {{}}\n");
        assert_eq!(
            incomplete(&source(&parenthesized(LEVELS))).as_deref(),
            Some(CUT)
        );
        assert_eq!(incomplete(&source("(1 + 1)")), None);
    });
}

#[test]
fn a_cut_keeps_every_offset_and_the_declarations_beside_it() {
    let nested = format!(
        "{}1{}",
        "(".repeat(MAX_TREE_DEPTH),
        ")".repeat(MAX_TREE_DEPTH)
    );
    let source = format!("fn deep() {{\r\n    let α = {nested};\r\n}}\r\nfn after() {{}}\r\n");
    let parsed = parse_and_extract(crate::extractor_for("a.rs"), "rust", "a.rs", &source, 0)
        .expect("a cut parse");
    // No syntax error: the literal in place of the deep part is valid Rust.
    assert_eq!(parsed.incomplete.as_deref(), Some(CUT));
    let spans: Vec<_> = parsed.artifact.result.nodes[1..]
        .iter()
        .map(|node| {
            (
                node.name.as_str(),
                (node.start_line, node.start_column),
                (node.end_line, node.end_column),
            )
        })
        .collect();
    assert_eq!(
        spans,
        [("deep", (0, 0), (2, 1)), ("after", (3, 0), (3, 13))]
    );
}

/// The read behind the engine's `syntax` method. An indexed file never gets
/// past its document's own refusal, so only this shows that both agree.
#[test]
fn a_syntax_read_names_its_state_and_stops_where_the_document_does() {
    for (file, expected) in [
        (None, "not-indexed"),
        (Some(("definitely-not-registered", "a")), "unsupported"),
    ] {
        let SyntaxRead::Answered { state, nodes, .. } = read_syntax(file, 0) else {
            panic!("{expected} is an answer");
        };
        assert_eq!((state.as_str(), nodes.len()), (expected, 0));
    }
    let blocks = "{-".repeat(5_000);
    // Every newline inside the run scans the rest of it.
    let run = format!("a\n{}b\n", "  \n".repeat(16_384));
    for (language, path, source) in [("objc", "a.m", &blocks), ("elixir", "a.ex", &run)] {
        let refused = SyntaxRead::Refused("parser work limit exceeded".to_owned());
        assert_eq!(read_syntax(Some((language, source)), 0), refused);
        let document = parse_and_extract(crate::extractor_for(path), language, path, source, 0);
        assert_eq!(document.err(), Some(ParseError::WorkLimit), "{language}");
    }
}

/// Shapes that nest in one grammar or another, closed and left open, offered
/// to every extractor. Most are errors in most languages. None may end the
/// process, and none may leave a tree past the limit for an extractor.
#[test]
fn no_shape_of_nesting_overflows_any_extractor() {
    let shapes: &[(&str, &str)] = &[
        ("(", ")"),
        ("[", "]"),
        ("{", "}"),
        ("f(", ")"),
        ("{a:", "}"),
        ("<a>", "</a>"),
        ("if a { ", " }"),
        ("if (a) { ", " }"),
        ("if (a) b; else ", ""),
        ("if a then ", " end"),
        ("a + ", ""),
        ("a.", ""),
        ("-", ""),
        ("not ", ""),
        ("> ", ""),
        ("begin ", " end"),
        ("fn a() { ", " }"),
        ("function a() { ", " }"),
        ("class A { ", " }"),
        ("namespace a { ", " }"),
        ("$(", ")"),
        ("*", "*"),
    ];
    let paths = LanguageRegistry::new()
        .supported_extensions()
        .into_iter()
        .map(|extension| format!("deep.{extension}"))
        .collect::<Vec<_>>();
    let workers = std::thread::available_parallelism().map_or(4, |count| count.get().min(16));
    std::thread::scope(|scope| {
        for worker in 0..workers {
            let paths = &paths;
            scope.spawn(move || {
                for path in paths.iter().skip(worker).step_by(workers) {
                    for &(open, close) in shapes {
                        let source = format!(
                            "{}1{}\n",
                            open.repeat(MAX_TREE_DEPTH + 500),
                            close.repeat(MAX_TREE_DEPTH + 500)
                        );
                        let path = path.clone();
                        let name = format!("{path} {open}");
                        on_a_quarter_of_a_worker_stack(&name, move || {
                            let registry = LanguageRegistry::new();
                            let extractor = registry.extractor_for_file(&path).expect("extractor");
                            let _ = extractor.extract_artifact(&path, &source);
                        });
                    }
                }
            });
        }
    });
}

/// The Kotlin grammar keeps open string templates on a stack of 1,024 and
/// aborts past it, far below the nesting limit. A file must not end the process.
#[test]
fn kotlin_string_templates_past_the_grammar_stack_keep_the_process() {
    for levels in [1_024, 1_025, 3_000] {
        let source = format!(
            "fun deep() {{ val a = {}1{} }}\nfun after() {{ b() }}\n",
            "\"${".repeat(levels),
            "}\"".repeat(levels)
        );
        on_a_quarter_of_a_worker_stack("kotlin templates", move || {
            let registry = LanguageRegistry::new();
            let extractor = registry.extractor_for_file("deep.kt").expect("extractor");
            let artifact = extractor.extract_artifact("deep.kt", &source);
            assert!(
                artifact
                    .result
                    .nodes
                    .iter()
                    .any(|node| node.name == "after"),
                "{levels}"
            );
        });
    }
}

/// Other files that ask a grammar's scanner to save more than it has room for.
/// Each ended the process, or wrote past a buffer, before it was fitted.
#[test]
fn no_file_overruns_the_state_of_its_scanner() {
    let blocks = (1..=520).fold("def deep():\n".to_owned(), |text, level| {
        text + &" ".repeat(level) + "if a:\n"
    });
    let line = "A".repeat(3_000);
    let text = "some words ".repeat(300);
    let sources = [
        // Each malformed template leaves one string open for good.
        (
            "kt",
            "fun deep() { val a = \"${ ) }\" }\n".repeat(3_000) + "fun after() { b() }\n",
            false,
        ),
        (
            "py",
            format!(
                "{blocks}{}c = \"x\"\ndef after():\n    b()\n",
                " ".repeat(521)
            ),
            true,
        ),
        (
            "pl",
            format!("sub deep {{ my $a = <<EOT;\n{line}\nEOT\n}}\nsub after {{ b(); }}\n"),
            true,
        ),
        (
            "pl",
            format!("sub deep {{ my $a = <<{line};\nx\n}}\nsub after {{ b(); }}\n"),
            false,
        ),
        (
            "rb",
            format!("def deep(out)\n  out <<\"{text}\"\nend\ndef after\n  b\nend\n"),
            true,
        ),
    ];
    for (extension, source, keeps_after) in sources {
        on_a_quarter_of_a_worker_stack(extension, move || {
            let path = format!("deep.{extension}");
            let registry = LanguageRegistry::new();
            let extractor = registry.extractor_for_file(&path).expect("extractor");
            let nodes = extractor.extract_artifact(&path, &source).result.nodes;
            assert!(
                !keeps_after || nodes.iter().any(|node| node.name == "after"),
                "{path}: {:?}",
                nodes.iter().map(|node| &node.name).collect::<Vec<_>>()
            );
        });
    }
}

/// Repairs read a tree before it is cut, on whatever thread asked for it.
#[test]
fn a_repair_never_climbs_a_tree_past_the_limit() {
    let tags = |levels: usize| {
        format!(
            "function deep() {{ return {}x{}; }}\nfunction after() {{ b(; }}\n",
            "<a>".repeat(levels),
            "</a>".repeat(levels)
        )
    };
    for language in ["javascript", "typescript", "tsx"] {
        let source = tags(20_000);
        on_a_quarter_of_a_worker_stack(language, move || {
            let file = Some((language, source.as_str()));
            // The document's work limit may refuse such a file, but nothing else.
            if let SyntaxRead::Refused(reason) = read_syntax(file, 0) {
                assert_eq!(reason, "parser work limit exceeded");
            }
        });
    }
}

/// A macro body is one flat token tree to the file's parse and is parsed
/// again as items. That second tree can be deep even when the first is not.
#[test]
fn a_macro_body_that_parses_deep_keeps_the_process() {
    let source = format!(
        "m! {{\n    fn inner() -> i32 {{ 1{} }}\n}}\nfn after() {{}}\n",
        " + 1".repeat(LEVELS * 4)
    );
    on_a_quarter_of_a_worker_stack("macro body", move || {
        let registry = LanguageRegistry::new();
        let extractor = registry.extractor_for_file("deep.rs").expect("extractor");
        let artifact = extractor.extract_artifact("deep.rs", &source);
        assert!(
            artifact
                .result
                .nodes
                .iter()
                .any(|node| node.name == "after")
        );
    });
}

#[test]
fn a_leaf_at_the_depth_limit_is_kept_but_its_parent_would_be_cut() {
    // The integer is four edges below the root before adding parentheses:
    // source_file → function_item → block → let_declaration → integer_literal.
    let at_limit = MAX_TREE_DEPTH - 4;
    let nested = |levels| {
        incomplete(&format!(
            "fn deep() {{ let a = {}1{}; }}\n",
            "(".repeat(levels),
            ")".repeat(levels)
        ))
    };
    assert_eq!(nested(at_limit), None);
    assert_eq!(nested(at_limit + 1).as_deref(), Some(CUT));
}

#[test]
fn an_ordinary_depth_is_left_alone() {
    let source = format!("fn deep() {{ let a = {}; }}\n", parenthesized(400));
    assert_eq!(incomplete(&source), None);
}
