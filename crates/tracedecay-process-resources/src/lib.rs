//! Process-wide memory admission for the embedded index.

#![deny(clippy::all)]
#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

pub mod resident_memory;
