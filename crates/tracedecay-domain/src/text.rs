//! UTF-8, whitespace, and path-text cuts shared by crates that sit below the
//! runtime kernel.
//!
//! Boundary behavior is the contract: a byte budget that lands inside a
//! multibyte character walks back, and an empty budget or an empty string
//! stays empty. Callers that trim, mark truncation, or refuse a mid-character
//! budget still do that themselves.

/// Replace `//` and `/* … */` comments in JSON-with-comments (`tsconfig.json`,
/// editor settings) with spaces, leaving string contents and every newline in
/// place.
///
/// The output has the same byte length and line structure as the input, so a
/// strict JSON parser accepts it and any value it locates is at the same
/// offset in the original text.
#[must_use]
pub fn blank_json_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(current) = chars.next() {
        match current {
            '"' => {
                out.push(current);
                while let Some(inner) = chars.next() {
                    out.push(inner);
                    match inner {
                        '\\' => {
                            if let Some(escaped) = chars.next() {
                                out.push(escaped);
                            }
                        }
                        '"' => break,
                        _ => {}
                    }
                }
            }
            '/' if chars.peek() == Some(&'/') => {
                out.push(' ');
                for inner in chars.by_ref() {
                    if inner == '\n' {
                        out.push('\n');
                        break;
                    }
                    out.push(' ');
                }
            }
            '/' if chars.peek() == Some(&'*') => {
                out.push(' ');
                let mut previous = '\0';
                for inner in chars.by_ref() {
                    out.push(if inner == '\n' { '\n' } else { ' ' });
                    if previous == '*' && inner == '/' {
                        break;
                    }
                    previous = inner;
                }
            }
            _ => out.push(current),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::blank_json_comments;

    #[test]
    fn json_comments_become_spaces_and_keep_offsets_and_strings() {
        let text = "{\n // a\n \"url\": \"http://x/y\", /* b\n c */ \"n\": 1\n}";
        let blanked = blank_json_comments(text);
        assert_eq!(blanked.len(), text.len());
        assert_eq!(blanked.matches('\n').count(), text.matches('\n').count());
        assert_eq!(
            blanked,
            "{\n     \n \"url\": \"http://x/y\",     \n      \"n\": 1\n}"
        );
        assert_eq!(
            blank_json_comments("\"//not a comment\""),
            "\"//not a comment\""
        );
        assert_eq!(
            blank_json_comments("\"esc\\\" // still\""),
            "\"esc\\\" // still\""
        );
    }
}
