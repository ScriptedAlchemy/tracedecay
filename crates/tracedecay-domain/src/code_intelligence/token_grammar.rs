//! Typed surface over Blood's technical token grammar.
//!
//! `engine/blood/technical_tokens.blood` owns the grammar. Extraction scans
//! with it and `ExactTechnicalTermV1` minting validates against it, so exact
//! admission can never accept a term shape the extractor would not mint.

use super::search::ExactTechnicalTermKindV1;
use crate::research::DomainError;
use crate::text::{NativeScanErrorV1, settle_scan};

unsafe extern "C" {
    fn td_technical_tokens(text: *const u8, text_len: usize, context: usize, emit: usize) -> u32;
    fn td_technical_kind(text: *const u8, text_len: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

const SCAN: &str = "technical token scan";

/// The technical evidence in one text.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct TechnicalTokensV1<'a> {
    /// Whole terms with their starting byte offsets, in source order.
    pub terms: Vec<(ExactTechnicalTermKindV1, usize, &'a str)>,
    /// Distinct lowercase subtokens in order of first appearance.
    pub subtokens: Vec<String>,
}

struct Sink<'a> {
    text: &'a str,
    found: TechnicalTokensV1<'a>,
    invalid: Option<&'static str>,
}

impl Sink<'_> {
    fn accept(&mut self, kind: u32, start: u64, end: u64) -> Result<(), &'static str> {
        let start = usize::try_from(start).map_err(|_| "start offset")?;
        let end = usize::try_from(end).map_err(|_| "end offset")?;
        let token = self
            .text
            .get(start..end)
            .filter(|token| !token.is_empty())
            .ok_or("span")?;
        if kind == 0 {
            self.found.subtokens.push(token.to_ascii_lowercase());
        } else {
            let kind = term_kind(kind).ok_or("term kind")?;
            self.found.terms.push((kind, start, token));
        }
        Ok(())
    }
}

/// Blood numbers kinds by their position in `ORDER`. Zero, which is
/// `WholeSymbol` there, means the token is only subtoken evidence.
fn term_kind(code: u32) -> Option<ExactTechnicalTermKindV1> {
    let index = usize::try_from(code).ok().filter(|index| *index != 0)?;
    ExactTechnicalTermKindV1::ORDER.get(index).copied()
}

unsafe extern "C" fn emit(context: usize, kind: u32, start: u64, end: u64) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by technical_tokens.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    match sink.accept(kind, start, end) {
        Ok(()) => 1,
        Err(detail) => {
            sink.invalid = Some(detail);
            0
        }
    }
}

/// Scan `text` for whole technical terms and subtokens.
pub fn technical_tokens(text: &str) -> Result<TechnicalTokensV1<'_>, NativeScanErrorV1> {
    let mut sink = Sink {
        text,
        found: TechnicalTokensV1::default(),
        invalid: None,
    };
    let context = &mut sink as *mut Sink<'_> as usize;
    let emit = emit as *const () as usize;
    // SAFETY: `text` and `sink` remain live until Blood returns. Blood retains
    // neither pointer nor callback after the call.
    let (status, trap) = unsafe {
        let status = td_technical_tokens(text.as_ptr(), text.len(), context, emit);
        (status, blood_last_trap_code())
    };
    if let Some(detail) = sink.invalid {
        return Err(NativeScanErrorV1::Invalid { scan: SCAN, detail });
    }
    settle_scan(SCAN, status, trap)?;
    Ok(sink.found)
}

/// Accept `text` only if the grammar recognizes it as exactly `kind`.
/// Contextual kinds are never self-authenticating.
pub fn validate_technical_token(
    kind: ExactTechnicalTermKindV1,
    text: &str,
) -> Result<(), DomainError> {
    // SAFETY: Blood reads `text` only during the call.
    let (code, trap) = unsafe {
        let code = td_technical_kind(text.as_ptr(), text.len());
        (code, blood_last_trap_code())
    };
    if trap != 0 {
        return Err(DomainError::NonCanonical {
            field: "exact technical term grammar",
        });
    }
    if term_kind(code) == Some(kind) {
        Ok(())
    } else {
        Err(DomainError::NonCanonical {
            field: "exact technical term kind",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ExactTechnicalTermKindV1 as Kind;

    #[test]
    fn scan_returns_typed_terms_offsets_and_distinct_subtokens() {
        let text = "é foo-bar, a::B and p/q.rs (--flag) E0308 ERR_X cargo a.b.c commit:deadbee!";
        let found = technical_tokens(text).expect("scan");
        assert_eq!(
            found.terms,
            [
                (Kind::QualifiedName, 12, "a::B"),
                (Kind::Path, 21, "p/q.rs"),
                (Kind::CliFlag, 29, "--flag"),
                (Kind::CompilerErrorCode, 37, "E0308"),
                (Kind::RuntimeErrorCode, 43, "ERR_X"),
                (Kind::ToolName, 49, "cargo"),
                (Kind::ConfigurationKey, 55, "a.b.c"),
                (Kind::CommitIdentifier, 61, "commit:deadbee"),
            ]
        );
        assert_eq!(
            found.subtokens,
            [
                "foo", "bar", "a", "b", "and", "p", "q", "rs", "flag", "e", "0308", "err", "x",
                "cargo", "c", "commit", "deadbee"
            ]
        );
        assert_eq!(technical_tokens(""), Ok(TechnicalTokensV1::default()));
    }

    #[test]
    fn validation_accepts_only_the_recognized_kind() {
        assert_eq!(validate_technical_token(Kind::Path, "p/q.rs"), Ok(()));
        for (kind, text) in [
            (Kind::QualifiedName, "p/q.rs"),
            (Kind::Path, "docs/readme"),
            (Kind::WholeSymbol, "foo"),
            (Kind::ToolName, ""),
        ] {
            assert_eq!(
                validate_technical_token(kind, text),
                Err(DomainError::NonCanonical {
                    field: "exact technical term kind"
                })
            );
        }
    }
}
