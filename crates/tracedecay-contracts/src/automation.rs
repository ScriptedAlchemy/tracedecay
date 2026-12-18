//! Automation records the runtime persists and the inspection tools return:
//! run ledger rows and managed-skill packages with their usage summaries.

mod fact_proposal;
mod managed_skills;
mod run_ledger;

pub use fact_proposal::{
    SessionFactProposal, SessionFactSourceSpan, SessionFactTrust, session_fact_proposal_schema,
};
pub use managed_skills::{
    ManagedSkill, ManagedSkillMaterializationScope, ManagedSkillMetadata, ManagedSkillProvenance,
    ManagedSkillSource, ManagedSkillState, ManagedSupportFile, SkillImprovementRecommendation,
    SkillInstallTarget, SkillStaleRecommendation, SkillUsageRecord, default_managed_skill_targets,
};
pub use run_ledger::{
    AgentTaskFailureClass, AgentTaskKind, AgentTaskRetryAttempt, AutomationRunArtifact,
    AutomationRunArtifactKind, AutomationRunLedgerRecord, AutomationRunStatus, AutomationTrigger,
};
