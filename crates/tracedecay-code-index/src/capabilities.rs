//! Capability-manifest emission port: the mandatory base capability manifest
//! pins code generation, chunk schema/chunker and language-descriptor
//! revisions, available grains and exact-term fields, supported languages,
//! graph edge-authority classes, source coverage,
//! exclusions, partial states, and manifest digest.

use serde::Serialize;
use thiserror::Error;
use tracedecay_domain::{
    ChunkerRevision, CodeGenerationId, CodeGenerationManifestV1, CodeGenerationSourceCommitmentsV1,
    CodeIndexCapabilityManifestV1, CodeSearchChunkGrainV1, CoverageSummaryV1, DomainError,
    EdgeAuthorityV1, ExactTechnicalTermKindV1, ExtractorRevision, GrammarRevision,
    LanguageDescriptorV1, LanguageId, LanguageRegistryRevision, ManifestDigest, canonical_sha256,
};

use super::languages::LanguageRegistry;

/// Capability-emission failures.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CapabilityEmissionErrorV1 {
    #[error("the generation manifest is not sealed")]
    GenerationNotSealed,
    #[error("the generation manifest mixes snapshots or generations")]
    MixedGeneration,
    #[error("contract violation: {0}")]
    Contract(String),
}

/// Domain separator for the generation seal's expected digest. The seal is
/// computed over every generation field except the seal itself.
pub const GENERATION_SEAL_SEPARATOR: &str = "tracedecay.code-generation-seal.v1";

/// The chunk schema revision pinned by this implementation.
pub const CHUNK_SCHEMA_REVISION_V1: &str = "code-search-chunk.v1";

/// The exact-term kinds the query chunker emits, in codec ordinal order.
pub const BASE_EXACT_TERM_KINDS: &[ExactTechnicalTermKindV1] =
    ExactTechnicalTermKindV1::ORDER.as_slice();

/// The edge-authority classes query tree-sitter extraction declares: edges
/// derived purely from syntax are `SyntaxExact`; unresolved constructs are
/// `UnknownUnsupported` evidence, never upgraded.
pub const BASE_EDGE_AUTHORITY_CLASSES: &[EdgeAuthorityV1] = &[
    EdgeAuthorityV1::SyntaxExact,
    EdgeAuthorityV1::UnknownUnsupported,
];

#[derive(Serialize)]
struct SealPayload<'a> {
    separator: &'static str,
    generation_id: &'a CodeGenerationId,
    snapshot_digest: &'a ManifestDigest,
    invalidation_digest: &'a ManifestDigest,
    registry_revision: &'a LanguageRegistryRevision,
    grammar_revisions: &'a [(LanguageId, GrammarRevision)],
    extractor_revisions: &'a [(LanguageId, ExtractorRevision)],
    chunker_revision: &'a ChunkerRevision,
    parent_generation: &'a Option<CodeGenerationId>,
    source_commitments: &'a Option<CodeGenerationSourceCommitmentsV1>,
}

/// The canonical expected digest a generation planner must seal before handing
/// rows and the expected digest to the store publication port. The emitter
/// verifies this digest before emitting capabilities for the generation.
pub fn expected_seal_digest(
    generation: &CodeGenerationManifestV1,
) -> Result<ManifestDigest, DomainError> {
    canonical_sha256(&SealPayload {
        separator: GENERATION_SEAL_SEPARATOR,
        generation_id: &generation.generation_id,
        snapshot_digest: &generation.snapshot_digest,
        invalidation_digest: &generation.invalidation_digest,
        registry_revision: &generation.registry_revision,
        grammar_revisions: &generation.grammar_revisions,
        extractor_revisions: &generation.extractor_revisions,
        chunker_revision: &generation.chunker_revision,
        parent_generation: &generation.parent_generation,
        source_commitments: &generation.source_commitments,
    })
}

/// Recompute the canonical digest of one base capability manifest (the
/// digest field itself is excluded from the hashed bytes; the digest
/// algorithm and domain separator are owned by the domain contract).
pub fn capability_manifest_digest(
    manifest: &CodeIndexCapabilityManifestV1,
) -> Result<ManifestDigest, DomainError> {
    manifest.compute_digest()
}

/// The registry and coverage belong to the same snapshot as the generation.
pub struct BaseCapabilityEmitter<R: LanguageRegistry> {
    registry: R,
    source_coverage: CoverageSummaryV1,
}

unsafe extern "C" {
    fn td_language_capabilities(
        registry_matches: bool,
        count: usize,
        grammars: usize,
        extractors: usize,
        context: usize,
        read: unsafe extern "C" fn(usize, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct LanguagePins<'a> {
    generation: &'a CodeGenerationManifestV1,
    descriptors: &'a [&'a LanguageDescriptorV1],
}

unsafe extern "C" fn pin_facts(context: usize, index: usize) -> u32 {
    // SAFETY: the caller lends an immutable view for the synchronous traversal.
    let pins = unsafe { &*(context as *const LanguagePins<'_>) };
    let (Some(row), Some((grammar_id, grammar)), Some((extractor_id, extractor))) = (
        pins.descriptors.get(index),
        pins.generation.grammar_revisions.get(index),
        pins.generation.extractor_revisions.get(index),
    ) else {
        return u32::MAX;
    };
    u32::from(grammar_id == &row.language)
        | (u32::from(grammar == &row.grammar_revision) << 1)
        | (u32::from(extractor_id == &row.language) << 2)
        | (u32::from(extractor == &row.extractor_revision) << 3)
        | (u32::from(row.stable_member_spans) << 4)
}

fn member_capability(
    generation: &CodeGenerationManifestV1,
    registry_revision: LanguageRegistryRevision,
    descriptors: &[&LanguageDescriptorV1],
) -> Result<bool, CapabilityEmissionErrorV1> {
    let pins = LanguagePins {
        generation,
        descriptors,
    };
    // SAFETY: Blood borrows the pins and callback only for this call.
    let (status, trap) = unsafe {
        let status = td_language_capabilities(
            generation.registry_revision == registry_revision,
            descriptors.len(),
            generation.grammar_revisions.len(),
            generation.extractor_revisions.len(),
            std::ptr::from_ref(&pins) as usize,
            pin_facts,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Err(CapabilityEmissionErrorV1::MixedGeneration),
        (2, 0) => Ok(false),
        (3, 0) => Ok(true),
        _ => Err(CapabilityEmissionErrorV1::Contract(format!(
            "Blood language capability check failed (status {status}, trap {trap})"
        ))),
    }
}

/// Whether a sealed generation carries exactly the registry, grammar, and
/// extractor revisions supplied by its snapshot-scoped language registry.
///
/// Callers must supply the registry narrowed to the languages present in the
/// generation's snapshot. An unavailable current descriptor must therefore be
/// rejected while constructing that registry rather than omitted here.
pub fn generation_language_revisions_match<R: LanguageRegistry>(
    generation: &CodeGenerationManifestV1,
    registry: &R,
) -> Result<bool, CapabilityEmissionErrorV1> {
    match member_capability(
        generation,
        registry.registry_revision(),
        &registry.descriptors(),
    ) {
        Ok(_) => Ok(true),
        Err(CapabilityEmissionErrorV1::MixedGeneration) => Ok(false),
        Err(error) => Err(error),
    }
}

impl<R: LanguageRegistry> BaseCapabilityEmitter<R> {
    pub fn new(registry: R, source_coverage: CoverageSummaryV1) -> Self {
        Self {
            registry,
            source_coverage,
        }
    }

    /// Emit the base capability manifest for one sealed generation.
    pub fn emit(
        &self,
        generation: &CodeGenerationManifestV1,
    ) -> Result<CodeIndexCapabilityManifestV1, CapabilityEmissionErrorV1> {
        match generation.validate() {
            Ok(()) => {}
            Err(DomainError::SelfSupersession) => {
                return Err(CapabilityEmissionErrorV1::MixedGeneration);
            }
            Err(error) => {
                return Err(CapabilityEmissionErrorV1::Contract(error.to_string()));
            }
        }
        let expected = expected_seal_digest(generation)
            .map_err(|error| CapabilityEmissionErrorV1::Contract(error.to_string()))?;
        if generation.seal.expected_digest != expected {
            return Err(CapabilityEmissionErrorV1::GenerationNotSealed);
        }

        let descriptors = self.registry.descriptors();
        let admit_members =
            member_capability(generation, self.registry.registry_revision(), &descriptors)?;
        let (supported_languages, language_descriptor_revisions) = descriptors
            .into_iter()
            .map(|row| (row.language.clone(), row.descriptor_revision.clone()))
            .unzip();
        let available_grains = CodeSearchChunkGrainV1::ORDER
            .into_iter()
            .filter(|grain| *grain != CodeSearchChunkGrainV1::SymbolMember || admit_members)
            .collect();

        // Stage the manifest with the generation seal as a placeholder
        // digest, then replace it with the canonical manifest digest (the
        // digest field is excluded from the hashed bytes).
        let mut manifest = CodeIndexCapabilityManifestV1 {
            generation_id: generation.generation_id.clone(),
            chunk_schema_revision: CHUNK_SCHEMA_REVISION_V1.to_owned(),
            chunker_revision: generation.chunker_revision.clone(),
            language_descriptor_revisions,
            available_grains,
            exact_term_kinds: BASE_EXACT_TERM_KINDS.to_vec(),
            supported_languages,
            edge_authority_classes: BASE_EDGE_AUTHORITY_CLASSES.to_vec(),
            source_coverage: self.source_coverage,
            manifest_digest: generation.seal.expected_digest.clone(),
        };
        manifest.manifest_digest = capability_manifest_digest(&manifest)
            .map_err(|error| CapabilityEmissionErrorV1::Contract(error.to_string()))?;
        manifest
            .validate()
            .map_err(|error| CapabilityEmissionErrorV1::Contract(error.to_string()))?;
        Ok(manifest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_domain::{GenerationSealV1, UtcMicros};

    use crate::languages::StaticLanguageRegistry;

    use tracedecay_domain::test_fixtures::digest;

    fn generation_manifest(registry: &StaticLanguageRegistry) -> CodeGenerationManifestV1 {
        let grammar_revisions = registry
            .descriptors()
            .iter()
            .map(|descriptor| {
                (
                    descriptor.language.clone(),
                    descriptor.grammar_revision.clone(),
                )
            })
            .collect();
        let extractor_revisions = registry
            .descriptors()
            .iter()
            .map(|descriptor| {
                (
                    descriptor.language.clone(),
                    descriptor.extractor_revision.clone(),
                )
            })
            .collect();
        let mut manifest = CodeGenerationManifestV1 {
            project_id: tracedecay_domain::ProjectId::new("project.fixture").expect("valid id"),
            generation_id: CodeGenerationId::new(format!(
                "generation.v1.aaaaaaaa.00000001.{}",
                "c".repeat(64)
            ))
            .expect("valid id"),
            snapshot_digest: digest('a'),
            invalidation_digest: digest('c'),
            registry_revision: registry.registry_revision(),
            grammar_revisions,
            extractor_revisions,
            chunker_revision: ChunkerRevision::new("chunker.v1").expect("valid id"),
            parent_generation: None,
            source_commitments: None,
            seal: GenerationSealV1 {
                expected_digest: digest('b'),
                sealed_at: UtcMicros(1_000_000),
                planner: tracedecay_domain::ComponentVersion::new("planner.v1").expect("valid id"),
            },
        };
        manifest.seal.expected_digest =
            expected_seal_digest(&manifest).expect("seal digest computes");
        manifest
    }

    fn coverage() -> CoverageSummaryV1 {
        CoverageSummaryV1 {
            files_eligible: 10,
            files_excluded: 1,
            files_partial: 2,
            files_unsupported: 1,
            ranges_excluded: 3,
            ranges_unsupported: 2,
        }
    }

    fn emitter() -> BaseCapabilityEmitter<StaticLanguageRegistry> {
        BaseCapabilityEmitter::new(StaticLanguageRegistry::try_new().unwrap(), coverage())
    }

    #[test]
    fn capabilities_follow_snapshot_spans_and_reject_resealed_stale_pins() {
        let compiled = StaticLanguageRegistry::try_new().unwrap();
        let mut rust = compiled.descriptor_for_extension("rs").unwrap().clone();
        for stable in [false, true] {
            rust.stable_member_spans = stable;
            let registry =
                StaticLanguageRegistry::try_from_descriptors(vec![rust.clone()]).unwrap();
            let generation = generation_manifest(&registry);
            let emitter = BaseCapabilityEmitter::new(registry, coverage());
            assert!(generation_language_revisions_match(&generation, &emitter.registry).unwrap());
            let manifest = emitter.emit(&generation).unwrap();
            assert_eq!(
                manifest
                    .available_grains
                    .contains(&CodeSearchChunkGrainV1::SymbolMember),
                stable
            );
            assert_eq!(
                manifest.supported_languages,
                std::slice::from_ref(&rust.language)
            );
            let mut stale_grammar = generation.clone();
            stale_grammar.grammar_revisions[0].1 =
                GrammarRevision::new("grammar.rust.v99").unwrap();
            let mut stale_extractor = generation;
            stale_extractor.extractor_revisions[0].1 =
                ExtractorRevision::new("extractor.rust.v99").unwrap();
            for mut stale in [stale_grammar, stale_extractor] {
                stale.seal.expected_digest = expected_seal_digest(&stale).unwrap();
                assert!(!generation_language_revisions_match(&stale, &emitter.registry).unwrap());
                assert_eq!(
                    emitter.emit(&stale),
                    Err(CapabilityEmissionErrorV1::MixedGeneration)
                );
            }
        }
    }

    #[test]
    fn emit_rejects_unsealed_and_mixed_generations() {
        let mut unsealed = generation_manifest(&StaticLanguageRegistry::try_new().unwrap());
        unsealed.seal.expected_digest = digest('f');
        assert_eq!(
            emitter().emit(&unsealed),
            Err(CapabilityEmissionErrorV1::GenerationNotSealed)
        );

        let mut mixed = generation_manifest(&StaticLanguageRegistry::try_new().unwrap());
        mixed.parent_generation = Some(mixed.generation_id.clone());
        // Recompute the seal so only self-supersession is wrong.
        mixed.seal.expected_digest = expected_seal_digest(&mixed).expect("seal");
        assert_eq!(
            emitter().emit(&mixed),
            Err(CapabilityEmissionErrorV1::MixedGeneration)
        );
    }
}
