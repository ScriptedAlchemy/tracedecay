use std::net::TcpListener;
use std::panic::{AssertUnwindSafe, catch_unwind};

use tracing_subscriber::layer::SubscriberExt;

use crate::dashboard_api_support::*;

/// Short enough to keep the journey fast; the server never answers, so any
/// client timeout exercises the same path as the 4 s agent.
const CLIENT_TIMEOUT: Duration = Duration::from_millis(150);

fn panic_text(payload: Box<dyn std::any::Any + Send>) -> String {
    payload
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| {
            payload
                .downcast_ref::<&str>()
                .map(|text| (*text).to_owned())
        })
        .unwrap_or_else(|| "non-string panic payload".to_owned())
}

#[test]
fn a_configuration_request_that_never_reaches_the_handler_says_so() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind stalled configuration fixture");
    let address = listener.local_addr().expect("stalled fixture address");
    // Leave the connection queued on the listener without dispatching it.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let agent = http_agent_with_timeout(CLIENT_TIMEOUT);
    let url = format!("http://{address}/api/application/configuration/configuration_set");
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        post_configuration_json(&agent, &url, &serde_json::json!({}), runtime.handle().id())
    }));
    drop(listener);

    let message = panic_text(outcome.expect_err("an unanswered configuration_set times out"));
    assert!(
        message.starts_with(&format!("POST {url} (with body) failed: timeout")),
        "{message}"
    );
    assert!(
        message.contains("no configuration phase observed on this dashboard"),
        "{message}"
    );
    assert!(
        message.contains("cpus=") && message.contains("loadavg="),
        "{message}"
    );
}

#[test]
fn a_stalled_configuration_request_names_the_daemon_phase_still_open() {
    let phases = Arc::new(ConfigurationPhases::default());
    let subscriber =
        tracing_subscriber::registry().with(ConfigurationPhaseLayer(Arc::clone(&phases)));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let other = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    tracing::subscriber::with_default(subscriber, || {
        let sent = Instant::now();
        let _entered = runtime.enter();
        let execute = tracing::trace_span!("daemon.service.configuration.execute");
        drop(tracing::trace_span!("daemon.service.configuration.apply"));
        let _other = other.enter();
        let _unrelated = tracing::trace_span!("daemon.service.configuration.reconcile");

        let diagnosis = phases.diagnose(runtime.handle().id(), sent, Instant::now());
        assert!(diagnosis.contains("execute open for"), "{diagnosis}");
        assert!(diagnosis.contains("apply took"), "{diagnosis}");
        assert!(!diagnosis.contains("reconcile"), "{diagnosis}");

        drop(execute);
        let diagnosis = phases.diagnose(runtime.handle().id(), sent, Instant::now());
        assert!(diagnosis.contains("execute took"), "{diagnosis}");
        assert!(!diagnosis.contains("open for"), "{diagnosis}");
    });
}
