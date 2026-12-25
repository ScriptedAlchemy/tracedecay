use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};
use tracedecay_domain::UtcMicros;

use super::StorageRuntimeContractErrorV1;
use super::identity::{canonical_id, validate_canonical_id};

canonical_id!(RuntimeDeadlineIdV1, "runtime deadline id");
canonical_id!(RuntimeCancellationIdV1, "runtime cancellation id");

/// Application-owned deadline identity propagated unchanged for correlation.
///
/// Expiry is deliberately not represented as wall-clock time here. The caller
/// owns the monotonic deadline budget and exposes only its current decision
/// through `RuntimeRequestProbeV1`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RuntimeDeadlineV1 {
    pub deadline_id: RuntimeDeadlineIdV1,
}

/// Stable cancellation-token identity. A generation prevents a reset or reused
/// token from cancelling work admitted under an earlier generation.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RuntimeCancellationIdentityV1 {
    pub cancellation_id: RuntimeCancellationIdV1,
    pub generation: u64,
}

impl RuntimeCancellationIdentityV1 {
    pub fn validate(&self) -> Result<(), StorageRuntimeContractErrorV1> {
        if self.generation == 0 {
            return Err(StorageRuntimeContractErrorV1::Zero {
                field: "runtime cancellation generation",
            });
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for RuntimeCancellationIdentityV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Wire {
            cancellation_id: RuntimeCancellationIdV1,
            generation: u64,
        }

        let wire = Wire::deserialize(deserializer)?;
        let identity = Self {
            cancellation_id: wire.cancellation_id,
            generation: wire.generation,
        };
        identity.validate().map_err(serde::de::Error::custom)?;
        Ok(identity)
    }
}

/// Caller-owned interruption identities. Runtime adapters observe the current
/// monotonic decision through the probe passed to the async port; they do not
/// create a second deadline, clock, or cancellation authority.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RuntimeRequestControlV1 {
    pub requested_at: UtcMicros,
    pub deadline: RuntimeDeadlineV1,
    pub cancellation: RuntimeCancellationIdentityV1,
}

impl RuntimeRequestControlV1 {
    pub fn validate(&self) -> Result<(), StorageRuntimeContractErrorV1> {
        self.cancellation.validate()
    }
}

impl<'de> Deserialize<'de> for RuntimeRequestControlV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Wire {
            requested_at: UtcMicros,
            deadline: RuntimeDeadlineV1,
            cancellation: RuntimeCancellationIdentityV1,
        }

        let wire = Wire::deserialize(deserializer)?;
        let control = Self {
            requested_at: wire.requested_at,
            deadline: wire.deadline,
            cancellation: wire.cancellation,
        };
        control.validate().map_err(serde::de::Error::custom)?;
        Ok(control)
    }
}

/// One caller-owned monotonic interruption decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuntimeInterruptionV1 {
    Cancelled,
    DeadlineExceeded,
}

/// Live observation of the caller-owned cancellation token and monotonic
/// deadline budget.
///
/// Both identities must equal those carried by the request. Once
/// `interruption` returns a decision, implementations must return that same
/// decision on every later poll. Adapters poll immediately before and
/// after each call; those calls are not mid-call interruptible.
pub trait RuntimeRequestProbeV1: Send + Sync {
    fn cancellation_identity(&self) -> &RuntimeCancellationIdentityV1;
    fn deadline_identity(&self) -> &RuntimeDeadlineV1;
    fn interruption(&self) -> Option<RuntimeInterruptionV1>;

    /// Atomically arbitrates cancellation against the sole irreversible
    /// durable commit. A probe must return `true` at most once across every
    /// context that shares it. Read-only probes return `false`.
    fn try_begin_commit(&self) -> bool;
}
