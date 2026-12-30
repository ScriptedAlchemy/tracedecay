//! Borrowed inputs shared by the index and Node addon at the Blood boundary.

use std::marker::PhantomData;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

/// A borrowed span. Blood reads a zero address as an absent text.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Text {
    address: usize,
    length: usize,
}

impl From<&[u8]> for Text {
    fn from(bytes: &[u8]) -> Self {
        Self {
            address: bytes.as_ptr() as usize,
            length: bytes.len(),
        }
    }
}

impl From<&str> for Text {
    fn from(text: &str) -> Self {
        text.as_bytes().into()
    }
}

impl<T: Into<Text>> From<Option<T>> for Text {
    fn from(value: Option<T>) -> Self {
        value.map_or(
            Self {
                address: 0,
                length: 0,
            },
            Into::into,
        )
    }
}

/// One pass over borrowed rows, drained a batch at a time.
#[repr(C)]
pub struct RowStream<'a> {
    context: usize,
    fill: usize,
    borrow: PhantomData<&'a mut ()>,
}

impl<'a> RowStream<'a> {
    pub fn new<I: Iterator>(rows: &'a mut I) -> Self {
        Self {
            context: std::ptr::from_mut(rows) as usize,
            fill: fill::<I> as *const () as usize,
            borrow: PhantomData,
        }
    }
}

unsafe extern "C" fn fill<I: Iterator>(context: usize, out: *mut I::Item, len: usize) -> usize {
    if out.is_null() {
        return usize::MAX;
    }
    // SAFETY: the stream borrows the iterator for the whole call. Blood lends an
    // exclusive initialized batch of the same C layout and calls back serially.
    let (rows, out) = unsafe {
        (
            &mut *(context as *mut I),
            slice::from_raw_parts_mut(out, len),
        )
    };
    catch_unwind(AssertUnwindSafe(|| {
        let mut count = 0;
        for (slot, row) in out.iter_mut().zip(rows) {
            *slot = row;
            count += 1;
        }
        count
    }))
    .unwrap_or(usize::MAX)
}
