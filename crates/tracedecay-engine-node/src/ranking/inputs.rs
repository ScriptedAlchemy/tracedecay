use std::num::NonZeroU64;

use napi::bindgen_prelude::{Array, JsObjectValue, Object};
use napi::{JsString, Result};

use crate::{Control, blood, invalid_input, native_error};

unsafe extern "C" {
    fn td_rank_inputs_open(candidates: u32, now: f64, handle: *mut u64) -> u32;
    safe fn td_rank_inputs_entities(handle: u64, count: u64) -> u32;
    safe fn td_rank_inputs_fits(handle: u64, length: u64) -> u32;
    fn td_rank_inputs_text(handle: u64, text: *const u8, len: usize) -> u32;
    safe fn td_rank_inputs_number(handle: u64, field: u32, value: f64) -> u32;
    safe fn td_rank_inputs_commit(handle: u64) -> u32;
    fn td_rank_inputs_run(
        handle: u64,
        context: u64,
        check: u64,
        outputs: *mut f64,
        outputs_len: usize,
        millionths: *mut u32,
        millionths_len: usize,
    ) -> u32;
    safe fn td_rank_inputs_close(handle: u64) -> bool;
}

#[derive(Clone, Copy)]
enum Number {
    RetrievalCount = 0,
    Fts = 1,
    Jaccard = 2,
    Trust = 3,
    UpdatedAt = 4,
}

impl Number {
    fn name(self) -> &'static str {
        match self {
            Self::RetrievalCount => "retrievalCount",
            Self::Fts => "fts",
            Self::Jaccard => "jaccard",
            Self::Trust => "trust",
            Self::UpdatedAt => "updatedAt",
        }
    }
}

fn accepted(status: u32) -> Result<()> {
    match status {
        1 => Ok(()),
        2 => Err(native_error("cannot allocate Blood ranking inputs")),
        3 => Err(invalid_input("invalid memory ranking batch")),
        4 => Err(invalid_input("too many memory ranking entities")),
        5 => Err(invalid_input("string exceeds its UTF-8 byte limit")),
        _ => Err(native_error("invalid Blood ranking input state")),
    }
}

pub(super) struct Inputs(NonZeroU64);

impl Inputs {
    pub(super) fn open(candidates: u32, now: f64) -> Result<Self> {
        let mut handle = 0;
        // SAFETY: the out-parameter is live for this synchronous call.
        let status = blood::checked(unsafe { td_rank_inputs_open(candidates, now, &mut handle) })?;
        accepted(status)?;
        NonZeroU64::new(handle)
            .map(Self)
            .ok_or_else(|| native_error("missing Blood ranking input handle"))
    }

    pub(super) fn query(&mut self, content: JsString<'_>, tokens: Array<'_>) -> Result<()> {
        self.record(content, tokens)?;
        self.commit()
    }

    pub(super) fn candidate(&mut self, row: Object<'_>) -> Result<()> {
        self.number(&row, Number::RetrievalCount)?;
        let content: JsString<'_> = row.get_named_property("content")?;
        let entities: Array<'_> = row.get_named_property("entities")?;
        self.record(content, entities)?;
        for field in [
            Number::Fts,
            Number::Jaccard,
            Number::Trust,
            Number::UpdatedAt,
        ] {
            self.number(&row, field)?;
        }
        self.commit()
    }

    fn record(&mut self, content: JsString<'_>, entities: Array<'_>) -> Result<()> {
        accepted(blood::checked(td_rank_inputs_entities(
            self.0.get(),
            entities.len().into(),
        ))?)?;
        self.text(content)?;
        for index in 0..entities.len() {
            let entity: JsString<'_> = entities
                .get(index)?
                .ok_or_else(|| invalid_input("missing memory ranking entity"))?;
            self.text(entity)?;
        }
        Ok(())
    }

    fn text(&mut self, value: JsString<'_>) -> Result<()> {
        let length = value.utf8_len()? as u64;
        accepted(blood::checked(td_rank_inputs_fits(self.0.get(), length))?)?;
        let utf8 = value.into_utf8()?;
        let text = utf8.as_slice();
        // SAFETY: Blood copies the borrowed bytes before returning.
        accepted(blood::checked(unsafe {
            td_rank_inputs_text(self.0.get(), text.as_ptr(), text.len())
        })?)
    }

    fn number(&mut self, row: &Object<'_>, field: Number) -> Result<()> {
        let name = field.name();
        let value: f64 = row.get_named_property(name)?;
        match blood::checked(td_rank_inputs_number(self.0.get(), field as u32, value))? {
            6 => Err(invalid_input(format!("{name} must be finite"))),
            7 => Err(invalid_input(
                "retrievalCount must be a nonnegative safe integer",
            )),
            status => accepted(status),
        }
    }

    fn commit(&mut self) -> Result<()> {
        accepted(blood::checked(td_rank_inputs_commit(self.0.get()))?)
    }

    pub(super) fn rank(
        self,
        control: &Control,
        outputs: &mut [f64],
        millionths: &mut [u32],
    ) -> Result<u32> {
        // SAFETY: the control and both disjoint output slices outlive this
        // synchronous call, and Blood retains none of them.
        blood::checked(unsafe {
            td_rank_inputs_run(
                self.0.get(),
                std::ptr::from_ref(control) as u64,
                blood::check_control as *const () as u64,
                outputs.as_mut_ptr(),
                outputs.len(),
                millionths.as_mut_ptr(),
                millionths.len(),
            )
        })
    }
}

impl Drop for Inputs {
    fn drop(&mut self) {
        td_rank_inputs_close(self.0.get());
    }
}
