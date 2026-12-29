//! Blood owns the exact spelling index, UTF-8 bytes and ordinal offsets.
//! Rust borrows the text for Unicode case conversion and lane merging.
use std::slice;

use napi::Result;

use super::NO_ROOM;
use super::rows::Mark;
use crate::{blood, native_error};

#[repr(C)]
#[derive(Default)]
struct Lexicon {
    text: usize,
    ends: usize,
    bytes: usize,
    count: usize,
    text_capacity: usize,
    capacity: usize,
    index: usize,
    slots: usize,
}

unsafe extern "C" {
    fn td_find_word(lex: *mut Lexicon, word: *const u8, len: usize) -> u32;
    fn td_word_scan(
        buffers: u64,
        lex: *mut Lexicon,
        path: *const u8,
        path_len: usize,
        text: *const u8,
        text_len: usize,
        extra: *const u8,
        extra_len: usize,
        ends: *const usize,
        count: usize,
    ) -> u32;
    fn td_merge_words(
        shared: *mut Lexicon,
        text: *const u8,
        bytes: usize,
        ends: *mut u32,
        count: usize,
    ) -> u32;
    fn td_drop_lexicon(lex: *mut Lexicon);
    fn td_mark_vocabulary(
        text: *const u8,
        len: usize,
        offsets: *const u32,
        count: usize,
        phrase: *const u8,
        bytes: usize,
        ends: *const usize,
        parts: usize,
        filter: bool,
        marks: *mut Mark,
        capacity: usize,
    ) -> u32;
}

impl Drop for Lexicon {
    fn drop(&mut self) {
        // SAFETY: only this non-copyable owner releases the vocabulary allocations.
        unsafe { td_drop_lexicon(self) }
    }
}

impl Lexicon {
    fn text(&self) -> &str {
        if self.bytes == 0 {
            return "";
        }
        // SAFETY: Blood only appends complete UTF-8 inputs from the scanner.
        // Resizing needs an exclusive borrow, so this prefix cannot move.
        unsafe {
            std::str::from_utf8_unchecked(slice::from_raw_parts(self.text as *const u8, self.bytes))
        }
    }

    fn offsets(&self) -> &[u32] {
        if self.count == 0 {
            return &[];
        }
        // SAFETY: count advances after initializing each aligned offset.
        unsafe { slice::from_raw_parts(self.ends as *const u32, self.count) }
    }
}

#[derive(Default)]
pub(super) struct Vocabulary {
    lex: Lexicon,
}

/// Owns only the consumed lane's offset buffer. Its entries now hold IDs,
/// so it cannot be used to slice UTF-8 again.
pub(super) struct Translation(Lexicon);

impl Translation {
    pub(super) fn numbers(&self) -> &[u32] {
        self.0.offsets()
    }
}

impl Vocabulary {
    pub(super) fn merge(&mut self, mut lane: Self) -> Result<Translation> {
        let source = &mut lane.lex;
        if source.count != 0 {
            // SAFETY: the consumed lane has distinct text and offset allocations.
            // Only the shared lexicon may grow. A failed merge drops the lane
            // without interpreting the partially rewritten offsets.
            let status = blood::checked(unsafe {
                td_merge_words(
                    &mut self.lex,
                    source.text().as_ptr(),
                    source.bytes,
                    source.ends as *mut u32,
                    source.count,
                )
            })?;
            match status {
                1 => {}
                2 => return Err(native_error("cannot grow word vocabulary")),
                _ => return Err(native_error("invalid lane vocabulary offsets")),
            }
        }
        Ok(Translation(Lexicon {
            ends: std::mem::take(&mut source.ends),
            count: source.count,
            ..Lexicon::default()
        }))
    }

    fn text(&self, number: u32) -> &str {
        let ends = self.lex.offsets();
        let at = number as usize;
        let start = at.checked_sub(1).map_or(0, |before| ends[before]);
        &self.lex.text()[start as usize..ends[at] as usize]
    }

    fn texts(&self) -> impl Iterator<Item = &str> {
        (0..self.lex.count).map(|number| self.text(number as u32))
    }

    pub(super) fn find(&mut self, word: &str) -> Result<Option<u32>> {
        // SAFETY: the lexicon is exclusively borrowed and the input stays live.
        let id = blood::checked(unsafe { td_find_word(&mut self.lex, word.as_ptr(), word.len()) })?;
        match id {
            NO_ROOM => Ok(None),
            id if (id as usize) < self.lex.count => Ok(Some(id)),
            _ => Err(native_error("invalid vocabulary lookup")),
        }
    }

    pub(super) fn scan(&mut self, buffers: u64, path: &str, source: &str) -> Result<()> {
        let mut extra = String::new();
        let mut ends = Vec::new();
        super::whole_modules(path, source, &mut extra, &mut ends)?;
        if super::is_generated(source)? {
            extra.push_str(super::HEADER);
            ends.push(extra.len());
        }
        // SAFETY: all slices are live for the scan. This reader exclusively
        // owns the lane handle and lexicon until its read callback returns.
        let status = blood::checked(unsafe {
            td_word_scan(
                buffers,
                &mut self.lex,
                path.as_ptr(),
                path.len(),
                source.as_ptr(),
                source.len(),
                extra.as_ptr(),
                extra.len(),
                ends.as_ptr(),
                ends.len(),
            )
        })?;
        match status {
            1 => Ok(()),
            2 => Err(native_error("cannot grow word vocabulary")),
            _ => Err(native_error("cannot keep the words of a file")),
        }
    }

    pub(super) fn bytes(&self) -> usize {
        self.lex.slots * size_of::<u64>()
            + self.lex.text_capacity
            + self.lex.capacity * size_of::<u32>()
    }

    pub(super) fn marks(&self, parts: &[String], filter: bool) -> Result<Vec<Mark>> {
        let mut phrase = String::new();
        let ends = parts
            .iter()
            .map(|part| {
                phrase.push_str(part);
                phrase.len()
            })
            .collect::<Vec<_>>();
        // Unicode case conversion can expand a name and depends on its word
        // boundaries. ASCII conversion preserves every original offset.
        let mut lower = String::with_capacity(self.lex.bytes);
        let mut expanded = Vec::new();
        let offsets = if self.lex.text().is_ascii() {
            lower.push_str(self.lex.text());
            lower.make_ascii_lowercase();
            self.lex.offsets()
        } else {
            expanded.reserve(self.lex.count);
            for word in self.texts() {
                lower.push_str(&word.to_lowercase());
                expanded.push(u32::try_from(lower.len()).map_err(native_error)?);
            }
            &expanded
        };
        let mut marks = vec![Mark::default(); self.lex.count];
        // SAFETY: all inputs are pinned for this call and marks is disjoint.
        let status = unsafe {
            td_mark_vocabulary(
                lower.as_ptr(),
                lower.len(),
                offsets.as_ptr(),
                offsets.len(),
                phrase.as_ptr(),
                phrase.len(),
                ends.as_ptr(),
                ends.len(),
                filter,
                marks.as_mut_ptr(),
                marks.len(),
            )
        };
        if blood::checked(status)? != 1 {
            return Err(native_error("invalid vocabulary boundaries"));
        }
        Ok(marks)
    }
}
