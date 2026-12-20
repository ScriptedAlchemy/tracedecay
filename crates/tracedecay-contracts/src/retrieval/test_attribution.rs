use std::future::Future;
use std::pin::Pin;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use tracedecay_domain::UtcMicros;

use crate::context::RequestContext;
use crate::handlers::ApplicationOperation;
use crate::result::{ApplicationProblem, OpaqueCursor, OperationBudgetUsage};

use super::RetrievalRequestMeta;

pub const MAX_TEST_PRIMITIVE_FILES: usize = 256;
pub const MAX_TEST_PRIMITIVE_DEPTH: usize = 10;
pub const MAX_TEST_FILTER_BYTES: usize = 1_024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AffectedFileTestsPrimitiveRequest {
    pub files: Vec<String>,
    pub maximum_depth: usize,
    pub filter: Option<String>,
    pub meta: RetrievalRequestMeta,
}

impl AffectedFileTestsPrimitiveRequest {
    pub fn validate(&self) -> bool {
        !self.files.is_empty()
            && self.files.len() <= MAX_TEST_PRIMITIVE_FILES
            && self.maximum_depth <= MAX_TEST_PRIMITIVE_DEPTH
            && self
                .filter
                .as_ref()
                .is_none_or(|filter| filter.len() <= MAX_TEST_FILTER_BYTES)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RankedAffectedTestV1 {
    pub path: String,
    pub rank: usize,
    pub distance: usize,
    pub proximity: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AffectedFileTestsPrimitiveResultV1 {
    pub changed_files: Vec<String>,
    pub affected_tests: Vec<String>,
    pub ranked_tests: Vec<RankedAffectedTestV1>,
    pub recommended_tests: Vec<String>,
    pub total: Option<u64>,
    pub next_cursor: Option<OpaqueCursor>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum TestPrimitivePortOutcome<T> {
    Completed {
        result: T,
        finished_at: UtcMicros,
        budget: OperationBudgetUsage,
    },
    Partial {
        result: T,
        finished_at: UtcMicros,
        budget: OperationBudgetUsage,
    },
    Failed {
        finished_at: UtcMicros,
        budget: OperationBudgetUsage,
    },
    Refused(Box<ApplicationProblem>),
}

pub type TestPrimitivePortFuture<'a, T> =
    Pin<Box<dyn Future<Output = TestPrimitivePortOutcome<T>> + Send + 'a>>;

#[derive(Clone, Copy, Debug)]
pub struct TestPrimitivePortContext<'a> {
    pub request: &'a RequestContext,
    pub operation: &'a ApplicationOperation,
    pub observed_at: UtcMicros,
}

/// Async application port for changed-file affected-test reads.
pub trait TestPrimitivePort {
    fn affected_file_tests<'a>(
        &'a self,
        context: TestPrimitivePortContext<'a>,
        request: &'a AffectedFileTestsPrimitiveRequest,
    ) -> TestPrimitivePortFuture<'a, AffectedFileTestsPrimitiveResultV1>;
}

#[cfg(test)]
mod tests {
    use super::super::requests::{PageRequest, ResultProjection, RetrievalOrder};
    use super::*;

    fn meta() -> RetrievalRequestMeta {
        RetrievalRequestMeta::current(
            PageRequest::first(10).expect("bounded first page"),
            ResultProjection::Summary,
            RetrievalOrder::Relevance,
        )
    }

    #[test]
    fn affected_tests_enforces_bounds() {
        let valid = AffectedFileTestsPrimitiveRequest {
            files: vec!["src/lib.rs".to_owned()],
            maximum_depth: MAX_TEST_PRIMITIVE_DEPTH,
            filter: Some("a".repeat(MAX_TEST_FILTER_BYTES)),
            meta: meta(),
        };
        assert!(valid.validate());
        let empty = AffectedFileTestsPrimitiveRequest {
            files: Vec::new(),
            maximum_depth: 1,
            filter: None,
            meta: meta(),
        };
        assert!(!empty.validate());
        let too_many = AffectedFileTestsPrimitiveRequest {
            files: vec![String::new(); MAX_TEST_PRIMITIVE_FILES + 1],
            maximum_depth: 1,
            filter: None,
            meta: meta(),
        };
        assert!(!too_many.validate());
        let too_deep = AffectedFileTestsPrimitiveRequest {
            files: vec!["src/lib.rs".to_owned()],
            maximum_depth: MAX_TEST_PRIMITIVE_DEPTH + 1,
            filter: None,
            meta: meta(),
        };
        assert!(!too_deep.validate());
        let filter_too_long = AffectedFileTestsPrimitiveRequest {
            files: vec!["src/lib.rs".to_owned()],
            maximum_depth: 1,
            filter: Some("a".repeat(MAX_TEST_FILTER_BYTES + 1)),
            meta: meta(),
        };
        assert!(!filter_too_long.validate());
    }
}
