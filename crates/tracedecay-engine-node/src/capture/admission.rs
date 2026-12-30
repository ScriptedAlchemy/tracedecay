//! Node owns JS reads and record construction. Blood orders admission and
//! compares borrowed source and snapshot tables during capture.
use std::iter::Zip;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::{ptr, vec};

use napi::bindgen_prelude::{Array, JsObjectValue, Object};
use napi::{JsString, Result};
use tracedecay_code_index::extract::{MAX_EXTRACTION_SOURCE_BYTES, import_statements};
use tracedecay_code_index::languages::StaticLanguageRegistry;
use tracedecay_domain::{ContentDigest, LanguageId, RepositoryId, SnapshotFileDispositionV1};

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
    ) -> u32;
    fn td_capture_sources(
        inputs: *const CaptureInput,
        len: usize,
        prior: *const Identity,
        prior_len: usize,
        context: usize,
        check: usize,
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

    fn accept(&mut self, kind: u32, at: usize) -> Result<u32> {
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
        if at > self.ordered.len() {
            return Err(native_error("invalid source position"));
        }
        self.ordered.insert(
            at,
            SourceFile {
                path: std::mem::take(&mut self.path),
                input,
                path_rank: row.get_named_property("pathRank")?,
            },
        );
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

unsafe extern "C" fn accept(context: usize, kind: u32, at: usize) -> u32 {
    // SAFETY: same loan as load.
    let context = unsafe { &mut *(context as *mut Context<Intake<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || provider.accept(kind, at))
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

fn span(text: &str) -> [usize; 2] {
    [text.as_ptr() as usize, text.len()]
}

#[repr(C)]
struct CaptureInput {
    input: Input,
    path: [usize; 2],
    payload: [usize; 2],
    language: [usize; 2],
}

#[repr(C)]
struct Identity {
    path: [usize; 2],
    occurrence: [usize; 2],
    content: [usize; 2],
    language: [usize; 2],
    present: bool,
}

impl From<&PreparedFile> for Identity {
    fn from(row: &PreparedFile) -> Self {
        let file = &row.file;
        Self {
            path: span(&file.logical_path),
            occurrence: span(file.file_occurrence_id.as_str()),
            content: span(file.content_digest.as_str()),
            language: span(file.language.as_ref().map_or("", LanguageId::as_str)),
            present: file.disposition == SnapshotFileDispositionV1::Present,
        }
    }
}

struct Capturing<'a> {
    files: Zip<vec::IntoIter<SourceFile>, vec::IntoIter<Option<&'a LanguageId>>>,
    previous: &'a [PreparedFile],
    repository: &'a RepositoryId,
    control: &'a Control,
    pending: Option<PreparedFile>,
    prepared: Roster,
    not_read: Vec<NotRead>,
}

impl Capturing<'_> {
    fn materialize(&mut self, kind: u32, prior: usize, rank: u32) -> Result<Option<Identity>> {
        let (SourceFile { path, input, .. }, language) = self
            .files
            .next()
            .ok_or_else(|| native_error("invalid source file"))?;
        self.pending = match (kind, input, language) {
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
                language.clone(),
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
                        language.clone(),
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
        Ok(self.pending.as_ref().map(Identity::from))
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

unsafe extern "C" fn materialize(
    context: usize,
    kind: u32,
    prior: usize,
    rank: u32,
    output: *mut Identity,
    len: usize,
) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Capturing<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || {
        if output.is_null() || len != 1 {
            return Err(native_error("invalid source identity slot"));
        }
        let Some(identity) = provider.materialize(kind, prior, rank)? else {
            return Ok(2);
        };
        // SAFETY: Blood lends one exclusive slot. The pending row owns its
        // strings until Blood has compared the identity and calls commit.
        unsafe { output.write(identity) };
        Ok(1)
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
    let prepared = Roster::new(files.len())?;
    let registry = StaticLanguageRegistry::try_new().map_err(native_error)?;
    let previous = previous.map(Roster::rows).unwrap_or_default();
    let prior = previous.iter().map(Identity::from).collect::<Vec<_>>();
    let mut inputs = Vec::with_capacity(files.len());
    let mut languages = Vec::with_capacity(files.len());
    for file in &files {
        control.checkpoint()?;
        let (payload, language) = match &file.input {
            SourceInput::Read(source) => {
                (source.as_str(), registered_language(&file.path, &registry))
            }
            SourceInput::Retained(digest) => (digest.as_str(), None),
            SourceInput::TooLarge => ("", None),
        };
        inputs.push(CaptureInput {
            input: Input::from(file),
            path: span(&file.path),
            payload: span(payload),
            language: span(language.map_or("", LanguageId::as_str)),
        });
        languages.push(language);
    }
    let mut context = Context {
        provider: Capturing {
            prepared,
            files: files.into_iter().zip(languages),
            previous,
            repository,
            control,
            pending: None,
            not_read: Vec::new(),
        },
        error: None,
    };
    // SAFETY: prior and registry live throughout the call. Blood finishes
    // reading each input's string buffers before materialize consumes it.
    let status = unsafe {
        td_capture_sources(
            inputs.as_ptr(),
            inputs.len(),
            prior.as_ptr(),
            prior.len(),
            ptr::from_mut(&mut context) as usize,
            check as *const () as usize,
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
