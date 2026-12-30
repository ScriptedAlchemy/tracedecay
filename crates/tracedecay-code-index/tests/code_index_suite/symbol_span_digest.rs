//! The source each symbol shows. A reader hashes and displays exactly these
//! bytes, so they must follow the declaration and nothing else.

use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;

use crate::production_orchestration::{ActiveControl, applying_owner};
use crate::support::request;

const NESTED_SOURCE: &str = r#"mod outer {
    mod inner {
        struct Repeated;
        #[cfg(unix)]
        impl Repeated {
            fn run() {}
        }
        #[cfg(not(unix))]
        impl Repeated {
            fn run() {}
        }
    }
}
"#;

fn index(source: &str) -> CodeIndexPublishedGenerationV1 {
    applying_owner()
        .build(
            request(&[("file.fixture", "src/lib.rs", "rust", source)]),
            None,
            &ActiveControl,
        )
        .expect("index Rust source")
}

/// Each declaration's kind and the source it shows, outermost first.
fn shown<'s>(
    generation: &CodeIndexPublishedGenerationV1,
    source: &'s str,
) -> Vec<(String, &'s str)> {
    let mut symbols = generation.symbols().symbols.iter().collect::<Vec<_>>();
    symbols.sort_by_key(|symbol| {
        (
            symbol.span.start_byte,
            std::cmp::Reverse(symbol.span.end_byte),
        )
    });
    symbols
        .into_iter()
        .map(|symbol| {
            let span = symbol.span.start_byte as usize..symbol.span.end_byte as usize;
            (symbol.kind.clone(), &source[span])
        })
        .collect()
}

#[test]
fn nested_symbols_keep_identity_and_source_when_lines_move() {
    let shifted_source = format!("\n{NESTED_SOURCE}");
    let base = index(NESTED_SOURCE);
    let shifted = index(&shifted_source);
    for generation in [&base, &shifted] {
        for (kind, name) in [
            ("impl", "src/lib.rs::outer::inner::Repeated"),
            ("method", "src/lib.rs::outer::inner::Repeated::run"),
        ] {
            let matches = generation
                .symbols()
                .symbols
                .iter()
                .filter(|s| s.kind == kind && s.qualified_name == name)
                .collect::<Vec<_>>();
            assert_eq!(matches.len(), 2, "{name}");
            assert_ne!(matches[0].occurrence, matches[1].occurrence);
            assert_ne!(matches[0].identity, matches[1].identity);
        }
    }
    let rows = shown(&base, NESTED_SOURCE);
    let whole = [("module", NESTED_SOURCE)];
    assert_eq!((rows[0].0.as_str(), rows[0].1), whole[0]);
    let implementation =
        "#[cfg(unix)]\n        impl Repeated {\n            fn run() {}\n        }";
    assert!(
        rows.iter()
            .any(|(kind, text)| kind == "impl" && text.trim() == implementation),
        "{rows:?}"
    );
    assert_eq!(rows, shown(&shifted, &shifted_source));

    let (base, shifted) = (&base.symbols().symbols, &shifted.symbols().symbols);
    assert_eq!(base.len(), shifted.len());
    for (before, after) in base.iter().zip(shifted.iter()) {
        assert_eq!(before.occurrence, after.occurrence);
        assert_eq!(before.identity, after.identity);
        assert_eq!(before.start_line + 1, after.start_line);
        assert_eq!(before.line_span, after.line_span);
        assert_eq!(before.span.start_byte + 1, after.span.start_byte);
        assert_eq!(before.span.end_byte + 1, after.span.end_byte);
    }
}

/// Blank text belongs to the declaration it touches, and to no declaration
/// inside or before it.
#[test]
fn unicode_whitespace_widens_only_the_declaration_it_touches() {
    let first = "fn first(&self) {}";
    let second = "fn second(&self) {}";
    let third = "fn third() {}";
    let implementation = format!("impl Inner {{\n        {first}\n        {second}\n    }}");
    let outer = format!("mod outer {{\n    {implementation}\n}}\u{2003}\u{00a0}\u{3000}");
    let next = format!("mod next {{\n    {third}\n}}");
    let source = format!("{outer}{next}");
    let trailing = "\u{2028}\u{2029}";
    let widened = format!("{source}{trailing}");
    let texts = |source: &str| {
        shown(&index(source), source)
            .into_iter()
            .map(|(_, text)| text.to_owned())
            .collect::<Vec<_>>()
    };
    let mut expected = [&outer, &implementation, first, second, &next, third].map(str::to_owned);
    assert_eq!(texts(&source), expected);
    expected[4] = format!("{next}{trailing}");
    assert_eq!(texts(&widened), expected);
}
