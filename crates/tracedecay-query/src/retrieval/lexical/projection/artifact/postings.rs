use std::collections::BTreeSet;

use tracedecay_code_index::production::CodeIndexExecutionControlV1;

use super::{ARTIFACT_DOCUMENT_SCRATCH_LIMIT_BYTES, CodeLexicalArtifactErrorV1, checkpoint};

pub(super) const NGRAM_NORMALIZED: i64 = 0;
pub(super) const NGRAM_RAW_OVERRIDE: i64 = 1;

const NGRAM_DOMAIN_SIZES: [usize; 3] = [1 << 8, 1 << 16, 1 << 24];
const NGRAM_BITMAP_WORDS: usize =
    (NGRAM_DOMAIN_SIZES[0] + NGRAM_DOMAIN_SIZES[1] + NGRAM_DOMAIN_SIZES[2]) / u32::BITS as usize;

/// A conservative pre-dedup n-gram scratch reservation for one document. The
/// calculation is arithmetic-only so a page can be refused before any n-gram
/// scratch allocation is attempted.
pub(super) fn document_ngram_scratch(
    text_len: usize,
) -> Result<(usize, usize), CodeLexicalArtifactErrorV1> {
    let window_count = (1..=text_len.min(3)).try_fold(0usize, |count, width| {
        count
            .checked_add(text_len.saturating_sub(width).saturating_add(1))
            .ok_or_else(|| {
                CodeLexicalArtifactErrorV1::Contract(
                    "lexical artifact n-gram scratch count overflowed".to_owned(),
                )
            })
    })?;
    let reservation_capacity = if window_count == 0 {
        0
    } else {
        window_count.checked_next_power_of_two().ok_or_else(|| {
            CodeLexicalArtifactErrorV1::Contract(
                "lexical artifact n-gram scratch capacity overflowed".to_owned(),
            )
        })?
    };
    let scratch_bytes = reservation_capacity
        .checked_mul(std::mem::size_of::<u32>())
        .ok_or_else(|| {
            CodeLexicalArtifactErrorV1::Contract(
                "lexical artifact n-gram scratch bytes overflowed".to_owned(),
            )
        })?;
    Ok((window_count, scratch_bytes))
}

/// Reserve the authorized pre-dedup n-gram scratch capacity, surfacing
/// allocation failure as a typed I/O error.
fn reserve_ngram_scratch(
    reservation_capacity: usize,
) -> Result<Vec<u32>, CodeLexicalArtifactErrorV1> {
    let mut scratch = Vec::new();
    scratch
        .try_reserve_exact(reservation_capacity)
        .map_err(|error| {
            CodeLexicalArtifactErrorV1::Io(format!(
                "bounded lexical n-gram scratch allocation failed: {error}"
            ))
        })?;
    Ok(scratch)
}

fn admitted_document_ngram_scratch(
    text_len: usize,
) -> Result<Vec<u32>, CodeLexicalArtifactErrorV1> {
    let (_, scratch_bytes) = document_ngram_scratch(text_len)?;
    if scratch_bytes > ARTIFACT_DOCUMENT_SCRATCH_LIMIT_BYTES {
        return Err(CodeLexicalArtifactErrorV1::Contract(format!(
            "one lexical document requires {scratch_bytes} bytes of n-gram scratch, exceeding the {}-byte bound",
            ARTIFACT_DOCUMENT_SCRATCH_LIMIT_BYTES
        )));
    }
    let reservation_capacity = scratch_bytes / std::mem::size_of::<u32>();
    let ngrams = reserve_ngram_scratch(reservation_capacity)?;
    let allocated_bytes = ngrams
        .capacity()
        .checked_mul(std::mem::size_of::<u32>())
        .ok_or_else(|| {
            CodeLexicalArtifactErrorV1::Contract(
                "allocated lexical n-gram scratch bytes overflowed".to_owned(),
            )
        })?;
    if allocated_bytes > scratch_bytes {
        return Err(CodeLexicalArtifactErrorV1::Unreserved(format!(
            "lexical n-gram allocator retained {allocated_bytes} bytes beyond the {scratch_bytes}-byte scratch authority"
        )));
    }
    Ok(ngrams)
}

/// Canonical bounded value projection for out-of-transaction preparation.
pub(super) fn document_ngrams(
    bytes: &[u8],
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Vec<u32>, CodeLexicalArtifactErrorV1> {
    let mut ngrams = admitted_document_ngram_scratch(bytes.len())?;
    // A large document repeats many windows. The finite byte domains can
    // deduplicate them while scanning, without sorting the full population.
    // Both the bitmap and its worst-case unique output must fit the existing
    // scratch reservation; shorter documents keep the sparse sort below.
    let bitmap_and_output = NGRAM_DOMAIN_SIZES.iter().enumerate().try_fold(
        NGRAM_BITMAP_WORDS,
        |slots, (offset, domain)| {
            slots.checked_add(bytes.len().saturating_sub(offset).min(*domain))
        },
    );
    if let Some(slots) = bitmap_and_output.filter(|slots| *slots <= ngrams.capacity()) {
        checkpoint(control)?;
        ngrams.resize(slots, 0);
        return dense_document_ngrams(bytes, ngrams, control);
    }
    let mut observed = 0usize;
    for width in 1..=bytes.len().min(3) {
        for window in bytes.windows(width) {
            if observed.is_multiple_of(4_096) {
                checkpoint(control)?;
            }
            ngrams.push(super::super::pack_byte_ngram(window));
            observed = observed.checked_add(1).ok_or_else(|| {
                CodeLexicalArtifactErrorV1::Contract(
                    "lexical artifact n-gram work count overflowed".to_owned(),
                )
            })?;
        }
    }
    ngrams.sort_unstable();
    ngrams.dedup();
    Ok(ngrams)
}

/// The bitmap and output are disjoint regions of one admitted allocation.
/// Enumerating set bits in domain order preserves the canonical numeric key
/// order. Output writes are bounded by the preflighted unique-key maximum;
/// no insertion can grow the vector.
fn dense_document_ngrams(
    bytes: &[u8],
    mut scratch: Vec<u32>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Vec<u32>, CodeLexicalArtifactErrorV1> {
    let (bitmap, output) = scratch.split_at_mut(NGRAM_BITMAP_WORDS);
    let mut domain_start = 0;
    let mut observed = 0usize;
    for (offset, domain) in NGRAM_DOMAIN_SIZES.iter().enumerate() {
        for window in bytes.windows(offset + 1) {
            if observed.is_multiple_of(4_096) {
                checkpoint(control)?;
            }
            let value = (super::super::pack_byte_ngram(window) & 0x00ff_ffff) as usize;
            bitmap[domain_start + value / u32::BITS as usize] |= 1 << (value % u32::BITS as usize);
            observed += 1;
        }
        domain_start += domain / u32::BITS as usize;
    }

    let mut output = output.iter_mut();
    let mut written = 0;
    domain_start = 0;
    for (offset, domain) in NGRAM_DOMAIN_SIZES.iter().enumerate() {
        let domain_words = domain / u32::BITS as usize;
        for (index, word) in bitmap[domain_start..domain_start + domain_words]
            .iter()
            .enumerate()
        {
            // At most 4,096 keys lie in 128 words, including dense binary
            // input; empty bitmap runs also observe cancellation promptly.
            if index.is_multiple_of(128) {
                checkpoint(control)?;
            }
            let mut remaining = *word;
            while remaining != 0 {
                let key = ((offset as u32 + 1) << 24)
                    | (index as u32 * u32::BITS + remaining.trailing_zeros());
                *output.next().ok_or_else(|| {
                    CodeLexicalArtifactErrorV1::Unreserved(
                        "lexical n-gram bitmap exceeded its admitted output capacity".to_owned(),
                    )
                })? = key;
                written += 1;
                remaining &= remaining - 1;
            }
        }
        domain_start += domain_words;
    }
    scratch.copy_within(NGRAM_BITMAP_WORDS..NGRAM_BITMAP_WORDS + written, 0);
    scratch.truncate(written);
    Ok(scratch)
}

/// Only windows touching an ASCII uppercase byte need a raw override.
/// Enumerating those windows directly avoids packing and sorting the much
/// larger lowercase-only population in generated source. Adjacent uppercase
/// bytes may share a window; `next_start` admits that window just once.
pub(super) fn raw_override_document_ngrams(
    bytes: &[u8],
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Vec<u32>, CodeLexicalArtifactErrorV1> {
    let mut ngrams = admitted_document_ngram_scratch(bytes.len())?;
    for width in 1..=bytes.len().min(3) {
        let mut next_start = 0;
        for (offset, byte) in bytes.iter().enumerate() {
            if offset.is_multiple_of(4_096) {
                checkpoint(control)?;
            }
            if !byte.is_ascii_uppercase() {
                continue;
            }
            let first = offset.saturating_sub(width - 1).max(next_start);
            let last = offset.min(bytes.len() - width);
            for start in first..=last {
                ngrams.push(super::super::pack_byte_ngram(&bytes[start..start + width]));
            }
            next_start = last + 1;
        }
    }
    ngrams.sort_unstable();
    ngrams.dedup();
    Ok(ngrams)
}

pub(super) fn query_ngrams(bytes: &[u8]) -> BTreeSet<u32> {
    super::super::packed_query_ngrams(bytes)
}

/// Whether a packed n-gram needs the case-preserving kind. Normalized text is
/// the ASCII-lowercased raw text at the same byte offsets, so a raw window
/// without an ASCII uppercase byte is already the normalized window there.
pub(super) fn ngram_is_case_sensitive(ngram: u32) -> bool {
    let width = ngram >> 24;
    (0..width).any(|index| ((ngram >> (index * 8)) as u8).is_ascii_uppercase())
}

/// The kind that holds each query n-gram for a case-sensitive raw match, or
/// `None` when every window is case-insensitive and the normalized query
/// already admits every raw match.
pub(super) fn raw_override_query_ngrams(bytes: &[u8]) -> Option<Vec<(i64, u32)>> {
    let keys = query_ngrams(bytes)
        .into_iter()
        .map(|ngram| {
            let kind = if ngram_is_case_sensitive(ngram) {
                NGRAM_RAW_OVERRIDE
            } else {
                NGRAM_NORMALIZED
            };
            (kind, ngram)
        })
        .collect::<Vec<_>>();
    keys.iter()
        .any(|(kind, _)| *kind == NGRAM_RAW_OVERRIDE)
        .then_some(keys)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tracedecay_code_index::production::{CodeIndexExecutionControlV1, CodeIndexInterruptionV1};

    use super::{
        CodeLexicalArtifactErrorV1, document_ngram_scratch, document_ngrams,
        ngram_is_case_sensitive, raw_override_document_ngrams, reserve_ngram_scratch,
    };

    struct ActiveControl;

    impl CodeIndexExecutionControlV1 for ActiveControl {
        fn is_cancelled(&self) -> bool {
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    #[test]
    fn raw_override_windows_match_the_canonical_case_sensitive_projection() {
        let binary = (0..=u8::MAX).collect::<Vec<_>>();
        for bytes in [
            &b""[..],
            &b"A"[..],
            &b"aA"[..],
            &b"Aa"[..],
            &b"AAAaABaaaZ"[..],
            &b"lowercase only: no raw overrides"[..],
            "A\u{00e9}\u{1f600}B\u{00c9}c".as_bytes(),
            binary.as_slice(),
        ] {
            let expected = document_ngrams(bytes, &ActiveControl)
                .expect("canonical windows")
                .into_iter()
                .filter(|ngram| ngram_is_case_sensitive(*ngram))
                .collect::<Vec<_>>();
            assert_eq!(
                raw_override_document_ngrams(bytes, &ActiveControl).expect("raw overrides"),
                expected,
                "raw matching must preserve every byte window at uppercase boundaries"
            );
        }
    }

    struct CancelAfterChecks {
        permitted: usize,
        observed: AtomicUsize,
    }

    impl CodeIndexExecutionControlV1 for CancelAfterChecks {
        fn is_cancelled(&self) -> bool {
            self.observed.fetch_add(1, Ordering::Relaxed) >= self.permitted
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    #[test]
    fn raw_override_scans_observe_cancellation_without_matching_windows() {
        let control = CancelAfterChecks {
            permitted: 1,
            observed: AtomicUsize::new(0),
        };
        assert!(matches!(
            raw_override_document_ngrams(&vec![b'a'; 8_192], &control),
            Err(CodeLexicalArtifactErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ));
    }

    #[test]
    fn large_document_ngrams_preserve_every_byte_window_within_scratch() {
        let binary = (0..=u8::MAX).collect::<Vec<_>>();
        let mut varied = vec![0; 200_000];
        let mut state = 1_u32;
        for byte in &mut varied {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            *byte = (state >> 24) as u8;
        }
        for bytes in [
            b"repeated lowercase source and UPPERCASE boundaries\0".repeat(4_000),
            binary.repeat(800),
            "A\u{00e9}\u{1f600}B\u{00c9}c".repeat(20_000).into_bytes(),
            varied,
        ] {
            let expected = (1..=3)
                .flat_map(|width| {
                    bytes
                        .windows(width)
                        .map(super::super::super::pack_byte_ngram)
                })
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>();
            let actual = document_ngrams(&bytes, &ActiveControl).expect("bounded byte windows");
            assert_eq!(actual, expected);
            let (_, scratch_bytes) = document_ngram_scratch(bytes.len()).expect("scratch charge");
            assert!(actual.capacity() * std::mem::size_of::<u32>() <= scratch_bytes);
        }
    }

    #[test]
    fn large_document_ngrams_observe_cancellation() {
        let bytes = vec![b'a'; 200_000];
        let (windows, _) = document_ngram_scratch(bytes.len()).expect("scratch charge");
        // Refuse both during input scanning and after every input window has
        // been admitted, while the sparse result traverses the dense domain.
        for permitted in [2, 1 + windows.div_ceil(4_096)] {
            let control = CancelAfterChecks {
                permitted,
                observed: AtomicUsize::new(0),
            };
            assert!(matches!(
                document_ngrams(&bytes, &control),
                Err(CodeLexicalArtifactErrorV1::Interrupted(
                    CodeIndexInterruptionV1::Cancelled
                ))
            ));
        }
    }

    // Temporary same-process diagnostic; remove before this branch is merged.
    #[test]
    fn temporary_paired_document_ngram_costs() {
        use std::hint::black_box;
        use std::time::Instant;

        // Exact pre-change algorithm, with the same admission and checkpoints.
        fn original_document_ngrams(
            bytes: &[u8],
            control: &dyn CodeIndexExecutionControlV1,
        ) -> Result<Vec<u32>, CodeLexicalArtifactErrorV1> {
            let mut ngrams = super::admitted_document_ngram_scratch(bytes.len())?;
            let mut observed = 0usize;
            for width in 1..=bytes.len().min(3) {
                for window in bytes.windows(width) {
                    if observed.is_multiple_of(4_096) {
                        super::checkpoint(control)?;
                    }
                    ngrams.push(super::super::super::pack_byte_ngram(window));
                    observed = observed.checked_add(1).ok_or_else(|| {
                        CodeLexicalArtifactErrorV1::Contract(
                            "lexical artifact n-gram work count overflowed".to_owned(),
                        )
                    })?;
                }
            }
            ngrams.sort_unstable();
            ngrams.dedup();
            Ok(ngrams)
        }

        // The three generated inputs match the MCP exact-import fixture's
        // generator, then receive its ASCII-normalized search projection.
        fn validator(plugin: &str, definitions: usize) -> Vec<u8> {
            let properties = [
                "version",
                "requiredVersion",
                "strictVersion",
                "singleton",
                "eager",
                "shareScope",
                "shareKey",
                "import",
                "local",
                "usage",
                "surface",
                "patch",
                "safety",
                "review",
                "summarize",
                "locate",
                "dependency",
                "dependencyType",
                "packageName",
                "runtime",
            ];
            let mut source = String::from(
                "/*\n * This file was automatically generated.\n * DO NOT MODIFY BY HAND.\n * Run `yarn special-lint-fix` to update\n */\n\"use strict\";",
            );
            source.push_str(&format!(
                "export const validate={plugin}Check;export default {plugin}Check;const schema={{definitions:{{}}}};"
            ));
            source.push_str(&format!(
                "function {plugin}Check(t,{{instancePath:e=\"\",parentData:n,parentDataProperty:s,rootData:o=t}}={{}}){{let r=null,a=0;"
            ));
            for definition in 0..definitions {
                for (offset, property) in properties.iter().enumerate() {
                    let ordinal = definition * properties.len() + offset;
                    source.push_str(&format!(
                        "if(void 0!==t.{property}){{let i=t.{property};const l=a;if(\"string\"!=typeof i){{const t={{params:{{type:\"string\"}},keyword:\"type\",instancePath:e+\"/{property}\",schemaPath:\"#/definitions/{plugin}{definition}/properties/{property}\",message:\"{property} must be a string ({ordinal})\"}};null===r?r=[t]:r.push(t);a++}}if(l===a&&i.length<1){{const t={{params:{{}},keyword:\"minLength\",instancePath:e+\"/{property}\",message:\"{property} must not be empty ({ordinal})\"}};null===r?r=[t]:r.push(t);a++}}}}"
                    ));
                }
            }
            source.push_str(&format!("return {plugin}Check.errors=r,0===a}}\n"));
            source.make_ascii_lowercase();
            source.into_bytes()
        }

        let binary = (0..=u8::MAX).collect::<Vec<_>>();
        let mut varied = vec![0; 200_000];
        let mut state = 1_u32;
        for byte in &mut varied {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            *byte = (state >> 24) as u8;
        }
        let fixtures = [
            (
                "repeated",
                b"repeated lowercase source and UPPERCASE boundaries\0".repeat(4_000),
            ),
            ("all_bytes", binary.repeat(800)),
            (
                "utf8",
                "A\u{00e9}\u{1f600}B\u{00c9}c".repeat(20_000).into_bytes(),
            ),
            ("varied", varied),
            (
                "ModuleFederationPlugin",
                validator("ModuleFederationPlugin", 60),
            ),
            ("ContainerPlugin", validator("ContainerPlugin", 80)),
            ("SharePlugin", validator("SharePlugin", 100)),
        ];
        type Generate = fn(
            &[u8],
            &dyn CodeIndexExecutionControlV1,
        ) -> Result<Vec<u32>, CodeLexicalArtifactErrorV1>;
        for (name, bytes) in fixtures {
            let (_, scratch_bytes) = document_ngram_scratch(bytes.len()).expect("scratch");
            let mut expected = original_document_ngrams(&bytes, &ActiveControl).expect("old keys");
            expected.shrink_to_fit();
            assert_eq!(
                document_ngrams(&bytes, &ActiveControl).expect("dense keys"),
                expected
            );
            let mut old_samples = Vec::new();
            let mut dense_samples = Vec::new();
            for iteration in 0_usize..8 {
                let order = if iteration.is_multiple_of(2) {
                    [0, 1]
                } else {
                    [1, 0]
                };
                let mut elapsed = [0_u128; 2];
                for algorithm in order {
                    let generate: Generate = if algorithm == 0 {
                        original_document_ngrams
                    } else {
                        document_ngrams
                    };
                    let started = Instant::now();
                    let actual = generate(black_box(&bytes), black_box(&ActiveControl))
                        .expect("paired n-gram generation");
                    elapsed[algorithm] = started.elapsed().as_nanos();
                    // Parity, retained capacity, and deallocation stay outside
                    // the measured interval for both algorithms.
                    assert_eq!(actual, expected);
                    assert!(actual.capacity() * std::mem::size_of::<u32>() <= scratch_bytes);
                }
                old_samples.push(elapsed[0]);
                dense_samples.push(elapsed[1]);
                println!(
                    "ngram_pair fixture={name} bytes={} scratch={scratch_bytes} round={iteration} first={} old_ns={} dense_ns={}",
                    bytes.len(),
                    order[0],
                    elapsed[0],
                    elapsed[1],
                );
            }
            old_samples.sort_unstable();
            dense_samples.sort_unstable();
            println!(
                "ngram_pair_summary fixture={name} bytes={} rounds=8 old_middle_ns={:?} dense_middle_ns={:?}",
                bytes.len(),
                &old_samples[3..5],
                &dense_samples[3..5],
            );
        }
    }

    #[test]
    fn ngram_scratch_charge_covers_real_reservations() {
        for (text_len, expected_windows, expected_capacity) in [
            (0usize, 0usize, 0usize),
            (1, 1, 1),
            (3, 6, 8),
            (64, 189, 256),
            (4_096, 12_285, 16_384),
            (100_000, 299_997, 524_288),
        ] {
            let (window_count, scratch_bytes) =
                document_ngram_scratch(text_len).expect("scratch charge");
            assert_eq!(
                window_count, expected_windows,
                "the window count must remain exact"
            );
            assert_eq!(
                scratch_bytes,
                expected_capacity * std::mem::size_of::<u32>(),
                "the allocation-free preflight must charge the conservative reservation"
            );
            let scratch = reserve_ngram_scratch(expected_capacity).expect("scratch reservation");
            let allocated_bytes = scratch.capacity() * std::mem::size_of::<u32>();
            assert!(
                scratch_bytes >= allocated_bytes,
                "the preflight charge must cover the real reservation capacity"
            );
            assert!(scratch.capacity() >= window_count);
        }
    }
}
