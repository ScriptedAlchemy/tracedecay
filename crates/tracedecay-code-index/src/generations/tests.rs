use std::sync::atomic::{AtomicUsize, Ordering};

use tracedecay_domain::test_fixtures::id;
use tracedecay_domain::{CodeSnapshotFileV1, ContentDigest, UtcMicros};

use super::*;
use crate::production::{CodeIndexInterruptionV1, UninterruptibleCodeIndexControlV1};

fn config(project: &str, repository: &str) -> CodeIndexProductionConfigV1 {
    CodeIndexProductionConfigV1 {
        project_id: id(project),
        repository: id(repository),
        chunker_revision: id("chunker.v1"),
    }
}

fn file(path: &str, language: &str) -> CodeSnapshotFileV1 {
    CodeSnapshotFileV1 {
        file_occurrence_id: id(&format!("file.{}", path.replace('/', "."))),
        logical_path: path.to_owned(),
        language: Some(id(language)),
        content_digest: ContentDigest::of_bytes(path.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    }
}

fn snapshot(files: Vec<CodeSnapshotFileV1>) -> CodeSnapshotV1 {
    CodeSnapshotV1 {
        repository: id("repository.fixture"),
        worktree: None,
        reference: None,
        source_revision: None,
        content_identity: ContentDigest::of_bytes(b"fixture"),
        captured_at: UtcMicros(1_000),
        files,
        omitted_sources: Vec::new(),
    }
}

fn plan(
    config: &CodeIndexProductionConfigV1,
    files: Vec<CodeSnapshotFileV1>,
    parent: Option<&CodeGenerationId>,
) -> Result<CodeGenerationId, GenerationPlanningErrorV1> {
    let control = &UninterruptibleCodeIndexControlV1;
    let snapshot = snapshot(files);
    let available = StaticLanguageRegistry::try_new().unwrap();
    let registry = registry_for_snapshot(&available, &snapshot, control).unwrap();
    let admitted = AdmittedSnapshotV1::admit(snapshot, &registry).unwrap();
    plan_generation(config, &registry, &admitted, parent, control).map_err(|error| match error {
        CodeIndexProductionErrorV1::Generation(error) => error,
        other => panic!("planning failed outside the planner: {other}"),
    })
}

fn two_files() -> Vec<CodeSnapshotFileV1> {
    vec![file("src/a.rs", "rust"), file("src/b.rs", "rust")]
}

#[test]
fn identities_advance_within_one_repository_and_commit_to_their_inputs() {
    let own = config("project.fixture", "repository.fixture");
    let first = plan(&own, two_files(), None).unwrap();
    let child = plan(&own, two_files(), Some(&first)).unwrap();
    let grandchild = plan(&own, two_files(), Some(&child)).unwrap();
    assert!(first.as_str().contains(".00000001."));
    assert!(child.as_str().contains(".00000002."));
    assert!(grandchild.as_str().contains(".00000003."));
    // Zero-padded sequences keep byte order equal to build order.
    assert!(first < child && child < grandchild);
    assert_eq!(plan(&own, two_files(), None).unwrap(), first);
    assert_eq!(plan(&own, two_files(), Some(&first)).unwrap(), child);

    // The project, the source and the parent each change the fingerprint.
    let fingerprint = |id: &CodeGenerationId| id.as_str()[32..].to_owned();
    let project = plan(
        &config("project.other", "repository.fixture"),
        two_files(),
        None,
    )
    .unwrap();
    let source = plan(&own, vec![file("src/a.rs", "rust")], None).unwrap();
    let sibling = plan(&own, two_files(), Some(&source)).unwrap();
    assert_ne!(fingerprint(&project), fingerprint(&first));
    assert_ne!(fingerprint(&source), fingerprint(&first));
    assert_ne!(fingerprint(&sibling), fingerprint(&child));
}

#[test]
fn a_parent_of_another_repository_or_past_the_last_sequence_is_refused() {
    let own = config("project.fixture", "repository.fixture");
    let first = plan(&own, two_files(), None).unwrap();
    let other = config("project.fixture", "repository.other");
    assert_eq!(
        plan(&other, two_files(), Some(&first)),
        Err(GenerationPlanningErrorV1::ForeignParentIdentity)
    );
    let at = |sequence: &str| id(&first.as_str().replace(".00000001.", sequence));
    let last = plan(&own, two_files(), Some(&at(".99999998."))).unwrap();
    assert!(last.as_str().contains(".99999999."));
    assert_eq!(
        plan(&own, two_files(), Some(&at(".99999999."))),
        Err(GenerationPlanningErrorV1::Contract(
            "generation sequence overflow".to_owned()
        ))
    );
}

#[test]
fn the_registry_holds_only_present_languages() {
    let available = StaticLanguageRegistry::try_new().unwrap();
    let mut files = two_files();
    files.push(CodeSnapshotFileV1 {
        disposition: SnapshotFileDispositionV1::Deleted,
        ..file("src/c.go", "go")
    });
    let selected = registry_for_snapshot(
        &available,
        &snapshot(files),
        &UninterruptibleCodeIndexControlV1,
    )
    .unwrap();
    let languages = selected
        .descriptors()
        .iter()
        .map(|descriptor| descriptor.language.as_str())
        .collect::<Vec<_>>();
    assert_eq!(languages, ["rust"]);
}

#[test]
fn cancellation_precedes_an_unknown_language_in_the_second_batch() {
    struct CancelSecondPoll(AtomicUsize);

    impl CodeIndexExecutionControlV1 for CancelSecondPoll {
        fn is_cancelled(&self) -> bool {
            self.0.fetch_add(1, Ordering::Relaxed) > 0
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let available = StaticLanguageRegistry::try_new().unwrap();
    let attempt = |known: usize| {
        let mut files = (0..known)
            .map(|i| file(&format!("src/{i:02}.go"), "go"))
            .collect::<Vec<_>>();
        files.push(file("src/lib.unknown", "unknown"));
        registry_for_snapshot(
            &available,
            &snapshot(files),
            &CancelSecondPoll(AtomicUsize::new(0)),
        )
    };
    assert!(matches!(
        attempt(LANGUAGE_BATCH_SIZE),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled
        ))
    ));
    assert!(matches!(
        attempt(LANGUAGE_BATCH_SIZE - 1),
        Err(CodeIndexProductionErrorV1::Contract(_))
    ));
}
