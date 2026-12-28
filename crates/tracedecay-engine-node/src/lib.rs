use std::fmt::Display;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use napi::bindgen_prelude::{Array, AsyncTask, JsObjectValue, Object};
use napi::{Env, Error, JsString, Result, Status, Task};
use napi_derive::napi;
use tracedecay_code_index::parallelism::{
    CodeIndexWorkerRuntimeV1, EnteredCodeIndexWorkerRuntimeV1, install,
};
use tracedecay_code_index::production::{
    CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
};
use tracedecay_domain::{
    CodeIndexWorkerSelectionV1, CommitId, ProjectId, RepositoryId, WorktreeId, canonical_sha256,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
    release_process_allocator_memory_v1,
};

mod accounts;
mod blobs;
mod blood;
mod capture;
mod facts;
mod generation;
mod ranking;
mod selector;
mod tokens;
mod traversal;
mod words;

use accounts::Account;
use capture::{
    DiscoveryFile, MAX_PATH_BYTES, SourceFile, owned_string, source_files, validate_path,
};
use facts::{Facts, Syntax};
use generation::{Generation, Impact, Indexed, Outline, build_generation, outline};
use selector::{Operation, Query, Reached, Selection, Selector};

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

    fn claim(&self) -> u32 {
        let claimed = self
            .state
            .compare_exchange(RUNNING, COMPLETED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok();
        u32::from(claimed) | (u32::from(self.is_deadline_exceeded()) << 1)
    }

    fn finish<T>(&self, result: Result<T>) -> Result<T> {
        let flags = self.claim() | (u32::from(result.is_ok()) << 2);
        // SAFETY: only the observed outcome crosses the boundary. The candidate
        // is dropped here unless settlement explicitly permits publication.
        match (blood::checked(unsafe { blood::td_settle(flags) })?, result) {
            (1, Ok(value)) => Ok(value),
            (2, _) => Err(cancelled()),
            (3, _) => Err(timed_out()),
            (4, Err(error)) => Err(error),
            _ => Err(native_error("invalid Blood job settlement")),
        }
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

struct EngineState {
    scope: Scope,
    runtime: Option<CodeIndexWorkerRuntimeV1>,
    state: blood::Engine,
    resources: [Option<Box<Generation>>; 3],
}

impl EngineState {
    fn release_unused(&mut self) {
        for (i, resource) in self.resources.iter_mut().enumerate() {
            if !self.state.holds(i as u32 + 1) {
                *resource = None;
            }
        }
    }

    fn sample(&mut self, begin: bool) -> Result<()> {
        self.state.sample(begin)?;
        self.release_unused();
        Ok(())
    }

    fn generation(&self, slot: u32) -> Result<&Generation> {
        self.resources
            .get(slot.wrapping_sub(1) as usize)
            .and_then(Option::as_deref)
            .ok_or_else(|| native_error("unavailable Blood generation handle"))
    }

    fn enter_workers(
        &mut self,
        selection: CodeIndexWorkerSelectionV1,
        workers: u32,
    ) -> Result<EnteredCodeIndexWorkerRuntimeV1> {
        if self
            .runtime
            .as_ref()
            .is_some_and(|runtime| runtime.status().configured != selection)
        {
            self.runtime = None;
        }
        let runtime = match &mut self.runtime {
            Some(runtime) => runtime,
            slot @ None => slot.insert(
                CodeIndexWorkerRuntimeV1::build(
                    selection,
                    workers as usize,
                    resident_memory().limit_bytes(),
                )
                .map_err(native_error)?,
            ),
        };
        Ok(runtime.enter())
    }
}

fn resident_memory() -> &'static Arc<ProcessResidentMemoryV1> {
    RESIDENT_MEMORY.get_or_init(|| {
        Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        ))
    })
}

impl Drop for EngineState {
    // The last owner runs this: `close()`, or the job it interrupted. An idle
    // host would otherwise hold its largest build until exit.
    fn drop(&mut self) {
        let indexed = self.runtime.take().is_some();
        self.resources = [None, None, None];
        if indexed {
            let _ = release_process_allocator_memory_v1();
        }
    }
}

struct Job {
    engine: Arc<Mutex<EngineState>>,
    control: Arc<Control>,
}

impl Job {
    fn execute<T>(
        &self,
        operation: blood::Operation,
        work: impl FnOnce(&mut EngineState, u32, u32, u32) -> Result<T>,
    ) -> Result<T> {
        let mut engine = self.engine.lock().map_err(native_error)?;
        let mut next = engine.state;
        let result = blood::dispatch(
            &mut next,
            &self.control,
            operation,
            |source, destination, workers| work(&mut engine, source, destination, workers),
        );
        if result.is_ok() {
            engine.state = next;
        }
        engine.release_unused();
        result
    }

    fn read<T>(&self, query: impl FnOnce(&Generation, &Control) -> Result<T>) -> Result<T> {
        self.execute(blood::Operation::Read, |engine, source, _, _| {
            query(engine.generation(source)?, &self.control)
        })
    }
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

// A hosted worker must reject an addon that still opens its own checkout files.
#[napi]
pub const CHECKOUT_SOURCE_INPUTS: u32 = 2;

#[napi]
pub struct CodeEngine {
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
        let engine = EngineState {
            scope: Scope {
                repository: RepositoryId::new(repository.as_str()).map_err(native_error)?,
                project,
                worktree,
            },
            runtime: None,
            state: blood::Engine::default(),
            resources: [None, None, None],
        };
        Ok(Self {
            lifecycle: Mutex::new(Lifecycle {
                engine: Some(Arc::new(Mutex::new(engine))),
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

    /// The declarations of these files. The retained generation stays as it is.
    #[napi(ts_args_type = "files: Array<{ path: string; source: string }>, headCommit?: string")]
    pub fn outline(
        &self,
        files: Array<'_>,
        head_commit: Option<JsString<'_>>,
    ) -> Result<AsyncTask<OutlineJob>> {
        Ok(AsyncTask::new(OutlineJob {
            job: self.start()?,
            files: source_files(files, None)?,
            commit: head_commit
                .map(|id| CommitId::new(owned_string(id, MAX_PATH_BYTES)?).map_err(invalid_input))
                .transpose()?,
        }))
    }

    #[napi(ts_args_type = "files: Array<{ path: string; source: string }>")]
    pub fn declaration_names(&self, files: Array<'_>) -> Result<AsyncTask<DiscoveryJob>> {
        Ok(AsyncTask::new(DiscoveryJob {
            job: self.start()?,
            files: source_files(files, None)?,
        }))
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

    /// One indexed file's syntax tree, bounded in nodes and time.
    #[napi]
    pub fn syntax(&self, path: JsString<'_>) -> Result<AsyncTask<SyntaxJob>> {
        let path = owned_string(path, MAX_PATH_BYTES)?;
        validate_path(&path)?;
        Ok(AsyncTask::new(SyntaxJob(self.start()?, path)))
    }

    #[napi(
        js_name = "selectProjectCodeV1",
        ts_args_type = "operation: string, limit: number, depth: number, path?: string, name?: string, filter?: { line?: number; member?: { exact: string; suffix: string }; ranges?: Array<{ start: number; end: number }>; to?: { path?: string; name: string; line?: number } }"
    )]
    pub fn select_project_code_v1(
        &self,
        operation: JsString<'_>,
        limit: u32,
        depth: u32,
        path: Option<JsString<'_>>,
        name: Option<JsString<'_>>,
        filter: Option<Object<'_>>,
    ) -> Result<AsyncTask<SelectJob>> {
        let query = project_query(operation, limit, depth, path, name, filter)?;
        Ok(AsyncTask::new(SelectJob {
            job: self.start()?,
            query,
        }))
    }

    /// The declarations that a `selectProjectCodeV1` walk arrives at. For a
    /// `path`, the ones that lead to its end.
    #[napi(
        ts_args_type = "operation: string, limit: number, depth: number, path?: string, name?: string, filter?: { line?: number; member?: { exact: string; suffix: string }; ranges?: Array<{ start: number; end: number }>; to?: { path?: string; name: string; line?: number } }"
    )]
    pub fn reached(
        &self,
        operation: JsString<'_>,
        limit: u32,
        depth: u32,
        path: Option<JsString<'_>>,
        name: Option<JsString<'_>>,
        filter: Option<Object<'_>>,
    ) -> Result<AsyncTask<ReachedJob>> {
        let query = project_query(operation, limit, depth, path, name, filter)?;
        Ok(AsyncTask::new(ReachedJob {
            job: self.start()?,
            query,
        }))
    }

    /// What the answer of a `selectProjectCodeV1` walk cannot prove. `sources`
    /// holds the text of the indexed files, and `others` names the other files
    /// below `root` that can hold a followed name.
    #[napi(
        ts_args_type = "operation: string, depth: number, sources: Array<{ path: string; source: string }>, root: string, others: Array<string>, path?: string, name?: string, filter?: { line?: number; ranges?: Array<{ start: number; end: number }>; to?: { path?: string; name: string; line?: number } }, hosted?: Array<CheckoutSource>"
    )]
    #[allow(clippy::too_many_arguments)]
    pub fn account(
        &self,
        operation: JsString<'_>,
        depth: u32,
        sources: Array<'_>,
        root: String,
        others: Vec<String>,
        path: Option<JsString<'_>>,
        name: Option<JsString<'_>>,
        filter: Option<Object<'_>>,
        hosted: Option<Vec<words::CheckoutSource>>,
    ) -> Result<AsyncTask<AccountJob>> {
        let query = project_query(operation, 1, depth, path, name, filter)?;
        Ok(AsyncTask::new(AccountJob {
            job: self.start()?,
            query,
            sources: source_files(sources, None)?
                .into_iter()
                .filter_map(SourceFile::into_text)
                .collect(),
            root,
            others,
            hosted,
        }))
    }

    #[napi]
    pub fn begin_sample(&self) -> Result<()> {
        self.with_idle_engine(|engine| engine.sample(true))
    }

    #[napi]
    pub fn end_sample(&self) -> Result<()> {
        self.with_idle_engine(|engine| engine.sample(false))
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
    fn with_idle_engine(&self, update: impl FnOnce(&mut EngineState) -> Result<()>) -> Result<()> {
        let lifecycle = self.lifecycle.lock().map_err(native_error)?;
        if lifecycle.active.upgrade().is_some() {
            return Err(native_error("code engine already has an in-flight job"));
        }
        let engine = lifecycle
            .engine
            .as_ref()
            .ok_or_else(|| Error::new(Status::Closing, "code engine is closed"))?;
        let mut state = engine.try_lock().map_err(native_error)?;
        update(&mut state)
    }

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

pub struct DiscoveryJob {
    job: Job,
    files: Vec<SourceFile>,
}

impl Task for DiscoveryJob {
    type Output = Vec<DiscoveryFile>;
    type JsValue = Vec<DiscoveryFile>;

    fn compute(&mut self) -> Result<Self::Output> {
        let control = &self.job.control;
        self.job
            .execute(blood::Operation::Discover, |engine, _, _, workers| {
                let _entered =
                    engine.enter_workers(CodeIndexWorkerSelectionV1::Automatic {}, workers)?;
                capture::discover(std::mem::take(&mut self.files), control)
            })
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct OutlineJob {
    job: Job,
    files: Vec<SourceFile>,
    commit: Option<CommitId>,
}

impl Task for OutlineJob {
    type Output = Outline;
    type JsValue = Outline;

    fn compute(&mut self) -> Result<Self::Output> {
        let control = &self.job.control;
        self.job
            .execute(blood::Operation::Discover, |engine, _, _, workers| {
                let _entered =
                    engine.enter_workers(CodeIndexWorkerSelectionV1::Automatic {}, workers)?;
                outline(
                    &engine.scope,
                    std::mem::take(&mut self.files),
                    self.commit.take(),
                    resident_memory(),
                    control,
                )
            })
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct IndexJob {
    job: Job,
    files: Vec<SourceFile>,
    commit: Option<CommitId>,
}

impl IndexJob {
    fn build(&mut self) -> Result<Indexed> {
        let job = &self.job;
        job.execute(
            blood::Operation::Index,
            |engine, source, destination, workers| {
                let width = u16::try_from(workers).map_err(native_error)?;
                let _entered = engine.enter_workers(
                    CodeIndexWorkerSelectionV1::Exact { workers: width },
                    workers,
                )?;
                let previous = if source == 0 {
                    None
                } else {
                    Some(engine.generation(source)?)
                };
                let files = std::mem::take(&mut self.files);
                let commit = self.commit.take();
                let scope = &engine.scope;
                let (next, indexed) = install(|| {
                    build_generation(
                        scope,
                        files,
                        commit,
                        previous,
                        resident_memory(),
                        &job.control,
                    )
                })
                .map_err(native_error)??;
                let slot = engine
                    .resources
                    .get_mut(destination.wrapping_sub(1) as usize)
                    .filter(|slot| slot.is_none())
                    .ok_or_else(|| native_error("invalid Blood candidate slot"))?;
                *slot = Some(Box::new(next));
                Ok(indexed)
            },
        )
    }
}

impl Task for IndexJob {
    type Output = Indexed;
    type JsValue = Indexed;

    fn compute(&mut self) -> Result<Self::Output> {
        let indexed = self.build();
        // glibc keeps the pages this job freed for later allocations. A failed
        // build frees as much as a published one.
        let _ = release_process_allocator_memory_v1();
        indexed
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
        self.job.read(|generation, control| {
            generation.impact(&self.path, self.symbol.as_deref(), control)
        })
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
        self.0
            .read(|generation, control| generation.facts(control, self.1))
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct SyntaxJob(Job, String);

impl Task for SyntaxJob {
    type Output = Syntax;
    type JsValue = Syntax;

    fn compute(&mut self) -> Result<Self::Output> {
        self.0
            .read(|generation, control| generation.syntax(&self.1, control))
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

fn selector(
    path: Option<JsString<'_>>,
    name: Option<JsString<'_>>,
    line: Option<u32>,
) -> Result<Selector> {
    let path = path
        .map(|value| owned_string(value, MAX_PATH_BYTES))
        .transpose()?;
    if let Some(path) = &path {
        validate_path(path)?;
    }
    let name = name.map(|value| owned_string(value, 1536)).transpose()?;
    Ok(Selector { path, name, line })
}

fn project_query(
    operation: JsString<'_>,
    limit: u32,
    depth: u32,
    path: Option<JsString<'_>>,
    name: Option<JsString<'_>>,
    filter: Option<Object<'_>>,
) -> Result<Query> {
    let operation = match owned_string(operation, 16)?.as_str() {
        "status" => Operation::Status,
        "symbols" => Operation::Symbols,
        "callers" => Operation::Callers,
        "callees" => Operation::Callees,
        "references" => Operation::References,
        "impact" => Operation::Impact,
        "tests" => Operation::Tests,
        "affected" => Operation::Affected,
        "path" => Operation::Path,
        _ => return Err(invalid_input("unsupported project-code selection")),
    };
    let mut query = Query {
        operation,
        selector: selector(path, name, None)?,
        to: None,
        ranges: None,
        member: None,
        limit: limit as usize,
        depth,
    };
    if let Some(filter) = filter {
        query.selector.line = filter.get_named_property("line")?;
        query.ranges = filter.get_named_property("ranges")?;
        query.to = filter
            .get_named_property::<Option<Object<'_>>>("to")?
            .map(|to| {
                selector(
                    to.get_named_property("path")?,
                    to.get_named_property("name")?,
                    to.get_named_property("line")?,
                )
            })
            .transpose()?;
        query.member = filter
            .get_named_property::<Option<Object<'_>>>("member")?
            .map(|pattern| -> Result<_> {
                Ok((
                    owned_string(pattern.get_named_property("exact")?, 1536)?,
                    owned_string(pattern.get_named_property("suffix")?, 1536)?,
                ))
            })
            .transpose()?;
    }
    if !valid_query(&query) {
        return Err(invalid_input("invalid bounded project-code selector"));
    }
    Ok(query)
}

fn valid_query(query: &Query) -> bool {
    let Query {
        operation,
        selector,
        to,
        ranges,
        member,
        limit,
        depth,
    } = query;
    let valid = |selector: &Selector| {
        selector.line != Some(0)
            && selector
                .name
                .as_ref()
                .is_none_or(|name| !name.is_empty() && name.encode_utf16().count() <= 512)
    };
    let named = |selector: &Selector| selector.name.is_some();
    let shape = match operation {
        Operation::Status => {
            selector.path.is_none() && selector.name.is_none() && selector.line.is_none()
        }
        Operation::Symbols => selector.path.is_some() || named(selector),
        Operation::Affected => {
            selector.path.is_some() && selector.name.is_none() && selector.line.is_none()
        }
        _ => named(selector),
    };
    let deepest = if *operation == Operation::Path { 8 } else { 4 };
    shape
        && valid(selector)
        && to.as_ref().is_none_or(|to| valid(to) && named(to))
        && to.is_some() == (*operation == Operation::Path)
        && (ranges.is_none() || *operation == Operation::Affected)
        && ranges.as_ref().is_none_or(|rows| {
            rows.len() <= 200 && rows.iter().all(|row| 0 < row.start && row.start <= row.end)
        })
        && (member.is_none() || matches!(operation, Operation::Callers | Operation::References))
        && (1..=200).contains(limit)
        && (1..=deepest).contains(depth)
}

pub struct SelectJob {
    job: Job,
    query: Query,
}

impl Task for SelectJob {
    type Output = Selection;
    type JsValue = Selection;

    fn compute(&mut self) -> Result<Self::Output> {
        self.job
            .read(|generation, control| generation.select(&self.query, control))
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct ReachedJob {
    job: Job,
    query: Query,
}

impl Task for ReachedJob {
    type Output = Vec<Reached>;
    type JsValue = Vec<Reached>;

    fn compute(&mut self) -> Result<Self::Output> {
        self.job
            .read(|generation, control| generation.reached(&self.query, control))
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct AccountJob {
    job: Job,
    query: Query,
    sources: Vec<(String, String)>,
    root: String,
    others: Vec<String>,
    hosted: Option<Vec<words::CheckoutSource>>,
}

impl Task for AccountJob {
    type Output = Account;
    type JsValue = Account;

    fn compute(&mut self) -> Result<Self::Output> {
        self.job.read(|generation, control| {
            let sources = std::mem::take(&mut self.sources);
            generation.account(
                &self.query,
                sources,
                &self.root,
                &self.others,
                self.hosted.as_deref(),
                control,
            )
        })
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}
