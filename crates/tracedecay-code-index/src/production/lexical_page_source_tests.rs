use std::{
    collections::BTreeSet,
    num::NonZeroU64,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ResidentMemoryComponentIdV1, ResidentMemoryOperationV1,
    ResidentMemoryPressureV1, detected_process_resident_memory_limit_v1,
};

use tracedecay_domain::{
    ChunkerRevision, FileOccurrenceId, LanguageId, ManifestDigest, PolicyRevisionId,
    PrivacyDomainId, ProjectId, ProjectionKeyV1, ProjectionKindV1, RepositoryDirtyStateV1,
    RepositoryId, SanitizationReceiptId, SanitizedCodeFileV1, SanitizedCodeSnapshotV1,
    SanitizerRevision, SensitivityLevelV1, SnapshotFileDispositionV1, UtcMicros,
};

use super::*;
use crate::{
    chunks::content_digest,
    production::{
        CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexInterruptionV1,
        CodeIndexProductionConfigV1, CodeIndexProductionErrorV1, CodeIndexProductionOwnerV1,
        CodeIndexPublishedGenerationV1, CodeIndexRepositoryParseIdentityV1,
    },
};

const BATCH_FIXTURE_SOURCE: &str = concat!(
    "pub fn first_batch_page() -> usize { 1 }\n",
    "pub fn retained_batch_page() -> &'static str { ",
    "\"retained-batch-page-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\" }\n",
    "pub fn final_batch_page() -> usize { 3 }\n",
);

struct CancelDuringStaging {
    checks: AtomicUsize,
}

impl CancelDuringStaging {
    fn new() -> Self {
        Self {
            checks: AtomicUsize::new(0),
        }
    }
}

impl CodeIndexExecutionControlV1 for CancelDuringStaging {
    fn is_cancelled(&self) -> bool {
        self.checks.fetch_add(1, Ordering::AcqRel) >= 3
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

struct ActiveControl;

impl CodeIndexExecutionControlV1 for ActiveControl {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

/// A partitioned sealed generation held in memory: the manifest, its content
/// address, and the real committed carrier that opens each active read pass.
struct SealedSourceFixture {
    manifest: Vec<u8>,
    sealed: CodeIndexSealedGenerationV1,
    _store: MemorySealedPublicationStoreV1,
    state_digest: ManifestDigest,
    generation: Arc<CodeIndexPublishedGenerationV1>,
    operation: ResidentMemoryOperationV1,
}

impl SealedSourceFixture {
    fn open(&self) -> VerifiedSealedLexicalPageSourceV1 {
        self.open_with_page_chunks(1)
    }

    fn open_with_page_chunks(
        &self,
        maximum_page_chunks: usize,
    ) -> VerifiedSealedLexicalPageSourceV1 {
        self.open_with_bounds(maximum_page_chunks, 1024 * 1024)
    }

    fn open_with_bounds(
        &self,
        maximum_page_chunks: usize,
        maximum_page_bytes: usize,
    ) -> VerifiedSealedLexicalPageSourceV1 {
        let sealed = self.sealed.clone();
        VerifiedSealedLexicalPageSourceV1::open_partitioned_sealed(
            &self.manifest,
            self.state_digest.clone(),
            move |_control, _layout| {
                let reader = sealed.begin_read_pass()?;
                let pass: Box<SealedGenerationPackReadPassV1> =
                    Box::new(move |request, buffer, _control| reader(request, buffer));
                Ok(pass)
            },
            maximum_page_chunks,
            maximum_page_bytes,
            &self.operation,
        )
        .expect("real sealed fixture source opens")
    }
}

#[derive(Debug, PartialEq, Eq)]
struct OnePageExpectation {
    page_ordinal: u64,
    chunk_count: u64,
    payload_bytes: u64,
    import_count: u64,
    import_payload_bytes: u64,
    page_digest: String,
    next_cursor: Vec<u8>,
    retained_owned_bytes: usize,
}

fn fixture() -> SealedSourceFixture {
    fixture_for_source(BATCH_FIXTURE_SOURCE)
}

#[test]
fn partitioned_source_admits_its_map_before_reads_and_retains_it_while_parked() {
    let limit = NonZeroU64::new(64 * 1024 * 1024).expect("fixture memory limit");
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(|| None),
    ));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
    let SealedSourceFixture {
        manifest,
        sealed,
        _store,
        state_digest,
        generation,
        operation,
    } = fixture_for_source_files_with_memory(
        BATCH_FIXTURE_SOURCE,
        "src/batch_fixture.rs",
        "rust",
        1,
        Arc::clone(&memory),
    );
    assert!(Arc::ptr_eq(operation.authority(), &memory));
    let baseline = memory.snapshot().used_bytes;
    let standing = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("lexical-map.other-owner").expect("fixture component"),
            NonZeroU64::new(limit.get() - baseline - 1).expect("remaining fixture headroom"),
        )
        .expect("the other owner fits beside the real publication");
    let factory_opens = Arc::new(AtomicUsize::new(0));
    let open_source = |operation: &ResidentMemoryOperationV1| {
        let sealed = sealed.clone();
        let factory_opens = Arc::clone(&factory_opens);
        VerifiedSealedLexicalPageSourceV1::open_partitioned_sealed(
            &manifest,
            state_digest.clone(),
            move |_control, _layout| {
                factory_opens.fetch_add(1, Ordering::SeqCst);
                let reader = sealed.begin_read_pass()?;
                let pass: Box<SealedGenerationPackReadPassV1> =
                    Box::new(move |request, buffer, _control| reader(request, buffer));
                Ok(pass)
            },
            1,
            1024 * 1024,
            operation,
        )
    };
    assert!(matches!(
        open_source(&operation),
        Err(CodeIndexProductionErrorV1::Publication(
            CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(_)
        ))
    ));
    assert_eq!(factory_opens.load(Ordering::SeqCst), 0);
    assert_eq!(
        memory.snapshot().used_bytes,
        baseline + standing.reserved_bytes()
    );
    drop(standing);
    assert_eq!(memory.snapshot().used_bytes, baseline);

    let mut source = open_source(&operation).expect("source opens after headroom returns");
    assert!(source.admitted_pack_layout_bytes() > 0);
    let parked = memory.snapshot().used_bytes;
    assert!(parked > baseline);
    assert_eq!(factory_opens.load(Ordering::SeqCst), 0);
    drop(operation);
    assert_eq!(memory.snapshot().used_bytes, parked);

    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("parked source opens its actual payload pass");
    let mut observed = Vec::new();
    loop {
        match source
            .next_page(&ActiveControl, read_pass.as_mut())
            .expect("source remains usable after the caller operation drops")
        {
            VerifiedSealedLexicalPageReadV1::Page(page) => {
                observed.extend(page.chunks().iter().map(|chunk| chunk.chunk().id.clone()));
            }
            VerifiedSealedLexicalPageReadV1::Complete(receipt) => {
                receipt
                    .verify_completion(Some(source.cursor()))
                    .expect("the real page journey completes");
                break;
            }
        }
    }
    let mut expected = generation
        .chunks()
        .chunks()
        .iter()
        .map(|chunk| chunk.id.clone())
        .collect::<Vec<_>>();
    observed.sort();
    expected.sort();
    assert_eq!(observed, expected);
    assert_eq!(factory_opens.load(Ordering::SeqCst), 1);
    drop(read_pass);
    drop(source);
    assert_eq!(memory.snapshot().used_bytes, baseline);
}

#[test]
fn partitioned_reopen_reports_encoded_byte_progress_and_bounds_prefetch() {
    let fixture =
        fixture_for_source_files(BATCH_FIXTURE_SOURCE, "src/batch_fixture.rs", "rust", 25);
    let manifest = fixture.manifest.clone();
    let sealed = fixture.sealed.clone();
    let manifest_value: serde_json::Value =
        serde_json::from_slice(&manifest).expect("partitioned manifest envelope");
    let segment_sizes = manifest_value["generation"]["file_segments"]
        .as_array()
        .expect("partitioned file descriptors")
        .iter()
        .map(|descriptor| {
            descriptor["segment_size_bytes"]
                .as_u64()
                .expect("partitioned segment size")
        })
        .collect::<Vec<_>>();
    let decoded_segment_bytes = manifest_value["generation"]["file_segments"]
        .as_array()
        .expect("partitioned file descriptors")
        .iter()
        .map(|descriptor| {
            descriptor["decoded_size_bytes"]
                .as_u64()
                .expect("partitioned decoded segment size")
        })
        .sum::<u64>();
    let read_sealed = sealed.clone();
    let reads = Arc::new(AtomicUsize::new(0));
    let read_count = Arc::clone(&reads);
    let mut source = VerifiedSealedLexicalPageSourceV1::open_partitioned_sealed(
        &manifest,
        fixture.state_digest.clone(),
        move |_control, _layout| {
            let reader = read_sealed.begin_read_pass()?;
            let read_count = Arc::clone(&read_count);
            let pass: Box<SealedGenerationPackReadPassV1> =
                Box::new(move |request, buffer, _control| {
                    read_count.fetch_add(1, Ordering::SeqCst);
                    reader(request, buffer)
                });
            Ok(pass)
        },
        1,
        1 << 20,
        &fixture.operation,
    )
    .expect("partitioned source opens");
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let total_segment_bytes = segment_sizes.iter().sum::<u64>();
    assert_eq!(source.total_lexical_units(), total_segment_bytes);
    assert!(source.total_lexical_units() > source.total_files());
    assert_eq!(source.completed_lexical_units().expect("initial bytes"), 0);
    assert_eq!(
        reads.load(Ordering::SeqCst),
        0,
        "opening a page source must not decode every file before the first page"
    );
    assert!(
        source.retained_layout_bytes()
            < usize::try_from(decoded_segment_bytes).expect("segment bytes fit usize") / 8,
        "compact file identities must remain below an eighth of the decoded corpus"
    );
    source
        .next_page(&ActiveControl, read_pass.as_mut())
        .expect("first page admits");
    assert!(
        reads.load(Ordering::SeqCst)
            <= crate::parallelism::indexing_workers()
                .max(1)
                .saturating_mul(LEXICAL_DECODE_WINDOW_FILES_PER_WORKER_V1)
    );
    source.rewind().expect("rewind lazy source");
    let mut observed_encoded_byte_progress = false;
    loop {
        match source
            .next_page(&ActiveControl, read_pass.as_mut())
            .expect("lazy source page")
        {
            VerifiedSealedLexicalPageReadV1::Page(_) => {
                let completed =
                    usize::try_from(source.completed_files()).expect("completed file count");
                let completed_bytes = source.completed_lexical_units().expect("completed bytes");
                assert_eq!(
                    completed_bytes,
                    segment_sizes[..completed].iter().sum::<u64>()
                );
                observed_encoded_byte_progress |= completed_bytes
                    > u64::try_from(completed).expect("completed file count fits u64");
            }
            VerifiedSealedLexicalPageReadV1::Complete(receipt) => {
                receipt
                    .verify_completion(Some(source.cursor()))
                    .expect("verified completion");
                assert_eq!(
                    source.completed_lexical_units().expect("completed bytes"),
                    total_segment_bytes
                );
                assert!(observed_encoded_byte_progress);
                break;
            }
        }
    }
    source.rewind().expect("rewind before cancellation");
    let cursor = source.cursor().clone();
    assert!(matches!(
        source.next_page(&CancelDuringStaging::new(), read_pass.as_mut()),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled
        ))
    ));
    assert_eq!(
        &cursor,
        source.cursor(),
        "cancelled reads preserve accepted progress"
    );
    drop(read_pass);
    let mut corrupt = VerifiedSealedLexicalPageSourceV1::open_partitioned_sealed(
        &manifest,
        fixture.state_digest.clone(),
        move |_control, _layout| {
            let reader = sealed.begin_read_pass()?;
            let pass: Box<SealedGenerationPackReadPassV1> =
                Box::new(move |request, buffer, _control| {
                    reader(request, buffer)?;
                    buffer[0] ^= 1;
                    Ok(())
                });
            Ok(pass)
        },
        1,
        1 << 20,
        &fixture.operation,
    )
    .expect("lazy source authenticates manifest");
    let mut corrupt_pass = corrupt
        .begin_read_pass(&ActiveControl)
        .expect("corrupt fixture pass opens");
    let initial = corrupt.cursor().clone();
    assert!(matches!(
        corrupt.next_page(&ActiveControl, corrupt_pass.as_mut()),
        Err(CodeIndexProductionErrorV1::Contract(_))
    ));
    assert_eq!(
        corrupt.cursor(),
        &initial,
        "tampered file must not advance the cursor"
    );
}

#[test]
fn incompatible_cursor_restore_drops_the_stale_prefetch_window() {
    let fixture = fixture();
    let mut source = fixture.open();
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let mut incompatible = source.cursor().clone();
    incompatible.next_chunk_ordinal = u64::MAX;

    assert!(matches!(
        source.restore_cursor_classified(&incompatible, &ActiveControl, read_pass.as_mut()),
        Err(VerifiedSealedLexicalCursorRestoreErrorV1::IncompatiblePosition)
    ));
    assert!(
        source.admitted_window.is_empty(),
        "a rejected stale cursor must not retain its prefetched decode window"
    );
}

/// Clears the forced width even when the guarded assertion panics, so a
/// failing test cannot leak a forced width into unrelated tests.
struct ForcedWorkerWidth;

impl ForcedWorkerWidth {
    fn install(workers: usize) -> Self {
        crate::parallelism::force_indexing_workers_for_test(workers);
        Self
    }
}

impl Drop for ForcedWorkerWidth {
    fn drop(&mut self) {
        crate::parallelism::clear_forced_indexing_workers_for_test();
    }
}

/// One `fill_admitted_window` call must batch `workers *
/// LEXICAL_DECODE_WINDOW_FILES_PER_WORKER_V1` files, not a bare
/// `workers`-sized fan-out, otherwise draining N files pays one
/// `code_index.workers.install` round trip (dispatch + barrier overhead)
/// every `workers` files instead of every `workers * multiplier` files.
#[test]
fn fill_admitted_window_batches_worker_width_times_multiplier_files() {
    let fixture =
        fixture_for_source_files(BATCH_FIXTURE_SOURCE, "src/window_fixture.rs", "rust", 40);
    let _width = ForcedWorkerWidth::install(4);
    let mut source = fixture.open();
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let first_file_offset = source.file_ranges[0].0;

    source
        .fill_admitted_window(first_file_offset, &ActiveControl, read_pass.as_mut())
        .expect("first window admits");

    assert_eq!(
        source.admitted_window.len(),
        4 * LEXICAL_DECODE_WINDOW_FILES_PER_WORKER_V1,
        "a 40-file fixture at worker width 4 must admit a {}-file window, not a bare 4-file one",
        4 * LEXICAL_DECODE_WINDOW_FILES_PER_WORKER_V1,
    );
}

/// Draining every page of a many-file sealed generation must call
/// `fill_admitted_window` (and therefore `code_index.workers.install`)
/// `ceil(file_count / (workers * multiplier))` times, not `ceil(file_count /
/// workers)` times. This is the call-count reduction the window multiplier
/// exists for.
#[test]
fn draining_a_many_file_generation_amortizes_install_calls_by_the_multiplier() {
    let file_count = 40usize;
    let fixture = fixture_for_source_files(
        BATCH_FIXTURE_SOURCE,
        "src/window_fixture.rs",
        "rust",
        file_count,
    );
    let workers = 4usize;
    let _width = ForcedWorkerWidth::install(workers);
    let mut source = fixture.open();
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");

    let mut window_fills = 0usize;
    let mut start_index = 0usize;
    loop {
        let file_offset = source.file_ranges[start_index].0;
        // Mirrors `ensure_admitted_file`'s clear-then-refill on a window miss.
        source.admitted_window.clear();
        source
            .fill_admitted_window(file_offset, &ActiveControl, read_pass.as_mut())
            .expect("window admits");
        window_fills += 1;
        start_index += source.admitted_window.len();
        if start_index >= file_count {
            break;
        }
    }

    let expected_fills = file_count.div_ceil(workers * LEXICAL_DECODE_WINDOW_FILES_PER_WORKER_V1);
    assert_eq!(
        window_fills,
        expected_fills,
        "draining {file_count} files at worker width {workers} must take {expected_fills} \
         window fills with the multiplier, not {} without it",
        file_count.div_ceil(workers),
    );
}

/// A builder that accepts only a prefix of each staged batch makes the source
/// restage the refused suffix. Those files were already read and admitted, so
/// draining the generation must still read each sealed segment exactly once
/// and mint the same pages a one-page drain does.
#[test]
fn prefix_accepted_batches_read_each_sealed_segment_once() {
    let file_count = 40usize;
    let fixture = fixture_for_source_files(
        BATCH_FIXTURE_SOURCE,
        "src/prefix_fixture.rs",
        "rust",
        file_count,
    );
    let _width = ForcedWorkerWidth::install(4);
    let expected = one_page_expectations(&fixture);
    let reads = Arc::new(AtomicUsize::new(0));
    let read_count = Arc::clone(&reads);
    let sealed = fixture.sealed.clone();
    let mut source = VerifiedSealedLexicalPageSourceV1::open_partitioned_sealed(
        &fixture.manifest,
        fixture.state_digest.clone(),
        move |_control, _layout| {
            let reader = sealed.begin_read_pass()?;
            let read_count = Arc::clone(&read_count);
            let pass: Box<SealedGenerationPackReadPassV1> =
                Box::new(move |request, buffer, _control| {
                    read_count.fetch_add(1, Ordering::SeqCst);
                    reader(request, buffer)
                });
            Ok(pass)
        },
        1,
        1024 * 1024,
        &fixture.operation,
    )
    .expect("partitioned source opens");
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let batch_pages = 8;
    let mut drained = Vec::new();
    loop {
        let first = drained.len().min(expected.len() - 1);
        let read = source
            .next_page_batch_if(
                &ActiveControl,
                read_pass.as_mut(),
                bounds_for(&expected[first..(first + batch_pages).min(expected.len())]),
                |_| Ok::<_, std::convert::Infallible>(NonZeroUsize::MIN),
            )
            .expect("source stages the batch")
            .expect("the prefix is accepted");
        match read {
            VerifiedSealedLexicalPageBatchReadV1::Pages(pages) => {
                assert_eq!(pages.len(), 1, "only the accepted prefix is returned");
                drained.push(expectation(&pages[0]));
            }
            VerifiedSealedLexicalPageBatchReadV1::Complete(receipt) => {
                receipt
                    .verify_completion(Some(source.cursor()))
                    .expect("prefix drain completes");
                break;
            }
        }
    }
    assert_eq!(drained, expected);
    assert_eq!(reads.load(Ordering::SeqCst), file_count);
}

#[test]
fn accepted_import_cursor_resumes_a_fresh_source_after_cancellation() {
    let imports = (0..128)
        .map(|ordinal| format!("import type {{ Type{ordinal} }} from \"module-{ordinal}\";\n"))
        .collect::<String>();
    let target_source = format!(
        "{imports}{}",
        (0..64)
            .map(|ordinal| {
                format!("export function targetItem{ordinal}(): number {{ return {ordinal}; }}\n")
            })
            .collect::<String>()
    );
    let target = fixture_for_typescript_source(&target_source);
    let generation = &target.generation;
    let admitted = admit_file_generation_artifacts(
        generation.files[0].as_ref(),
        &generation.manifest().snapshot_digest,
        1,
        &ActiveControl,
    )
    .expect("fixture file admits");
    let maximum_page_bytes = admitted
        .serialized_chunks
        .iter()
        .zip(&admitted.serialized_displays)
        .map(|(chunk, display)| {
            chunk
                .len()
                .saturating_add(display.as_ref().map_or(0, Vec::len))
        })
        .chain(admitted.serialized_imports.iter().map(Vec::len))
        .max()
        .expect("fixture exposes lexical records")
        .saturating_add(1);
    let import_bytes = admitted
        .serialized_imports
        .iter()
        .map(Vec::len)
        .sum::<usize>();
    assert!(
        import_bytes > maximum_page_bytes,
        "imports must span more than one bounded page"
    );

    let mut source = target.open_with_bounds(usize::MAX, maximum_page_bytes);
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");

    let boundary_cursor = loop {
        let previous_cursor = source.cursor().clone();
        let read = source
            .next_page_if(&ActiveControl, read_pass.as_mut(), |page| {
                page.verify_transition(Some(&previous_cursor))
                    .expect("source-minted page verifies before acceptance");
                Ok::<(), std::convert::Infallible>(())
            })
            .expect("source stages the next boundary page");
        let page = match read {
            Ok(VerifiedSealedLexicalPageReadV1::Page(page)) => page,
            Ok(VerifiedSealedLexicalPageReadV1::Complete(_)) => {
                panic!("fixture must expose a partial import cursor")
            }
            Err(never) => match never {},
        };
        if page.next_cursor().next_file_ordinal() == 0
            && page.next_cursor().next_import_ordinal() > 0
        {
            break page.next_cursor().clone();
        }
    };
    let persisted = boundary_cursor
        .persisted_bytes()
        .expect("accepted import cursor persists");
    let cursor_before_cancellation = source.cursor().clone();
    let error = source
        .next_page(&CancelDuringStaging::new(), read_pass.as_mut())
        .expect_err("cancellation interrupts the next import page");
    assert!(matches!(
        error,
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled)
    ));
    assert_eq!(
        source.cursor(),
        &cursor_before_cancellation,
        "cancelled staging must preserve the accepted import cursor"
    );

    let restored = VerifiedSealedLexicalCursorV1::restore_persisted(&persisted)
        .expect("accepted import cursor restores");
    drop(read_pass);
    let mut resumed = target.open_with_bounds(usize::MAX, maximum_page_bytes);
    let mut resumed_read_pass = resumed
        .begin_read_pass(&ActiveControl)
        .expect("resumed pass opens");
    resumed
        .restore_cursor(&restored, &ActiveControl, resumed_read_pass.as_mut())
        .expect("an accepted cursor must resume its authenticated source");
    let resumed_page = resumed
        .next_page_if(&ActiveControl, resumed_read_pass.as_mut(), |page| {
            page.verify_transition(Some(&restored))
                .expect("resumed import page continues the accepted cursor");
            Ok::<(), std::convert::Infallible>(())
        })
        .expect("resumed source stages an import page")
        .expect("resumed page acceptance is infallible");
    let VerifiedSealedLexicalPageReadV1::Page(resumed_page) = resumed_page else {
        panic!("imports must remain after the accepted boundary")
    };
    assert!(
        resumed_page.next_cursor().next_import_ordinal() > restored.next_import_ordinal(),
        "resumed acceptance must advance the import position"
    );
}

fn fixture_for_source(source: &str) -> SealedSourceFixture {
    fixture_for_source_parts(source, "src/batch_fixture.rs", "rust")
}

fn fixture_for_typescript_source(source: &str) -> SealedSourceFixture {
    fixture_for_source_parts(source, "src/batch_fixture.ts", "typescript")
}

fn fixture_for_source_parts(
    source: &str,
    logical_path: &str,
    language: &str,
) -> SealedSourceFixture {
    fixture_for_source_files(source, logical_path, language, 1)
}

fn fixture_for_source_files(
    source: &str,
    logical_path: &str,
    language: &str,
    file_count: usize,
) -> SealedSourceFixture {
    fixture_for_source_files_with_memory(
        source,
        logical_path,
        language,
        file_count,
        Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
    )
}

fn fixture_for_source_files_with_memory(
    source: &str,
    logical_path: &str,
    language: &str,
    file_count: usize,
    resident_memory: Arc<ProcessResidentMemoryV1>,
) -> SealedSourceFixture {
    let source = source.as_bytes();
    let file = SanitizedCodeFileV1 {
        file_occurrence_id: FileOccurrenceId::new("file.lexical-page-batch")
            .expect("fixture file occurrence ID"),
        logical_path: logical_path.to_owned(),
        language: Some(LanguageId::new(language).expect("fixture language ID")),
        content_digest: content_digest(source),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let mut files = (0..file_count)
        .map(|ordinal| {
            let mut file = file.clone();
            if ordinal > 0 {
                file.file_occurrence_id =
                    FileOccurrenceId::new(format!("file.lexical-page-batch-{ordinal}"))
                        .expect("fixture file identity");
                file.logical_path = format!("{ordinal}/{logical_path}");
            }
            file
        })
        .collect::<Vec<_>>();
    files.sort_by(|left, right| {
        (&left.logical_path, &left.file_occurrence_id)
            .cmp(&(&right.logical_path, &right.file_occurrence_id))
    });
    let snapshot = SanitizedCodeSnapshotV1 {
        repository: RepositoryId::new("repository.lexical-page-batch")
            .expect("fixture repository ID"),
        worktree: None,
        reference: None,
        source_revision: None,
        sanitizer_revision: SanitizerRevision::new("sanitizer.lexical-page-batch")
            .expect("fixture sanitizer revision"),
        sanitization_receipts: vec![
            SanitizationReceiptId::new("receipt.lexical-page-batch")
                .expect("fixture sanitization receipt"),
        ],
        content_identity: content_digest(source),
        captured_at: UtcMicros(1_000_000),
        files: files.clone(),
        omitted_sources: Vec::new(),
    };
    let request = CodeIndexBuildRequestV1 {
        resident_memory,
        snapshot,
        captured_files: files
            .into_iter()
            .map(|file| CodeIndexCapturedFileV1 {
                file_occurrence_id: file.file_occurrence_id,
                sanitized_bytes: Arc::from(source),
                sensitivity_level: SensitivityLevelV1::Public,
            })
            .collect(),
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
        },
        sealed_at: UtcMicros(1_100_000),
        target_projection_key: ProjectionKeyV1 {
            kind: ProjectionKindV1::Lexical,
            schema_revision: "lexical.v1".to_owned(),
            profile_digest: ManifestDigest::new(format!("sha256:{}", "e".repeat(64)))
                .expect("fixture projection profile digest"),
        },
    };
    let store = MemorySealedPublicationStoreV1::default();
    let mut owner = CodeIndexProductionOwnerV1::new(
        CodeIndexProductionConfigV1 {
            include_submodules: false,
            project_id: ProjectId::new("project.lexical-page-batch").expect("fixture project ID"),
            repository: RepositoryId::new("repository.lexical-page-batch")
                .expect("fixture repository ID"),
            sanitizer_revision: SanitizerRevision::new("sanitizer.lexical-page-batch")
                .expect("fixture sanitizer revision"),
            policy_revision: PolicyRevisionId::new("policy.lexical-page-batch")
                .expect("fixture policy revision"),
            chunker_revision: ChunkerRevision::new("chunker.lexical-page-batch")
                .expect("fixture chunker revision"),
            privacy_domain: PrivacyDomainId::new("privacy.lexical-page-batch")
                .expect("fixture privacy domain"),
            privacy_key_epoch: 7,
            max_snapshot_age_micros: None,
        },
        store.clone(),
    )
    .expect("fixture production owner opens");
    let operation = request.resident_memory.begin_operation();
    let generation = owner
        .build_and_publish(request, &ActiveControl)
        .expect("fixture generation publishes");
    let sealed = generation.sealed_generation().clone();
    let manifest = generation.manifest_bytes().to_vec();
    let reader = sealed.begin_read_pass().expect("published read pass opens");
    let mut manifest_memory =
        ConstructionMemoryV1::new(operation.clone()).expect("manifest admission");
    let generation = Arc::new(
        CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
            generation.manifest_bytes(),
            &SharedDecodedContentPoolV1::default(),
            |request, buffer| reader(request, buffer),
            &mut |bytes| {
                let bytes = u64::try_from(bytes)
                    .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
                manifest_memory.resize(bytes)
            },
        )
        .expect("fixture generation decodes"),
    );
    let state_digest = ManifestDigest::from_sha256_bytes(&Sha256::digest(&manifest))
        .expect("fixture manifest digest is canonical");
    SealedSourceFixture {
        manifest,
        sealed,
        _store: store,
        state_digest,
        generation,
        operation,
    }
}

fn one_page_expectations(fixture: &SealedSourceFixture) -> Vec<OnePageExpectation> {
    let mut source = fixture.open();
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let mut expectations = Vec::new();
    loop {
        match source
            .next_page(&ActiveControl, read_pass.as_mut())
            .expect("fixture one-page read")
        {
            VerifiedSealedLexicalPageReadV1::Page(page) => {
                expectations.push(expectation(&page));
            }
            VerifiedSealedLexicalPageReadV1::Complete(receipt) => {
                receipt
                    .verify_completion(Some(source.cursor()))
                    .expect("fixture one-page receipt verifies");
                return expectations;
            }
        }
    }
}

fn expectation(page: &VerifiedSealedLexicalPageV1) -> OnePageExpectation {
    OnePageExpectation {
        page_ordinal: page.page_ordinal(),
        chunk_count: page.chunk_count(),
        payload_bytes: page.payload_bytes(),
        import_count: page.import_count(),
        import_payload_bytes: page.import_payload_bytes(),
        page_digest: page.page_digest().as_str().to_owned(),
        next_cursor: page
            .next_cursor()
            .persisted_bytes()
            .expect("one-page cursor persists"),
        retained_owned_bytes: page.retained_owned_bytes(),
    }
}

fn assert_page_matches(page: &VerifiedSealedLexicalPageV1, expected: &OnePageExpectation) {
    assert_eq!(page.page_ordinal(), expected.page_ordinal);
    assert_eq!(page.chunk_count(), expected.chunk_count);
    assert_eq!(page.payload_bytes(), expected.payload_bytes);
    assert_eq!(page.import_count(), expected.import_count);
    assert_eq!(page.import_payload_bytes(), expected.import_payload_bytes);
    assert_eq!(page.page_digest().as_str(), expected.page_digest.as_str());
    assert_eq!(
        page.next_cursor()
            .persisted_bytes()
            .expect("batch page cursor persists"),
        expected.next_cursor,
    );
}

fn bounds_for(expected: &[OnePageExpectation]) -> VerifiedSealedLexicalPageBatchBoundsV1 {
    let page_slots = std::mem::size_of::<VerifiedSealedLexicalPageV1>()
        .checked_mul(expected.len())
        .expect("fixture page-slot bytes do not overflow");
    let retained_bytes = expected.iter().fold(page_slots, |bytes, page| {
        bytes
            .checked_add(page.retained_owned_bytes)
            .expect("fixture retained bytes do not overflow")
    });
    VerifiedSealedLexicalPageBatchBoundsV1::new(expected.len(), retained_bytes)
        .expect("fixture batch bounds are retainable")
}

fn pages(read: VerifiedSealedLexicalPageBatchReadV1) -> Vec<VerifiedSealedLexicalPageV1> {
    match read {
        VerifiedSealedLexicalPageBatchReadV1::Pages(pages) => pages,
        VerifiedSealedLexicalPageBatchReadV1::Complete(_) => {
            panic!("fixture must stage lexical pages")
        }
    }
}

#[test]
fn batch_bounds_refuse_limits_that_cannot_retain_a_bounded_page_batch() {
    let page_slot_bytes = std::mem::size_of::<VerifiedSealedLexicalPageV1>();
    for (maximum_pages, maximum_retained_bytes) in
        [(0, 1), (1, 0), (1, page_slot_bytes.saturating_sub(1))]
    {
        let error =
            VerifiedSealedLexicalPageBatchBoundsV1::new(maximum_pages, maximum_retained_bytes)
                .expect_err("an unbounded or unretainable batch must be refused");
        assert!(matches!(error, CodeIndexProductionErrorV1::Contract(_)));
    }
}

#[test]
fn rejected_batch_keeps_the_exact_cursor_and_retries_the_first_one_page_value() {
    let fixture = fixture();
    let expected = one_page_expectations(&fixture);
    assert!(
        expected.len() >= 2,
        "fixture must provide a multi-page source"
    );
    let mut source = fixture.open();
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let cursor_before = source
        .cursor()
        .persisted_bytes()
        .expect("initial cursor persists");
    let rejected = source
        .next_page_batch_if(
            &ActiveControl,
            read_pass.as_mut(),
            bounds_for(&expected[..2]),
            |pages| {
                assert_eq!(pages.len(), 2, "fixture stages a full two-page batch");
                Err::<NonZeroUsize, _>("builder rejects the complete batch")
            },
        )
        .expect("source stages the rejected batch");
    assert_eq!(
        rejected.expect_err("callback refusal must be surfaced"),
        "builder rejects the complete batch"
    );
    assert_eq!(
        source
            .cursor()
            .persisted_bytes()
            .expect("rejected cursor persists"),
        cursor_before,
    );

    let retried = match source
        .next_page(&ActiveControl, read_pass.as_mut())
        .expect("one-page retry")
    {
        VerifiedSealedLexicalPageReadV1::Page(page) => page,
        VerifiedSealedLexicalPageReadV1::Complete(_) => panic!("fixture must retain pages"),
    };
    assert_page_matches(&retried, &expected[0]);
}

#[test]
fn rejected_page_can_tighten_future_chunk_bound_without_advancing_cursor() {
    let fixture = fixture();
    let mut source = fixture.open_with_page_chunks(4);
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let cursor_before = source
        .cursor()
        .persisted_bytes()
        .expect("initial cursor persists");
    let bounds = VerifiedSealedLexicalPageBatchBoundsV1::new(1, 128 * 1024 * 1024)
        .expect("one-page fixture bound is valid");
    let rejected = source
        .next_page_batch_if(&ActiveControl, read_pass.as_mut(), bounds, |pages| {
            assert_eq!(pages.len(), 1);
            assert_eq!(pages[0].chunk_count(), 4);
            Err::<NonZeroUsize, _>("builder rejects the four-chunk page")
        })
        .expect("source stages the rejected page");
    assert_eq!(
        rejected.expect_err("callback refusal must be surfaced"),
        "builder rejects the four-chunk page"
    );
    assert_eq!(
        source
            .cursor()
            .persisted_bytes()
            .expect("rejected cursor persists"),
        cursor_before,
    );

    assert_eq!(source.tighten_page_record_bound(), Some((4, 2)));
    let retried = match source
        .next_page(&ActiveControl, read_pass.as_mut())
        .expect("tightened retry")
    {
        VerifiedSealedLexicalPageReadV1::Page(page) => page,
        VerifiedSealedLexicalPageReadV1::Complete(_) => panic!("fixture must retain pages"),
    };
    assert_eq!(retried.chunk_count(), 2);
    assert_eq!(retried.page_ordinal(), 0);
}

#[test]
fn rejected_import_page_subdivides_without_advancing_cursor() {
    let imports = (0..32)
        .map(|ordinal| format!("import type {{ Type{ordinal} }} from \"module-{ordinal}\";\n"))
        .collect::<String>();
    let fixture = fixture_for_typescript_source(&format!(
        "{imports}export function item(): number {{ return 1; }}\n"
    ));
    let mut source = fixture.open_with_page_chunks(4);
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let bounds = VerifiedSealedLexicalPageBatchBoundsV1::new(1, 128 * 1024 * 1024)
        .expect("one-page fixture bound is valid");
    let cursor_before = loop {
        let cursor = source.cursor().clone();
        let read = source
            .next_page(&ActiveControl, read_pass.as_mut())
            .expect("fixture page");
        let VerifiedSealedLexicalPageReadV1::Page(page) = read else {
            panic!("fixture must expose an import-only page");
        };
        if page.chunk_count() == 0 && page.imports().len() == 4 {
            source
                .restore_cursor_classified(&cursor, &ActiveControl, read_pass.as_mut())
                .expect("restore uncommitted import page");
            break cursor;
        }
    };
    let rejected = source
        .next_page_batch_if(&ActiveControl, read_pass.as_mut(), bounds, |pages| {
            assert_eq!(pages.len(), 1);
            assert_eq!(pages[0].chunk_count(), 0);
            assert_eq!(pages[0].imports().len(), 4);
            Err::<NonZeroUsize, _>("builder rejects the four-import page")
        })
        .expect("source stages import page");
    assert_eq!(
        rejected.expect_err("callback refusal must be surfaced"),
        "builder rejects the four-import page"
    );
    assert_eq!(source.cursor(), &cursor_before);
    assert_eq!(source.tighten_page_record_bound(), Some((4, 2)));
    assert_eq!(source.cursor(), &cursor_before);
    let VerifiedSealedLexicalPageReadV1::Page(page) = source
        .next_page(&ActiveControl, read_pass.as_mut())
        .expect("subdivided import page")
    else {
        panic!("fixture must retain import records");
    };
    assert_eq!(page.chunk_count(), 0);
    assert_eq!(page.imports().len(), 2);
}

#[test]
fn out_of_range_accepted_prefix_keeps_the_exact_cursor_and_retries_the_first_page() {
    let fixture = fixture();
    let expected = one_page_expectations(&fixture);
    assert!(
        expected.len() >= 2,
        "fixture must provide a multi-page source"
    );
    let mut source = fixture.open();
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let cursor_before = source
        .cursor()
        .persisted_bytes()
        .expect("initial cursor persists");
    let error = source
        .next_page_batch_if(
            &ActiveControl,
            read_pass.as_mut(),
            bounds_for(&expected[..2]),
            |pages| {
                assert_eq!(pages.len(), 2, "fixture stages a full two-page batch");
                Ok::<_, ()>(
                    NonZeroUsize::new(pages.len() + 1)
                        .expect("out-of-range accepted prefix remains non-zero"),
                )
            },
        )
        .expect_err("out-of-range accepted prefix must be refused");
    assert!(matches!(error, CodeIndexProductionErrorV1::Contract(_)));
    assert_eq!(
        source
            .cursor()
            .persisted_bytes()
            .expect("rejected cursor persists"),
        cursor_before,
    );

    let retried = match source
        .next_page(&ActiveControl, read_pass.as_mut())
        .expect("one-page retry")
    {
        VerifiedSealedLexicalPageReadV1::Page(page) => page,
        VerifiedSealedLexicalPageReadV1::Complete(_) => panic!("fixture must retain pages"),
    };
    assert_page_matches(&retried, &expected[0]);
}

#[test]
fn retained_byte_bound_stops_before_the_next_larger_one_page_value() {
    let fixture = fixture();
    let expected = one_page_expectations(&fixture);
    let (start, first, second) = expected
        .windows(2)
        .enumerate()
        .find_map(|(index, pair)| {
            (pair[0].retained_owned_bytes < pair[1].retained_owned_bytes)
                .then_some((index, &pair[0], &pair[1]))
        })
        .expect("fixture has an increasing one-page retained-byte boundary");
    let mut source = fixture.open();
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    for _ in 0..start {
        let _ = source
            .next_page(&ActiveControl, read_pass.as_mut())
            .expect("advance to retained boundary");
    }
    let page_slots = std::mem::size_of::<VerifiedSealedLexicalPageV1>()
        .checked_mul(2)
        .expect("fixture page-slot bytes do not overflow");
    let bounds = VerifiedSealedLexicalPageBatchBoundsV1::new(
        2,
        page_slots
            .checked_add(first.retained_owned_bytes)
            .expect("fixture retained bound does not overflow"),
    )
    .expect("first page fits the retained-byte bound");
    let batch = source
        .next_page_batch_if(&ActiveControl, read_pass.as_mut(), bounds, |pages| {
            assert_eq!(pages.len(), 1, "larger next page must stay unstaged");
            Ok::<_, ()>(NonZeroUsize::new(pages.len()).expect("staged batch is non-empty"))
        })
        .expect("source stages the retained-byte-bounded batch")
        .expect("callback accepts the retained-byte-bounded batch");
    let batch = pages(batch);
    assert_eq!(batch.len(), 1);
    assert_page_matches(&batch[0], first);
    assert_eq!(
        source
            .cursor()
            .persisted_bytes()
            .expect("retained-byte cursor persists"),
        first.next_cursor,
    );

    let next = match source
        .next_page(&ActiveControl, read_pass.as_mut())
        .expect("read byte-stopped page")
    {
        VerifiedSealedLexicalPageReadV1::Page(page) => page,
        VerifiedSealedLexicalPageReadV1::Complete(_) => panic!("fixture must retain next page"),
    };
    assert_page_matches(&next, second);
}

#[test]
fn cancellation_during_staging_keeps_the_exact_pre_batch_cursor() {
    let fixture = fixture();
    let expected = one_page_expectations(&fixture);
    assert!(
        expected.len() >= 2,
        "fixture must provide a multi-page source"
    );
    let mut source = fixture.open();
    let mut read_pass = source
        .begin_read_pass(&ActiveControl)
        .expect("read pass opens");
    let cursor_before = source
        .cursor()
        .persisted_bytes()
        .expect("initial cursor persists");
    let control = CancelDuringStaging::new();
    let mut callback_called = false;
    let error = source
        .next_page_batch_if(
            &control,
            read_pass.as_mut(),
            bounds_for(&expected[..2]),
            |_| {
                callback_called = true;
                Ok::<_, ()>(NonZeroUsize::MIN)
            },
        )
        .expect_err("cancellation must interrupt batch staging");
    assert!(matches!(
        error,
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled)
    ));
    assert!(
        control.checks.load(Ordering::Acquire) > 1,
        "cancellation must be checked during source staging"
    );
    assert!(
        !callback_called,
        "cancelled staging must not invoke the callback"
    );
    assert_eq!(
        source
            .cursor()
            .persisted_bytes()
            .expect("cancelled cursor persists"),
        cursor_before,
    );
}

/// Runs from [`file_replacement_runs`] as `(parent_files, files)` pairs,
/// where a file is carried when its path matches and it is not in `edited`.
fn replacement_runs(
    paths: &[&str],
    parent_paths: &[&str],
    edited: &[&str],
) -> Vec<(std::ops::Range<u64>, std::ops::Range<u64>)> {
    file_replacement_runs(paths, parent_paths, |file, _| {
        !edited.contains(&paths[file])
    })
    .expect("ordinals fit")
    .into_iter()
    .map(|run| (run.parent_files, run.files))
    .collect()
}

#[test]
fn file_replacement_runs_align_rosters_by_path() {
    let parent = ["b", "d", "f"];
    assert_eq!(replacement_runs(&parent, &parent, &[]), vec![]);
    assert_eq!(
        replacement_runs(&parent, &parent, &["d"]),
        vec![(1..2, 1..2)]
    );
    assert_eq!(
        replacement_runs(&["a", "b", "d", "f"], &parent, &[]),
        vec![(0..0, 0..1)],
        "a file added first"
    );
    assert_eq!(
        replacement_runs(&["b", "d", "f", "g"], &parent, &[]),
        vec![(3..3, 3..4)],
        "a file added last"
    );
    assert_eq!(
        replacement_runs(&["d", "f"], &parent, &[]),
        vec![(0..1, 0..0)],
        "the first file removed"
    );
    assert_eq!(
        replacement_runs(&["b", "d"], &parent, &[]),
        vec![(2..3, 2..2)],
        "the last file removed"
    );
    assert_eq!(
        replacement_runs(&["b", "c", "f"], &parent, &[]),
        vec![(1..2, 1..2)],
        "a removal beside an addition is one run"
    );
    assert_eq!(
        replacement_runs(&["a", "b", "e", "f"], &parent, &["f"]),
        vec![(0..0, 0..1), (1..3, 2..4)],
        "an edit after a replacement extends that run"
    );
    assert_eq!(
        replacement_runs(&["x", "y"], &parent, &[]),
        vec![(0..3, 0..2)],
        "every file replaced"
    );
    assert_eq!(
        replacement_runs(&[], &parent, &[]),
        vec![(0..3, 0..0)],
        "every file removed"
    );
}
