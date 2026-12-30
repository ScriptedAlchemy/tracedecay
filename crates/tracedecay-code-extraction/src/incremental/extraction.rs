use super::delta::{self, ExtractionStep};
use super::{ParseChangedRange, ParseError, ParseInputEdit, ParseReport, RetainedParseDocument};
use crate::LanguageExtractor;
use crate::extraction_artifact::ExtractionArtifactV1;
use crate::parsed_extraction::{
    ParsedExtractionArtifactV1, ParsedExtractionDisposition, ParsedExtractionResetReason,
    ParsedExtractionScope, ParsedTraversalMetrics,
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

        let step = delta::step(report, previous.is_some())?;
        match (step, previous, report.applied_edit) {
            (ExtractionStep::Full, _, _) => Ok(self.full_artifact(extractor)),
            (ExtractionStep::Reset(reason), _, _) => Ok(self.reset_artifact(extractor, reason)),
            (ExtractionStep::Retain, Some(previous), _) => Ok(ParsedExtractionArtifactV1 {
                artifact: previous.clone(),
                disposition: ParsedExtractionDisposition::ChangedRegions,
                metrics: ParsedTraversalMetrics::default(),
            }),
            (ExtractionStep::ChangedRegions, Some(previous), Some(edit)) => {
                self.changed_artifact(extractor, &report.extraction_ranges, previous, &edit)
            }
            // Blood selected prior rows or an edit that this report lacks.
            _ => Err(ParseError::ExtractionDeltaFailed { status: 0, trap: 0 }),
        }
    }

    fn changed_artifact(
        &self,
        extractor: &dyn LanguageExtractor,
        ranges: &[ParseChangedRange],
        previous: &ExtractionArtifactV1,
        edit: &ParseInputEdit,
    ) -> Result<ParsedExtractionArtifactV1, ParseError> {
        let delta = self.extract(extractor, ParsedExtractionScope::ChangedRegions(ranges));
        if matches!(delta.disposition, ParsedExtractionDisposition::Reset { .. }) {
            return Ok(delta);
        }
        let merged = crate::observe::measure_emit(|| {
            delta::plan(self.language_id(), previous, &delta.artifact, edit)
                .map(|plan| plan.map(|retained| retained.merge(delta.artifact)))
        })?;
        Ok(match merged {
            Ok(artifact) => ParsedExtractionArtifactV1 {
                artifact,
                disposition: ParsedExtractionDisposition::ChangedRegions,
                metrics: delta.metrics,
            },
            Err(reason) => self.reset_artifact(extractor, reason),
        })
    }

    fn full_artifact(&self, extractor: &dyn LanguageExtractor) -> ParsedExtractionArtifactV1 {
        self.extract(extractor, ParsedExtractionScope::FullDocument)
    }

    /// The extractor already returned canonical rows. Only the reported reason
    /// and cost differ from a first extraction.
    fn reset_artifact(
        &self,
        extractor: &dyn LanguageExtractor,
        reason: ParsedExtractionResetReason,
    ) -> ParsedExtractionArtifactV1 {
        ParsedExtractionArtifactV1 {
            disposition: ParsedExtractionDisposition::Reset { reason },
            metrics: ParsedTraversalMetrics {
                visited_top_level_nodes: 0,
                visited_bytes: self.source.len(),
            },
            ..self.full_artifact(extractor)
        }
    }

    fn extract(
        &self,
        extractor: &dyn LanguageExtractor,
        scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1 {
        extractor.extract_parsed_artifact_prepared(
            self.identity.logical_path(),
            &self.source,
            self.parsed_source_text(),
            &self.tree,
            scope,
        )
    }
}

#[cfg(all(test, any(feature = "medium-grammars", feature = "large-grammars")))]
mod tests {
    use tracedecay_domain::NodeKind;

    use super::*;
    use crate::incremental::edits::{extraction_ranges, minimal_edit};
    use crate::incremental::{ParseGrammar, parse_fresh};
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
        let Ok(retained) = plan else {
            panic!("a function body edit must merge");
        };
        let merged = retained.merge(changed);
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
            let expected = if rebinds {
                ParsedExtractionResetReason::ModuleBindingsChanged
            } else {
                ParsedExtractionResetReason::ChangedRootIdentity
            };
            assert_eq!(plan.err(), Some(expected), "{key}");
        }
    }

    #[test]
    fn an_error_on_either_side_refuses_the_merge() {
        let before = "fn a() -> u32 { 1 }\nfn b() {}\n";
        let after = before.replace("{ 1 }", "{ 2 }");
        let (previous, changed, edit) =
            changed_regions(&RustExtractor, "rust", "src/lib.rs", before, &after);
        let plan = |previous: &ExtractionArtifactV1, changed: &ExtractionArtifactV1| {
            delta::plan("rust", previous, changed, &edit).unwrap().err()
        };
        assert_eq!(plan(&previous, &changed), None);
        let faulted = |artifact: &ExtractionArtifactV1| {
            let mut artifact = artifact.clone();
            artifact.result.errors.push("walk failed".to_owned());
            artifact
        };
        let refused = Some(ParsedExtractionResetReason::ChangedRootIdentity);
        assert_eq!(plan(&faulted(&previous), &changed), refused);
        assert_eq!(plan(&previous, &faulted(&changed)), refused);
    }
}
