//! The symbols of one sealed generation, in canonical occurrence order.

use std::ops::Deref;
use std::sync::Arc;

use thiserror::Error;
use tracedecay_domain::{SourceSpan, SymbolIdentityDigest, SymbolOccurrenceId};

use crate::chunks::IndexedFileV1;
use crate::production::{CodeIndexProductionErrorV1, Records};
use crate::stored::FileRow;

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
}

impl GenerationSymbolIndexV1 {
    /// The symbols of `files` in the order Blood sealed them.
    pub(crate) fn sealed(
        files: &[Arc<IndexedFileV1>],
        order: &[FileRow],
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        let rows = order.iter().map(|at| GenerationSymbolV1 {
            record: Arc::clone(&files[at.file()].symbols[at.row()]),
            file: at.file(),
        });
        let records = Records::seal(order.len(), rows, |_| {})?;
        Ok(Self {
            symbols: SymbolRows(records),
        })
    }
}
