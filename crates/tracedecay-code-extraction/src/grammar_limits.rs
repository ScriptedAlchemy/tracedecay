//! Inputs a grammar's own scanner cannot hold.
//!
//! Some external scanners keep their state in fixed buffers and end the process,
//! or write past the end, when a file asks for more. Such a file is changed
//! before it is parsed. Every substitution keeps the byte length and the line
//! breaks, so source positions stay exact.
//!
//! The scanner of every bundled grammar was read for this. The ones not listed
//! here keep no state, or check their bounds.

use std::ops::Range;

use crate::incremental::recovery::Grammar;

/// Tree-sitter gives a scanner 1,024 bytes to save its state between tokens.
/// Markdown saves five bytes and four for every open quote and list item.
const MAX_MARKDOWN_BLOCKS: usize = 200;

/// Kotlin aborts at 1,025 open strings. A string is left open by a template
/// inside it, and stays open for good when the template is malformed, so this
/// bounds the templates in a file rather than how deep they nest.
const MAX_KOTLIN_TEMPLATES: usize = 1_000;

/// Python saves two bytes, one for each of up to 255 open strings and two for
/// every open block, and can write one byte too many.
const MAX_PYTHON_BLOCKS: usize = 380;

/// Ruby saves the length of a heredoc's name in one byte.
const MAX_RUBY_NAME: usize = 255;
/// All the names opened on one line share the 1,024 bytes.
const MAX_RUBY_NAMES_ON_A_LINE: usize = 700;

/// Perl copies a heredoc's name, and the first word of each of its lines, into
/// 1,000 bytes without a check.
const MAX_PERL_WORD: usize = 900;

/// Text to parse in place of a file its grammar cannot hold.
pub(crate) struct Fitted {
    pub(crate) text: String,
    /// Whether code was taken out, rather than respelled.
    pub(crate) incomplete: bool,
}

/// What to parse instead of `source`, or `None` when its grammar can hold it.
pub(crate) fn fit(grammar: Grammar, source: &str) -> Option<Fitted> {
    let mut text = Text {
        source: source.as_bytes(),
        changed: None,
    };
    match grammar {
        Grammar::Kotlin => fit_kotlin(&mut text),
        Grammar::Markdown => fit_markdown(&mut text),
        Grammar::Perl => fit_perl(&mut text),
        Grammar::Python => fit_python(&mut text),
        Grammar::Ruby => fit_ruby(&mut text),
        Grammar::C
        | Grammar::Cpp
        | Grammar::ObjectiveC
        | Grammar::Elixir
        | Grammar::TypeScript
        | Grammar::Fortran
        | Grammar::Other => {}
    }
    text.changed.map(|bytes| Fitted {
        text: String::from_utf8_lossy(&bytes).into_owned(),
        incomplete: !matches!(grammar, Grammar::Perl | Grammar::Ruby),
    })
}

struct Text<'a> {
    source: &'a [u8],
    changed: Option<Vec<u8>>,
}

impl Text<'_> {
    fn at(&self, index: usize) -> u8 {
        self.source.get(index).copied().unwrap_or_default()
    }

    /// Ranges begin and end on character boundaries, so this stays UTF-8.
    fn blank(&mut self, range: Range<usize>) {
        let bytes = self.changed.get_or_insert_with(|| self.source.to_vec());
        for byte in &mut bytes[range] {
            if !matches!(byte, b'\r' | b'\n') {
                *byte = b' ';
            }
        }
    }

    fn line_end(&self, from: usize) -> usize {
        self.source[from..]
            .iter()
            .position(|&byte| byte == b'\n')
            .map_or(self.source.len(), |length| from + length)
    }
}

fn fit_markdown(text: &mut Text<'_>) {
    let (mut open, mut start) = (0, 0);
    while start < text.source.len() {
        let end = text.line_end(start);
        // Every quote and list marker at the head of a line can open a block.
        // Blocks opened above stay open below a marker or two columns each.
        let (mut markers, mut columns) = (0, 0);
        let mut head = text.source[start..end].iter().peekable();
        while let Some(byte) = head.next() {
            match byte {
                b' ' => columns += 1,
                b'\t' => columns += 4,
                b'>' => markers += 1,
                b'0'..=b'9' => {}
                // A list marker ends at a blank. `-----` is a rule.
                b'-' | b'+' | b'*' | b'.' | b')'
                    if head.peek().is_none_or(|byte| byte.is_ascii_whitespace()) =>
                {
                    markers += 1;
                }
                _ => break,
            }
        }
        let blocks = markers + open.min(columns / 2);
        if blocks > MAX_MARKDOWN_BLOCKS {
            text.blank(start..end);
        } else if !text.source[start..end].trim_ascii_end().is_empty() {
            open = blocks;
        }
        start = end + 1;
    }
}

/// Whether the grammar reads a template at this `$`.
fn is_kotlin_template(text: &Text<'_>, at: usize) -> bool {
    let next = text.at(at + 1);
    text.at(at) == b'$' && (next == b'{' || next.is_ascii_alphabetic() || !next.is_ascii())
}

/// Blank every outermost string that would take the file past its templates.
fn fit_kotlin(text: &mut Text<'_>) {
    let length = text.source.len();
    let templates = (0..length)
        .filter(|&at| is_kotlin_template(text, at))
        .count();
    if templates <= MAX_KOTLIN_TEMPLATES {
        return;
    }
    struct Open {
        triple: bool,
        /// Braces open in the template being read, or `None` between templates.
        braces: Option<usize>,
    }
    let mut strings: Vec<Open> = Vec::new();
    let (mut kept, mut pending, mut outermost) = (0, 0, 0);
    let mut at = 0;
    while at < length {
        if is_kotlin_template(text, at) {
            let inside = matches!(strings.last(), Some(Open { braces: None, .. }));
            if inside {
                pending += 1;
                if text.at(at + 1) == b'{' {
                    strings.last_mut().expect("an open string").braces = Some(0);
                }
                at += 2;
                // The rest of a character that began the name.
                while at < length && !text.at(at).is_ascii() {
                    at += 1;
                }
                continue;
            }
            // Outside a string this is an error, unless the scan has lost step.
            if kept < MAX_KOTLIN_TEMPLATES {
                kept += 1;
            } else {
                text.blank(at..at + 1);
            }
        }
        let byte = text.at(at);
        match strings.last_mut() {
            Some(string) if string.braces.is_none() => {
                let triple = text.source[at..].starts_with(b"\"\"\"");
                if byte == b'\\' {
                    at += 2;
                } else if byte == b'"' && (triple || !string.triple) {
                    let end = at;
                    at += 1;
                    if string.triple {
                        while text.at(at) == b'"' {
                            at += 1;
                        }
                    }
                    strings.pop();
                    if strings.is_empty() {
                        if kept + pending > MAX_KOTLIN_TEMPLATES {
                            text.blank(outermost..end);
                        } else {
                            kept += pending;
                        }
                        pending = 0;
                    }
                } else {
                    at += 1;
                }
                continue;
            }
            Some(Open {
                braces: braces @ Some(_),
                ..
            }) => match (byte, braces.unwrap_or_default()) {
                (b'{', depth) => *braces = Some(depth + 1),
                (b'}', depth) => *braces = depth.checked_sub(1),
                _ => {}
            },
            _ => {}
        }
        let rest = &text.source[at..];
        if byte == b'"' {
            let triple = rest.starts_with(b"\"\"\"");
            at += if triple { 3 } else { 1 };
            if strings.is_empty() {
                outermost = at;
            }
            strings.push(Open {
                triple,
                braces: None,
            });
        } else if rest.starts_with(b"//") {
            at = text.line_end(at);
        } else if rest.starts_with(b"/*") {
            at = kotlin_comment_end(text, at);
        } else if [&b"'\\"[..], b"'\"'", b"'{'", b"'}'"]
            .iter()
            .any(|quoted| rest.starts_with(quoted))
        {
            at += 3;
        } else {
            at += 1;
        }
    }
    // The grammar reads a string that never ends to the end of the file.
    if kept + pending > MAX_KOTLIN_TEMPLATES {
        text.blank(outermost..length);
    }
}

fn kotlin_comment_end(text: &Text<'_>, start: usize) -> usize {
    let (mut at, mut depth) = (start + 2, 1);
    while depth > 0 && at < text.source.len() {
        match (text.at(at), text.at(at + 1)) {
            (b'*', b'/') => (at, depth) = (at + 2, depth - 1),
            (b'/', b'*') => (at, depth) = (at + 2, depth + 1),
            _ => at += 1,
        }
    }
    at
}

/// Open blocks have increasing indentation, so a file cannot hold more of them
/// than it has different indentations.
fn fit_python(text: &mut Text<'_>) {
    let mut lines = Vec::new();
    let mut widths = std::collections::BTreeSet::new();
    let mut start = 0;
    while start < text.source.len() {
        // The scanner measures as its loop does, through escaped line breaks.
        let (mut width, mut at) = (0u16, start);
        loop {
            match text.at(at) {
                b' ' => width = width.wrapping_add(1),
                b'\t' => width = width.wrapping_add(8),
                b'\n' | b'\r' | b'\x0c' => width = 0,
                b'\\' if matches!(text.at(at + 1), b'\n' | b'\r') => {
                    at += usize::from(text.source[at + 1..].starts_with(b"\r\n")) + 1;
                }
                _ => break,
            }
            at += 1;
        }
        let at = at.min(text.source.len());
        let end = text.line_end(at);
        widths.insert(width);
        lines.push((width, at..end));
        start = end + 1;
    }
    let Some(&limit) = widths.iter().nth(MAX_PYTHON_BLOCKS) else {
        return;
    };
    for (width, line) in lines {
        if width >= limit {
            text.blank(line);
        }
    }
}

/// `list <<"text"` reads as a heredoc named by the text. Past the longest name
/// it becomes the addition `list + "text"`, which keeps both operands.
fn fit_ruby(text: &mut Text<'_>) {
    let (mut at, mut names) = (0, 0);
    while at + 2 < text.source.len() {
        if text.at(at) == b'\n' {
            names = 0;
        }
        if !text.source[at..].starts_with(b"<<") {
            at += 1;
            continue;
        }
        let word = at + 2 + usize::from(matches!(text.at(at + 2), b'-' | b'~'));
        let rest = &text.source[word.min(text.source.len())..];
        let length = match rest.first() {
            Some(quote @ (b'"' | b'\'' | b'`')) => rest[1..]
                .iter()
                .take(MAX_RUBY_NAME * 4 + 1)
                .take_while(|byte| *byte != quote)
                .filter(|byte| !is_utf8_tail(**byte))
                .count(),
            _ => rest
                .iter()
                .take(MAX_RUBY_NAME * 4 + 1)
                .take_while(|byte| {
                    byte.is_ascii_alphanumeric() || **byte == b'_' || !byte.is_ascii()
                })
                .filter(|byte| !is_utf8_tail(**byte))
                .count(),
        };
        if length > MAX_RUBY_NAME || names + length > MAX_RUBY_NAMES_ON_A_LINE {
            text.blank(at..word);
            if let Some(bytes) = &mut text.changed {
                bytes[at] = b'+';
            }
        } else if length > 0 {
            names += length + 4;
        }
        at = word;
    }
}

fn is_utf8_tail(byte: u8) -> bool {
    byte & 0xc0 == 0x80
}

/// Put a blank into each word that is too long, away from its punctuation.
fn fit_perl(text: &mut Text<'_>) {
    if !text.source.windows(2).any(|pair| pair == b"<<") {
        return;
    }
    let mut start = 0;
    for at in 0..text.source.len() {
        if text.at(at).is_ascii_whitespace() {
            start = at + 1;
        } else if at - start == MAX_PERL_WORD {
            let plain = |index: usize| text.at(index).is_ascii_alphanumeric();
            let cut = (start + MAX_PERL_WORD / 2..at)
                .rev()
                .find(|&index| plain(index - 1) && plain(index) && plain(index + 1));
            let from = cut.unwrap_or_else(|| {
                (start..at)
                    .rev()
                    .find(|&index| !is_utf8_tail(text.at(index)))
                    .unwrap_or(start)
            });
            let mut to = from + 1;
            while is_utf8_tail(text.at(to)) {
                to += 1;
            }
            text.blank(from..to);
            start = to;
        }
    }
}

/// Objective-C can repeatedly reduce the entire open block stack before
/// reporting a syntax error. Bound it before the usual post-parse depth check.
pub(crate) fn objc_blocks_too_deep(source: &str) -> bool {
    let mut bytes = source.bytes().peekable();
    let mut depth = 0usize;
    while let Some(byte) = bytes.next() {
        match byte {
            b'/' if bytes.peek() == Some(&b'/') => {
                bytes.find(|&b| b == b'\n');
            }
            b'/' if bytes.peek() == Some(&b'*') => {
                bytes.next();
                while let Some(b) = bytes.next() {
                    if b == b'*' && bytes.next_if_eq(&b'/').is_some() {
                        break;
                    }
                }
            }
            b'"' | b'\'' => {
                while let Some(b) = bytes.next() {
                    if b == b'\\' {
                        bytes.next();
                    } else if b == byte || b == b'\n' {
                        break;
                    }
                }
            }
            b'{' => {
                depth += 1;
                if depth > crate::depth::MAX_TREE_DEPTH {
                    return true;
                }
            }
            b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fitted(grammar: Grammar, source: &str) -> Option<String> {
        fit(grammar, source).map(|fitted| {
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
