use ignore::WalkBuilder;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet, error::Error, fmt::Debug, path::PathBuf, sync::Arc, time::Instant,
};
use tracedecay_code_index::{
    chunks::content_digest,
    production::{
        CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexProductionConfigV1,
        CodeIndexProductionOwnerV1, CodeIndexRepositoryParseIdentityV1,
        UninterruptibleCodeIndexControlV1,
    },
};
use tracedecay_domain::{
    ChunkerRevision, CodeSnapshotFileV1, CodeSnapshotV1, FileOccurrenceId, LanguageId,
    ManifestDigest, ProjectId, ProjectionKeyV1, ProjectionKindV1, RepositoryDirtyStateV1,
    RepositoryId, SnapshotFileDispositionV1, UtcMicros,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

const CORPUS_ROOT: &str = "../../benchmark_data/index-bench/corpus";
const CORPUS_ENV: &str = "INDEX_BUILD_BENCH_CORPUS";
#[derive(Clone)]
struct SourceFile {
    logical_path: String,
    language: LanguageId,
    bytes: Arc<[u8]>,
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut sources = read_sources()?;
    let first = request(&sources)?;
    let changed = sources.first_mut().ok_or("empty benchmark corpus")?;
    let mut bytes = changed.bytes.to_vec();
    bytes.extend_from_slice(b"\n");
    changed.bytes = bytes.into();
    let mut update = request(&sources)?;
    update.captured_files.truncate(1);
    update.resident_memory = Arc::clone(&first.resident_memory);
    let owner = CodeIndexProductionOwnerV1::new(production_config()?)?;
    let control = &UninterruptibleCodeIndexControlV1;
    let start = Instant::now();
    let parent = owner.build(first, None, control)?;
    let cold = start.elapsed();
    let start = Instant::now();
    let child = owner.build(update, Some(&parent), control)?;
    let edit = start.elapsed();
    let shared = parent
        .chunks()
        .chunks()
        .iter()
        .filter(|prior| {
            child
                .chunks()
                .chunks()
                .binary_search_by(|chunk| chunk.id.cmp(&prior.id))
                .is_ok_and(|i| Arc::ptr_eq(prior, &child.chunks().chunks()[i]))
        })
        .count();
    if sources.len() > 1 && shared == 0 {
        return Err("no unchanged chunks shared".into());
    }
    println!(
        "files={} cold_us={} edit_us={} parent_bytes={} child_bytes={} shared_chunks={}",
        sources.len(),
        cold.as_micros(),
        edit.as_micros(),
        parent.retained_bytes(),
        child.retained_bytes(),
        shared
    );
    Ok(())
}
fn read_sources() -> Result<Vec<SourceFile>, Box<dyn Error>> {
    let root =
        std::env::var_os(CORPUS_ENV).map_or_else(|| PathBuf::from(CORPUS_ROOT), PathBuf::from);
    let root = root.as_path();
    let mut base = WalkBuilder::new(root)
        .hidden(false)
        .build()
        .map(|entry| {
            let entry = entry?;
            if !entry.path().is_file() {
                return Ok(None);
            }
            let path = entry.path();
            let relative = path
                .strip_prefix(root)?
                .to_string_lossy()
                .replace('\\', "/");
            // A frozen real tree carries manifests, docs, and fixtures the
            // benchmark languages do not cover; admit only the files the
            // production pipeline would parse.
            let Some(language) = path
                .extension()
                .and_then(|value| value.to_str())
                .and_then(|extension| language_for_extension(extension).ok())
            else {
                return Ok::<_, Box<dyn Error>>(None);
            };
            let bytes: Arc<[u8]> = std::fs::read(path)?.into();
            Ok(Some(SourceFile {
                logical_path: relative,
                language,
                bytes,
            }))
        })
        .filter_map(Result::transpose)
        .collect::<Result<Vec<_>, _>>()?;
    base.sort_by(|left, right| left.logical_path.cmp(&right.logical_path));

    Ok(base)
}
fn language_for_extension(extension: &str) -> Result<LanguageId, Box<dyn Error>> {
    let language = match extension {
        "go" => "go",
        "java" => "java",
        "py" => "python",
        "rs" => "rust",
        "ts" => "typescript",
        other => return Err(format!("unsupported benchmark extension {other}").into()),
    };
    Ok(id(language)?)
}

fn request(sources: &[SourceFile]) -> Result<CodeIndexBuildRequestV1, Box<dyn Error>> {
    let mut files = Vec::with_capacity(sources.len());
    let mut captured_files = Vec::with_capacity(sources.len());
    let mut identity = Sha256::new();
    for source in sources {
        let occurrence = id::<FileOccurrenceId>(&format!(
            "file.index-build.{}",
            &hex::encode(Sha256::digest(source.logical_path.as_bytes()))[..32]
        ))?;
        let digest = content_digest(&source.bytes);
        identity.update(source.logical_path.as_bytes());
        identity.update([0]);
        identity.update(digest.as_str().as_bytes());
        files.push(CodeSnapshotFileV1 {
            file_occurrence_id: occurrence.clone(),
            logical_path: source.logical_path.clone(),
            language: Some(source.language.clone()),
            content_digest: digest,
            disposition: SnapshotFileDispositionV1::Present,
        });
        captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id: occurrence,
            source_bytes: Arc::clone(&source.bytes),
        });
    }
    let content_identity = content_digest(&identity.finalize());
    let request = CodeIndexBuildRequestV1 {
        resident_memory: std::sync::Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: CodeSnapshotV1 {
            repository: id("repository.index-build")?,
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity,
            captured_at: UtcMicros(1_000_000),
            files,
            omitted_sources: Vec::new(),
        },
        captured_files,
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
        },
        sealed_at: UtcMicros(2_000_000),
        target_projection_key: ProjectionKeyV1 {
            kind: ProjectionKindV1::Lexical,
            schema_revision: "lexical.index-build.v1".to_owned(),
            profile_digest: ManifestDigest::from_sha256_bytes(&Sha256::digest(
                b"index-build-bench",
            ))?,
        },
    };
    Ok(request)
}
fn production_config() -> Result<CodeIndexProductionConfigV1, Box<dyn Error>> {
    Ok(CodeIndexProductionConfigV1 {
        include_submodules: false,
        project_id: id::<ProjectId>("project.index-build")?,
        repository: id::<RepositoryId>("repository.index-build")?,
        chunker_revision: id::<ChunkerRevision>("chunker.index-build.v1")?,
        max_snapshot_age_micros: None,
    })
}

fn id<T>(value: &str) -> Result<T, T::Error>
where
    T: TryFrom<String>,
    T::Error: Debug,
{
    T::try_from(value.to_owned())
}
