//! Code-graph namespace layout contract (issue #836).
//!
//! The canonical code-graph namespace is derived from the code shard alone, so
//! every generation of one scope publishes into a single projection. These
//! tests pin the consequence that makes the layout worth having: publishing
//! generation N+1 supersedes N as an ordinary verified-head replacement, and
//! N is then reclaimed through the ordinary `retire_replay` path, never
//! through the head-retirement escape hatch.

use tracedecay_graph_db::{
    LiveCodeShardsV1, SupersededReplayRetirement, VerifiedGraphCommit, code_graph_shard_namespace,
    is_code_graph_shard_namespace,
};
use tracedecay_store::{CodeShardScopeV1, StoreShardScopeV1};

use super::*;

fn code_shard(worktree: &str) -> StoreShardIdV1 {
    StoreShardIdV1::new(
        tracedecay_domain::BrainId::new("brain.code-graph-layout").unwrap(),
        tracedecay_domain::UserProfileId::new("profile.code-graph-layout").unwrap(),
        StoreShardScopeV1::Code {
            project_id: tracedecay_domain::ProjectId::new("project.code-graph-layout").unwrap(),
            repository_id: RepositoryId::new("repository.code-graph-layout").unwrap(),
            scope: CodeShardScopeV1::Worktree {
                worktree_id: tracedecay_domain::WorktreeId::new(worktree).unwrap(),
            },
        },
    )
}

/// The projection the code index publishes into after the cutover: one
/// namespace per code shard, shared by every generation of that shard.
fn canonical_projection(worktree: &str) -> GraphProjectionIdentity {
    GraphProjectionIdentity::new(
        code_graph_shard_namespace(&code_shard(worktree)).unwrap(),
        GraphProjectionId::new("code-graph").unwrap(),
    )
}

fn sealed_source(
    generation: &CodeGenerationId,
    digest: &SealedGraphStateDigest,
) -> SealedCodeGenerationReplay {
    SealedCodeGenerationReplay {
        repository: RepositoryId::new("repository.code-graph-layout").unwrap(),
        generation: generation.clone(),
        sealed_state_digest: digest.clone(),
        projector_revision: GraphProjectorRevision::try_from(
            "projector.code-graph-layout".to_owned(),
        )
        .unwrap(),
    }
}

/// Rewrites the already-journaled replay of `record` so it names a sealed code
/// generation, keeping its sequence. The registry selects retirement
/// candidates by decoding the journaled replay source, so this is what makes a
/// published generation visible to the code-generation retirement sweep.
#[allow(clippy::too_many_arguments)]
fn bind_sealed_source(
    authority: &mut RelationalAuthority,
    binding: &tracedecay_store::StoreRuntimeBindingV1,
    manifest: &GraphGenerationManifest,
    record: &GraphPublicationReplayRecordV1,
    idempotency: &str,
    expected: Option<GraphVerifiedHeadV1>,
    input: char,
    generation: &CodeGenerationId,
    sealed_digest: &SealedGraphStateDigest,
) {
    let sealed = manifest
        .relational_sealed_replay(
            binding.shard_id.clone(),
            GraphIdempotencyKey::new(idempotency).unwrap(),
            digest(input),
            expected,
            sealed_source(generation, sealed_digest),
            &|| Ok(()),
        )
        .unwrap();
    authority.records.insert(
        record.publication.key.clone(),
        GraphPublicationReplayRecordV1::new(record.sequence, sealed).unwrap(),
    );
}

fn fresh_context<'a>(
    control: &'a RuntimeRequestControlV1,
    probe: &'a Probe,
) -> GraphPublicationOperationContextV1<'a> {
    GraphPublicationOperationContextV1::new(control, probe).unwrap()
}

/// The canonical namespace is generation-agnostic and distinct per shard.
#[test]
fn canonical_code_graph_namespace_is_per_shard() {
    let primary = canonical_projection("worktree.primary");
    let linked = canonical_projection("worktree.linked");
    assert_ne!(primary, linked);
    assert!(is_code_graph_shard_namespace(&primary.namespace));
}

/// Publishing a second generation of one code shard supersedes the first head,
/// and the superseded generation is then reclaimed by the ordinary
/// `retire_replay` path, the head-retirement escape hatch is never used.
#[test]
fn second_generation_supersedes_the_head_and_the_first_retires_without_head_retirement() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.primary");
    let sealed_digest =
        SealedGraphStateDigest::try_from(format!("sha256:{}", "7".repeat(64))).unwrap();
    let alpha = CodeGenerationId::new("code-generation.alpha").unwrap();
    let beta = CodeGenerationId::new("code-generation.beta").unwrap();

    let g1 = manifest(identity.clone(), "layout-g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:layout-g1",
        None,
        '1',
    );
    let (control, probe) = control_and_probe();
    let g1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &fresh_context(&control, &probe),
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let g1_head = g1_commit.head.clone();
    drop(g1_commit);
    bind_sealed_source(
        &mut authority,
        &registered.binding,
        &g1,
        &g1_record,
        "publish:layout-g1",
        None,
        '1',
        &alpha,
        &sealed_digest,
    );

    // The second generation lands in the same projection, so its publication
    // is an ordinary compare-and-swap against the first generation's head.
    let g2 = manifest(identity.clone(), "layout-g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:layout-g2",
        Some(g1_head.clone()),
        '2',
    );
    assert_eq!(
        g2_record.publication.key.projection, g1_record.publication.key.projection,
        "both generations of one code shard share a single projection",
    );
    let (control, probe) = control_and_probe();
    let g2_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &fresh_context(&control, &probe),
            &g2_record.publication.key,
            None,
        )
        .unwrap();
    let g2_head = g2_commit.head.clone();
    drop(g2_commit);
    bind_sealed_source(
        &mut authority,
        &registered.binding,
        &g2,
        &g2_record,
        "publish:layout-g2",
        Some(g1_head),
        '2',
        &beta,
        &sealed_digest,
    );

    assert_eq!(
        authority.heads.get(&g2_record.publication.key.projection),
        Some(&g2_head),
        "publishing the second generation supersedes the first head",
    );
    assert_eq!(
        authority.head_retirement_calls, 0,
        "supersession never reaches the head-retirement path",
    );

    // The superseded generation is historical replay: the ordinary retirement
    // path reclaims it, and the current head is left standing.
    let (control, probe) = control_and_probe();
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &fresh_context(&control, &probe),
            &alpha,
            &sealed_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Ok(GraphReplayCollectionOutcome::Retired(Box::new(
            tracedecay_graph_db::GraphGenerationReplaySource::SealedCodeGeneration(sealed_source(
                &alpha,
                &sealed_digest,
            ))
        )))
    );
    assert_eq!(
        authority.head_retirement_calls, 0,
        "a superseded generation must retire through retire_replay, not the \
         per-generation head-retirement escape hatch",
    );
    assert!(
        authority.retired.contains_key(&g1_record.publication.key),
        "the superseded generation is tombstoned",
    );
    assert_eq!(
        authority.heads.get(&g2_record.publication.key.projection),
        Some(&g2_head),
        "retiring the superseded generation leaves the current head standing",
    );
}

/// The mid-publish window: the code index deletes a superseded generation
/// while its replay is still the projection's verified head. The durable
/// pointer already names a successor whose graph publication has not
/// landed. The sweep must answer Retained and leave the shared head
/// serving; CAS-deleting it here is what left restarts a headless
/// projection that replayed the whole sealed generation to repair itself.
/// Once the successor publishes, the same sweep reclaims the superseded
/// generation through the ordinary non-head path.
#[test]
fn sweep_keeps_the_shared_head_while_the_deleted_generation_still_serves() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.serving");
    let sealed_digest =
        SealedGraphStateDigest::try_from(format!("sha256:{}", "7".repeat(64))).unwrap();
    let alpha = CodeGenerationId::new("code-generation.alpha").unwrap();
    let beta = CodeGenerationId::new("code-generation.beta").unwrap();

    let g1 = manifest(identity.clone(), "serving-g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:serving-g1",
        None,
        '1',
    );
    let (control, probe) = control_and_probe();
    let g1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &fresh_context(&control, &probe),
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let g1_head = g1_commit.head.clone();
    drop(g1_commit);
    bind_sealed_source(
        &mut authority,
        &registered.binding,
        &g1,
        &g1_record,
        "publish:serving-g1",
        None,
        '1',
        &alpha,
        &sealed_digest,
    );

    let (control, probe) = control_and_probe();
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &fresh_context(&control, &probe),
            &alpha,
            &sealed_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Ok(GraphReplayCollectionOutcome::Retained),
        "the still-serving shared head must survive the superseded-generation sweep",
    );
    assert_eq!(
        authority.heads.get(&g1_record.publication.key.projection),
        Some(&g1_head),
        "the shared head keeps serving until a successor publish supersedes it",
    );
    assert_eq!(authority.head_retirement_calls, 0);

    // A restart mounts the registry before any snapshot seats a lease, so
    // the relational head is the only serving authority left. The sweep
    // must keep it exactly the same.
    assert!(registered.close().unwrap());
    drop(registered);
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &fresh_context(&control, &probe),
            &alpha,
            &sealed_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Ok(GraphReplayCollectionOutcome::Retained),
        "the relational head must survive with no installed lease",
    );
    assert_eq!(authority.head_retirement_calls, 0);

    let g2 = manifest(identity.clone(), "serving-g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:serving-g2",
        Some(g1_head.clone()),
        '2',
    );
    let (control, probe) = control_and_probe();
    let g2_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &fresh_context(&control, &probe),
            &g2_record.publication.key,
            None,
        )
        .unwrap();
    let g2_head = g2_commit.head.clone();
    drop(g2_commit);
    bind_sealed_source(
        &mut authority,
        &registered.binding,
        &g2,
        &g2_record,
        "publish:serving-g2",
        Some(g1_head),
        '2',
        &beta,
        &sealed_digest,
    );

    let (control, probe) = control_and_probe();
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &fresh_context(&control, &probe),
            &alpha,
            &sealed_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Ok(GraphReplayCollectionOutcome::Retired(Box::new(
            tracedecay_graph_db::GraphGenerationReplaySource::SealedCodeGeneration(sealed_source(
                &alpha,
                &sealed_digest,
            ))
        ))),
        "the superseded generation retires once a successor holds the head",
    );
    assert_eq!(authority.head_retirement_calls, 0);
    assert_eq!(
        authority.heads.get(&g2_record.publication.key.projection),
        Some(&g2_head),
        "the successor head still serves after the sweep",
    );
}

/// A code-shard head outlives its deleted generation only while some live
/// scope can still publish a successor into that shard. Once no scope's
/// active generation maps to the shard (its worktree is gone, or it moved to
/// another branch), nothing will ever supersede the head, so the deleted
/// generation's release retires it and its sealed artifact like any
/// per-generation head. A live shard, unknown liveness, or a live reader keep
/// it serving exactly as before.
#[test]
fn deleted_generation_retires_the_head_of_a_shard_no_live_scope_publishes_to() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let registered = RegisteredGraph::new_mounted(root).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.removed");
    let live = canonical_projection("worktree.live");
    let sealed_digest =
        SealedGraphStateDigest::try_from(format!("sha256:{}", "8".repeat(64))).unwrap();
    let alpha = CodeGenerationId::new("code-generation.removed-alpha").unwrap();
    let (g1_record, g1_commit) = publish_generation(
        &registered,
        root,
        &mut authority,
        &identity,
        "removed-g1",
        None,
        '1',
    );
    let g1 = manifest(identity.clone(), "removed-g1", "removed-g1", vec![], vec![]);
    bind_sealed_source(
        &mut authority,
        &registered.binding,
        &g1,
        &g1_record,
        "publish:removed-g1",
        None,
        '1',
        &alpha,
        &sealed_digest,
    );
    assert_eq!(sealed_generation_count(root), 1);
    let retire = |registered: &RegisteredGraph,
                  authority: &mut RelationalAuthority,
                  live_shards: &LiveCodeShardsV1| {
        let (control, probe) = control_and_probe();
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), root),
            authority,
            &fresh_context(&control, &probe),
            &alpha,
            &sealed_digest,
            live_shards,
        )
    };

    // A live reader keeps the head even though no live scope names it.
    let no_live_scope = LiveCodeShardsV1::Known(BTreeSet::from([live.namespace.clone()]));
    assert_eq!(
        retire(&registered, &mut authority, &no_live_scope),
        Ok(GraphReplayCollectionOutcome::Retained)
    );
    drop(g1_commit);
    // Unknown liveness, and a live scope publishing to this shard, keep it.
    assert_eq!(
        retire(&registered, &mut authority, &LiveCodeShardsV1::Unknown),
        Ok(GraphReplayCollectionOutcome::Retained)
    );
    let shard_is_live = LiveCodeShardsV1::Known(BTreeSet::from([identity.namespace.clone()]));
    assert_eq!(
        retire(&registered, &mut authority, &shard_is_live),
        Ok(GraphReplayCollectionOutcome::Retained)
    );
    assert_eq!(authority.head_retirement_calls, 0);
    assert_eq!(sealed_generation_count(root), 1);

    // No live scope publishes to the shard: the deleted generation's head
    // retires, and its sealed artifact leaves the disk.
    assert_eq!(
        retire(&registered, &mut authority, &no_live_scope),
        Ok(GraphReplayCollectionOutcome::Retired(Box::new(
            tracedecay_graph_db::GraphGenerationReplaySource::SealedCodeGeneration(sealed_source(
                &alpha,
                &sealed_digest,
            ))
        )))
    );
    assert_eq!(authority.head_retirement_calls, 1);
    assert!(
        !authority
            .heads
            .contains_key(&g1_record.publication.key.projection)
    );
    assert_eq!(sealed_generation_count(root), 0);
}

/// Number of sealed generation artifacts currently on disk under the store.
fn sealed_generation_count(root: &std::path::Path) -> usize {
    std::fs::read_dir(support::graph_path(root).with_extension("sealed")).map_or(0, |entries| {
        entries
            .map(Result::unwrap)
            .filter(|entry| entry.path().join("sealed.json").is_file())
            .count()
    })
}

fn publish_generation(
    registered: &RegisteredGraph,
    root: &std::path::Path,
    authority: &mut RelationalAuthority,
    identity: &GraphProjectionIdentity,
    generation: &str,
    expected: Option<GraphVerifiedHeadV1>,
    input: char,
) -> (GraphPublicationReplayRecordV1, VerifiedGraphCommit) {
    let manifest = manifest(identity.clone(), generation, generation, vec![], vec![]);
    let record = stage_manifest(
        authority,
        &registered.binding,
        &manifest,
        &format!("publish:{generation}"),
        expected,
        input,
    );
    let (control, probe) = control_and_probe();
    let commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), root),
            authority,
            &fresh_context(&control, &probe),
            &record.publication.key,
            None,
        )
        .unwrap();
    (record, commit)
}

/// Installing a new head is the ordinary reclaim of every generation it
/// superseded: their journal rows are tombstoned and finalized, and their
/// sealed artifacts leave the disk, while the head, and any generation a
/// live reader still holds, stays.
#[test]
fn installing_a_head_retires_every_superseded_generation_it_no_longer_needs() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.superseded");
    let root = temp.path();

    let (g1_record, g1_commit) = publish_generation(
        &registered,
        root,
        &mut authority,
        &identity,
        "sup-g1",
        None,
        '1',
    );
    let g1_head = g1_commit.head.clone();
    let (g2_record, g2_commit) = publish_generation(
        &registered,
        root,
        &mut authority,
        &identity,
        "sup-g2",
        Some(g1_head.clone()),
        '2',
    );
    let g2_head = g2_commit.head.clone();
    drop(g2_commit);
    let (g3_record, g3_commit) = publish_generation(
        &registered,
        root,
        &mut authority,
        &identity,
        "sup-g3",
        Some(g2_head),
        '3',
    );
    let g3_head = g3_commit.head.clone();
    drop(g3_commit);
    assert_eq!(
        sealed_generation_count(root),
        3,
        "every publish sealed its generation"
    );

    // g1's publication snapshot is still alive: it is a live reader, so the
    // first pass retires only g2.
    let (control, probe) = control_and_probe();
    let receipt = registered
        .registry
        .retire_superseded_projection_replays(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            &g3_record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(
        receipt,
        SupersededReplayRetirement {
            retired: 1,
            retained: 1,
            pending: 0,
        },
        "the superseded generation a live reader holds is retained"
    );
    assert!(authority.records.contains_key(&g1_record.publication.key));
    assert!(!authority.records.contains_key(&g2_record.publication.key));
    assert_eq!(
        authority
            .retired
            .get(&g2_record.publication.key)
            .map(|tombstone| tombstone.canonical_replay_source.is_none()),
        Some(true),
        "the retired replay is tombstoned and its cleanup finalized"
    );
    assert_eq!(sealed_generation_count(root), 2);
    assert_eq!(authority.head_retirement_calls, 0);

    // Once the reader is gone the remaining superseded generation goes too.
    drop(g1_commit);
    let (control, probe) = control_and_probe();
    let receipt = registered
        .registry
        .retire_superseded_projection_replays(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            &g3_record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(
        receipt,
        SupersededReplayRetirement {
            retired: 1,
            retained: 0,
            pending: 0,
        }
    );
    assert!(!authority.records.contains_key(&g1_record.publication.key));
    assert!(authority.records.contains_key(&g3_record.publication.key));
    assert_eq!(
        authority.heads.get(&g3_record.publication.key.projection),
        Some(&g3_head),
        "the installed head is never a retirement candidate"
    );
    assert_eq!(
        sealed_generation_count(root),
        1,
        "only the head's sealed artifact remains"
    );

    // A clean projection is a no-op, and the head still serves.
    let (control, probe) = control_and_probe();
    assert_eq!(
        registered
            .registry
            .retire_superseded_projection_replays(
                registration(registered.binding.clone(), root),
                &mut authority,
                &fresh_context(&control, &probe),
                &g3_record.publication.key.projection,
            )
            .unwrap(),
        SupersededReplayRetirement::default()
    );
    let (control, probe) = control_and_probe();
    let recovered = registered
        .registry
        .recover_verified_snapshot(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            &g3_record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(recovered.generation().as_str(), "sup-g3");
}

/// A sealed code generation whose journal record is gone (a relational reset,
/// or a build that crashed between seal and journal cleanup) has no replay,
/// head, or tombstone left to drive its ordinary retirement, so nothing would
/// ever reclaim its directory. The journal reconcile removes exactly those
/// artifacts and keeps every generation the journal still names, including a
/// superseded one whose own retirement has not run yet.
#[test]
fn reconcile_reclaims_sealed_generations_the_journal_no_longer_names() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let mut authority = RelationalAuthority::default();
    let kept = canonical_projection("worktree.kept");
    let forgotten = canonical_projection("worktree.forgotten");
    let (forgotten_record, kept_head_record) = {
        let registered = RegisteredGraph::new_mounted(root).unwrap();
        let (_, g1_commit) = publish_generation(
            &registered,
            root,
            &mut authority,
            &kept,
            "kept-g1",
            None,
            '1',
        );
        let g1_head = g1_commit.head.clone();
        drop(g1_commit);
        let (g2_record, g2_commit) = publish_generation(
            &registered,
            root,
            &mut authority,
            &kept,
            "kept-g2",
            Some(g1_head),
            '2',
        );
        drop(g2_commit);
        let (forgotten_record, forgotten_commit) = publish_generation(
            &registered,
            root,
            &mut authority,
            &forgotten,
            "forgotten-g1",
            None,
            '3',
        );
        drop(forgotten_commit);
        (forgotten_record, g2_record)
    };
    assert_eq!(sealed_generation_count(root), 3);
    // The journal forgets one projection entirely, as a relational reset does.
    authority
        .records
        .remove(&forgotten_record.publication.key)
        .unwrap();
    authority
        .heads
        .remove(&forgotten_record.publication.key.projection)
        .unwrap();
    // Entries without a recognizable receipt are never deletion candidates.
    let sealed_root = support::graph_path(root).with_extension("sealed");
    let unreadable = sealed_root.join("e".repeat(64));
    std::fs::create_dir_all(&unreadable).unwrap();
    std::fs::write(unreadable.join("sealed.json"), b"not a receipt").unwrap();
    let foreign = sealed_root.join("operator-notes");
    std::fs::create_dir_all(&foreign).unwrap();

    // A restarted daemon holds no in-memory record of the orphan.
    let registered = RegisteredGraph::new_mounted(root).unwrap();
    let (control, probe) = control_and_probe();
    let reclaimed = registered
        .registry
        .reclaim_unjournaled_sealed_generations(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
        )
        .unwrap();
    assert_eq!(reclaimed, 1, "only the forgotten generation is reclaimed");
    assert_eq!(
        sealed_generation_count(root),
        3,
        "both journaled generations and the unreadable entry remain"
    );
    assert!(unreadable.join("sealed.json").is_file());
    assert!(foreign.is_dir());

    let (control, probe) = control_and_probe();
    assert_eq!(
        registered
            .registry
            .reclaim_unjournaled_sealed_generations(
                registration(registered.binding.clone(), root),
                &mut authority,
                &fresh_context(&control, &probe),
            )
            .unwrap(),
        0,
        "the reconcile is idempotent"
    );
    let (control, probe) = control_and_probe();
    let recovered = registered
        .registry
        .recover_verified_snapshot(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            &kept_head_record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(recovered.generation().as_str(), "kept-g2");
}

/// Cancellation after one tombstone must not leave the unvisited candidates
/// reserved forever. Retry against the same resident owner: closing it would
/// reset the generation state and hide leaked retirement fences.
#[test]
fn cancelled_superseded_retirement_releases_unvisited_fences_for_a_live_retry() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let registered = RegisteredGraph::new_mounted(root).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.retirement-retry");
    let mut head = None;
    let mut reader = None;
    let mut keys = Vec::new();
    for (index, input) in ['1', '2', '3', '4', '5'].into_iter().enumerate() {
        let (record, commit) = publish_generation(
            &registered,
            root,
            &mut authority,
            &identity,
            &format!("retry-g{}", index + 1),
            head.take(),
            input,
        );
        head = Some(commit.head.clone());
        keys.push(record.publication.key);
        if index == 0 {
            reader = Some(commit);
        }
    }
    assert_eq!(sealed_generation_count(root), 5);
    let projection = &keys[4].projection;
    let cancellation = Arc::new(AtomicU8::new(0));
    authority.cancel_after_retire = Some(Arc::clone(&cancellation));
    let mut cancelled_registration = registration(registered.binding.clone(), root);
    cancelled_registration.cancellation =
        Arc::new(AtomicTestCancellation(Arc::clone(&cancellation)));
    let (control, probe) = control_and_probe();
    assert_eq!(
        registered.registry.retire_superseded_projection_replays(
            cancelled_registration,
            &mut authority,
            &fresh_context(&control, &probe),
            projection,
        ),
        Err(GraphDbError::Cancelled)
    );
    assert!(
        authority.retired[&keys[1]]
            .canonical_replay_source
            .is_some(),
        "the first unretained candidate was tombstoned before cancellation"
    );
    assert!(authority.records.contains_key(&keys[2]));
    assert!(authority.records.contains_key(&keys[3]));
    assert_eq!(sealed_generation_count(root), 5);
    assert!(staging_engine_is_open(&registered, root));

    cancellation.store(0, Ordering::SeqCst);
    authority.cancel_after_retire = None;
    let (control, probe) = control_and_probe();
    let receipt = registered
        .registry
        .retire_superseded_projection_replays(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            projection,
        )
        .unwrap();
    assert_eq!(
        receipt,
        SupersededReplayRetirement {
            retired: 3,
            retained: 1,
            pending: 0,
        },
        "the retry finishes the tombstone and every unvisited candidate"
    );
    assert_eq!(sealed_generation_count(root), 2);
    assert!(authority.records.contains_key(&keys[0]));
    assert_eq!(authority.heads.get(projection), head.as_ref());

    drop(reader);
    let (control, probe) = control_and_probe();
    let receipt = registered
        .registry
        .retire_superseded_projection_replays(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            projection,
        )
        .unwrap();
    assert_eq!(receipt.retired, 1);
    assert_eq!(sealed_generation_count(root), 1);
    assert_eq!(authority.head_retirement_calls, 0);
    let (control, probe) = control_and_probe();
    let recovered = registered
        .registry
        .recover_verified_snapshot(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            projection,
        )
        .unwrap();
    assert_eq!(recovered.generation().as_str(), "retry-g5");
}

/// The whole selected batch remains retryable when the staging engine fails
/// to reopen before any retirement starts. Keep the same issued lease so an
/// owner teardown cannot clear the leaked fences on behalf of the pass.
/// A tombstone retired just before its projection lost the verified head is
/// already linearized; the headless sweep must still finalize it and reclaim
/// its sealed artifact (#4616). It must not treat "no head" as licence to
/// retire any replay record that was never tombstoned.
#[test]
fn headless_projection_finishes_preexisting_tombstones_only() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let registered = RegisteredGraph::new_mounted(root).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.headless-tombstone");
    let mut head = None;
    let mut keys = Vec::new();
    for (index, input) in ['1', '2', '3', '4'].into_iter().enumerate() {
        let (record, commit) = publish_generation(
            &registered,
            root,
            &mut authority,
            &identity,
            &format!("headless-g{}", index + 1),
            head.take(),
            input,
        );
        head = Some(commit.head.clone());
        keys.push(record.publication.key);
    }
    assert_eq!(sealed_generation_count(root), 4);
    let projection = keys[3].projection.clone();
    let sealed_root = support::graph_path(root).with_extension("sealed");
    let foreign = sealed_root.join("foreign-operator-bytes");
    std::fs::write(&foreign, b"not a generation").unwrap();

    // Interrupt after the first durable tombstone, before native cleanup.
    let cancellation = Arc::new(AtomicU8::new(0));
    authority.cancel_after_retire = Some(Arc::clone(&cancellation));
    let mut cancelled_registration = registration(registered.binding.clone(), root);
    cancelled_registration.cancellation =
        Arc::new(AtomicTestCancellation(Arc::clone(&cancellation)));
    let (control, probe) = control_and_probe();
    assert_eq!(
        registered.registry.retire_superseded_projection_replays(
            cancelled_registration,
            &mut authority,
            &fresh_context(&control, &probe),
            &projection,
        ),
        Err(GraphDbError::Cancelled)
    );
    assert!(
        authority.retired[&keys[0]]
            .canonical_replay_source
            .is_some()
    );
    assert_eq!(sealed_generation_count(root), 4);
    cancellation.store(0, Ordering::SeqCst);
    authority.cancel_after_retire = None;

    // The projection then loses its verified head.
    authority.heads.remove(&projection);

    let (control, probe) = control_and_probe();
    let receipt = registered
        .registry
        .retire_superseded_projection_replays(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            &projection,
        )
        .unwrap();
    assert_eq!(
        receipt,
        SupersededReplayRetirement {
            retired: 1,
            retained: 0,
            pending: 0,
        },
        "only the preexisting tombstone is finished"
    );
    assert!(
        authority.retired[&keys[0]]
            .canonical_replay_source
            .is_none(),
        "the tombstone is finalized"
    );
    assert_eq!(
        sealed_generation_count(root),
        3,
        "the tombstoned generation's sealed artifact is reclaimed"
    );
    for key in &keys[1..] {
        assert!(
            authority.records.contains_key(key),
            "no untombstoned replay is retired without a head"
        );
        assert!(!authority.retired.contains_key(key));
    }
    assert!(foreign.is_file(), "foreign bytes are never reclaimed");
    assert_eq!(authority.head_retirement_calls, 0);

    // A second headless sweep has nothing left to finish.
    let (control, probe) = control_and_probe();
    assert_eq!(
        registered
            .registry
            .retire_superseded_projection_replays(
                registration(registered.binding.clone(), root),
                &mut authority,
                &fresh_context(&control, &probe),
                &projection,
            )
            .unwrap(),
        SupersededReplayRetirement::default()
    );
    assert_eq!(sealed_generation_count(root), 3);
}

#[test]
fn failed_retirement_engine_open_releases_the_entire_selected_batch() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let registered = RegisteredGraph::new_mounted_lazy(root).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.retirement-open-retry");
    let mut head = None;
    for (index, input) in ['1', '2', '3', '4'].into_iter().enumerate() {
        let (_, commit) = publish_generation(
            &registered,
            root,
            &mut authority,
            &identity,
            &format!("open-retry-g{}", index + 1),
            head.take(),
            input,
        );
        head = Some(commit.head.clone());
    }
    let head = head.unwrap();
    let database = registered
        .registry
        .resolve(registration(registered.binding.clone(), root))
        .unwrap();
    assert!(!database.staging_engine_is_open());
    assert_eq!(sealed_generation_count(root), 4);

    // Move, rather than copy, the fixture's closed container and temporarily
    // occupy its filename with a directory. This causes the real lazy open
    // to fail without corrupting the valid bytes needed by the retry.
    let container = support::graph_path(root);
    let held_container = root.join("temporarily-unavailable.grafeo");
    std::fs::rename(&container, &held_container).unwrap();
    std::fs::create_dir(&container).unwrap();
    let (control, probe) = control_and_probe();
    let failed = registered
        .registry
        .retire_superseded_projection_replays_with_lease(
            &database,
            &mut authority,
            &fresh_context(&control, &probe),
            &head.key.projection,
        );
    std::fs::remove_dir(&container).unwrap();
    std::fs::rename(&held_container, &container).unwrap();
    assert!(matches!(failed, Err(GraphDbError::Unavailable { .. })));
    assert!(authority.retired.is_empty());
    assert_eq!(sealed_generation_count(root), 4);

    let (control, probe) = control_and_probe();
    let receipt = registered
        .registry
        .retire_superseded_projection_replays_with_lease(
            &database,
            &mut authority,
            &fresh_context(&control, &probe),
            &head.key.projection,
        )
        .unwrap();
    assert_eq!(
        receipt,
        SupersededReplayRetirement {
            retired: 3,
            retained: 0,
            pending: 0,
        },
        "every selected candidate remains eligible after the open failure"
    );
    assert_eq!(sealed_generation_count(root), 1);
    assert_eq!(authority.heads.get(&head.key.projection), Some(&head));
}

/// A generation large enough that its rows dominate the container.
fn bulk_manifest(
    identity: &GraphProjectionIdentity,
    generation: &str,
    entities: usize,
) -> GraphGenerationManifest {
    let payload = "x".repeat(512);
    GraphGenerationManifest::new(
        identity.clone(),
        GraphGenerationId::new(generation).unwrap(),
        SourceGeneration::new(format!("source:{generation}")).unwrap(),
        GraphWatermark::new(format!("watermark:{generation}")).unwrap(),
        vec![],
        (0..entities)
            .map(|index| entity(&format!("entity:{generation}:{index}"), &payload))
            .collect(),
        vec![],
    )
    .unwrap()
}

fn staging_container_bytes(root: &std::path::Path) -> u64 {
    let container = support::graph_path(root);
    [container.clone(), container.with_extension("grafeo.wal")]
        .into_iter()
        .filter_map(|path| std::fs::metadata(path).ok())
        .map(|metadata| metadata.len())
        .sum()
}

/// Deleting a superseded generation's rows is what reclaims the staging
/// container: Grafeo writes each checkpoint out of place and truncates the
/// dead generation, so once retirement has removed the rows the file
/// converges to the live rows within two checkpoints. No compaction or
/// vacuum is involved; this is the mechanism live-container reclaim rests on.
#[test]
fn retiring_superseded_generations_shrinks_the_staging_container_on_checkpoint() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.shrink");
    let root = temp.path();

    let mut expected = None;
    let mut last_record = None;
    for (generation, input) in [("shrink-g1", '1'), ("shrink-g2", '2'), ("shrink-g3", '3')] {
        let manifest = bulk_manifest(&identity, generation, 3_000);
        let record = stage_manifest(
            &mut authority,
            &registered.binding,
            &manifest,
            &format!("publish:{generation}"),
            expected.clone(),
            input,
        );
        let (control, probe) = control_and_probe();
        let commit = registered
            .registry
            .publish_verified(
                registration(registered.binding.clone(), root),
                &mut authority,
                &fresh_context(&control, &probe),
                &record.publication.key,
                None,
            )
            .unwrap();
        expected = Some(commit.head.clone());
        drop(commit);
        last_record = Some(record);
    }
    let head_record = last_record.unwrap();

    // Checkpoint with every generation's rows still present.
    assert!(registered.close().unwrap());
    let with_superseded_rows = staging_container_bytes(root);
    let lease = registered.reopen_lease().unwrap();
    drop(lease);

    let (control, probe) = control_and_probe();
    let receipt = registered
        .registry
        .retire_superseded_projection_replays(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            &head_record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(
        receipt,
        SupersededReplayRetirement {
            retired: 2,
            retained: 0,
            pending: 0,
        },
        "both superseded generations retire while the engine is open"
    );

    // Two checkpoints: the first may append the new generation past the dead
    // one, the second lands below it and truncates.
    assert!(registered.close().unwrap());
    let lease = registered.reopen_lease().unwrap();
    drop(lease);
    assert!(registered.close().unwrap());
    let after_retirement = staging_container_bytes(root);
    println!(
        "staging container: {with_superseded_rows} bytes with three generations, {after_retirement} bytes after retiring two"
    );
    assert!(
        after_retirement * 2 < with_superseded_rows,
        "retiring two of three generations must give back more than half of the container: \
         {with_superseded_rows} -> {after_retirement}"
    );

    // The head still serves after the rewrite.
    registered.mount().unwrap();
    let (control, probe) = control_and_probe();
    let recovered = registered
        .registry
        .recover_verified_snapshot(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            &head_record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(recovered.generation().as_str(), "shrink-g3");
}

fn staging_engine_is_open(registered: &RegisteredGraph, root: &std::path::Path) -> bool {
    let probe = registered
        .registry
        .resolve(registration(registered.binding.clone(), root))
        .unwrap();
    probe.staging_engine_is_open()
}

/// Superseded retirement on a hibernated engine opens it once for the row
/// deletes and hibernates it again, instead of deferring to a publication
/// that an inactive project never makes. A clean projection opens nothing.
#[test]
fn superseded_retirement_opens_a_hibernated_engine_once_and_rehibernates() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted_lazy(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = canonical_projection("worktree.hibernated-retire");
    let root = temp.path();

    let (_, g1_commit) = publish_generation(
        &registered,
        root,
        &mut authority,
        &identity,
        "hib-g1",
        None,
        '1',
    );
    let g1_head = g1_commit.head.clone();
    drop(g1_commit);
    let (g2_record, g2_commit) = publish_generation(
        &registered,
        root,
        &mut authority,
        &identity,
        "hib-g2",
        Some(g1_head),
        '2',
    );
    drop(g2_commit);
    assert!(
        !staging_engine_is_open(&registered, root),
        "dropping the last commit hibernates the lazy engine"
    );
    assert_eq!(sealed_generation_count(root), 2);

    let (control, probe) = control_and_probe();
    let receipt = registered
        .registry
        .retire_superseded_projection_replays(
            registration(registered.binding.clone(), root),
            &mut authority,
            &fresh_context(&control, &probe),
            &g2_record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(
        receipt,
        SupersededReplayRetirement {
            retired: 1,
            retained: 0,
            pending: 0,
        },
        "the pass opens the engine for the row delete instead of deferring"
    );
    assert_eq!(sealed_generation_count(root), 1);
    assert!(
        !staging_engine_is_open(&registered, root),
        "the engine opened for retirement hibernates again"
    );

    // Nothing left to retire: the pass must not open the engine to find out.
    let (control, probe) = control_and_probe();
    assert_eq!(
        registered
            .registry
            .retire_superseded_projection_replays(
                registration(registered.binding.clone(), root),
                &mut authority,
                &fresh_context(&control, &probe),
                &g2_record.publication.key.projection,
            )
            .unwrap(),
        SupersededReplayRetirement::default()
    );
    assert!(
        !staging_engine_is_open(&registered, root),
        "a clean projection never opens a hibernated engine"
    );
}
