//! Process-wide memory and CPU admission shared by the daemon and embedded index.

#![deny(clippy::all)]
#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

pub mod background_cpu;
pub mod resident_memory;
