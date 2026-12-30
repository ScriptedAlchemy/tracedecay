//! `CodeIndexPublishedGenerationV1::retained_bytes` is what admission charges
//! for a built index. Count live allocations to check the charge.
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use sha2::{Digest, Sha256};
use tracedecay_code_index::chunks::content_digest;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexExecutionControlV1,
    CodeIndexProductionConfigV1, CodeIndexProductionOwnerV1,
};
use tracedecay_domain::research::release_thread_canonical_scratch;
use tracedecay_domain::test_fixtures::id;
use tracedecay_domain::{
    ChunkerRevision, CodeSnapshotFileV1, CodeSnapshotV1, FileOccurrenceId, LanguageId, ProjectId,
    RepositoryId, SnapshotFileDispositionV1, UtcMicros,
};

struct CountingAllocator;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let live = LIVE.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
        PEAK.fetch_max(live, Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        unsafe { System.dealloc(pointer, layout) }
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        if size >= layout.size() {
            let live =
                LIVE.fetch_add(size - layout.size(), Ordering::Relaxed) + size - layout.size();
            PEAK.fetch_max(live, Ordering::Relaxed);
        } else {
            LIVE.fetch_sub(layout.size() - size, Ordering::Relaxed);
        }
        unsafe { System.realloc(pointer, layout, size) }
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

/// The counters are process-wide, so measurements run one at a time.
static MEASUREMENT: Mutex<()> = Mutex::new(());

/// Live bytes without the buffers a hashing thread keeps between calls. On a
/// busy machine a worker may hash for the first time in the measured build, so
/// a warm build cannot stand in for releasing them.
fn settled_live() -> usize {
    // Blood releases worker scratch at lane exit. Only this thread remains.
    release_thread_canonical_scratch();
    LIVE.load(Ordering::Relaxed)
}

struct Active;

impl CodeIndexExecutionControlV1 for Active {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

/// A Rust module that exercises every per-file artifact: documented public
/// items, a struct with methods, imports of sibling modules, cross-module
/// calls the seal binds, and bare calls it leaves unresolved.
fn module_source(ordinal: usize) -> String {
    let next = (ordinal + 1) % 300;
    format!(
        "//! Module {ordinal}.\n\nuse crate::module_{next:03}::transform_{next};\nuse std::collections::HashMap;\n\n\
         /// Transform the input for module {ordinal}.\npub fn transform_{ordinal}(input: &str, limit: usize) -> usize {{\n    let trimmed = input.trim();\n    let mut total = 0;\n    for (index, part) in trimmed.split(',').enumerate() {{\n        if index >= limit {{ break; }}\n        total += part.len() * {ordinal};\n    }}\n    total + helper_value(total)\n}}\n\n\
         pub fn describe_{ordinal}(value: u64) -> String {{\n    let doubled = value * 2;\n    let label = format!(\"{{doubled}}-{ordinal}\");\n    transform_{next}(&label, 3);\n    label.to_uppercase()\n}}\n\n\
         pub struct Holder{ordinal} {{\n    map: HashMap<u32, u32>,\n}}\n\n\
         impl Holder{ordinal} {{\n    pub fn get(&self, key: u32) -> Option<u32> {{\n        self.map.get(&key).copied()\n    }}\n\n    pub fn total(&self) -> u32 {{\n        self.map.values().sum::<u32>() + external_sum(self.map.len())\n    }}\n}}\n"
    )
}

fn request(files: usize) -> CodeIndexBuildRequestV1 {
    let mut snapshot_files = Vec::new();
    let mut captured = Vec::new();
    let mut identity = Sha256::new();
    for ordinal in 0..files {
        let source = module_source(ordinal);
        let path = format!("src/module_{ordinal:03}.rs");
        identity.update(path.as_bytes());
        identity.update([0]);
        identity.update(source.as_bytes());
        let occurrence = id::<FileOccurrenceId>(&format!("file.accounting.{ordinal:03}"));
        snapshot_files.push(CodeSnapshotFileV1 {
            file_occurrence_id: occurrence.clone(),
            logical_path: path,
            language: Some(id::<LanguageId>("rust")),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        });
        captured.push(CodeIndexCapturedFileV1 {
            file_occurrence_id: occurrence,
            source_bytes: Arc::from(source.as_bytes()),
        });
    }
    CodeIndexBuildRequestV1 {
        resident_memory: std::sync::Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: CodeSnapshotV1 {
            repository: id::<RepositoryId>("repository.accounting"),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: content_digest(&identity.finalize()),
            captured_at: UtcMicros(1_000_000),
            files: snapshot_files,
            omitted_sources: Vec::new(),
        },
        captured_files: captured,
    }
}

fn config() -> CodeIndexProductionConfigV1 {
    CodeIndexProductionConfigV1 {
        project_id: id::<ProjectId>("project.accounting"),
        repository: id::<RepositoryId>("repository.accounting"),
        chunker_revision: id::<ChunkerRevision>("chunker.v2"),
    }
}

#[test]
fn a_built_generation_leaves_live_only_what_its_generation_charges() {
    let _measurement = MEASUREMENT.lock().unwrap_or_else(PoisonError::into_inner);
    // Grammars and extractor registries initialize once per process.
    drop(
        CodeIndexProductionOwnerV1::new(config())
            .expect("owner")
            .build(request(300), None, &Active)
            .expect("warm build"),
    );

    let owner = CodeIndexProductionOwnerV1::new(config()).expect("owner");
    let before = settled_live();
    let generation = owner.build(request(300), None, &Active).expect("build");
    let live = settled_live() - before;
    let retained = usize::try_from(generation.retained_bytes()).expect("retained");
    assert!(
        live * 10 <= retained * 11,
        "a built generation left {live} bytes live but its generation charges {retained}"
    );
}

/// Blood fills the record tables that Rust adopts, so a mistake in either's
/// ownership would leave rows behind.
#[test]
fn a_dropped_generation_leaves_nothing_live() {
    let _measurement = MEASUREMENT.lock().unwrap_or_else(PoisonError::into_inner);
    let owner = CodeIndexProductionOwnerV1::new(config()).expect("owner");
    drop(
        owner
            .build(request(300), None, &Active)
            .expect("warm build"),
    );
    let before = settled_live();
    let parent = owner.build(request(300), None, &Active).expect("build");
    let retained = usize::try_from(parent.retained_bytes()).expect("retained");
    let mut unchanged = request(300);
    unchanged.captured_files.clear();
    let child = owner
        .build(unchanged, Some(&parent), &Active)
        .expect("successor");
    drop((parent, child));
    let left = settled_live().saturating_sub(before);
    assert!(
        left * 100 <= retained,
        "two dropped generations left {left} of {retained} bytes live"
    );
}
