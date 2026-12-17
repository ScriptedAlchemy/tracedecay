//! Native Rust lifecycle client and facade over TraceDecay's public contracts.

#![forbid(unsafe_code)]

pub mod client;
mod observe;
pub mod operations;
pub mod protocol;
#[cfg(feature = "remote-brain")]
pub mod remote_client;
mod request_control;
mod semantic;

/// Canonical cancellation observations, identity, and process-local signal.
pub use tracedecay_contracts::{
    CancellationContext, CancellationSignal, CancellationState, CancellationTokenId,
};

/// `tracedecay_status` `wait_for`: the readiness request and its outcome.
pub mod status {
    pub use tracedecay_contracts::code_index_freshness::{
        CodeIndexReadinessTargetV1, CodeIndexReadinessWaitOutcomeV1, CodeIndexReadinessWaitV1,
    };
}
