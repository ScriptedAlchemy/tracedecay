//! Code-index worker settings.

/// How wide the code-index pool of an engine is. `Automatic` leaves it to
/// runtime resource admission, and `Exact` asks for that many workers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeIndexWorkerSelectionV1 {
    Automatic {},
    Exact { workers: u16 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeIndexWorkerLimitingReasonV1 {
    AutomaticAllCores,
    AutomaticHalfCores,
    ResidentMemory,
    ConfiguredExact,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CodeIndexWorkerStatusV1 {
    pub configured: CodeIndexWorkerSelectionV1,
    pub effective_workers: u16,
    pub available_logical_cpus: u16,
    pub memory_safe_workers: u16,
    pub limiting_reason: CodeIndexWorkerLimitingReasonV1,
}
