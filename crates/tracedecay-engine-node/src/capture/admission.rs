//! Synchronous providers for the Blood source admission and capture walks.
//! Each callback reads, compares or materializes one file and decides nothing
//! about order, budgets, duplicates or reuse.
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr;
use std::sync::Arc;

use napi::bindgen_prelude::{Array, JsObjectValue, Object};
use napi::{JsString, Result};
use tracedecay_code_index::extract::{MAX_EXTRACTION_SOURCE_BYTES, import_statements};
use tracedecay_code_index::languages::StaticLanguageRegistry;
use tracedecay_domain::{ContentDigest, LanguageId, RepositoryId};

use super::roster::path_side;
use super::{
    MAX_PATH_BYTES, MAX_SOURCE_BYTES, PreparedFile, Roster, SourceFile, SourceInput, extension,
    owned_string, present, registered_language, unsupported, validate_path,
};
use crate::generation::NotRead;
use crate::{Control, blood, invalid_input, native_error};

const NEW: u32 = 1;
const OVERSIZED: u32 = 2;
const RETAINED: u32 = 3;
const UNSUPPORTED: u32 = 4;
const IMPORTS: u32 = 5;

const REFUSED: u32 = 0;
const REFUSED_LENGTH: u64 = u64::MAX;

#[repr(C)]
pub(super) struct Input {
    kind: u32,
    rank: u32,
    ranked: bool,
}

impl From<&SourceFile> for Input {
    fn from(file: &SourceFile) -> Self {
        Self {
            kind: match file.input {
                SourceInput::Read(_) => NEW,
                SourceInput::TooLarge => OVERSIZED,
                SourceInput::Retained(_) => RETAINED,
            },
            rank: file.path_rank.unwrap_or_default(),
            ranked: file.path_rank.is_some(),
        }
    }
}

unsafe extern "C" {
    fn td_admit_sources(
        fresh: u64,
        retained: u64,
        file_limit: u64,
        roster_limit: u64,
        context: usize,
        load: usize,
        measure: usize,
        accept: usize,
        place: usize,
    ) -> u32;
    fn td_capture_sources(
        inputs: *const Input,
        len: usize,
        prior: usize,
        context: usize,
        check: usize,
        compare: usize,
        describe: usize,
        materialize: usize,
        commit: usize,
    ) -> u32;
}

/// Run one provider step. Blood stops at the refusal value, so the recorded
/// error is always the first one.
pub(super) fn step<T>(
    error: &mut Option<napi::Error>,
    refused: T,
    work: impl FnOnce() -> Result<T>,
) -> T {
    *error = Some(match catch_unwind(AssertUnwindSafe(work)) {
        Ok(Ok(value)) => return value,
        Ok(Err(error)) => error,
        Err(_) => native_error("source provider panicked"),
    });
    refused
}

struct Intake<'a> {
    files: Array<'a>,
    retained: Option<Array<'a>>,
    row: Option<Object<'a>>,
    path: String,
    text: Option<JsString<'a>>,
    // Blood borrows path bytes by address until the walk ends. Moving a String
    // into this list, or growing the list, leaves those bytes in place.
    accepted: Vec<Option<SourceFile>>,
    ordered: Vec<SourceFile>,
}

impl Intake<'_> {
    fn load(&mut self, retained: bool, index: u64) -> Result<[u64; 2]> {
        let files = if retained {
            self.retained.as_ref()
        } else {
            Some(&self.files)
        }
        .ok_or_else(|| native_error("missing retained source roster"))?;
        let row = files
            .get::<Object<'_>>(u32::try_from(index).map_err(native_error)?)?
            .ok_or_else(|| invalid_input("source roster contains a missing row"))?;
        let path = owned_string(row.get_named_property("path")?, MAX_PATH_BYTES)?;
        validate_path(&path)?;
        let span = [path.as_ptr() as u64, path.len() as u64];
        self.row = Some(row);
        self.path = path;
        Ok(span)
    }

    fn measure(&mut self) -> Result<u64> {
        let row = self
            .row
            .as_ref()
            .ok_or_else(|| native_error("missing source row"))?;
        let text = row.get_named_property::<JsString<'_>>("source")?;
        let bytes = text.utf8_len()?;
        self.text = Some(text);
        Ok(bytes as u64)
    }

    fn accept(&mut self, kind: u32) -> Result<u32> {
        let row = self
            .row
            .take()
            .ok_or_else(|| native_error("missing source row"))?;
        let input = match (kind, self.text.take()) {
            (NEW, Some(text)) => SourceInput::Read(text.into_utf8()?.into_owned()?),
            (OVERSIZED, Some(_)) => SourceInput::TooLarge,
            (RETAINED, None) => {
                let digest = owned_string(row.get_named_property("digest")?, 71)?;
                SourceInput::Retained(ContentDigest::new(digest).map_err(invalid_input)?)
            }
            _ => return Err(native_error("invalid source kind")),
        };
        self.accepted.push(Some(SourceFile {
            path: std::mem::take(&mut self.path),
            input,
            path_rank: row.get_named_property("pathRank")?,
        }));
        Ok(1)
    }

    fn place(&mut self, input: u64) -> Result<u32> {
        let file = usize::try_from(input)
            .ok()
            .and_then(|input| self.accepted.get_mut(input))
            .and_then(Option::take)
            .ok_or_else(|| native_error("invalid source position"))?;
        self.ordered.push(file);
        Ok(1)
    }
}

/// A provider and the first error it reported.
pub(super) struct Context<T> {
    pub(super) provider: T,
    pub(super) error: Option<napi::Error>,
}

unsafe extern "C" fn load(
    context: usize,
    retained: bool,
    index: u64,
    path: *mut u64,
    len: usize,
) -> u32 {
    // SAFETY: Blood lends the caller's stack context to one callback at a time.
    let context = unsafe { &mut *(context as *mut Context<Intake<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || {
        if path.is_null() || len != 2 {
            return Err(native_error("invalid source path slot"));
        }
        let span = provider.load(retained, index)?;
        // SAFETY: Blood lends two exclusive words for the duration of the call.
        unsafe { path.cast::<[u64; 2]>().write(span) };
        Ok(1)
    })
}

unsafe extern "C" fn measure(context: usize) -> u64 {
    // SAFETY: same loan as load.
    let context = unsafe { &mut *(context as *mut Context<Intake<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED_LENGTH, || provider.measure())
}

unsafe extern "C" fn accept(context: usize, kind: u32) -> u32 {
    // SAFETY: same loan as load.
    let context = unsafe { &mut *(context as *mut Context<Intake<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || provider.accept(kind))
}

unsafe extern "C" fn place(context: usize, input: u64) -> u32 {
    // SAFETY: same loan as load.
    let context = unsafe { &mut *(context as *mut Context<Intake<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || provider.place(input))
}

pub(crate) fn source_files(
    files: Array<'_>,
    retained: Option<Array<'_>>,
) -> Result<Vec<SourceFile>> {
    let fresh = files.len();
    let reused = retained.as_ref().map_or(0, Array::len);
    let mut context = Context {
        provider: Intake {
            files,
            retained,
            row: None,
            path: String::new(),
            text: None,
            accepted: Vec::new(),
            ordered: Vec::new(),
        },
        error: None,
    };
    // SAFETY: the callbacks match the declared ABI and never outlive context.
    let status = unsafe {
        td_admit_sources(
            fresh.into(),
            reused.into(),
            MAX_EXTRACTION_SOURCE_BYTES as u64,
            MAX_SOURCE_BYTES as u64,
            ptr::from_mut(&mut context) as usize,
            load as *const () as usize,
            measure as *const () as usize,
            accept as *const () as usize,
            place as *const () as usize,
        )
    };
    if let Some(error) = context.error {
        return Err(error);
    }
    match blood::checked(status)? {
        1 => Ok(context.provider.ordered),
        2 => Err(invalid_input("source roster exceeds 512 files")),
        3 => Err(invalid_input("source roster contains a duplicate path")),
        4 => Err(invalid_input("source exceeds the 8 MiB roster limit")),
        _ => Err(native_error("invalid source admission")),
    }
}

struct Capturing<'a> {
    files: Vec<Option<SourceFile>>,
    previous: &'a [PreparedFile],
    repository: &'a RepositoryId,
    registry: StaticLanguageRegistry,
    control: &'a Control,
    // Blood reads the name by address between describe and materialize.
    language: Option<LanguageId>,
    pending: Option<PreparedFile>,
    prepared: Roster,
    not_read: Vec<NotRead>,
}

impl Capturing<'_> {
    fn compare(&self, field: u32, file: usize, prior: usize) -> Result<u32> {
        let prior = self
            .previous
            .get(prior)
            .ok_or_else(|| native_error("invalid prior file"))?;
        let equality = |equal| if equal { 2 } else { 1 };
        match field {
            1 | 2 => {
                let file = self
                    .files
                    .get(file)
                    .and_then(Option::as_ref)
                    .ok_or_else(|| native_error("invalid source file"))?;
                match (field, &file.input) {
                    (1, _) => Ok(path_side(&file.path, prior.file.logical_path.as_str())),
                    (_, SourceInput::Retained(digest)) => Ok(equality(prior.digest == *digest)),
                    _ => Err(native_error("source file has no retained digest")),
                }
            }
            3 => {
                let pending = self
                    .pending
                    .as_ref()
                    .ok_or_else(|| native_error("missing prepared file"))?;
                Ok(equality(prior.file == pending.file))
            }
            _ => Err(native_error("invalid source comparison")),
        }
    }

    fn describe(&mut self, file: usize) -> Result<Option<[u64; 4]>> {
        let (path, source) = match self.files.get(file) {
            Some(Some(SourceFile {
                path,
                input: SourceInput::Read(source),
                ..
            })) => (path, source),
            _ => return Err(native_error("invalid source file")),
        };
        self.language = registered_language(path, &self.registry);
        Ok(self.language.as_ref().map(|language| {
            let language = language.as_str();
            [
                language.as_ptr() as u64,
                language.len() as u64,
                source.as_ptr() as u64,
                source.len() as u64,
            ]
        }))
    }

    fn materialize(&mut self, kind: u32, file: usize, prior: usize, rank: u32) -> Result<u32> {
        let SourceFile { path, input, .. } = self
            .files
            .get_mut(file)
            .and_then(Option::take)
            .ok_or_else(|| native_error("invalid source file"))?;
        let row = match (kind, input, self.language.take()) {
            (OVERSIZED, SourceInput::TooLarge, None) => {
                self.not_read.push(NotRead {
                    path,
                    reason: "source exceeds the 1 MiB file limit".to_owned(),
                });
                None
            }
            (UNSUPPORTED, SourceInput::Read(source), None) => {
                Some(unsupported(path, &source, rank, self.repository)?)
            }
            (NEW, SourceInput::Read(source), Some(language)) => Some(present(
                path,
                source,
                rank,
                self.repository,
                language,
                Arc::default(),
            )?),
            (IMPORTS, SourceInput::Read(source), Some(language)) => {
                let extension =
                    extension(&path).ok_or_else(|| native_error("missing source extension"))?;
                match import_statements(&source, extension) {
                    Ok(statements) => Some(present(
                        path,
                        source,
                        rank,
                        self.repository,
                        language,
                        statements.into(),
                    )?),
                    Err(reason) => {
                        self.not_read.push(NotRead { path, reason });
                        None
                    }
                }
            }
            (RETAINED, SourceInput::Retained(_), None) => {
                let prior = self
                    .previous
                    .get(prior)
                    .ok_or_else(|| native_error("invalid prior file"))?;
                Some(PreparedFile {
                    rank,
                    ..prior.clone()
                })
            }
            _ => return Err(native_error("invalid source kind")),
        };
        self.pending = row;
        Ok(if self.pending.is_some() { 1 } else { 2 })
    }

    fn commit(&mut self, identical: bool) -> Result<u32> {
        let row = self
            .pending
            .take()
            .ok_or_else(|| native_error("missing prepared file"))?;
        self.prepared.push(row, identical)?;
        Ok(if self.prepared.readable() { 2 } else { 1 })
    }
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: Blood lends the caller's stack context to one callback at a time.
    let context = unsafe { &mut *(context as *mut Context<Capturing<'_>>) };
    let provider = &context.provider;
    step(&mut context.error, REFUSED, || {
        provider.control.checkpoint().map(|()| 1)
    })
}

unsafe extern "C" fn compare(context: usize, field: u32, file: usize, prior: usize) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Capturing<'_>>) };
    let provider = &context.provider;
    step(&mut context.error, REFUSED, || {
        provider.compare(field, file, prior)
    })
}

unsafe extern "C" fn describe(context: usize, file: usize, lent: *mut u64, len: usize) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Capturing<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || {
        if lent.is_null() || len != 4 {
            return Err(native_error("invalid source text slot"));
        }
        let Some(text) = provider.describe(file)? else {
            return Ok(1);
        };
        // SAFETY: Blood lends four exclusive words for the duration of the call.
        unsafe { lent.cast::<[u64; 4]>().write(text) };
        Ok(2)
    })
}

unsafe extern "C" fn materialize(
    context: usize,
    kind: u32,
    file: usize,
    prior: usize,
    rank: u32,
) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Capturing<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || {
        provider.materialize(kind, file, prior, rank)
    })
}

unsafe extern "C" fn commit(context: usize, identical: bool) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Capturing<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || provider.commit(identical))
}

/// Prepare an admitted roster against the previous generation. A refusal drops
/// the partial roster and leaves that generation untouched.
pub(super) fn prepare_sources(
    files: Vec<SourceFile>,
    previous: Option<&Roster>,
    repository: &RepositoryId,
    control: &Control,
) -> Result<(Roster, Vec<NotRead>)> {
    let inputs = files.iter().map(Input::from).collect::<Vec<_>>();
    let previous = previous.map(Roster::rows).unwrap_or_default();
    let mut context = Context {
        provider: Capturing {
            prepared: Roster::new(files.len())?,
            files: files.into_iter().map(Some).collect(),
            previous,
            repository,
            registry: StaticLanguageRegistry::try_new().map_err(native_error)?,
            control,
            language: None,
            pending: None,
            not_read: Vec::new(),
        },
        error: None,
    };
    // SAFETY: inputs outlive the call, the callbacks match the declared ABI and
    // neither they nor their context escape it.
    let status = unsafe {
        td_capture_sources(
            inputs.as_ptr(),
            inputs.len(),
            previous.len(),
            ptr::from_mut(&mut context) as usize,
            check as *const () as usize,
            compare as *const () as usize,
            describe as *const () as usize,
            materialize as *const () as usize,
            commit as *const () as usize,
        )
    };
    if let Some(error) = context.error {
        return Err(error);
    }
    match blood::checked(status)? {
        1 => Ok((context.provider.prepared, context.provider.not_read)),
        2 => Err(invalid_input(
            "retained path and digest do not match the active generation",
        )),
        3 => Err(invalid_input("the source roster has no admissible files")),
        _ => Err(native_error("invalid source capture")),
    }
}
