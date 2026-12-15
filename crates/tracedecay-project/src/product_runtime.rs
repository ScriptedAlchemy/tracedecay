//! Process-wide registration of the product release and exact source provenance.

use std::sync::OnceLock;

use crate::version::PACKAGE_VERSION;

/// Exact source identity of the checkout the running product was built from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProductSourceProvenance {
    /// Full 40-character lowercase-hex commit SHA.
    pub full_sha: &'static str,
    /// Whether the worktree carried uncommitted or untracked changes.
    pub dirty: bool,
}

/// Everything the generating binary supplies to the composition library.
#[derive(Clone, Copy)]
pub struct ProductRuntimeProvider {
    /// Must equal this crate's `CARGO_PKG_VERSION`: the binary and the
    /// library it registers into are always built from one workspace.
    pub release_version: &'static str,
    pub source: ProductSourceProvenance,
}

/// Typed states of the product runtime registration.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProductRuntimeError {
    #[error(
        "no product runtime provider is registered; the generating binary must register one at process start"
    )]
    MissingProvider,
    #[error(
        "a product runtime provider is already registered; registration is set-once per process"
    )]
    ConflictingProvider,
    #[error("product runtime provider rejected: {reason}")]
    InvalidProvider { reason: String },
}

impl From<ProductRuntimeError> for tracedecay_domain::errors::TraceDecayError {
    fn from(error: ProductRuntimeError) -> Self {
        Self::Config {
            message: error.to_string(),
        }
    }
}

/// A provider that passed registration validation, with the self-identifying
/// build version precomposed so every read is allocation-free.
pub struct RegisteredProductRuntime {
    provider: ProductRuntimeProvider,
    build_version: String,
}

impl RegisteredProductRuntime {
    pub fn provider(&self) -> &ProductRuntimeProvider {
        &self.provider
    }

    pub fn release_version(&self) -> &'static str {
        self.provider.release_version
    }

    pub fn source(&self) -> ProductSourceProvenance {
        self.provider.source
    }

    /// `"{release_version}+{full_sha}"`, plus `".dirty"` when the source
    /// worktree was dirty. `SemVer` build metadata never changes precedence,
    /// so this always compares equal to [`PACKAGE_VERSION`] for ordering.
    pub fn build_version(&self) -> &str {
        &self.build_version
    }
}

/// Joins the released version with the build-metadata commit identity.
fn compose_build_version(release_version: &str, full_sha: &str, dirty: bool) -> String {
    let dirty = if dirty { ".dirty" } else { "" };
    format!("{release_version}+{full_sha}{dirty}")
}

fn is_full_lowercase_hex_sha(sha: &str) -> bool {
    sha.len() == 40
        && sha
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn validated(
    provider: ProductRuntimeProvider,
) -> Result<RegisteredProductRuntime, ProductRuntimeError> {
    let invalid = |reason: String| ProductRuntimeError::InvalidProvider { reason };
    if provider.release_version != PACKAGE_VERSION {
        return Err(invalid(format!(
            "release_version {:?} must equal the workspace package version {PACKAGE_VERSION:?}",
            provider.release_version
        )));
    }
    if !is_full_lowercase_hex_sha(provider.source.full_sha) {
        return Err(invalid(format!(
            "full_sha {:?} must be exactly 40 ASCII lowercase hex characters",
            provider.source.full_sha
        )));
    }
    let build_version = compose_build_version(
        provider.release_version,
        provider.source.full_sha,
        provider.source.dirty,
    );
    Ok(RegisteredProductRuntime {
        provider,
        build_version,
    })
}

/// Slot-parameterized core of [`register_product_runtime`], so unit tests
/// exercise registration against local slots with no global-state races.
fn register_in(
    slot: &OnceLock<RegisteredProductRuntime>,
    provider: ProductRuntimeProvider,
) -> Result<(), ProductRuntimeError> {
    let runtime = validated(provider)?;
    slot.set(runtime)
        .map_err(|_| ProductRuntimeError::ConflictingProvider)
}

/// Slot-parameterized core of [`product_runtime`].
fn runtime_in(
    slot: &OnceLock<RegisteredProductRuntime>,
) -> Result<&RegisteredProductRuntime, ProductRuntimeError> {
    slot.get().ok_or(ProductRuntimeError::MissingProvider)
}

static PRODUCT_RUNTIME: OnceLock<RegisteredProductRuntime> = OnceLock::new();

/// Registers the process's product runtime provider. Strictly set-once: a
/// second registration attempt answers [`ProductRuntimeError::ConflictingProvider`]
/// even when it carries an identical provider.
pub fn register_product_runtime(
    provider: ProductRuntimeProvider,
) -> Result<(), ProductRuntimeError> {
    register_in(&PRODUCT_RUNTIME, provider)
}

/// The registered product runtime, or the typed missing state when the
/// generating binary never registered one.
pub fn product_runtime() -> Result<&'static RegisteredProductRuntime, ProductRuntimeError> {
    runtime_in(&PRODUCT_RUNTIME)
}

#[cfg(any(test, feature = "test-helpers"))]
const FIXTURE_FULL_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

#[cfg(any(test, feature = "test-helpers"))]
const FIXTURE_PROVIDER: ProductRuntimeProvider = ProductRuntimeProvider {
    release_version: PACKAGE_VERSION,
    source: ProductSourceProvenance {
        full_sha: FIXTURE_FULL_SHA,
        dirty: false,
    },
};

/// Get-or-init of the global slot with the canonical fixture provider.
///
/// Invariant: a test process only ever registers this fixture, never a real
/// provider, so every in-process read across a suite observes one identical
/// runtime regardless of test order. The fixture bypasses [`validated`] only
/// because it is a constant.
///
/// Its build version names only the release, not a commit: the daemon refuses
/// a client of another build, and a version without build metadata is the same
/// identity as every build of that release, which lets a test process drive a
/// spawned `tracedecay` daemon.
#[cfg(any(test, feature = "test-helpers"))]
pub fn register_fixture_product_runtime() -> &'static RegisteredProductRuntime {
    PRODUCT_RUNTIME.get_or_init(|| RegisteredProductRuntime {
        provider: FIXTURE_PROVIDER,
        build_version: PACKAGE_VERSION.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::OnceLock;

    use super::{
        ProductRuntimeError, ProductRuntimeProvider, ProductSourceProvenance,
        compose_build_version, register_in, runtime_in,
    };
    use crate::version::PACKAGE_VERSION;

    const VALID_SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    fn valid_provider() -> ProductRuntimeProvider {
        ProductRuntimeProvider {
            release_version: PACKAGE_VERSION,
            source: ProductSourceProvenance {
                full_sha: VALID_SHA,
                dirty: false,
            },
        }
    }

    fn invalid_reason(result: Result<(), ProductRuntimeError>) -> String {
        match result {
            Err(ProductRuntimeError::InvalidProvider { reason }) => reason,
            other => panic!("expected InvalidProvider, got {other:?}"),
        }
    }

    #[test]
    fn a_read_before_registration_is_the_typed_missing_state() {
        let slot = OnceLock::new();
        assert_eq!(
            runtime_in(&slot).err(),
            Some(ProductRuntimeError::MissingProvider)
        );
    }

    #[test]
    fn a_second_registration_conflicts_even_when_identical() {
        let slot = OnceLock::new();
        register_in(&slot, valid_provider()).expect("first registration");
        assert_eq!(
            register_in(&slot, valid_provider()).err(),
            Some(ProductRuntimeError::ConflictingProvider)
        );
        // The first registration survives the rejected second attempt.
        assert_eq!(
            runtime_in(&slot)
                .expect("first registration retained")
                .source()
                .full_sha,
            VALID_SHA
        );
    }

    #[test]
    fn a_release_version_mismatch_is_rejected_with_both_versions_named() {
        let slot = OnceLock::new();
        let mut provider = valid_provider();
        provider.release_version = "0.0.0-not-this-crate";
        let reason = invalid_reason(register_in(&slot, provider));
        assert!(reason.contains("0.0.0-not-this-crate"), "{reason}");
        assert!(reason.contains(PACKAGE_VERSION), "{reason}");
        assert_eq!(
            runtime_in(&slot).err(),
            Some(ProductRuntimeError::MissingProvider),
            "a rejected provider must not occupy the slot"
        );
    }

    #[test]
    fn a_short_sha_is_rejected() {
        let slot = OnceLock::new();
        let mut provider = valid_provider();
        provider.source.full_sha = "ab12cd34ef56";
        let reason = invalid_reason(register_in(&slot, provider));
        assert!(reason.contains("40 ASCII lowercase hex"), "{reason}");
    }

    #[test]
    fn a_non_hex_or_uppercase_sha_is_rejected() {
        for sha in [
            "0123456789ABCDEF0123456789abcdef01234567",
            "0123456789abcdefg123456789abcdef01234567",
        ] {
            let slot = OnceLock::new();
            let mut provider = valid_provider();
            provider.source.full_sha = sha;
            let reason = invalid_reason(register_in(&slot, provider));
            assert!(reason.contains("40 ASCII lowercase hex"), "{sha}: {reason}");
        }
    }

    #[test]
    fn build_version_composition_covers_clean_and_dirty() {
        assert_eq!(
            compose_build_version("0.0.66", VALID_SHA, false),
            format!("0.0.66+{VALID_SHA}")
        );
        assert_eq!(
            compose_build_version("0.0.66", VALID_SHA, true),
            format!("0.0.66+{VALID_SHA}.dirty")
        );
    }
}
