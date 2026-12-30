//! The symbols of one sealed generation, in canonical occurrence order.

mod order;

use std::ops::Deref;
use std::sync::Arc;

use thiserror::Error;
use tracedecay_domain::{SourceSpan, SymbolIdentityDigest, SymbolOccurrenceId};

use crate::production::Records;

/// One declared symbol. Generations that share a file share its records.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineageSymbolRecordV1 {
    pub occurrence: SymbolOccurrenceId,
    /// The logical identity tuple (file identity, qualified name, kind,
    /// same-name occurrence index); stable while every declared input is.
    pub identity: SymbolIdentityDigest,
    pub qualified_name: String,
    pub simple_name: String,
    pub kind: String,
    pub visibility: String,
    pub line_span: u32,
    pub start_line: u32,
    pub signature: Option<String>,
    pub is_async: bool,
    /// The source shown for the symbol, including blank text folded into it.
    pub span: SourceSpan,
}

/// A symbol and the ordinal of the file that declares it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GenerationSymbolV1 {
    pub(crate) record: Arc<LineageSymbolRecordV1>,
    pub(crate) file: usize,
}

impl Deref for GenerationSymbolV1 {
    type Target = LineageSymbolRecordV1;
    fn deref(&self) -> &Self::Target {
        &self.record
    }
}

/// Immutable symbol rows. A clone shares the allocation with its generation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolRows(Arc<Records<GenerationSymbolV1>>);

impl Deref for SymbolRows {
    type Target = [GenerationSymbolV1];
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// The symbol records of one sealed generation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GenerationSymbolIndexV1 {
    pub symbols: SymbolRows,
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum SymbolOrderErrorV1 {
    #[error("a symbol occurrence appears twice in one generation index")]
    DuplicateOccurrence,
    #[error("contract violation: {0}")]
    Contract(String),
}

impl GenerationSymbolIndexV1 {
    pub(crate) fn from_rows(
        count: usize,
        rows: impl Iterator<Item = GenerationSymbolV1>,
    ) -> Result<Self, SymbolOrderErrorV1> {
        let mut ordering = Ok(());
        let records = Records::seal(count, rows, |symbols| {
            ordering = order::order_symbols(symbols);
        })
        .map_err(|error| SymbolOrderErrorV1::Contract(error.to_string()))?;
        ordering?;
        Ok(Self {
            symbols: SymbolRows(records),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_domain::test_fixtures::{id, repeated_sha256_text};

    fn row(occurrence: &str, file: usize) -> GenerationSymbolV1 {
        GenerationSymbolV1 {
            record: Arc::new(LineageSymbolRecordV1 {
                occurrence: id(occurrence),
                identity: id(&repeated_sha256_text('a')),
                qualified_name: "src/lib.rs::item".to_owned(),
                simple_name: "item".to_owned(),
                kind: "function".to_owned(),
                visibility: "private".to_owned(),
                line_span: 1,
                start_line: 0,
                signature: None,
                is_async: false,
                span: SourceSpan {
                    start_byte: 0,
                    end_byte: 1,
                },
            }),
            file,
        }
    }

    #[test]
    fn rows_sort_by_occurrence_and_keep_their_file() {
        let rows = [row("symbol.c", 0), row("symbol.a", 1), row("symbol.b", 0)];
        let index = GenerationSymbolIndexV1::from_rows(rows.len(), rows.into_iter()).unwrap();
        let order = index
            .symbols
            .iter()
            .map(|row| (row.occurrence.as_str(), row.file))
            .collect::<Vec<_>>();
        assert_eq!(order, [("symbol.a", 1), ("symbol.b", 0), ("symbol.c", 0)]);
    }

    #[test]
    fn a_repeated_occurrence_is_refused_and_released() {
        let shared = row("symbol.a", 0);
        let rows = [shared.clone(), row("symbol.b", 0), shared.clone()];
        assert_eq!(
            GenerationSymbolIndexV1::from_rows(rows.len(), rows.into_iter()),
            Err(SymbolOrderErrorV1::DuplicateOccurrence)
        );
        assert_eq!(Arc::strong_count(&shared.record), 1);
    }
}
