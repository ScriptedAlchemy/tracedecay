use std::fmt::Display;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use napi::bindgen_prelude::{Array, AsyncTask};
use napi::{Env, Error, JsString, Result, Status, Task};
use napi_derive::napi;
use tracedecay_code_index::parallelism::CodeIndexWorkerRuntimeV1;
use tracedecay_code_index::production::{
    CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
};
use tracedecay_domain::{
    CodeIndexWorkerSelectionV1, CommitId, ProjectId, RepositoryId, WorktreeId, canonical_sha256,
};
use tracedecay_runtime_core::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

mod capture;
mod facts;
mod generation;
mod ranking;
mod selector;

use capture::{MAX_PATH_BYTES, SourceFile, owned_string, source_files, validate_path};
use facts::Facts;
use generation::{Generation, Impact, Indexed, build_generation};
use selector::{Operation, Query, Selection};

const RUNNING: u8 = 0;
const CANCELLED: u8 = 1;
const COMPLETED: u8 = 2;
const JOB_TIMEOUT: Duration = Duration::from_secs(30);
static RESIDENT_MEMORY: OnceLock<Arc<ProcessResidentMemoryV1>> = OnceLock::new();

pub(crate) struct Control {
    state: AtomicU8,
    started: Instant,
}

impl Control {
    fn new() -> Self {
        Self {
            state: AtomicU8::new(RUNNING),
            started: Instant::now(),
        }
    }

    fn cancel(&self) -> bool {
        self.state
            .compare_exchange(RUNNING, CANCELLED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    pub(crate) fn checkpoint(&self) -> Result<()> {
        if self.is_cancelled() {
            return Err(cancelled());
        }
        if self.is_deadline_exceeded() {
            return Err(timed_out());
        }
        Ok(())
    }

    fn finish(&self) -> Result<()> {
        self.checkpoint()?;
        self.state
            .compare_exchange(RUNNING, COMPLETED, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| cancelled())?;
        Ok(())
    }
}

impl CodeIndexExecutionControlV1 for Control {
    fn is_cancelled(&self) -> bool {
        self.state.load(Ordering::Acquire) == CANCELLED
    }

    fn is_deadline_exceeded(&self) -> bool {
        self.started.elapsed() >= JOB_TIMEOUT
    }
}

fn invalid_input(reason: impl Display) -> Error {
    Error::new(Status::InvalidArg, reason.to_string())
}

fn native_error(reason: impl Display) -> Error {
    Error::new(Status::GenericFailure, reason.to_string())
}

fn cancelled() -> Error {
    Error::new(Status::Cancelled, "code engine job was cancelled")
}

fn timed_out() -> Error {
    native_error("code engine job exceeded its 30 second work budget")
}

fn production_error(error: CodeIndexProductionErrorV1) -> Error {
    match error {
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled) => cancelled(),
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::DeadlineExceeded) => {
            timed_out()
        }
        other => native_error(other),
    }
}

struct Scope {
    project: ProjectId,
    repository: RepositoryId,
    worktree: WorktreeId,
}

#[derive(Default)]
struct EngineState {
    runtime: Option<CodeIndexWorkerRuntimeV1>,
    generation: Option<Generation>,
}

impl EngineState {
    fn index(
        &mut self,
        scope: &Scope,
        files: Vec<SourceFile>,
        commit: Option<CommitId>,
        control: &Control,
    ) -> Result<Indexed> {
        control.checkpoint()?;
        let memory = RESIDENT_MEMORY.get_or_init(|| {
            Arc::new(ProcessResidentMemoryV1::new(
                detected_process_resident_memory_limit_v1(),
            ))
        });
        if self.runtime.is_none() {
            self.runtime = Some(
                CodeIndexWorkerRuntimeV1::build(
                    CodeIndexWorkerSelectionV1::Exact { workers: 1 },
                    1,
                    memory.limit_bytes(),
                )
                .map_err(native_error)?,
            );
        }
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| native_error("code index worker runtime unavailable"))?;
        let _entered = runtime.enter();
        let (next, indexed) = build_generation(
            scope,
            files,
            commit,
            self.generation.as_ref(),
            memory,
            control,
        )?;
        control.finish()?;
        self.generation = Some(next);
        Ok(indexed)
    }
}

struct Job {
    engine: Arc<Mutex<EngineState>>,
    control: Arc<Control>,
}

struct Lifecycle {
    engine: Option<Arc<Mutex<EngineState>>>,
    active: Weak<Control>,
}

impl Lifecycle {
    fn close(&mut self) {
        if let Some(control) = self.active.upgrade() {
            control.cancel();
        }
        self.engine.take();
    }
}

#[napi]
pub struct CodeEngine {
    scope: Arc<Scope>,
    lifecycle: Mutex<Lifecycle>,
}

#[napi]
impl CodeEngine {
    #[napi(constructor)]
    pub fn new(project_id: JsString<'_>, worktree_id: JsString<'_>) -> Result<Self> {
        let project =
            ProjectId::new(owned_string(project_id, MAX_PATH_BYTES)?).map_err(invalid_input)?;
        let worktree =
            WorktreeId::new(owned_string(worktree_id, MAX_PATH_BYTES)?).map_err(invalid_input)?;
        let repository = canonical_sha256(&("node.project.v1", &project)).map_err(native_error)?;
        Ok(Self {
            scope: Arc::new(Scope {
                repository: RepositoryId::new(repository.as_str()).map_err(native_error)?,
                project,
                worktree,
            }),
            lifecycle: Mutex::new(Lifecycle {
                engine: Some(Arc::new(Mutex::new(EngineState::default()))),
                active: Weak::new(),
            }),
        })
    }

    #[napi(
        ts_args_type = "files: Array<{ path: string; source: string; pathRank?: number }>, headCommit?: string"
    )]
    pub fn index(
        &self,
        files: Array<'_>,
        head_commit: Option<JsString<'_>>,
    ) -> Result<AsyncTask<IndexJob>> {
        self.start_index(files, None, head_commit)
    }

    #[napi(
        ts_args_type = "files: Array<{ path: string; source: string; pathRank?: number }>, retained: Array<{ path: string; digest: string; pathRank?: number }>, headCommit?: string"
    )]
    pub fn index_retained(
        &self,
        files: Array<'_>,
        retained: Array<'_>,
        head_commit: Option<JsString<'_>>,
    ) -> Result<AsyncTask<IndexJob>> {
        self.start_index(files, Some(retained), head_commit)
    }

    #[napi]
    pub fn impact(
        &self,
        path: JsString<'_>,
        symbol: Option<JsString<'_>>,
    ) -> Result<AsyncTask<ImpactJob>> {
        let job = self.start()?;
        let path = owned_string(path, MAX_PATH_BYTES)?;
        validate_path(&path)?;
        let symbol = symbol
            .map(|name| owned_string(name, MAX_PATH_BYTES))
            .transpose()?;
        Ok(AsyncTask::new(ImpactJob { job, path, symbol }))
    }

    #[napi]
    pub fn facts(&self, resolve_imports: Option<bool>) -> Result<AsyncTask<FactsJob>> {
        Ok(AsyncTask::new(FactsJob(
            self.start()?,
            resolve_imports.unwrap_or(false),
        )))
    }

    #[napi(js_name = "selectProjectCodeV1")]
    pub fn select_project_code_v1(
        &self,
        operation: JsString<'_>,
        limit: u32,
        depth: u32,
        path: Option<JsString<'_>>,
        name: Option<JsString<'_>>,
        line: Option<u32>,
    ) -> Result<AsyncTask<SelectJob>> {
        let operation = match owned_string(operation, 16)?.as_str() {
            "status" => Operation::Status,
            "symbols" => Operation::Symbols,
            "callers" => Operation::Callers,
            _ => return Err(invalid_input("unsupported project-code selection")),
        };
        let path = path
            .map(|value| owned_string(value, MAX_PATH_BYTES))
            .transpose()?;
        if let Some(path) = &path {
            validate_path(path)?;
        }
        let name = name.map(|value| owned_string(value, 1536)).transpose()?;
        if !(1..=200).contains(&limit)
            || !(1..=4).contains(&depth)
            || name
                .as_ref()
                .is_some_and(|value| value.is_empty() || value.encode_utf16().count() > 512)
            || operation == Operation::Callers && name.is_none()
            || operation != Operation::Status && path.is_none() && name.is_none()
            || operation == Operation::Status
                && (path.is_some() || name.is_some() || line.is_some())
            || line == Some(0)
        {
            return Err(invalid_input("invalid bounded project-code selector"));
        }
        Ok(AsyncTask::new(SelectJob {
            job: self.start()?,
            query: Query {
                operation,
                path,
                name,
                line,
                limit: limit as usize,
                depth,
            },
        }))
    }

    #[napi]
    pub fn cancel(&self) -> Result<bool> {
        let lifecycle = self.lifecycle.lock().map_err(native_error)?;
        Ok(lifecycle
            .active
            .upgrade()
            .is_some_and(|control| control.cancel()))
    }

    #[napi]
    pub fn close(&self) -> Result<()> {
        self.lifecycle.lock().map_err(native_error)?.close();
        Ok(())
    }
}

impl CodeEngine {
    fn start_index(
        &self,
        files: Array<'_>,
        retained: Option<Array<'_>>,
        head_commit: Option<JsString<'_>>,
    ) -> Result<AsyncTask<IndexJob>> {
        let job = self.start()?;
        let commit = head_commit
            .map(|id| CommitId::new(owned_string(id, MAX_PATH_BYTES)?).map_err(invalid_input))
            .transpose()?;
        Ok(AsyncTask::new(IndexJob {
            job,
            scope: Arc::clone(&self.scope),
            files: source_files(files, retained)?,
            commit,
        }))
    }

    fn start(&self) -> Result<Job> {
        let mut lifecycle = self.lifecycle.lock().map_err(native_error)?;
        let engine = lifecycle
            .engine
            .as_ref()
            .cloned()
            .ok_or_else(|| Error::new(Status::Closing, "code engine is closed"))?;
        if lifecycle.active.upgrade().is_some() {
            return Err(native_error("code engine already has an in-flight job"));
        }
        let control = Arc::new(Control::new());
        lifecycle.active = Arc::downgrade(&control);
        Ok(Job { engine, control })
    }
}

impl Drop for CodeEngine {
    fn drop(&mut self) {
        self.lifecycle
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .close();
    }
}

pub struct IndexJob {
    job: Job,
    scope: Arc<Scope>,
    files: Vec<SourceFile>,
    commit: Option<CommitId>,
}

impl Task for IndexJob {
    type Output = Indexed;
    type JsValue = Indexed;

    fn compute(&mut self) -> Result<Self::Output> {
        self.job.engine.lock().map_err(native_error)?.index(
            &self.scope,
            std::mem::take(&mut self.files),
            self.commit.take(),
            &self.job.control,
        )
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct ImpactJob {
    job: Job,
    path: String,
    symbol: Option<String>,
}

impl Task for ImpactJob {
    type Output = Impact;
    type JsValue = Impact;

    fn compute(&mut self) -> Result<Self::Output> {
        self.job.control.checkpoint()?;
        let engine = self.job.engine.lock().map_err(native_error)?;
        let generation = engine
            .generation
            .as_ref()
            .ok_or_else(|| native_error("code engine has no indexed generation"))?;
        let result = generation.impact(&self.path, self.symbol.as_deref(), &self.job.control)?;
        self.job.control.finish()?;
        Ok(result)
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct FactsJob(Job, bool);

impl Task for FactsJob {
    type Output = Facts;
    type JsValue = Facts;

    fn compute(&mut self) -> Result<Self::Output> {
        self.0.control.checkpoint()?;
        let engine = self.0.engine.lock().map_err(native_error)?;
        let generation = engine
            .generation
            .as_ref()
            .ok_or_else(|| native_error("code engine has no indexed generation"))?;
        let result = generation.facts(&self.0.control, self.1)?;
        self.0.control.finish()?;
        Ok(result)
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct SelectJob {
    job: Job,
    query: Query,
}

impl Task for SelectJob {
    type Output = Selection;
    type JsValue = Selection;

    fn compute(&mut self) -> Result<Self::Output> {
        self.job.control.checkpoint()?;
        let engine = self.job.engine.lock().map_err(native_error)?;
        let generation = engine
            .generation
            .as_ref()
            .ok_or_else(|| native_error("code engine has no indexed generation"))?;
        let result =
            generation
                .selector
                .select(generation.sealed(), &self.query, &self.job.control)?;
        self.job.control.finish()?;
        Ok(result)
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}
