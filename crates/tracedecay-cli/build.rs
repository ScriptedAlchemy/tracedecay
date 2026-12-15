//! Resolves the exact source provenance reported by the CLI and daemon.

use std::{
    error::Error,
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
};

#[path = "build-support/source_provenance.rs"]
mod source_provenance;
#[path = "build-support/watched_input_file.rs"]
mod watched_input_file;

const REPOSITORY_ROOT_FROM_CRATE: &str = "../..";

fn generated_module(
    provenance: &source_provenance::ResolvedSourceProvenance,
) -> Result<String, Box<dyn Error>> {
    let package_version = std::env::var("CARGO_PKG_VERSION")?;
    let dirty_suffix = if provenance.dirty { ".dirty" } else { "" };
    let build_version = format!("{package_version}+{}{dirty_suffix}", provenance.full_sha);

    let mut code = String::new();
    let _ = writeln!(
        code,
        "pub const PRODUCT_FULL_SHA: &str = {:?};",
        provenance.full_sha
    );
    let _ = writeln!(
        code,
        "pub const PRODUCT_SOURCE_DIRTY: bool = {};",
        provenance.dirty
    );
    let _ = writeln!(
        code,
        "pub const PRODUCT_BUILD_VERSION: &str = {build_version:?};"
    );
    Ok(code)
}

fn main() -> Result<(), Box<dyn Error>> {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR")?);
    let repository_root = manifest_dir.join(REPOSITORY_ROOT_FROM_CRATE);

    // Source provenance: the exact commit this binary compiles, in strict
    // source order, verified git worktree, release env, packaged VCS journal.
    println!("cargo::rerun-if-env-changed=TRACEDECAY_RELEASE_GIT_SHA");
    watched_input_file::WatchedInputFile::from_env("TRACEDECAY_RELEASE_GIT_SHA_FILE").emit();
    println!("cargo::rerun-if-changed=build-support/source_provenance.rs");
    println!("cargo::rerun-if-changed=build-support/source_provenance_git.rs");
    println!("cargo::rerun-if-changed=build-support/watched_input_file.rs");
    let release_env_provenance = match std::env::var_os("TRACEDECAY_RELEASE_GIT_SHA") {
        None => match std::env::var_os("TRACEDECAY_RELEASE_GIT_SHA_FILE") {
            // Same provenance source, carried by a file so build systems can
            // pass an action output instead of a literal env value.
            None => None,
            Some(file) => Some(
                fs::read_to_string(&file)
                    .map_err(|error| {
                        format!(
                            "failed to read TRACEDECAY_RELEASE_GIT_SHA_FILE {}: {error}",
                            Path::new(&file).display()
                        )
                    })?
                    .trim()
                    .to_owned(),
            ),
        },
        Some(raw) => Some(raw.into_string().map_err(|raw| {
            format!(
                "TRACEDECAY_RELEASE_GIT_SHA is set to non-UTF-8 value {raw:?}; expected a \
                 40-character lowercase hex commit sha optionally followed by `.dirty`"
            )
        })?),
    };
    let provenance = source_provenance::resolve(
        &repository_root,
        &manifest_dir,
        release_env_provenance.as_deref(),
    )?;
    match &provenance.origin {
        source_provenance::ProvenanceOrigin::VerifiedGit => {
            // Repo-wide watch: the baked commit must track commits, staging,
            // and every existing worktree input, or it silently describes an
            // older tree.
            for path in source_provenance::watch_paths(&repository_root) {
                println!("cargo::rerun-if-changed={}", path.display());
            }
        }
        source_provenance::ProvenanceOrigin::ReleaseEnv => {
            // rerun-if-env-changed above is the only edge the env source needs.
        }
        source_provenance::ProvenanceOrigin::PackagedVcsInfo { manifest_file } => {
            println!("cargo::rerun-if-changed={}", manifest_file.display());
        }
    }

    let out_dir = PathBuf::from(std::env::var("OUT_DIR")?);
    let code = generated_module(&provenance)?;

    let out = out_dir.join("product_runtime_generated.rs");
    if !matches!(fs::read_to_string(&out), Ok(current) if current == code) {
        fs::write(&out, code)?;
    }
    Ok(())
}
