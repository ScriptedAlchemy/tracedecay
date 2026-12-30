//! Loan a file to Blood. Only the canonical serializer and the constructors
//! for published domain records need Rust's typed values.

use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    slice,
    sync::Arc,
};

use tracedecay_domain::{
    BoundedChunkText, ChunkLogicalIdentityV1, CodeSearchChunkAnchorV1, CodeSearchChunkGrainV1,
    CodeSearchChunkId, CodeSearchChunkV1, ExactTechnicalTermV1, FileIdentityDigest,
    LanguageDescriptorV1, SourceSpan,
};

use super::{
    ChunkingFailureV1, DeterministicCodeChunker, SymbolRow, classify_chunk_text, code_chunk_id,
    content_digest,
};
use crate::ReportText;
use crate::extract::{ExtractionBatchV1, ExtractionCancellation};
use crate::lineage::LineageSymbolRecordV1;

#[repr(C)]
struct ChunkSymbol {
    start: u64,
    end: u64,
    parent: u64,
    occurrence: ReportText,
    name: ReportText,
}

unsafe extern "C" {
    fn td_materialize_chunks(
        source: *const u8,
        source_len: usize,
        lines: *const u64,
        lines_len: usize,
        symbols: *const ChunkSymbol,
        symbols_len: usize,
        stable_member_spans: bool,
        context: usize,
        check: unsafe extern "C" fn(usize) -> u32,
        mint: unsafe extern "C" fn(usize, usize, u32, *const u32, usize, *mut ReportText) -> u32,
        chunk: unsafe extern "C" fn(
            usize,
            usize,
            usize,
            usize,
            u32,
            u32,
            usize,
            usize,
            usize,
        ) -> u32,
        lineage: unsafe extern "C" fn(usize, usize, u64, u64) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

pub(super) struct File<'a> {
    pub(super) chunker: &'a DeterministicCodeChunker,
    pub(super) source: &'a str,
    pub(super) batch: &'a ExtractionBatchV1,
    pub(super) descriptor: &'a LanguageDescriptorV1,
    pub(super) file_identity: &'a FileIdentityDigest,
    pub(super) rows: &'a [SymbolRow],
    pub(super) cancellation: &'a dyn ExtractionCancellation,
}

#[derive(Default)]
pub(super) struct Materialized {
    pub(super) chunk_ids: Vec<CodeSearchChunkId>,
    pub(super) chunks: Vec<Arc<CodeSearchChunkV1>>,
    pub(super) symbols: Vec<LineageSymbolRecordV1>,
}

struct Sink<'a> {
    file: File<'a>,
    // The string allocations lent to Blood stay live even when the vector grows.
    ids: Vec<CodeSearchChunkId>,
    output: Materialized,
    failure: Option<ChunkingFailureV1>,
}

fn invalid() -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract("invalid Blood chunk materialization".into())
}

fn grain(code: u32) -> Result<CodeSearchChunkGrainV1, ChunkingFailureV1> {
    match code {
        1 => Ok(CodeSearchChunkGrainV1::SymbolSignature),
        2 => Ok(CodeSearchChunkGrainV1::SymbolBody),
        3 => Ok(CodeSearchChunkGrainV1::SymbolMember),
        4 => Ok(CodeSearchChunkGrainV1::FilePreamble),
        5 => Ok(CodeSearchChunkGrainV1::FileWindow),
        _ => Err(invalid()),
    }
}

impl Sink<'_> {
    fn symbol(&self, index: usize) -> Result<Option<&SymbolRow>, ChunkingFailureV1> {
        if index == usize::MAX {
            Ok(None)
        } else {
            self.file.rows.get(index).map(Some).ok_or_else(invalid)
        }
    }

    // A panic must not unwind through Blood. Preserve the first typed failure.
    fn guard(&mut self, run: impl FnOnce(&mut Self) -> Result<(), ChunkingFailureV1>) -> u32 {
        if self.failure.is_some() {
            return 0;
        }
        match catch_unwind(AssertUnwindSafe(|| run(self))) {
            Ok(Ok(())) => return 1,
            Ok(Err(error)) => self.failure = Some(error),
            Err(_) => {
                self.failure = Some(ChunkingFailureV1::Contract(
                    "chunk materialization callback panicked".into(),
                ));
            }
        }
        0
    }
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: Blood serializes all callbacks on the live sink in materialize.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.guard(|sink| {
        if sink.file.cancellation.is_cancelled() {
            Err(ChunkingFailureV1::Cancelled)
        } else {
            Ok(())
        }
    })
}

unsafe extern "C" fn mint(
    context: usize,
    symbol: usize,
    code: u32,
    split: *const u32,
    len: usize,
    out: *mut ReportText,
) -> u32 {
    // SAFETY: as for check. Blood lends its bounded split path and a disjoint
    // output field for this invocation only.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.guard(|sink| {
        if len > 3 || out.is_null() || !out.is_aligned() {
            return Err(invalid());
        }
        let split_path = if len == 0 {
            Vec::new()
        } else {
            if split.is_null() || !split.is_aligned() {
                return Err(invalid());
            }
            // SAFETY: these are the initialized entries of the lent path.
            unsafe { slice::from_raw_parts(split, len) }.to_vec()
        };
        let id = code_chunk_id(ChunkLogicalIdentityV1 {
            repository: sink.file.chunker.repository.clone(),
            file_identity: sink.file.file_identity.clone(),
            symbol_identity: sink.symbol(symbol)?.map(|row| row.identity.clone()),
            grain: grain(code)?,
            split_path,
            chunker_revision: sink.file.chunker.chunker_revision.clone(),
        })?;
        sink.ids.try_reserve(1).map_err(|error| {
            ChunkingFailureV1::Contract(format!("chunk ID allocation was refused: {error}"))
        })?;
        let text = ReportText::from(id.as_str());
        sink.ids.push(id);
        // SAFETY: Blood keeps this view only until td_materialize_chunks returns.
        unsafe { out.write(text) };
        Ok(())
    })
}

unsafe extern "C" fn chunk(
    context: usize,
    slot: usize,
    parent: usize,
    symbol: usize,
    code: u32,
    ordinal: u32,
    start: usize,
    end: usize,
    name: usize,
) -> u32 {
    // SAFETY: as for check. No pointer into Blood storage escapes this call.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.guard(|sink| {
        let file = &sink.file;
        let text = file.source.get(start..end).ok_or_else(invalid)?;
        if text.is_empty() || ordinal as usize != sink.output.chunks.len() {
            return Err(invalid());
        }
        let id = sink.ids.get(slot).ok_or_else(invalid)?;
        let parent_chunk_id = if parent == usize::MAX {
            None
        } else {
            Some(sink.ids.get(parent).ok_or_else(invalid)?.clone())
        };
        let row = sink.symbol(symbol)?;
        let whole_symbol = if name == usize::MAX {
            None
        } else {
            let row = row.ok_or_else(invalid)?;
            let stop = name.checked_add(row.name.len()).ok_or_else(invalid)?;
            if name < start || stop > end || file.source.get(name..stop) != Some(row.name.as_str())
            {
                return Err(invalid());
            }
            ExactTechnicalTermV1::untrusted_whole_symbol_candidate(
                row.name.as_bytes().to_vec(),
                SourceSpan {
                    start_byte: name as u64,
                    end_byte: stop as u64,
                },
                row.occurrence.clone(),
            )
            .ok()
        };
        let (exact_terms, subtokens) = classify_chunk_text(text, start as u64, whole_symbol)?;
        let record = CodeSearchChunkV1 {
            id: id.clone(),
            anchor: CodeSearchChunkAnchorV1 {
                generation_id: file.chunker.generation_id.clone(),
                file_occurrence_id: file.batch.file_occurrence_id.clone(),
                symbol_occurrence_id: row.map(|row| row.occurrence.clone()),
                parent_chunk_id,
                source_span: SourceSpan {
                    start_byte: start as u64,
                    end_byte: end as u64,
                },
                grain: grain(code)?,
                ordinal,
            },
            content_digest: content_digest(text.as_bytes()),
            language_descriptor_revision: file.descriptor.descriptor_revision.clone(),
            chunker_revision: file.chunker.chunker_revision.clone(),
            exact_terms,
            subtokens,
            text: BoundedChunkText::new(text).map_err(|error| {
                ChunkingFailureV1::NonCanonicalIdentity(
                    crate::noncanonical::noncanonical_from_domain(error),
                )
            })?,
        };
        sink.output.chunk_ids.push(id.clone());
        sink.output.chunks.push(Arc::new(record));
        Ok(())
    })
}

unsafe extern "C" fn lineage(context: usize, symbol: usize, start: u64, end: u64) -> u32 {
    // SAFETY: as for check.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.guard(|sink| {
        let row = sink.file.rows.get(symbol).ok_or_else(invalid)?;
        let span = SourceSpan {
            start_byte: start,
            end_byte: end,
        };
        sink.output.symbols.push(row.lineage_record(
            sink.file.source,
            sink.file.file_identity,
            span,
        )?);
        Ok(())
    })
}

impl File<'_> {
    pub(super) fn materialize(self, lines: &[u64]) -> Result<Materialized, ChunkingFailureV1> {
        let mut symbols = Vec::with_capacity(self.rows.len());
        for (index, row) in self.rows.iter().enumerate() {
            if index.is_multiple_of(64) && self.cancellation.is_cancelled() {
                return Err(ChunkingFailureV1::Cancelled);
            }
            symbols.push(ChunkSymbol {
                start: row.span.start_byte,
                end: row.span.end_byte,
                parent: row.parent.map_or(u64::MAX, |parent| parent as u64),
                occurrence: row.occurrence.as_str().into(),
                name: row.name.as_str().into(),
            });
        }
        let mut sink = Sink {
            file: self,
            ids: Vec::new(),
            output: Materialized::default(),
            failure: None,
        };
        // SAFETY: all slices and borrowed text outlive the synchronous call.
        // Blood invokes the matching callbacks serially and retains no pointers.
        let (status, trap) = unsafe {
            let status = td_materialize_chunks(
                sink.file.source.as_ptr(),
                sink.file.source.len(),
                lines.as_ptr(),
                lines.len(),
                symbols.as_ptr(),
                symbols.len(),
                sink.file.descriptor.stable_member_spans,
                &mut sink as *mut Sink<'_> as usize,
                check,
                mint,
                chunk,
                lineage,
            );
            (status, blood_last_trap_code())
        };
        if let Some(error) = sink.failure {
            return Err(error);
        }
        if trap != 0 {
            return Err(ChunkingFailureV1::Contract(format!(
                "Blood chunk materialization trapped ({trap})"
            )));
        }
        if status == 2 {
            return Err(ChunkingFailureV1::Cancelled);
        }
        if status != 1
            || sink.output.chunks.len() != sink.ids.len()
            || sink.output.symbols.len() != symbols.len()
        {
            return Err(invalid());
        }
        Ok(sink.output)
    }
}
