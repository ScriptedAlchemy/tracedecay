//! Text scans that Blood runs for crates below the runtime kernel.

use thiserror::Error;

unsafe extern "C" {
    fn td_blank_json_comments(text: *mut u8, text_len: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// A Blood scan that ended without a usable result.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum NativeScanErrorV1 {
    #[error("Blood {scan} trapped ({code})")]
    Trapped { scan: &'static str, code: i32 },
    #[error("Blood {scan} returned status {status}")]
    Refused { scan: &'static str, status: u32 },
    #[error("Blood {scan} returned an invalid {detail}")]
    Invalid {
        scan: &'static str,
        detail: &'static str,
    },
}

pub(crate) fn settle_scan(
    scan: &'static str,
    status: u32,
    trap: i32,
) -> Result<(), NativeScanErrorV1> {
    if trap != 0 {
        return Err(NativeScanErrorV1::Trapped { scan, code: trap });
    }
    if status != 1 {
        return Err(NativeScanErrorV1::Refused { scan, status });
    }
    Ok(())
}

/// Replace `//` and `/* … */` comments in JSON-with-comments (`tsconfig.json`,
/// editor settings) with spaces, leaving string contents and every newline in
/// place.
///
/// The output has the same byte length and line structure as the input, so a
/// strict JSON parser accepts it and any value it locates is at the same
/// offset in the original text.
pub fn blank_json_comments(text: &str) -> Result<String, NativeScanErrorV1> {
    const SCAN: &str = "JSON comment scan";
    let mut bytes = text.as_bytes().to_vec();
    // SAFETY: Blood edits the exclusively owned buffer only during the call.
    let (status, trap) = unsafe {
        let status = td_blank_json_comments(bytes.as_mut_ptr(), bytes.len());
        (status, blood_last_trap_code())
    };
    settle_scan(SCAN, status, trap)?;
    String::from_utf8(bytes).map_err(|_| NativeScanErrorV1::Invalid {
        scan: SCAN,
        detail: "UTF-8 text",
    })
}

#[cfg(test)]
mod tests {
    use super::blank_json_comments;

    #[test]
    fn json_comments_become_spaces_and_keep_offsets_and_strings() {
        let text = "{\n // é\n \"url\": \"http://x/é\", /* b\n c */ \"n\": 1\n}";
        assert_eq!(
            blank_json_comments(text).as_deref(),
            Ok("{\n      \n \"url\": \"http://x/é\",     \n      \"n\": 1\n}")
        );
        assert_eq!(blank_json_comments("").as_deref(), Ok(""));
    }
}
