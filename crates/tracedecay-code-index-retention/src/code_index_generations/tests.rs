#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use super::{journal, receipt_store};
#[cfg(target_os = "linux")]
use std::ffi::CString;
#[cfg(target_os = "linux")]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
#[cfg(target_os = "linux")]
use std::os::unix::ffi::OsStrExt;
use tracedecay_code_index::production::{
    SealedGenerationContentExtentV1, SealedGenerationContentPackV1, SealedGenerationContentRosterV1,
};
use tracedecay_domain::sha256_hex_suffix;

mod graph_replay_pool_lock_tests;
mod graph_replay_release_tests;
mod text_artifact_recovery_tests;

fn single_segment_content_pack(bytes: &[u8]) -> SealedGenerationContentRosterV1 {
    let digest = ManifestDigest::from_sha256_bytes(&Sha256::digest(bytes)).expect("content digest");
    let size_bytes = u64::try_from(bytes.len()).expect("content byte count");
    SealedGenerationContentRosterV1 {
        packs: vec![SealedGenerationContentPackV1 {
            digest: digest.clone(),
            size_bytes,
            extents: vec![SealedGenerationContentExtentV1 {
                digest,
                offset: 0,
                size_bytes,
            }],
        }],
    }
}

#[cfg(unix)]
fn segment_mark_manifest_bytes(evidence_bytes: &[u8]) -> Vec<u8> {
    let evidence_digest = encode_tagged_lowercase_hex("sha256:", &Sha256::digest(evidence_bytes));
    let segment_descriptor = serde_json::json!({
        "segment_digest": evidence_digest,
        "segment_size_bytes": evidence_bytes.len(),
        "decoded_size_bytes": evidence_bytes.len(),
    });
    let generation = serde_json::json!({
        "format_revision": SEALED_GENERATION_FORMAT_REVISION_V1,
        "manifest": {
            "generation_id": "generation.v1.manifest-open",
            "seal": { "sealed_at": 7 }
        },
        "snapshot": { "files": [] },
        "file_segments": [],
        "file_evidence": [],
        "content_packs": single_segment_content_pack(evidence_bytes),
        "generation_evidence": {
            "segment_digest": evidence_digest,
            "segment_size_bytes": evidence_bytes.len(),
            "pages": [{
                "page_ordinal": 0,
                "page_digest": evidence_digest,
                "page_size_bytes": evidence_bytes.len()
            }]
        },
        "code_graph_pages": [],
        "resolution_index": {
            "definitions": [segment_descriptor.clone()],
            "references": [segment_descriptor.clone()],
            "import_aliases": segment_descriptor
        }
    });
    let generation_bytes = serde_json::to_vec(&generation).expect("serialize generation");
    serde_json::to_vec(&serde_json::json!({
        "state_digest": encode_tagged_lowercase_hex("sha256:", &Sha256::digest(&generation_bytes)),
        "generation": generation,
    }))
    .expect("serialize sealed manifest")
}

/// Marks the newest `count` superseded fixture generations as vector-readable
/// sources so a fixture keeps exactly one collectable generation: the exact
/// liveness mark production uses.
fn protected_superseded(
    generations: &[FixtureGeneration],
    count: usize,
) -> BTreeSet<CodeGenerationId> {
    generations
        .iter()
        .rev()
        .skip(1)
        .take(count)
        .map(|generation| generation.id.clone())
        .collect()
}

fn indexed_generation(
    sequence: usize,
    sealed_at_micros: i64,
    size_bytes: u64,
    exact: bool,
) -> DurableGenerationIndexEntryV1 {
    DurableGenerationIndexEntryV1 {
        generation_id: format!("generation.v1.retention.{sequence:08}"),
        snapshot_content_identity: format!("sha256:{sequence:064x}"),
        sealed_at_micros,
        size_bytes,
        segment_bytes: 0,
        generation_file: format!("generation-{sequence:064x}.json"),
        state_digest: format!("sha256:{sequence:064x}"),
        source_reference: exact.then(|| format!("refs/heads/branch-{sequence}")),
        source_revision: exact.then(|| format!("{sequence:040x}")),
        source_tree: exact.then(|| format!("{:040x}", sequence + 1)),
        cardinality: DurableGenerationCardinalityV1 {
            file_count: 0,
            chunk_count: 0,
            symbol_count: 0,
        },
        text_artifact: None,
    }
}

fn text_artifact(
    generation_id: &CodeGenerationId,
    sequence: usize,
    artifact_size_bytes: u64,
) -> DurableCodeTextArtifactDescriptorV1 {
    DurableCodeTextArtifactDescriptorV1 {
        generation_id: generation_id.clone(),
        artifact_file: format!("text-artifact-{sequence:064x}.bin"),
        artifact_digest: ManifestDigest::new(format!("sha256:{sequence:064x}"))
            .expect("artifact digest"),
        artifact_size_bytes,
        content_key: ManifestDigest::new(format!("sha256:{}", "c".repeat(64)))
            .expect("content key"),
    }
}

fn text_artifact_for_bytes(
    generation_id: &CodeGenerationId,
    bytes: &[u8],
) -> DurableCodeTextArtifactDescriptorV1 {
    let digest_bytes = Sha256::digest(bytes);
    let digest = encode_lowercase_hex(&digest_bytes);
    DurableCodeTextArtifactDescriptorV1 {
        generation_id: generation_id.clone(),
        artifact_file: format!("text-artifact-{digest}.bin"),
        artifact_digest: ManifestDigest::from_sha256_bytes(&digest_bytes).expect("artifact digest"),
        artifact_size_bytes: u64::try_from(bytes.len()).expect("artifact byte count"),
        content_key: ManifestDigest::new(format!("sha256:{}", "c".repeat(64)))
            .expect("content key"),
    }
}

fn write_text_artifact(
    store: &tempfile::TempDir,
    descriptor: &DurableCodeTextArtifactDescriptorV1,
    bytes: &[u8],
) -> PathBuf {
    let root = code_text_artifacts_root(store.path());
    std::fs::create_dir_all(&root).expect("create artifact root");
    let path = root.join(&descriptor.artifact_file);
    std::fs::write(&path, bytes).expect("write artifact bytes");
    path
}

fn attach_fixture_text_artifact(
    store: &tempfile::TempDir,
    generation: &FixtureGeneration,
    bytes: &[u8],
) -> DurableCodeTextArtifactDescriptorV1 {
    let descriptor = text_artifact_for_bytes(&generation.id, bytes);
    write_text_artifact(store, &descriptor, bytes);
    let expected = read_active_pointer(store.path()).expect("read fixture pointer");
    let sealed_identity = DurableSealedCodeGenerationIdentityV1 {
        locator: generation.file.clone(),
        digest: ManifestDigest::new(generation.state_digest.clone()).expect("sealed digest"),
        size_bytes: generation.size_bytes,
    };
    let lock = acquire_code_generation_store_lock(store.path()).expect("generation store lock");
    attach_verified_text_artifact_under_lock(
        &lock,
        &expected,
        &sealed_identity,
        descriptor.clone(),
    )
    .expect("attach fixture artifact");
    descriptor
}

#[test]
fn durable_index_bounds_clean_and_dirty_history_by_ttl_bytes_and_count() {
    let now = MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1 * 2;
    let active = indexed_generation(99, now, 32, true);
    let mut segment_heavy = indexed_generation(1, now - 3, 1, true);
    segment_heavy.segment_bytes = MAX_DURABLE_GENERATION_INDEX_BYTES_V1;
    let mut entries = vec![
        indexed_generation(
            0,
            now - MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1 - 1,
            1,
            false,
        ),
        segment_heavy,
        indexed_generation(2, now - 2, 32, false),
        active.clone(),
    ];
    entries.extend(
        (3..=MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1 + 2)
            .map(|sequence| indexed_generation(sequence, now - 1, 1, sequence % 2 == 0)),
    );

    let removed = retain_bounded_generation_index(&mut entries, &active.generation_id);

    assert!(
        removed >= 3,
        "TTL, byte, and count pressure must evict history"
    );
    assert!(entries.iter().any(|entry| entry == &active));
    assert!(entries.len() <= MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1);
    assert!(
        entries
            .iter()
            .map(|entry| entry.size_bytes.saturating_add(entry.segment_bytes))
            .sum::<u64>()
            <= MAX_DURABLE_GENERATION_INDEX_BYTES_V1
    );
    assert!(
        entries.iter().all(|entry| {
            entry.generation_id == active.generation_id
                || entry.sealed_at_micros >= now - MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1
        }),
        "dirty generations are not exempt from the TTL"
    );
}

#[test]
fn durable_index_counts_text_bytes_and_never_evicts_the_active_text_head() {
    let now = MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1 * 2;
    let active = indexed_generation(99, now, 32, true);
    let mut text_head = indexed_generation(1, now - 3, 32, true);
    let text_head_id =
        CodeGenerationId::new(text_head.generation_id.clone()).expect("text-head generation id");
    text_head.text_artifact = Some(text_artifact(
        &text_head_id,
        1,
        MAX_DURABLE_GENERATION_INDEX_BYTES_V1,
    ));
    let mut entries = vec![
        indexed_generation(0, now - 4, 32, true),
        text_head.clone(),
        active.clone(),
    ];

    let removed = retain_bounded_generation_index_with_text_head(
        &mut entries,
        &active.generation_id,
        Some(&text_head.generation_id),
    );

    assert_eq!(removed, 1, "artifact bytes must participate in the bound");
    assert!(entries.contains(&active));
    assert!(entries.contains(&text_head));
}

/// The retention rule as the imperative remove/recompute loop it replaced:
/// recompute the whole vector's deduped bytes, evict the oldest removable
/// entry, repeat. Kept only as the equivalence and cost oracle for the
/// single-pass sweep.
fn reference_retain_bounded_generation_index(
    entries: &mut Vec<DurableGenerationIndexEntryV1>,
    active_generation_id: &str,
    active_text_head_generation_id: Option<&str>,
) -> GenerationIndexRetentionSweepV1 {
    fn deduped_bytes(entries: &[DurableGenerationIndexEntryV1], visits: &mut usize) -> u64 {
        *visits += entries.len();
        let generation_bytes = entries.iter().fold(0_u64, |total, entry| {
            total
                .saturating_add(entry.size_bytes)
                .saturating_add(entry.segment_bytes)
        });
        let mut artifacts = BTreeSet::new();
        entries.iter().fold(generation_bytes, |total, entry| {
            let Some(artifact) = entry.text_artifact.as_ref() else {
                return total;
            };
            if artifacts.insert(artifact.artifact_file.as_str()) {
                total.saturating_add(artifact.artifact_size_bytes)
            } else {
                total
            }
        })
    }

    entries.sort_by(|left, right| {
        (left.sealed_at_micros, left.generation_id.as_str())
            .cmp(&(right.sealed_at_micros, right.generation_id.as_str()))
    });
    let original_len = entries.len();
    let active_sealed_at = entries
        .iter()
        .find(|entry| entry.generation_id == active_generation_id)
        .map_or(i64::MIN, |entry| entry.sealed_at_micros);
    let oldest_retained =
        active_sealed_at.saturating_sub(MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1);
    entries.retain(|entry| {
        entry.generation_id == active_generation_id
            || active_text_head_generation_id == Some(entry.generation_id.as_str())
            || entry.sealed_at_micros >= oldest_retained
    });
    let mut accounting_visits = 0usize;
    loop {
        let total_bytes = deduped_bytes(entries, &mut accounting_visits);
        if entries.len() <= MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1
            && total_bytes <= MAX_DURABLE_GENERATION_INDEX_BYTES_V1
        {
            break;
        }
        let Some(index) = entries.iter().position(|entry| {
            entry.generation_id != active_generation_id
                && active_text_head_generation_id != Some(entry.generation_id.as_str())
        }) else {
            break;
        };
        entries.remove(index);
    }
    GenerationIndexRetentionSweepV1 {
        removed: original_len.saturating_sub(entries.len()),
        accounting_visits,
    }
}

/// Deterministic uneven history: an interleaved active generation and text
/// head, TTL-expired entries, a byte-heavy segment, a text artifact shared by
/// the three oldest live generations and one shared with the protected text
/// head, plus enough small entries to overflow the count bound. The retained
/// sequence is pinned exactly, in canonical order.
fn uneven_generation_history() -> (
    Vec<DurableGenerationIndexEntryV1>,
    DurableGenerationIndexEntryV1,
    DurableGenerationIndexEntryV1,
) {
    let now = MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1 * 3;
    let active = indexed_generation(500, now, 64, true);
    let mut text_head = indexed_generation(400, now - 50, 64, true);
    let text_head_id =
        CodeGenerationId::new(text_head.generation_id.clone()).expect("text-head generation id");
    let head_artifact = text_artifact(&text_head_id, 1, MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 4);
    text_head.text_artifact = Some(head_artifact.clone());
    let mut entries = vec![
        indexed_generation(
            1,
            now - MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1 - 5,
            1,
            false,
        ),
        indexed_generation(
            2,
            now - MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1 - 1,
            1,
            true,
        ),
        text_head.clone(),
        active.clone(),
    ];
    // The three oldest live generations share one half-budget artifact:
    // evicting the first two must not release its bytes, evicting the third
    // must. Together with the head artifact and the segment-heavy entry the
    // history starts exactly one artifact over the byte bound.
    let shared_id =
        CodeGenerationId::new(indexed_generation(20, 0, 0, false).generation_id).expect("id");
    let shared_artifact = text_artifact(&shared_id, 2, MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 2);
    for sequence in 20..23 {
        let mut entry = indexed_generation(
            sequence,
            now - 90 + i64::try_from(sequence - 20).expect("offset"),
            8,
            sequence % 2 == 0,
        );
        entry.text_artifact = Some(shared_artifact.clone());
        entries.push(entry);
    }
    let mut segment_heavy = indexed_generation(10, now - 70, 1, true);
    segment_heavy.segment_bytes = MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 4;
    entries.push(segment_heavy);
    // One removable generation shares the protected head's artifact, so its
    // eviction never releases those bytes.
    let mut head_sharer = indexed_generation(30, now - 60, 8, false);
    head_sharer.text_artifact = Some(head_artifact);
    entries.push(head_sharer);
    for sequence in 100..(100 + MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1 + 4) {
        entries.push(indexed_generation(
            sequence,
            now - 40 + i64::try_from(sequence - 100).expect("offset"),
            u64::try_from(sequence % 7 + 1).expect("size"),
            sequence % 3 == 0,
        ));
    }
    // Scramble the input order so the canonical sort is exercised.
    entries.rotate_left(5);
    entries.swap(0, 7);
    (entries, active, text_head)
}

#[test]
fn single_pass_sweep_pins_the_retained_sequence_of_an_uneven_history() {
    let (mut entries, active, text_head) = uneven_generation_history();
    let mut reference = entries.clone();

    let sweep = retain_bounded_generation_index_accounted(
        &mut entries,
        &active.generation_id,
        Some(&text_head.generation_id),
    );
    let reference_sweep = reference_retain_bounded_generation_index(
        &mut reference,
        &active.generation_id,
        Some(&text_head.generation_id),
    );

    let retained: Vec<&str> = entries
        .iter()
        .map(|entry| entry.generation_id.as_str())
        .collect();
    // TTL evicts 1 and 2. The byte bound then takes all three sharers of the
    // half-budget artifact (its bytes only drop once the last sharer goes),
    // and the count bound takes the segment-heavy 10, the head sharer 30, and
    // the six oldest small entries. Both protected heads stay in canonical
    // order among the newest survivors.
    let mut expected: Vec<String> = (106..136)
        .map(|sequence| format!("generation.v1.retention.{sequence:08}"))
        .collect();
    expected.insert(0, text_head.generation_id.clone());
    expected.push(active.generation_id.clone());
    assert_eq!(
        retained, expected,
        "retained sequence must be pinned exactly"
    );
    assert_eq!(entries.len(), MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1);
    assert_eq!(sweep.removed, 13);
    assert_eq!(
        entries, reference,
        "single pass must match the remove/recompute loop"
    );
    assert_eq!(sweep.removed, reference_sweep.removed);
    assert!(
        sweep.accounting_visits <= 2 * (entries.len() + sweep.removed),
        "single pass visits every entry at most twice (protected + suffix), saw {}",
        sweep.accounting_visits
    );
    assert!(
        reference_sweep.accounting_visits > sweep.accounting_visits,
        "the remove/recompute loop revisits the vector per eviction ({} visits) while the single pass does not ({} visits)",
        reference_sweep.accounting_visits,
        sweep.accounting_visits
    );
}

#[test]
fn single_pass_sweep_matches_the_remove_recompute_loop_on_randomized_histories() {
    // Small xorshift so the fixture is reproducible without a dependency.
    let mut state = 0x9E37_79B9_7F4A_7C15_u64;
    let mut next = move |bound: u64| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state % bound
    };
    let now = MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1 * 3;
    for round in 0..200 {
        let count = usize::try_from(next(70)).expect("count") + 1;
        let mut entries: Vec<DurableGenerationIndexEntryV1> = (0..count)
            .map(|sequence| {
                let age = i64::try_from(next(
                    u64::try_from(MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1).expect("ttl") * 2,
                ))
                .expect("age");
                let mut entry = indexed_generation(
                    sequence + round * 1000,
                    now - age,
                    match next(4) {
                        0 => MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 3,
                        1 => MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 16,
                        _ => next(1024),
                    },
                    next(2) == 0,
                );
                if next(3) == 0 {
                    entry.segment_bytes = MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 5;
                }
                if next(2) == 0 {
                    // A valid index names one size per artifact file, so the
                    // shared ordinal decides the size as well as the file.
                    let shared = usize::try_from(next(6)).expect("artifact ordinal");
                    let artifact_owner =
                        CodeGenerationId::new(entry.generation_id.clone()).expect("generation id");
                    let artifact_size = match shared {
                        0 => MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 2,
                        1 => MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 3,
                        other => u64::try_from(other).expect("ordinal") * 1_000,
                    };
                    entry.text_artifact =
                        Some(text_artifact(&artifact_owner, shared, artifact_size));
                }
                entry
            })
            .collect();
        let active_index = usize::try_from(next(u64::try_from(count).expect("count"))).expect("i");
        let active = entries[active_index].generation_id.clone();
        let text_head = if next(3) == 0 {
            None
        } else {
            let index = usize::try_from(next(u64::try_from(count).expect("count"))).expect("i");
            Some(entries[index].generation_id.clone())
        };
        // Duplicate sealed-at values are legal; the id breaks the tie.
        if count > 3 {
            let first = entries[1].sealed_at_micros;
            entries[2].sealed_at_micros = first;
        }
        let mut reference = entries.clone();

        let sweep =
            retain_bounded_generation_index_accounted(&mut entries, &active, text_head.as_deref());
        let reference_sweep = reference_retain_bounded_generation_index(
            &mut reference,
            &active,
            text_head.as_deref(),
        );

        assert_eq!(
            entries, reference,
            "round {round}: retained entries diverged"
        );
        assert_eq!(
            sweep.removed, reference_sweep.removed,
            "round {round}: removed count"
        );
    }
}

#[test]
fn single_pass_sweep_accounting_is_linear_on_thousands_of_shared_artifact_entries() {
    let now = MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1 * 3;
    let active = indexed_generation(0, now, 1, true);
    let entry_count = 4_096usize;
    let mut entries = Vec::with_capacity(entry_count + 1);
    entries.push(active.clone());
    // Every entry is within TTL and small, but the text artifacts are shared
    // in groups of eight and large enough that the byte bound forces evictions
    // one entry at a time until only the newest handful remain: the shape that
    // made the remove/recompute loop quadratic.
    for sequence in 1..=entry_count {
        let mut entry = indexed_generation(sequence, now - 1_000 + sequence as i64, 1, false);
        let owner = CodeGenerationId::new(entry.generation_id.clone()).expect("generation id");
        entry.text_artifact = Some(text_artifact(
            &owner,
            sequence / 8,
            MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 2,
        ));
        entries.push(entry);
    }
    let mut reference = entries.clone();

    let sweep =
        retain_bounded_generation_index_accounted(&mut entries, &active.generation_id, None);
    let reference_sweep =
        reference_retain_bounded_generation_index(&mut reference, &active.generation_id, None);

    assert_eq!(entries, reference);
    assert_eq!(sweep.removed, reference_sweep.removed);
    assert!(
        entries.len() <= MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1,
        "count bound must hold"
    );
    // Linear: one visit per protected entry plus one per removable entry.
    assert_eq!(
        sweep.accounting_visits,
        entry_count + 1,
        "single pass must account each entry exactly once"
    );
    // The old shape recomputed the whole (shrinking) vector once per eviction,
    // so its visits grow with evictions × entries; this fixture evicts nearly
    // everything, so it must be at least three orders of magnitude worse.
    assert!(
        reference_sweep.accounting_visits >= sweep.removed * (entry_count / 2),
        "reference loop visits {} must scale with evictions × entries",
        reference_sweep.accounting_visits
    );
    assert!(
        reference_sweep.accounting_visits >= 1_000 * sweep.accounting_visits,
        "single pass ({} visits) must be at least 1000x cheaper than the remove/recompute loop ({} visits)",
        sweep.accounting_visits,
        reference_sweep.accounting_visits
    );
}

type FixtureGeneration = super::fixture::GenerationStoreFixtureV1;

fn fixture_store(count: usize) -> (tempfile::TempDir, Vec<FixtureGeneration>) {
    let store = tempfile::TempDir::new().expect("create generation store");
    let generations = super::fixture::write_generation_store_fixture(store.path(), count);
    (store, generations)
}

struct TextArtifactMutationFixtureV1 {
    store: tempfile::TempDir,
    generation_id: CodeGenerationId,
    pointer: DurablePublicationPointerV1,
    sealed_identity: DurableSealedCodeGenerationIdentityV1,
}

fn text_artifact_mutation_fixture() -> TextArtifactMutationFixtureV1 {
    let (store, mut generations) = fixture_store(1);
    let active = generations.pop().expect("active generation");
    TextArtifactMutationFixtureV1 {
        pointer: read_active_pointer(store.path()).expect("active pointer"),
        sealed_identity: DurableSealedCodeGenerationIdentityV1 {
            locator: active.file,
            digest: ManifestDigest::new(active.state_digest).expect("sealed digest"),
            size_bytes: active.size_bytes,
        },
        generation_id: active.id,
        store,
    }
}

#[test]
fn verified_text_artifact_attachment_is_durable_and_idempotent_under_the_store_lock() {
    let fixture = text_artifact_mutation_fixture();
    let descriptor = text_artifact(&fixture.generation_id, 7, 4096);
    let lock =
        acquire_code_generation_store_lock(fixture.store.path()).expect("generation store lock");

    let updated = attach_verified_text_artifact_under_lock(
        &lock,
        &fixture.pointer,
        &fixture.sealed_identity,
        descriptor.clone(),
    )
    .expect("attach verified artifact");
    let repeated = attach_verified_text_artifact_under_lock(
        &lock,
        &updated,
        &fixture.sealed_identity,
        descriptor.clone(),
    )
    .expect("repeat exact attachment");
    drop(lock);

    assert_eq!(repeated, updated);
    assert_eq!(
        read_active_pointer(fixture.store.path())
            .expect("durable active pointer")
            .generation_index[0]
            .text_artifact
            .as_ref()
            .cloned(),
        Some(descriptor)
    );
}

#[test]
fn verified_text_artifact_attachment_retires_history_before_enforcing_byte_bound() {
    let (store, generations) = fixture_store(2);
    let prior = &generations[0];
    let active = &generations[1];
    let mut pointer = read_active_pointer(store.path()).expect("active pointer");
    let prior_artifact = text_artifact(&prior.id, 31, MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 2);
    pointer.generation_index.insert(
        0,
        DurableGenerationIndexEntryV1 {
            generation_id: prior.id.as_str().to_owned(),
            snapshot_content_identity: "snapshot.prior".to_owned(),
            sealed_at_micros: 0,
            size_bytes: prior.size_bytes,
            segment_bytes: 0,
            generation_file: prior.file.clone(),
            state_digest: prior.state_digest.clone(),
            source_reference: None,
            source_revision: None,
            source_tree: None,
            cardinality: DurableGenerationCardinalityV1 {
                file_count: 0,
                chunk_count: 0,
                symbol_count: 0,
            },
            text_artifact: Some(prior_artifact),
        },
    );
    pointer.generation_index_digest = durable_generation_index_digest(
        &pointer.generation_index,
        pointer.generation_index_truncated,
    )
    .expect("prior index digest");
    std::fs::write(
        store.path().join(ACTIVE_POINTER_FILE),
        serde_json::to_vec(&pointer).expect("serialize prior pointer"),
    )
    .expect("write prior pointer");

    let descriptor = text_artifact(&active.id, 32, MAX_DURABLE_GENERATION_INDEX_BYTES_V1 / 2);
    let sealed_identity = DurableSealedCodeGenerationIdentityV1 {
        locator: active.file.clone(),
        digest: ManifestDigest::new(active.state_digest.clone()).expect("sealed digest"),
        size_bytes: active.size_bytes,
    };
    let lock = acquire_code_generation_store_lock(store.path()).expect("generation store lock");

    let updated = attach_verified_text_artifact_under_lock(
        &lock,
        &pointer,
        &sealed_identity,
        descriptor.clone(),
    )
    .expect("attach active text artifact under byte pressure");
    drop(lock);

    assert!(updated.generation_index_truncated);
    assert_eq!(updated.generation_index.len(), 1);
    assert_eq!(
        updated.generation_index[0].generation_id,
        active.id.as_str()
    );
    assert_eq!(
        updated.generation_index[0].text_artifact.as_ref(),
        Some(&descriptor)
    );
    assert_eq!(
        read_active_pointer(store.path()).expect("durable pointer"),
        updated
    );
}

#[test]
fn verified_text_artifact_withdrawal_is_exact_durable_and_idempotent() {
    let fixture = text_artifact_mutation_fixture();
    let descriptor = text_artifact(&fixture.generation_id, 11, 4096);
    let lock =
        acquire_code_generation_store_lock(fixture.store.path()).expect("generation store lock");
    let attached = attach_verified_text_artifact_under_lock(
        &lock,
        &fixture.pointer,
        &fixture.sealed_identity,
        descriptor.clone(),
    )
    .expect("attach verified artifact");

    let withdrawn = withdraw_verified_text_artifact_under_lock(&lock, &attached, &descriptor)
        .expect("withdraw exact artifact");
    let repeated = withdraw_verified_text_artifact_under_lock(&lock, &withdrawn, &descriptor)
        .expect("repeat exact withdrawal");
    drop(lock);

    assert_eq!(repeated, withdrawn);
    assert_eq!(withdrawn.generation_index[0].text_artifact, None);
    assert_eq!(
        read_active_pointer(fixture.store.path()).expect("durable pointer"),
        withdrawn
    );
}

#[test]
fn text_artifact_attachment_refuses_a_stale_pointer_without_mutation() {
    let (store, generations) = fixture_store(1);
    let durable_before =
        std::fs::read(store.path().join(ACTIVE_POINTER_FILE)).expect("durable pointer bytes");
    let mut stale = read_active_pointer(store.path()).expect("active pointer");
    stale.publication_digest = "sha256:stale".to_owned();
    let active = generations.last().expect("active generation");
    let sealed_identity = DurableSealedCodeGenerationIdentityV1 {
        locator: active.file.clone(),
        digest: ManifestDigest::new(active.state_digest.clone()).expect("sealed digest"),
        size_bytes: active.size_bytes,
    };
    let lock = acquire_code_generation_store_lock(store.path()).expect("generation store lock");

    let error = attach_verified_text_artifact_under_lock(
        &lock,
        &stale,
        &sealed_identity,
        text_artifact(&active.id, 9, 4096),
    )
    .expect_err("stale pointer must lose the attachment CAS");
    drop(lock);

    assert!(matches!(error, CodeGenerationRetentionErrorV1::Conflict(_)));
    assert_eq!(
        std::fs::read(store.path().join(ACTIVE_POINTER_FILE)).expect("unchanged durable pointer"),
        durable_before
    );
}

#[test]
fn text_artifact_retention_preserves_references_and_collects_orphans() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let referenced = attach_fixture_text_artifact(&store, active, b"durably referenced");
    let artifacts_root = code_text_artifacts_root(store.path());
    let staging_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&staging_root).expect("create staging root");

    let orphan = text_artifact_for_bytes(&active.id, b"unreferenced completed bytes");
    let orphan_path = write_text_artifact(&store, &orphan, b"unreferenced completed bytes");
    let staging_name = format!(".text-artifact-{}.staging", "a".repeat(64));
    let staging_path = staging_root.join(&staging_name);
    std::fs::write(&staging_path, b"abandoned staging").expect("write stale staging");
    let active_staging_name = format!(
        ".text-artifact-{}.staging",
        sha256_hex_suffix(&active.state_digest).expect("active sealed digest")
    );
    let active_staging_path = staging_root.join(&active_staging_name);
    std::fs::write(&active_staging_path, b"resumable active staging")
        .expect("write active staging");

    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan artifact retention");
    assert!(plan.collectable_generations.is_empty());
    assert_eq!(plan.collectable_text_artifacts.len(), 2);
    assert!(plan.has_collectable_work());
    assert_eq!(
        total_text_artifact_bytes(&plan.collectable_text_artifacts),
        std::fs::metadata(&orphan_path)
            .expect("orphan metadata")
            .len()
            .saturating_add(
                std::fs::metadata(&staging_path)
                    .expect("staging metadata")
                    .len(),
            )
    );
    assert_eq!(
        plan.text_artifact_inventory_bytes,
        std::fs::metadata(artifacts_root.join(&referenced.artifact_file),)
            .expect("referenced metadata")
            .len()
            .saturating_add(
                std::fs::metadata(&active_staging_path)
                    .expect("active staging metadata")
                    .len(),
            )
            .saturating_add(total_text_artifact_bytes(&plan.collectable_text_artifacts)),
        "the bounded inventory accounts descriptor bytes, resumable staging, and each candidate once"
    );

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(10),
        None,
    )
    .expect("collect artifact debris");
    assert_eq!(report.deleted_generations.len(), 0);
    assert_eq!(report.deleted_text_artifacts.len(), 2);
    let receipt = report
        .text_artifact_receipt
        .expect("durable artifact retention receipt");
    assert_eq!(receipt.deleted_artifacts.len(), 2);
    assert_eq!(
        receipt.reclaimed_bytes,
        total_text_artifact_bytes(&receipt.deleted_artifacts),
        "each receipt candidate contributes its exact bytes once"
    );
    assert_eq!(
        receipt.inventory_bytes_before_collection,
        std::fs::metadata(artifacts_root.join(&referenced.artifact_file),)
            .expect("referenced metadata after collection")
            .len()
            .saturating_add(
                std::fs::metadata(&active_staging_path)
                    .expect("active staging metadata after collection")
                    .len(),
            )
            .saturating_add(receipt.reclaimed_bytes),
        "the durable receipt binds the pre-collection unique inventory bytes"
    );
    assert!(
        artifacts_root.join(&referenced.artifact_file).is_file(),
        "durable descriptor target must survive retention"
    );
    assert!(!orphan_path.exists());
    assert!(!staging_path.exists());
    assert!(
        active_staging_path.is_file(),
        "only the active generation's resumable staging evidence is preserved"
    );
}

#[test]
fn text_artifact_retention_collects_empty_publish_crash_placeholder() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let referenced = attach_fixture_text_artifact(&store, active, b"durably referenced");
    let artifacts_root = code_text_artifacts_root(store.path());
    let placeholder_name = format!("text-artifact-{}.bin", "5".repeat(64));
    let placeholder_path = artifacts_root.join(&placeholder_name);
    std::fs::write(&placeholder_path, []).expect("write interrupted publish placeholder");

    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("an empty daemon-owned publish placeholder is collectable crash debris");
    assert_eq!(plan.collectable_text_artifacts.len(), 1);
    assert_eq!(
        plan.collectable_text_artifacts[0].artifact_file,
        placeholder_name
    );
    assert_eq!(plan.collectable_text_artifacts[0].size_bytes, 0);

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(11),
        None,
    )
    .expect("collect interrupted publish placeholder");
    assert_eq!(report.deleted_text_artifacts.len(), 1);
    assert!(!placeholder_path.exists());
    assert!(
        artifacts_root.join(referenced.artifact_file).is_file(),
        "the exact referenced artifact must survive placeholder recovery"
    );
}

#[test]
fn text_artifact_retention_collects_staging_database_sidecars_with_their_owner() {
    let (store, _generations) = fixture_store(1);
    let artifacts_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&artifacts_root).expect("create artifact root");
    let staging_name = format!(".text-artifact-{}.staging", "c".repeat(64));
    let paths = [
        artifacts_root.join(&staging_name),
        artifacts_root.join(format!("{staging_name}-journal")),
        artifacts_root.join(format!("{staging_name}-wal")),
        artifacts_root.join(format!("{staging_name}-shm")),
    ];
    for (path, bytes) in paths
        .iter()
        .zip([b"stage".as_slice(), b"journal", b"wal", b"shm"])
    {
        std::fs::write(path, bytes).expect("write staging database evidence");
    }

    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan staging database retention");
    assert_eq!(plan.collectable_text_artifacts.len(), 4);

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(11),
        None,
    )
    .expect("collect staging database and sidecars");

    assert_eq!(report.deleted_text_artifacts.len(), 4);
    assert!(
        paths.iter().all(|path| !path.exists()),
        "the staging database and every SQLite sidecar must be collected together"
    );
}

/// The inventory scans the artifact root without the generation-store lock, so
/// the text-artifact builder can retire a `.staging` family between the
/// directory listing and the stat. A vanished entry is already reclaimed and
/// must leave the plan intact rather than failing it with a storage error.
#[test]
fn text_artifact_inventory_skips_an_entry_reclaimed_during_the_scan() {
    let store = tempfile::TempDir::new().expect("artifact store");
    let artifacts_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&artifacts_root).expect("create artifact root");
    let staging_family = ["a", "b", "c"]
        .into_iter()
        .map(|seed| {
            let path = artifacts_root.join(format!(".text-artifact-{}.staging", seed.repeat(64)));
            std::fs::write(&path, b"staging").expect("write staging evidence");
            path
        })
        .collect::<Vec<_>>();

    // The scan probes cancellation once on entry and once per directory entry,
    // before it takes that entry. Retiring from the third probe on leaves the
    // listing already taken and one entry already inspected, so every further
    // name the scan holds names a file that is gone from disk.
    let probes = std::sync::atomic::AtomicUsize::new(0);
    let retire_during_the_scan = || {
        if probes.fetch_add(1, std::sync::atomic::Ordering::Relaxed) >= 2 {
            for path in &staging_family {
                let _ = std::fs::remove_file(path);
            }
        }
        false
    };

    let inventory = plan_collectable_text_artifacts_cancellable(
        store.path(),
        None,
        GenerationDigestVerificationV1::Full,
        &retire_during_the_scan,
    )
    .expect("an entry reclaimed mid-scan leaves the store plannable");
    assert!(
        inventory.candidates.len() < staging_family.len(),
        "an entry that vanished before its stat is reclaimed, not planned: {:?}",
        inventory.candidates
    );
}

#[test]
fn applied_retention_refuses_a_busy_generation_store_and_retries() {
    let (store, _) = fixture_store(2);
    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan generation retention");
    let lock = acquire_code_generation_store_lock(store.path()).expect("hold generation store");
    let root = store.path().to_path_buf();
    let (sent, received) = std::sync::mpsc::sync_channel(1);
    let blocked = std::thread::spawn(move || {
        sent.send(execute_code_generation_retention(
            &root,
            plan,
            CodeGenerationRetentionModeV1::Apply,
            UtcMicros(14),
            None,
        ))
        .expect("return retention outcome");
    });

    let error = received
        .recv_timeout(std::time::Duration::from_millis(500))
        .expect("busy generation store must settle without waiting")
        .expect_err("busy generation store must defer retention");
    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::GenerationStoreBusy
    ));
    drop(lock);
    blocked.join().expect("retention attempt exits");

    let retry = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("replan after contention");
    execute_code_generation_retention(
        store.path(),
        retry,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(15),
        None,
    )
    .expect("retention retries after the store owner releases");
}

#[test]
fn cancellable_artifact_apply_stops_rehash_before_quarantine_and_retries() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let bytes = vec![b'x'; 3 * 64 * 1024];
    let orphan = text_artifact_for_bytes(&active.id, &bytes);
    let orphan_path = write_text_artifact(&store, &orphan, &bytes);
    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan fully verified artifact collection");
    assert_eq!(plan.collectable_text_artifacts.len(), 1);

    let checks = std::sync::atomic::AtomicUsize::new(0);
    let error = execute_code_generation_retention_with_admission(
        store.path(),
        plan.clone(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(15),
        None,
        StoreLockAdmissionV1::TryOnce,
        &|| checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 6,
    )
    .expect_err("cancellation must interrupt the under-lock artifact rehash");

    assert!(matches!(error, CodeGenerationRetentionErrorV1::Cancelled));
    assert!(
        checks.load(std::sync::atomic::Ordering::SeqCst) >= 7,
        "the cancellation fires after at least one rehash chunk"
    );
    assert_eq!(
        std::fs::read(&orphan_path).expect("cancelled candidate remains canonical"),
        bytes,
        "cancellation before rename must preserve the complete artifact"
    );
    assert!(
        !text_artifact_transaction_path(store.path()).exists(),
        "the rolled-back pre-receipt journal must not strand a retry"
    );
    assert!(
        !store.path().join(TEXT_ARTIFACT_RECEIPTS_DIRECTORY).exists(),
        "cancellation during rehash must not publish a deletion receipt"
    );

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(16),
        None,
    )
    .expect("the unchanged plan retries after cancellation");
    assert_eq!(report.deleted_text_artifacts.len(), 1);
    assert!(
        !orphan_path.exists(),
        "only the successful retry may remove the candidate"
    );
    let receipt = report
        .text_artifact_receipt
        .expect("the successful retry publishes the deletion receipt cancellation withheld");
    assert_eq!(receipt.deleted_artifacts.len(), 1);
    assert_eq!(
        receipt.reclaimed_bytes,
        u64::try_from(bytes.len()).expect("artifact byte length")
    );
}

#[test]
fn text_artifact_retention_uses_bounded_restartable_batches() {
    let (store, _generations) = fixture_store(1);
    let staging_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&staging_root).expect("create staging root");
    for sequence in 0..(MAX_CODE_TEXT_ARTIFACT_RETENTION_BATCH_V1 + 2) {
        let path = staging_root.join(format!(".text-artifact-{sequence:064x}.staging"));
        std::fs::write(path, [u8::try_from(sequence).expect("small sequence")])
            .expect("write abandoned staging");
    }

    let first =
        plan_code_generation_retention(store.path(), &BTreeSet::new()).expect("first bounded page");
    assert_eq!(
        first.collectable_text_artifacts.len(),
        MAX_CODE_TEXT_ARTIFACT_RETENTION_BATCH_V1
    );
    execute_code_generation_retention(
        store.path(),
        first,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(11),
        None,
    )
    .expect("apply first bounded page");

    let second = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("restart from the next artifact page");
    assert_eq!(second.collectable_text_artifacts.len(), 2);
    execute_code_generation_retention(
        store.path(),
        second,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(12),
        None,
    )
    .expect("apply second bounded page");
    assert!(
        std::fs::read_dir(&staging_root)
            .expect("read empty staging root")
            .next()
            .is_none(),
        "a resumed page must reach later orphan artifacts"
    );
}

#[test]
fn text_artifact_marks_charge_scope_enumeration_and_pointer_observations() {
    let project = tempfile::tempdir().unwrap();
    let scopes = (0..4)
        .map(|index| {
            let scope = scoped_code_index_store_root(
                project.path(),
                Path::new(&format!("/worktree/{index}")),
            );
            std::fs::create_dir_all(&scope).unwrap();
            scope
        })
        .collect::<Vec<_>>();

    // Four directory entries plus four pointer observations are required to
    // prove that this shared project has no published text-artifact marks.
    // Neither an incomplete enumeration nor an incomplete mark is a plan.
    for budget in [2, 7] {
        let mut remaining = budget;
        let error = plan_collectable_text_artifacts_budgeted_cancellable(
            &scopes[0],
            None,
            GenerationDigestVerificationV1::MetadataOnly,
            &mut remaining,
            &|| false,
        )
        .expect_err("a partial liveness mark cannot authorize collection");
        assert!(matches!(
            error,
            CodeGenerationRetentionErrorV1::EntryBudgetExceeded
        ));
        assert_eq!(remaining, 0);
    }
    let mut remaining = 8;
    let inventory = plan_collectable_text_artifacts_budgeted_cancellable(
        &scopes[0],
        None,
        GenerationDigestVerificationV1::MetadataOnly,
        &mut remaining,
        &|| false,
    )
    .unwrap();
    assert!(inventory.candidates.is_empty());
    assert_eq!(remaining, 0);
}

#[test]
fn text_artifact_marks_stop_before_observing_a_pointer_after_cancellation() {
    let (store, _) = fixture_store(1);
    let pointer = read_active_pointer(store.path()).unwrap();
    std::fs::write(
        store.path().join(ACTIVE_POINTER_FILE),
        b"unreadable pointer",
    )
    .unwrap();
    let checks = std::sync::atomic::AtomicUsize::new(0);
    let mut remaining = 1;
    let error = plan_collectable_text_artifacts_budgeted_cancellable(
        store.path(),
        Some(&pointer),
        GenerationDigestVerificationV1::MetadataOnly,
        &mut remaining,
        &|| checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0,
    )
    .expect_err("cancellation must win before reading the damaged pointer");
    assert!(matches!(error, CodeGenerationRetentionErrorV1::Cancelled));
    assert_eq!(remaining, 1);
}

#[test]
fn text_artifact_inventory_honors_cancellation_before_marking_or_mutation() {
    let (store, _generations) = fixture_store(1);
    let staging_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&staging_root).expect("create staging root");
    let orphan = staging_root.join(format!(".text-artifact-{}.staging", "c".repeat(64)));
    std::fs::write(&orphan, b"uncollected").expect("write artifact debris");
    let pointer = read_active_pointer(store.path()).expect("pointer");
    let checks = std::sync::atomic::AtomicUsize::new(0);
    let error = plan_collectable_text_artifacts_cancellable(
        store.path(),
        Some(&pointer),
        GenerationDigestVerificationV1::Full,
        &|| checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0,
    )
    .expect_err("cancellation must stop the bounded inventory");
    assert!(matches!(error, CodeGenerationRetentionErrorV1::Cancelled));
    assert!(
        orphan.is_file(),
        "planning cancellation must not mutate debris"
    );
}

#[test]
fn text_artifact_retention_refuses_tamper_and_publish_cas_movement() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let descriptor = attach_fixture_text_artifact(&store, active, b"expected artifact bytes");
    let artifact_path = code_text_artifact_path(store.path(), &descriptor).expect("artifact path");
    std::fs::write(&artifact_path, b"tampered artifact bytes").expect("tamper artifact");
    let error = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect_err("a referenced tampered artifact must fail closed");
    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));

    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let orphan = text_artifact_for_bytes(&active.id, b"candidate before publish");
    let orphan_path = write_text_artifact(&store, &orphan, b"candidate before publish");
    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan orphan before concurrent publish");
    let mut moved = read_active_pointer(store.path()).expect("pointer before movement");
    moved.publication_digest = "sha256:concurrent-publish".to_owned();
    std::fs::write(
        store.path().join(ACTIVE_POINTER_FILE),
        serde_json::to_vec(&moved).expect("serialize moved pointer"),
    )
    .expect("advance pointer");
    let error = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(13),
        None,
    )
    .expect_err("a moved publication pointer must lose the artifact sweep CAS");
    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
    assert!(
        orphan_path.is_file(),
        "CAS refusal must preserve candidate bytes"
    );
}

#[cfg(unix)]
#[test]
fn text_artifact_retention_refuses_symlinked_inventory_entries() {
    let (store, _generations) = fixture_store(1);
    let artifacts_root = code_text_artifacts_root(store.path());
    std::fs::create_dir_all(&artifacts_root).expect("create artifact root");
    let outside = tempfile::NamedTempFile::new().expect("outside artifact");
    let symlink = artifacts_root.join(format!("text-artifact-{}.bin", "d".repeat(64)));
    std::os::unix::fs::symlink(outside.path(), &symlink).expect("create symlink");
    let error = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect_err("symlinked artifact entry must fail closed");
    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
    assert!(
        symlink.exists(),
        "refusal must preserve foreign link evidence"
    );
}

#[test]
fn text_artifact_recovery_rolls_back_before_receipt_and_commits_after_receipt() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let orphan = text_artifact_for_bytes(&active.id, b"recoverable orphan");
    let orphan_path = write_text_artifact(&store, &orphan, b"recoverable orphan");
    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan artifact transaction");
    let receipt = build_text_artifact_receipt(
        &plan,
        plan.active_pointer.as_ref(),
        plan.collectable_text_artifacts.clone(),
        UtcMicros(14),
    )
    .expect("build artifact receipt");
    let transaction = CodeTextArtifactRetentionTransactionV1 {
        schema: TEXT_ARTIFACT_TRANSACTION_SCHEMA.to_owned(),
        active_pointer: plan.active_pointer.clone(),
        receipt: receipt.clone(),
    };
    journal::persist_journal(
        store.path(),
        &TEXT_ARTIFACT_TRANSACTION_JOURNAL,
        &transaction,
    )
    .expect("journal artifact retention");
    stage_collectable_text_artifacts(store.path(), &transaction).expect("quarantine artifact");
    assert!(!orphan_path.exists());
    recover_code_generation_retention(store.path(), &BTreeSet::new(), None)
        .expect("rollback an uncommitted artifact transaction");
    assert!(
        orphan_path.is_file(),
        "uncommitted artifact staging must roll back"
    );

    journal::persist_journal(
        store.path(),
        &TEXT_ARTIFACT_TRANSACTION_JOURNAL,
        &transaction,
    )
    .expect("journal second transaction");
    stage_collectable_text_artifacts(store.path(), &transaction)
        .expect("quarantine second artifact");
    receipt_store::write_receipt(
        store.path(),
        &TEXT_ARTIFACT_RECEIPT_STORE,
        &receipt.receipt_digest,
        &receipt,
    )
    .expect("durably commit artifact receipt");
    recover_code_generation_retention(store.path(), &BTreeSet::new(), None)
        .expect("finish a committed artifact transaction");
    assert!(
        !orphan_path.exists(),
        "durable receipt recovery must finish deletion"
    );
    assert!(
        !text_artifact_transaction_path(store.path()).exists(),
        "recovery must clear the committed artifact journal"
    );
}

#[test]
fn cancellable_recovery_preserves_pending_artifact_journal_for_retry() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let orphan = text_artifact_for_bytes(&active.id, b"recover after cancellation");
    let orphan_path = write_text_artifact(&store, &orphan, b"recover after cancellation");
    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan artifact transaction");
    let receipt = build_text_artifact_receipt(
        &plan,
        plan.active_pointer.as_ref(),
        plan.collectable_text_artifacts.clone(),
        UtcMicros(17),
    )
    .expect("build artifact receipt");
    let transaction = CodeTextArtifactRetentionTransactionV1 {
        schema: TEXT_ARTIFACT_TRANSACTION_SCHEMA.to_owned(),
        active_pointer: plan.active_pointer.clone(),
        receipt,
    };
    journal::persist_journal(
        store.path(),
        &TEXT_ARTIFACT_TRANSACTION_JOURNAL,
        &transaction,
    )
    .expect("journal artifact retention");
    stage_collectable_text_artifacts(store.path(), &transaction)
        .expect("quarantine uncommitted candidate");
    assert!(!orphan_path.exists());

    let error = recover_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        None,
        StoreLockAdmissionV1::TryOnce,
        &|| true,
    )
    .expect_err("cancelled recovery must preserve its durable journal");
    assert!(matches!(error, CodeGenerationRetentionErrorV1::Cancelled));
    assert!(
        text_artifact_transaction_path(store.path()).is_file(),
        "a cancelled recovery leaves the transaction resumable"
    );
    assert!(
        !orphan_path.exists(),
        "cancelled recovery performs no rollback"
    );

    recover_code_generation_retention(store.path(), &BTreeSet::new(), None)
        .expect("the next recovery resumes the pending rollback");
    assert!(orphan_path.is_file());
    assert!(!text_artifact_transaction_path(store.path()).exists());
}

fn pad_generation_file(
    store: &tempfile::TempDir,
    generation: &mut FixtureGeneration,
    padding_bytes: usize,
    active: bool,
) {
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let old_path = generations_root.join(&generation.file);
    let mut bytes = std::fs::read(&old_path).expect("read generation fixture");
    bytes.extend(std::iter::repeat_n(b' ', padding_bytes));
    let state_digest = encode_tagged_lowercase_hex("sha256:", &Sha256::digest(&bytes));
    let file = format!(
        "generation-{}.json",
        sha256_hex_suffix(&state_digest).expect("digest prefix")
    );
    let size_bytes = u64::try_from(bytes.len()).expect("fixture size fits u64");
    std::fs::write(generations_root.join(&file), bytes).expect("write padded generation");
    std::fs::remove_file(old_path).expect("remove unpadded generation");
    generation.file = file.clone();
    generation.state_digest = state_digest.clone();
    generation.size_bytes = size_bytes;
    if active {
        let pointer_path = store.path().join(ACTIVE_POINTER_FILE);
        let mut pointer: DurablePublicationPointerV1 =
            serde_json::from_slice(&std::fs::read(&pointer_path).expect("read active pointer"))
                .expect("decode active pointer");
        pointer.generation_file = file.clone();
        pointer.state_digest = state_digest.clone();
        for entry in &mut pointer.generation_index {
            if entry.generation_id == generation.id.as_str() {
                entry.generation_file = file.clone();
                entry.state_digest = state_digest.clone();
                entry.size_bytes = size_bytes;
            }
        }
        pointer.generation_index_digest = durable_generation_index_digest(
            &pointer.generation_index,
            pointer.generation_index_truncated,
        )
        .expect("index digest");
        std::fs::write(
            pointer_path,
            serde_json::to_vec(&pointer).expect("serialize active pointer"),
        )
        .expect("write active pointer");
    }
}

/// A superseded backlog drains in batch-count passes: one full digest
/// verification per batch, never one per generation.
#[test]
fn superseded_backlog_drains_in_batch_count_passes() {
    let (store, generations) = fixture_store(MAX_CODE_GENERATION_RETENTION_BATCH_V1 + 6);
    let mut collected_per_pass = Vec::new();
    loop {
        let plan = prepare_next_code_generation_retention_cancellable(
            store.path(),
            &BTreeSet::new(),
            &|| false,
            None,
        )
        .expect("plan retention batch");
        if !plan.has_collectable_work() {
            break;
        }
        let report = execute_code_generation_retention(
            store.path(),
            plan,
            CodeGenerationRetentionModeV1::Apply,
            UtcMicros(20),
            None,
        )
        .expect("apply retention batch");
        collected_per_pass.push(report.deleted_generations.len());
    }

    assert_eq!(collected_per_pass, vec![32, 5]);
    let remaining = std::fs::read_dir(store.path().join(GENERATIONS_DIRECTORY))
        .expect("list generations")
        .map(|entry| entry.expect("generation entry").file_name())
        .collect::<Vec<_>>();
    assert_eq!(
        remaining,
        vec![std::ffi::OsString::from(
            &generations.last().expect("active generation").file
        )],
        "only the active generation survives the drained backlog"
    );
}

/// A kill after part of a batch was quarantined leaves no half-collected
/// batch: recovery restores every member and the durable index, and the next
/// pass collects the whole batch again.
#[test]
fn a_batch_interrupted_mid_quarantine_recovers_whole_and_the_next_pass_converges() {
    let (store, generations) = fixture_store(5);
    let original = index_every_fixture_generation(&store, &generations);
    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("plan retention batch");
    assert_eq!(plan.collectable_generations.len(), 4);
    let collected = plan.collectable_generations.clone();
    let receipt =
        build_receipt(&plan, collected.clone(), UtcMicros(30)).expect("build retention receipt");
    let transaction = CodeGenerationRetentionTransactionV1 {
        schema: TRANSACTION_SCHEMA.to_owned(),
        active_pointer: Some(original.clone()),
        receipt,
    };
    let rewritten = transaction
        .rewritten_pointer()
        .expect("rewrite the durable index")
        .expect("the fixture index names the batch");
    journal::persist_journal(store.path(), &GENERATION_TRANSACTION_JOURNAL, &transaction)
        .expect("journal the batch");
    write_active_pointer(store.path(), RETENTION_POINTER_WRITE_CONTEXT, &rewritten)
        .expect("publish the rewritten index");
    // The kill lands after the second of four quarantine renames.
    let mut partial = transaction.clone();
    partial.receipt.deleted_generations.truncate(2);
    stage_collectable_generations(store.path(), &partial).expect("quarantine half the batch");
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let present = |batch: &[CodeGenerationRetentionGenerationV1]| {
        batch
            .iter()
            .filter(|generation| generations_root.join(&generation.generation_file).is_file())
            .count()
    };
    assert_eq!(present(&collected), 2);

    let replanned = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("recover the interrupted batch and plan again");

    assert_eq!(
        present(&collected),
        4,
        "recovery restores every batch member"
    );
    assert_eq!(
        read_active_pointer(store.path()).expect("read pointer"),
        original,
        "recovery restores the index entries the batch dropped"
    );
    assert!(!transaction_path(store.path()).exists());
    assert_eq!(replanned.collectable_generations, collected);

    let report = execute_code_generation_retention(
        store.path(),
        replanned,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(31),
        None,
    )
    .expect("apply the replanned batch");
    assert_eq!(report.deleted_generations.len(), 4);
    assert_eq!(present(&collected), 0);
    assert!(
        !prepare_next_code_generation_retention_cancellable(
            store.path(),
            &BTreeSet::new(),
            &|| false,
            None,
        )
        .expect("plan the converged store")
        .has_collectable_work()
    );
}

fn receipt_count(store: &Path, directory: &str) -> usize {
    match std::fs::read_dir(store.join(directory)) {
        Ok(entries) => entries
            .filter(|entry| {
                entry
                    .as_ref()
                    .expect("receipt entry")
                    .file_name()
                    .to_string_lossy()
                    .starts_with("receipt-")
            })
            .count(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => panic!("list receipts: {error}"),
    }
}

fn store_file_snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn collect(directory: &Path, root: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in std::fs::read_dir(directory).expect("read store directory") {
            let entry = entry.expect("read store entry");
            let path = entry.path();
            let file_type = entry.file_type().expect("read entry type");
            if file_type.is_dir() {
                collect(&path, root, files);
            } else if file_type.is_file() {
                let relative = path.strip_prefix(root).expect("store-relative path");
                files.insert(
                    relative.to_path_buf(),
                    std::fs::read(&path).expect("read store file"),
                );
            }
        }
    }

    let mut files = BTreeMap::new();
    collect(root, root, &mut files);
    files
}

#[test]
fn dry_run_refuses_pending_generation_journal_without_mutating_store() {
    let (store, _generations) = fixture_store(5);
    let original = index_every_fixture_generation(&store, &generations);
    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("plan retention batch");
    let collected = plan.collectable_generations.clone();
    let receipt =
        build_receipt(&plan, collected.clone(), UtcMicros(40)).expect("build retention receipt");
    let transaction = CodeGenerationRetentionTransactionV1 {
        schema: TRANSACTION_SCHEMA.to_owned(),
        active_pointer: Some(original.clone()),
        receipt,
    };
    journal::persist_journal(store.path(), &GENERATION_TRANSACTION_JOURNAL, &transaction)
        .expect("journal the pending batch");
    let mut partial = transaction.clone();
    partial.receipt.deleted_generations.truncate(2);
    stage_collectable_generations(store.path(), &partial).expect("stage a partial batch");
    let before = store_file_snapshot(store.path());

    let error = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::DryRun,
        UtcMicros(41),
        None,
    )
    .expect_err("dry run must refuse a pending recovery journal");
    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(message)
            if message.contains("recovery is pending")
    ));

    assert_eq!(
        store_file_snapshot(store.path()),
        before,
        "DryRun refusal must preserve the journal, pointer, staged rows, and every file"
    );
    assert_eq!(
        receipt_count(store.path(), RECEIPTS_DIRECTORY),
        0,
        "dry run must not publish a receipt"
    );
}

/// A generation receipt is read by pending-journal recovery and by the queued
/// graph-replay releases it names; once the graph has consumed every one of
/// them, the next pass removes it.
#[test]
fn generation_receipt_is_pruned_once_the_release_queue_no_longer_names_it() {
    let (store, _) = fixture_store(3);
    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("plan retention");
    execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(40),
        None,
    )
    .expect("apply retention");
    let releases = code_generation_graph_replay_release_page(store.path(), None)
        .expect("read queued releases")
        .releases;
    assert_eq!(releases.len(), 2);
    assert_eq!(receipt_count(store.path(), RECEIPTS_DIRECTORY), 1);

    complete_code_generation_graph_replay_release(store.path(), &releases[0])
        .expect("consume one release");
    prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("pass with one release still queued");
    assert_eq!(
        receipt_count(store.path(), RECEIPTS_DIRECTORY),
        1,
        "a queued release still reads its receipt"
    );

    complete_code_generation_graph_replay_release(store.path(), &releases[1])
        .expect("consume the last release");
    prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("pass after the queue drained");
    assert_eq!(receipt_count(store.path(), RECEIPTS_DIRECTORY), 0);
}

/// Invalid unreferenced bytes and unknown names have no deletion proof,
/// but cannot starve an unrelated verified retirement batch. Referenced
/// corruption must still fail closed (covered separately).
#[test]
fn unverified_unreferenced_artifacts_do_not_block_other_retention() {
    let (store, generations) = fixture_store(5);
    let active = generations.last().expect("active generation");
    let referenced = attach_fixture_text_artifact(&store, active, b"durably referenced");
    let referenced_path =
        code_text_artifact_path(store.path(), &referenced).expect("referenced artifact path");

    let damaged = text_artifact_for_bytes(&active.id, b"expected orphan identity");
    let damaged_path = write_text_artifact(&store, &damaged, b"different orphan bytes");
    let valid = text_artifact_for_bytes(&active.id, b"valid unreferenced artifact");
    let valid_path = write_text_artifact(&store, &valid, b"valid unreferenced artifact");
    let unknown_path = code_text_artifacts_root(store.path()).join("unexpected-artifact");
    std::fs::write(&unknown_path, b"not an artifact").expect("unknown regular file");

    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("invalid unreferenced artifacts must not starve valid work");
    assert_eq!(plan.collectable_generations.len(), 4);
    assert!(
        plan.collectable_text_artifacts
            .iter()
            .any(|entry| entry.artifact_file == valid.artifact_file)
    );
    assert!(
        plan.collectable_text_artifacts
            .iter()
            .all(|entry| entry.artifact_file != damaged.artifact_file)
    );

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(51),
        None,
    )
    .expect("collect verified artifacts and superseded generations");
    assert_eq!(report.deleted_generations.len(), 4);
    assert!(!valid_path.exists(), "verified orphan is reclaimed");
    assert!(damaged_path.is_file(), "damaged orphan is preserved");
    assert!(unknown_path.is_file(), "unrecognized data is preserved");
    assert!(
        referenced_path.is_file(),
        "referenced artifact remains live"
    );
}

/// Permanently untrusted shared files must not consume the whole bounded scan
/// before independent staging debris can be observed and safely reclaimed.
#[test]
fn unsafe_shared_artifacts_do_not_starve_staging_debris() {
    let (store, _) = fixture_store(1);
    let shared_root = code_text_artifacts_root(store.path());
    std::fs::create_dir_all(&shared_root).expect("create shared artifact root");
    for index in 0..MAX_CODE_TEXT_ARTIFACT_INVENTORY_ENTRIES_V1 {
        std::fs::write(shared_root.join(format!("unknown-{index:03}")), b"preserve")
            .expect("write unknown artifact");
    }
    let staging_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&staging_root).expect("create staging root");
    let staging_name = format!(".text-artifact-{}.staging", "e".repeat(64));
    let staging_path = staging_root.join(&staging_name);
    std::fs::write(&staging_path, b"abandoned").expect("write abandoned staging file");

    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("preserved shared entries must not block staging cleanup");
    assert!(
        plan.collectable_text_artifacts
            .iter()
            .any(|candidate| candidate.artifact_file == staging_name),
        "staging debris must retain bounded collection opportunity"
    );
    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(52),
        None,
    )
    .expect("reclaim independently verified staging debris");
    assert_eq!(report.deleted_text_artifacts.len(), 1);
    assert!(
        !staging_path.exists(),
        "abandoned staging file is reclaimed"
    );
    assert_eq!(
        std::fs::read_dir(&shared_root)
            .expect("read preserved artifacts")
            .count(),
        MAX_CODE_TEXT_ARTIFACT_INVENTORY_ENTRIES_V1,
        "all unknown shared files are preserved"
    );
}

/// A text-artifact receipt is read only by recovery of its own journal, so a
/// committed sweep's receipt is removed by the next pass.
#[test]
fn text_artifact_receipt_is_pruned_after_its_sweep_commits() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    attach_fixture_text_artifact(&store, active, b"durably referenced");
    let orphan = text_artifact_for_bytes(&active.id, b"unreferenced completed bytes");
    let orphan_path = write_text_artifact(&store, &orphan, b"unreferenced completed bytes");
    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("plan artifact retention");
    execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(50),
        None,
    )
    .expect("collect the orphan artifact");
    assert!(!orphan_path.exists());
    assert_eq!(
        receipt_count(store.path(), TEXT_ARTIFACT_RECEIPTS_DIRECTORY),
        1
    );

    prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("next pass");
    assert_eq!(
        receipt_count(store.path(), TEXT_ARTIFACT_RECEIPTS_DIRECTORY),
        0
    );
}

/// The bounded collection batch must start at the OLDEST collectable
/// generation.
///
/// Planning newest-first meant a store that publishes at least as fast as
/// maintenance collects never reclaimed its floor: every bounded plan named
/// the generation sealed a moment ago, and the first generation ever sealed
/// stayed on disk forever.
#[test]
fn next_retention_plan_collects_the_oldest_superseded_generation_first() {
    let (store, generations) = fixture_store(5);

    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("plan one retention batch");

    assert_eq!(
        plan.collectable_generations
            .iter()
            .map(|generation| generation.generation_id.clone())
            .collect::<Vec<_>>(),
        generations[..4]
            .iter()
            .map(|generation| generation.id.clone())
            .collect::<Vec<_>>(),
        "the batch reclaims oldest first"
    );
}

/// Marked generations stay live while the batch sweeps from the oldest end,
/// so the newest-first report order and the oldest-first collection order
/// cannot collapse into one another.
#[test]
fn retention_keeps_marked_superseded_generations_and_sweeps_from_the_oldest() {
    let (store, generations) = fixture_store(6);

    let plan = plan_code_generation_retention(store.path(), &protected_superseded(&generations, 3))
        .expect("plan retention with marked superseded generations");

    assert_eq!(
        plan.collectable_generations
            .iter()
            .map(|generation| generation.generation_id.clone())
            .collect::<Vec<_>>(),
        vec![generations[0].id.clone(), generations[1].id.clone()],
        "generations 2..4 are marked vector-readable sources"
    );
}

#[test]
fn unpublished_store_collects_sealed_crash_debris_under_the_absent_pointer() {
    let (store, generations) = fixture_store(2);
    std::fs::remove_file(store.path().join(ACTIVE_POINTER_FILE))
        .expect("remove publication pointer to model an interrupted first publish");

    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan unpublished crash-debris retention");
    assert_eq!(plan.collectable_generations.len(), 2);

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(98),
        None,
    )
    .expect("collect unpublished sealed generations");

    assert_eq!(report.deleted_generations.len(), 2);
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    assert!(
        generations
            .iter()
            .all(|generation| { !generations_root.join(&generation.file).exists() })
    );
    assert!(
        !store.path().join(ACTIVE_POINTER_FILE).exists(),
        "retention must not fabricate a publication pointer"
    );
}

#[test]
fn idle_maintenance_preparation_stays_metadata_only() {
    let (store, _generations) = fixture_store(1);

    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("prepare idle retention census");

    assert!(!plan.has_collectable_work());
    assert_eq!(
        plan.verification,
        GenerationDigestVerificationV1::MetadataOnly,
        "an idle maintenance tick must not re-hash every retained generation"
    );
}

#[test]
fn metadata_only_segment_census_observes_at_most_one_directory_entry() {
    let store = tempfile::TempDir::new().expect("create unpublished store");
    std::fs::create_dir_all(store.path().join(GENERATIONS_DIRECTORY))
        .expect("create generation root");
    let segments_root = store.path().join(GENERATION_SEGMENTS_DIRECTORY);
    std::fs::create_dir_all(&segments_root).expect("create segment root");
    for index in 0..256 {
        std::fs::write(
            segments_root.join(format!("crash-debris-{index:04}")),
            b"debris",
        )
        .expect("write crash debris");
    }

    let cancellation_observations = std::cell::Cell::new(0_usize);
    let mut remaining_entries = 1;
    let holds_segments = store_may_hold_generation_segments(
        store.path(),
        &|| {
            cancellation_observations.set(cancellation_observations.get() + 1);
            cancellation_observations.get() > 1
        },
        &mut remaining_entries,
    )
    .expect("one observed entry conservatively proves possible segment work");

    assert!(holds_segments);
    assert_eq!(remaining_entries, 0);
    assert_eq!(
        cancellation_observations.get(),
        1,
        "metadata-only diagnostics must not exhaust an arbitrarily large debris directory"
    );
    let plan = plan_code_generation_retention_with_verification(
        store.path(),
        &BTreeSet::new(),
        GenerationDigestVerificationV1::MetadataOnly,
    )
    .expect("plan bounded metadata-only census");
    assert_eq!(
        plan.generation_segment_census(),
        GenerationSegmentCensusV1::Unknown,
        "any observed entry remains typed unknown until the full mark-and-sweep"
    );
}

#[test]
fn metadata_only_segment_census_distinguishes_empty_cancelled_and_exhausted() {
    let store = tempfile::TempDir::new().expect("create unpublished store");
    let segments_root = store.path().join(GENERATION_SEGMENTS_DIRECTORY);
    std::fs::create_dir_all(&segments_root).expect("create segment root");

    let mut remaining_entries = 1;
    assert!(
        !store_may_hold_generation_segments(store.path(), &|| false, &mut remaining_entries)
            .expect("empty segment directory")
    );
    assert_eq!(remaining_entries, 1);

    std::fs::write(segments_root.join("crash-debris"), b"debris").expect("write crash debris");
    let error = store_may_hold_generation_segments(store.path(), &|| true, &mut remaining_entries)
        .expect_err("cancellation wins before an observed entry is accepted");
    assert!(matches!(error, CodeGenerationRetentionErrorV1::Cancelled));
    assert_eq!(remaining_entries, 1);

    remaining_entries = 0;
    let error = store_may_hold_generation_segments(store.path(), &|| false, &mut remaining_entries)
        .expect_err("a nonempty segment directory needs an entry from the shared budget");
    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::EntryBudgetExceeded
    ));
    assert_eq!(remaining_entries, 0);
}

#[cfg(target_os = "linux")]
fn native_manifest_open_events(observer: &OwnedFd) -> usize {
    let mut opens = 0;
    let mut buffer = [0u8; 4096];
    loop {
        // The watch includes close events, preventing inotify from coalescing
        // successive opens of the same inode into one unread notification.
        let read = unsafe {
            libc::read(
                observer.as_raw_fd(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
            )
        };
        if read < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::WouldBlock {
                break;
            }
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            panic!("cannot read native manifest-open events: {error}");
        }
        if read == 0 {
            break;
        }
        let bytes = usize::try_from(read).expect("nonnegative event byte count");
        let header_size = std::mem::size_of::<libc::inotify_event>();
        let mut offset = 0;
        while offset < bytes {
            assert!(
                offset + header_size <= bytes,
                "complete native event header"
            );
            let event = unsafe {
                std::ptr::read_unaligned(buffer[offset..].as_ptr().cast::<libc::inotify_event>())
            };
            let end = offset + header_size + usize::try_from(event.len).unwrap();
            assert!(end <= bytes, "complete native event payload");
            if event.mask & libc::IN_OPEN != 0 {
                opens += 1;
            }
            offset = end;
        }
    }
    opens
}

/// A full mark pass must reuse the revision probe's actual descriptor, not
/// reauthorize a pathname for the same manifest. The retained evidence is
/// still marked live, while unrelated content is eligible for collection.
#[cfg(target_os = "linux")]
#[test]
fn segment_mark_reads_a_generation_manifest_with_one_kernel_open() {
    let store = tempfile::TempDir::new().expect("retention store");
    let generation_root = store.path().join(GENERATIONS_DIRECTORY);
    let segments_root = store.path().join(GENERATION_SEGMENTS_DIRECTORY);
    std::fs::create_dir_all(&generation_root).expect("generation directory");
    std::fs::create_dir_all(&segments_root).expect("segment directory");

    let evidence_bytes = b"nonempty retained segment evidence";
    let evidence_digest = encode_tagged_lowercase_hex("sha256:", &Sha256::digest(evidence_bytes));
    let manifest_bytes = segment_mark_manifest_bytes(evidence_bytes);
    let manifest_digest = encode_lowercase_hex(&Sha256::digest(&manifest_bytes));
    let manifest_path = generation_root.join(format!("generation-{manifest_digest}.json"));
    std::fs::write(&manifest_path, &manifest_bytes).expect("write sealed manifest");

    let referenced_path = segments_root.join(format!(
        "segment-{}.json",
        sha256_hex_suffix(&evidence_digest).expect("evidence digest")
    ));
    std::fs::write(&referenced_path, evidence_bytes).expect("write retained evidence");
    let orphan_bytes = b"unreferenced segment";
    let orphan_digest = encode_lowercase_hex(&Sha256::digest(orphan_bytes));
    let orphan_path = segments_root.join(format!("segment-{orphan_digest}.json"));
    std::fs::write(&orphan_path, orphan_bytes).expect("write unreferenced segment");

    let raw_fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    assert!(
        raw_fd >= 0,
        "native inotify: {}",
        std::io::Error::last_os_error()
    );
    let observer = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let native_path =
        CString::new(manifest_path.as_os_str().as_bytes()).expect("manifest path has no NUL");
    let watch = unsafe {
        libc::inotify_add_watch(
            observer.as_raw_fd(),
            native_path.as_ptr(),
            libc::IN_OPEN | libc::IN_CLOSE_NOWRITE,
        )
    };
    assert!(
        watch >= 0,
        "native manifest watch: {}",
        std::io::Error::last_os_error()
    );

    drop(File::open(&manifest_path).expect("positive control pathname open"));
    assert_eq!(
        native_manifest_open_events(&observer),
        1,
        "the observer must detect an actual kernel open"
    );
    let (found, exhausted) =
        sweep_unreferenced_generation_segments(store.path(), None, false, &|| false, None)
            .expect("authenticated mark and conservative sweep");
    assert!(found, "the unrelated nonempty segment is collectable");
    assert!(!exhausted);
    assert_eq!(
        native_manifest_open_events(&observer),
        1,
        "revision probe and full segment mark must reuse one opened inode"
    );

    let (found, exhausted) =
        sweep_unreferenced_generation_segments(store.path(), None, true, &|| false, None)
            .expect("collect only the unreferenced segment");
    assert!(found);
    assert!(!exhausted);
    assert_eq!(
        native_manifest_open_events(&observer),
        1,
        "applying the mark must also avoid a second manifest open"
    );
    assert_eq!(
        std::fs::read(&referenced_path).expect("retained evidence survives"),
        evidence_bytes
    );
    assert!(!orphan_path.exists(), "unreferenced segment was removed");

    // Identical byte extent but a different content-addressed file digest is
    // never accepted as live evidence on the next mark.
    let mut altered = manifest_bytes;
    altered.push(b' ');
    std::fs::write(&manifest_path, altered).expect("mutate disposable manifest");
    assert!(matches!(
        sweep_unreferenced_generation_segments(store.path(), None, false, &|| false, None),
        Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
    ));
    assert_eq!(
        std::fs::read(&referenced_path).expect("corruption cannot erase live evidence"),
        evidence_bytes
    );
}

#[cfg(unix)]
#[test]
fn segment_mark_preserves_live_packs_after_common_data_directory_moves() {
    let temporary = tempfile::TempDir::new().expect("retention fixture parent");
    let data_root = temporary.path().join("data");
    let project = code_index_scope_store_root(&data_root);
    let moved = temporary.path().join("moved-data");
    let scope = project.join("a".repeat(64));
    let segments = code_generation_segments_root(&scope);
    let replay_pool = data_root.join("graph-replay-pool");
    std::fs::create_dir_all(&segments).expect("shared segment directory");
    tracedecay_private_fs::create_private_directory(&replay_pool).expect("private replay pool");
    let manifest_directories = [
        scope.join(GENERATIONS_DIRECTORY),
        project.join("b".repeat(64)).join(GENERATIONS_DIRECTORY),
        scope.join(QUARANTINE_DIRECTORY).join("generation-stage"),
        project
            .join(SCOPE_RETENTION_QUARANTINE_DIRECTORY)
            .join("scope-stage")
            .join("c".repeat(64))
            .join(GENERATIONS_DIRECTORY),
        replay_pool.clone(),
    ];
    let mut live_packs = Vec::new();
    for (index, directory) in manifest_directories.into_iter().enumerate() {
        std::fs::create_dir_all(&directory).expect("live manifest directory");
        let bytes = format!("retained evidence from manifest container {index}").into_bytes();
        let manifest_bytes = segment_mark_manifest_bytes(&bytes);
        let manifest_digest = encode_lowercase_hex(&Sha256::digest(&manifest_bytes));
        std::fs::write(
            directory.join(format!("generation-{manifest_digest}.json")),
            manifest_bytes,
        )
        .expect("live sealed manifest");
        let segment_name = format!(
            "segment-{}.json",
            encode_lowercase_hex(&Sha256::digest(&bytes))
        );
        std::fs::write(segments.join(&segment_name), &bytes).expect("live content pack");
        live_packs.push((segment_name, bytes));
    }
    let orphan_name = format!("segment-{}.json", "f".repeat(64));
    std::fs::write(segments.join(&orphan_name), b"orphan pack").expect("orphan content pack");
    let _store_lock = acquire_code_generation_store_lock(&scope).expect("store lease");
    let _segments_lock =
        acquire_generation_segments_lock_checked(&scope, StoreLockAdmissionV1::TryOnce, &|| false)
            .expect("exclusive segment lease");
    let _replay_lock = acquire_graph_replay_pool_lock(&replay_pool).expect("replay pool lease");
    let renamed = std::cell::Cell::new(false);
    let exhausted = collect_unreferenced_generation_segments(&scope, Some(&replay_pool), &|| {
        // The first discovery checkpoint follows project/segment acquisition
        // but precedes every manifest read. The old ambient paths disappear.
        if !renamed.replace(true) {
            std::fs::rename(&data_root, &moved).expect("move the common index and pool parent");
        }
        false
    })
    .expect("mark and collect through held directory authorities");
    assert!(renamed.get());
    assert!(!data_root.exists());
    assert!(!exhausted);
    let moved_segments = code_index_scope_store_root(&moved).join(GENERATION_SEGMENTS_DIRECTORY);
    for (name, bytes) in live_packs {
        assert_eq!(
            std::fs::read(moved_segments.join(name)).expect("marked live pack survives"),
            bytes
        );
    }
    assert!(
        !moved_segments.join(orphan_name).exists(),
        "the held authority must still reclaim the actual orphan pack"
    );
}

#[cfg(unix)]
#[test]
fn segment_collection_refuses_a_replay_pool_lost_after_admission() {
    let data_root = tempfile::TempDir::new().expect("retention data root");
    let scope = code_index_scope_store_root(data_root.path()).join("a".repeat(64));
    let segments = code_generation_segments_root(&scope);
    let replay_pool = data_root.path().join("graph-replay-pool");
    let moved_pool = data_root.path().join("moved-replay-pool");
    std::fs::create_dir_all(&segments).expect("shared segment directory");
    std::fs::create_dir_all(&scope).expect("generation scope");
    let live_bytes = b"evidence retained only by the replay pool";
    let live_path = segments.join(format!(
        "segment-{}.json",
        encode_lowercase_hex(&Sha256::digest(live_bytes))
    ));
    std::fs::write(&live_path, live_bytes).expect("retained content pack");
    let orphan_path = segments.join(format!("segment-{}.json", "f".repeat(64)));
    std::fs::write(&orphan_path, b"orphan pack").expect("orphan content pack");
    let _store_lock = acquire_code_generation_store_lock(&scope).expect("store lease");
    let _segments_lock =
        acquire_generation_segments_lock_checked(&scope, StoreLockAdmissionV1::TryOnce, &|| false)
            .expect("exclusive segment lease");

    assert!(
        has_unreferenced_generation_segments(&scope, Some(&replay_pool), &|| false)
            .expect("first-use planning permits a pool that does not exist yet")
    );
    assert!(!replay_pool.exists());
    assert_eq!(std::fs::read(&live_path).unwrap(), live_bytes);
    assert_eq!(std::fs::read(&orphan_path).unwrap(), b"orphan pack");

    let _replay_lock = acquire_graph_replay_pool_lock(&replay_pool).expect("replay pool lease");
    let manifest_bytes = segment_mark_manifest_bytes(live_bytes);
    let manifest_name = format!(
        "generation-{}.json",
        encode_lowercase_hex(&Sha256::digest(&manifest_bytes))
    );
    std::fs::write(replay_pool.join(&manifest_name), &manifest_bytes)
        .expect("live replay manifest");
    std::fs::rename(&replay_pool, &moved_pool).expect("lose the admitted pool pathname");

    assert!(matches!(
        collect_unreferenced_generation_segments(&scope, Some(&replay_pool), &|| true),
        Err(CodeGenerationRetentionErrorV1::Cancelled)
    ));
    let error = collect_unreferenced_generation_segments(&scope, Some(&replay_pool), &|| false)
        .expect_err("an admitted pool disappearing cannot authorize collection");
    assert!(matches!(error, CodeGenerationRetentionErrorV1::Conflict(_)));
    assert_eq!(std::fs::read(&live_path).unwrap(), live_bytes);
    assert_eq!(std::fs::read(&orphan_path).unwrap(), b"orphan pack");
    assert_eq!(
        std::fs::read(moved_pool.join(&manifest_name)).unwrap(),
        manifest_bytes
    );

    std::fs::rename(&moved_pool, &replay_pool).expect("restore the admitted pool");
    assert!(
        !collect_unreferenced_generation_segments(&scope, Some(&replay_pool), &|| false)
            .expect("collection resumes once its live mark source is available")
    );
    assert_eq!(std::fs::read(&live_path).unwrap(), live_bytes);
    assert!(
        !orphan_path.exists(),
        "only the actual orphan was reclaimed"
    );
}

/// The marked file may be removed after the directory entry was returned.
/// A cancellation arriving at that exact boundary must not be rewritten as
/// an unrelated busy-store error or trigger any segment collection.
#[test]
fn segment_mark_prefers_cancellation_before_disappeared_manifest_open() {
    let store = tempfile::TempDir::new().expect("isolated retention store");
    let generation_root = store.path().join(GENERATIONS_DIRECTORY);
    let segments_root = store.path().join(GENERATION_SEGMENTS_DIRECTORY);
    std::fs::create_dir_all(&generation_root).expect("generation directory");
    std::fs::create_dir_all(&segments_root).expect("segment directory");

    let manifest_bytes = b"nonempty manifest that is withdrawn after enumeration";
    let digest = encode_lowercase_hex(&Sha256::digest(manifest_bytes));
    let manifest_path = generation_root.join(format!("generation-{digest}.json"));
    std::fs::write(&manifest_path, manifest_bytes).expect("create a real manifest");

    let segment_bytes = b"nonempty unreferenced segment remains untouched on cancellation";
    let segment_digest = encode_lowercase_hex(&Sha256::digest(segment_bytes));
    let segment_path = segments_root.join(format!("segment-{segment_digest}.json"));
    std::fs::write(&segment_path, segment_bytes).expect("create segment to protect");

    // With this single scope, the first cancellation probe runs when the
    // actual manifest directory entry is visited. Simulate the listed file
    // disappearing and cancellation becoming active before open(). The next
    // probe must be the pre-open cancellation boundary.
    let calls = std::cell::Cell::new(0usize);
    let cancelled = || {
        let next = calls.get() + 1;
        calls.set(next);
        if next == 1 {
            std::fs::remove_file(&manifest_path)
                .expect("simulate concurrent withdrawal of enumerated manifest");
            false
        } else {
            true
        }
    };
    let error = sweep_unreferenced_generation_segments(store.path(), None, true, &cancelled, None)
        .expect_err("cancellation after enumeration must prevent segment deletion");
    assert!(matches!(error, CodeGenerationRetentionErrorV1::Cancelled));
    assert_eq!(
        calls.get(),
        2,
        "the pre-open cancellation check must run after enumerating the file"
    );
    assert!(
        !manifest_path.exists(),
        "the withdrawal must actually occur"
    );
    assert_eq!(
        std::fs::read(&segment_path).expect("protected segment bytes"),
        segment_bytes,
        "cancellation cannot collect an unmarked segment"
    );
}

#[test]
fn maintenance_preparation_wakes_for_an_unreferenced_final_segment() {
    let store = tempfile::TempDir::new().expect("create unpublished store");
    std::fs::create_dir_all(store.path().join(GENERATIONS_DIRECTORY))
        .expect("create generation root");
    let segments_root = store.path().join(GENERATION_SEGMENTS_DIRECTORY);
    std::fs::create_dir_all(&segments_root).expect("create segment root");
    let orphan_bytes = b"pack committed before generation manifest";
    let orphan_digest = encode_lowercase_hex(&Sha256::digest(orphan_bytes));
    let orphan_path = segments_root.join(format!("segment-{orphan_digest}.json"));
    std::fs::write(&orphan_path, orphan_bytes).expect("write final orphan segment");

    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("prepare segment-only retention unit");
    assert!(plan.has_collectable_work());
    assert!(plan.collectable_generations.is_empty());
    assert_eq!(
        plan.verification,
        GenerationDigestVerificationV1::Full,
        "segment unlinking must keep the full-verification execution fence"
    );

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(99),
        None,
    )
    .expect("execute segment-only retention unit");
    assert!(report.deleted_generations.is_empty());
    assert!(report.receipt.is_none());
    assert!(
        !orphan_path.exists(),
        "ordinary maintenance must remove the segment without waiting for a generation deletion"
    );
}

#[test]
fn collectable_maintenance_preparation_escalates_to_full_verification() {
    let (store, _generations) = fixture_store(8);

    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("prepare collectable retention batch");

    assert!(plan.has_collectable_work());
    assert_eq!(plan.superseded_generations.len(), 7);
    assert_eq!(
        plan.collectable_generations.len(),
        7,
        "one verified plan batches every collectable generation"
    );
    assert_eq!(plan.verification, GenerationDigestVerificationV1::Full);
}

#[test]
fn cancellable_maintenance_preparation_stops_during_generation_verification() {
    let (store, mut generations) = fixture_store(8);
    pad_generation_file(&store, &mut generations[7], 3 * 1024 * 1024, true);
    let checks = std::sync::atomic::AtomicUsize::new(0);

    let error = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 2,
        None,
    )
    .expect_err("cancellation must interrupt full-file verification");

    assert!(matches!(error, CodeGenerationRetentionErrorV1::Cancelled));
    assert!(checks.load(std::sync::atomic::Ordering::SeqCst) >= 3);
    assert!(!transaction_path(store.path()).exists());
    assert!(!store.path().join(RECEIPTS_DIRECTORY).exists());
}

#[test]
fn executing_a_prevalidated_batch_collects_exactly_its_generations() {
    let (store, _generations) = fixture_store(8);
    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("plan one retention batch");

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(99),
        None,
    )
    .expect("execute one retention batch");

    assert_eq!(report.deleted_generations.len(), 7);
    assert_eq!(
        std::fs::read_dir(store.path().join(GENERATIONS_DIRECTORY))
            .expect("generation directory")
            .count(),
        1
    );
}

#[test]
fn apply_preserves_collectable_generations_when_receipt_commit_fails() {
    let (store, generations) = fixture_store(5);
    let marked = protected_superseded(&generations, 3);
    let plan = plan_code_generation_retention(store.path(), &marked).expect("plan retention");
    assert_eq!(plan.collectable_generations.len(), 1);
    let collectable = plan.collectable_generations[0].clone();
    let active_file = plan
        .active_generation_file()
        .expect("published fixture has an active generation")
        .to_owned();
    let marked_files = plan
        .superseded_generations
        .iter()
        .filter(|generation| marked.contains(&generation.generation_id))
        .map(|generation| generation.generation_file.clone())
        .collect::<Vec<_>>();
    assert_eq!(marked_files.len(), 3);
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);

    std::fs::write(store.path().join(RECEIPTS_DIRECTORY), b"not a directory")
        .expect("block receipt directory");
    let error = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(100),
        None,
    )
    .expect_err("receipt commit must fail");

    assert!(matches!(error, CodeGenerationRetentionErrorV1::Storage(_)));
    assert!(
        generations_root
            .join(&collectable.generation_file)
            .is_file(),
        "a failed receipt commit must not unlink collectable evidence"
    );
    assert!(
        generations_root.join(active_file).is_file(),
        "retention must preserve the active generation"
    );
    for marked_file in marked_files {
        assert!(
            generations_root.join(marked_file).is_file(),
            "retention must preserve marked superseded generations"
        );
    }
}

#[test]
fn recovery_restores_quarantined_generations_without_a_durable_receipt() {
    let (store, generations) = fixture_store(5);
    let vector_readable_sources = protected_superseded(&generations, 3);
    let plan = plan_code_generation_retention(store.path(), &vector_readable_sources)
        .expect("plan retention");
    let collectable = plan.collectable_generations[0].clone();
    let receipt = build_receipt(&plan, plan.collectable_generations.clone(), UtcMicros(101))
        .expect("build retention receipt");
    let transaction = CodeGenerationRetentionTransactionV1 {
        schema: TRANSACTION_SCHEMA.to_owned(),
        active_pointer: plan.active_pointer.clone(),
        receipt: receipt.clone(),
    };
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let staged_root = transaction_stage_root(store.path(), &receipt);

    journal::persist_journal(store.path(), &GENERATION_TRANSACTION_JOURNAL, &transaction)
        .expect("persist transaction journal");
    stage_collectable_generations(store.path(), &transaction).expect("stage generation");
    assert!(!generations_root.join(&collectable.generation_file).exists());
    assert!(staged_root.join(&collectable.generation_file).is_file());

    recover_code_generation_retention(store.path(), &vector_readable_sources, None)
        .expect("recover uncommitted transaction");

    assert!(
        generations_root
            .join(&collectable.generation_file)
            .is_file()
    );
    assert!(!transaction_path(store.path()).exists());
    assert!(!staged_root.exists());
}

#[test]
fn apply_retires_collectable_generations_into_the_graph_replay_pool() {
    let (store, generations) = fixture_store(5);
    let pool_root = store.path().join("graph-replay-pool");
    let plan = plan_code_generation_retention(store.path(), &protected_superseded(&generations, 3))
        .expect("plan retention");
    assert_eq!(plan.collectable_generations.len(), 1);
    let collectable = plan.collectable_generations[0].clone();
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let source_bytes = std::fs::read(generations_root.join(&collectable.generation_file))
        .expect("read collectable bytes");

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(102),
        Some(&pool_root),
    )
    .expect("apply retention");

    assert_eq!(report.deleted_generations.len(), 1);
    assert!(!generations_root.join(&collectable.generation_file).exists());
    assert_eq!(
        std::fs::read(pool_root.join(&collectable.generation_file))
            .expect("retired generation survives in the graph replay pool"),
        source_bytes,
    );
    let queued_releases =
        std::fs::read_dir(store.path().join(GRAPH_REPLAY_RELEASE_QUEUE_DIRECTORY))
            .expect("release queue exists")
            .count();
    assert_eq!(
        queued_releases, 1,
        "the retired generation's release event is queued for the graph reconciler"
    );
}

#[test]
fn failed_receipt_commit_withdraws_the_graph_replay_pool_exposure() {
    let (store, generations) = fixture_store(5);
    let pool_root = store.path().join("graph-replay-pool");
    let plan = plan_code_generation_retention(store.path(), &protected_superseded(&generations, 3))
        .expect("plan retention");
    let collectable = plan.collectable_generations[0].clone();
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);

    std::fs::write(store.path().join(RECEIPTS_DIRECTORY), b"not a directory")
        .expect("block receipt directory");
    let error = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(103),
        Some(&pool_root),
    )
    .expect_err("receipt commit must fail");

    assert!(matches!(error, CodeGenerationRetentionErrorV1::Storage(_)));
    assert!(
        generations_root
            .join(&collectable.generation_file)
            .is_file(),
        "rollback must restore the canonical generation"
    );
    assert!(
        !pool_root.join(&collectable.generation_file).exists(),
        "rollback must withdraw the graph replay pool exposure"
    );
    let queued_releases = store.path().join(GRAPH_REPLAY_RELEASE_QUEUE_DIRECTORY);
    let queued = std::fs::read_dir(&queued_releases).map_or(0, |entries| entries.count());
    assert_eq!(queued, 0, "rollback must remove the queued release events");
}

fn queued_release_count(store_root: &Path) -> usize {
    std::fs::read_dir(store_root.join(GRAPH_REPLAY_RELEASE_QUEUE_DIRECTORY))
        .map_or(0, |entries| entries.count())
}

#[test]
fn retention_refuses_a_corrupt_same_name_graph_replay_pool_entry() {
    let (store, generations) = fixture_store(5);
    let pool_root = store.path().join("graph-replay-pool");
    tracedecay_private_fs::create_private_directory(&pool_root).expect("create pool root");
    let plan = plan_code_generation_retention(store.path(), &protected_superseded(&generations, 3))
        .expect("plan retention");
    let collectable = plan.collectable_generations[0].clone();
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let canonical_bytes = std::fs::read(generations_root.join(&collectable.generation_file))
        .expect("read collectable bytes");
    let mut corrupt_bytes = canonical_bytes.clone();
    corrupt_bytes[0] ^= 0x2a;
    std::fs::write(pool_root.join(&collectable.generation_file), &corrupt_bytes)
        .expect("pre-create corrupt same-name pool entry");

    let error = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(104),
        Some(&pool_root),
    )
    .expect_err("a corrupt same-name pool entry must fail retention closed");

    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
    assert!(
        !store.path().join(RECEIPTS_DIRECTORY).exists(),
        "no deletion receipt may be published over unusable pool evidence"
    );
    assert_eq!(
        queued_release_count(store.path()),
        0,
        "no release event may be published over unusable pool evidence"
    );
    assert_eq!(
        std::fs::read(generations_root.join(&collectable.generation_file))
            .expect("canonical generation bytes survive the refused retention"),
        canonical_bytes,
    );
    assert_eq!(
        std::fs::read(pool_root.join(&collectable.generation_file))
            .expect("foreign pool entry is left in place"),
        corrupt_bytes,
    );
    assert!(!transaction_path(store.path()).exists());
}

#[test]
fn retention_refuses_a_directory_graph_replay_pool_entry() {
    let (store, generations) = fixture_store(5);
    let pool_root = store.path().join("graph-replay-pool");
    let plan = plan_code_generation_retention(store.path(), &protected_superseded(&generations, 3))
        .expect("plan retention");
    let collectable = plan.collectable_generations[0].clone();
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let canonical_bytes = std::fs::read(generations_root.join(&collectable.generation_file))
        .expect("read collectable bytes");
    tracedecay_private_fs::create_private_directory(&pool_root).expect("create pool root");
    std::fs::create_dir(pool_root.join(&collectable.generation_file))
        .expect("pre-create directory at the pool path");

    let error = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(105),
        Some(&pool_root),
    )
    .expect_err("a directory at the pool path must fail retention closed");

    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
    assert!(
        !store.path().join(RECEIPTS_DIRECTORY).exists(),
        "no deletion receipt may be published over unusable pool evidence"
    );
    assert_eq!(queued_release_count(store.path()), 0);
    assert_eq!(
        std::fs::read(generations_root.join(&collectable.generation_file))
            .expect("canonical generation bytes survive the refused retention"),
        canonical_bytes,
    );
    assert!(
        pool_root.join(&collectable.generation_file).is_dir(),
        "the foreign directory is left in place"
    );
    assert!(!transaction_path(store.path()).exists());
}

#[cfg(unix)]
#[test]
fn retention_refuses_a_symlink_graph_replay_pool_entry() {
    let (store, generations) = fixture_store(5);
    let pool_root = store.path().join("graph-replay-pool");
    tracedecay_private_fs::create_private_directory(&pool_root).expect("create pool root");
    let plan = plan_code_generation_retention(store.path(), &protected_superseded(&generations, 3))
        .expect("plan retention");
    let collectable = plan.collectable_generations[0].clone();
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let canonical_bytes = std::fs::read(generations_root.join(&collectable.generation_file))
        .expect("read collectable bytes");
    // The symlink resolves to the exact sealed bytes, so only the
    // non-regular identity check can refuse it.
    std::os::unix::fs::symlink(
        generations_root.join(&collectable.generation_file),
        pool_root.join(&collectable.generation_file),
    )
    .expect("pre-create symlink at the pool path");

    let error = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(106),
        Some(&pool_root),
    )
    .expect_err("a symlink at the pool path must fail retention closed");

    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
    assert!(
        !store.path().join(RECEIPTS_DIRECTORY).exists(),
        "no deletion receipt may be published over unusable pool evidence"
    );
    assert_eq!(queued_release_count(store.path()), 0);
    assert_eq!(
        std::fs::read(generations_root.join(&collectable.generation_file))
            .expect("canonical generation bytes survive the refused retention"),
        canonical_bytes,
    );
    assert!(
        pool_root
            .join(&collectable.generation_file)
            .symlink_metadata()
            .expect("foreign symlink is left in place")
            .file_type()
            .is_symlink()
    );
    assert!(!transaction_path(store.path()).exists());
}

#[test]
fn retention_accepts_an_identical_existing_graph_replay_pool_entry() {
    let (store, generations) = fixture_store(5);
    let pool_root = store.path().join("graph-replay-pool");
    tracedecay_private_fs::create_private_directory(&pool_root).expect("create pool root");
    let plan = plan_code_generation_retention(store.path(), &protected_superseded(&generations, 3))
        .expect("plan retention");
    let collectable = plan.collectable_generations[0].clone();
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let canonical_bytes = std::fs::read(generations_root.join(&collectable.generation_file))
        .expect("read collectable bytes");
    // A distinct-inode copy with identical bytes is what the graph's
    // eager seal staging installs; it must be accepted, not refused.
    std::fs::write(
        pool_root.join(&collectable.generation_file),
        &canonical_bytes,
    )
    .expect("pre-create identical pool entry");

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(107),
        Some(&pool_root),
    )
    .expect("identical pool collision completes retention");

    assert_eq!(report.deleted_generations.len(), 1);
    assert!(!generations_root.join(&collectable.generation_file).exists());
    assert_eq!(
        std::fs::read(pool_root.join(&collectable.generation_file))
            .expect("pool entry survives retention"),
        canonical_bytes,
    );
    assert_eq!(queued_release_count(store.path()), 1);
}

#[test]
fn plan_keeps_active_and_vector_pinned_generations() {
    let (store, generations) = fixture_store(7);
    let mut vector_readable_sources = protected_superseded(&generations, 3);
    vector_readable_sources.insert(generations[0].id.clone());

    let plan = plan_code_generation_retention(store.path(), &vector_readable_sources)
        .expect("plan retention");

    assert_eq!(plan.active_generation_id, Some(generations[6].id.clone()));
    assert!(
        plan.collectable_generations
            .iter()
            .all(|generation| generation.generation_id != generations[0].id),
        "the oldest vector-readable generation remains pinned"
    );
    let collectable_ids = plan
        .collectable_generations
        .iter()
        .map(|generation| generation.generation_id.clone())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        collectable_ids,
        [generations[1].id.clone(), generations[2].id.clone()]
            .into_iter()
            .collect()
    );
}

// --- Scope-root reconciliation -----------------------------------------

const LIVE_ROOT: &str = "/repos/live-checkout";
const STRANDED_ROOT: &str = "/repos/.claude/worktrees/agent-deleted";
const AGED_NOW_SECS: i64 = 4_000_000_000;

/// A `code-index-v1/` parent holding one live scope and one stranded scope,
/// each with a payload file so the census has bytes to measure.
fn fixture_scope_store() -> (tempfile::TempDir, String, String) {
    let store = tempfile::TempDir::new().expect("create code-index store");
    let mut hashes = Vec::new();
    for (root, payload) in [(LIVE_ROOT, "live"), (STRANDED_ROOT, "stranded")] {
        let hash = code_index_scope_hash(Path::new(root));
        let scope = store.path().join(&hash);
        std::fs::create_dir_all(scope.join(GENERATIONS_DIRECTORY))
            .expect("create scope generations directory");
        std::fs::write(
            scope.join(GENERATIONS_DIRECTORY).join("generation-fixture"),
            payload.as_bytes(),
        )
        .expect("write scope payload");
        hashes.push(hash);
    }
    let (live, stranded) = (hashes[0].clone(), hashes[1].clone());
    (store, live, stranded)
}

fn live_root_set() -> BTreeSet<PathBuf> {
    [PathBuf::from(LIVE_ROOT)].into_iter().collect()
}

fn fixture_scope_liveness_proof(live_scope_hash: String) -> ScopeRootLivenessProofV1 {
    ScopeRootLivenessProofV1::new(
        [live_scope_hash].into_iter().collect(),
        ScopeRootAuthorityReceiptV1 {
            revision: "git-r1".to_owned(),
            terminal_count: 1,
            digest: format!("sha256:{}", "2".repeat(64)),
        },
    )
    .expect("valid fixture liveness proof")
}

#[test]
fn scope_apply_refuses_a_changed_terminal_authority_receipt() {
    let (store, live, stranded) = fixture_scope_store();
    let proof = fixture_scope_liveness_proof(live);
    let plan = plan_scope_root_retention_with_liveness_proof(
        store.path(),
        proof.clone(),
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect("plan proof-bound scope reconciliation");
    let mut changed = proof;
    changed.git_worktrees.revision = "git-r2".to_owned();
    changed
        .refresh_digest()
        .expect("refresh changed proof digest");

    let error = execute_scope_root_retention(
        store.path(),
        plan,
        &changed,
        CodeGenerationRetentionModeV1::Apply,
        AGED_NOW_SECS,
        UtcMicros(10),
    )
    .expect_err("pre-quarantine CAS must reject a changed root authority");

    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
    assert!(store.path().join(stranded).is_dir());
    assert!(!scope_transaction_path(store.path()).exists());
}

#[test]
fn scope_apply_collects_the_stranded_scope_and_keeps_the_live_one() {
    let (store, live, stranded) = fixture_scope_store();
    let proof = fixture_scope_liveness_proof(live.clone());
    let plan = plan_scope_root_retention_with_liveness_proof(
        store.path(),
        proof.clone(),
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect("plan proof-bound scope reconciliation");
    let report = execute_scope_root_retention(
        store.path(),
        plan,
        &proof,
        CodeGenerationRetentionModeV1::Apply,
        AGED_NOW_SECS,
        UtcMicros(11),
    )
    .expect("collect proof-bound stranded scope");

    assert_eq!(
        report
            .collected_scopes
            .iter()
            .map(|scope| scope.scope_hash.as_str())
            .collect::<Vec<_>>(),
        vec![stranded.as_str()]
    );
    let receipt = report.receipt.expect("durable collection receipt");
    assert_eq!(receipt.liveness_proof, proof);
    assert_eq!(receipt.reclaimed_bytes, "stranded".len() as u64);
    assert!(scope_receipt_path(store.path(), &receipt).is_file());
    assert!(!store.path().join(&stranded).exists());
    assert!(store.path().join(&live).is_dir());
    assert!(!scope_transaction_path(store.path()).exists());
}

#[test]
fn scope_plan_refuses_an_unproven_live_root_set() {
    let (store, _live, stranded) = fixture_scope_store();

    let error = plan_scope_root_retention(
        store.path(),
        &BTreeSet::new(),
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect_err("an empty live-root set must never be interpreted");

    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
    assert!(store.path().join(stranded).is_dir());
}

/// A stranded scope whose recorded checkout root is gone is collectable at
/// once; the stranding age applies only when the root still exists (or was
/// never recorded), and a record that does not hash to its own directory
/// never condemns anything.
#[test]
fn scope_plan_skips_the_stranding_age_when_the_recorded_root_is_gone() {
    let (store, _live, stranded) = fixture_scope_store();
    let now = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_secs(),
    )
    .expect("clock fits");
    let scope = store.path().join(&stranded);

    // No record: too young to collect.
    let plan = plan_scope_root_retention(store.path(), &live_root_set(), 7 * 24 * 3600, now)
        .expect("plan");
    assert_eq!(plan.collectable_scopes.len(), 0);
    assert_eq!(plan.retained_immature_scopes.len(), 1);

    // A record naming a different root than the directory hash: still young.
    record_scope_root(&scope, Path::new("/repos/somewhere-else")).expect("record");
    let plan = plan_scope_root_retention(store.path(), &live_root_set(), 7 * 24 * 3600, now)
        .expect("plan");
    assert_eq!(plan.collectable_scopes.len(), 0);
    assert_eq!(plan.retained_immature_scopes.len(), 1);

    // The genuine record for a root that never existed on this machine.
    record_scope_root(&scope, Path::new(STRANDED_ROOT)).expect("record");
    let plan = plan_scope_root_retention(store.path(), &live_root_set(), 7 * 24 * 3600, now)
        .expect("plan");
    assert_eq!(plan.retained_immature_scopes.len(), 0);
    assert_eq!(plan.collectable_scopes.len(), 1);
    assert!(plan.collectable_scopes[0].root_missing);
    assert_eq!(plan.collectable_scopes[0].scope_hash, stranded);

    // The same record for a root that exists keeps the age gate.
    let present = tempfile::TempDir::new().expect("present root");
    let present_root = present
        .path()
        .canonicalize()
        .expect("canonical present root");
    let present_hash = code_index_scope_hash(&present_root);
    let present_scope = store.path().join(&present_hash);
    std::fs::create_dir_all(present_scope.join(GENERATIONS_DIRECTORY)).expect("scope");
    std::fs::write(
        present_scope
            .join(GENERATIONS_DIRECTORY)
            .join("generation-fixture"),
        b"present",
    )
    .expect("payload");
    record_scope_root(&present_scope, &present_root).expect("record");
    let plan = plan_scope_root_retention(store.path(), &live_root_set(), 7 * 24 * 3600, now)
        .expect("plan");
    assert_eq!(
        plan.collectable_scopes.len(),
        1,
        "only the scope whose root is gone"
    );
    assert_eq!(plan.retained_immature_scopes.len(), 1);
    assert_eq!(plan.retained_immature_scopes[0].scope_hash, present_hash);
    assert!(!plan.retained_immature_scopes[0].root_missing);
}

#[test]
fn scope_recovery_restores_quarantined_scopes_without_a_durable_receipt() {
    let (store, live, stranded) = fixture_scope_store();
    let proof = fixture_scope_liveness_proof(live.clone());
    let plan = plan_scope_root_retention_with_liveness_proof(
        store.path(),
        proof,
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect("plan scope reconciliation");
    assert_eq!(plan.collectable_scopes.len(), 1);
    assert_eq!(plan.collectable_scopes[0].scope_hash, stranded);

    let receipt = build_scope_receipt(&plan, plan.collectable_scopes.clone(), UtcMicros(11))
        .expect("build reconciliation receipt");
    let mut quarantine = ScopeQuarantineAuthority::prepare(
        store.path(),
        &receipt.receipt_digest,
        &receipt.collected_scopes,
    )
    .expect("open scope quarantine authority");
    let transaction = ScopeRootRetentionTransactionV1 {
        schema: SCOPE_RETENTION_TRANSACTION_SCHEMA.to_owned(),
        receipt: receipt.clone(),
        scope_identities: quarantine.scope_identities().clone(),
    };
    let staged_root = scope_stage_root(store.path(), &receipt);

    // Crash exactly between quarantine and the durable receipt.
    journal::persist_journal(store.path(), &SCOPE_TRANSACTION_JOURNAL, &transaction)
        .expect("persist journal");
    quarantine
        .stage(&transaction.receipt.collected_scopes)
        .expect("quarantine stranded scope");
    assert!(!store.path().join(&stranded).exists());
    assert!(staged_root.join(&stranded).is_dir());

    // A crashed process cannot keep its quarantine directory capability open.
    drop(quarantine);
    recover_scope_root_retention(store.path()).expect("recover uncommitted reconciliation");

    assert!(
        store.path().join(&stranded).is_dir(),
        "without a durable receipt the scope must come back intact"
    );
    assert!(store.path().join(&live).is_dir());
    assert!(!scope_transaction_path(store.path()).exists());
    assert!(!staged_root.exists());
}

#[test]
fn scope_recovery_completes_collection_once_the_receipt_is_durable() {
    let (store, live, stranded) = fixture_scope_store();
    let proof = fixture_scope_liveness_proof(live.clone());
    let plan = plan_scope_root_retention_with_liveness_proof(
        store.path(),
        proof,
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect("plan scope reconciliation");
    let receipt = build_scope_receipt(&plan, plan.collectable_scopes.clone(), UtcMicros(12))
        .expect("build reconciliation receipt");
    let mut quarantine = ScopeQuarantineAuthority::prepare(
        store.path(),
        &receipt.receipt_digest,
        &receipt.collected_scopes,
    )
    .expect("open scope quarantine authority");
    let transaction = ScopeRootRetentionTransactionV1 {
        schema: SCOPE_RETENTION_TRANSACTION_SCHEMA.to_owned(),
        receipt: receipt.clone(),
        scope_identities: quarantine.scope_identities().clone(),
    };
    let staged_root = scope_stage_root(store.path(), &receipt);

    // Crash after the receipt is durable but before the quarantine is
    // unlinked: the decision is committed, so recovery rolls forward.
    journal::persist_journal(store.path(), &SCOPE_TRANSACTION_JOURNAL, &transaction)
        .expect("persist journal");
    quarantine
        .stage(&transaction.receipt.collected_scopes)
        .expect("quarantine stranded scope");
    receipt_store::write_receipt(
        store.path(),
        &SCOPE_RECEIPT_STORE,
        &receipt.receipt_digest,
        &receipt,
    )
    .expect("commit reconciliation receipt");

    // A crashed process cannot keep its quarantine directory capability open.
    drop(quarantine);
    recover_scope_root_retention(store.path()).expect("recover committed reconciliation");

    assert!(!store.path().join(&stranded).exists());
    assert!(!staged_root.exists());
    assert!(store.path().join(&live).is_dir());
    assert!(!scope_transaction_path(store.path()).exists());
    assert!(scope_receipt_path(store.path(), &receipt).is_file());
}

#[cfg(windows)]
#[test]
fn pending_scope_journal_refuses_new_generation_locks_until_recovery() {
    let (store, live, stranded) = fixture_scope_store();
    let proof = fixture_scope_liveness_proof(live.clone());
    let plan = plan_scope_root_retention_with_liveness_proof(
        store.path(),
        proof,
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect("plan scope collection");
    let receipt = build_scope_receipt(&plan, plan.collectable_scopes.clone(), UtcMicros(15))
        .expect("build scope receipt");
    let quarantine = ScopeQuarantineAuthority::prepare(
        store.path(),
        &receipt.receipt_digest,
        &receipt.collected_scopes,
    )
    .expect("prepare exact quarantine");
    let transaction = ScopeRootRetentionTransactionV1 {
        schema: SCOPE_RETENTION_TRANSACTION_SCHEMA.to_owned(),
        receipt,
        scope_identities: quarantine.scope_identities().clone(),
    };
    journal::persist_journal(store.path(), &SCOPE_TRANSACTION_JOURNAL, &transaction)
        .expect("persist the scope fence before releasing generation locks");

    let scope_root = store.path().join(&stranded);
    let pass_lock = locking::acquire_scope_retention_lock(store.path())
        .expect("hold the collector's parent fence");
    assert!(
        try_acquire_code_generation_store_lock(&scope_root)
            .expect("try writer lock")
            .is_none(),
        "a writer must not enter after the collector releases its in-scope handle"
    );
    assert!(
        try_acquire_code_generation_store_read_lock(&scope_root)
            .expect("try reader lock")
            .is_none(),
        "a reader must not pin the directory while quarantine renames it"
    );
    assert!(
        !scope_root.join(STORE_LOCK_FILE).exists(),
        "a refused opener must not create or pin a descendant lock file"
    );
    drop(pass_lock);
    assert!(matches!(
        acquire_code_generation_store_lock(&scope_root),
        Err(CodeGenerationRetentionErrorV1::GenerationStoreBusy)
    ));
    let live_scope_root = store.path().join(&live);
    assert!(
        try_acquire_code_generation_store_lock(&live_scope_root)
            .expect("try unrelated live writer lock")
            .is_some(),
        "the pending journal must not fence a live sibling scope"
    );
    assert!(
        try_acquire_code_generation_store_read_lock(&live_scope_root)
            .expect("try unrelated live reader lock")
            .is_some(),
        "the pending journal must not fence unrelated live readers"
    );

    drop(quarantine);
    recover_scope_root_retention(store.path()).expect("roll back the uncommitted journal");
    assert!(
        try_acquire_code_generation_store_lock(&scope_root)
            .expect("retry writer lock")
            .is_some(),
        "recovery must reopen the exact scope for generation work"
    );
}

#[test]
fn scope_collection_defers_an_external_generation_owner_then_retries() {
    let (store, live, stranded) = fixture_scope_store();
    let proof = fixture_scope_liveness_proof(live);
    let plan = plan_scope_root_retention_with_liveness_proof(
        store.path(),
        proof.clone(),
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect("plan scope collection");
    let completed_at = UtcMicros(16);
    let held = try_acquire_code_generation_store_lock(&store.path().join(&stranded))
        .expect("open external generation owner")
        .expect("take external generation owner");
    let error = execute_scope_root_retention(
        store.path(),
        plan,
        &proof,
        CodeGenerationRetentionModeV1::Apply,
        AGED_NOW_SECS,
        completed_at,
    )
    .expect_err("a held generation owner must defer scope collection");
    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::GenerationStoreBusy
    ));
    assert!(store.path().join(&stranded).is_dir());
    assert!(!scope_transaction_path(store.path()).exists());

    drop(held);
    let retry = plan_scope_root_retention_with_liveness_proof(
        store.path(),
        proof.clone(),
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect("replan after external owner leaves");
    execute_scope_root_retention(
        store.path(),
        retry,
        &proof,
        CodeGenerationRetentionModeV1::Apply,
        AGED_NOW_SECS,
        completed_at,
    )
    .expect("collect after the external owner leaves");
    assert!(!store.path().join(&stranded).exists());
}

#[test]
fn scope_transaction_never_journals_a_live_scope() {
    let (store, live, stranded) = fixture_scope_store();
    let proof = fixture_scope_liveness_proof(live.clone());
    let mut receipt = ScopeRootRetentionReceiptV1 {
        schema: SCOPE_RETENTION_RECEIPT_SCHEMA.to_owned(),
        receipt_digest: String::new(),
        live_scope_hashes: [live.clone()].into_iter().collect(),
        liveness_proof: proof,
        minimum_stranding_age_secs: DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        collected_scopes: vec![
            StrandedCodeIndexScopeV1 {
                scope_hash: stranded,
                size_bytes: 8,
                newest_mtime_secs: 1,
                root_missing: false,
            },
            StrandedCodeIndexScopeV1 {
                scope_hash: live,
                size_bytes: 4,
                newest_mtime_secs: 1,
                root_missing: false,
            },
        ],
        reclaimed_bytes: 12,
        completed_at_micros: 13,
    };
    receipt.receipt_digest =
        scope_receipt_digest(&receipt).expect("calculate malformed receipt digest");

    let quarantine = ScopeQuarantineAuthority::prepare(
        store.path(),
        &receipt.receipt_digest,
        &receipt.collected_scopes,
    )
    .expect("open scope quarantine authority");
    let error = validate_scope_transaction(&ScopeRootRetentionTransactionV1 {
        schema: SCOPE_RETENTION_TRANSACTION_SCHEMA.to_owned(),
        receipt,
        scope_identities: quarantine.scope_identities().clone(),
    })
    .expect_err("a live scope in the collected set must be rejected");

    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
}

#[test]
fn scope_reconciliation_never_treats_its_own_artifacts_as_scopes() {
    let (store, _live, _stranded) = fixture_scope_store();
    std::fs::create_dir_all(store.path().join(SCOPE_RETENTION_RECEIPTS_DIRECTORY))
        .expect("create receipts directory");
    std::fs::create_dir_all(store.path().join(SCOPE_RETENTION_QUARANTINE_DIRECTORY))
        .expect("create quarantine directory");

    let plan = plan_scope_root_retention(
        store.path(),
        &live_root_set(),
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        AGED_NOW_SECS,
    )
    .expect("plan scope reconciliation");

    assert_eq!(plan.collectable_scopes.len(), 1);
    assert_eq!(
        plan.unrecognized_entry_count, 2,
        "reconciliation's own directories are never candidates"
    );
}

#[test]
fn metadata_only_census_matches_full_verification() {
    let (store, generations) = fixture_store(5);
    let active = generations.last().expect("active generation");
    let referenced = attach_fixture_text_artifact(&store, active, b"metadata parity live");
    let orphan = text_artifact_for_bytes(&active.id, b"metadata parity orphan");
    write_text_artifact(&store, &orphan, b"metadata parity orphan");
    std::fs::create_dir_all(code_text_artifact_staging_root(store.path()))
        .expect("create staging root");
    let stale_staging = code_text_artifact_staging_root(store.path())
        .join(format!(".text-artifact-{}.staging", "e".repeat(64)));
    std::fs::write(&stale_staging, b"metadata parity staging").expect("write stale staging");

    let marked = protected_superseded(&generations, 3);
    let full = plan_code_generation_retention(store.path(), &marked).expect("full census");
    let metadata_only = plan_code_generation_retention_with_verification(
        store.path(),
        &marked,
        GenerationDigestVerificationV1::MetadataOnly,
    )
    .expect("metadata-only census");

    assert_eq!(
        full.superseded_generations,
        metadata_only.superseded_generations
    );
    assert_eq!(
        full.collectable_generations,
        metadata_only.collectable_generations
    );
    assert_eq!(
        full.collectable_text_artifacts, metadata_only.collectable_text_artifacts,
        "metadata observation must identify the same bounded artifact debris"
    );
    assert_eq!(
        full.text_artifact_inventory_bytes, metadata_only.text_artifact_inventory_bytes,
        "both modes must account the same unique descriptor, staging, and candidate bytes"
    );
    assert!(
        code_text_artifacts_root(store.path())
            .join(&referenced.artifact_file)
            .is_file(),
        "planning in either mode preserves the descriptor target"
    );
}

#[test]
fn metadata_only_artifact_census_does_not_hash_unlink_evidence() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let orphan = text_artifact_for_bytes(&active.id, b"good");
    let orphan_path = write_text_artifact(&store, &orphan, b"good");
    std::fs::write(&orphan_path, b"evil").expect("same-size tamper");

    let metadata_only = plan_code_generation_retention_with_verification(
        store.path(),
        &BTreeSet::new(),
        GenerationDigestVerificationV1::MetadataOnly,
    )
    .expect("metadata census uses bounded filename/type/size identity");
    assert_eq!(metadata_only.collectable_text_artifacts.len(), 1);
    let full = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("a damaged orphan must not veto unrelated verified retention");
    assert!(
        full.collectable_text_artifacts.is_empty(),
        "full verification must exclude a tampered content address from unlinking"
    );
    let report = execute_code_generation_retention(
        store.path(),
        full,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(14),
        None,
    )
    .expect("apply verified retention without deleting the damaged orphan");
    assert!(report.deleted_text_artifacts.is_empty());
    assert_eq!(
        std::fs::read(&orphan_path).expect("damaged orphan remains"),
        b"evil",
        "preservation must leave the original damaged bytes untouched"
    );
}

#[test]
fn applied_retention_refuses_a_metadata_only_plan() {
    let (store, generations) = fixture_store(5);
    let plan = plan_code_generation_retention_with_verification(
        store.path(),
        &protected_superseded(&generations, 3),
        GenerationDigestVerificationV1::MetadataOnly,
    )
    .expect("metadata-only census");

    let error = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(14),
        None,
    )
    .expect_err("unlinking evidence requires proven content digests");

    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
}

/// The OOM-crash debris shape: sealed generation files and derived artifacts
/// exist, but the publish never reached its pointer write, so no active
/// pointer file exists. The pass must reclaim everything through the ordinary
/// journal/receipt/release machinery, before this, such stores were
/// unreachable by every retention pass while their worktree root stayed live.
#[test]
fn unpublished_store_retention_reclaims_orphaned_partial_generations() {
    let (store, generations) = fixture_store(2);
    std::fs::remove_file(store.path().join(ACTIVE_POINTER_FILE)).expect("sever the active pointer");
    let artifacts_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&artifacts_root).expect("create staging root");
    let orphan = text_artifact_for_bytes(&generations[0].id, b"orphan completed bytes");
    let orphan_path = write_text_artifact(&store, &orphan, b"orphan completed bytes");
    let staging_name = format!(".text-artifact-{}.staging", "a".repeat(64));
    let staging_path = artifacts_root.join(&staging_name);
    std::fs::write(&staging_path, b"abandoned staging").expect("write orphan staging");
    let sidecar_name = format!(".text-artifact-{}.staging-journal", "a".repeat(64));
    let sidecar_path = artifacts_root.join(&sidecar_name);
    std::fs::write(&sidecar_path, b"abandoned staging journal").expect("write orphan sidecar");
    let pool_root = store.path().join("graph-replay-pool");

    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(99),
        Some(&pool_root),
    )
    .expect("apply unpublished-store retention");

    assert_eq!(report.deleted_generations.len(), generations.len());
    let receipt = report.receipt.expect("durable retention receipt");
    assert_eq!(receipt.active_generation_id, None);
    assert_eq!(
        receipt.reclaimed_bytes,
        generations
            .iter()
            .map(|generation| generation.size_bytes)
            .sum::<u64>()
    );
    assert!(
        store
            .path()
            .join(RECEIPTS_DIRECTORY)
            .join(format!("receipt-{}.json", receipt.receipt_digest))
            .is_file(),
        "the deletion journal must record the unpublished-store sweep"
    );
    assert_eq!(
        queued_release_count(store.path()),
        generations.len(),
        "every reclaimed generation must queue its graph replay release"
    );
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    for generation in &generations {
        assert!(!generations_root.join(&generation.file).exists());
        assert!(
            pool_root.join(&generation.file).is_file(),
            "the replay pool must retain the sealed bytes until the graph confirms release"
        );
    }
    let text_receipt = report
        .text_artifact_receipt
        .expect("text artifact retention receipt");
    assert_eq!(text_receipt.active_generation_id, None);
    assert_eq!(report.deleted_text_artifacts.len(), 3);
    assert!(!orphan_path.exists());
    assert!(!staging_path.exists());
    assert!(!sidecar_path.exists());
    assert!(!transaction_path(store.path()).exists());
    assert!(!text_artifact_transaction_path(store.path()).exists());
}

#[test]
fn unpublished_store_execution_refuses_when_a_pointer_appears() {
    let (store, generations) = fixture_store(1);
    let pointer_path = store.path().join(ACTIVE_POINTER_FILE);
    let pointer_bytes = std::fs::read(&pointer_path).expect("read fixture pointer");
    std::fs::remove_file(&pointer_path).expect("sever the active pointer");

    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan unpublished-store retention");
    assert_eq!(plan.active_generation_id, None);
    assert_eq!(plan.collectable_generations.len(), 1);

    // A publisher lands the first pointer between the mark phase and apply:
    // the absent-pointer compare-and-swap must refuse under the store lock.
    std::fs::write(&pointer_path, &pointer_bytes).expect("republish the pointer");
    let error = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(7),
        None,
    )
    .expect_err("a published pointer must fail the unpublished-store CAS");

    assert!(matches!(
        error,
        CodeGenerationRetentionErrorV1::UnsafeState(_)
    ));
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    assert!(
        generations_root
            .join(&generations.last().expect("fixture generation").file)
            .is_file(),
        "no generation may be unlinked after the CAS refusal"
    );
    assert!(!transaction_path(store.path()).exists());
}

#[test]
fn staging_sidecars_share_their_staging_artifact_liveness() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let artifacts_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&artifacts_root).expect("create artifact root");
    let active_digest = sha256_hex_suffix(&active.state_digest).expect("active sealed digest");
    let active_staging = artifacts_root.join(format!(".text-artifact-{active_digest}.staging"));
    std::fs::write(&active_staging, b"resumable active staging").expect("write active staging");
    let active_sidecar =
        artifacts_root.join(format!(".text-artifact-{active_digest}.staging-journal"));
    std::fs::write(&active_sidecar, b"active staging journal").expect("write active sidecar");
    let active_compacting =
        artifacts_root.join(format!(".text-artifact-{active_digest}.staging-compacting"));
    std::fs::write(&active_compacting, b"active compacted rewrite")
        .expect("write active compacting sidecar");
    let orphan_staging = artifacts_root.join(format!(".text-artifact-{}.staging", "c".repeat(64)));
    std::fs::write(&orphan_staging, b"abandoned staging").expect("write orphan staging");
    let orphan_sidecar =
        artifacts_root.join(format!(".text-artifact-{}.staging-journal", "c".repeat(64)));
    std::fs::write(&orphan_sidecar, b"abandoned staging journal").expect("write orphan sidecar");
    let orphan_compacting = artifacts_root.join(format!(
        ".text-artifact-{}.staging-compacting",
        "c".repeat(64)
    ));
    std::fs::write(&orphan_compacting, b"abandoned compacted rewrite")
        .expect("write orphan compacting sidecar");
    let active_carrying =
        artifacts_root.join(format!(".text-artifact-{active_digest}.staging-carrying"));
    std::fs::write(&active_carrying, b"active parent carry").expect("write active carry");
    let orphan_carrying = artifacts_root.join(format!(
        ".text-artifact-{}.staging-carrying-journal",
        "c".repeat(64)
    ));
    std::fs::write(&orphan_carrying, b"abandoned carry journal").expect("write orphan carry");

    let initializing_suffixes = [".staging.initializing", ".staging.initializing-journal"];
    for suffix in initializing_suffixes {
        std::fs::write(
            artifacts_root.join(format!(".text-artifact-{active_digest}{suffix}")),
            b"active initialization",
        )
        .expect("write active initialization");
        std::fs::write(
            artifacts_root.join(format!(".text-artifact-{}{suffix}", "c".repeat(64))),
            b"abandoned initialization",
        )
        .expect("write abandoned initialization");
    }

    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(21),
        None,
    )
    .expect("apply sidecar-aware retention");

    assert_eq!(report.deleted_text_artifacts.len(), 6);
    assert!(
        active_staging.is_file()
            && active_sidecar.is_file()
            && active_compacting.is_file()
            && active_carrying.is_file(),
        "the active build's staging file and its sidecars must survive"
    );
    assert!(!orphan_staging.exists());
    assert!(!orphan_sidecar.exists());
    assert!(!orphan_compacting.exists());
    assert!(!orphan_carrying.exists());
    for suffix in initializing_suffixes {
        assert!(
            artifacts_root
                .join(format!(".text-artifact-{active_digest}{suffix}"))
                .is_file()
        );
        assert!(
            !artifacts_root
                .join(format!(".text-artifact-{}{suffix}", "c".repeat(64)))
                .exists()
        );
    }
}

/// A daemon killed while `VACUUM INTO` writes the compacted rewrite leaves
/// SQLite's rollback journal for that rewrite beside it (issue #2127). The
/// next retention pass must collect it with the rest of the dead build's
/// staging family, under a receipt, instead of refusing the whole inventory
/// on every pass, and must leave the active build's copy to its builder.
#[test]
fn killed_compaction_journal_is_collected_with_its_staging_family() {
    let (store, generations) = fixture_store(1);
    let active = generations.last().expect("active generation");
    let staging_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&staging_root).expect("create staging root");
    let active_digest = sha256_hex_suffix(&active.state_digest).expect("active sealed digest");
    let active_journal = staging_root.join(format!(
        ".text-artifact-{active_digest}.staging-compacting-journal"
    ));
    std::fs::write(&active_journal, b"active rewrite journal").expect("write active journal");
    let killed = "f148823506c0ab16dccaa6c9442ea2820c73eefa2c40f7893fe20f3d5a288437";
    let killed_family = [
        (
            format!(".text-artifact-{killed}.staging"),
            &b"killed staging"[..],
        ),
        (
            format!(".text-artifact-{killed}.staging-compacting"),
            &b"killed rewrite"[..],
        ),
        (
            format!(".text-artifact-{killed}.staging-compacting-journal"),
            &b"killed rewrite journal"[..],
        ),
    ];
    for (name, bytes) in &killed_family {
        std::fs::write(staging_root.join(name), bytes).expect("write killed build residue");
    }

    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(23),
        None,
    )
    .expect("retention collects the killed build's residue");

    let mut deleted = report
        .deleted_text_artifacts
        .iter()
        .map(|candidate| (candidate.artifact_file.as_str(), candidate.size_bytes))
        .collect::<Vec<_>>();
    deleted.sort_unstable();
    assert_eq!(
        deleted,
        vec![
            (
                ".text-artifact-f148823506c0ab16dccaa6c9442ea2820c73eefa2c40f7893fe20f3d5a288437.staging",
                14
            ),
            (
                ".text-artifact-f148823506c0ab16dccaa6c9442ea2820c73eefa2c40f7893fe20f3d5a288437.staging-compacting",
                14
            ),
            (
                ".text-artifact-f148823506c0ab16dccaa6c9442ea2820c73eefa2c40f7893fe20f3d5a288437.staging-compacting-journal",
                22
            ),
        ]
    );
    let receipt = report
        .text_artifact_receipt
        .expect("text-artifact retention receipt");
    assert_eq!(receipt.reclaimed_bytes, 50);
    for (name, _) in &killed_family {
        assert!(
            !staging_root.join(name).exists(),
            "{name} must be collected"
        );
    }
    assert!(
        active_journal.is_file(),
        "the active build's rewrite journal belongs to its builder"
    );
    assert!(!text_artifact_transaction_path(store.path()).exists());
}

/// A seated successor releases the serving pin on its predecessor, and a
/// published successor text artifact orphans the incumbent, without waking
/// maintenance. The plan must report each holder while it holds and stop the
/// moment it lets go, or maintenance either sleeps a day on debris or never
/// leaves its short cadence.
#[test]
fn transient_holders_keep_retention_awake_exactly_until_release() {
    let (store, generations) = fixture_store(2);
    let (superseded, active) = (&generations[0], &generations[1]);
    let none = BTreeSet::new();
    let plan = |pins: &BTreeSet<CodeGenerationId>| {
        plan_code_generation_retention(store.path(), pins).expect("plan retention")
    };

    let serving_pin = BTreeSet::from([superseded.id.clone()]);
    let pinned = plan(&serving_pin);
    assert!(pinned.collectable_generations.is_empty());
    assert!(pinned.awaits_transient_release(&serving_pin));

    let released = plan(&none);
    assert_eq!(released.collectable_generations.len(), 1);
    assert_eq!(
        released.collectable_generations[0].generation_id,
        superseded.id
    );
    assert!(!released.awaits_transient_release(&none));

    let active_pin = BTreeSet::from([active.id.clone()]);
    assert!(
        !plan(&active_pin).awaits_transient_release(&active_pin),
        "a pin on the active generation is steady state, not a pending release"
    );

    let artifacts_root = code_text_artifact_staging_root(store.path());
    std::fs::create_dir_all(&artifacts_root).expect("create artifact root");
    let active_digest = sha256_hex_suffix(&active.state_digest).expect("active sealed digest");
    let staging = artifacts_root.join(format!(".text-artifact-{active_digest}.staging"));
    std::fs::write(&staging, b"cold build").expect("write active staging");
    assert!(
        !plan(&none).awaits_transient_release(&none),
        "a first build orphans nothing when it publishes"
    );

    attach_fixture_text_artifact(&store, active, b"incumbent artifact");
    assert!(plan(&none).awaits_transient_release(&none));

    std::fs::remove_file(&staging).expect("successor publication consumes staging");
    assert!(!plan(&none).awaits_transient_release(&none));
}

/// A production store's publication pointer names its whole retained history,
/// not just the active generation. `fixture_store` writes the minimal pointer,
/// which is exactly the shape that hid #897: with an index of one entry, no
/// superseded generation was ever pointer-addressable.
fn index_every_fixture_generation(
    store: &tempfile::TempDir,
    generations: &[FixtureGeneration],
) -> DurablePublicationPointerV1 {
    let mut pointer = read_active_pointer(store.path()).expect("read fixture pointer");
    pointer.generation_index = generations
        .iter()
        .enumerate()
        .map(|(sequence, generation)| DurableGenerationIndexEntryV1 {
            generation_id: generation.id.as_str().to_owned(),
            snapshot_content_identity: pointer.snapshot_content_identity.clone(),
            sealed_at_micros: i64::try_from(sequence).expect("fixture sequence fits i64"),
            size_bytes: generation.size_bytes,
            segment_bytes: 0,
            generation_file: generation.file.clone(),
            state_digest: generation.state_digest.clone(),
            source_reference: None,
            source_revision: None,
            source_tree: None,
            cardinality: DurableGenerationCardinalityV1 {
                file_count: 0,
                chunk_count: 0,
                symbol_count: 0,
            },
            text_artifact: None,
        })
        .collect();
    pointer.generation_index_truncated = false;
    pointer.generation_index_digest =
        durable_generation_index_digest(&pointer.generation_index, false).expect("index digest");
    write_active_pointer(store.path(), "fixture-full-history", &pointer)
        .expect("write full-history pointer");
    pointer
}

fn indexed_generation_ids(store_root: &Path) -> BTreeSet<String> {
    read_active_pointer(store_root)
        .expect("read active pointer")
        .generation_index
        .into_iter()
        .map(|entry| entry.generation_id)
        .collect()
}

/// Membership of the durable `generation_index` is history, not liveness.
///
/// Marking every entry live moved the real retention floor onto the index
/// bounds, so a store that publishes as fast as maintenance collects never
/// released a byte.
#[test]
fn the_durable_generation_index_does_not_pin_a_superseded_generation() {
    let (store, generations) = fixture_store(5);
    let pointer = index_every_fixture_generation(&store, &generations);
    assert_eq!(pointer.generation_index.len(), 5);

    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan retention over a full durable history");

    let collectable = plan
        .collectable_generations
        .first()
        .cloned()
        .expect("a pointer-indexed superseded generation must still be collectable");
    assert_eq!(
        collectable.generation_id, generations[0].id,
        "collection sweeps from the oldest end"
    );
}

/// Marked vector-readable sources are the only superseded history a plan
/// keeps -- never the pointer's bounded index.
#[test]
fn marked_sources_are_the_only_superseded_history_a_plan_keeps() {
    let (store, generations) = fixture_store(5);
    index_every_fixture_generation(&store, &generations);

    let plan = plan_code_generation_retention(store.path(), &protected_superseded(&generations, 3))
        .expect("plan retention with marked superseded generations");

    let collectable = plan
        .collectable_generations
        .iter()
        .map(|generation| generation.generation_id.as_str().to_owned())
        .collect::<BTreeSet<_>>();
    // Four superseded generations, three marked: exactly the oldest is free.
    assert_eq!(
        collectable,
        BTreeSet::from([generations[0].id.as_str().to_owned()])
    );
}

/// Applying that plan must leave the store re-plannable: the pointer may never
/// name a generation this unit unlinked.
#[test]
fn applying_retention_rewrites_the_durable_index_before_unlinking() {
    let (store, generations) = fixture_store(5);
    index_every_fixture_generation(&store, &generations);
    let generations_root = store.path().join(GENERATIONS_DIRECTORY);
    let plan =
        plan_code_generation_retention(store.path(), &BTreeSet::new()).expect("plan retention");
    let collected = plan.collectable_generations.clone();
    assert_eq!(collected.len(), 4, "every superseded generation is free");

    let report = execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(211),
        None,
    )
    .expect("apply retention");

    assert_eq!(report.deleted_generations.len(), collected.len());
    let indexed = indexed_generation_ids(store.path());
    for generation in &collected {
        assert!(!generations_root.join(&generation.generation_file).exists());
        assert!(
            !indexed.contains(generation.generation_id.as_str()),
            "a collected generation must be gone from the durable index"
        );
    }
    let pointer = read_active_pointer(store.path()).expect("read rewritten pointer");
    assert_eq!(
        indexed,
        BTreeSet::from([generations[4].id.as_str().to_owned()]),
        "only the active generation survives the rewrite"
    );
    assert!(
        pointer.generation_index_truncated,
        "a rewritten index no longer proves a revision was never indexed"
    );
    validate_durable_generation_index(&pointer).expect("the rewritten index must revalidate");
    // Fails if the unlink outran the rewrite: the census refuses a pointer
    // whose index names a missing generation.
    plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("the store must stay plannable after a collection");
}

struct PointerRewriteFixture {
    store: tempfile::TempDir,
    original: DurablePublicationPointerV1,
    rewritten: DurablePublicationPointerV1,
    transaction: CodeGenerationRetentionTransactionV1,
    collected: Vec<CodeGenerationRetentionGenerationV1>,
}

impl PointerRewriteFixture {
    fn collected_files_present(&self) -> bool {
        let generations_root = self.store.path().join(GENERATIONS_DIRECTORY);
        self.collected
            .iter()
            .all(|generation| generations_root.join(&generation.generation_file).is_file())
    }

    fn collected_files_absent(&self) -> bool {
        let generations_root = self.store.path().join(GENERATIONS_DIRECTORY);
        self.collected
            .iter()
            .all(|generation| !generations_root.join(&generation.generation_file).exists())
    }
}

/// Journal a real collection unit and stop before any durable step, so each
/// crash-point test can replay exactly the prefix it wants to interrupt.
fn pointer_rewrite_fixture() -> PointerRewriteFixture {
    let (store, generations) = fixture_store(5);
    let original = index_every_fixture_generation(&store, &generations);
    let plan =
        plan_code_generation_retention(store.path(), &BTreeSet::new()).expect("plan retention");
    let collected = plan.collectable_generations.clone();
    let receipt =
        build_receipt(&plan, collected.clone(), UtcMicros(212)).expect("build retention receipt");
    let rewritten = pointer_without_collected_generations(&original, &collected)
        .expect("rewrite the durable index")
        .expect("the fixture index names the collected generations");
    let transaction = CodeGenerationRetentionTransactionV1 {
        schema: TRANSACTION_SCHEMA.to_owned(),
        active_pointer: Some(original.clone()),
        receipt,
    };
    journal::persist_journal(store.path(), &GENERATION_TRANSACTION_JOURNAL, &transaction)
        .expect("journal the collection unit");
    PointerRewriteFixture {
        store,
        original,
        rewritten,
        transaction,
        collected,
    }
}

/// Crash between the durable index rewrite and the first unlink: recovery must
/// put the index back, because nothing was collected.
#[test]
fn recovery_rolls_the_durable_index_back_when_no_generation_was_quarantined() {
    let fixture = pointer_rewrite_fixture();
    write_active_pointer(
        fixture.store.path(),
        RETENTION_POINTER_WRITE_CONTEXT,
        &fixture.rewritten,
    )
    .expect("publish the rewritten index");

    recover_code_generation_retention(fixture.store.path(), &BTreeSet::new(), None)
        .expect("recover an uncommitted rewrite");

    assert_eq!(
        read_active_pointer(fixture.store.path()).expect("read pointer"),
        fixture.original,
        "an uncommitted unit must not shrink the durable history"
    );
    assert!(fixture.collected_files_present());
    assert!(!transaction_path(fixture.store.path()).exists());
}

/// Crash after the rewrite *and* the quarantine but before the receipt:
/// recovery must restore both, in that order.
#[test]
fn recovery_rolls_back_a_quarantined_generation_and_its_index_entry() {
    let fixture = pointer_rewrite_fixture();
    write_active_pointer(
        fixture.store.path(),
        RETENTION_POINTER_WRITE_CONTEXT,
        &fixture.rewritten,
    )
    .expect("publish the rewritten index");
    stage_collectable_generations(fixture.store.path(), &fixture.transaction)
        .expect("quarantine the collectable generations");
    assert!(fixture.collected_files_absent());

    recover_code_generation_retention(fixture.store.path(), &BTreeSet::new(), None)
        .expect("roll back an uncommitted collection unit");

    assert!(
        fixture.collected_files_present(),
        "rollback must restore the quarantined generations"
    );
    assert_eq!(
        read_active_pointer(fixture.store.path()).expect("read pointer"),
        fixture.original,
        "rollback must restore the index entries that named them"
    );
    plan_code_generation_retention(fixture.store.path(), &BTreeSet::new())
        .expect("a rolled-back store must stay plannable");
}

/// Crash after the receipt is durable: recovery finishes forward and keeps the
/// rewritten index.
#[test]
fn recovery_keeps_the_rewritten_index_once_the_receipt_is_durable() {
    let fixture = pointer_rewrite_fixture();
    write_active_pointer(
        fixture.store.path(),
        RETENTION_POINTER_WRITE_CONTEXT,
        &fixture.rewritten,
    )
    .expect("publish the rewritten index");
    stage_collectable_generations(fixture.store.path(), &fixture.transaction)
        .expect("quarantine the collectable generations");
    receipt_store::write_receipt(
        fixture.store.path(),
        &GENERATION_RECEIPT_STORE,
        &fixture.transaction.receipt.receipt_digest,
        &fixture.transaction.receipt,
    )
    .expect("commit the deletion receipt");

    recover_code_generation_retention(fixture.store.path(), &BTreeSet::new(), None)
        .expect("finish a committed collection unit");

    assert!(fixture.collected_files_absent());
    assert_eq!(
        read_active_pointer(fixture.store.path()).expect("read pointer"),
        fixture.rewritten,
    );
    assert!(!transaction_path(fixture.store.path()).exists());
}

/// The two pointer states are recoverable in either order: a committed unit
/// whose store still carries the pre-collection pointer must have the rewrite
/// finished for it, never be left naming an unlinked generation.
#[test]
fn recovery_completes_a_committed_rewrite_that_never_reached_the_pointer() {
    let fixture = pointer_rewrite_fixture();
    stage_collectable_generations(fixture.store.path(), &fixture.transaction)
        .expect("quarantine the collectable generations");
    receipt_store::write_receipt(
        fixture.store.path(),
        &GENERATION_RECEIPT_STORE,
        &fixture.transaction.receipt.receipt_digest,
        &fixture.transaction.receipt,
    )
    .expect("commit the deletion receipt");
    assert_eq!(
        read_active_pointer(fixture.store.path()).expect("read pointer"),
        fixture.original,
        "this crash point never published the rewrite"
    );

    recover_code_generation_retention(fixture.store.path(), &BTreeSet::new(), None)
        .expect("finish a committed collection unit");

    assert_eq!(
        read_active_pointer(fixture.store.path()).expect("read pointer"),
        fixture.rewritten,
        "recovery must finish the rewrite the receipt already released"
    );
    plan_code_generation_retention(fixture.store.path(), &BTreeSet::new())
        .expect("a recovered store must stay plannable");
}

/// The census opens every name `read_dir` just returned. Publication can
/// unlink that name first. `NotFound` is the same deferral as a held writer,
/// not a storage failure. Any other open failure stays storage.
#[test]
fn vanished_listed_generation_open_defers_instead_of_storage_loss() {
    let root = tempfile::tempdir().expect("census root");
    let missing = root.path().join(format!("generation-{:064x}.json", 1));
    let error = super::generation_scan::read_generation_metadata(
        &missing,
        GenerationDigestVerificationV1::MetadataOnly,
        &|| false,
    )
    .err()
    .expect("a vanished listed generation defers the census");
    assert!(
        matches!(error, CodeGenerationRetentionErrorV1::GenerationStoreBusy),
        "a missing listed generation is a publisher race, not a storage failure: {error:?}"
    );

    let directory = root.path().join("not-a-generation-file");
    std::fs::create_dir(&directory).expect("directory where a file was listed");
    let storage_error = super::generation_scan::read_generation_metadata(
        &directory,
        GenerationDigestVerificationV1::MetadataOnly,
        &|| false,
    )
    .err()
    .expect("a directory is not a vanished file");
    assert!(
        matches!(storage_error, CodeGenerationRetentionErrorV1::Storage(_)),
        "non-NotFound census I/O stays a storage failure: {storage_error:?}"
    );
}

#[test]
fn missing_store_is_an_unpublished_plan_not_a_storage_failure() {
    let missing = std::env::temp_dir().join(format!(
        "tracedecay-missing-code-store-{}",
        std::process::id()
    ));
    assert!(!missing.exists());
    let plan = prepare_next_code_generation_retention_cancellable(
        &missing,
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("a store that has not been opened is unpublished");
    assert_eq!(plan.active_generation_id, None);
    assert!(plan.collectable_generations.is_empty());
    assert!(!plan.has_collectable_work());
}

/// A writer refused because readers hold the store must wait out those
/// readers. A release wait that returned while a reader still held the lock
/// woke the refused writer only to be refused again.
#[test]
fn store_release_wait_outlasts_a_reader() {
    let store = tempfile::TempDir::new().expect("generation store");
    let reader = try_acquire_code_generation_store_read_lock(store.path())
        .expect("try reader lock")
        .expect("the store is free for a reader");
    let root = store.path().to_path_buf();
    let (released_tx, released) = std::sync::mpsc::channel();
    let waiter = std::thread::spawn(move || {
        released_tx
            .send(wait_for_code_generation_store_release(&root).is_ok())
            .expect("report the release");
    });
    assert_eq!(
        released.recv_timeout(std::time::Duration::from_millis(300)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout),
        "the release wait must not return while a reader holds the store"
    );
    drop(reader);
    assert_eq!(
        released.recv_timeout(std::time::Duration::from_secs(10)),
        Ok(true)
    );
    waiter.join().expect("waiter thread");
    assert!(
        try_acquire_code_generation_store_lock(store.path())
            .expect("try writer lock")
            .is_some()
    );
}

#[test]
fn abandoned_preparations_are_collected_only_after_shared_project_publication_leases_end() {
    let project = tempfile::TempDir::new().expect("project store");
    let scope = project
        .path()
        .join(code_index_scope_hash(Path::new("/fixture/main")));
    let peer = project
        .path()
        .join(code_index_scope_hash(Path::new("/fixture/peer")));
    std::fs::create_dir_all(scope.join(GENERATIONS_DIRECTORY)).expect("main scope");
    std::fs::create_dir_all(peer.join(GENERATIONS_DIRECTORY)).expect("peer scope");
    let segments = code_generation_segments_root(&scope);
    std::fs::create_dir_all(&segments).expect("segments root");
    // A process crash leaves the directory after its TempDir owner and shared
    // lease disappear. Keep the fixture directory to exercise that filesystem
    // state through the real planner and executor.
    let abandoned = tempfile::Builder::new()
        .prefix(CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1)
        .tempdir_in(&segments)
        .expect("publication staging")
        .keep();
    std::fs::write(
        abandoned.join("generation-evidence.tmp"),
        b"interrupted publication",
    )
    .expect("abandoned pack");
    let unrelated = segments.join("unrelated-directory");
    std::fs::create_dir(&unrelated).expect("unrelated directory");
    std::fs::write(unrelated.join("payload"), b"preserve").expect("unrelated payload");
    let lease = acquire_generation_segments_publication_lock(&peer, &|| false)
        .expect("live peer publication lease");
    let plan =
        plan_code_generation_retention(&scope, &BTreeSet::new()).expect("orphan-only census");
    assert!(plan.has_collectable_work());
    assert!(plan.collectable_generations.is_empty());
    let result = execute_code_generation_retention_with_admission(
        &scope,
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(1),
        None,
        StoreLockAdmissionV1::TryOnce,
        &|| false,
    );
    assert!(matches!(
        result,
        Err(CodeGenerationRetentionErrorV1::GenerationStoreBusy)
    ));
    assert!(abandoned.join("generation-evidence.tmp").is_file());

    let plan =
        plan_code_generation_retention(&scope, &BTreeSet::new()).expect("protected orphan census");
    let prior_parks = locking::store_lock_park_count();
    let result = execute_code_generation_retention_with_admission(
        &scope,
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(1),
        None,
        StoreLockAdmissionV1::TryOnce,
        &|| locking::store_lock_park_count() > prior_parks,
    );
    assert!(matches!(
        result,
        Err(CodeGenerationRetentionErrorV1::Cancelled)
    ));
    assert!(
        locking::store_lock_park_count() > prior_parks,
        "the canonical cancellation callback observes a contended lock wait"
    );
    assert!(abandoned.join("generation-evidence.tmp").is_file());
    drop(lease);

    let plan = prepare_next_code_generation_retention_cancellable(
        &scope,
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("ordinary maintenance finds stranded staging");
    assert!(plan.has_collectable_work());
    let report = execute_code_generation_retention(
        &scope,
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(2),
        None,
    )
    .expect("reclaim abandoned staging");
    assert!(report.deleted_generations.is_empty());
    assert!(!abandoned.exists());
    assert_eq!(
        std::fs::read(unrelated.join("payload")).expect("unrelated bytes"),
        b"preserve"
    );
}

#[test]
fn preparation_directory_collection_observes_cancellation_entry_and_batch_bounds() {
    let store = tempfile::TempDir::new().expect("store");
    let segments = code_generation_segments_root(store.path());
    std::fs::create_dir_all(&segments).expect("segments root");
    let abandoned = tempfile::Builder::new()
        .prefix(CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1)
        .tempdir_in(&segments)
        .expect("staging")
        .keep();
    for index in 0..MAX_CODE_GENERATION_RETENTION_BATCH_V1 + 2 {
        std::fs::write(abandoned.join(format!("segment-{index}.json")), b"").expect("staged file");
    }
    let mut budget = 0;
    assert!(matches!(
        has_unreferenced_generation_segments_budgeted(store.path(), None, &|| false, &mut budget),
        Err(CodeGenerationRetentionErrorV1::EntryBudgetExceeded)
    ));
    assert!(matches!(
        has_unreferenced_generation_segments(store.path(), None, &|| true),
        Err(CodeGenerationRetentionErrorV1::Cancelled)
    ));
    assert_eq!(
        std::fs::read_dir(&abandoned).expect("staged files").count(),
        MAX_CODE_GENERATION_RETENTION_BATCH_V1 + 2
    );
    let first = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(1),
        None,
    )
    .expect("first bounded collection");
    assert!(first.generation_segment_batch_exhausted);
    assert_eq!(
        std::fs::read_dir(&abandoned)
            .expect("remaining staging")
            .count(),
        2
    );
    run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(2),
        None,
    )
    .expect("finish bounded collection");
    assert!(!abandoned.exists());
    let empty = tempfile::Builder::new()
        .prefix(CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1)
        .tempdir_in(&segments)
        .expect("empty abandoned staging")
        .keep();
    let plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &BTreeSet::new(),
        &|| false,
        None,
    )
    .expect("empty directory is collectable work");
    assert!(plan.has_collectable_work());
    execute_code_generation_retention(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(3),
        None,
    )
    .expect("collect empty staging");
    assert!(!empty.exists());
}

#[cfg(unix)]
#[test]
fn segment_collection_keeps_its_open_root_after_path_substitution() {
    let store = tempfile::TempDir::new().expect("store");
    let segments = code_generation_segments_root(store.path());
    std::fs::create_dir_all(&segments).expect("segments root");
    let moved = store.path().join("original-segments");
    let foreign = tempfile::TempDir::new().expect("foreign segments");
    let segment = format!("segment-{}.json", "a".repeat(64));
    let preparation = format!("{CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1}fixture");
    for root in [segments.as_path(), foreign.path()] {
        std::fs::write(root.join(&segment), b"segment bytes").expect("segment");
        std::fs::create_dir(root.join(&preparation)).expect("preparation");
        std::fs::write(root.join(&preparation).join("pack.tmp"), b"prepared bytes")
            .expect("prepared pack");
    }
    let _store_lock = acquire_code_generation_store_lock(store.path()).expect("store lease");
    let _segments_lock = acquire_generation_segments_lock_checked(
        store.path(),
        StoreLockAdmissionV1::TryOnce,
        &|| false,
    )
    .expect("exclusive segment lease");
    let substituted = std::cell::Cell::new(false);
    let exhausted = collect_unreferenced_generation_segments(store.path(), None, &|| {
        // This store has no manifests. Its first cancellation checkpoint is
        // after the segment directory has been opened for enumeration.
        if !substituted.replace(true) {
            std::fs::rename(&segments, &moved).expect("move the enumerated root");
            std::os::unix::fs::symlink(foreign.path(), &segments)
                .expect("substitute the root pathname");
        }
        false
    })
    .expect("reclaim through the held segment root");
    assert!(substituted.get());
    assert!(!exhausted);
    assert!(!moved.join(&segment).exists());
    assert!(!moved.join(&preparation).exists());
    assert_eq!(
        std::fs::read(foreign.path().join(&segment)).expect("foreign segment survives"),
        b"segment bytes"
    );
    assert_eq!(
        std::fs::read(foreign.path().join(&preparation).join("pack.tmp"))
            .expect("foreign preparation survives"),
        b"prepared bytes"
    );
    assert!(
        segments
            .symlink_metadata()
            .unwrap()
            .file_type()
            .is_symlink()
    );
}

#[cfg(unix)]
#[test]
fn preparation_collection_refuses_a_changed_binding_after_reclaiming_held_payloads() {
    for replace in [false, true] {
        let store = tempfile::TempDir::new().expect("store");
        let segments = code_generation_segments_root(store.path());
        std::fs::create_dir_all(&segments).expect("segments root");
        let preparation = segments.join(format!(
            "{CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1}fixture"
        ));
        std::fs::create_dir(&preparation).expect("preparation");
        std::fs::write(preparation.join("pack.tmp"), b"owned").expect("prepared pack");
        let moved = store.path().join("original-preparation");
        let _store_lock = acquire_code_generation_store_lock(store.path()).expect("store lease");
        let _segments_lock = acquire_generation_segments_lock_checked(
            store.path(),
            StoreLockAdmissionV1::TryOnce,
            &|| false,
        )
        .expect("exclusive segment lease");
        let checkpoints = std::cell::Cell::new(0);
        let result = collect_unreferenced_generation_segments(store.path(), None, &|| {
            checkpoints.set(checkpoints.get() + 1);
            // The second checkpoint is the first prepared file, after its
            // containing directory has been opened for bounded enumeration.
            if checkpoints.get() == 2 {
                std::fs::rename(&preparation, &moved).expect("move the opened preparation");
                if replace {
                    std::fs::create_dir(&preparation).expect("substitute a foreign real directory");
                    std::fs::write(preparation.join("pack.tmp"), b"foreign")
                        .expect("same-named foreign pack");
                    std::fs::write(preparation.join("sentinel"), b"preserve")
                        .expect("foreign sentinel");
                }
            }
            false
        });
        assert!(checkpoints.get() >= 2);
        assert!(matches!(
            result,
            Err(CodeGenerationRetentionErrorV1::Conflict(_))
        ));
        assert!(moved.is_dir(), "do not chase a moved preparation");
        assert_eq!(std::fs::read_dir(&moved).unwrap().count(), 0);
        if replace {
            assert_eq!(
                std::fs::read(preparation.join("pack.tmp")).unwrap(),
                b"foreign"
            );
            assert_eq!(
                std::fs::read(preparation.join("sentinel")).unwrap(),
                b"preserve"
            );
        } else {
            assert!(!preparation.exists());
        }
    }
}

#[test]
fn preparation_collection_observes_cancellation_before_directory_unlink() {
    let store = tempfile::TempDir::new().expect("store");
    let segments = code_generation_segments_root(store.path());
    std::fs::create_dir_all(&segments).expect("segments root");
    let preparation = segments.join(format!(
        "{CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1}fixture"
    ));
    std::fs::create_dir(&preparation).expect("empty preparation");
    let _store_lock = acquire_code_generation_store_lock(store.path()).expect("store lease");
    let _segments_lock = acquire_generation_segments_lock_checked(
        store.path(),
        StoreLockAdmissionV1::TryOnce,
        &|| false,
    )
    .expect("exclusive segment lease");
    let checkpoints = std::cell::Cell::new(0);
    let result = collect_unreferenced_generation_segments(store.path(), None, &|| {
        checkpoints.set(checkpoints.get() + 1);
        // The empty preparation has no file checkpoint. The second check
        // must observe cancellation immediately before its final unlink.
        checkpoints.get() == 2
    });
    assert!(matches!(
        result,
        Err(CodeGenerationRetentionErrorV1::Cancelled)
    ));
    assert!(preparation.is_dir());
}

#[cfg(unix)]
#[test]
fn segment_collection_refuses_a_preexisting_linked_root() {
    let store = tempfile::TempDir::new().expect("store");
    let segments = code_generation_segments_root(store.path());
    let foreign = tempfile::TempDir::new().expect("foreign segments");
    let segment = foreign
        .path()
        .join(format!("segment-{}.json", "b".repeat(64)));
    std::fs::write(&segment, b"foreign segment").expect("foreign pack");
    std::os::unix::fs::symlink(foreign.path(), &segments).expect("linked segment root");
    assert!(collect_unreferenced_generation_segments(store.path(), None, &|| false).is_err());
    assert_eq!(std::fs::read(segment).unwrap(), b"foreign segment");
    assert!(
        segments
            .symlink_metadata()
            .unwrap()
            .file_type()
            .is_symlink()
    );
}

#[cfg(unix)]
#[test]
fn preparation_collection_refuses_symbolic_links_without_following_them() {
    let store = tempfile::TempDir::new().expect("store");
    let segments = code_generation_segments_root(store.path());
    std::fs::create_dir_all(&segments).expect("segments root");
    let outside = tempfile::TempDir::new().expect("outside staging authority");
    let payload = outside.path().join("payload");
    std::fs::write(&payload, b"preserve").expect("outside bytes");
    let link = segments.join(format!("{CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1}link"));
    std::os::unix::fs::symlink(outside.path(), &link).expect("directory symlink");
    assert!(matches!(
        plan_code_generation_retention(store.path(), &BTreeSet::new()),
        Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
    ));
    std::fs::remove_file(&link).expect("remove symbolic directory entry");
    let staging = tempfile::Builder::new()
        .prefix(CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1)
        .tempdir_in(&segments)
        .expect("staging directory");
    std::os::unix::fs::symlink(&payload, staging.path().join("segment.json"))
        .expect("file symlink");
    let plan =
        plan_code_generation_retention(store.path(), &BTreeSet::new()).expect("stage census");
    assert!(matches!(
        execute_code_generation_retention(
            store.path(),
            plan,
            CodeGenerationRetentionModeV1::Apply,
            UtcMicros(1),
            None
        ),
        Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
    ));
    assert_eq!(
        std::fs::read(&payload).expect("outside payload survives"),
        b"preserve"
    );
}
