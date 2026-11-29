//! Progress through the unmounted scopes of a registered project.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use super::StoreTelemetrySamplingRegistry;
use crate::store_maintenance::CodeGenerationRetentionOutcomeV1;

#[derive(Default)]
pub(super) struct RegisteredScopeRetentionProgressV1 {
    cursor: Option<PathBuf>,
    scopes: BTreeMap<PathBuf, CodeGenerationRetentionOutcomeV1>,
}

pub(super) type RegisteredScopeRetentionV1 =
    Arc<Mutex<HashMap<PathBuf, RegisteredScopeRetentionProgressV1>>>;

impl StoreTelemetrySamplingRegistry {
    /// Reconcile the complete unmounted inventory before selecting the next
    /// scope. Every unmounted scope keeps its round-robin turn: one may gain
    /// new generations while a sibling remains blocked. Newly discovered or
    /// newly unmounted scopes join the same traversal. The cursor advances
    /// only after an attempted unit.
    pub(crate) fn next_registered_scope_retention(
        &self,
        data_root: &Path,
        eligible_scopes: &BTreeSet<PathBuf>,
    ) -> Option<PathBuf> {
        let mut projects = self
            .registered_scope_retention
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let progress = projects.entry(data_root.to_path_buf()).or_default();
        progress
            .scopes
            .retain(|root, _| eligible_scopes.contains(root));
        for root in eligible_scopes {
            progress
                .scopes
                .entry(root.clone())
                .or_insert(CodeGenerationRetentionOutcomeV1::MoreWork);
        }
        let next = progress
            .scopes
            .keys()
            .find(|root| progress.cursor.as_ref().is_none_or(|cursor| *root > cursor))
            .or_else(|| progress.scopes.keys().next());
        let next = next.cloned();
        if next.is_none() {
            projects.remove(data_root);
        }
        next
    }

    /// One admitted store unit advances one scope. Earlier failures and
    /// unfinished collections keep the short cadence until those scopes
    /// settle; a healthy sibling cannot erase that work.
    pub(crate) fn record_registered_scope_retention(
        &self,
        data_root: &Path,
        scope_root: &Path,
        outcome: CodeGenerationRetentionOutcomeV1,
    ) -> CodeGenerationRetentionOutcomeV1 {
        let mut projects = self
            .registered_scope_retention
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let Some(progress) = projects.get_mut(data_root) else {
            // Retirement or shutdown released the traversal while the
            // admitted unit finished. A later census must restart it.
            return outcome.with_pass(CodeGenerationRetentionOutcomeV1::MoreWork);
        };
        let Some(scope) = progress.scopes.get_mut(scope_root) else {
            return outcome.with_pass(CodeGenerationRetentionOutcomeV1::MoreWork);
        };
        *scope = outcome;
        progress.cursor = Some(scope_root.to_path_buf());
        progress.scopes.values().copied().fold(
            CodeGenerationRetentionOutcomeV1::Complete,
            CodeGenerationRetentionOutcomeV1::with_pass,
        )
    }

    /// The coordinator has settled every maintenance work item. The next
    /// full journey must visit each scope again. Until then, keep completed
    /// outcomes across sibling projects' continuation ticks: recreating
    /// pending work on every visit would prevent the shared cadence settling.
    /// Completed scopes still take their ordinary round-robin turns above.
    pub fn finish_registered_scope_retention_journey(&self) {
        self.registered_scope_retention
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
    }
}
