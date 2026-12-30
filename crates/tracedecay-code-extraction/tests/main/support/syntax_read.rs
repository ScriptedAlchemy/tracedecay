//! The syntax read as its host calls it, for tests that need their own thread,
//! allocator or job cell.

use std::ffi::c_void;

type Finish = unsafe extern "C" fn(
    *mut c_void,
    *const u8,
    usize,
    *const u8,
    usize,
    *const u64,
    usize,
    *const u32,
    usize,
) -> u32;

unsafe extern "C" {
    fn td_read_syntax(
        indexed: bool,
        language: *const u8,
        language_len: usize,
        source: *const u8,
        source_len: usize,
        job: usize,
        context: *mut c_void,
        finish: Finish,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Debug, PartialEq, Eq)]
pub enum SyntaxRead {
    /// `nodes` holds five numbers for each row. Kinds and fields index `names`.
    Answered {
        state: String,
        names: Vec<String>,
        nodes: Vec<u32>,
    },
    Stopped,
    Refused(String),
}

/// # Safety
/// A nonempty slice must stay initialized for the call that lends it.
unsafe fn copied<T: Copy>(start: *const T, len: usize) -> Vec<T> {
    if len == 0 {
        return Vec::new();
    }
    // SAFETY: the caller upholds this for every nonempty slice.
    unsafe { std::slice::from_raw_parts(start, len) }.to_vec()
}

unsafe extern "C" fn finish(
    context: *mut c_void,
    text: *const u8,
    text_len: usize,
    names: *const u8,
    names_len: usize,
    ends: *const u64,
    ends_len: usize,
    nodes: *const u32,
    nodes_len: usize,
) -> u32 {
    // SAFETY: Blood lends every table for this call, and the context is the
    // exclusive answer of `read_syntax`.
    let (answer, text, names, ends, nodes) = unsafe {
        (
            &mut *context.cast::<Option<SyntaxRead>>(),
            copied(text, text_len),
            copied(names, names_len),
            copied(ends, ends_len),
            copied(nodes, nodes_len),
        )
    };
    let names = String::from_utf8(names).expect("UTF-8 names");
    let starts = std::iter::once(0).chain(ends.iter().copied());
    *answer = Some(SyntaxRead::Answered {
        state: String::from_utf8(text).expect("UTF-8 text"),
        names: starts
            .zip(&ends)
            .map(|(start, &end)| names[start as usize..end as usize].to_owned())
            .collect(),
        nodes,
    });
    1
}

/// `job` is the address of a job's control cell, or zero.
pub fn read_syntax(file: Option<(&str, &str)>, job: usize) -> SyntaxRead {
    let (language, source) = file.unwrap_or_default();
    let mut answer = None;
    // SAFETY: every argument outlives this synchronous call.
    let (status, trap) = unsafe {
        let status = td_read_syntax(
            file.is_some(),
            language.as_ptr(),
            language.len(),
            source.as_ptr(),
            source.len(),
            job,
            std::ptr::from_mut(&mut answer).cast(),
            finish,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap, answer) {
        (1, 0, Some(read)) => read,
        (2, 0, None) => SyntaxRead::Stopped,
        (3, 0, Some(SyntaxRead::Answered { state, .. })) => SyntaxRead::Refused(state),
        _ => panic!("syntax read failed (status {status}, trap {trap})"),
    }
}
