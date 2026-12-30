//! Answers of the entries that Rust still runs. They use the cells of
//! engine/blood/result_tape.blood, and Blood copies a finished tape.
use std::mem::ManuallyDrop;

use crate::{Error, Result, blood, native_error};

#[repr(C)]
struct ListSpan {
    count: usize,
    start: usize,
    end: usize,
}

unsafe extern "C" {
    fn td_lend_tape(
        text: *const u8,
        text_len: usize,
        lists: *const ListSpan,
        lists_len: usize,
        cells: *const u64,
        cells_len: usize,
        words: *const u32,
        words_len: usize,
        root: *const u64,
        root_len: usize,
    ) -> u64;
    fn td_lend_failure(
        code: *const u8,
        code_len: usize,
        message: *const u8,
        message_len: usize,
    ) -> u64;
    fn td_vacant_answer(kind: Vacant) -> u64;
    fn td_release_answer(tape: u64);
}

/// An object of engine/blood/result_shapes.blood.
#[derive(Clone, Copy)]
#[repr(u64)]
pub(crate) enum Shape {
    NotRead = 1,
    File = 2,
    Symbol = 3,
    Indexed = 13,
    Coverage,
    Outline,
    Impact,
    Entry,
    Account,
    Place,
    Syntax,
    Discovery,
    Catalog,
    Language,
}

/// What a generation without an indexed file answers.
#[derive(Clone, Copy)]
#[repr(u32)]
pub(crate) enum Vacant {
    Facts = 1,
    Census,
    Selection,
    Reached,
}

const RECORD: u64 = 1;
const LIST: u64 = 2;
const TEXT: u64 = 3;
const NUMBER: u64 = 4;
const FLAG: u64 = 5;
const WORDS: u64 = 6;
const TEXT_BITS: u32 = 28;

pub(crate) const ABSENT: u64 = 0;

pub(crate) fn number(value: u32) -> u64 {
    NUMBER | (u64::from(value) << 3)
}

pub(crate) fn flag(value: bool) -> u64 {
    FLAG | (u64::from(value) << 3)
}

/// One object: its tag and the cells of its properties, in order.
pub(crate) fn record(shape: Shape, cells: &[u64]) -> Vec<u64> {
    let mut row = Vec::with_capacity(cells.len() + 1);
    row.push(RECORD | ((shape as u64) << 3));
    row.extend_from_slice(cells);
    row
}

#[derive(Default)]
pub(crate) struct Rows {
    count: usize,
    cells: Vec<u64>,
}

impl Rows {
    pub(crate) fn push(&mut self, row: &[u64]) {
        self.count += 1;
        self.cells.extend_from_slice(row);
    }
}

#[derive(Default)]
pub(crate) struct Tape {
    text: Vec<u8>,
    lists: Vec<ListSpan>,
    cells: Vec<u64>,
    words: Vec<u32>,
}

impl Tape {
    pub(crate) fn text(&mut self, text: &str) -> u64 {
        let start = self.text.len() as u64;
        self.text.extend_from_slice(text.as_bytes());
        TEXT | ((text.len() as u64) << 3) | (start << (TEXT_BITS + 3))
    }

    pub(crate) fn optional(&mut self, text: Option<&str>) -> u64 {
        text.map_or(ABSENT, |text| self.text(text))
    }

    pub(crate) fn list(&mut self, rows: &Rows) -> u64 {
        let start = self.cells.len();
        self.cells.extend_from_slice(&rows.cells);
        self.lists.push(ListSpan {
            count: rows.count,
            start,
            end: self.cells.len(),
        });
        LIST | ((self.lists.len() as u64 - 1) << 3)
    }

    pub(crate) fn texts<T: AsRef<str>>(&mut self, texts: &[T]) -> u64 {
        let mut rows = Rows::default();
        for text in texts {
            let cell = self.text(text.as_ref());
            rows.push(&[cell]);
        }
        self.list(&rows)
    }

    /// The one `Uint32Array` of a tape.
    pub(crate) fn words(&mut self, words: Vec<u32>) -> u64 {
        self.words = words;
        WORDS
    }

    /// Finish with the cells of one value.
    pub(crate) fn publish(self, root: &[u64]) -> Result<Answer> {
        // SAFETY: Blood copies all five tables during the call.
        Answer::adopt(blood::checked(unsafe {
            td_lend_tape(
                self.text.as_ptr(),
                self.text.len(),
                self.lists.as_ptr(),
                self.lists.len(),
                self.cells.as_ptr(),
                self.cells.len(),
                self.words.as_ptr(),
                self.words.len(),
                root.as_ptr(),
                root.len(),
            )
        })?)
    }
}

/// A finished answer in Blood.
pub(crate) struct Answer(u64);

impl Answer {
    pub(crate) fn adopt(tape: u64) -> Result<Self> {
        if tape == 0 {
            return Err(native_error("cannot store code engine answer"));
        }
        Ok(Self(tape))
    }

    pub(crate) fn vacant(kind: Vacant) -> Result<Self> {
        // SAFETY: the call takes no borrowed data.
        Self::adopt(blood::checked(unsafe { td_vacant_answer(kind) })?)
    }

    /// The host releases it when the job retires.
    pub(crate) fn into_raw(self) -> u64 {
        ManuallyDrop::new(self).0
    }
}

impl Drop for Answer {
    fn drop(&mut self) {
        // SAFETY: this value is the only owner of its tape.
        unsafe { td_release_answer(self.0) }
    }
}

impl Error {
    /// A tape with the failure, or 0 without memory for it.
    pub(crate) fn publish(&self) -> u64 {
        // SAFETY: Blood copies both texts during the call.
        unsafe {
            td_lend_failure(
                self.code.as_ptr(),
                self.code.len(),
                self.reason.as_ptr(),
                self.reason.len(),
            )
        }
    }
}
