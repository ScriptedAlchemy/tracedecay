//! Shared fixture constructors for tests in every crate that already depends
//! on this one.
//!
//! The values are not hashes of anything. Suites used to each re-roll the same
//! `sha256:` spelling and the same `TryFrom<String>` identity parse.

use std::fmt::Debug;

/// `sha256:` plus `digit` repeated 64 times.
///
/// Not a hash. One lowercase hex digit parses as a digest and stays distinct
/// from its siblings.
pub fn repeated_sha256_text(digit: char) -> String {
    format!("sha256:{}", digit.to_string().repeat(64))
}

/// Parses a fixture identity. The value must already be canonical for `T`.
pub fn id<T>(value: &str) -> T
where
    T: TryFrom<String>,
    T::Error: Debug,
{
    T::try_from(value.to_owned()).expect("fixture id is canonical")
}
