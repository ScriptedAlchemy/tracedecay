//! Aggregate facts derived from immutable sealed code-index generations.

use serde::{Deserialize, Serialize};

use super::{CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1};

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SourceCoverage {
    parsed: u64,
    error: u64,
    unsupported: u64,
}

unsafe extern "C" {
    fn td_add_sources(
        files: *const SourceCoverage,
        files_len: usize,
        total: *mut u64,
        total_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Checked aggregate facts derived from one immutable sealed generation.
///
/// The sealed evidence is their only source.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodeIndexGenerationStatisticsV1 {
    pub source_total_bytes: u64,
    pub symbol_count: u64,
    pub edge_count: u64,
    /// References the generic name resolver dropped for multiple matching definitions.
    /// Excludes module-specific resolution.
    pub ambiguous_name_drops: u64,
}

impl CodeIndexPublishedGenerationV1 {
    /// Return checked aggregate facts for this immutable generation.
    ///
    /// Each file's extraction coverage partitions the captured source bytes,
    /// including parsed, error, and unsupported spans. Blood checks every
    /// addition. Counting the sealed files keeps a census faithful to the
    /// generation and downstream telemetry off the removed SQL tables.
    pub fn generation_statistics(
        &self,
    ) -> Result<CodeIndexGenerationStatisticsV1, CodeIndexProductionErrorV1> {
        let _span = tracedecay_domain::telemetry::span("code_index.build.statistics");
        Ok(self.statistics.clone())
    }
}

impl CodeIndexGenerationStatisticsV1 {
    pub(super) fn from_generation_parts(
        files: &[std::sync::Arc<super::FileGenerationArtifactsV1>],
        symbol_count: usize,
        edge_count: usize,
        ambiguous_name_drops: u64,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        let mut source_total_bytes = 0;
        let mut batch = [SourceCoverage::default(); 64];
        for files in files.chunks(batch.len()) {
            for (row, file) in batch.iter_mut().zip(files) {
                let coverage = &file.extraction.coverage;
                *row = SourceCoverage {
                    parsed: coverage.parsed_bytes,
                    error: coverage.error_bytes,
                    unsupported: coverage.unsupported_bytes,
                };
            }
            // SAFETY: Blood borrows the initialized rows and the running total
            // for this call only.
            let (status, trap) = unsafe {
                let status =
                    td_add_sources(batch.as_ptr(), files.len(), &mut source_total_bytes, 1);
                (status, blood_last_trap_code())
            };
            let reason = match (status, trap) {
                (1, 0) => continue,
                (2, 0) => "generation file coverage byte total overflowed".to_owned(),
                (3, 0) => "generation source byte total overflowed".to_owned(),
                _ => format!("generation source total failed (status {status}, trap {trap})"),
            };
            return Err(CodeIndexProductionErrorV1::Contract(reason));
        }
        Ok(Self {
            source_total_bytes,
            symbol_count: symbol_count as u64,
            edge_count: edge_count as u64,
            ambiguous_name_drops,
        })
    }
}
