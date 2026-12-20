//! Test primitive port over managed test runs and annotation evidence.

use std::sync::{Arc, Mutex};

use tracedecay_contracts::OperationBudgetUsage;
use tracedecay_contracts::retrieval::{
    AffectedFileTestsPrimitiveRequest, AffectedFileTestsPrimitiveResultV1, RankedAffectedTestV1,
    TestPrimitivePort, TestPrimitivePortContext, TestPrimitivePortFuture, TestPrimitivePortOutcome,
};
use tracedecay_domain::CodeGenerationId;
use tracedecay_graph_query::queries::GraphQueryManager;
use tracedecay_graph_query::{
    CodeGraphProjectionReadPort, CodeGraphReadRequest, request_graph_cancellation,
};

use super::super::support::{
    affected_test_proximity, collect_affected_test_files, rank_affected_tests,
};
use super::{files_for_occurrences, test_annotation_evidence, test_primitive_failed};

pub struct TraceDecayTestPrimitivePortV1 {
    code_graph: Arc<dyn CodeGraphProjectionReadPort>,
    annotation_evidence: Mutex<
        Option<(
            CodeGenerationId,
            std::collections::HashSet<tracedecay_domain::SymbolOccurrenceId>,
        )>,
    >,
}

impl TraceDecayTestPrimitivePortV1 {
    pub fn new(code_graph: Arc<dyn CodeGraphProjectionReadPort>) -> Self {
        Self {
            code_graph,
            annotation_evidence: Mutex::new(None),
        }
    }
}

impl TestPrimitivePort for TraceDecayTestPrimitivePortV1 {
    fn affected_file_tests<'a>(
        &'a self,
        context: TestPrimitivePortContext<'a>,
        request: &'a AffectedFileTestsPrimitiveRequest,
    ) -> TestPrimitivePortFuture<'a, AffectedFileTestsPrimitiveResultV1> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                let custom_glob = request
                    .filter
                    .as_deref()
                    .and_then(|pattern| glob::Pattern::new(pattern).ok());
                let cancellation = request_graph_cancellation(context.request);
                let Ok(verified) = self
                    .code_graph
                    .open(CodeGraphReadRequest::new(
                        context.request,
                        context.observed_at,
                        Arc::clone(&cancellation),
                    ))
                    .await
                else {
                    return test_primitive_failed(context);
                };
                let Ok(reader) = verified.reader_with_cancellation(
                    context.request,
                    context.observed_at,
                    Arc::clone(&cancellation),
                ) else {
                    return test_primitive_failed(context);
                };
                let Ok(test_annotations) = test_annotation_evidence(
                    &reader,
                    Arc::clone(&cancellation),
                    &self.annotation_evidence,
                ) else {
                    return test_primitive_failed(context);
                };
                let Ok(files_with_inline_tests) =
                    files_for_occurrences(&reader, Arc::clone(&cancellation), &test_annotations)
                else {
                    return test_primitive_failed(context);
                };
                let graph = GraphQueryManager::new(&reader, cancellation);
                let Ok(traversal) = collect_affected_test_files(
                    &graph,
                    &request.files,
                    request.maximum_depth,
                    custom_glob.as_ref(),
                    &files_with_inline_tests,
                )
                .await
                else {
                    return test_primitive_failed(context);
                };
                let mut affected_tests =
                    traversal.test_distances.keys().cloned().collect::<Vec<_>>();
                affected_tests.sort();
                let ranked = rank_affected_tests(&traversal.test_distances);
                let ranked_tests = ranked
                    .iter()
                    .enumerate()
                    .map(|(index, test)| RankedAffectedTestV1 {
                        path: test.path.clone(),
                        rank: index + 1,
                        distance: test.distance,
                        proximity: affected_test_proximity(test.distance).to_owned(),
                    })
                    .collect::<Vec<_>>();
                let recommended_tests = ranked
                    .iter()
                    .filter(|test| test.distance <= 2)
                    .map(|test| test.path.clone())
                    .collect();
                let total = affected_tests.len() as u64;
                TestPrimitivePortOutcome::Completed {
                    result: AffectedFileTestsPrimitiveResultV1 {
                        changed_files: request.files.clone(),
                        affected_tests,
                        ranked_tests,
                        recommended_tests,
                        total: Some(total),
                        next_cursor: None,
                    },
                    finished_at: context.observed_at,
                    budget: OperationBudgetUsage::default(),
                }
            },
            tracing::trace_span!("usecases.primitives.affected_file_tests"),
        ))
    }
}
