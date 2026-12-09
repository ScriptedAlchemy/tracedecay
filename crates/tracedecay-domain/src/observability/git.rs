//! Typed Git integration, stack drift, and delivery fan-out observations.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::CoverageStateV1;

pub const MAX_LOCAL_ANCHORS_V1: usize = 8;

macro_rules! closed_enum {
    ($name:ident { $($variant:ident),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
        #[serde(rename_all = "snake_case")]
        pub enum $name {
            $($variant),+
        }
    };
}

closed_enum!(IntegrationPhaseV1 {
    Ready,
    ProposalCreated,
    DryRunRequested,
    DryRunTerminal,
    ApplyRequested,
    ApplyTerminal,
    NativeIntegratedObserved,
    RequiredChecksTerminal,
    AcceptedOutcomeObserved,
    Cancelled,
    Censored,
    Unknown,
});

closed_enum!(IntegrationResultV1 {
    Succeeded,
    Conflicted,
    Rejected,
    Denied,
    Stale,
    Locked,
    Cancelled,
    TimedOut,
    Failed,
    Partial,
    EffectUnknown,
    Unsupported,
    Unknown,
});

closed_enum!(IntegrationOperationKindV1 {
    FastForward,
    MergeCommit,
    Rebase,
    CherryPick,
    StackRetarget,
    GraphOnly,
    ExternalObserved,
    Unknown,
});

closed_enum!(IntegrationScopeClassV1 {
    Worktree,
    BranchStack,
    Repository,
    External,
    Unknown,
});

closed_enum!(IntegrationOwnerReceiptV1 {
    GitApply,
    NativeGitObservation,
    ExternalProvider,
    None,
});

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct GitIntegrationTransition {
    pub phase: IntegrationPhaseV1,
    pub result: IntegrationResultV1,
    pub operation: IntegrationOperationKindV1,
    pub source_scope: IntegrationScopeClassV1,
    pub target_scope: IntegrationScopeClassV1,
    pub dependency_commits_eligible: u16,
    pub dependency_commits_observed: u16,
    pub required_checks_eligible: u16,
    pub required_checks_observed: u16,
    pub owner_receipt: IntegrationOwnerReceiptV1,
    pub coverage: CoverageStateV1,
    pub local_anchor_refs: Vec<String>,
}

impl GitIntegrationTransition {
    pub fn validate(&self) -> Result<(), &'static str> {
        validate_anchors(&self.local_anchor_refs)?;
        if self.dependency_commits_observed > self.dependency_commits_eligible
            || self.required_checks_observed > self.required_checks_eligible
        {
            return Err("integration_coverage");
        }
        if self.phase == IntegrationPhaseV1::ApplyRequested
            && !matches!(
                self.operation,
                IntegrationOperationKindV1::FastForward
                    | IntegrationOperationKindV1::MergeCommit
                    | IntegrationOperationKindV1::CherryPick
            )
        {
            return Err("integration_apply_owner");
        }
        if self.phase == IntegrationPhaseV1::NativeIntegratedObserved
            && !matches!(
                self.owner_receipt,
                IntegrationOwnerReceiptV1::NativeGitObservation
                    | IntegrationOwnerReceiptV1::ExternalProvider
            )
        {
            return Err("integration_native_receipt");
        }
        Ok(())
    }
}

#[derive(
    Clone, Copy, Debug, Deserialize, Eq, JsonSchema, Ord, PartialEq, PartialOrd, Serialize,
)]
#[serde(rename_all = "snake_case")]
pub enum StackDriftKindV1 {
    HeadAdvanced,
    BaseAdvanced,
    MergeBaseChanged,
    Retargeted,
    Superseded,
}

closed_enum!(IntervalStateV1 { Open, Closed });

closed_enum!(DurationBucketV1 {
    Under1m,
    From1mTo5m,
    From5mTo15m,
    From15mTo1h,
    From1hTo4h,
    From4hTo24h,
    From1dTo7d,
    Over7d,
});

impl DurationBucketV1 {
    pub const fn from_micros(micros: u64) -> Self {
        const MINUTE: u64 = 60_000_000;
        const HOUR: u64 = 60 * MINUTE;
        const DAY: u64 = 24 * HOUR;
        match micros {
            value if value < MINUTE => Self::Under1m,
            value if value < 5 * MINUTE => Self::From1mTo5m,
            value if value < 15 * MINUTE => Self::From5mTo15m,
            value if value < HOUR => Self::From15mTo1h,
            value if value < 4 * HOUR => Self::From1hTo4h,
            value if value < DAY => Self::From4hTo24h,
            _ => Self::Over7d,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct GitStackDrift {
    pub kind: StackDriftKindV1,
    pub state: IntervalStateV1,
    pub first_observed_micros: i64,
    pub terminal_micros: Option<i64>,
    pub age_bucket: DurationBucketV1,
    pub coverage: CoverageStateV1,
}

impl GitStackDrift {
    /// An open interval has no terminal observation; a closed interval cannot
    /// precede its first observation.
    pub fn validate(&self) -> Result<(), &'static str> {
        match (self.state, self.terminal_micros) {
            (IntervalStateV1::Open, None) => Ok(()),
            (IntervalStateV1::Closed, Some(terminal)) if terminal >= self.first_observed_micros => {
                Ok(())
            }
            _ => Err("stack_drift_interval"),
        }
    }
}

closed_enum!(DeliverySurfaceFamilyV1 {
    Hook,
    Mcp,
    Lsp,
    Dashboard,
    Cli,
    Other,
});

closed_enum!(DeliveryEventClassV1 {
    OperationAccepted,
    OperationProgress,
    OperationTerminal,
    Diagnostic,
    Activity,
    Other,
});

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DeliveryFanout {
    pub event_class: DeliveryEventClassV1,
    pub surface: DeliverySurfaceFamilyV1,
    pub eligible: u16,
    pub attempted: u16,
    pub delivered: u16,
    pub deduplicated: u16,
    pub dropped: u16,
    pub unknown: u16,
}

impl DeliveryFanout {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.attempted > self.eligible
            || self
                .delivered
                .saturating_add(self.deduplicated)
                .saturating_add(self.dropped)
                .saturating_add(self.unknown)
                > self.attempted
        {
            return Err("delivery_fanout_counts");
        }
        Ok(())
    }
}

pub(super) fn validate_anchors(anchors: &[String]) -> Result<(), &'static str> {
    if anchors.len() > MAX_LOCAL_ANCHORS_V1
        || anchors
            .iter()
            .any(|anchor| validate_local_ref(anchor).is_err())
    {
        return Err("local_anchor_refs");
    }
    Ok(())
}

/// Validates a canonical local receipt or evidence reference.
pub fn validate_local_ref(value: &str) -> Result<(), &'static str> {
    if !crate::canonical_text::is_canonical_text_within(value, 128)
        || !value.starts_with(|character: char| character.is_ascii_lowercase())
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b':' | b'-' | b'_'))
    {
        return Err("local_ref");
    }
    Ok(())
}

pub(super) fn validate_revision(value: &str) -> Result<(), &'static str> {
    if crate::canonical_text::is_canonical_text_within(value, 96) {
        Ok(())
    } else {
        Err("revision")
    }
}
