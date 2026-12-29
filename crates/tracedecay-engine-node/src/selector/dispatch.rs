//! Blood drives the query while this synchronous adapter lends the sealed
//! generation and collects the Node response. No callback survives td_select.
use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::Result;

use super::{GenerationIndex, LineRange, PathSearch, Query, Render, Selection, Selector};
use crate::Control;
use crate::capture::Roster;
use crate::{blood, native_error};

#[repr(C)]
#[derive(Default)]
struct SelectorShape {
    has_path: bool,
    has_name: bool,
    has_line: bool,
    name_units: usize,
    line: u32,
}

impl From<&Selector> for SelectorShape {
    fn from(selector: &Selector) -> Self {
        Self {
            has_path: selector.path.is_some(),
            has_name: selector.name.is_some(),
            has_line: selector.line.is_some(),
            name_units: selector
                .name
                .as_ref()
                .map_or(0, |s| s.encode_utf16().count()),
            line: selector.line.unwrap_or_default(),
        }
    }
}

#[repr(C)]
struct QueryShape {
    source: SelectorShape,
    target: SelectorShape,
    operation: u32,
    limit: u32,
    depth: u32,
    has_target: bool,
    has_ranges: bool,
    has_member: bool,
}

#[repr(C)]
struct Availability {
    indexed: bool,
    source: bool,
    target: bool,
    limited: bool,
}

unsafe extern "C" {
    fn td_valid_query(shape: &QueryShape, ranges: *const LineRange, count: usize) -> bool;
    fn td_select(
        operation: u32,
        limit: usize,
        files: &Availability,
        context: usize,
        callback: usize,
    ) -> u32;
}

impl Query {
    pub(crate) fn valid(&self) -> Result<bool> {
        let ranges = self.ranges.as_deref().unwrap_or_default();
        let shape = QueryShape {
            source: (&self.selector).into(),
            target: self
                .to
                .as_ref()
                .map(SelectorShape::from)
                .unwrap_or_default(),
            operation: self.operation as u32,
            limit: u32::try_from(self.limit).map_err(native_error)?,
            depth: self.depth,
            has_target: self.to.is_some(),
            has_ranges: self.ranges.is_some(),
            has_member: self.member.is_some(),
        };
        // SAFETY: the read-only shape and ranges are borrowed only during validation.
        blood::checked(unsafe { td_valid_query(&shape, ranges.as_ptr(), ranges.len()) })
    }
}

struct Provider<'a> {
    index: &'a GenerationIndex,
    prepared: &'a Roster,
    query: &'a Query,
    control: &'a Control,
    result: Selection,
    error: Option<napi::Error>,
}

impl GenerationIndex {
    pub(crate) fn select(
        &self,
        prepared: &Roster,
        query: &Query,
        control: &Control,
    ) -> Result<Selection> {
        let admitted = |selector: &Selector| {
            selector
                .path
                .as_ref()
                .is_none_or(|path| self.admitted(path))
        };
        let files = Availability {
            indexed: self.indexed_count() != 0,
            source: admitted(&query.selector),
            target: query.to.as_ref().is_none_or(admitted),
            limited: self.tests.limited(),
        };
        let mut provider = Provider {
            index: self,
            prepared,
            query,
            control,
            result: Selection::empty(self.summary.clone(), query.operation),
            error: None,
        };
        // SAFETY: the stack context is exclusively lent to synchronous, serial callbacks.
        let status = blood::checked(unsafe {
            td_select(
                query.operation as u32,
                query.limit,
                &files,
                std::ptr::from_mut(&mut provider) as usize,
                run as *const () as usize,
            )
        })?;
        if let Some(error) = provider.error {
            return Err(error);
        }
        provider.result.state = match status {
            1 => "unavailable",
            2 => "not-required",
            3 => "not-found",
            4 => "matched",
            5 => "ambiguous",
            _ => return Err(native_error("invalid Blood query outcome")),
        }
        .to_owned();
        Ok(provider.result)
    }
}

impl Render<'_, '_> {
    fn provide(
        &mut self,
        action: u32,
        first: usize,
        second: usize,
        reply: &mut [usize; 2],
    ) -> Result<bool> {
        self.control.checkpoint()?;
        match action {
            1 => self.resolve(&self.query.selector, reply),
            2 => self.resolve(
                self.query
                    .to
                    .as_ref()
                    .ok_or_else(|| native_error("missing path destination"))?,
                reply,
            ),
            3 => self.symbols(),
            4 => self.affected(first),
            5 => self.related(first, second),
            6 => self.path(first, second),
            7 => {
                self.references(first, second != 0)?;
                Ok(true)
            }
            8 => {
                let endpoint = match first {
                    1 => "from",
                    2 => "to",
                    _ => return Err(native_error("invalid unresolved endpoint")),
                };
                self.result.path_search = Some(PathSearch {
                    unresolved_endpoint: Some(endpoint.to_owned()),
                    ..PathSearch::default()
                });
                Ok(true)
            }
            _ => Err(native_error("unknown Blood query request")),
        }
    }
}

unsafe extern "C" fn run(
    context: usize,
    action: u32,
    first: usize,
    second: usize,
    reply: *mut [usize; 2],
    len: usize,
    words: *mut u64,
    count: usize,
) -> u32 {
    if len != 2 || reply.is_null() || words.is_null() || count == 0 {
        return 0;
    }
    // SAFETY: td_select lends the exclusive provider and two initialized reply words.
    let (provider, reply) = unsafe { (&mut *(context as *mut Provider<'_>), &mut *reply) };
    match catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: the query lends its initialized storage only for this callback.
        let mut render = Render {
            index: provider.index,
            prepared: provider.prepared,
            query: provider.query,
            control: provider.control,
            limit: provider.query.limit,
            result: &mut provider.result,
            storage: unsafe { std::slice::from_raw_parts_mut(words, count) },
        };
        render.provide(action, first, second, reply)
    }))
    .unwrap_or_else(|_| Err(native_error("query provider panicked")))
    {
        Ok(true) => 1,
        Ok(false) => 2,
        Err(error) => {
            provider.error = Some(error);
            0
        }
    }
}
