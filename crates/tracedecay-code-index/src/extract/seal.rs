//! Count the ordered document without buffering it. The same sequences then
//! stream into canonical JSON, lending Blood their exact byte ranges.

use std::cell::Cell;
use std::io::{self, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use serde::ser::{Error as _, SerializeSeq, SerializeStruct};
use serde::{Serialize, Serializer};
use tracedecay_code_extraction::{
    ExtractedImportEvidenceV1, ExtractedSchemaEvidenceV1, ExtractedTypeScriptTypeRowV1,
    ExtractionArtifactV1,
};
use tracedecay_domain::{
    Edge, LanguageDescriptorV1, ManifestDigest, Node, UnresolvedRef, canonical_json_bytes,
    canonical_sha256, research::ManifestDigestHasher,
};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use super::ExtractionFailureV1;
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error,
    ConstructionCanonicalScratchV1, ConstructionMemoryV1, canonical_object_workspace_bytes,
    checkpoint,
};

const IMPORT_ROWS_DOMAIN: &str = "tracedecay.code-index-parser-import-rows.v1";

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SealArray {
    start: usize,
    end: usize,
    count: usize,
}

unsafe extern "C" {
    fn blood_last_trap_code() -> i32;
    fn td_seal_extraction(
        bytes: *const u8,
        len: usize,
        arrays: *const SealArray,
        arrays_len: usize,
        domain: *const u8,
        domain_len: usize,
        context: usize,
        emit: usize,
    ) -> u32;
}

fn failed(error: impl std::fmt::Display) -> Error {
    Error::Extraction(ExtractionFailureV1::ParseFailed {
        detail: format!("canonical extraction digest failed: {error}"),
    })
}

struct Document<'a> {
    control: &'a dyn CodeIndexExecutionControlV1,
    interruption: Cell<Option<Error>>,
    length: Cell<usize>,
    largest_row: Cell<usize>,
}

impl Write for &Document<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let length = self
            .length
            .get()
            .checked_add(bytes.len())
            .ok_or_else(|| io::Error::other("extraction document length overflowed"))?;
        self.length.set(length);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Document<'_> {
    fn sequence<'a, T>(&'a self, rows: &'a [T]) -> Sequence<'a, T> {
        Sequence {
            document: self,
            rows,
            span: Cell::default(),
        }
    }

    fn proceed(&self) -> bool {
        if let Err(error) = checkpoint(self.control) {
            self.interruption.set(Some(error));
            return false;
        }
        true
    }

    fn failure(&self, error: impl std::fmt::Display) -> Error {
        self.interruption.take().unwrap_or_else(|| failed(error))
    }
}

struct Sequence<'a, T> {
    document: &'a Document<'a>,
    rows: &'a [T],
    span: Cell<SealArray>,
}

impl<T: Serialize> Serialize for Sequence<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let doc = self.document;
        let start = doc.length.get();
        let mut seq = serializer.serialize_seq(Some(self.rows.len()))?;
        for batch in self.rows.chunks(256) {
            if !doc.proceed() {
                return Err(S::Error::custom("extraction interrupted"));
            }
            for row in batch {
                let before = doc.length.get();
                seq.serialize_element(row)?;
                doc.largest_row
                    .set(doc.largest_row.get().max(doc.length.get() - before));
            }
        }
        let result = seq.end()?;
        self.span.set(SealArray {
            start,
            end: doc.length.get(),
            count: self.rows.len(),
        });
        Ok(result)
    }
}

// Stream facts in canonical field order so the serializer never holds an
// entire schema in an ObjectWriter while also growing the output buffer.
struct Schema<'a>(&'a Document<'a>, &'a ExtractedSchemaEvidenceV1);

impl Serialize for Schema<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let ExtractedSchemaEvidenceV1 {
            logical_path,
            language,
            status,
            issues,
            facts,
        } = self.1;
        let mut object =
            serializer.serialize_struct("$tracedecay::canonical::ordered_object", 5)?;
        object.serialize_field("facts", &self.0.sequence(facts))?;
        object.serialize_field("issues", &self.0.sequence(issues))?;
        object.serialize_field("language", language)?;
        object.serialize_field("logical_path", logical_path)?;
        object.serialize_field("status", status)?;
        object.end()
    }
}

struct Sink<'a> {
    document: &'a Document<'a>,
    rows: ManifestDigestHasher,
    imports: ManifestDigestHasher,
}

unsafe extern "C" fn emit(
    context: usize,
    imports: bool,
    data: *const u8,
    len: usize,
    spans: *const [usize; 2],
    count: usize,
) -> u32 {
    // SAFETY: Blood makes synchronous, serial calls with the live sink and
    // initialized borrowed slices. Empty slices may have null pointers.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    catch_unwind(AssertUnwindSafe(|| {
        if !sink.document.proceed() {
            return 2;
        }
        if len == 0 {
            return u32::from(count == 0);
        }
        if data.is_null() || (count > 0 && (spans.is_null() || !spans.is_aligned())) {
            return 0;
        }
        let bytes = unsafe { slice::from_raw_parts(data, len) };
        let hasher = if imports {
            &mut sink.imports
        } else {
            &mut sink.rows
        };
        let mut streamed = 0;
        let mut update = |part: &[u8]| {
            for chunk in part.chunks(64 * 1024) {
                streamed += chunk.len();
                if streamed >= 64 * 1024 {
                    if !sink.document.proceed() {
                        return 2;
                    }
                    streamed = 0;
                }
                hasher.update(chunk);
            }
            1
        };
        if count == 0 {
            return update(bytes);
        }
        for &[start, end] in unsafe { slice::from_raw_parts(spans, count) } {
            let Some(part) = bytes.get(start..end) else {
                return 0;
            };
            let status = update(part);
            if status != 1 {
                return status;
            }
        }
        1
    }))
    .unwrap_or(0)
}

fn seal<'a>(
    bytes: &[u8],
    arrays: &[SealArray],
    document: &'a Document<'a>,
) -> Result<Sink<'a>, Error> {
    let mut sink = Sink {
        document,
        rows: ManifestDigestHasher::new(),
        imports: ManifestDigestHasher::new(),
    };
    // SAFETY: the document, ranges and exclusively borrowed sink outlive this
    // call. Blood retains no pointer and calls only the supplied C callback.
    let (status, trap) = unsafe {
        let status = td_seal_extraction(
            bytes.as_ptr(),
            bytes.len(),
            arrays.as_ptr(),
            arrays.len(),
            IMPORT_ROWS_DOMAIN.as_ptr(),
            IMPORT_ROWS_DOMAIN.len(),
            std::ptr::from_mut(&mut sink) as usize,
            emit as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    if status != 1 || trap != 0 {
        return Err(document.failure(format_args!("Blood status {status}, trap {trap}")));
    }
    Ok(sink)
}

pub(super) fn digests(
    path: &str,
    descriptor: &LanguageDescriptorV1,
    artifact: &ExtractionArtifactV1,
    operation: &ResidentMemoryOperationV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(ManifestDigest, ManifestDigest), Error> {
    #[derive(Serialize)]
    #[serde(rename = "$tracedecay::canonical::ordered_object")]
    struct Rows<'a> {
        descriptor_revision: &'a str,
        edges: Sequence<'a, Edge>,
        extractor_revision: &'a str,
        grammar_revision: &'a str,
        imports: Sequence<'a, ExtractedImportEvidenceV1>,
        language: &'a str,
        logical_path: &'a str,
        nodes: Sequence<'a, Node>,
        #[serde(skip_serializing_if = "Option::is_none")]
        schema_evidence: Option<Schema<'a>>,
        separator: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        typescript_types: Option<Sequence<'a, ExtractedTypeScriptTypeRowV1>>,
        unresolved_refs: Sequence<'a, UnresolvedRef>,
    }

    checkpoint(control)?;
    let doc = Document {
        control,
        interruption: Cell::default(),
        length: Cell::new(0),
        largest_row: Cell::new(0),
    };
    // Full parses and delta merges canonicalize imports and TypeScript facts.
    // The per-file budget only removes rows from those sequences.
    let payload = Rows {
        descriptor_revision: descriptor.descriptor_revision.as_str(),
        edges: doc.sequence(&artifact.result.edges),
        extractor_revision: descriptor.extractor_revision.as_str(),
        grammar_revision: descriptor.grammar_revision.as_str(),
        imports: doc.sequence(&artifact.imports),
        language: descriptor.language.as_str(),
        logical_path: path,
        nodes: doc.sequence(&artifact.result.nodes),
        schema_evidence: artifact
            .schema_evidence
            .as_ref()
            .map(|row| Schema(&doc, row)),
        separator: "tracedecay.extraction-rows.v2",
        typescript_types: (!artifact.typescript_types.is_empty())
            .then(|| doc.sequence(&artifact.typescript_types)),
        unresolved_refs: doc.sequence(&artifact.result.unresolved_refs),
    };
    // These DTOs contain only strings, integers, booleans and nulls. Key
    // ordering inside a row cannot change its encoded length.
    serde_json::to_writer(&doc, &payload).map_err(|error| doc.failure(error))?;
    let arrays = [
        payload.edges.span.get(),
        payload.imports.span.get(),
        payload.nodes.span.get(),
        payload.unresolved_refs.span.get(),
    ];
    let length = doc.length.get();
    let largest = artifact
        .result
        .edges
        .len()
        .max(artifact.result.nodes.len())
        .max(artifact.result.unresolved_refs.len());
    // A growing Vec can briefly hold both its old allocation and its double.
    // Blood sorts one array at a time, with two spans per row, space for a
    // second table during sorting and one output batch of at most 256 spans.
    let workspace = length
        .saturating_mul(3)
        .saturating_add(largest.saturating_mul(2 * size_of::<[[u64; 2]; 2]>()))
        .saturating_add(256 * size_of::<[u64; 2]>());
    // Nodes have the most fields (24). The deepest row is a TypeScript type
    // row containing a call and receiver, at most three active object writers.
    let objects = canonical_object_workspace_bytes(doc.largest_row.get(), 24).saturating_mul(3);
    checkpoint(control)?;
    let mut memory = ConstructionMemoryV1::new(operation.clone())?;
    memory.canonical(workspace, objects, || {
        let bytes = canonical_json_bytes(&payload).map_err(|error| doc.failure(error))?;
        if bytes.len() != length {
            return Err(failed("canonical document length changed"));
        }
        let sink = seal(&bytes, &arrays, &doc)?;
        checkpoint(control)?;
        Ok((
            sink.rows.finalize().map_err(failed)?,
            sink.imports.finalize().map_err(failed)?,
        ))
    })
}

pub(crate) fn parser_import_rows_digest(
    imports: &mut [ExtractedImportEvidenceV1],
) -> Result<ManifestDigest, Error> {
    imports.sort_unstable();
    // Validation only needs the parser digest. Stream the tuple directly
    // instead of materializing another copy of the whole import array.
    let _scratch = ConstructionCanonicalScratchV1;
    canonical_sha256(&(IMPORT_ROWS_DOMAIN, imports)).map_err(failed)
}
