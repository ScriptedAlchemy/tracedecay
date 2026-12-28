//! The hash table accelerates exact spelling lookup. Blood assigns the ids,
//! stores original UTF-8 and scores a whole vocabulary in a single call.
use std::collections::HashMap;
use std::hash::BuildHasherDefault;
use std::slice;

use napi::Result;

use super::rows::Mark;
use super::{KeyHasher, NO_ROOM, table_bytes, word_key};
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
}

unsafe extern "C" {
    fn td_intern_word(lex: *mut Lexicon, word: *const u8, len: usize) -> u32;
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
        // SAFETY: only this non-copyable owner releases the two buffers.
        unsafe { td_drop_lexicon(self) }
    }
}

impl Lexicon {
    fn text(&self) -> &str {
        if self.bytes == 0 {
            return "";
        }
        // SAFETY: Blood only appends complete UTF-8 inputs supplied by number.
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
    numbers: HashMap<u64, u32, BuildHasherDefault<KeyHasher>>,
    lex: Lexicon,
}

impl Vocabulary {
    fn text(&self, number: u32) -> &str {
        let ends = self.lex.offsets();
        let at = number as usize;
        let start = at.checked_sub(1).map_or(0, |before| ends[before]);
        &self.lex.text()[start as usize..ends[at] as usize]
    }

    pub(super) fn texts(&self) -> impl Iterator<Item = &str> {
        (0..self.lex.count).map(|number| self.text(number as u32))
    }

    pub(super) fn find(&self, word: &str) -> Option<u32> {
        let number = *self.numbers.get(&word_key(word))?;
        (self.text(number) == word).then_some(number)
    }

    pub(super) fn number(&mut self, word: &str) -> Result<u32> {
        let key = word_key(word);
        if let Some(&number) = self.numbers.get(&key) {
            return Ok(if self.text(number) == word {
                number
            } else {
                NO_ROOM
            });
        }
        // SAFETY: the source belongs to a distinct batch or tokenizer. Blood
        // can grow both buffers while the lexicon is exclusively borrowed.
        let id =
            blood::checked(unsafe { td_intern_word(&mut self.lex, word.as_ptr(), word.len()) })?;
        match id {
            NO_ROOM => Ok(NO_ROOM),
            u32::MAX => Err(native_error("cannot grow word vocabulary")),
            id if id as usize + 1 == self.lex.count => {
                self.numbers.insert(key, id);
                Ok(id)
            }
            _ => Err(native_error("invalid vocabulary ordinal")),
        }
    }

    pub(super) fn bytes(&self) -> usize {
        table_bytes::<(u64, u32)>(self.numbers.capacity())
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
