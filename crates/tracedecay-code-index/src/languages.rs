//! Typed access to Blood's language registry for the callers still in Rust.

use serde::Deserialize;
use thiserror::Error;
pub use tracedecay_code_extraction::ENABLED_LANGUAGES;
pub(crate) use tracedecay_code_extraction::canonical_language_id;
use tracedecay_domain::{LanguageDescriptorV1, LanguageId, LanguageRegistryRevision};

pub trait LanguageRegistry {
    /// The revision of the whole registry, recorded on every generation.
    fn registry_revision(&self) -> LanguageRegistryRevision;

    /// Resolve a descriptor by canonical language identity.
    fn descriptor(&self, language: &LanguageId) -> Option<&LanguageDescriptorV1>;

    /// Resolve a descriptor by lowercase file extension (no leading dot).
    fn descriptor_for_extension(&self, extension: &str) -> Option<&LanguageDescriptorV1>;

    /// Every registered descriptor, in canonical language-identity order.
    fn descriptors(&self) -> Vec<&LanguageDescriptorV1>;
}

#[derive(Debug, Error)]
pub enum LanguageRegistryError {
    #[error("Blood language registry trapped ({0})")]
    Trap(i32),
    #[error("Blood refused the compiled language registry")]
    Refused,
}

unsafe extern "C" {
    fn td_language_catalog(
        ordinals: *const u32,
        count: usize,
        context: usize,
        receive: unsafe extern "C" fn(usize, *const u8, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

unsafe extern "C" fn receive_catalog(context: usize, json: *const u8, len: usize) -> u32 {
    if context == 0 || json.is_null() || len > isize::MAX as usize {
        return 0;
    }
    // SAFETY: Blood lends its JSON and the exclusive destination for this call only.
    let (catalog, bytes) = unsafe {
        (
            &mut *(context as *mut Option<StaticLanguageRegistry>),
            std::slice::from_raw_parts(json, len),
        )
    };
    *catalog = serde_json::from_slice(bytes).ok();
    u32::from(catalog.is_some())
}

/// Blood's catalog of some compiled languages, in order of their identities.
#[derive(Deserialize)]
pub struct StaticLanguageRegistry {
    revision: LanguageRegistryRevision,
    languages: Vec<LanguageDescriptorV1>,
}

impl StaticLanguageRegistry {
    pub fn try_new() -> Result<Self, LanguageRegistryError> {
        tracedecay_code_extraction::LanguageRegistry::new()
            .check()
            .map_err(|code| match code {
                0 => LanguageRegistryError::Refused,
                trap => LanguageRegistryError::Trap(trap),
            })?;
        Self::of(ENABLED_LANGUAGES)
    }

    /// The registry of these compiled languages alone.
    pub(crate) fn of(ordinals: &[u32]) -> Result<Self, LanguageRegistryError> {
        let mut catalog = None;
        // SAFETY: Blood borrows the ordinals and calls the receiver synchronously.
        let (status, trap) = unsafe {
            let status = td_language_catalog(
                ordinals.as_ptr(),
                ordinals.len(),
                std::ptr::from_mut(&mut catalog) as usize,
                receive_catalog,
            );
            (status, blood_last_trap_code())
        };
        match (status, trap, catalog) {
            (1, 0, Some(catalog)) => Ok(catalog),
            (_, 0, _) => Err(LanguageRegistryError::Refused),
            (_, trap, _) => Err(LanguageRegistryError::Trap(trap)),
        }
    }
}

impl LanguageRegistry for StaticLanguageRegistry {
    fn registry_revision(&self) -> LanguageRegistryRevision {
        self.revision.clone()
    }

    fn descriptor(&self, language: &LanguageId) -> Option<&LanguageDescriptorV1> {
        self.languages.iter().find(|row| &row.language == language)
    }

    fn descriptor_for_extension(&self, extension: &str) -> Option<&LanguageDescriptorV1> {
        self.languages
            .iter()
            .find(|row| row.extensions.iter().any(|claimed| claimed == extension))
    }

    fn descriptors(&self) -> Vec<&LanguageDescriptorV1> {
        self.languages.iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The expected revision comes from the serializer that Blood's digest replaced.
    #[test]
    #[cfg(feature = "full")]
    fn the_full_registry_keeps_its_revision_across_the_boundary() {
        let registry = StaticLanguageRegistry::try_new().unwrap();
        assert_eq!(
            registry.registry_revision().as_str(),
            "registry.v1.3c6943c306c35227"
        );
        assert_eq!(registry.descriptors().len(), 52);
        assert!(matches!(
            StaticLanguageRegistry::of(&[1, u32::MAX]),
            Err(LanguageRegistryError::Refused)
        ));
    }

    #[test]
    #[cfg(feature = "lite")]
    fn lite_tier_extracts_cargo_package_identity() {
        let registry = StaticLanguageRegistry::try_new().unwrap();
        for (extension, expected_language) in [
            ("rs", "rust"),
            ("ts", "typescript"),
            ("js", "typescript"),
            ("md", "markdown"),
            ("json", "json"),
            ("toml", "toml"),
        ] {
            assert_eq!(
                registry
                    .descriptor_for_extension(extension)
                    .map(|descriptor| descriptor.language.as_str()),
                Some(expected_language),
                "core code and its documentation and manifests remain admitted"
            );
        }

        let extractors = tracedecay_code_extraction::LanguageRegistry::new();
        let manifest = extractors
            .extractor_for_file("Cargo.toml")
            .expect("Lite must retain Rust's package-name authority")
            .extract_artifact("Cargo.toml", "[package]\nname = \"declared-crate\"\n");
        assert!(manifest.result.errors.is_empty());
        let package_name = manifest
            .result
            .nodes
            .iter()
            .find(|node| node.qualified_name == "Cargo.toml::package::name")
            .expect("the resolver consumes the extracted package.name symbol");
        assert_eq!(
            package_name.signature.as_deref(),
            Some("name = \"declared-crate\"")
        );
    }
}
