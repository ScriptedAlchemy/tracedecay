//! Parse-before-scan and typed-assessment contract tests.
//!
//! Every format case here uses the same placeholder value under a
//! semantically sensitive key. The value is deliberately ordinary, no
//! credential prefix, no digits, below the entropy floor, and every case first
//! asserts that the pre-existing raw sweep leaves it untouched. A case only
//! passes because the payload was parsed and the *field* was understood.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::ParseLimits;
use super::assessment::{
    SanitizationAssessmentV1, SanitizationComparisonSetV1, SanitizationHeuristicScaleV1,
    SanitizationRankComponentV1, SanitizationScaleRevisionV1,
};
use super::detect::{
    DetectionConfidenceV1, DetectionError, PrivacyDetectorV1, SanitizationActionV1,
    SanitizationFindingV1, redact_sensitive_values,
};
use super::structured::StructuredTextFormatV1;
use super::structured_text::{
    CodeSourceShapeV1, LCM_PAYLOAD_SANITIZER_VERSION_V1, StructuredTextSanitizationV1,
    lcm_payload_detector_revision, quarantine_lcm_payload_text, sanitize_code_source_bytes,
    sanitize_lcm_payload_text, sanitize_provider_metadata_text, sanitize_structured_text,
};

mod code_shape;
mod key_redaction;

/// Ordinary words: no credential prefix, no digits, shorter than the entropy
/// floor, and containing no substring the credential patterns know.
const PLACEHOLDER: &str = "unit-test-placeholder-value";

#[test]
fn code_source_keeps_benchmark_counters_and_digest_metadata() {
    // A second key trips the entropy detector and exercises the parsed rewrite
    // and its final JSON validation.
    let raw = r#"{
        "verificationTotals": {
            "T3CasePasses": 3840,
            "traceDecayHarnessAndSdkTestPasses": 960,
            "bypassCount": 0,
            "compass": 1
        },
        "identicalPathsAndSha256BetweenPhysicalLayouts": 8197,
        "sentryAssetSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }"#;
    let (bytes, _) = sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
        .expect("benchmark metadata can be indexed")
        .into_parts();
    let original: Value = serde_json::from_str(raw).unwrap();
    let sanitized: Value = serde_json::from_slice(&bytes).unwrap();
    for key in ["verificationTotals", "sentryAssetSha256"] {
        assert_eq!(sanitized[key], original[key]);
    }
}

#[test]
fn credential_field_names_protect_short_values_at_word_boundaries() {
    for key in ["password", "passwd", "apiKey", "AUTH_TOKEN", "pass"] {
        let raw = format!(r#"{{"{key}":"x"}}"#);
        let checked = sanitize_lcm_payload_text(&raw).expect("credential value can be redacted");
        assert_eq!(
            serde_json::from_str::<Value>(checked.sanitized_text()).unwrap()[key],
            "[TraceDecay redacted: sensitive field]",
            "{key}"
        );
    }
}

/// `pass` names a credential only as an identifier (`pass`, `DB_PASS`,
/// `smtpPass`). In a prose key it is the verb, and a session summary's
/// "All tests pass:" bullet must stay searchable rather than quarantine the
/// whole message as a credential-bearing document.
#[test]
fn prose_keys_ending_in_pass_are_not_credential_fields() {
    let raw = "2. Results:\n   - All tests pass: npm test 21 pass, and test:federation \
               passes for Node disk and HTTP.\n";
    let checked = sanitize_lcm_payload_text(raw).expect("a prose summary is not a credential");
    assert_eq!(checked.sanitized_text(), raw);
    assert!(checked.findings().is_empty(), "{:?}", checked.findings());

    for key in ["DB_PASS", "smtpPass", "db-pass"] {
        let raw = format!(r#"{{"{key}":"x"}}"#);
        let checked = sanitize_lcm_payload_text(&raw).expect("credential value can be redacted");
        assert_eq!(
            serde_json::from_str::<Value>(checked.sanitized_text()).unwrap()[key],
            "[TraceDecay redacted: sensitive field]",
            "{key}"
        );
    }
}

fn raw_sweep(text: &str) -> String {
    redact_sensitive_values(Value::String(text.to_owned()), &BTreeSet::new(), &[])
        .expect("raw sweep runs")
        .payload
        .as_str()
        .expect("raw sweep keeps text")
        .to_owned()
}

fn assert_detected_only_by_parsing(
    raw: &str,
    expected: StructuredTextFormatV1,
    expected_sanitized: &str,
) {
    assert!(
        raw_sweep(raw).contains(PLACEHOLDER),
        "the raw sweep already caught this value, so the parse proves nothing"
    );

    let scanned = sanitize_structured_text(raw).expect("structured scan runs");
    assert_eq!(scanned.format(), Some(expected));
    assert!(
        !scanned.sanitized_text().contains(PLACEHOLDER),
        "parsed sensitive field survived sanitization: {}",
        scanned.sanitized_text()
    );
    assert_eq!(scanned.sanitized_text(), expected_sanitized);
    assert!(
        scanned
            .findings()
            .iter()
            .any(|finding| finding.detector() == PrivacyDetectorV1::SensitiveField),
        "no sensitive-field finding was reported"
    );
    assert!(
        !scanned
            .findings()
            .iter()
            .any(|finding| serde_json::to_string(finding)
                .expect("serialize finding")
                .contains(PLACEHOLDER)),
        "a finding reproduced the detected value"
    );

    let replayed = sanitize_structured_text(scanned.sanitized_text()).expect("replay scan runs");
    assert_eq!(
        replayed.sanitized_text(),
        scanned.sanitized_text(),
        "sanitizing the sanitized payload must be a fixed point"
    );
}

#[test]
fn yaml_sensitive_field_is_detected_only_after_parsing() {
    assert_detected_only_by_parsing(
        &format!("vault:\n  vault_passphrase: {PLACEHOLDER}\n  region: us-east\n"),
        StructuredTextFormatV1::Yaml,
        "vault:\n  vault_passphrase: TraceDecay-redacted-sensitive-field\n  region: us-east\n",
    );
}

#[test]
fn yaml_document_markers_do_not_hide_sensitive_fields_from_the_format_probe() {
    assert_detected_only_by_parsing(
        &format!("---\nvault_passphrase: {PLACEHOLDER}\n...\n"),
        StructuredTextFormatV1::Yaml,
        "---\nvault_passphrase: TraceDecay-redacted-sensitive-field\n...\n",
    );
}

#[test]
fn yaml_tags_reach_the_canonical_parser_before_sensitive_field_scanning() {
    assert_detected_only_by_parsing(
        &format!("---\nprovider: !ProviderConfig\n  vault_passphrase: {PLACEHOLDER}\n"),
        StructuredTextFormatV1::Yaml,
        "---\nprovider: !ProviderConfig\n  vault_passphrase: TraceDecay-redacted-sensitive-field\n",
    );
}

#[test]
fn toml_sensitive_field_is_detected_only_after_parsing() {
    assert_detected_only_by_parsing(
        &format!("[vault]\nregion = \"us-east\"\nvault_passphrase = \"{PLACEHOLDER}\"\n"),
        StructuredTextFormatV1::Toml,
        "[vault]\nregion = \"us-east\"\nvault_passphrase = \"TraceDecay-redacted-sensitive-field\"\n",
    );
}

#[test]
fn dotenv_sensitive_field_is_detected_only_after_parsing() {
    assert_detected_only_by_parsing(
        &format!("# deployment\nREGION=us-east\nVAULT_PASSPHRASE={PLACEHOLDER}\n"),
        StructuredTextFormatV1::Dotenv,
        "# deployment\nREGION=us-east\nVAULT_PASSPHRASE=TraceDecay-redacted-sensitive-field\n",
    );
}

#[test]
fn url_query_sensitive_field_is_detected_only_after_parsing() {
    assert_detected_only_by_parsing(
        &format!("https://example.test/callback?region=us-east&vault_passphrase={PLACEHOLDER}"),
        StructuredTextFormatV1::Url,
        "https://example.test/callback?region=us-east&vault_passphrase=TraceDecay-redacted-sensitive-field",
    );
}

#[test]
fn http_header_sensitive_field_is_detected_only_after_parsing() {
    assert_detected_only_by_parsing(
        &format!(
            "GET /v1/session HTTP/1.1\nHost: example.test\nX-Vault_Passphrase: {PLACEHOLDER}\n"
        ),
        StructuredTextFormatV1::HttpHeaders,
        "GET /v1/session HTTP/1.1\nHost: example.test\nX-Vault_Passphrase: TraceDecay-redacted-sensitive-field\n",
    );
}

#[test]
fn url_userinfo_password_keeps_the_url_parseable() {
    // The raw rule finds this too. The parse still names the field, and its
    // marker keeps the rest of the URL intact.
    let raw = format!("postgres://service:{PLACEHOLDER}@db.example.test/app");
    assert!(!raw_sweep(&raw).contains(PLACEHOLDER));
    let scanned = sanitize_structured_text(&raw).expect("structured scan runs");
    assert_eq!(scanned.format(), Some(StructuredTextFormatV1::Url));
    let sanitized = "postgres://service:TraceDecay-redacted-sensitive-field@db.example.test/app";
    assert_eq!(scanned.sanitized_text(), sanitized);
    let replayed = sanitize_structured_text(sanitized).expect("replay scan runs");
    assert_eq!(replayed.sanitized_text(), sanitized);
}

#[test]
fn url_password_rule_matches_the_fixture_shared_with_javascript() {
    let fixture: Value = serde_json::from_str(include_str!("../tests/fixtures/url-passwords.json"))
        .expect("fixture parses");
    let sanitize = |text: &str| {
        let result = sanitize_code_source_bytes(text.as_bytes(), CodeSourceShapeV1::CodeOrProse)
            .expect("source sanitizes");
        String::from_utf8(result.sanitized_bytes().to_vec()).expect("sanitized UTF-8")
    };
    let redacted = fixture["redacted"].as_array().expect("redacted cases");
    let unchanged = fixture["unchanged"].as_array().expect("unchanged cases");
    assert!(!redacted.is_empty() && !unchanged.is_empty());
    for case in redacted {
        let expected = case["redacted"].as_str().expect("expected text");
        let actual = sanitize(case["text"].as_str().expect("case text"));
        assert_eq!(actual, expected, "{}", case["name"]);
        assert_eq!(sanitize(&actual), actual, "{} is stable", case["name"]);
    }
    for case in unchanged {
        let text = case.as_str().expect("case text");
        assert_eq!(sanitize(text), text);
    }
}

#[test]
fn url_password_in_a_data_file_does_not_withhold_the_file() {
    let password = "hunter-2";
    let url = format!("postgres://app:{password}@db.example.test:5432/main");
    for source in [
        format!("services:\n  api:\n    port: 80\n    database: {url}\n    name: kept\n"),
        format!(
            "services:\n  api:\n    environment:\n      - DATABASE_URL={url}\n      - NAME=kept\n"
        ),
        format!("{{\"database\": \"{url}\", \"name\": \"kept\"}}\n"),
        format!("name = \"kept\"\n[database]\nurl = \"{url}\"\n"),
        format!("DATABASE_URL={url}\nNAME=kept\n"),
    ] {
        let result =
            sanitize_code_source_bytes(source.as_bytes(), CodeSourceShapeV1::StructuredData)
                .expect("the file stays indexable");
        let sanitized = String::from_utf8(result.sanitized_bytes().to_vec()).expect("UTF-8");
        assert!(!sanitized.contains(password), "{sanitized}");
        assert!(sanitized.contains("kept"), "{sanitized}");
    }
}

#[test]
fn decoded_url_values_are_inspected_as_well_as_raw_bytes() {
    // Percent encoding hides the separator the bearer pattern needs, so the raw
    // bytes carry no match. Only the decoded value does, and the key is not
    // sensitive, so nothing but decoding can find this.
    let encoded = "Bearer%20AAAABBBBCCCCDDDD";
    let raw = format!("https://example.test/callback?state={encoded}");
    assert!(raw_sweep(&raw).contains(encoded));

    let scanned = sanitize_structured_text(&raw).expect("structured scan runs");
    assert_eq!(scanned.format(), Some(StructuredTextFormatV1::Url));
    assert!(!scanned.sanitized_text().contains(encoded));
    assert_eq!(
        scanned.sanitized_text(),
        "https://example.test/callback?state=TraceDecay-redacted-sensitive-field"
    );
    assert!(
        scanned
            .findings()
            .iter()
            .any(|finding| finding.detector() == PrivacyDetectorV1::SensitiveField)
    );
}

#[test]
fn percent_encoded_url_query_keys_are_classified_before_redaction() {
    let raw =
        format!("https://example.test/callback?vault%5Fpassphrase={PLACEHOLDER}&region=us-east");
    assert!(raw_sweep(&raw).contains(PLACEHOLDER));

    let scanned = sanitize_structured_text(&raw).expect("structured scan runs");

    assert_eq!(scanned.format(), Some(StructuredTextFormatV1::Url));
    assert!(!scanned.sanitized_text().contains(PLACEHOLDER));
    assert_eq!(
        scanned.sanitized_text(),
        "https://example.test/callback?vault%5Fpassphrase=TraceDecay-redacted-sensitive-field&region=us-east"
    );
}

#[test]
fn malformed_structured_input_is_quarantined_after_a_best_effort_raw_redaction() {
    let credential = ["sk", "-test-", "1234567890abcdef"].concat();
    let raw = format!("vault:\n  rotation: {credential}\n  broken: [unclosed\n");

    let scanned = sanitize_structured_text(&raw).expect("structured scan runs");

    assert_eq!(
        scanned.format(),
        None,
        "input that does not parse whole must not claim a structural parse"
    );
    assert!(!scanned.sanitized_text().contains(&credential));
    assert_eq!(
        scanned.sanitized_text(),
        "vault:\n  rotation: [TraceDecay redacted: exact credential]\n  broken: [unclosed\n"
    );
    assert!(
        scanned
            .quarantine_findings()
            .iter()
            .any(|finding| finding.detector() == PrivacyDetectorV1::MalformedRecord),
        "malformed structured input must not downgrade to a raw-only scan"
    );
    assert!(
        scanned
            .findings()
            .iter()
            .any(|finding| finding.detector() == PrivacyDetectorV1::ExactCredential)
    );
}

fn assert_structured_input_is_quarantined(case: &str, raw: &str) {
    let scanned = sanitize_structured_text(raw).expect("structured scan returns quarantine");
    assert!(
        scanned.quarantine_findings().iter().any(|finding| {
            finding.detector() == PrivacyDetectorV1::MalformedRecord
                && finding.action() == SanitizationActionV1::Quarantined
        }),
        "{case}: structured-looking input must not downgrade to a raw-only scan"
    );
    assert!(
        sanitize_provider_metadata_text(raw).is_none(),
        "{case}: quarantined provider metadata must not be persisted"
    );
}

/// Every malformed shape that must quarantine rather than degrade to a raw
/// sweep. Each case carries its format name so a failure still names the shape
/// that broke. The table is a fixed-size array: it can never iterate empty.
#[test]
fn malformed_structured_shapes_with_ordinary_sensitive_values_are_quarantined() {
    let cases: [(&str, String); 6] = [
        (
            "malformed yaml (unclosed sequence)",
            format!("vault_passphrase: {PLACEHOLDER}\n  broken: [unclosed\n"),
        ),
        (
            "malformed toml table",
            format!("[vault]\nvault_passphrase = {PLACEHOLDER}\nbroken = [\n"),
        ),
        (
            "malformed dotenv assignment",
            format!("VAULT_PASSPHRASE={PLACEHOLDER}\nthis is not an assignment\n"),
        ),
        (
            "malformed toml assignment",
            format!("vault_passphrase = \"{PLACEHOLDER}\"\nthis is not TOML\n"),
        ),
        (
            "duplicate json sensitive keys",
            format!(
                r#"{{"vault_passphrase":"{PLACEHOLDER}","vault_passphrase":"safe-replacement"}}"#
            ),
        ),
        (
            "duplicate yaml sensitive keys",
            format!("vault_passphrase: {PLACEHOLDER}\nvault_passphrase: safe-replacement\n"),
        ),
    ];

    for (format_name, raw) in &cases {
        assert!(
            raw_sweep(raw).contains(PLACEHOLDER),
            "{format_name}: the raw sweep already caught this value, so the parse proves nothing"
        );
        assert_structured_input_is_quarantined(format_name, raw);
    }
}

#[test]
fn yaml_decoy_comment_mentioning_the_key_does_not_redirect_the_redaction_span() {
    // Line 1 is a decoy: it mentions the key name in a comment, well before
    // the real `vault_passphrase:` assignment. An unanchored `raw.find(key)`
    // would match the decoy and redact its (harmless) comment line while the
    // real value, a YAML folded scalar spread across the following two
    // lines, sails through untouched. A folded scalar's decoded value
    // differs from its raw bytes (folding turns newlines into spaces), so
    // byte-for-byte value location also fails and the key-line-tail
    // fallback is the only thing standing between this secret and the
    // sanitized output. The fallback cannot redact content that lives on
    // lines after the key's own line, so the correct outcome is quarantine,
    // never a silent redaction of the wrong (decoy) span.
    let raw = "# rotate the vault_passphrase monthly\nvault_passphrase: >\n  line-one-of-secret\n  line-two-of-secret\nregion: us-east\n";

    let scanned = sanitize_structured_text(raw).expect("structured scan runs");
    assert!(
        scanned
            .quarantine_findings()
            .iter()
            .any(|finding| finding.detector() == PrivacyDetectorV1::SensitiveField),
        "an unlocatable sensitive field must be quarantined, not silently marked redacted"
    );
    assert!(
        !scanned
            .findings()
            .iter()
            .any(|finding| finding.action() == SanitizationActionV1::Redacted
                && finding.detector() == PrivacyDetectorV1::SensitiveField),
        "the decoy must never be reported as a successful redaction of the real field"
    );
    assert!(
        sanitize_provider_metadata_text(raw).is_none(),
        "a field the parser cannot precisely locate must fail closed, not leak the folded secret"
    );
}

/// Sanitizes `raw` and asserts the result is still JSON, labelled JSON, and
/// decodes to `expected`.
fn assert_redacts_to_json(raw: &str, expected: Value) -> StructuredTextSanitizationV1 {
    let scanned = sanitize_structured_text(raw).expect("structured scan runs");
    assert_eq!(scanned.format(), Some(StructuredTextFormatV1::Json));
    let reparsed: Value =
        serde_json::from_str(scanned.sanitized_text()).expect("sanitized JSON stays valid JSON");
    assert_eq!(reparsed, expected);
    scanned
}

#[test]
fn json_decoy_key_mentioned_in_an_earlier_string_value_does_not_redirect_the_redaction_span() {
    // "note" is a decoy: it mentions the key name inside an earlier string
    // value, well before the real `"vault_passphrase"` assignment. JSON
    // escapes the real value's embedded newline as `\n` (two ASCII bytes),
    // so the decoded value never matches the raw bytes byte-for-byte and
    // location falls back to the key-line-tail heuristic. An unanchored
    // search would match the decoy inside "note" and redact only that line,
    // leaving the real secret on the next line completely untouched.
    let raw = "{\n  \"note\": \"remember to rotate the vault_passphrase weekly\",\n  \"vault_passphrase\": \"line-one-marker\\nline-two-marker\",\n  \"region\": \"us-east\"\n}\n";

    let scanned = assert_redacts_to_json(
        raw,
        json!({
            "note": "remember to rotate the vault_passphrase weekly",
            "vault_passphrase": "TraceDecay-redacted-sensitive-field",
            "region": "us-east",
        }),
    );
    assert_eq!(
        scanned.sanitized_text(),
        "{\n  \"note\": \"remember to rotate the vault_passphrase weekly\",\n  \"vault_passphrase\": \"TraceDecay-redacted-sensitive-field\",\n  \"region\": \"us-east\"\n}\n",
    );
    assert!(
        scanned
            .findings()
            .iter()
            .any(|finding| finding.detector() == PrivacyDetectorV1::SensitiveField),
        "the real field must still be reported as a sensitive-field finding"
    );
}

#[test]
fn json_numeric_sensitive_value_is_redacted_to_a_json_string() {
    let raw = "{\n  \"vault_password\": 48151623,\n  \"region\": \"us-east\"\n}\n";

    let scanned = assert_redacts_to_json(
        raw,
        json!({
            "vault_password": "TraceDecay-redacted-sensitive-field",
            "region": "us-east",
        }),
    );
    let replayed = sanitize_structured_text(scanned.sanitized_text()).expect("replay scan runs");
    assert_eq!(replayed.sanitized_text(), scanned.sanitized_text());
}

#[test]
fn json_number_the_decoder_respells_is_replaced_at_its_own_token() {
    // `1e3` decodes to `1000.0`, which never occurs in the text. The parser's
    // own span replaces exactly the number, leaving the trailing comma.
    let raw = "{\n  \"vault_password\": 1e3,\n  \"region\": \"us-east\"\n}\n";

    let scanned = assert_redacts_to_json(
        raw,
        json!({
            "vault_password": "TraceDecay-redacted-sensitive-field",
            "region": "us-east",
        }),
    );
    assert_eq!(
        scanned.sanitized_text(),
        "{\n  \"vault_password\": \"TraceDecay-redacted-sensitive-field\",\n  \"region\": \"us-east\"\n}\n",
    );
}

#[test]
fn json_escaped_credential_under_an_ordinary_key_is_redacted_at_its_token() {
    let raw = "{\n  \"note\": \"sk-test-\\u0031234567890abcdef\",\n  \"region\": \"us-east\"\n}\n";

    let scanned = assert_redacts_to_json(
        raw,
        json!({
            "note": "TraceDecay-redacted-sensitive-field",
            "region": "us-east",
        }),
    );
    assert_eq!(
        scanned.sanitized_text(),
        "{\n  \"note\": \"TraceDecay-redacted-sensitive-field\",\n  \"region\": \"us-east\"\n}\n",
    );
}

#[test]
fn json_root_array_escaped_credential_is_redacted_at_its_token() {
    let raw = "[\"sk-test-\\u0031234567890abcdef\", \"us-east\"]";

    let scanned = assert_redacts_to_json(
        raw,
        json!(["TraceDecay-redacted-sensitive-field", "us-east",]),
    );
    assert_eq!(
        scanned.sanitized_text(),
        "[\"TraceDecay-redacted-sensitive-field\", \"us-east\"]",
    );
}

#[test]
fn toml_inline_table_value_is_replaced_at_its_own_token() {
    // The sensitive key sits inside an inline table, not at the start of a
    // line, and `1e3` is not how the decoder spells the value, so only the
    // parser's span can find it.
    let raw = "[server]\ncreds = { password = 1e3, user = \"svc\" }\nnote = '''\nkeep\n'''\n";

    let scanned = sanitize_structured_text(raw).expect("structured scan runs");
    assert_eq!(scanned.quarantine_findings(), &[]);
    assert_eq!(scanned.format(), Some(StructuredTextFormatV1::Toml));
    assert_eq!(
        scanned.sanitized_text(),
        "[server]\ncreds = { password = \"TraceDecay-redacted-sensitive-field\", user = \"svc\" }\nnote = '''\nkeep\n'''\n",
    );
    let replayed = sanitize_structured_text(scanned.sanitized_text()).expect("replay scan runs");
    assert_eq!(replayed.sanitized_text(), scanned.sanitized_text());
}

#[test]
fn toml_escaped_credential_under_an_ordinary_key_is_redacted_at_its_token() {
    let raw = "note = \"sk-test-\\u0031234567890abcdef\"\nregion = \"us-east\"\n";

    let scanned = sanitize_structured_text(raw).expect("structured scan runs");
    assert_eq!(scanned.format(), Some(StructuredTextFormatV1::Toml));
    assert_eq!(
        scanned.sanitized_text(),
        "note = \"TraceDecay-redacted-sensitive-field\"\nregion = \"us-east\"\n",
    );
    let replayed = sanitize_structured_text(scanned.sanitized_text()).expect("replay scan runs");
    assert_eq!(replayed.sanitized_text(), scanned.sanitized_text());
}

#[test]
fn toml_multiline_secret_keeps_its_delimiters() {
    let raw = "token = \"\"\"\nline-one\nline-two\"\"\"\nregion = \"us-east\"\n";

    let scanned = sanitize_structured_text(raw).expect("structured scan runs");
    assert_eq!(scanned.format(), Some(StructuredTextFormatV1::Toml));
    assert_eq!(
        scanned.sanitized_text(),
        "token = \"\"\"TraceDecay-redacted-sensitive-field\"\"\"\nregion = \"us-east\"\n",
    );
}

#[test]
fn lcm_json_duplicate_keys_are_rejected_before_value_materialization() {
    let raw =
        format!(r#"{{"vault_passphrase":"{PLACEHOLDER}","vault_passphrase":"safe-replacement"}}"#);

    assert!(matches!(
        sanitize_lcm_payload_text(&raw),
        Err(DetectionError::StructuredQuarantine)
    ));
}

#[test]
fn lcm_json_credential_bearing_keys_quarantine_instead_of_faulting_the_receipt() {
    // A successfully parsed LCM JSON payload whose object *key* carries
    // credential material cannot be redacted in place (rewriting a key changes
    // the document's structure), so the sanitizer refuses it fail-closed. That
    // refusal is the sanitizer doing its job. It must surface as a structured
    // quarantine, never as a receipt-construction fault.
    let credential_key = ["sk", "-test-", "1234567890abcdef"].concat();
    let raw = format!(r#"{{"{credential_key}":"ordinary-value"}}"#);

    let error = sanitize_lcm_payload_text(&raw).expect_err("key quarantine");
    assert_eq!(error, DetectionError::CredentialKeyQuarantine);
    assert_eq!(
        error.to_string(),
        "privacy sanitizer quarantined credential-bearing keys"
    );
}

fn assert_public_credential_key_protection(raw: &str, credential_key: &str) {
    assert_eq!(raw_sweep(PLACEHOLDER), PLACEHOLDER);
    assert!(raw_sweep(raw).contains(PLACEHOLDER));
    assert!(!raw_sweep(credential_key).contains(credential_key));
    assert!(
        sanitize_structured_text(raw)
            .expect("valid structured document is scanned")
            .format()
            .is_some(),
        "a leading BOM must not bypass structural parsing"
    );

    let assert_safe_output = |text: &str| {
        assert!(!text.contains(credential_key), "credential key was exposed");
        assert!(!text.contains(PLACEHOLDER), "the key's value was exposed");
        assert!(text.contains("us-east"), "unrelated field was discarded");
    };
    let assert_safe_evidence = |evidence: &str| {
        assert!(!evidence.contains(credential_key));
        assert!(!evidence.contains(PLACEHOLDER));
    };
    let assert_key_refusal = |error: DetectionError| {
        assert_eq!(error, DetectionError::CredentialKeyQuarantine);
        assert_safe_evidence(&error.to_string());
    };

    match sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData) {
        Ok(sanitized) => {
            let (bytes, receipt) = sanitized.into_parts();
            let text = String::from_utf8(bytes).expect("sanitized UTF-8");
            assert_safe_output(&text);
            assert_safe_evidence(&serde_json::to_string(&receipt).expect("source receipt"));
            let replayed =
                sanitize_code_source_bytes(text.as_bytes(), CodeSourceShapeV1::StructuredData)
                    .expect("redacted source remains usable");
            assert_eq!(replayed.sanitized_bytes(), text.as_bytes());
        }
        Err(error) => assert_key_refusal(error),
    }

    match sanitize_lcm_payload_text(raw) {
        Ok(sanitized) => {
            let (text, receipt, findings) = sanitized.into_parts();
            assert_safe_output(&text);
            assert_safe_evidence(
                &serde_json::to_string(&(receipt, findings)).expect("LCM evidence"),
            );
            let replayed = sanitize_lcm_payload_text(&text).expect("redacted LCM stays usable");
            assert_eq!(replayed.sanitized_text(), text);
        }
        Err(error) => assert_key_refusal(error),
    }

    if let Some(text) = sanitize_provider_metadata_text(raw) {
        assert_safe_output(&text);
        assert_eq!(
            sanitize_provider_metadata_text(&text).as_deref(),
            Some(text.as_str()),
            "redacted metadata must be a fixed point"
        );
    }
}

#[test]
fn yaml_credential_keys_protect_plain_descendants_through_public_sanitizers() {
    let credential_key = ["sk", "-test-", "1234567890abcdef"].concat();
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let entropy_key: String = (0..48)
        .map(|index| char::from(ALPHABET[(index * 17) % ALPHABET.len()]))
        .collect();
    for (key, raw) in [
        // This also has valid HTTP-header syntax; that route must protect keys.
        (
            credential_key.as_str(),
            format!("{credential_key}: {PLACEHOLDER}\nregion: us-east\n"),
        ),
        (
            entropy_key.as_str(),
            format!("{entropy_key}: {PLACEHOLDER}\nregion: us-east\n"),
        ),
        (
            credential_key.as_str(),
            format!(
                "provider:\n  {credential_key}:\n    accounts:\n      - {PLACEHOLDER}\nregion: us-east\n"
            ),
        ),
    ] {
        assert_public_credential_key_protection(&raw, key);
    }
}

#[test]
fn empty_credential_key_fields_still_require_key_quarantine() {
    let credential_key = ["sk", "-test-", "1234567890abcdef"].concat();
    let raw = format!("{credential_key}:\nregion: us-east\n");

    assert_eq!(
        sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
            .map(|_| ())
            .expect_err("empty value does not make its credential key safe"),
        DetectionError::CredentialKeyQuarantine
    );
    assert_eq!(
        sanitize_lcm_payload_text(&raw).expect_err("LCM withholds credential key"),
        DetectionError::CredentialKeyQuarantine
    );
    assert!(sanitize_provider_metadata_text(&raw).is_none());
}

#[test]
fn bom_credential_keys_protect_plain_descendants_in_json_and_toml() {
    let credential_key = ["sk", "-test-", "1234567890abcdef"].concat();
    for raw in [
        format!(
            "\u{feff}{{\"{credential_key}\":{{\"accounts\":[\"{PLACEHOLDER}\"]}},\"region\":\"us-east\"}}"
        ),
        format!(
            "\u{feff}region = \"us-east\"\n[{credential_key}]\naccounts = [\"{PLACEHOLDER}\"]\n"
        ),
    ] {
        assert_public_credential_key_protection(&raw, &credential_key);
    }
}

#[test]
fn bom_sensitive_fields_keep_exact_source_offsets_and_neighbors() {
    for (format, raw, expected) in [
        (
            StructuredTextFormatV1::Json,
            format!(
                "\u{feff}{{\"note\":\"café\", \"vault_passphrase\":\"{PLACEHOLDER}\", \"region\":\"us-east\"}}\n"
            ),
            "\u{feff}{\"note\":\"café\", \"vault_passphrase\":\"TraceDecay-redacted-sensitive-field\", \"region\":\"us-east\"}\n",
        ),
        (
            StructuredTextFormatV1::Toml,
            format!(
                "\u{feff}# café\n[vault]\nregion = \"us-east\"\nvault_passphrase = \"{PLACEHOLDER}\" # rotate\n"
            ),
            "\u{feff}# café\n[vault]\nregion = \"us-east\"\nvault_passphrase = \"TraceDecay-redacted-sensitive-field\" # rotate\n",
        ),
    ] {
        assert_detected_only_by_parsing(&raw, format, expected);
        let source = sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
            .expect("BOM source sanitizes");
        assert_eq!(source.sanitized_bytes(), expected.as_bytes());
        assert_eq!(
            sanitize_provider_metadata_text(&raw).as_deref(),
            Some(expected)
        );
        let lcm = sanitize_lcm_payload_text(&raw).expect("BOM payload sanitizes");
        assert!(!lcm.sanitized_text().contains(PLACEHOLDER));
        assert!(lcm.sanitized_text().contains("us-east"));
    }
}

#[test]
fn bom_ordinary_structured_documents_preserve_nonsecret_content() {
    for raw in [
        "\u{feff}{\"note\":\"café\", \"region\":\"us-east\"}\n",
        "\u{feff}# café\n[service]\nregion = \"us-east\"\n",
        "region: us-east\ncomponent: worker\n",
    ] {
        let source = sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
            .expect("ordinary source sanitizes");
        assert_eq!(source.sanitized_bytes(), raw.as_bytes());
        assert_eq!(sanitize_provider_metadata_text(raw).as_deref(), Some(raw));
        let lcm = sanitize_lcm_payload_text(raw).expect("ordinary LCM payload sanitizes");
        assert!(lcm.sanitized_text().contains("us-east"));
        assert!(lcm.findings().is_empty());
    }
}

#[test]
fn bom_malformed_structured_documents_cannot_fall_back_to_raw_scanning() {
    for raw in [
        format!("\u{feff}{{\"vault_passphrase\":\"{PLACEHOLDER}\",\"broken\":["),
        format!("\u{feff}[vault]\nvault_passphrase = \"{PLACEHOLDER}\"\nbroken = [\n"),
        format!(
            "\u{feff}{{\"vault_passphrase\":\"{PLACEHOLDER}\",\"vault_passphrase\":\"safe-replacement\"}}"
        ),
    ] {
        assert!(raw_sweep(&raw).contains(PLACEHOLDER));
        assert_eq!(
            sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
                .map(|_| ())
                .expect_err("malformed BOM source is withheld"),
            DetectionError::StructuredQuarantine
        );
        assert_eq!(
            sanitize_lcm_payload_text(&raw).expect_err("malformed BOM payload is withheld"),
            DetectionError::StructuredQuarantine
        );
        assert!(sanitize_provider_metadata_text(&raw).is_none());
    }
}

#[test]
fn bom_lcm_json_keeps_its_existing_budget_and_original_input_receipt() {
    // JSON payloads already have a larger LCM allowance than general structured
    // text. A BOM must not send valid JSON through the smaller text route.
    let raw = format!(
        "{{\"text\":\"{}\",\"region\":\"us-east\"}}",
        "a".repeat(1_048_576)
    );
    let with_bom = format!("\u{feff}{raw}");
    let (plain_text, plain_receipt, plain_findings) = sanitize_lcm_payload_text(&raw)
        .expect("JSON fits the existing LCM payload allowance")
        .into_parts();
    let (bom_text, bom_receipt, bom_findings) = sanitize_lcm_payload_text(&with_bom)
        .expect("BOM does not change the JSON allowance")
        .into_parts();

    assert_eq!(bom_text, plain_text);
    assert_eq!(bom_findings, plain_findings);
    assert!(bom_findings.is_empty());
    assert_eq!(bom_receipt.payload(), plain_receipt.payload());
    assert_ne!(
        bom_receipt.receipt(),
        plain_receipt.receipt(),
        "receipt identity must retain the original input's BOM bytes"
    );
}

#[test]
fn prose_opening_with_a_bracketed_annotation_line_is_not_toml_quarantine() {
    // LCM compaction emits scaffold messages such as
    // `[Current user objective preserved from compacted history]` followed by
    // prose. The bracketed line is not a TOML table header (bare TOML keys
    // cannot contain unquoted spaces), so the document must take the raw scan
    // instead of quarantining as a malformed structured document.
    let raw = "[Current user objective preserved from compacted history]\nShip OAuth login now\n";

    let sanitized = sanitize_lcm_payload_text(raw).expect("prose scaffold survives");
    assert_eq!(sanitized.sanitized_text(), raw);
}

#[test]
fn invalid_toml_under_a_real_table_header_stays_a_structured_quarantine() {
    // A genuine table header followed by unparseable content keeps the
    // fail-closed parse-ambiguity quarantine.
    let raw = "[section]\nnot toml at all\n";

    let error = sanitize_lcm_payload_text(raw).expect_err("parse ambiguity quarantine");
    assert_eq!(error, DetectionError::StructuredQuarantine);
}

#[test]
fn lcm_non_json_parse_ambiguity_stays_a_structured_quarantine() {
    // The routing split must not widen: a document that declared a structured
    // format but failed to parse is still the parse-ambiguity quarantine.
    let raw = format!("vault_passphrase: {PLACEHOLDER}\n  broken: [unclosed\n");

    let error = sanitize_lcm_payload_text(&raw).expect_err("parse ambiguity quarantine");
    assert_eq!(error, DetectionError::StructuredQuarantine);
    assert_eq!(
        error.to_string(),
        "privacy sanitizer quarantined an ambiguous structured document"
    );
}

#[test]
fn sanitizer_verdicts_stay_distinguishable_from_sanitizer_faults() {
    // Re-rendering an already-captured output converges to a *verdict*, the
    // sanitizer withheld content it proved it cannot serve, and stays
    // fail-closed on a *fault*, where nothing about the content was decided.
    // Collapsing the two either degrades a store forever or serves content the
    // sanitizer never cleared.
    let credential_key = ["sk", "-test-", "1234567890abcdef"].concat();
    for raw in [
        "[section]\nnot toml at all\n".to_owned(),
        format!(r#"{{"{credential_key}":"ordinary-value"}}"#),
        "# rotate the vault_passphrase monthly\nvault_passphrase: >\n  line-one-of-secret\n  \
         line-two-of-secret\nregion: us-east\n"
            .to_owned(),
    ] {
        let error = sanitize_lcm_payload_text(&raw).expect_err("quarantine verdict");
        assert!(
            error.is_quarantine_verdict(),
            "the sanitizer's own verdict must read as one: {error}"
        );
    }
    for fault in [
        DetectionError::Initialization,
        DetectionError::ScanLimitExceeded,
        DetectionError::Receipt,
    ] {
        assert!(
            !fault.is_quarantine_verdict(),
            "a sanitizer fault decides nothing about the content: {fault}"
        );
    }
}

#[test]
fn code_source_parse_ambiguity_stays_a_structured_quarantine() {
    let raw = format!("vault_passphrase: {PLACEHOLDER}\n  broken: [unclosed\n");

    let error = sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
        .map(|_| ())
        .expect_err("parse ambiguity quarantine");
    assert_eq!(error, DetectionError::StructuredQuarantine);
}

#[test]
fn lcm_prose_with_benign_mapping_lines_is_raw_scanned_not_quarantined() {
    let raw = "Current goal for this thread\nobjective: ensure all provider session messages are ingested\nremaining token budget: 12000\n";

    let sanitized = sanitize_lcm_payload_text(raw).expect("prose stays raw-scannable");
    assert_eq!(sanitized.sanitized_text(), raw);
}

#[test]
fn lcm_colon_led_tool_logs_are_raw_scanned_not_quarantined() {
    for raw in [
        "Wall time: 2.5000 seconds\nProcess exited with code 0\nOutput:\ntest result: ok\n",
        "Codex reasoning summary:\nReasoned that compact tool telemetry is useful.",
        "Success. Updated the following files:\nM src/quarkonium.rs\n",
    ] {
        let sanitized =
            sanitize_lcm_payload_text(raw).expect("log-shaped text stays raw-scannable");
        assert_eq!(sanitized.sanitized_text(), raw);
    }
}

#[test]
fn lcm_prose_with_sensitive_mapping_lines_still_quarantines() {
    let raw =
        format!("Rotation notes from standup\nvault_passphrase: {PLACEHOLDER}\nregion: us-east\n");

    let error = sanitize_lcm_payload_text(&raw).expect_err("sensitive mapping intent quarantine");
    assert_eq!(error, DetectionError::StructuredQuarantine);
}

#[test]
fn lcm_unlocatable_sensitive_fields_are_not_reported_as_credential_keys() {
    let raw = "# rotate the vault_passphrase monthly\nvault_passphrase: >\n  line-one-of-secret\n  line-two-of-secret\nregion: us-east\n";

    let error = sanitize_lcm_payload_text(raw).expect_err("unlocatable sensitive field");
    assert_eq!(error, DetectionError::SensitiveFieldQuarantine);
    assert_eq!(
        error.to_string(),
        "privacy sanitizer quarantined an unlocatable sensitive field"
    );
}

#[test]
fn code_source_unlocatable_sensitive_fields_keep_their_typed_refusal() {
    let raw = "# rotate the vault_passphrase monthly\nvault_passphrase: >\n  line-one-of-secret\n  line-two-of-secret\nregion: us-east\n";

    let error = sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
        .map(|_| ())
        .expect_err("unlocatable sensitive field");
    assert_eq!(error, DetectionError::SensitiveFieldQuarantine);
}

#[test]
fn lcm_json_credential_values_under_ordinary_keys_still_redact_durably() {
    // The quarantine above is specific to key positions. The same credential in
    // a *value* position is redactable, so sanitization must stay a durable
    // redaction rather than widening into a quarantine of every credential hit.
    let credential = ["sk", "-test-", "1234567890abcdef"].concat();
    let raw = format!(r#"{{"note":"{credential}"}}"#);

    let sanitized = sanitize_lcm_payload_text(&raw).expect("credential values redact durably");
    assert!(!sanitized.sanitized_text().contains(&credential));
    assert_eq!(
        sanitized.sanitized_text(),
        r#"{"note":"[TraceDecay redacted: exact credential]"}"#
    );
    assert_eq!(
        sanitized
            .findings()
            .iter()
            .map(|finding| (finding.detector(), finding.action()))
            .collect::<Vec<_>>(),
        vec![(
            PrivacyDetectorV1::ExactCredential,
            SanitizationActionV1::Redacted
        )]
    );
}

#[test]
fn json_preflight_rejects_depth_beyond_the_canonical_parse_limit() {
    let limits = ParseLimits::default_policy();
    let mut raw = String::new();
    for _ in 0..=limits.depth {
        raw.push_str(r#"{"node":"#);
    }
    raw.push_str("true");
    for _ in 0..=limits.depth {
        raw.push('}');
    }

    assert!(matches!(
        sanitize_structured_text(&raw),
        Err(DetectionError::ScanLimitExceeded)
    ));
    assert!(sanitize_provider_metadata_text(&raw).is_none());
}

#[test]
fn json_preflight_rejects_item_counts_beyond_the_canonical_parse_limit() {
    let limits = ParseLimits::default_policy();
    let mut raw = String::with_capacity(limits.values.saturating_mul(2));
    raw.push('[');
    for index in 0..limits.values {
        if index != 0 {
            raw.push(',');
        }
        raw.push('0');
    }
    raw.push_str(",0]");

    assert!(matches!(
        sanitize_structured_text(&raw),
        Err(DetectionError::ScanLimitExceeded)
    ));
    assert!(sanitize_provider_metadata_text(&raw).is_none());
}

#[test]
fn parsed_documents_without_sensitive_fields_are_left_intact() {
    let raw = "Note: this line is ordinary prose\nSubject: nothing sensitive here\n";

    let scanned = sanitize_structured_text(raw).expect("structured scan runs");

    assert_eq!(scanned.sanitized_text(), raw);
    assert!(scanned.findings().is_empty());
}

#[test]
fn code_source_sanitizer_parses_environment_files_before_scanning() {
    let raw = format!("# service env\nREGION=us-east\nVAULT_PASSPHRASE={PLACEHOLDER}\n");
    assert!(raw_sweep(&raw).contains(PLACEHOLDER));

    let sanitized = sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
        .expect("sanitize code source");
    let text = String::from_utf8(sanitized.sanitized_bytes().to_vec()).expect("sanitized UTF-8");

    assert!(!text.contains(PLACEHOLDER));
    assert_eq!(
        text,
        "# service env\nREGION=us-east\nVAULT_PASSPHRASE=TraceDecay-redacted-sensitive-field\n",
        "in-place redaction must leave the rest of the file alone"
    );
}

#[test]
fn provider_metadata_text_parses_yaml_before_sanitizing() {
    let raw = format!("provider:\n  vault_passphrase: {PLACEHOLDER}\n  region: us-east\n");
    assert!(
        raw_sweep(&raw).contains(PLACEHOLDER),
        "the raw sweep already caught this value, so the parse proves nothing"
    );

    let sanitized =
        sanitize_provider_metadata_text(&raw).expect("provider metadata sanitizer accepts YAML");

    assert!(!sanitized.contains(PLACEHOLDER));
    assert_eq!(
        sanitized,
        "provider:\n  vault_passphrase: TraceDecay-redacted-sensitive-field\n  region: us-east\n"
    );
}

#[test]
fn structured_findings_carry_a_ranked_typed_assessment() {
    let raw = format!("vault_passphrase: {PLACEHOLDER}\nservice_token: short\nregion: us-east\n");

    let scanned = sanitize_structured_text(&raw).expect("structured scan runs");
    let ranks: Vec<_> = scanned
        .findings()
        .iter()
        .filter_map(SanitizationFindingV1::assessment)
        .cloned()
        .collect();

    assert_eq!(ranks.len(), 2, "both sensitive fields need an assessment");
    for assessment in &ranks {
        let SanitizationAssessmentV1::OrdinalRank {
            comparison_set,
            components,
            rank,
            of,
        } = assessment
        else {
            panic!("structured sensitive fields rank, they do not score");
        };
        assert_eq!(
            *comparison_set,
            SanitizationComparisonSetV1::StructuredDocumentFields
        );
        assert!(components.contains(&SanitizationRankComponentV1::KeySemantics));
        assert!(components.contains(&SanitizationRankComponentV1::ValueLength));
        assert_eq!(*of, 2);
        assert!((1..=*of).contains(rank));
    }
    assert_ne!(
        ranks[0], ranks[1],
        "a comparison set must order its members"
    );
}

#[test]
fn entropy_findings_carry_a_named_versioned_heuristic_scale() {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let token: String = (0..48)
        .map(|index| char::from(ALPHABET[(index * 17) % ALPHABET.len()]))
        .collect();

    let scanned = sanitize_structured_text(&token).expect("structured scan runs");
    let finding = scanned
        .findings()
        .iter()
        .find(|finding| finding.detector() == PrivacyDetectorV1::HighEntropyToken)
        .expect("entropy finding");

    let Some(SanitizationAssessmentV1::HeuristicScore {
        scale,
        scale_revision,
        score_per_mille,
    }) = finding.assessment()
    else {
        panic!("a heuristic detector must name the scale it scored on");
    };
    assert_eq!(
        *scale,
        SanitizationHeuristicScaleV1::ShannonEntropyBitsPerCharacter
    );
    assert_eq!(*scale_revision, SanitizationScaleRevisionV1::V1);
    assert!(
        *score_per_mille >= 4_200,
        "the score must clear the detector's own threshold: {score_per_mille}"
    );
    assert!(*score_per_mille <= 8_000);
}

fn finding_wire(confidence: DetectionConfidenceV1) -> Value {
    serde_json::to_value(SanitizationFindingV1::new(
        PrivacyDetectorV1::SensitiveField,
        "$",
        confidence,
        SanitizationActionV1::Redacted,
    ))
    .expect("serialize finding")
}

fn with_assessment(confidence: DetectionConfidenceV1, assessment: Value) -> Value {
    let mut wire = finding_wire(confidence);
    wire["assessment"] = assessment;
    wire
}

fn accepts(wire: Value) -> bool {
    serde_json::from_value::<SanitizationFindingV1>(wire).is_ok()
}

#[test]
fn wire_contract_rejects_assessments_that_outrun_their_evidence() {
    let valid_profile = json!({
        "cohort": "sensitive_field",
        "horizon_days": 30,
        "support": 512,
        "error_per_mille": 40,
        "drift": "valid",
    });

    assert!(accepts(with_assessment(
        DetectionConfidenceV1::Contextual,
        json!({"calibrated_probability": {
            "profile": valid_profile,
            "probability_per_mille": 900,
        }}),
    )));

    for (label, profile) in [
        (
            "under-supported",
            json!({"cohort": "sensitive_field", "horizon_days": 30, "support": 8, "error_per_mille": 40, "drift": "valid"}),
        ),
        (
            "stale",
            json!({"cohort": "sensitive_field", "horizon_days": 30, "support": 512, "error_per_mille": 40, "drift": "stale"}),
        ),
        (
            "shifted",
            json!({"cohort": "sensitive_field", "horizon_days": 30, "support": 512, "error_per_mille": 40, "drift": "shifted"}),
        ),
        (
            "horizonless",
            json!({"cohort": "sensitive_field", "horizon_days": 0, "support": 512, "error_per_mille": 40, "drift": "valid"}),
        ),
        (
            "over-error",
            json!({"cohort": "sensitive_field", "horizon_days": 30, "support": 512, "error_per_mille": 400, "drift": "valid"}),
        ),
    ] {
        assert!(
            !accepts(with_assessment(
                DetectionConfidenceV1::Contextual,
                json!({"calibrated_probability": {
                    "profile": profile,
                    "probability_per_mille": 900,
                }}),
            )),
            "{label} calibration must not produce a probability"
        );
    }

    assert!(
        !accepts(with_assessment(
            DetectionConfidenceV1::Contextual,
            json!({"calibrated_interval": {
                "profile": valid_profile,
                "low_per_mille": 800,
                "high_per_mille": 200,
            }}),
        )),
        "an inverted interval is not an interval"
    );
}

#[test]
fn wire_contract_rejects_heuristic_and_rank_claims_without_their_scale_or_set() {
    assert!(accepts(with_assessment(
        DetectionConfidenceV1::Heuristic,
        json!({"heuristic_score": {
            "scale": "shannon_entropy_bits_per_character",
            "scale_revision": "v1",
            "score_per_mille": 5_000,
        }}),
    )));

    assert!(
        !accepts(with_assessment(
            DetectionConfidenceV1::Exact,
            json!({"heuristic_score": {
                "scale": "shannon_entropy_bits_per_character",
                "scale_revision": "v1",
                "score_per_mille": 5_000,
            }}),
        )),
        "an exact detector may not publish a heuristic score"
    );

    assert!(
        !accepts(with_assessment(
            DetectionConfidenceV1::Heuristic,
            json!({"heuristic_score": {
                "scale": "shannon_entropy_bits_per_character",
                "scale_revision": "v1",
                "score_per_mille": 9_000,
            }}),
        )),
        "a score outside its named scale is not on that scale"
    );

    assert!(
        !accepts(with_assessment(
            DetectionConfidenceV1::Heuristic,
            json!({"heuristic_score": {
                "scale": "shannon_entropy_bits_per_character",
                "score_per_mille": 5_000,
            }}),
        )),
        "a heuristic score must name its scale revision"
    );

    assert!(accepts(with_assessment(
        DetectionConfidenceV1::Contextual,
        json!({"ordinal_rank": {
            "comparison_set": "structured_document_fields",
            "components": ["key_semantics", "value_length"],
            "rank": 1,
            "of": 3,
        }}),
    )));

    for (label, rank) in [
        (
            "componentless",
            json!({"comparison_set": "structured_document_fields", "components": [], "rank": 1, "of": 3}),
        ),
        (
            "out of set",
            json!({"comparison_set": "structured_document_fields", "components": ["key_semantics"], "rank": 4, "of": 3}),
        ),
        (
            "non-canonical components",
            json!({"comparison_set": "structured_document_fields", "components": ["value_length", "key_semantics"], "rank": 1, "of": 3}),
        ),
        (
            "duplicated components",
            json!({"comparison_set": "structured_document_fields", "components": ["key_semantics", "key_semantics"], "rank": 1, "of": 3}),
        ),
    ] {
        assert!(
            !accepts(with_assessment(
                DetectionConfidenceV1::Contextual,
                json!({ "ordinal_rank": rank }),
            )),
            "{label} rank must fail closed"
        );
    }
}

/// `tsconfig.json` is JSON with comments in practice. The document still has
/// to parse whole once its comments are blanked; a sensitive value inside it is
/// located in the raw text and redacted, so a JSONC config is sanitized, not
/// quarantined and dropped from the index.
#[test]
fn code_source_json_with_comments_is_sanitized_as_json() {
    let raw = format!(
        "{{\n  // base config\n  \"extends\": \"../../tsconfig.base.json\",\n  \
         /* options */ \"compilerOptions\": {{ \"paths\": {{ \"~/*\": [\"./src/*\"] }} }},\n  \
         \"vault_passphrase\": \"{PLACEHOLDER}\"\n}}\n"
    );
    let sanitized = sanitize_code_source_bytes(raw.as_bytes(), CodeSourceShapeV1::StructuredData)
        .expect("JSONC parses whole");
    let text = String::from_utf8(sanitized.into_parts().0).unwrap();
    assert!(
        text.contains("// base config"),
        "comments stay in the sanitized bytes: {text}"
    );
    assert!(text.contains("\"~/*\": [\"./src/*\"]"), "{text}");
    assert!(
        !text.contains(PLACEHOLDER),
        "sensitive value is redacted: {text}"
    );

    let error = sanitize_code_source_bytes(
        b"{\n // comment\n \"broken\": [1, 2\n}\n",
        CodeSourceShapeV1::StructuredData,
    )
    .map(|_| ())
    .expect_err("a JSONC document that still does not parse is quarantined");
    assert_eq!(error, DetectionError::StructuredQuarantine);
}

// Receipt ids are persisted identity, so the vectors below pin the exact framed
// digest (big-endian `u64` length before every frame, the domain tag first).
// They were derived with an independent framing implementation, not by running
// the code under test, so a change to any frame's bytes, order, or prefix shows
// up as a failure here.

#[test]
fn lcm_quarantine_receipt_id_is_pinned_to_its_framed_digest() {
    let receipt =
        quarantine_lcm_payload_text("synthetic quarantine input").expect("quarantine receipt");

    assert_eq!(
        receipt.receipt().receipt_id().as_str(),
        "privacy.lcm-payload.v1.7b11f267e88a1609d8619cd2a20cbf8641134c5655324bc99ae71dfe7bedcbe1"
    );
}

#[test]
fn lcm_payload_receipt_id_is_pinned_to_its_framed_digest() {
    let sanitized = sanitize_lcm_payload_text("hello world").expect("plain prose sanitizes");
    let receipt = sanitized.receipt();

    let payload = receipt
        .payload()
        .expect("accepted receipt binds its payload");
    assert_eq!(
        payload.digest().as_str(),
        "sha256:9ddefe4435b21d901439e546d54a14a175a3493b9fd8fbf38d9ea6d3cbf70826"
    );
    assert_eq!(payload.byte_len(), 13);
    assert_eq!(
        receipt.receipt().receipt_id().as_str(),
        "privacy.lcm-payload.v1.94f65e5732ee933d8552a1d23221d5cb920f160420ba1ecf5d2a8446d5418ce2"
    );
}

#[test]
fn code_source_receipt_id_is_pinned_to_its_framed_digest() {
    let sanitized = sanitize_code_source_bytes(b"fn main() {}", CodeSourceShapeV1::CodeOrProse)
        .expect("plain source sanitizes");

    assert_eq!(
        sanitized.receipt().receipt().receipt_id().as_str(),
        "privacy.code-source.v1.d8484be9bc596b6b2e1e7b558b1cf0b4c83eec169eb96e08b4ceaf826dea4b69"
    );
}

#[test]
fn lcm_detector_revision_frames_the_catalogue_first_then_supplement_and_algorithm() {
    use sha2::{Digest, Sha256};

    let [catalogue, supplement] = super::rules::rule_document_bytes();
    let mut hasher = Sha256::new();
    for frame in [
        catalogue,
        supplement,
        b"strict-entropy.1+structured-keys.2".as_slice(),
    ] {
        hasher.update((frame.len() as u64).to_be_bytes());
        hasher.update(frame);
    }
    let digest = hex::encode(hasher.finalize());

    assert_eq!(
        lcm_payload_detector_revision(),
        format!("{LCM_PAYLOAD_SANITIZER_VERSION_V1}+rules.{}", &digest[..16])
    );
}
