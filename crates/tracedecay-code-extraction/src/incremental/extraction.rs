use super::delta::{self, ExtractionDelta, RetainedRows};
use super::{
    ParseCompleteness, ParseError, ParseReport, ParseResetReason, ParseReuse, RetainedParseDocument,
};
use crate::LanguageExtractor;
use crate::extraction_artifact::ExtractionArtifactV1;
use crate::parsed_extraction::{
    ParsedExtractionArtifactV1, ParsedExtractionDisposition, ParsedExtractionResetReason,
    ParsedExtractionScope, ParsedTraversalMetrics, merge_changed_extraction,
};

impl RetainedParseDocument {
    /// Produce a complete graph and structured evidence artifact from the
    /// current retained tree. Incremental deltas replace every affected import
    /// statement's rows, including when deletion produces no replacement row.
    pub fn extract_canonical_artifact(
        &self,
        extractor: &dyn LanguageExtractor,
        report: &ParseReport,
        previous: Option<&ExtractionArtifactV1>,
    ) -> Result<ParsedExtractionArtifactV1, ParseError> {
        crate::observe::measure_extract_file(|| {
            self.extract_canonical_artifact_unmeasured(extractor, report, previous)
        })
    }

    fn extract_canonical_artifact_unmeasured(
        &self,
        extractor: &dyn LanguageExtractor,
        report: &ParseReport,
        previous: Option<&ExtractionArtifactV1>,
    ) -> Result<ParsedExtractionArtifactV1, ParseError> {
        if report.state_epoch != self.state_epoch {
            return Err(ParseError::StaleReport);
        }

        match report.reuse {
            ParseReuse::Initial => Ok(self.full_artifact(extractor, None)),
            ParseReuse::Reset { reason } => {
                Ok(self.full_artifact(extractor, Some(parse_reset_reason(reason))))
            }
            ParseReuse::Noop => match previous {
                Some(previous) => Ok(ParsedExtractionArtifactV1::complete(
                    previous.clone(),
                    ParsedExtractionScope::ChangedRegions(&[]),
                    ParsedTraversalMetrics::default(),
                )),
                None => Ok(self.full_artifact(
                    extractor,
                    Some(ParsedExtractionResetReason::MissingPriorExtraction),
                )),
            },
            ParseReuse::Incremental => {
                self.extract_incremental_artifact(extractor, report, previous)
            }
        }
    }

    fn extract_incremental_artifact(
        &self,
        extractor: &dyn LanguageExtractor,
        report: &ParseReport,
        previous: Option<&ExtractionArtifactV1>,
    ) -> Result<ParsedExtractionArtifactV1, ParseError> {
        if !matches!(report.completeness, ParseCompleteness::Complete) {
            return Ok(
                self.full_artifact(extractor, Some(ParsedExtractionResetReason::PartialParse))
            );
        }
        let Some(previous) = previous else {
            return Ok(self.full_artifact(
                extractor,
                Some(ParsedExtractionResetReason::MissingPriorExtraction),
            ));
        };
        let Some(edit) = report.source_edit else {
            return Ok(
                self.full_artifact(extractor, Some(ParsedExtractionResetReason::PartialParse))
            );
        };
        let old_lines = edit
            .old_end_position
            .row
            .saturating_sub(edit.start_position.row);
        let new_lines = edit
            .new_end_position
            .row
            .saturating_sub(edit.start_position.row);
        if old_lines != new_lines {
            return Ok(
                self.full_artifact(extractor, Some(ParsedExtractionResetReason::MultilineEdit))
            );
        }

        let delta = extractor.extract_parsed_artifact_prepared(
            self.identity.logical_path(),
            &self.source,
            self.parsed_source_text(),
            &self.tree,
            ParsedExtractionScope::ChangedRegions(&report.extraction_ranges),
        );
        if matches!(delta.disposition, ParsedExtractionDisposition::Reset { .. }) {
            return Ok(delta);
        }
        let metrics = delta.metrics;
        let merged = crate::observe::measure_emit(|| -> Result<_, ParseError> {
            Ok(
                match delta::plan(self.language_id(), previous, &delta.artifact, &edit)? {
                    ExtractionDelta::Merge(retained) => {
                        merge_changed_artifact(delta.artifact, &retained)
                            .ok_or(ParsedExtractionResetReason::ChangedRootIdentity)
                    }
                    ExtractionDelta::ChangedRoot => {
                        Err(ParsedExtractionResetReason::ChangedRootIdentity)
                    }
                    ExtractionDelta::ModuleBindingsChanged => {
                        Err(ParsedExtractionResetReason::ModuleBindingsChanged)
                    }
                },
            )
        })?;
        Ok(match merged {
            Ok(artifact) => ParsedExtractionArtifactV1::complete(
                artifact,
                ParsedExtractionScope::ChangedRegions(&report.extraction_ranges),
                metrics,
            ),
            Err(reason) => self.full_artifact(extractor, Some(reason)),
        })
    }

    fn full_artifact(
        &self,
        extractor: &dyn LanguageExtractor,
        reason: Option<ParsedExtractionResetReason>,
    ) -> ParsedExtractionArtifactV1 {
        let extracted = extractor.extract_parsed_artifact_prepared(
            self.identity.logical_path(),
            &self.source,
            self.parsed_source_text(),
            &self.tree,
            ParsedExtractionScope::FullDocument,
        );
        match reason {
            Some(reason) => {
                ParsedExtractionArtifactV1::reset(extracted.artifact, reason, self.source.len())
            }
            None => extracted,
        }
    }
}

fn parse_reset_reason(reason: ParseResetReason) -> ParsedExtractionResetReason {
    match reason {
        ParseResetReason::FullReplacement => ParsedExtractionResetReason::FullReplacement,
        ParseResetReason::LanguageChanged => ParsedExtractionResetReason::LanguageChanged,
    }
}

fn merge_changed_artifact(
    delta: ExtractionArtifactV1,
    retained: &RetainedRows<'_>,
) -> Option<ExtractionArtifactV1> {
    let previous = retained.previous;
    let result = merge_changed_extraction(&previous.result, delta.result, &retained.superseded)?;
    let mut imports = retained.imports();
    imports.extend(delta.imports);
    let mut callable_arities = retained.owned(&previous.callable_arities, |row| &row.node_id);
    callable_arities.extend(delta.callable_arities);
    let mut go_method_sets = retained.owned(&previous.go_method_sets, |row| &row.node_id);
    go_method_sets.extend(delta.go_method_sets);
    let mut artifact = ExtractionArtifactV1 {
        result,
        imports,
        schema_evidence: None,
        callable_arities,
        go_method_sets,
        // Extractors that emit these rows reset every changed-region request.
        typescript_types: delta.typescript_types,
    };
    artifact.canonicalize_order();
    Some(artifact)
}

#[cfg(all(test, any(feature = "medium-grammars", feature = "large-grammars")))]
mod tests {
    use tracedecay_domain::NodeKind;

    use super::*;
    use crate::incremental::edits::{extraction_ranges, minimal_edit};
    use crate::incremental::{ParseGrammar, ParseInputEdit, parse_fresh};
    use crate::{GoExtractor, PythonExtractor, RustExtractor, ts_provider};

    fn changed_regions(
        extractor: &dyn LanguageExtractor,
        key: &str,
        path: &str,
        before: &str,
        after: &str,
    ) -> (ExtractionArtifactV1, ExtractionArtifactV1, ParseInputEdit) {
        let edit = minimal_edit(before, after).unwrap();
        let grammar = ParseGrammar::new(key, ts_provider::try_grammar(key).unwrap());
        let tree = parse_fresh(grammar, key, after).unwrap();
        let ranges = extraction_ranges(&tree, after.len(), &edit, &[]).unwrap();
        let changed = extractor.extract_parsed_artifact_prepared(
            path,
            after,
            after,
            &tree,
            ParsedExtractionScope::ChangedRegions(&ranges),
        );
        let previous = extractor.extract_artifact(path, before);
        (previous, changed.artifact, edit)
    }

    #[test]
    fn merged_imports_match_a_cold_extraction_around_the_edit() {
        let before = "use std::io;\nfn a() -> u32 { 1 }\nuse std::fmt::{Debug, Display};\n";
        let after = before.replace("{ 1 }", "{ 1234 }");
        let path = "src/lib.rs";
        let (previous, changed, edit) =
            changed_regions(&RustExtractor, "rust", path, before, &after);
        assert!(changed.imports.is_empty());

        let plan = delta::plan("rust", &previous, &changed, &edit).unwrap();
        let ExtractionDelta::Merge(retained) = plan else {
            panic!("a function body edit must merge");
        };
        let merged = merge_changed_artifact(changed, &retained).unwrap();
        assert_eq!(merged.imports.len(), 3);
        let cold = RustExtractor.extract_artifact(path, &after);
        assert_eq!(merged.imports, cold.imports);
    }

    #[test]
    fn rebinding_edits_reset_without_a_mergeable_delta_and_body_edits_do_not() {
        let python = "import dep as b\ndef f(): return 1\n";
        let go = "package x\nimport b \"dep\"\nfunc F() { f() }\n";
        let cases: [(&dyn LanguageExtractor, _, _, _, _, _); 4] = [
            (&PythonExtractor, "python", python, "as b", "as a", true),
            (&PythonExtractor, "python", python, "1", "2", false),
            (&GoExtractor, "go", go, "import b", "import a", true),
            (&GoExtractor, "go", go, "f()", "g()", false),
        ];
        for (extractor, key, before, old, new, rebinds) in cases {
            let after = before.replacen(old, new, 1);
            let (previous, mut changed, edit) =
                changed_regions(extractor, key, "example", before, &after);
            // Without its file row the delta cannot merge, so only a decision
            // made ahead of the merge can still report the rebinding.
            changed
                .result
                .nodes
                .retain(|node| node.kind != NodeKind::File);
            let plan = delta::plan(key, &previous, &changed, &edit).unwrap();
            if rebinds {
                assert!(
                    matches!(plan, ExtractionDelta::ModuleBindingsChanged),
                    "{key}"
                );
            } else {
                assert!(matches!(plan, ExtractionDelta::ChangedRoot), "{key}");
            }
        }
    }
}
