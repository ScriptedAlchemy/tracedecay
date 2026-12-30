use std::fmt::Display;
use std::sync::{Arc, LazyLock, OnceLock};

use napi::bindgen_prelude::{Array, JsObjectValue, Object};
use napi::{Env, Error, JsString, JsValue, Result, Status, sys};
use napi_derive::napi;
use tracedecay_code_index::parallelism::{
    CodeIndexWorkerRuntimeV1, EnteredCodeIndexWorkerRuntimeV1, install,
};
use tracedecay_code_index::production::{
    CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
};
use tracedecay_domain::{
    CodeIndexWorkerSelectionV1, CommitId, ProjectId, RepositoryId, WorktreeId,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
    release_process_allocator_memory_v1,
};

mod accounts;
mod blood;
mod capture;
mod declarations;
mod facts;
mod generation;
mod pending;
mod selector;

use accounts::Account;
use blood::Job;
use capture::{
    DiscoveryFile, MAX_PATH_BYTES, SourceFile, owned_string, source_files, validate_path,
};
use facts::Syntax;
use generation::{Generation, Impact, Indexed, Outline, build_generation, outline};
use pending::Pending;
use selector::{Answer, Operation, Query, Selector};

static RESIDENT_MEMORY: OnceLock<Arc<ProcessResidentMemoryV1>> = OnceLock::new();

pub(crate) struct Control {
    cell: blood::JobCell,
    // Extraction probes cannot return errors directly.
    fault: OnceLock<String>,
}

impl Control {
    fn check_fault(&self) -> Result<()> {
        if let Some(reason) = self.fault.get() {
            return Err(native_error(reason));
        }
        Ok(())
    }

    pub(crate) fn checkpoint(&self) -> Result<()> {
        self.check_fault()?;
        match self.cell.checkpoint()? {
            1 => Ok(()),
            2 => Err(cancelled()),
            3 => Err(timed_out()),
            _ => Err(native_error("invalid Blood job state")),
        }
    }
}

impl CodeIndexExecutionControlV1 for Control {
    fn is_cancelled(&self) -> bool {
        match self.cell.is_cancelled() {
            Ok(value) => value,
            Err(error) => {
                self.fault.get_or_init(|| error.to_string());
                true
            }
        }
    }

    fn is_deadline_exceeded(&self) -> bool {
        match self.cell.is_expired() {
            Ok(value) => value,
            Err(error) => {
                self.fault.get_or_init(|| error.to_string());
                true
            }
        }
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

/// The repository that Blood indexes a hosted project as.
fn scope_repository(project: &ProjectId) -> Result<RepositoryId> {
    let mut digest = [0; 71];
    let project = project.as_str();
    // SAFETY: Blood reads the project and fills the digest during the call.
    if !blood::checked(unsafe {
        td_scope_repository(
            project.as_ptr(),
            project.len(),
            digest.as_mut_ptr(),
            digest.len(),
        )
    })? {
        return Err(native_error("invalid repository identity"));
    }
    RepositoryId::new(std::str::from_utf8(&digest).map_err(native_error)?).map_err(native_error)
}

struct Providers {
    scope: Scope,
    runtime: Option<CodeIndexWorkerRuntimeV1>,
}

impl Providers {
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

impl Drop for Providers {
    // The last owner runs this: `close()`, or the job it interrupted. An idle
    // host would otherwise hold its largest build until exit.
    fn drop(&mut self) {
        if self.runtime.take().is_some() {
            let _ = release_process_allocator_memory_v1();
        }
    }
}

impl Job {
    fn read<T>(&mut self, query: impl FnOnce(&Generation, &Control) -> Result<T>) -> Result<T> {
        self.execute(blood::Operation::Read, |_, source, _, control| {
            let generation = source.ok_or_else(|| native_error("missing Blood read generation"))?;
            Ok((query(generation, control)?, None))
        })
    }

    fn discover<T>(&mut self, work: impl FnOnce(&Scope, &Control) -> Result<T>) -> Result<T> {
        self.execute(
            blood::Operation::Discover,
            |providers, _, workers, control| {
                let _entered =
                    providers.enter_workers(CodeIndexWorkerSelectionV1::Automatic {}, workers)?;
                Ok((work(&providers.scope, control)?, None))
            },
        )
    }
}

unsafe extern "C" {
    fn td_node_load() -> bool;
    fn words_host_register(env: sys::napi_env, exports: sys::napi_value) -> bool;
    fn rank_host_register(env: sys::napi_env, exports: sys::napi_value) -> bool;
    fn td_scope_repository(
        project: *const u8,
        project_len: usize,
        digest: *mut u8,
        digest_len: usize,
    ) -> bool;
}

// SAFETY: LazyLock serializes initialization of the shared Node-API function table.
static NODE_API_LOADED: LazyLock<bool> = LazyLock::new(|| unsafe { td_node_load() });

/// Register the Node-API classes and functions implemented in C and Blood.
#[napi(module_exports)]
pub fn register_node_host(exports: Object<'_>, env: Env) -> Result<()> {
    // SAFETY: both handles belong to this registration call, and the host
    // resolves its Node-API functions before it uses them.
    if !*NODE_API_LOADED || !unsafe { words_host_register(env.raw(), exports.raw()) } {
        return Err(native_error("cannot register word classes"));
    }
    // SAFETY: the same environment and exports are still live.
    if unsafe { rank_host_register(env.raw(), exports.raw()) } {
        Ok(())
    } else {
        Err(native_error("cannot register rankBatch"))
    }
}

// A hosted worker must reject an addon that still opens its own checkout files.
#[napi]
pub const CHECKOUT_SOURCE_INPUTS: u32 = 2;

#[napi]
pub struct CodeEngine {
    lifecycle: blood::EngineHandle,
}

#[napi]
impl CodeEngine {
    #[napi(constructor)]
    pub fn new(project_id: JsString<'_>, worktree_id: JsString<'_>) -> Result<Self> {
        let project =
            ProjectId::new(owned_string(project_id, MAX_PATH_BYTES)?).map_err(invalid_input)?;
        let worktree =
            WorktreeId::new(owned_string(worktree_id, MAX_PATH_BYTES)?).map_err(invalid_input)?;
        let providers = Providers {
            scope: Scope {
                repository: scope_repository(&project)?,
                project,
                worktree,
            },
            runtime: None,
        };
        Ok(Self {
            lifecycle: blood::EngineHandle::open(providers)?,
        })
    }

    #[napi(
        ts_args_type = "files: Array<{ path: string; source: string; pathRank?: number }>, headCommit?: string"
    )]
    pub fn index(
        &self,
        files: Array<'_>,
        head_commit: Option<JsString<'_>>,
    ) -> Result<Pending<Indexed>> {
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
    ) -> Result<Pending<Indexed>> {
        self.start_index(files, Some(retained), head_commit)
    }

    /// The declarations of these files. The retained generation stays as it is.
    #[napi(ts_args_type = "files: Array<{ path: string; source: string }>, headCommit?: string")]
    pub fn outline(
        &self,
        files: Array<'_>,
        head_commit: Option<JsString<'_>>,
    ) -> Result<Pending<Outline>> {
        let job = self.start()?;
        let files = source_files(files, None)?;
        let commit = head_commit
            .map(|id| CommitId::new(owned_string(id, MAX_PATH_BYTES)?).map_err(invalid_input))
            .transpose()?;
        Ok(Pending::new(job, move |job| {
            job.discover(move |scope, control| {
                outline(scope, files, commit, resident_memory(), control)
            })
        }))
    }

    #[napi(ts_args_type = "files: Array<{ path: string; source: string }>")]
    pub fn declaration_names(&self, files: Array<'_>) -> Result<Pending<Vec<DiscoveryFile>>> {
        let job = self.start()?;
        let files = source_files(files, None)?;
        Ok(Pending::new(job, move |job| {
            job.discover(move |_, control| capture::discover(files, control))
        }))
    }

    #[napi]
    pub fn impact(
        &self,
        path: JsString<'_>,
        symbol: Option<JsString<'_>>,
    ) -> Result<Pending<Impact>> {
        let job = self.start()?;
        let path = owned_string(path, MAX_PATH_BYTES)?;
        validate_path(&path)?;
        let symbol = symbol
            .map(|name| owned_string(name, MAX_PATH_BYTES))
            .transpose()?;
        Ok(Pending::new(job, move |job| {
            job.read(move |generation, control| {
                generation.impact(&path, symbol.as_deref(), control)
            })
        }))
    }

    #[napi]
    pub fn facts(&self, resolve_imports: Option<bool>) -> Result<Pending<Answer>> {
        let job = self.start()?;
        let resolve_imports = resolve_imports.unwrap_or(false);
        Ok(Pending::new(job, move |job| {
            job.read(move |generation, control| generation.facts(control, resolve_imports))
        }))
    }

    /// One indexed file's syntax tree, bounded in nodes and time.
    #[napi]
    pub fn syntax(&self, path: JsString<'_>) -> Result<Pending<Syntax>> {
        let path = owned_string(path, MAX_PATH_BYTES)?;
        validate_path(&path)?;
        let job = self.start()?;
        Ok(Pending::new(job, move |job| {
            job.read(move |generation, control| generation.syntax(&path, control))
        }))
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
    ) -> Result<Pending<Answer>> {
        let query = project_query(operation, limit, depth, path, name, filter)?;
        let job = self.start()?;
        Ok(Pending::new(job, move |job| {
            job.read(move |generation, control| generation.select(&query, control))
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
    ) -> Result<Pending<Answer>> {
        let query = project_query(operation, limit, depth, path, name, filter)?;
        let job = self.start()?;
        Ok(Pending::new(job, move |job| {
            job.read(move |generation, control| generation.reached(&query, control))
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
        hosted: Option<Vec<accounts::CheckoutSource>>,
    ) -> Result<Pending<Account>> {
        let query = project_query(operation, 1, depth, path, name, filter)?;
        let job = self.start()?;
        let sources = source_files(sources, None)?
            .into_iter()
            .filter_map(SourceFile::into_text)
            .collect();
        Ok(Pending::new(job, move |job| {
            job.read(move |generation, control| {
                generation.account(&query, sources, &root, &others, hosted.as_deref(), control)
            })
        }))
    }

    #[napi]
    pub fn begin_sample(&self) -> Result<()> {
        self.lifecycle.sample(true)
    }

    #[napi]
    pub fn end_sample(&self) -> Result<()> {
        self.lifecycle.sample(false)
    }

    #[napi]
    pub fn cancel(&self) -> Result<bool> {
        self.lifecycle.signal(false)
    }

    #[napi]
    pub fn close(&self) -> Result<()> {
        self.lifecycle.signal(true).map(|_| ())
    }
}

impl CodeEngine {
    fn start_index(
        &self,
        files: Array<'_>,
        retained: Option<Array<'_>>,
        head_commit: Option<JsString<'_>>,
    ) -> Result<Pending<Indexed>> {
        let job = self.start()?;
        let commit = head_commit
            .map(|id| CommitId::new(owned_string(id, MAX_PATH_BYTES)?).map_err(invalid_input))
            .transpose()?;
        let files = source_files(files, retained)?;
        Ok(Pending::new(job, move |job| {
            let indexed = job.execute(
                blood::Operation::Index,
                move |engine, previous, workers, control| {
                    let width = u16::try_from(workers).map_err(native_error)?;
                    let _entered = engine.enter_workers(
                        CodeIndexWorkerSelectionV1::Exact { workers: width },
                        workers,
                    )?;
                    let scope = &engine.scope;
                    let (next, indexed) = install(|| {
                        build_generation(scope, files, commit, previous, resident_memory(), control)
                    })
                    .map_err(native_error)??;
                    Ok((indexed, Some(next)))
                },
            );
            // glibc keeps the pages this job freed for later allocations. A
            // failed build frees as much as a published one.
            let _ = release_process_allocator_memory_v1();
            indexed
        }))
    }

    fn start(&self) -> Result<Job> {
        self.lifecycle.begin()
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
    if !query.valid()? {
        return Err(invalid_input("invalid bounded project-code selector"));
    }
    Ok(query)
}
