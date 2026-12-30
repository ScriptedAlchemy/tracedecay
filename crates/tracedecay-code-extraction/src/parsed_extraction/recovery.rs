use std::ffi::{CStr, c_char};
use std::panic::catch_unwind;

use tracedecay_domain::Node;
use tree_sitter::{Tree, TreeCursor, ffi::TSTreeCursor};

use super::{SyntaxRecoverySiteKindV1, SyntaxRecoverySiteV1, SyntaxRecoveryV1};
use crate::incremental::{ParseError, ParsePoint};

#[repr(C)]
struct RecoveryCallable {
    start_row: u64,
    start_column: u64,
    end_row: u64,
    end_column: u64,
}

#[repr(C)]
struct RecoveryTerminator {
    offset: u64,
    row: u64,
    column: u64,
}

unsafe extern "C" {
    fn td_recovery_coverage(
        callables: *const RecoveryCallable,
        callables_len: usize,
        terminators: *const RecoveryTerminator,
        terminators_len: usize,
        first_byte: u64,
    ) -> u64;
    fn td_recovery_sites(
        cursor: *mut TSTreeCursor,
        context: usize,
        finish: unsafe extern "C" fn(usize, *const u64, usize, *const u32, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

impl SyntaxRecoveryV1 {
    /// The earliest site that can hide or misplace a declaration or a call
    /// owner, given the rows extracted from the same tree. `Ok(None)` means
    /// every declaration the source spells is in `nodes` under its own parent.
    pub fn first_unaccounted(
        &self,
        nodes: &[Node],
    ) -> Result<Option<SyntaxRecoverySiteV1>, ParseError> {
        let terminators: Vec<_> = self
            .inserted_terminators
            .iter()
            .map(|&(offset, point)| RecoveryTerminator {
                offset: offset as u64,
                row: point.row as u64,
                column: point.column as u64,
            })
            .collect();
        let nodes = if terminators.is_empty() { &[] } else { nodes };
        let callables: Vec<_> = nodes
            .iter()
            .filter(|node| node.kind.is_callable_kind())
            .map(|node| RecoveryCallable {
                start_row: node.start_line.into(),
                start_column: node.start_column.into(),
                end_row: node.end_line.into(),
                end_column: node.end_column.into(),
            })
            .collect();
        let first_byte = self
            .first_unrecovered
            .as_ref()
            .map_or(u64::MAX, |site| site.start_byte as u64);
        // SAFETY: Blood borrows both initialized C-layout slices only for this call.
        let (status, trap) = unsafe {
            let status = td_recovery_coverage(
                callables.as_ptr(),
                callables.len(),
                terminators.as_ptr(),
                terminators.len(),
                first_byte,
            );
            (status, blood_last_trap_code())
        };
        match (status, trap, &self.first_unrecovered) {
            (0, 0, None) => Ok(None),
            (1, 0, Some(site)) => Ok(Some(site.clone())),
            (code @ 2.., 0, _) if code - 2 < self.inserted_terminators.len() as u64 => {
                let (byte, start) = self.inserted_terminators[(code - 2) as usize];
                Ok(Some(SyntaxRecoverySiteV1 {
                    kind: SyntaxRecoverySiteKindV1::Missing {
                        token: ";".to_owned(),
                    },
                    start_byte: byte,
                    end_byte: byte,
                    start,
                }))
            }
            _ => Err(ParseError::RecoveryFailed {
                status: status.min(u64::from(u32::MAX)) as u32,
                trap,
            }),
        }
    }
}

enum RecoverySink {
    Pending,
    Rejected,
    Received(SyntaxRecoveryV1),
}

/// Classify error regions and inserted tokens in the parser-owned tree.
pub fn syntax_recovery(tree: &Tree) -> Result<SyntaxRecoveryV1, ParseError> {
    if !tree.root_node().has_error() {
        return Ok(SyntaxRecoveryV1::default());
    }
    let mut sink = RecoverySink::Pending;
    let mut cursor = tree.walk().into_raw();
    // SAFETY: Blood borrows the cursor and sink synchronously. Rust owns
    // the cursor and reclaims it on every return, including a trap.
    let (status, trap) = unsafe {
        let status = td_recovery_sites(&mut cursor, std::ptr::from_mut(&mut sink) as usize, finish);
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(cursor));
        (status, trap)
    };
    match (status, trap, sink) {
        (1, 0, RecoverySink::Received(recovery)) => Ok(recovery),
        _ => Err(ParseError::RecoveryFailed { status, trap }),
    }
}

unsafe extern "C" fn finish(
    context: usize,
    summary: *const u64,
    summary_len: usize,
    words: *const u32,
    len: usize,
) -> u32 {
    // SAFETY: the synchronous walk returns the original exclusive sink address.
    let Some(sink) = (unsafe { (context as *mut RecoverySink).as_mut() }) else {
        return 0;
    };
    // Even if Blood ignores a rejection, no subsequent call can succeed.
    if !matches!(
        std::mem::replace(sink, RecoverySink::Rejected),
        RecoverySink::Pending
    ) {
        return 0;
    }
    if summary_len != 6
        || summary.is_null()
        || !summary.is_aligned()
        || !len.is_multiple_of(3)
        || len > isize::MAX as usize / size_of::<u32>()
        || (len != 0 && (words.is_null() || !words.is_aligned()))
    {
        return 0;
    }
    // SAFETY: Blood lends initialized summary words and terminator triples
    // until finish returns. A nonzero kind is a static Tree-sitter C string.
    let decoded = catch_unwind(|| unsafe {
        let summary = *summary.cast::<[u64; 6]>();
        let terminators = if len == 0 {
            &[]
        } else {
            std::slice::from_raw_parts(words.cast::<[u32; 3]>(), len / 3)
        };
        decode(summary, terminators)
    });
    let Ok(Some(recovery)) = decoded else {
        return 0;
    };
    *sink = RecoverySink::Received(recovery);
    1
}

unsafe fn decode(
    [count, start, end, row, column, kind]: [u64; 6],
    terminators: &[[u32; 3]],
) -> Option<SyntaxRecoveryV1> {
    let first_unrecovered = if count == 0 {
        if [start, end, row, column, kind] != [0; 5] {
            return None;
        }
        None
    } else {
        if start > end {
            return None;
        }
        let kind = if kind == 0 {
            SyntaxRecoverySiteKindV1::Error
        } else {
            let spelling = usize::try_from(kind).ok()? as *const c_char;
            // SAFETY: the nonzero kind points to a nul-terminated grammar name.
            let token = unsafe { CStr::from_ptr(spelling) }.to_str().ok()?;
            // Go names the end of a file with a NUL, which reads as an empty name.
            if start != end {
                return None;
            }
            SyntaxRecoverySiteKindV1::Missing {
                token: token.to_owned(),
            }
        };
        Some(SyntaxRecoverySiteV1 {
            kind,
            start_byte: u32::try_from(start).ok()? as usize,
            end_byte: u32::try_from(end).ok()? as usize,
            start: ParsePoint {
                row: u32::try_from(row).ok()? as usize,
                column: u32::try_from(column).ok()? as usize,
            },
        })
    };
    let mut inserted_terminators = Vec::with_capacity(terminators.len());
    let mut previous = 0;
    for &[byte, row, column] in terminators {
        if byte < previous {
            return None;
        }
        previous = byte;
        inserted_terminators.push((
            byte as usize,
            ParsePoint {
                row: row as usize,
                column: column as usize,
            },
        ));
    }
    Some(SyntaxRecoveryV1 {
        inserted_terminators,
        unrecovered_sites: usize::try_from(count).ok()?,
        first_unrecovered,
    })
}

#[cfg(test)]
mod tests {
    use super::{RecoverySink, finish};

    #[test]
    fn duplicate_finish_invalidates_the_received_summary() {
        let mut sink = RecoverySink::Pending;
        let context = std::ptr::from_mut(&mut sink) as usize;
        let summary = [0; 6];
        // SAFETY: the sink and summary outlive both calls, with no terminators.
        let send = || unsafe {
            finish(
                context,
                summary.as_ptr(),
                summary.len(),
                std::ptr::null(),
                0,
            )
        };
        assert_eq!(send(), 1);
        assert_eq!(send(), 0);
        assert!(matches!(sink, RecoverySink::Rejected));
    }

    #[test]
    fn malformed_recovery_cannot_be_replaced_by_a_clean_result() {
        let invalid_kind = c"\xff".as_ptr() as usize as u64;
        let malformed: &[([u64; 6], &[u32])] = &[
            ([0, 1, 1, 0, 1, 0], &[]),
            ([1, 0, 0, 0, 0, invalid_kind], &[]),
            ([0; 6], &[1, 2]),
            ([0; 6], &[9, 1, 2, 4, 0, 4]),
        ];
        for &(summary, words) in malformed {
            let mut sink = RecoverySink::Pending;
            let context = std::ptr::from_mut(&mut sink) as usize;
            // SAFETY: all buffers are live, including the invalid UTF-8 C string.
            unsafe {
                assert_eq!(
                    finish(
                        context,
                        summary.as_ptr(),
                        summary.len(),
                        words.as_ptr(),
                        words.len()
                    ),
                    0
                );
                assert_eq!(finish(context, [0; 6].as_ptr(), 6, std::ptr::null(), 0), 0);
            }
            assert!(matches!(sink, RecoverySink::Rejected));
        }
    }
}
