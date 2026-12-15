//! The shared tool catalog includes local status even without a transport.

pub mod status;

#[cfg(feature = "remote-brain")]
pub mod auth;
#[cfg(feature = "remote-brain")]
pub mod capture;
#[cfg(feature = "remote-brain")]
pub mod capture_protocol;
#[cfg(feature = "remote-brain")]
pub mod composition;
#[cfg(feature = "remote-brain")]
pub mod credential_admission;
#[cfg(feature = "remote-brain")]
pub mod discovery;
#[cfg(feature = "remote-brain")]
pub mod protocol;
#[cfg(feature = "remote-brain")]
pub mod protocol_owner;
#[cfg(feature = "remote-brain")]
pub mod query;
#[cfg(feature = "remote-brain")]
pub mod recovery;
#[cfg(feature = "remote-brain")]
pub mod replay;
#[cfg(feature = "remote-brain")]
pub mod transfer;

#[cfg(all(test, feature = "remote-brain"))]
mod query_tests;
