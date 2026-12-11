use std::fmt::Write as _;

use serde::Serialize;
use serde_json::Value;
use tracedecay_contracts::{
    ApplicationOutcome, ApplicationProblemRecord, ApplicationResult, EvidenceCoverage,
    OperationReceipt, OperationTermination, ResolvedScope,
};
use tracedecay_tool_catalog::BindingId;

use crate::tools::render::{Md, whole_markdown_prefix};

pub(crate) const PROVENANCE_FIELD: &str = "Provenance";
pub(crate) const RECEIPT_FIELD: &str = "Receipt";
pub(crate) const REQUEST_FIELD: &str = "Request";
pub(crate) const TRACE_FIELD: &str = "Trace";
/// The per-call values of a canonical answer, which differ on every call for
/// the same answer: request and trace ids, timestamps, elapsed time, and cost.
/// A human view renders the ones it shows as these fields.
pub(crate) const PER_CALL_FIELDS: [&str; 4] =
    [PROVENANCE_FIELD, RECEIPT_FIELD, REQUEST_FIELD, TRACE_FIELD];
/// Where the canonical JSON envelope carries the same per-call values, as
/// JSON pointers. Paths under `/outcome/value/` name an evidence, preview, or
/// effect packet; a plain result's value is its payload and keeps them.
pub(crate) const PER_CALL_POINTERS: [&str; 13] = [
    "/request_id",
    "/cost",
    "/analytics",
    "/problem/request_id",
    "/problem/trace_id",
    "/outcome/value/authority/revalidated_at",
    "/outcome/value/temporal/requested_at",
    "/outcome/value/temporal/resolved_at",
    "/outcome/value/execution/started_at",
    "/outcome/value/execution/ended_at",
    "/outcome/value/execution/effective_deadline",
    "/outcome/value/execution/budget",
    "/outcome/value/execution/cancellation/observed_at",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum HumanFieldValue {
    Block(String),
    Markdown(String),
    Code(String),
    Text(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HumanField {
    pub label: &'static str,
    pub value: HumanFieldValue,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalHumanView {
    pub(crate) heading: String,
    pub(crate) fields: Vec<HumanField>,
}

impl CanonicalHumanView {
    pub fn from_application_result(
        operation: &str,
        binding_id: &BindingId,
        result: &ApplicationResult<Value>,
    ) -> serde_json::Result<Self> {
        let mut view = Self {
            heading: operation.to_owned(),
            fields: Vec::new(),
        };

        match result {
            Ok(envelope) => match &envelope.outcome {
                ApplicationOutcome::Evidence(packet) => {
                    view.payload(operation, packet.payload.as_ref())?;
                    view.code("Status", evidence_status(packet.execution.termination)?);
                    view.push_evidence_summary(packet)?;
                    view.push_provenance(
                        binding_id,
                        envelope.request_id.as_str(),
                        &envelope.scope,
                        packet.execution.budget.elapsed_micros,
                    )?;
                }
                ApplicationOutcome::Preview(preview) => {
                    view.payload(operation, preview.payload.as_ref())?;
                    view.code("Status", "success");
                    view.code("Operation", operation);
                    view.code("Binding", binding_id.as_str());
                    view.code(
                        "Contract",
                        format!(
                            "{}@{}",
                            envelope.contract.schema_id().as_str(),
                            envelope.contract.schema_revision()
                        ),
                    );
                    view.code(REQUEST_FIELD, envelope.request_id.as_str());
                    view.push_scope(&envelope.scope)?;
                    view.code("Outcome", "preview");
                    view.code("Preview", preview.preview_id.as_str());
                    view.code("Preview digest", scalar(&preview.preview_digest)?);
                    view.code("Effect class", scalar(&preview.effect_class)?);
                    view.code("Expected state", scalar(&preview.expected_state)?);
                    view.push_receipt(&preview.execution)?;
                }
                ApplicationOutcome::Effect(effect) => {
                    view.payload(operation, effect.payload.as_ref())?;
                    view.code("Status", "success");
                    view.code("Operation", operation);
                    view.code("Binding", binding_id.as_str());
                    view.code(
                        "Contract",
                        format!(
                            "{}@{}",
                            envelope.contract.schema_id().as_str(),
                            envelope.contract.schema_revision()
                        ),
                    );
                    view.code(REQUEST_FIELD, envelope.request_id.as_str());
                    view.push_scope(&envelope.scope)?;
                    view.code("Outcome", "effect");
                    view.code("Effect", effect.effect_id.as_str());
                    view.code("Effect class", scalar(&effect.effect_class)?);
                    view.code("Idempotency key", effect.idempotency_key.as_str());
                    view.code("Expected state", scalar(&effect.expected_state)?);
                    view.code("Reconciliation", scalar(&effect.reconciliation)?);
                    view.push_receipt(&effect.execution)?;
                    view.code("Receipt operation", scalar(&effect.receipt.operation)?);
                    view.code("Receipt outcome", scalar(&effect.receipt.outcome)?);
                    view.code("Receipt actor", scalar(&effect.receipt.actor)?);
                }
                ApplicationOutcome::Result(payload) => {
                    view.payload(operation, Some(payload))?;
                    view.code("Status", "success");
                    view.code("Operation", operation);
                    view.code("Binding", binding_id.as_str());
                    view.code(REQUEST_FIELD, envelope.request_id.as_str());
                    view.push_scope(&envelope.scope)?;
                    view.code("Outcome", "result");
                }
            },
            Err(envelope) => {
                view.code("Operation", operation);
                view.code("Binding", binding_id.as_str());
                view.code("Status", "problem");
                view.code(
                    "Contract",
                    format!(
                        "{}@{}",
                        envelope.contract.schema_id().as_str(),
                        envelope.contract.schema_revision()
                    ),
                );
                view.push_problem(&envelope.problem)?;
            }
        }
        Ok(view)
    }

    fn push_evidence_summary(
        &mut self,
        packet: &tracedecay_contracts::EvidencePacket<Value>,
    ) -> serde_json::Result<()> {
        let coverage = &packet.coverage;
        let domains = coverage
            .domains
            .iter()
            .map(|domain| {
                Ok(format!(
                    "{}:{}",
                    scalar(&domain.domain)?,
                    scalar(&domain.completeness)?
                ))
            })
            .collect::<serde_json::Result<Vec<_>>>()?;
        let omissions = packet
            .omissions
            .iter()
            .map(|omission| {
                Ok(format!(
                    "{}:{}={}",
                    scalar(&omission.domain)?,
                    scalar(&omission.reason)?,
                    omission.count
                ))
            })
            .collect::<serde_json::Result<Vec<_>>>()?;
        let cursor = packet
            .page
            .cursor
            .as_ref()
            .map(scalar)
            .transpose()?
            .unwrap_or_else(|| "none".to_owned());
        let cancellation = packet
            .execution
            .cancellation
            .as_ref()
            .map(|observation| scalar(&observation.stage))
            .transpose()?
            .unwrap_or_else(|| "none".to_owned());
        self.code(
            "Evidence",
            format!(
                "freshness={}; coverage={}; visited={}; eligible={}; returned={}; total={}; domains={}; omissions={}; cursor={}; termination={}; cancellation={}",
                scalar(&packet.temporal.freshness)?,
                scalar(&coverage.completeness)?,
                optional_count(coverage.visited),
                optional_count(coverage.eligible),
                coverage.returned,
                packet
                    .page
                    .total
                    .map_or_else(|| "unknown".to_owned(), |total| total.to_string()),
                list_or_none(&domains),
                list_or_none(&omissions),
                cursor,
                scalar(&packet.execution.termination)?,
                cancellation,
            ),
        );
        Ok(())
    }

    fn push_provenance(
        &mut self,
        binding_id: &BindingId,
        request_id: &str,
        scope: &ResolvedScope,
        elapsed_micros: u64,
    ) -> serde_json::Result<()> {
        self.code(
            PROVENANCE_FIELD,
            format!(
                "binding={}; request={}; project={}; worktree={}; elapsed_us={elapsed_micros}",
                binding_id.as_str(),
                request_id,
                scalar(&scope.project_id)?,
                scalar(&scope.worktree_id)?,
            ),
        );
        Ok(())
    }

    fn push_scope(&mut self, scope: &ResolvedScope) -> serde_json::Result<()> {
        self.code("Scope project", scalar(&scope.project_id)?);
        self.code("Scope repository", scalar(&scope.repository_id)?);
        self.code("Scope worktree", scalar(&scope.worktree_id)?);
        self.code(
            "Scope reference",
            scope
                .reference
                .as_ref()
                .map(scalar)
                .transpose()?
                .unwrap_or_else(|| "none".to_owned()),
        );
        self.code("Scope digest", scalar(&scope.scope_digest)?);
        Ok(())
    }

    fn push_coverage(&mut self, coverage: &EvidenceCoverage) -> serde_json::Result<()> {
        self.code("Coverage", scalar(&coverage.completeness)?);
        self.code(
            "Coverage counts",
            format!(
                "visited={}, eligible={}, returned={}",
                optional_count(coverage.visited),
                optional_count(coverage.eligible),
                coverage.returned
            ),
        );
        let domains = coverage
            .domains
            .iter()
            .map(|domain| {
                Ok(format!(
                    "{}:{}",
                    scalar(&domain.domain)?,
                    scalar(&domain.completeness)?
                ))
            })
            .collect::<serde_json::Result<Vec<_>>>()?;
        self.code("Coverage domains", list_or_none(&domains));
        Ok(())
    }

    fn push_receipt(&mut self, receipt: &OperationReceipt) -> serde_json::Result<()> {
        self.code("Termination", scalar(&receipt.termination)?);
        self.code(
            RECEIPT_FIELD,
            format!(
                "started={}, ended={}, deadline={}, units={}, bytes={}, elapsed_us={}",
                receipt.started_at.0,
                receipt.ended_at.0,
                receipt.effective_deadline.expires_at.0,
                receipt.budget.units_consumed,
                receipt.budget.bytes_consumed,
                receipt.budget.elapsed_micros
            ),
        );
        self.code(
            "Cancellation stage",
            receipt
                .cancellation
                .as_ref()
                .map(|observation| scalar(&observation.stage))
                .transpose()?
                .unwrap_or_else(|| "none".to_owned()),
        );
        Ok(())
    }

    fn push_problem(&mut self, problem: &ApplicationProblemRecord) -> serde_json::Result<()> {
        self.code("Problem", &problem.code);
        self.code("Problem kind", scalar(&problem.kind)?);
        self.code("Problem revision", problem.revision.to_string());
        self.code("Owning layer", scalar(&problem.owning_layer)?);
        self.code("Terminality", scalar(&problem.terminality)?);
        self.code(REQUEST_FIELD, problem.request_id.as_str());
        self.code(TRACE_FIELD, problem.trace_id.as_str());
        self.text("Message", problem.message.clone());
        if let Some(detail) = &problem.detail {
            for (label, value) in detail.labelled_fields() {
                self.text(label, value);
            }
        }
        self.code("Retryable", problem.retryable.to_string());
        self.code("Retry", scalar(&problem.retry)?);
        self.code(
            "Retry scope",
            problem
                .retry_scope
                .as_ref()
                .map(scalar)
                .transpose()?
                .unwrap_or_else(|| "none".to_owned()),
        );
        self.code(
            "Retry after",
            problem
                .retry_after_millis
                .map_or_else(|| "none".to_owned(), |delay| format!("{delay}ms")),
        );
        self.code(
            "Cancellation stage",
            problem
                .cancellation_stage
                .as_ref()
                .map(scalar)
                .transpose()?
                .unwrap_or_else(|| "none".to_owned()),
        );
        let details = problem
            .details
            .iter()
            .map(|detail| format!("{}: {}", detail.code, detail.message))
            .collect::<Vec<_>>();
        self.text("Details", list_or_none(&details));
        let legal_actions = problem
            .legal_actions
            .iter()
            .map(scalar)
            .collect::<serde_json::Result<Vec<_>>>()?;
        self.code("Legal actions", list_or_none(&legal_actions));
        if let Some(coverage) = &problem.coverage {
            self.push_coverage(coverage)?;
        } else {
            self.code("Coverage", "not_available");
        }
        Ok(())
    }

    fn code(&mut self, label: &'static str, value: impl Into<String>) {
        self.fields.push(HumanField {
            label,
            value: HumanFieldValue::Code(value.into()),
        });
    }

    fn payload(&mut self, operation: &str, payload: Option<&Value>) -> serde_json::Result<()> {
        self.fields.push(HumanField {
            label: "Payload",
            value: payload_preview(operation, payload)?,
        });
        Ok(())
    }

    fn text(&mut self, label: &'static str, value: impl Into<String>) {
        self.fields.push(HumanField {
            label,
            value: HumanFieldValue::Text(value.into()),
        });
    }
}

fn scalar<T: Serialize>(value: &T) -> serde_json::Result<String> {
    Ok(match serde_json::to_value(value)? {
        Value::String(value) => value,
        value => value.to_string(),
    })
}

/// `success` only for evidence the read completed; a read that ended any other
/// way is named by its termination, so an unavailable read with no payload
/// never reads as a successful empty answer.
fn evidence_status(termination: OperationTermination) -> serde_json::Result<String> {
    match termination {
        OperationTermination::Completed => Ok("success".to_owned()),
        OperationTermination::Partial
        | OperationTermination::Cancelled
        | OperationTermination::TimedOut
        | OperationTermination::Failed
        | OperationTermination::Unavailable
        | OperationTermination::EffectUnknown => scalar(&termination),
    }
}

fn optional_count(value: Option<u64>) -> String {
    value.map_or_else(|| "unknown".to_owned(), |count| count.to_string())
}

fn list_or_none(values: &[String]) -> String {
    if values.is_empty() {
        "none".to_owned()
    } else {
        values.join(", ")
    }
}

const MAX_HUMAN_PAYLOAD_CHARS: usize = 6_000;

fn payload_preview(
    operation: &str,
    payload: Option<&Value>,
) -> serde_json::Result<HumanFieldValue> {
    let Some(payload) = payload else {
        return Ok(HumanFieldValue::Block("none".to_owned()));
    };
    let (rendered, markdown) = if operation == "source_body"
        && let Value::Object(fields) = payload
        && let (Some(file), Some(start_line), Some(end_line), Some(body)) = (
            fields.get("file").and_then(Value::as_str),
            fields.get("start_line").and_then(Value::as_u64),
            fields.get("end_line").and_then(Value::as_u64),
            fields.get("body").and_then(Value::as_str),
        ) {
        let mut rendered = Md::new();
        rendered
            .code("text", &format!("{file}:{start_line}-{end_line}"))
            .blank()
            .code("text", body);
        (rendered.render(), true)
    } else if let Some(rendered) = code_graph_page_preview(operation, payload) {
        (rendered, operation == "code_implementations")
    } else if let Some(rendered) = feedback_list_preview(operation, payload) {
        (rendered, false)
    } else {
        let rendered = match payload {
            Value::String(value) => value.clone(),
            _ => serde_json::to_string_pretty(payload)?,
        };
        (rendered, false)
    };
    let rendered = bounded_payload(rendered, markdown);
    Ok(if markdown {
        HumanFieldValue::Markdown(rendered)
    } else {
        HumanFieldValue::Block(rendered)
    })
}

/// One line per symbol for the code-graph navigation pages, with the type
/// hierarchy drawn as its implements/extends tree. `None` falls back to the
/// JSON payload, so an unexpected shape is never hidden.
fn code_graph_page_preview(operation: &str, payload: &Value) -> Option<String> {
    if !matches!(
        operation,
        "code_callers"
            | "code_callees"
            | "code_implementations"
            | "code_type_hierarchy"
            | "code_signature_search"
    ) {
        return None;
    }
    let items = payload.get("items")?.as_array()?;
    let mut rendered = String::new();
    if items.is_empty() {
        rendered.push_str("no matches\n");
    } else if operation == "code_type_hierarchy" {
        push_hierarchy_roots(items, &mut rendered)?;
    } else {
        for item in items {
            if operation == "code_implementations" {
                push_implementation_entry(item, &mut rendered)?;
            } else {
                push_symbol_entry(item, &mut rendered)?;
            }
        }
    }
    if operation == "code_implementations" {
        let mut trailer = String::new();
        push_page_trailer(payload, &mut trailer)?;
        if !trailer.is_empty() {
            let mut markdown = Md::new();
            markdown.code("text", trailer.trim_end());
            rendered.push_str(&markdown.render());
        }
    } else {
        push_page_trailer(payload, &mut rendered)?;
    }
    Some(rendered.trim_end().to_owned())
}

/// One line per listed finding, so a page shows every finding and repeated
/// diagnostics are visible at a glance. Each line carries the `get_handle`
/// that reads the finding in full. `None` falls back to the JSON payload.
fn feedback_list_preview(operation: &str, payload: &Value) -> Option<String> {
    if operation != "feedback_list" {
        return None;
    }
    let findings = payload.get("findings")?.as_array()?;
    if findings.is_empty() {
        return Some("no findings".to_owned());
    }
    let mut rendered = String::new();
    for item in findings {
        let finding = item.get("finding")?;
        let get_handle = item.get("get_handle")?.as_str()?;
        match finding
            .get("diagnostic_projection")
            .filter(|value| !value.is_null())
        {
            Some(diagnostic) => {
                // Name the file by path and line when the read resolved
                // them; the opaque occurrence and byte span are the fallback.
                let location = match item.get("location").filter(|value| !value.is_null()) {
                    Some(location) => format!(
                        "{}:{}",
                        location.get("path")?.as_str()?,
                        location.get("start_line")?.as_u64()?,
                    ),
                    None => format!(
                        "{}:{}-{}",
                        diagnostic.get("file")?.as_str()?,
                        diagnostic.pointer("/span/start_byte")?.as_u64()?,
                        diagnostic.pointer("/span/end_byte")?.as_u64()?,
                    ),
                };
                writeln!(
                    rendered,
                    "{} {} {location} {} get_handle={get_handle}",
                    diagnostic.get("severity")?.as_str()?,
                    diagnostic.get("code")?.as_str()?,
                    diagnostic.get("safe_bounded_message")?.as_str()?,
                )
                .ok()?;
            }
            None => writeln!(
                rendered,
                "finding {} {} get_handle={get_handle}",
                finding.get("classification")?.as_str()?,
                finding
                    .get("safe_bounded_preview")
                    .and_then(Value::as_str)
                    .unwrap_or("(no preview)"),
            )
            .ok()?,
        }
    }
    Some(rendered.trim_end().to_owned())
}

/// Starts a subtree at every entry whose parent is itself (the root) or is not
/// on this page, so a continuation page still renders every entry.
fn push_hierarchy_roots(items: &[Value], rendered: &mut String) -> Option<()> {
    let page_ids = items.iter().filter_map(item_node_id).collect::<Vec<_>>();
    for item in items {
        let parent = item.get("parent_node_id").and_then(Value::as_str);
        if parent == item_node_id(item) || parent.is_none_or(|parent| !page_ids.contains(&parent)) {
            push_hierarchy_subtree(items, item, 0, rendered)?;
        }
    }
    Some(())
}

/// One relation, implementation, or signature match: its symbol line, the
/// traversal annotations, then its signature when present.
fn push_symbol_entry(item: &Value, rendered: &mut String) -> Option<()> {
    let symbol = item.get("symbol").unwrap_or(item);
    rendered.push_str(&symbol_line(symbol)?);
    if let Some(depth) = item.get("depth").and_then(Value::as_u64) {
        write!(rendered, " depth={depth}").ok()?;
    }
    if item.get("dispatch_via_trait").and_then(Value::as_bool) == Some(true)
        && let Some(from) = item.get("dispatch_from").and_then(Value::as_str)
    {
        write!(rendered, " via trait {from}").ok()?;
    }
    rendered.push('\n');
    if let Some(signature) = symbol.get("signature").and_then(Value::as_str) {
        writeln!(rendered, "  {signature}").ok()?;
    }
    Some(())
}

fn push_implementation_entry(item: &Value, rendered: &mut String) -> Option<()> {
    let mut symbol = String::new();
    push_symbol_entry(item, &mut symbol)?;
    let mut markdown = Md::new();
    markdown.code("text", symbol.trim_end()).blank();
    if let Some(body) = item.get("body").and_then(Value::as_str) {
        markdown.code("text", body).blank();
    }
    rendered.push_str(&markdown.render());
    Some(())
}

fn push_page_trailer(payload: &Value, rendered: &mut String) -> Option<()> {
    for gap in payload
        .get("support_gaps")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let reason = gap.get("reason").and_then(Value::as_str)?;
        writeln!(rendered, "support gap: {reason}").ok()?;
    }
    Some(())
}

fn push_hierarchy_subtree(
    items: &[Value],
    item: &Value,
    depth: usize,
    rendered: &mut String,
) -> Option<()> {
    let symbol = item.get("symbol")?;
    let node_id = symbol.get("node_id").and_then(Value::as_str)?;
    let line = symbol_line(symbol)?;
    if depth == 0 {
        writeln!(rendered, "{line}").ok()?;
    } else {
        let relation = item.get("edge_kind").and_then(Value::as_str)?;
        let pad = "  ".repeat(depth - 1);
        writeln!(rendered, "{pad}|- {relation} {line}").ok()?;
    }
    for child in items.iter().filter(|child| {
        child.get("parent_node_id").and_then(Value::as_str) == Some(node_id)
            && item_node_id(child) != Some(node_id)
    }) {
        push_hierarchy_subtree(items, child, depth + 1, rendered)?;
    }
    Some(())
}

fn item_node_id(item: &Value) -> Option<&str> {
    item.pointer("/symbol/node_id").and_then(Value::as_str)
}

fn symbol_line(symbol: &Value) -> Option<String> {
    Some(format!(
        "{} ({}) {}:{} node_id={}",
        symbol.get("qualified_name").and_then(Value::as_str)?,
        symbol.get("kind").and_then(Value::as_str)?,
        symbol.get("file").and_then(Value::as_str)?,
        symbol.get("line").and_then(Value::as_u64)?,
        symbol.get("node_id").and_then(Value::as_str)?,
    ))
}

fn bounded_payload(rendered: String, markdown: bool) -> String {
    let Some((end, _)) = rendered.char_indices().nth(MAX_HUMAN_PAYLOAD_CHARS) else {
        return rendered;
    };
    let preview = if markdown {
        whole_markdown_prefix(&rendered, end)
    } else {
        &rendered[..end]
    };
    format!(
        "{preview}\n… payload truncated after {} characters; request format json (`--json` on the CLI, `\"format\": \"json\"` over MCP) for the complete typed result",
        preview.chars().count()
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tracedecay_contracts::{
        CancellationObservation, CancellationStage, CoverageCompleteness, CoverageDomainState,
        Deadline, EvidenceCoverage, EvidenceDomain, OperationBudgetUsage, OperationReceipt,
        OperationTermination,
    };
    use tracedecay_daemon_protocol::RequestedOutputFormat;
    use tracedecay_domain::UtcMicros;

    use super::{
        BindingId, CanonicalHumanView, HumanField, HumanFieldValue, evidence_status,
        payload_preview as payload_field,
    };

    fn payload_preview(
        operation: &str,
        payload: Option<&serde_json::Value>,
    ) -> serde_json::Result<String> {
        match payload_field(operation, payload)? {
            HumanFieldValue::Block(value) | HumanFieldValue::Markdown(value) => Ok(value),
            field => panic!("unexpected payload field: {field:?}"),
        }
    }

    fn visible_payload(operation: &str, payload: Option<&serde_json::Value>) -> String {
        super::super::markdown::render(CanonicalHumanView {
            heading: operation.to_owned(),
            fields: vec![HumanField {
                label: "Payload",
                value: payload_field(operation, payload).expect("payload field"),
            }],
        })
        .as_str()
        .to_owned()
    }

    fn code(label: &'static str, value: &str) -> HumanField {
        HumanField {
            label,
            value: HumanFieldValue::Code(value.to_owned()),
        }
    }

    fn block(label: &'static str, value: &str) -> HumanField {
        HumanField {
            label,
            value: HumanFieldValue::Block(value.to_owned()),
        }
    }

    /// Partial evidence must be projected into the typed human fields that name
    /// what was covered, coverage, per-domain state, paging cursor, receipt,
    /// and cancellation. Markdown rendering and
    /// escaping belong to `cli::output::markdown`, so a display-label rename
    /// must not land here.
    #[test]
    fn partial_evidence_extracts_the_typed_coverage_fields() {
        let mut view = CanonicalHumanView {
            heading: "feedback_list".to_owned(),
            fields: Vec::new(),
        };
        view.push_coverage(&EvidenceCoverage {
            requested_domains: vec![EvidenceDomain::Source, EvidenceDomain::Test],
            visited: Some(5),
            eligible: Some(4),
            returned: 2,
            completeness: CoverageCompleteness::Partial,
            domains: vec![
                CoverageDomainState {
                    domain: EvidenceDomain::Source,
                    completeness: CoverageCompleteness::Partial,
                },
                CoverageDomainState {
                    domain: EvidenceDomain::Test,
                    completeness: CoverageCompleteness::Unknown,
                },
            ],
        })
        .unwrap();
        view.code("Cursor", "cursor.opaque");
        view.push_receipt(&OperationReceipt {
            started_at: UtcMicros(10),
            ended_at: UtcMicros(20),
            effective_deadline: Deadline::new(UtcMicros(30)).unwrap(),
            cancellation: Some(CancellationObservation {
                stage: CancellationStage::DuringRead,
                observed_at: UtcMicros(18),
            }),
            budget: OperationBudgetUsage {
                units_consumed: 3,
                bytes_consumed: 40,
                elapsed_micros: 10,
            },
            termination: OperationTermination::Partial,
        })
        .unwrap();
        view.payload("feedback_list", Some(&json!({"items": [1, 2]})))
            .unwrap();

        assert_eq!(view.heading, "feedback_list");
        assert_eq!(
            view.fields,
            vec![
                code("Coverage", "partial"),
                code("Coverage counts", "visited=5, eligible=4, returned=2"),
                code("Coverage domains", "source:partial, test:unknown"),
                code("Cursor", "cursor.opaque"),
                code("Termination", "partial"),
                code(
                    "Receipt",
                    "started=10, ended=20, deadline=30, units=3, bytes=40, elapsed_us=10",
                ),
                code("Cancellation stage", "during_read"),
                block("Payload", "{\n  \"items\": [\n    1,\n    2\n  ]\n}"),
            ]
        );
    }

    #[test]
    fn evidence_status_says_success_only_for_a_completed_read() {
        assert_eq!(
            [
                OperationTermination::Completed,
                OperationTermination::Partial,
                OperationTermination::Failed,
                OperationTermination::Unavailable,
            ]
            .map(|termination| evidence_status(termination).unwrap()),
            ["success", "partial", "failed", "unavailable"]
        );
    }

    #[test]
    fn source_body_preview_leads_with_location_and_bounded_source() {
        let preview = visible_payload(
            "source_body",
            Some(&json!({
                "node_id": "symbol.example",
                "file": "src/lib.rs",
                "start_line": 7,
                "end_line": 9,
                "body": "pub fn answer() {\n    42\n}",
            })),
        );

        assert_eq!(
            preview,
            "## source\\_body\n\n### Payload\n\n\
             ```text\nsrc/lib.rs:7-9\n```\n\n\
             ```text\npub fn answer() {\n    42\n}\n```\n"
        );
    }

    #[test]
    fn source_body_preview_omits_an_oversized_body_whole() {
        let body = format!("fn oversized() {{\n{}\n}}", "    do_work();\n".repeat(600));
        let preview = visible_payload(
            "source_body",
            Some(&json!({
                "node_id": "symbol.oversized",
                "file": "src/lib.rs",
                "start_line": 7,
                "end_line": 608,
                "body": body,
            })),
        );

        assert_eq!(
            preview,
            "## source\\_body\n\n### Payload\n\n\
             ```text\nsrc/lib.rs:7-608\n```\n\n\n\
             … payload truncated after 30 characters; request format json (`--json` on the CLI, `\"format\": \"json\"` over MCP) for the complete typed result\n"
        );
    }

    #[test]
    fn source_body_preview_keeps_embedded_fences_inside_the_whole_body() {
        let body = "fn markdown() {\n    let text = r#\"\n```rust\nfn example() {}\n```\n\"#;\n}";
        let preview = visible_payload(
            "source_body",
            Some(&json!({
                "file": "src/lib.rs",
                "start_line": 1,
                "end_line": 8,
                "body": body,
            })),
        );

        assert_eq!(
            preview,
            "## source\\_body\n\n### Payload\n\n\
             ```text\nsrc/lib.rs:1-8\n```\n\n\
             ````text\nfn markdown() {\n    let text = r#\"\n```rust\nfn example() {}\n```\n\"#;\n}\n````\n"
        );
    }

    #[test]
    fn final_response_omits_a_large_unicode_body_and_preserves_the_typed_result() {
        let body = format!("fn unicode() {{\n    \"{}\";\n}}", "💻".repeat(4_000));
        let payload = json!({
            "node_id": "symbol.unicode",
            "file": "src/lib.rs",
            "start_line": 1,
            "end_line": 3,
            "body": body,
        });
        let envelope = serde_json::from_value(json!({
            "contract": {
                "schema_id": "schema.application.primitive.source-body.result",
                "schema_revision": 1,
            },
            "request_id": "request.cli.source_body.0",
            "scope": {
                "project_id": "proj_a5b3d7e3ebe14ca7",
                "reference": "refs/heads/master",
                "repository_id": "repository.daemon.source",
                "scope_digest": format!("sha256:{}", "8".repeat(64)),
                "worktree_id": "worktree.daemon.source",
            },
            "outcome": {"outcome": "result", "value": payload},
        }))
        .unwrap();
        let result = super::super::tool_result::render_application_result(
            None,
            "source_body",
            &BindingId::new("binding.cli.source_body.v1").unwrap(),
            &Ok(envelope),
            RequestedOutputFormat::Markdown,
        )
        .unwrap();
        let text = result.value["content"][0]["text"].as_str().unwrap();

        assert!(
            text.contains("## source\\_body\n\n### Payload\n\n```text\nsrc/lib.rs:1-3\n```"),
            "{text}"
        );
        assert!(
            !text.contains("fn unicode()") && !text.contains('💻'),
            "a partial Unicode body was shown: {text}"
        );
        assert!(text.len() <= tracedecay_mcp_catalog::MAX_RESPONSE_CHARS);
        assert_eq!(
            result.structured_result().unwrap()["outcome"]["value"],
            payload
        );
    }

    #[test]
    fn implementation_preview_omits_an_oversized_body_whole() {
        let body = format!("fn oversized() {{\n{}\n}}", "    do_work();\n".repeat(600));
        let preview = visible_payload(
            "code_implementations",
            Some(&json!({
                "items": [{
                    "symbol": symbol("m", "oversized", "method", 3),
                    "body": body,
                }],
                "support_gaps": [],
            })),
        );

        assert_eq!(
            preview,
            "## code\\_implementations\n\n### Payload\n\n\
             ```text\nsrc/lib.rs::oversized (method) src/lib.rs:3 node_id=m\n```\n\n\n\
             … payload truncated after 67 characters; request format json (`--json` on the CLI, `\"format\": \"json\"` over MCP) for the complete typed result\n"
        );
    }

    #[test]
    fn implementation_preview_keeps_complete_bodies_before_an_oversized_one() {
        let first = "fn small() {\n    1\n}";
        let oversized = format!("fn oversized() {{\n{}\n}}", "    do_work();\n".repeat(600));
        let preview = visible_payload(
            "code_implementations",
            Some(&json!({
                "items": [
                    {"symbol": symbol("small", "small", "method", 3), "body": first},
                    {"symbol": symbol("large", "oversized", "method", 7), "body": oversized},
                ],
                "support_gaps": [],
            })),
        );

        assert_eq!(
            preview,
            "## code\\_implementations\n\n### Payload\n\n\
             ```text\nsrc/lib.rs::small (method) src/lib.rs:3 node_id=small\n```\n\n\
             ```text\nfn small() {\n    1\n}\n```\n\n\
             ```text\nsrc/lib.rs::oversized (method) src/lib.rs:7 node_id=large\n```\n\n\n\
             … payload truncated after 172 characters; request format json (`--json` on the CLI, `\"format\": \"json\"` over MCP) for the complete typed result\n"
        );
    }

    fn symbol(node_id: &str, name: &str, kind: &str, line: u32) -> serde_json::Value {
        json!({
            "node_id": node_id,
            "name": name,
            "qualified_name": format!("src/lib.rs::{name}"),
            "kind": kind,
            "file": "src/lib.rs",
            "line": line,
            "end_line": line,
            "signature": null,
            "is_async": false,
            "score": null,
        })
    }

    #[test]
    fn type_hierarchy_preview_draws_the_implements_tree() {
        let preview = payload_preview(
            "code_type_hierarchy",
            Some(&json!({
                "items": [
                    {"symbol": symbol("t", "Shape", "trait", 1), "parent_node_id": "t", "edge_kind": "root", "depth": 0},
                    {"symbol": symbol("b", "Base", "struct", 5), "parent_node_id": "t", "edge_kind": "implements", "depth": 1},
                    {"symbol": symbol("d", "Derived", "class", 9), "parent_node_id": "b", "edge_kind": "extends", "depth": 2},
                ],
                "support_gaps": [],
                "next_cursor": null,
            })),
        )
        .unwrap();

        assert_eq!(
            preview,
            "src/lib.rs::Shape (trait) src/lib.rs:1 node_id=t\n\
             |- implements src/lib.rs::Base (struct) src/lib.rs:5 node_id=b\n  \
             |- extends src/lib.rs::Derived (class) src/lib.rs:9 node_id=d"
        );
    }

    #[test]
    fn implementation_preview_carries_each_body_and_its_support_gaps() {
        let preview = visible_payload(
            "code_implementations",
            Some(&json!({
                "items": [{
                    "symbol": symbol("m", "area", "method", 3),
                    "edge_kind": "implementation",
                    "dispatch_from": null,
                    "body": "fn area() {\n    1\n}",
                }],
                "support_gaps": [{"provider": null, "language": null, "reason": "partial"}],
                "next_cursor": "cursor.next",
            })),
        );

        assert_eq!(
            preview,
            "## code\\_implementations\n\n### Payload\n\n\
             ```text\nsrc/lib.rs::area (method) src/lib.rs:3 node_id=m\n```\n\n\
             ```text\nfn area() {\n    1\n}\n```\n\n\
             ```text\nsupport gap: partial\n```\n"
        );
    }

    /// A callers page carries its continuation twice in the typed result,
    /// as `payload.next_cursor` and as the evidence page cursor. The human
    /// view prints it once, so a long cursor does not double the answer.
    #[test]
    fn partial_callers_page_prints_its_continuation_once() {
        let cursor = "cursor.callers-page-2";
        let envelope: tracedecay_contracts::ApplicationEnvelope<serde_json::Value> =
            serde_json::from_value(json!({
                "contract": {
                    "schema_id": "schema.application.primitive.code-callers.result",
                    "schema_revision": 1
                },
                "request_id": "request.cli.callers.0",
                "scope": {
                    "project_id": "proj_a5b3d7e3ebe14ca7",
                    "reference": "refs/heads/master",
                    "repository_id": "repository.daemon.callers",
                    "scope_digest": format!("sha256:{}", "8".repeat(64)),
                    "worktree_id": "worktree.daemon.callers"
                },
                "outcome": {
                    "outcome": "evidence",
                    "value": {
                        "authority": {
                            "authorized_scope_digest": format!("sha256:{}", "8".repeat(64)),
                            "disclosure": "evidence",
                            "grant_digest": format!("sha256:{}", "5".repeat(64)),
                            "grant_id": "grant.daemon.callable-code.callers",
                            "grant_revision": 1,
                            "policy": {
                                "decision_id": "route.callable-code.binding.tracedecay-daemon.project-open",
                                "digest": format!("sha256:{}", "a".repeat(64)),
                                "evaluator_revision": "project-source-access.v1",
                                "revision": 1
                            },
                            "revalidated_at": 100
                        },
                        "contributions": [],
                        "coverage": {
                            "completeness": "partial",
                            "domains": [{"completeness": "partial", "domain": "graph"}],
                            "eligible": 2,
                            "requested_domains": ["graph"],
                            "returned": 1,
                            "visited": 2
                        },
                        "evidence_authorities": [],
                        "execution": {
                            "budget": {"bytes_consumed": 0, "elapsed_micros": 10, "units_consumed": 0},
                            "cancellation": null,
                            "effective_deadline": {"expires_at": 500},
                            "ended_at": 110,
                            "started_at": 100,
                            "termination": "partial"
                        },
                        "omissions": [],
                        "page": {
                            "cursor": {"cursor": cursor, "kind": "opaque"},
                            "expires_at": 400,
                            "returned": 1,
                            "sort_contract_id": "sort.application.retrieval.stable",
                            "sort_revision": 1,
                            "total": 2
                        },
                        "payload": {
                            "items": [{
                                "depth": 1,
                                "edge_kind": "calls",
                                "symbol": symbol("c", "caller", "function", 4),
                            }],
                            "support_gaps": [],
                            "next_cursor": cursor,
                            "total": 2,
                            "truncated": true
                        },
                        "scores": [],
                        "temporal": {
                            "freshness": "current",
                            "requested_at": 110,
                            "requested_mode": {"kind": "current"},
                            "resolved_at": 110,
                            "source_generation": null,
                            "watermark_digest": null
                        }
                    }
                }
            }))
            .expect("callers envelope");
        let view = CanonicalHumanView::from_application_result(
            "code_callers",
            &BindingId::new("binding.cli.code_callers.v1").unwrap(),
            &Ok(envelope),
        )
        .unwrap();

        let text = super::super::markdown::render(view).as_str().to_owned();
        let Some((payload, rest)) = text.split_once("\n- Status:") else {
            panic!("human view must name status: {text}");
        };
        assert!(
            rest.contains(cursor),
            "the continuation must remain visible: {text}"
        );
        assert!(
            !payload.contains(cursor),
            "the payload must not repeat the continuation: {text}"
        );
    }

    /// A feedback list renders one line per finding with the handle that
    /// reads it, so a page shows every finding and repeats are visible.
    #[test]
    fn feedback_list_renders_one_line_per_finding() {
        let diagnostic = |handle: &str| {
            json!({
                "result_id": "feedback.result.v1.a",
                "cycle_id": "cycle.a",
                "scope": {},
                "get_handle": handle,
                "expand_handle": null,
                "finding": {
                    "finding_id": "feedback.finding.v1.a",
                    "classification": "new",
                    "lifecycle": "active",
                    "retrieval_anchor_id": "anchor.a",
                    "provider_state": "supported_completed_complete",
                    "safe_bounded_preview": "Cannot find module 'remote/machine'.",
                    "diagnostic_projection": {
                        "file": "file.daemon.a",
                        "span": {"start_byte": 176, "end_byte": 202},
                        "symbol": null,
                        "code": "TS2307",
                        "severity": "error",
                        "safe_bounded_message": "Cannot find module 'remote/machine'.",
                        "producer": "code_diagnostic"
                    }
                }
            })
        };
        let advisory = json!({
            "result_id": "feedback.result.v1.a",
            "cycle_id": "cycle.a",
            "scope": {},
            "get_handle": "rh_advisory",
            "expand_handle": null,
            "finding": {
                "finding_id": "feedback.finding.v1.b",
                "classification": "unknown",
                "lifecycle": "active",
                "retrieval_anchor_id": null,
                "provider_state": "supported_completed_complete",
                "safe_bounded_preview": "Review thread is unresolved."
            }
        });
        let mut located = diagnostic("rh_located");
        located["location"] = json!({"path": "src/app.ts", "start_line": 7, "end_line": 7});
        let payload = json!({
            "findings": [diagnostic("rh_one"), diagnostic("rh_two"), located, advisory]
        });
        assert_eq!(
            payload_preview("feedback_list", Some(&payload)).unwrap(),
            "error TS2307 file.daemon.a:176-202 Cannot find module 'remote/machine'. get_handle=rh_one\n\
             error TS2307 file.daemon.a:176-202 Cannot find module 'remote/machine'. get_handle=rh_two\n\
             error TS2307 src/app.ts:7 Cannot find module 'remote/machine'. get_handle=rh_located\n\
             finding unknown Review thread is unresolved. get_handle=rh_advisory"
        );
        assert_eq!(
            payload_preview("feedback_list", Some(&json!({"findings": []}))).unwrap(),
            "no findings"
        );
    }
}
