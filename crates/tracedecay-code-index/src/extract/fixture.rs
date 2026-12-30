//! Cold extraction with a reusable pool for fixture and benchmark corpora.

use std::sync::Arc;

use tracedecay_code_extraction::incremental::ParseDocumentIdentity;
use tracedecay_domain::{LanguageDescriptorV1, RepositoryDirtyStateV1};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use super::{ExtractedCodeFileV1, TreeSitterExtractor};
use crate::intake::BoundCodeFileV1;
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, parse_for_indexing,
};
use crate::retained_parse::{RetainedParsePoolOpenError, SharedRetainedParsePool};

pub struct ExtractionFixture {
    extractor: TreeSitterExtractor,
    pool: SharedRetainedParsePool,
    memory: Arc<ProcessResidentMemoryV1>,
}

impl ExtractionFixture {
    pub fn new() -> Result<Self, RetainedParsePoolOpenError> {
        Ok(Self {
            extractor: TreeSitterExtractor::new(),
            pool: SharedRetainedParsePool::new(Default::default())?,
            memory: Arc::new(ProcessResidentMemoryV1::new(
                detected_process_resident_memory_limit_v1(),
            )),
        })
    }

    pub fn parse(
        &self,
        file: &BoundCodeFileV1,
        descriptor: &LanguageDescriptorV1,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<ExtractedCodeFileV1, CodeIndexProductionErrorV1> {
        let authority = file.authority();
        parse_for_indexing(
            &self.extractor,
            &self.pool,
            false,
            ParseDocumentIdentity::Repository {
                project_id: authority.project_id.clone(),
                repository_id: authority.repository_id.clone(),
                worktree_id: None,
                reference: None,
                commit: None,
                tree: None,
                dirty: RepositoryDirtyStateV1::Dirty,
                logical_path: authority.logical_path.clone(),
            },
            file,
            descriptor,
            &self.memory.begin_operation(),
            control,
        )
    }
}
