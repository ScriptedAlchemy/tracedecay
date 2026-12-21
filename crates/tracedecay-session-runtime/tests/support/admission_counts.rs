use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub(crate) const PROVIDERS: [&str; 4] = ["claude", "codex", "opencode", "pi"];

#[derive(Default)]
pub(crate) struct AdmissionCounts {
    next_span: AtomicU64,
    pub(crate) passes: Mutex<BTreeMap<String, u64>>,
    pub(crate) records: Mutex<BTreeMap<String, u64>>,
}

pub(crate) struct AdmissionSubscriber(pub(crate) Arc<AdmissionCounts>);

#[derive(Default)]
struct CaptureFields {
    provider: Option<String>,
    records: u64,
}

impl tracing::field::Visit for CaptureFields {
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "provider" {
            self.provider = Some(value.to_owned());
        }
    }

    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        if field.name() == "records" {
            self.records = value;
        }
    }

    fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
}

impl tracing::Subscriber for AdmissionSubscriber {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        matches!(
            metadata.name(),
            "usecases.admission.capture_observation"
                | "usecases.admission.capture_observations"
                | "sessions.ingest.user.claude"
                | "sessions.ingest.user.codex"
                | "sessions.ingest.user.opencode"
                | "sessions.ingest.user.pi"
        )
    }

    fn new_span(&self, attributes: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        let name = attributes.metadata().name();
        if let Some(provider) = name.strip_prefix("sessions.ingest.user.") {
            *self
                .0
                .passes
                .lock()
                .unwrap()
                .entry(provider.to_owned())
                .or_default() += 1;
        } else {
            let mut fields = CaptureFields::default();
            attributes.record(&mut fields);
            if fields.records > 0 {
                let provider = fields.provider.expect("capture identifies its provider");
                assert!(PROVIDERS.contains(&provider.as_str()), "{provider}");
                *self.0.records.lock().unwrap().entry(provider).or_default() += fields.records;
            }
        }
        tracing::span::Id::from_u64(self.0.next_span.fetch_add(1, Ordering::Relaxed) + 1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, _: &tracing::Event<'_>) {}
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}
