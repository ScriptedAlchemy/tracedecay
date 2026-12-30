//! Synchronous providers for the Blood discovery walk. Blood decides which
//! files are parsed, how many names fit the budget and what is partial.
use std::{ptr, vec};

use napi::Result;
use tracedecay_code_index::extract::DeclarationNames;
use tracedecay_code_index::production::discover_declarations;

use super::admission::{Context, Input, step};
use super::{MAX_SOURCE_BYTES, SourceFile, SourceInput};
use crate::{Control, blood, invalid_input, native_error, production_error};

const REFUSED: u32 = 0;
const REFUSED_LENGTH: u64 = u64::MAX;

#[napi_derive::napi(object, object_from_js = false)]
pub struct DiscoveryFile {
    pub path: String,
    pub language: Option<String>,
    pub names: Vec<String>,
    pub partial: bool,
}

unsafe extern "C" {
    fn td_discover_sources(
        inputs: *const Input,
        len: usize,
        budget: u64,
        overhead: u64,
        context: usize,
        check: usize,
        queue: usize,
        parse: usize,
        advance: usize,
        measure: usize,
        commit: usize,
    ) -> u32;
}

struct Discovering<'a> {
    files: &'a [SourceFile],
    control: &'a Control,
    queued: Vec<(&'a str, &'a str)>,
    parsed: vec::IntoIter<Option<DeclarationNames>>,
    current: Option<DeclarationNames>,
    rows: Vec<DiscoveryFile>,
}

impl<'a> Discovering<'a> {
    fn file(&self, file: usize) -> Result<&'a SourceFile> {
        self.files
            .get(file)
            .ok_or_else(|| native_error("invalid source file"))
    }

    fn queue(&mut self, file: usize) -> Result<u32> {
        let file = self.file(file)?;
        let SourceInput::Read(text) = &file.input else {
            return Err(native_error("invalid source kind"));
        };
        self.queued.push((file.path.as_str(), text.as_str()));
        Ok(1)
    }

    fn parse(&mut self) -> Result<u32> {
        self.parsed = discover_declarations(&self.queued, self.control)
            .map_err(production_error)?
            .into_iter();
        Ok(1)
    }

    fn advance(&mut self) -> Result<[u64; 2]> {
        self.current = self
            .parsed
            .next()
            .ok_or_else(|| native_error("missing discovery result"))?;
        Ok(self.current.as_ref().map_or([0, 0], |found| {
            [found.names.len() as u64, u64::from(found.partial)]
        }))
    }

    fn measure(&self, name: usize) -> Result<u64> {
        self.current
            .as_ref()
            .and_then(|found| found.names.get(name))
            .map(|name| name.len() as u64)
            .ok_or_else(|| native_error("invalid discovery name"))
    }

    fn commit(&mut self, file: usize, accepted: usize, partial: bool) -> Result<u32> {
        let path = self.file(file)?.path.clone();
        let (language, names) = match self.current.take() {
            Some(mut found) => {
                found.names.truncate(accepted);
                (Some(found.language), found.names)
            }
            None => (None, Vec::new()),
        };
        self.rows.push(DiscoveryFile {
            path,
            language,
            names,
            partial,
        });
        Ok(1)
    }
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: Blood lends the caller's stack context to one callback at a time.
    let context = unsafe { &mut *(context as *mut Context<Discovering<'_>>) };
    let provider = &context.provider;
    step(&mut context.error, REFUSED, || {
        provider.control.checkpoint().map(|()| 1)
    })
}

unsafe extern "C" fn queue(context: usize, file: usize) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Discovering<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || provider.queue(file))
}

unsafe extern "C" fn parse(context: usize) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Discovering<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || provider.parse())
}

unsafe extern "C" fn advance(context: usize, found: *mut u64, len: usize) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Discovering<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || {
        if found.is_null() || len != 2 {
            return Err(native_error("invalid discovery slot"));
        }
        let next = provider.advance()?;
        // SAFETY: Blood lends two exclusive words for the duration of the call.
        unsafe { found.cast::<[u64; 2]>().write(next) };
        Ok(1)
    })
}

unsafe extern "C" fn measure(context: usize, name: usize) -> u64 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Discovering<'_>>) };
    let provider = &context.provider;
    step(&mut context.error, REFUSED_LENGTH, || {
        provider.measure(name)
    })
}

unsafe extern "C" fn commit(context: usize, file: usize, accepted: usize, partial: bool) -> u32 {
    // SAFETY: same loan as check.
    let context = unsafe { &mut *(context as *mut Context<Discovering<'_>>) };
    let provider = &mut context.provider;
    step(&mut context.error, REFUSED, || {
        provider.commit(file, accepted, partial)
    })
}

pub(crate) fn discover(files: Vec<SourceFile>, control: &Control) -> Result<Vec<DiscoveryFile>> {
    let inputs = files.iter().map(Input::from).collect::<Vec<_>>();
    let mut context = Context {
        provider: Discovering {
            files: &files,
            control,
            queued: Vec::with_capacity(files.len()),
            parsed: Vec::new().into_iter(),
            current: None,
            rows: Vec::with_capacity(files.len()),
        },
        error: None,
    };
    // SAFETY: inputs outlive the call, the callbacks match the declared ABI and
    // neither they nor their context escape it.
    let status = unsafe {
        td_discover_sources(
            inputs.as_ptr(),
            inputs.len(),
            MAX_SOURCE_BYTES as u64,
            size_of::<String>() as u64,
            ptr::from_mut(&mut context) as usize,
            check as *const () as usize,
            queue as *const () as usize,
            parse as *const () as usize,
            advance as *const () as usize,
            measure as *const () as usize,
            commit as *const () as usize,
        )
    };
    if let Some(error) = context.error {
        return Err(error);
    }
    match blood::checked(status)? {
        1 => Ok(context.provider.rows),
        2 => Err(invalid_input("discovery requires source bodies")),
        _ => Err(native_error("invalid source discovery")),
    }
}
