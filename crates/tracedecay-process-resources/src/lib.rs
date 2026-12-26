//! Process-wide memory and CPU admission for the embedded index.

#![deny(clippy::all)]
#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

pub mod background_cpu;
pub mod resident_memory;
