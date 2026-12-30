//! Blood drives the query while this synchronous adapter lends the sealed
//! generation and collects the Node response. No callback survives td_select.
use napi::Result;

use super::execution::{Host, SelectionHost};
use super::{GenerationIndex, LineRange, Query, Selection, Selector};
use crate::Control;
use crate::capture::Roster;
use crate::declarations::{Anchor, Declaration, QueryWindow, SymbolLabel};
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
        files: &Availability,
        host: &SelectionHost,
        source: &QueryWindow<'_>,
        target: *const QueryWindow<'_>,
        target_count: usize,
        ranges: *const LineRange,
        range_count: usize,
        declarations: *const Declaration,
        declared: usize,
        labels: *const SymbolLabel,
        symbol_count: usize,
        slots: *const u64,
        slot_count: usize,
        anchors: *const Anchor,
        anchor_count: usize,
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

impl GenerationIndex {
    pub(crate) fn select(
        &self,
        prepared: &Roster,
        query: &Query,
        control: &Control,
    ) -> Result<Selection> {
        let source = self.window(&query.selector, query.ranges.is_some())?;
        let target = query
            .to
            .as_ref()
            .map(|to| self.window(to, false))
            .transpose()?;
        let files = Availability {
            indexed: self.indexed_count() != 0,
            source: self.store.available(&source),
            target: target.as_ref().is_none_or(|to| self.store.available(to)),
            limited: self.tests.limited(),
        };
        let mut result = Selection::empty(self.summary.clone(), query.operation);
        let (_, _, anchors) = self.graph_inputs();
        let slots = self.reference_slots();
        let ranges = query.ranges.as_deref().unwrap_or_default();
        let declarations = self.declarations();
        let labels = self.labels();
        let mut host = Host::new(self, prepared, query, control, &mut result);
        // SAFETY: Blood borrows this host only for synchronous, serial callbacks.
        // The slots and anchors belong to the immutable generation.
        let status = host.invoke(|host| unsafe {
            td_select(
                query.operation as u32,
                &files,
                host,
                &source,
                target.as_slice().as_ptr(),
                target.as_slice().len(),
                ranges.as_ptr(),
                ranges.len(),
                declarations.as_ptr(),
                declarations.len(),
                labels.as_ptr(),
                labels.len(),
                slots.as_ptr(),
                slots.len(),
                anchors.as_ptr(),
                anchors.len(),
            )
        })?;
        result.state = match status {
            1 => "unavailable",
            2 => "not-required",
            3 => "not-found",
            4 => "matched",
            5 => "ambiguous",
            _ => return Err(native_error("invalid Blood query outcome")),
        }
        .to_owned();
        Ok(result)
    }
}
