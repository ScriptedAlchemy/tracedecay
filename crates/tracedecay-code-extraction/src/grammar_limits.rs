//! Inputs a grammar's own scanner cannot hold.
//!
//! Some external scanners keep their state in fixed buffers and end the process,
//! or write past the end, when a file asks for more. Such a file is changed
//! before it is parsed. Every substitution keeps the byte length and the line
//! breaks, so source positions stay exact.
//!
//! The scanner of every bundled grammar was read for this. The ones not listed
//! here keep no state, or check their bounds.

use crate::depth::MAX_TREE_DEPTH;
use crate::incremental::{ParseError, recovery::Grammar};

unsafe extern "C" {
    fn td_fit_grammar(
        kind: u32,
        source: *const u8,
        source_len: usize,
        output: *mut u8,
        output_len: usize,
    ) -> u32;
    fn td_objc_depth(source: *const u8, source_len: usize, max_depth: u64) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Text to parse in place of a file its grammar cannot hold.
pub(crate) struct Fitted {
    pub(crate) text: String,
    /// Whether code was taken out, rather than respelled.
    pub(crate) incomplete: bool,
}

/// What to parse instead of `source`, or `None` when its grammar can hold it.
pub(crate) fn fit(grammar: Grammar, source: &str) -> Result<Option<Fitted>, ParseError> {
    let kind = match grammar {
        Grammar::Markdown => 1,
        Grammar::Kotlin => 2,
        Grammar::Python => 3,
        Grammar::Ruby => 4,
        Grammar::Perl => 5,
        Grammar::C
        | Grammar::Cpp
        | Grammar::ObjectiveC
        | Grammar::Elixir
        | Grammar::TypeScript
        | Grammar::Fortran
        | Grammar::Other => return Ok(None),
    };
    // SAFETY: the source and exclusive output are disjoint, and Blood retains
    // neither slice beyond the call. An empty output requests a read-only probe.
    let run = |output: &mut [u8]| unsafe {
        let status = td_fit_grammar(
            kind,
            source.as_ptr(),
            source.len(),
            output.as_mut_ptr(),
            output.len(),
        );
        (status, blood_last_trap_code())
    };
    match run(&mut []) {
        (1, 0) => return Ok(None),
        (2, 0) if !source.is_empty() => {}
        (status, trap) => return Err(ParseError::GrammarFitFailed { status, trap }),
    }
    let mut output = source.as_bytes().to_vec();
    match run(&mut output) {
        (2, 0) => Ok(Some(Fitted {
            text: String::from_utf8(output).map_err(|_| ParseError::PreparedSourceShapeMismatch)?,
            incomplete: !matches!(grammar, Grammar::Perl | Grammar::Ruby),
        })),
        (status, trap) => Err(ParseError::GrammarFitFailed { status, trap }),
    }
}

/// Bound Objective-C blocks before the usual post-parse depth check.
pub(crate) fn objc_blocks_too_deep(source: &str) -> Result<bool, ParseError> {
    // SAFETY: Blood only reads the source for the duration of this call.
    let (status, trap) = unsafe {
        let status = td_objc_depth(source.as_ptr(), source.len(), MAX_TREE_DEPTH as u64);
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(false),
        (2, 0) => Ok(true),
        _ => Err(ParseError::GrammarFitFailed { status, trap }),
    }
}

#[cfg(test)]
mod tests {
    use super::{Grammar, MAX_TREE_DEPTH, fit, objc_blocks_too_deep};

    const MAX_MARKDOWN_BLOCKS: usize = 200;
    const MAX_KOTLIN_TEMPLATES: usize = 1_000;
    const MAX_PYTHON_BLOCKS: usize = 380;
    const MAX_RUBY_NAME: usize = 255;
    const MAX_PERL_WORD: usize = 900;

    #[test]
    fn objc_counts_only_open_blocks_at_the_depth_limit() {
        let mut source = String::from("}}");
        source.push_str(&"{".repeat(MAX_TREE_DEPTH));
        source.push_str("/* { **/ // {\n'{' \"\\\"{\\\n{\" }{");
        assert!(!objc_blocks_too_deep(&source).unwrap());
        source.push_str("\"unterminated\n{");
        assert!(objc_blocks_too_deep(&source).unwrap());
    }

    fn fitted(grammar: Grammar, source: &str) -> Option<String> {
        fit(grammar, source).unwrap().map(|fitted| {
            assert_eq!(
                fitted.incomplete,
                !matches!(grammar, Grammar::Perl | Grammar::Ruby)
            );
            assert_eq!(fitted.text.len(), source.len());
            let breaks = |text: &str| {
                text.bytes()
                    .enumerate()
                    .filter(|(_, byte)| matches!(byte, b'\r' | b'\n'))
                    .collect::<Vec<_>>()
            };
            assert_eq!(breaks(&fitted.text), breaks(source));
            fitted.text
        })
    }

    #[test]
    fn markdown_loses_only_the_lines_its_grammar_cannot_hold() {
        let rule = format!("Title\n{}\n", "-".repeat(400));
        let code = format!("- a\n{}deep code\n", " ".repeat(900));
        let nested = "> ".repeat(MAX_MARKDOWN_BLOCKS) + "a\n";
        for kept in [&rule, &code, &nested] {
            assert_eq!(fitted(Grammar::Markdown, kept), None);
        }
        let quotes = ">".repeat(MAX_MARKDOWN_BLOCKS + 1);
        let source = format!("# Before\r\n{quotes} \u{e9}\r\n# After\r\n");
        let read = fitted(Grammar::Markdown, &source).expect("cut");
        assert!(read.starts_with("# Before\r\n ") && read.ends_with("\r\n# After\r\n"));
        assert!(!read.contains('>'));
        assert_eq!(fitted(Grammar::Other, &source), None);
        // A list can also nest one line at a time.
        let steps = (0..400).fold(String::new(), |list, level| {
            list + &"  ".repeat(level) + "- a\n"
        });
        let kept = fitted(Grammar::Markdown, &steps)
            .expect("cut")
            .matches('-')
            .count();
        assert!(
            (MAX_MARKDOWN_BLOCKS / 2..=MAX_MARKDOWN_BLOCKS).contains(&kept),
            "{kept}"
        );
    }

    #[test]
    fn kotlin_loses_only_the_strings_past_its_templates() {
        let line = "val a = \"$b \\$c ${d(\"}\", '\"')} \u{e9}\" // \"$\n";
        // Three templates a line by the quick count, two by the exact one.
        assert_eq!(fitted(Grammar::Kotlin, &line.repeat(300)), None);
        assert_eq!(fitted(Grammar::Kotlin, &line.repeat(500)), None);
        let read = fitted(Grammar::Kotlin, &line.repeat(501)).expect("cut");
        assert!(read.starts_with(&line.repeat(500)));
        let last = &read[line.len() * 500..];
        assert!(last.starts_with("val a = \" ") && last.ends_with("\" // \"$\n"));
        assert!(!last.contains("d("));

        let deep = format!(
            "val a = {}1{}\nval b = \"$c\"\n",
            "\"${".repeat(3_000),
            "}\"".repeat(3_000)
        );
        let read = fitted(Grammar::Kotlin, &deep).expect("cut");
        assert_eq!(read.matches('"').count(), 4);
        assert!(read.ends_with("\"\nval b = \"$c\"\n"));
        let open = "val a = \"${ ) ".repeat(2_000);
        let read = fitted(Grammar::Kotlin, &open).expect("cut");
        assert!(read.matches("${").count() <= MAX_KOTLIN_TEMPLATES);
    }

    #[test]
    fn python_loses_only_the_blocks_past_its_limit() {
        let nested = |levels: usize| {
            (0..levels).fold(String::new(), |text, level| {
                text + &" ".repeat(level) + "if a:\n"
            }) + "b = 1\n"
        };
        assert_eq!(fitted(Grammar::Python, &nested(MAX_PYTHON_BLOCKS)), None);
        let read = fitted(Grammar::Python, &nested(600)).expect("cut");
        assert_eq!(read.matches("if a:").count(), MAX_PYTHON_BLOCKS);
        assert!(read.ends_with("\nb = 1\n"));
        // One line far to the right is not a deep block.
        let wide = format!("f(a,\n{}b)\n", " ".repeat(5_000));
        assert_eq!(fitted(Grammar::Python, &wide), None);
        // An escaped line break carries the width on.
        let carried = (0..600).fold(String::new(), |text, level| {
            text + &" ".repeat(level / 2) + "\\\r\n" + &" ".repeat(level - level / 2) + "if a:\n"
        });
        assert!(fitted(Grammar::Python, &carried).is_some());
    }

    #[test]
    fn ruby_adds_the_text_it_cannot_read_as_a_heredoc_name() {
        let named = |length: usize| format!("a <<~{0}\nb\n{0}\n", "E".repeat(length));
        assert_eq!(fitted(Grammar::Ruby, &named(MAX_RUBY_NAME)), None);
        assert!(fitted(Grammar::Ruby, &named(MAX_RUBY_NAME + 1)).is_some());
        let long = "\u{e9} text ".repeat(60);
        let source = format!("out <<\"{long}\"\nout << \"{long}\"\n");
        let expected = source.replacen("<<", "+ ", 1);
        assert_eq!(fitted(Grammar::Ruby, &source), Some(expected));
        let many = format!(
            "f({})\n",
            vec![format!("<<{}", "E".repeat(200)); 5].join(", ")
        );
        let read = fitted(Grammar::Ruby, &many).expect("cut");
        assert_eq!(read.matches("<<").count(), 3);
    }

    #[test]
    fn perl_breaks_only_words_its_grammar_cannot_copy() {
        let data = "A".repeat(3_000);
        let source = format!("my $a = <<EOT;\n{data}\nEOT\n");
        let read = fitted(Grammar::Perl, &source).expect("cut");
        assert!(
            read.split_whitespace()
                .all(|word| word.len() <= MAX_PERL_WORD)
        );
        assert_eq!(read.matches('A').count(), 3_000 - 3);
        let quoted = format!("print <<EOT, f(\"{}\");\n", "a".repeat(950));
        let read = fitted(Grammar::Perl, &quoted).expect("cut");
        assert_eq!(read.matches('"').count(), 2);
        let wide = format!("<<EOT;\n{}\nEOT\n", "\u{4e2d}".repeat(1_500));
        assert!(
            !fitted(Grammar::Perl, &wide)
                .expect("cut")
                .contains('\u{fffd}')
        );
        assert_eq!(
            fitted(Grammar::Perl, &format!("my $a = \"{data}\";\n")),
            None
        );
    }
}
