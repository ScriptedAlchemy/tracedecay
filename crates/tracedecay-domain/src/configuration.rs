//! Profile identity and code-index worker settings.

use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};

use crate::canonical_text::{validate_canonical_string, validated_string_newtype};
use crate::research::DomainError;

validated_string_newtype!(
    schema,
    DomainError,
    validate_canonical_string;
    UserProfileId => "user profile id",
);

/// Profile-level worker-count intent for the process-wide code-index pool.
/// `Automatic` delegates the concrete count to runtime resource admission;
/// `Exact` persists an operator-requested positive worker count.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "snake_case", tag = "mode")]
pub enum CodeIndexWorkerSelectionV1 {
    Automatic {},
    Exact { workers: u16 },
}

impl Default for CodeIndexWorkerSelectionV1 {
    fn default() -> Self {
        Self::Automatic {}
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CodeIndexWorkerLimitingReasonV1 {
    AutomaticAllCores,
    AutomaticHalfCores,
    ResidentMemory,
    ConfiguredExact,
    EnvironmentOverride,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexWorkerStatusV1 {
    pub configured: CodeIndexWorkerSelectionV1,
    pub environment_override_workers: Option<u16>,
    pub effective_workers: u16,
    pub available_logical_cpus: u16,
    pub memory_safe_workers: u16,
    pub limiting_reason: CodeIndexWorkerLimitingReasonV1,
}

impl CodeIndexWorkerSelectionV1 {
    pub fn validate(self) -> Result<(), DomainError> {
        if matches!(self, Self::Exact { workers: 0 }) {
            return Err(DomainError::NonCanonical {
                field: "code index worker count",
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod code_index_worker_selection_tests {
    use super::{
        CodeIndexWorkerLimitingReasonV1, CodeIndexWorkerSelectionV1, CodeIndexWorkerStatusV1,
    };

    #[test]
    fn tagged_contract_is_stable_and_zero_exact_is_noncanonical() {
        assert_eq!(
            serde_json::to_value(CodeIndexWorkerSelectionV1::Automatic {}).unwrap(),
            serde_json::json!({ "mode": "automatic" })
        );
        assert_eq!(
            serde_json::to_value(CodeIndexWorkerSelectionV1::Exact { workers: 64 }).unwrap(),
            serde_json::json!({ "mode": "exact", "workers": 64 })
        );
        assert!(CodeIndexWorkerSelectionV1::Automatic {}.validate().is_ok());
        assert!(
            CodeIndexWorkerSelectionV1::Exact { workers: 1 }
                .validate()
                .is_ok()
        );
        assert!(
            CodeIndexWorkerSelectionV1::Exact { workers: 0 }
                .validate()
                .is_err()
        );

        assert_eq!(
            serde_json::to_value(CodeIndexWorkerStatusV1 {
                configured: CodeIndexWorkerSelectionV1::Automatic {},
                environment_override_workers: None,
                effective_workers: 64,
                available_logical_cpus: 128,
                memory_safe_workers: 80,
                limiting_reason: CodeIndexWorkerLimitingReasonV1::AutomaticHalfCores,
            })
            .unwrap(),
            serde_json::json!({
                "configured": { "mode": "automatic" },
                "environment_override_workers": null,
                "effective_workers": 64,
                "available_logical_cpus": 128,
                "memory_safe_workers": 80,
                "limiting_reason": "automatic_half_cores"
            })
        );
    }

    #[test]
    fn tagged_contract_rejects_fields_owned_by_another_mode_or_future_fields() {
        assert!(
            serde_json::from_value::<CodeIndexWorkerSelectionV1>(serde_json::json!({
                "mode": "automatic",
                "workers": 8
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<CodeIndexWorkerSelectionV1>(serde_json::json!({
                "mode": "exact",
                "workers": 8,
                "worker": 9
            }))
            .is_err()
        );
    }

    #[test]
    fn generated_schema_closes_every_tagged_variant() {
        let schema = serde_json::to_value(schemars::schema_for!(CodeIndexWorkerSelectionV1))
            .expect("selection schema");
        let variants = schema["oneOf"].as_array().expect("tagged variants");

        assert_eq!(variants.len(), 2);
        assert!(
            variants
                .iter()
                .all(|variant| variant["additionalProperties"] == serde_json::Value::Bool(false))
        );
    }
}
