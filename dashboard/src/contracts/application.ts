// Application problem and receipt types the dashboard decodes. The Rust catalog
// that generated this file is retired, so it is maintained here.

export type UnknownValue = string & {};
export type RetryDirective = "never" | "same_request" | "after_delay" | "after_revalidate" | "after_reconcile" | UnknownValue;
export type LegalAction = "correct_request" | "reauthorize" | "refresh" | "retry" | "reconcile" | "reset" | "contact_administrator" | UnknownValue;
export type OperationTermination = (typeof OPERATION_TERMINATIONS)[number] | UnknownValue;
export type EffectTermination = "completed" | "cancelled" | "timed_out" | "failed" | "partial" | "effect_unknown" | UnknownValue;
export type ApplicationProblemKind = "invalid_request" | "not_found_or_not_authorized" | "conflict" | "partial_effect" | "stale" | "unsupported" | "unavailable" | "execution_failed" | "reset_required" | "saturated" | "cancelled" | "timed_out" | UnknownValue;
export type ApplicationUnavailableClassV1 = "authority" | "backend_unavailable" | "backend_disconnected" | "backend_retryable" | UnknownValue;
export type ApplicationExecutionFailureClassV1 = "denied" | "malformed_output" | "permanent" | UnknownValue;
export type StreamEventName = "open" | "item" | "progress" | "resume_gap" | OperationTermination;
export type Decoder<T> = (value: unknown) => T;
export type CanonicalJsonSchema = Readonly<Record<string, unknown>>;
export type CanonicalCancellation = Readonly<Record<string, unknown>>;
export interface ContractRef { schema_id: string; schema_revision: number; [key: string]: unknown }
export interface SafeDiagnostic { code: string; message: string; [key: string]: unknown }
type DaemonServiceUnitObservationV1 = { readonly state: "not_installed" } | { readonly error: string; readonly state: "unobservable" } | { readonly path: string; readonly serves: string; readonly state: "installed" };
type DiagnosticsSearchedTsconfigV1 = { readonly path: string; readonly present: boolean };

export type ApplicationProblemDetailV1 = { readonly cause: string; readonly kind: "parked"; readonly remedy: string; readonly retries_on_wake: boolean } | { readonly active: number; readonly committed: number; readonly kind: "stale_refresh_frontier"; readonly requested: number } | { readonly current: number; readonly field: string; readonly kind: "stale_precondition"; readonly requested: number } | { readonly deadline_ms: number; readonly kind: "lock_deadline"; readonly resource: string } | { readonly authority: string; readonly found_version?: number | null; readonly kind: "reset_required"; readonly reason: string; readonly remedy: string; readonly required_version?: number | null } | { readonly file?: string | null; readonly kind: "diagnostics_unsupported"; readonly searched: readonly DiagnosticsSearchedTsconfigV1[] } | { readonly generation?: string | null; readonly kind: "diagnostics_pending"; readonly producer: string } | { readonly kind: "code_graph_rewarming"; readonly retry_after_millis: number } | { readonly cause: string; readonly kind: "project_open_backoff"; readonly retry_after_millis: number } | { readonly kind: "daemon_unreachable"; readonly named_by?: string | null; readonly service_unit: DaemonServiceUnitObservationV1; readonly socket: string };
export interface OperationReceipt { started_at: number; ended_at: number; effective_deadline: unknown; cancellation: unknown | null; budget: { units_consumed: number; bytes_consumed: number; elapsed_micros: number; [key: string]: unknown }; termination: OperationTermination; [key: string]: unknown }
export interface EffectReceipt { operation: string; request_id: string; actor: string; scope: Record<string, unknown>; effect_class: string; idempotency_key: string; input_digest: string; expected_state: string; policy_digest: string; configuration_digest: string; catalog_digest: string; privacy_digest: string; outcome: EffectTermination; committed_state: string | null; external_proof: string | null; [key: string]: unknown }
export type PageCursor = { kind: "opaque"; cursor: string; [key: string]: unknown }; export interface PageState { sort_contract_id: string; sort_revision: number; total: number | null; returned: number; cursor: PageCursor | null; expires_at: number | null; [key: string]: unknown }
export interface EvidencePacket<T> { temporal: Record<string, unknown>; authority: Record<string, unknown>; evidence_authorities: unknown[]; coverage: Record<string, unknown>; omissions: unknown[]; scores: unknown[]; contributions: unknown[]; page: PageState; execution: OperationReceipt; payload: T | null; [key: string]: unknown }
export interface PreviewResult<T> { preview_id: string; preview_digest: string; effect_class: string; authority: Record<string, unknown>; expected_state: string; execution: OperationReceipt; payload: T | null; [key: string]: unknown }
export interface EffectResult<T> { effect_id: string; effect_class: string; idempotency_key: string; authority: Record<string, unknown>; expected_state: string; execution: OperationReceipt; reconciliation: string; receipt: Record<string, unknown>; payload: T | null; [key: string]: unknown }
export type ApplicationOutcome<T> = { outcome: "evidence"; value: EvidencePacket<T>; [key: string]: unknown } | { outcome: "preview"; value: PreviewResult<T>; [key: string]: unknown } | { outcome: "effect"; value: EffectResult<T>; [key: string]: unknown };
export interface ApplicationEnvelope<T> { contract: ContractRef; request_id: string; scope: Record<string, unknown>; outcome: ApplicationOutcome<T>; [key: string]: unknown }
export interface ApplicationProblemRecord { revision: number; kind: ApplicationProblemKind; code: string; message: string; diagnostic: SafeDiagnostic | null; detail: ApplicationProblemDetailV1 | null; committed_receipt: EffectReceipt | null; owning_layer: string; terminality: string; retryable: boolean; retry: RetryDirective; retry_scope: string | null; retry_after_millis: number | null; cancellation_stage: string | null; unavailable_classification: ApplicationUnavailableClassV1 | null; execution_failure_classification: ApplicationExecutionFailureClassV1 | null; request_id: string; trace_id: string; details: SafeDiagnostic[]; legal_actions: LegalAction[]; coverage: unknown | null; [key: string]: unknown }
export interface ApplicationProblemEnvelope { contract: ContractRef; request_id: string; problem: ApplicationProblemRecord; [key: string]: unknown }
export type HttpSuccessEnvelope<T> = ApplicationEnvelope<T> & { binding_id: string };
export type HttpProblemEnvelope = ApplicationProblemEnvelope & { binding_id?: string };
export type HttpEnvelope<T> = { kind: "success"; value: HttpSuccessEnvelope<T>; [key: string]: unknown } | { kind: "problem"; value: HttpProblemEnvelope; [key: string]: unknown };
export interface HttpSseEvent<T = unknown> { event: StreamEventName; data: T | unknown; [key: string]: unknown }
function canonicalJsonValue(value: unknown): unknown { if (Array.isArray(value)) return value.map(canonicalJsonValue); if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, item]) => [key, canonicalJsonValue(item)])); return value; }
function canonicalJsonKey(value: unknown): string { const encoded = JSON.stringify(canonicalJsonValue(value)); if (encoded === undefined) throw new TypeError("value is not canonical JSON"); return encoded; }
function sameJson(left: unknown, right: unknown): boolean { return canonicalJsonKey(left) === canonicalJsonKey(right); }
function schemaObject(value: unknown, field: string): Record<string, unknown> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`malformed canonical schema: ${field} must be an object`); return value as Record<string, unknown>; }
function localSchema(root: CanonicalJsonSchema, reference: string): CanonicalJsonSchema { if (!reference.startsWith("#/")) throw new TypeError(`unsupported canonical schema reference: ${reference}`); let current: unknown = root; for (const raw of reference.slice(2).split("/")) { const part = raw.replaceAll("~1", "/").replaceAll("~0", "~"); current = schemaObject(current, reference)[part]; } return schemaObject(current, reference); }
function schemaTypeMatches(value: unknown, expected: string): boolean { switch (expected) { case "null": return value === null; case "boolean": return typeof value === "boolean"; case "integer": return typeof value === "number" && Number.isSafeInteger(value); case "number": return typeof value === "number" && Number.isFinite(value); case "string": return typeof value === "string"; case "array": return Array.isArray(value); case "object": return typeof value === "object" && value !== null && !Array.isArray(value); default: throw new TypeError(`unsupported canonical schema type: ${expected}`); } }
function validateCanonicalSchema(value: unknown, schemaValue: unknown, root: CanonicalJsonSchema, path: string, resolving: Set<string>): void {
  if (typeof schemaValue === "boolean") { if (!schemaValue) throw new TypeError(`${path} is rejected by the canonical schema`); return; }
  const schema = schemaObject(schemaValue, path);
  if (typeof schema.$ref === "string") { if (resolving.has(schema.$ref)) throw new TypeError(`cyclic canonical schema reference: ${schema.$ref}`); resolving.add(schema.$ref); validateCanonicalSchema(value, localSchema(root, schema.$ref), root, path, resolving); resolving.delete(schema.$ref); return; }
  if ("const" in schema && !sameJson(value, schema.const)) throw new TypeError(`${path} does not match the canonical constant`);
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => sameJson(value, candidate))) throw new TypeError(`${path} is not a canonical enum value`);
  if (Array.isArray(schema.allOf)) for (const part of schema.allOf) validateCanonicalSchema(value, part, root, path, new Set(resolving));
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((part) => { try { validateCanonicalSchema(value, part, root, path, new Set(resolving)); return true; } catch { return false; } })) throw new TypeError(`${path} does not match any canonical variant`);
  if (Array.isArray(schema.oneOf)) { const matches = schema.oneOf.filter((part) => { try { validateCanonicalSchema(value, part, root, path, new Set(resolving)); return true; } catch { return false; } }).length; if (matches !== 1) throw new TypeError(`${path} must match exactly one canonical variant`); }
  const expected = schema.type;
  if (typeof expected === "string" && !schemaTypeMatches(value, expected)) throw new TypeError(`${path} must be ${expected}`);
  if (Array.isArray(expected) && !expected.some((candidate) => typeof candidate === "string" && schemaTypeMatches(value, candidate))) throw new TypeError(`${path} has no canonical type`);
  if (typeof value === "string") { if (typeof schema.minLength === "number" && value.length < schema.minLength) throw new TypeError(`${path} is shorter than minLength`); if (typeof schema.maxLength === "number" && value.length > schema.maxLength) throw new TypeError(`${path} exceeds maxLength`); if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) throw new TypeError(`${path} does not match the canonical pattern`); }
  if (typeof value === "number") { if (schema.type === "integer") { if (schema.format === "uint32" && (value < 0 || value > 4_294_967_295)) throw new TypeError(`${path} is outside uint32`); if (schema.format === "uint64" && (value < 0 || value > Number.MAX_SAFE_INTEGER)) throw new TypeError(`${path} is outside safely representable uint64`); if (schema.format === "int64" && (value < Number.MIN_SAFE_INTEGER || value > Number.MAX_SAFE_INTEGER)) throw new TypeError(`${path} is outside safely representable int64`); } if (typeof schema.minimum === "number" && value < schema.minimum) throw new TypeError(`${path} is below minimum`); if (typeof schema.maximum === "number" && value > schema.maximum) throw new TypeError(`${path} exceeds maximum`); }
  if (Array.isArray(value)) { if (typeof schema.minItems === "number" && value.length < schema.minItems) throw new TypeError(`${path} has too few items`); if (typeof schema.maxItems === "number" && value.length > schema.maxItems) throw new TypeError(`${path} has too many items`); if (schema.uniqueItems === true) { const seen = new Set<string>(); for (const item of value) { const key = canonicalJsonKey(item); if (seen.has(key)) throw new TypeError(`${path} contains duplicate items`); seen.add(key); } } if (Array.isArray(schema.prefixItems)) schema.prefixItems.forEach((item, index) => { if (index < value.length) validateCanonicalSchema(value[index], item, root, `${path}[${index}]`, new Set()); }); if (schema.items !== undefined && !Array.isArray(schema.prefixItems)) value.forEach((item, index) => validateCanonicalSchema(item, schema.items, root, `${path}[${index}]`, new Set())); }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) { const object = value as Record<string, unknown>; const properties = schema.properties === undefined ? {} : schemaObject(schema.properties, `${path}.properties`); if (Array.isArray(schema.required)) for (const key of schema.required) if (typeof key === "string" && !(key in object)) throw new TypeError(`${path}.${key} is required`); for (const [key, propertyValue] of Object.entries(object)) { if (key in properties) validateCanonicalSchema(propertyValue, properties[key], root, `${path}.${key}`, new Set()); else if (schema.additionalProperties === false) throw new TypeError(`${path}.${key} is not allowed`); else if (typeof schema.additionalProperties === "object") validateCanonicalSchema(propertyValue, schema.additionalProperties, root, `${path}.${key}`, new Set()); } }
}
export function decodeCanonicalSchema<T>(value: unknown, schema: CanonicalJsonSchema): T { validateCanonicalSchema(value, schema, schema, "value", new Set()); return value as T; }
function record(value: unknown, field: string): Record<string, unknown> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`malformed canonical envelope: ${field} must be an object`); return value as Record<string, unknown>; }
function string(value: unknown, field: string): string { if (typeof value !== "string") throw new TypeError(`malformed canonical envelope: ${field} must be a string`); return value; }
function number(value: unknown, field: string): number { if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`malformed canonical envelope: ${field} must be a finite number`); return value; }
function array(value: unknown, field: string): unknown[] { if (!Array.isArray(value)) throw new TypeError(`malformed canonical envelope: ${field} must be an array`); return value; }
function safeInteger(value: unknown, field: string): number { const result = number(value, field); if (!Number.isSafeInteger(result)) throw new TypeError(`malformed canonical envelope: ${field} must be a safe integer`); return result; }
function unsignedInteger(value: unknown, field: string): number { const result = safeInteger(value, field); if (result < 0) throw new TypeError(`malformed canonical envelope: ${field} must be non-negative`); return result; }
const UTF8_ENCODER = new TextEncoder();
// Mirrors the application identifier contract: non-empty, trimmed, bounded in UTF-8 bytes, and free of control characters.
function identifier(value: unknown, field: string, maximumBytes: number): string { const result = string(value, field); if (result.length === 0 || result.trim() !== result || UTF8_ENCODER.encode(result).byteLength > maximumBytes || /\p{Cc}/u.test(result)) throw new TypeError(`malformed canonical envelope: ${field} is not a bounded identifier`); return result; }
function receipt(value: unknown, legalTerminations: readonly string[], cancellationContract: CanonicalCancellation): OperationReceipt { const result = record(value, "outcome.value.execution"); number(result.started_at, "execution.started_at"); number(result.ended_at, "execution.ended_at"); if (!("effective_deadline" in result) || !("cancellation" in result)) throw new TypeError("malformed canonical envelope: receipt fields are required"); const budget = record(result.budget, "execution.budget"); number(budget.units_consumed, "budget.units_consumed"); number(budget.bytes_consumed, "budget.bytes_consumed"); number(budget.elapsed_micros, "budget.elapsed_micros"); const termination = string(result.termination, "execution.termination"); if (!legalTerminations.includes(termination)) throw new TypeError(`malformed canonical envelope: termination ${termination} is not legal for this operation`); if ((termination === "cancelled" || termination === "timed_out") && result.cancellation === null) throw new TypeError("malformed canonical envelope: terminal cancellation observation is required"); if (result.cancellation !== null) { const contract = record(cancellationContract, "operation.cancellation"); const mode = string(contract.mode, "operation.cancellation.mode"); const observation = record(result.cancellation, "execution.cancellation"); const stage = string(observation.stage, "execution.cancellation.stage"); safeInteger(observation.observed_at, "execution.cancellation.observed_at"); if (!["before_admission", "before_read", "during_read", "before_effect", "effect_in_flight", "reconciling", "after_commit"].includes(stage)) throw new TypeError(`malformed canonical envelope: unknown cancellation stage ${stage}`); if (mode === "not_cancellable") { if (termination !== "timed_out") throw new TypeError("malformed canonical envelope: non-cancellable operation returned cancellation evidence"); } else { const points = array(contract.points, "operation.cancellation.points"); if (!points.includes(stage)) throw new TypeError(`malformed canonical envelope: cancellation stage ${stage} is not legal for this operation`); } } return result as unknown as OperationReceipt; }
// Page cursors are opaque bounded application identifiers (OpaqueCursor: 4 096 bytes) bound to the request that minted them.
function pageCursor(value: unknown): PageCursor { const result = record(value, "page.cursor"); const kind = string(result.kind, "page.cursor.kind"); if (kind === "opaque") identifier(result.cursor, "page.cursor.cursor", 4_096); else throw new TypeError(`malformed canonical envelope: unsupported page cursor kind ${kind}`); return result as PageCursor; }
// Sort contracts are catalog identifiers (MAX_CATALOG_IDENTIFIER_BYTES: 192); a page never returns more than its total.
function page(value: unknown): PageState { const result = record(value, "outcome.value.page"); identifier(result.sort_contract_id, "page.sort_contract_id", 192); const revision = unsignedInteger(result.sort_revision, "page.sort_revision"); if (revision < 1) throw new TypeError("malformed canonical envelope: page sort_revision must be positive"); const total = result.total === null ? null : unsignedInteger(result.total, "page.total"); const returned = unsignedInteger(result.returned, "page.returned"); if (total !== null && returned > total) throw new TypeError("malformed canonical envelope: page returned exceeds total"); if (result.cursor !== null) pageCursor(result.cursor); if (result.expires_at !== null) safeInteger(result.expires_at, "page.expires_at"); return result as PageState; }
function outcome<T>(kind: string, value: unknown, legalTerminations: readonly string[], cancellationContract: CanonicalCancellation, receiptContract: "operation" | "durable_effect", reconciliationContract: "not_required" | "required", decode: Decoder<T>): EvidencePacket<T> | PreviewResult<T> | EffectResult<T> { const result = record(value, "outcome.value"); if (!("payload" in result)) throw new TypeError("malformed canonical envelope: outcome.value.payload is required"); const lifecycleShapeIsLegal = (receiptContract === "durable_effect" && reconciliationContract === "required" && kind === "effect") || (receiptContract === "operation" && reconciliationContract === "not_required" && (kind === "evidence" || kind === "preview")); if (!lifecycleShapeIsLegal) throw new TypeError(`malformed canonical envelope: outcome ${kind} is outside the operation receipt contract`); receipt(result.execution, legalTerminations, cancellationContract); if (kind === "evidence") { record(result.temporal, "temporal"); record(result.authority, "authority"); array(result.evidence_authorities, "evidence_authorities"); record(result.coverage, "coverage"); array(result.omissions, "omissions"); array(result.scores, "scores"); array(result.contributions, "contributions"); page(result.page); } else if (kind === "preview") { string(result.preview_id, "preview_id"); string(result.preview_digest, "preview_digest"); string(result.effect_class, "effect_class"); record(result.authority, "authority"); string(result.expected_state, "expected_state"); } else if (kind === "effect") { string(result.effect_id, "effect_id"); string(result.effect_class, "effect_class"); string(result.idempotency_key, "idempotency_key"); record(result.authority, "authority"); string(result.expected_state, "expected_state"); string(result.reconciliation, "reconciliation"); record(result.receipt, "receipt"); } else throw new TypeError(`malformed canonical envelope: unsupported outcome ${kind}`); return { ...result, payload: result.payload === null ? null : decode(result.payload) } as unknown as EvidencePacket<T> | PreviewResult<T> | EffectResult<T>; }
export function decodeHttpSuccessEnvelope<T>(value: unknown, binding: string, schema: string, revision: number, legalTerminations: readonly string[], cancellationContract: CanonicalCancellation, receiptContract: "operation" | "durable_effect", reconciliationContract: "not_required" | "required", decode: Decoder<T>): HttpSuccessEnvelope<T> { const envelope = record(value, "success envelope"); if (string(envelope.binding_id, "binding_id") !== binding) throw new TypeError("malformed canonical envelope: binding mismatch"); const contract = record(envelope.contract, "contract"); if (string(contract.schema_id, "contract.schema_id") !== schema || number(contract.schema_revision, "contract.schema_revision") !== revision) throw new TypeError("malformed canonical envelope: result contract mismatch"); string(envelope.request_id, "request_id"); record(envelope.scope, "scope"); const outer = record(envelope.outcome, "outcome"); const kind = string(outer.outcome, "outcome.outcome"); return { ...envelope, outcome: { ...outer, outcome: kind, value: outcome(kind, outer.value, legalTerminations, cancellationContract, receiptContract, reconciliationContract, decode) } } as unknown as HttpSuccessEnvelope<T>; }
const MAX_REQUEST_ID_BYTES = 512;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeUnsignedInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedOpaqueString(value: unknown, maximumBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    UTF8_ENCODER.encode(value).byteLength <= maximumBytes &&
    !/\p{Cc}/u.test(value)
  );
}

async function canonicalSha256(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(canonicalJsonKey(value)));
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function resolvedScopeMatches(value: unknown): Promise<boolean> {
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(",") !== "project_id,reference,repository_id,scope_digest,worktree_id" ||
    !isBoundedOpaqueString(value.project_id, MAX_REQUEST_ID_BYTES) ||
    !isBoundedOpaqueString(value.repository_id, MAX_REQUEST_ID_BYTES) ||
    !isBoundedOpaqueString(value.worktree_id, MAX_REQUEST_ID_BYTES) ||
    (value.reference !== null && !isBoundedOpaqueString(value.reference, MAX_REQUEST_ID_BYTES))
  ) return false;
  return value.scope_digest === await canonicalSha256([
    "tracedecay.application.scope.v1",
    value.project_id,
    value.repository_id,
    value.worktree_id,
    value.reference,
  ]);
}

/** The admission receipt names this request's run; its terminal comes from automation_run_view. */
export async function factStoreCurateReceiptMatches(request: unknown, envelope: unknown): Promise<boolean> {
  if (!isRecord(request) || !isRecord(envelope) || !isRecord(envelope.outcome)) return false;
  const outcome = envelope.outcome;
  const receipt = isRecord(outcome.value) ? outcome.value.payload : undefined;
  if (
    outcome.outcome !== "effect" || !isRecord(receipt) ||
    !isBoundedOpaqueString(envelope.request_id, MAX_REQUEST_ID_BYTES) ||
    Object.keys(receipt).sort().join(",") !== "request_digest,run_id,state,task" ||
    receipt.run_id !== envelope.request_id || receipt.task !== "memory_curator" ||
    receipt.state !== "started"
  ) return false;
  const factReviewLimit = request.fact_review_limit ?? 24;
  const minimumConfidence = request.min_confidence_millionths ?? 720_000;
  if (
    !isSafeUnsignedInteger(factReviewLimit) || factReviewLimit < 1 || factReviewLimit > 1_000 ||
    !isSafeUnsignedInteger(minimumConfidence) || minimumConfidence > 1_000_000 ||
    !await resolvedScopeMatches(envelope.scope)
  ) return false;
  return receipt.request_digest === await canonicalSha256([
    "tracedecay.automation-run.request-identity.v1",
    {
      kind: "memory_curator",
      options: {
        fact_review_limit: factReviewLimit,
        min_confidence_millionths: minimumConfidence,
      },
    },
  ]);
}

/** A partial curator terminal must carry the committed effect for this exact scope and request. */
export async function factStoreCurateProblemMatches(envelope: unknown): Promise<boolean> {
  if (!isHttpProblemEnvelope(envelope)) return false;
  const receipt = envelope.problem.committed_receipt;
  if (envelope.problem.kind !== "partial_effect") return receipt === null;
  return receipt !== null &&
    receipt.operation === "use-case.application.retained.fact-store-curate" &&
    receipt.request_id === envelope.request_id &&
    receipt.outcome === "partial" && typeof receipt.committed_state === "string" &&
    await resolvedScopeMatches(receipt.scope);
}

function isContract(value: unknown): boolean {
  return (
    isRecord(value) &&
    isBoundedOpaqueString(value.schema_id, 512) &&
    isSafeUnsignedInteger(value.schema_revision) &&
    value.schema_revision > 0
  );
}

function isDiagnostic(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.code === "string" &&
    typeof value.message === "string"
  );
}

const APPLICATION_PROBLEM_DETAIL_SCHEMA: CanonicalJsonSchema = {"$defs":{"ApplicationProblemDetailV1":{"description":"The structured facts behind a problem. Adapters read these fields; the\nproblem's `message` is only their one human rendering.","oneOf":[{"additionalProperties":false,"description":"The worktree's code index is parked until the operator applies\n`remedy`; repeating the request cannot change the answer.","properties":{"cause":{"type":"string"},"kind":{"const":"parked","type":"string"},"remedy":{"type":"string"},"retries_on_wake":{"type":"boolean"}},"required":["kind","cause","remedy","retries_on_wake"],"type":"object"},{"additionalProperties":false,"description":"A session refresh asked to begin from a source frontier the\ncommitted projection has already passed.","properties":{"active":{"format":"uint64","minimum":0,"type":"integer"},"committed":{"format":"uint64","minimum":0,"type":"integer"},"kind":{"const":"stale_refresh_frontier","type":"string"},"requested":{"format":"uint64","minimum":0,"type":"integer"}},"required":["kind","requested","committed","active"],"type":"object"},{"additionalProperties":false,"description":"A compare-and-swap request named `requested` in `field`, but the\nauthority holds `current`. Resending with `current` is a new request.","properties":{"current":{"format":"uint64","minimum":0,"type":"integer"},"field":{"type":"string"},"kind":{"const":"stale_precondition","type":"string"},"requested":{"format":"uint64","minimum":0,"type":"integer"}},"required":["kind","field","requested","current"],"type":"object"},{"additionalProperties":false,"description":"A writer lock stayed held by other writers past its admission\ndeadline.","properties":{"deadline_ms":{"format":"uint64","minimum":0,"type":"integer"},"kind":{"const":"lock_deadline","type":"string"},"resource":{"type":"string"}},"required":["kind","resource","deadline_ms"],"type":"object"},{"additionalProperties":false,"description":"A persisted store whose shape this binary does not open. It is served\nin this typed state until the operator runs `remedy`, which deletes\nthe old data; nothing is migrated or backed up.","properties":{"authority":{"type":"string"},"found_version":{"format":"int64","type":["integer","null"]},"kind":{"const":"reset_required","type":"string"},"reason":{"type":"string"},"remedy":{"type":"string"},"required_version":{"format":"int64","type":["integer","null"]}},"required":["kind","authority","reason","remedy"],"type":"object"},{"additionalProperties":false,"description":"No compiler runs automatically for the diagnostics scope: no tsconfig\nowns `file`, or, for a workspace read (`file` null), none exists under\nthe project root. `searched` lists the owner search's candidates,\nnearest first; it is empty for a workspace read or a file outside the\nproject root.","properties":{"file":{"type":["string","null"]},"kind":{"const":"diagnostics_unsupported","type":"string"},"searched":{"items":{"$ref":"#/$defs/DiagnosticsSearchedTsconfigV1"},"type":"array"}},"required":["kind","searched"],"type":"object"},{"additionalProperties":false,"description":"The TypeScript `producer` has not published diagnostics for the\ncurrent code generation yet. `generation` is the last generation it\npublished, null when it has published none.","properties":{"generation":{"type":["string","null"]},"kind":{"const":"diagnostics_pending","type":"string"},"producer":{"type":"string"}},"required":["kind","producer"],"type":"object"},{"additionalProperties":false,"description":"The code graph's engine or catalog was released for memory and was\nstill warming again when the read's budget ran out;\n`retry_after_millis` is the measured warm-up it still needs.","properties":{"kind":{"const":"code_graph_rewarming","type":"string"},"retry_after_millis":{"format":"uint64","minimum":0,"type":"integer"}},"required":["kind","retry_after_millis"],"type":"object"},{"additionalProperties":false,"description":"A completed project open was rejected. The owner retains its bounded\nfailure explanation and the measured delay before another open is\nadmitted.","properties":{"cause":{"type":"string"},"kind":{"const":"project_open_backoff","type":"string"},"retry_after_millis":{"format":"uint64","minimum":0,"type":"integer"}},"required":["kind","retry_after_millis","cause"],"type":"object"},{"additionalProperties":false,"description":"No TraceDecay daemon accepts connections on `socket`. `named_by` is\nthe environment variable that chose the socket, when one did;\n`service_unit` is what this client observed of the managed service.","properties":{"kind":{"const":"daemon_unreachable","type":"string"},"named_by":{"type":["string","null"]},"service_unit":{"$ref":"#/$defs/DaemonServiceUnitObservationV1"},"socket":{"type":"string"}},"required":["kind","socket","service_unit"],"type":"object"}]},"DaemonServiceUnitObservationV1":{"description":"The managed daemon service unit as a client observed it, from the unit\nfile alone.","oneOf":[{"additionalProperties":false,"properties":{"state":{"const":"not_installed","type":"string"}},"required":["state"],"type":"object"},{"additionalProperties":false,"description":"The unit file could not be read.","properties":{"error":{"type":"string"},"state":{"const":"unobservable","type":"string"}},"required":["state","error"],"type":"object"},{"additionalProperties":false,"description":"The unit file at `path` serves the socket `serves`.","properties":{"path":{"type":"string"},"serves":{"type":"string"},"state":{"const":"installed","type":"string"}},"required":["state","path","serves"],"type":"object"}]},"DiagnosticsSearchedTsconfigV1":{"additionalProperties":false,"description":"One tsconfig location the diagnostics owner search checked.","properties":{"path":{"description":"Relative to the project root, forward-slash separated.","type":"string"},"present":{"description":"The config exists, but neither it nor its references include the\nfile.","type":"boolean"}},"required":["path","present"],"type":"object"}},"description":"The structured facts behind a problem. Adapters read these fields; the\nproblem's `message` is only their one human rendering.","oneOf":[{"additionalProperties":false,"description":"The worktree's code index is parked until the operator applies\n`remedy`; repeating the request cannot change the answer.","properties":{"cause":{"type":"string"},"kind":{"const":"parked","type":"string"},"remedy":{"type":"string"},"retries_on_wake":{"type":"boolean"}},"required":["kind","cause","remedy","retries_on_wake"],"type":"object"},{"additionalProperties":false,"description":"A session refresh asked to begin from a source frontier the\ncommitted projection has already passed.","properties":{"active":{"format":"uint64","minimum":0,"type":"integer"},"committed":{"format":"uint64","minimum":0,"type":"integer"},"kind":{"const":"stale_refresh_frontier","type":"string"},"requested":{"format":"uint64","minimum":0,"type":"integer"}},"required":["kind","requested","committed","active"],"type":"object"},{"additionalProperties":false,"description":"A compare-and-swap request named `requested` in `field`, but the\nauthority holds `current`. Resending with `current` is a new request.","properties":{"current":{"format":"uint64","minimum":0,"type":"integer"},"field":{"type":"string"},"kind":{"const":"stale_precondition","type":"string"},"requested":{"format":"uint64","minimum":0,"type":"integer"}},"required":["kind","field","requested","current"],"type":"object"},{"additionalProperties":false,"description":"A writer lock stayed held by other writers past its admission\ndeadline.","properties":{"deadline_ms":{"format":"uint64","minimum":0,"type":"integer"},"kind":{"const":"lock_deadline","type":"string"},"resource":{"type":"string"}},"required":["kind","resource","deadline_ms"],"type":"object"},{"additionalProperties":false,"description":"A persisted store whose shape this binary does not open. It is served\nin this typed state until the operator runs `remedy`, which deletes\nthe old data; nothing is migrated or backed up.","properties":{"authority":{"type":"string"},"found_version":{"format":"int64","type":["integer","null"]},"kind":{"const":"reset_required","type":"string"},"reason":{"type":"string"},"remedy":{"type":"string"},"required_version":{"format":"int64","type":["integer","null"]}},"required":["kind","authority","reason","remedy"],"type":"object"},{"additionalProperties":false,"description":"No compiler runs automatically for the diagnostics scope: no tsconfig\nowns `file`, or, for a workspace read (`file` null), none exists under\nthe project root. `searched` lists the owner search's candidates,\nnearest first; it is empty for a workspace read or a file outside the\nproject root.","properties":{"file":{"type":["string","null"]},"kind":{"const":"diagnostics_unsupported","type":"string"},"searched":{"items":{"$ref":"#/$defs/DiagnosticsSearchedTsconfigV1"},"type":"array"}},"required":["kind","searched"],"type":"object"},{"additionalProperties":false,"description":"The TypeScript `producer` has not published diagnostics for the\ncurrent code generation yet. `generation` is the last generation it\npublished, null when it has published none.","properties":{"generation":{"type":["string","null"]},"kind":{"const":"diagnostics_pending","type":"string"},"producer":{"type":"string"}},"required":["kind","producer"],"type":"object"},{"additionalProperties":false,"description":"The code graph's engine or catalog was released for memory and was\nstill warming again when the read's budget ran out;\n`retry_after_millis` is the measured warm-up it still needs.","properties":{"kind":{"const":"code_graph_rewarming","type":"string"},"retry_after_millis":{"format":"uint64","minimum":0,"type":"integer"}},"required":["kind","retry_after_millis"],"type":"object"},{"additionalProperties":false,"description":"A completed project open was rejected. The owner retains its bounded\nfailure explanation and the measured delay before another open is\nadmitted.","properties":{"cause":{"type":"string"},"kind":{"const":"project_open_backoff","type":"string"},"retry_after_millis":{"format":"uint64","minimum":0,"type":"integer"}},"required":["kind","retry_after_millis","cause"],"type":"object"},{"additionalProperties":false,"description":"No TraceDecay daemon accepts connections on `socket`. `named_by` is\nthe environment variable that chose the socket, when one did;\n`service_unit` is what this client observed of the managed service.","properties":{"kind":{"const":"daemon_unreachable","type":"string"},"named_by":{"type":["string","null"]},"service_unit":{"$ref":"#/$defs/DaemonServiceUnitObservationV1"},"socket":{"type":"string"}},"required":["kind","socket","service_unit"],"type":"object"}]};
function isProblemDetail(value: unknown): boolean {
  try {
   decodeCanonicalSchema(value, APPLICATION_PROBLEM_DETAIL_SCHEMA);
   return true;
  } catch {
   return false;
  }
}
export function isHttpProblemEnvelope(value: unknown): value is HttpProblemEnvelope {
  if (
    !isRecord(value) ||
    (value.binding_id !== undefined && typeof value.binding_id !== "string") ||
    !isContract(value.contract) ||
    !isBoundedOpaqueString(value.request_id, MAX_REQUEST_ID_BYTES) ||
    !isRecord(value.problem)
  ) {
    return false;
  }
  const problem = value.problem;
  const kinds = [
    "invalid_request", "not_found_or_not_authorized", "conflict", "partial_effect",
    "stale", "unsupported", "unavailable", "execution_failed", "reset_required",
    "saturated", "cancelled", "timed_out",
  ];
  const cancellationStages = [
    "before_admission", "before_read", "during_read", "before_effect", "effect_in_flight",
  ];
  const unavailableClasses = [
    "authority", "backend_unavailable", "backend_disconnected", "backend_retryable",
  ];
  const executionFailureClasses = ["denied", "malformed_output", "permanent"];
  const legalActions = Array.isArray(problem.legal_actions)
    ? problem.legal_actions
    : null;
  const detailKinds = ["stale", "unsupported", "unavailable", "reset_required", "saturated"];
  const diagnosticKinds = [
    "invalid_request", "conflict", "partial_effect", "stale", "unsupported",
    "unavailable", "execution_failed", "reset_required", "saturated",
  ];
  const expectedRetryScope =
    problem.retry === "never"
      ? null
      : problem.retry === "same_request" || problem.retry === "after_delay"
        ? "same_request"
        : problem.retry === "after_revalidate"
          ? "fresh_request"
          : problem.retry === "after_reconcile"
            ? "same_operation"
            : undefined;
  const validShape =
    problem.revision === 1 &&
    typeof problem.kind === "string" && kinds.includes(problem.kind) &&
    typeof problem.code === "string" &&
    typeof problem.message === "string" &&
    (problem.diagnostic === null || isDiagnostic(problem.diagnostic)) &&
    "detail" in problem &&
    (problem.detail === null || isProblemDetail(problem.detail)) &&
    "committed_receipt" in problem &&
    typeof problem.owning_layer === "string" &&
    typeof problem.terminality === "string" &&
    typeof problem.retryable === "boolean" &&
    typeof problem.retry === "string" &&
    (problem.retry_scope === null || typeof problem.retry_scope === "string") &&
    (problem.retry_after_millis === null ||
      isSafeUnsignedInteger(problem.retry_after_millis)) &&
    "cancellation_stage" in problem &&
    (problem.cancellation_stage === null ||
      (typeof problem.cancellation_stage === "string" &&
        cancellationStages.includes(problem.cancellation_stage))) &&
    "unavailable_classification" in problem &&
    (problem.unavailable_classification === null ||
      (typeof problem.unavailable_classification === "string" &&
        unavailableClasses.includes(problem.unavailable_classification))) &&
    "execution_failure_classification" in problem &&
    (problem.execution_failure_classification === null ||
      (typeof problem.execution_failure_classification === "string" &&
        executionFailureClasses.includes(problem.execution_failure_classification))) &&
    problem.request_id === value.request_id &&
    isBoundedOpaqueString(problem.trace_id, MAX_REQUEST_ID_BYTES) &&
    Array.isArray(problem.details) &&
    problem.details.every(isDiagnostic) &&
    legalActions !== null &&
    legalActions.every((action) => typeof action === "string") &&
    "coverage" in problem;
  if (!validShape || legalActions === null) {
    return false;
  }
  const admittedStage =
    problem.cancellation_stage !== null &&
    problem.cancellation_stage !== "before_admission";
  const admittedUnavailable =
    problem.unavailable_classification !== null &&
    problem.unavailable_classification !== "authority";
  const expectedAdmitted =
    problem.kind === "partial_effect" ||
    problem.kind === "reset_required" ||
    problem.kind === "execution_failed" ||
    admittedStage ||
    admittedUnavailable;
  if (
    problem.terminality !==
      (expectedAdmitted ? "admitted_terminal" : "pre_admission") ||
    (problem.kind === "unavailable") !==
      (problem.unavailable_classification !== null) ||
    (problem.kind === "execution_failed") !==
      (problem.execution_failure_classification !== null) ||
    (problem.kind === "cancelled" || problem.kind === "timed_out") !==
      (problem.cancellation_stage !== null) ||
    (problem.diagnostic !== null) !==
      (typeof problem.kind === "string" && diagnosticKinds.includes(problem.kind)) ||
    (problem.detail !== null &&
      !(typeof problem.kind === "string" && detailKinds.includes(problem.kind))) ||
    problem.retryable !== (problem.retry !== "never") ||
    expectedRetryScope === undefined ||
    problem.retry_scope !== expectedRetryScope ||
    (problem.retry === "after_delay") !==
      (problem.retry_after_millis !== null)
  ) {
    return false;
  }
  if (problem.kind === "partial_effect") {
    return (
      problem.terminality === "admitted_terminal" &&
      problem.retryable === false &&
      problem.retry === "never" &&
      isCommittedEffectReceipt(problem.committed_receipt, value.request_id) &&
      legalActions.length === 1 &&
      legalActions[0] === "reconcile"
    );
  }
  if (problem.kind === "reset_required") {
    return (
      problem.terminality === "admitted_terminal" &&
      problem.retryable === false &&
      problem.retry === "never" &&
      problem.committed_receipt === null &&
      legalActions.length === 1 &&
      legalActions[0] === "reset"
    );
  }
  if (
    problem.kind === "unavailable" &&
    problem.unavailable_classification !== "authority"
  ) {
    return (
      problem.terminality === "admitted_terminal" &&
      problem.retryable === true &&
      problem.retry === "after_revalidate" &&
      problem.committed_receipt === null &&
      legalActions.length === 1 &&
      legalActions[0] === "retry"
    );
  }
  if (problem.kind === "execution_failed") {
    return (
      problem.terminality === "admitted_terminal" &&
      problem.retryable === false &&
      problem.retry === "never" &&
      problem.committed_receipt === null &&
      legalActions.length === 1 &&
      legalActions[0] === "contact_administrator"
    );
  }
  return problem.committed_receipt === null;
}

function isCommittedEffectReceipt(value: unknown, requestId: string): boolean {
  return (
    isRecord(value) &&
    value.request_id === requestId &&
    value.outcome === "partial" &&
    typeof value.operation === "string" &&
    typeof value.effect_class === "string" &&
    typeof value.idempotency_key === "string" &&
    typeof value.input_digest === "string" &&
    (typeof value.committed_state === "string" ||
      typeof value.external_proof === "string")
  );
}

/** Concealed denials omit binding identity; other problems name their expected binding. */
export function applicationProblemBindingMatches(envelope: HttpProblemEnvelope, bindingIds: readonly string[]): boolean {
  return envelope.problem.kind === "not_found_or_not_authorized"
    ? envelope.binding_id === undefined
    : bindingIds.some((bindingId) => bindingId === envelope.binding_id);
}

export function applicationProblemStatusMatches(status: number, kind: string): boolean {
  switch (kind) {
    case "invalid_request":
      return status === 400;
    case "not_found_or_not_authorized":
      return status === 404;
    case "conflict":
    case "partial_effect":
    case "stale":
      return status === 409;
    case "unsupported":
      return status === 422;
    case "unavailable":
    case "reset_required":
      return status === 503;
    case "execution_failed":
      return status === 500;
    case "saturated":
      return status === 429;
    case "cancelled":
      return status === 408;
    case "timed_out":
      return status === 504;
    default:
      return false;
  }
}
export const OPERATION_TERMINATIONS = ["completed", "cancelled", "timed_out", "failed", "unavailable", "effect_unknown", "partial"] as const;

export interface ApplicationHttpBinding { readonly bindingIds: readonly [string, ...string[]]; readonly resultSchema: { readonly schemaId: string; readonly revision: number }; readonly terminalStates: readonly string[]; readonly cancellation: CanonicalCancellation; readonly receipt: "operation" | "durable_effect"; readonly reconciliation: "not_required" | "required" }
export const APPLICATION_HTTP_BINDINGS = {
  "operation.application.affected_tests": { bindingIds: ["binding.http.affected_tests.v1"], resultSchema: { schemaId: "schema.application.feedback.affected-tests.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.call_chain": { bindingIds: ["binding.http.call_chain.v1"], resultSchema: { schemaId: "schema.application.primitive.call-chain.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_callees": { bindingIds: ["binding.http.code_callees.v1"], resultSchema: { schemaId: "schema.application.code-query.callees.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_callers": { bindingIds: ["binding.http.code_callers.v1"], resultSchema: { schemaId: "schema.application.primitive.code-callers.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_declaration": { bindingIds: ["binding.http.code_declaration.v1"], resultSchema: { schemaId: "schema.application.code-query.declaration.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_exact_occurrence": { bindingIds: ["binding.http.code_exact_occurrence.v1"], resultSchema: { schemaId: "schema.application.code-query.exact-occurrence.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_facets": { bindingIds: ["binding.http.code_facets.v1"], resultSchema: { schemaId: "schema.application.code-query.facets.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_implementations": { bindingIds: ["binding.http.code_implementations.v1"], resultSchema: { schemaId: "schema.application.primitive.code-implementations.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_phrase_search": { bindingIds: ["binding.http.code_phrase_search.v1"], resultSchema: { schemaId: "schema.application.code-query.phrase-search.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_references": { bindingIds: ["binding.http.code_references.v1"], resultSchema: { schemaId: "schema.application.code-query.references.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_signature_search": { bindingIds: ["binding.http.code_signature_search.v1"], resultSchema: { schemaId: "schema.application.primitive.code-signature-search.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_symbol_search": { bindingIds: ["binding.http.code_symbol_search.v1"], resultSchema: { schemaId: "schema.application.symbol-search.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_timeline": { bindingIds: ["binding.http.code_timeline.v1"], resultSchema: { schemaId: "schema.application.code-query.timeline.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_type_definition": { bindingIds: ["binding.http.code_type_definition.v1"], resultSchema: { schemaId: "schema.application.code-query.type-definition.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.code_type_hierarchy": { bindingIds: ["binding.http.code_type_hierarchy.v1"], resultSchema: { schemaId: "schema.application.primitive.code-type-hierarchy.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.configuration_audit": { bindingIds: ["binding.http.configuration_audit.v1","binding.dashboard.configuration_audit.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_audit.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.configuration_batch": { bindingIds: ["binding.http.configuration_batch.v1","binding.dashboard.configuration_batch.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_batch.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.configuration_get": { bindingIds: ["binding.http.configuration_get.v1","binding.dashboard.configuration_get.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_get.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.configuration_list": { bindingIds: ["binding.http.configuration_list.v1","binding.dashboard.configuration_list.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_list.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.configuration_observed_state": { bindingIds: ["binding.http.configuration_observed_state.v1","binding.dashboard.configuration_observed_state.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_observed_state.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.configuration_protected_apply": { bindingIds: ["binding.http.configuration_protected_apply.v1","binding.dashboard.configuration_protected_apply.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_protected_apply.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.configuration_protected_preview": { bindingIds: ["binding.http.configuration_protected_preview.v1","binding.dashboard.configuration_protected_preview.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_protected_preview.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.configuration_rollback_apply": { bindingIds: ["binding.http.configuration_rollback_apply.v1","binding.dashboard.configuration_rollback_apply.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_rollback_apply.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.configuration_rollback_preview": { bindingIds: ["binding.http.configuration_rollback_preview.v1","binding.dashboard.configuration_rollback_preview.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_rollback_preview.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.configuration_set": { bindingIds: ["binding.http.configuration_set.v1","binding.dashboard.configuration_set.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_set.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.configuration_unset": { bindingIds: ["binding.http.configuration_unset.v1","binding.dashboard.configuration_unset.v1"], resultSchema: { schemaId: "schema.application.configuration.configuration_unset.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.context_scout_budget": { bindingIds: ["binding.http.context_scout_budget.v1"], resultSchema: { schemaId: "schema.application.context-scout-budget.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.context_scout_cancel": { bindingIds: ["binding.http.context_scout_cancel.v1"], resultSchema: { schemaId: "schema.application.context-scout-cancel.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.context_scout_capability": { bindingIds: ["binding.http.context_scout_capability.v1"], resultSchema: { schemaId: "schema.application.context-scout-capability.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.context_scout_claim": { bindingIds: ["binding.http.context_scout_claim.v1"], resultSchema: { schemaId: "schema.application.context-scout-claim.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.context_scout_delivery": { bindingIds: ["binding.http.context_scout_delivery.v1"], resultSchema: { schemaId: "schema.application.context-scout-delivery.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.context_scout_explain": { bindingIds: ["binding.http.context_scout_explain.v1"], resultSchema: { schemaId: "schema.application.context-scout-explain.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.context_scout_feedback": { bindingIds: ["binding.http.context_scout_feedback.v1"], resultSchema: { schemaId: "schema.application.context-scout-feedback.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.context_scout_pause": { bindingIds: ["binding.http.context_scout_pause.v1"], resultSchema: { schemaId: "schema.application.context-scout-pause.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.context_scout_recent": { bindingIds: ["binding.http.context_scout_recent.v1"], resultSchema: { schemaId: "schema.application.context-scout-recent.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.context_scout_resume": { bindingIds: ["binding.http.context_scout_resume.v1"], resultSchema: { schemaId: "schema.application.context-scout-resume.result", revision: 1 }, terminalStates: ["completed","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"not_cancellable"}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.context_scout_status": { bindingIds: ["binding.http.context_scout_status.v1"], resultSchema: { schemaId: "schema.application.context-scout-status.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.diagnostics_read": { bindingIds: ["binding.http.diagnostics_read.v1"], resultSchema: { schemaId: "schema.application.primitive.diagnostics-read.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.fact_feedback": { bindingIds: ["binding.http.fact_feedback.v1"], resultSchema: { schemaId: "schema.application.retained.fact-feedback.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","reconciling","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.fact_store_add": { bindingIds: ["binding.http.fact_store_add.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-add.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","reconciling","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.fact_store_contradict": { bindingIds: ["binding.http.fact_store_contradict.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-contradict.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.fact_store_curate": { bindingIds: ["binding.http.fact_store_curate.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-curate.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","reconciling","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.fact_store_get": { bindingIds: ["binding.http.fact_store_get.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-get.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.fact_store_list": { bindingIds: ["binding.http.fact_store_list.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-list.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.fact_store_probe": { bindingIds: ["binding.http.fact_store_probe.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-probe.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.fact_store_reason": { bindingIds: ["binding.http.fact_store_reason.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-reason.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.fact_store_related": { bindingIds: ["binding.http.fact_store_related.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-related.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.fact_store_remove": { bindingIds: ["binding.http.fact_store_remove.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-remove.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","reconciling","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.fact_store_search": { bindingIds: ["binding.http.fact_store_search.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-search.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.fact_store_supersede": { bindingIds: ["binding.http.fact_store_supersede.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-supersede.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","reconciling","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.fact_store_update": { bindingIds: ["binding.http.fact_store_update.v1"], resultSchema: { schemaId: "schema.application.retained.fact-store-update.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","reconciling","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.feedback_advisory_cycle": { bindingIds: ["binding.http.feedback_advisory_cycle.v1"], resultSchema: { schemaId: "schema.application.feedback.advisory-cycle.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.feedback_diagnostics": { bindingIds: ["binding.http.feedback_diagnostics.v1"], resultSchema: { schemaId: "schema.application.feedback.diagnostics.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.feedback_expand": { bindingIds: ["binding.http.feedback_expand.v1","binding.dashboard.feedback_expand.v1"], resultSchema: { schemaId: "schema.application.feedback.expand.result", revision: 2 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.feedback_get": { bindingIds: ["binding.http.feedback_get.v1","binding.dashboard.feedback_get.v1"], resultSchema: { schemaId: "schema.application.feedback.get.result", revision: 2 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.feedback_impact": { bindingIds: ["binding.http.feedback_impact.v1"], resultSchema: { schemaId: "schema.application.feedback.impact.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.feedback_list": { bindingIds: ["binding.http.feedback_list.v1","binding.dashboard.feedback_list.v1"], resultSchema: { schemaId: "schema.application.feedback.list.result", revision: 2 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.feedback_proximity": { bindingIds: ["binding.http.feedback_proximity.v1","binding.dashboard.feedback_proximity.v1"], resultSchema: { schemaId: "schema.application.feedback.proximity.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.file_dependents": { bindingIds: ["binding.http.file_dependents.v1"], resultSchema: { schemaId: "schema.application.primitive.file-dependents.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.git_blame": { bindingIds: ["binding.http.git_blame.v1"], resultSchema: { schemaId: "schema.application.git.blame.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.git_diff": { bindingIds: ["binding.http.git_diff.v1"], resultSchema: { schemaId: "schema.application.git.diff.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.git_history": { bindingIds: ["binding.http.git_history.v1"], resultSchema: { schemaId: "schema.application.git.history.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.git_hunks": { bindingIds: ["binding.http.git_hunks.v1"], resultSchema: { schemaId: "schema.application.git.hunks.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.git_status": { bindingIds: ["binding.http.git_status.v1"], resultSchema: { schemaId: "schema.application.git.status.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.github_stack_signal_expand": { bindingIds: ["binding.http.github_stack_signal_expand.v1"], resultSchema: { schemaId: "schema.application.github-stack.signal-expand.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.health_delta": { bindingIds: ["binding.http.health_delta.v1"], resultSchema: { schemaId: "schema.application.primitive.health-delta.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.health_read": { bindingIds: ["binding.http.health_read.v1"], resultSchema: { schemaId: "schema.application.primitive.health-read.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.lcm_describe": { bindingIds: ["binding.http.lcm_describe.v1"], resultSchema: { schemaId: "schema.application.retained.lcm-describe.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.lcm_doctor": { bindingIds: ["binding.http.lcm_doctor.v1"], resultSchema: { schemaId: "schema.application.retained.lcm-doctor.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.lcm_expand": { bindingIds: ["binding.http.lcm_expand.v1"], resultSchema: { schemaId: "schema.application.retained.lcm-expand.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.lcm_expand_query": { bindingIds: ["binding.http.lcm_expand_query.v1"], resultSchema: { schemaId: "schema.application.retained.lcm-expand-query.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.lcm_grep": { bindingIds: ["binding.http.lcm_grep.v1"], resultSchema: { schemaId: "schema.application.retained.lcm-grep.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.lcm_load_session": { bindingIds: ["binding.http.lcm_load_session.v1"], resultSchema: { schemaId: "schema.application.retained.lcm-load-session.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.lcm_status": { bindingIds: ["binding.http.lcm_status.v1"], resultSchema: { schemaId: "schema.application.retained.lcm-status.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.memory_status": { bindingIds: ["binding.http.memory_status.v1"], resultSchema: { schemaId: "schema.application.retained.memory-status.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.message_search": { bindingIds: ["binding.http.message_search.v1"], resultSchema: { schemaId: "schema.application.retained.message-search.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.module_api": { bindingIds: ["binding.http.module_api.v1"], resultSchema: { schemaId: "schema.application.primitive.module-api.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.qualified_name": { bindingIds: ["binding.http.qualified_name.v1"], resultSchema: { schemaId: "schema.application.primitive.qualified-name.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.session_refresh_begin": { bindingIds: ["binding.http.session_refresh_begin.v1"], resultSchema: { schemaId: "schema.application.retained.session-refresh-begin.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","reconciling","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.session_refresh_cancel": { bindingIds: ["binding.http.session_refresh_cancel.v1"], resultSchema: { schemaId: "schema.application.retained.session-refresh-cancel.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","reconciling","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.session_refresh_status": { bindingIds: ["binding.http.session_refresh_status.v1"], resultSchema: { schemaId: "schema.application.retained.session-refresh-status.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.sessions_for": { bindingIds: ["binding.http.sessions_for.v1"], resultSchema: { schemaId: "schema.application.retained.sessions-for.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.source_lines": { bindingIds: ["binding.http.source_lines.v1"], resultSchema: { schemaId: "schema.application.primitive.source-lines.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.source_outline": { bindingIds: ["binding.http.source_outline.v1"], resultSchema: { schemaId: "schema.application.primitive.source-outline.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.storage_status": { bindingIds: ["binding.http.storage_status.v1"], resultSchema: { schemaId: "schema.application.primitive.storage-status.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.test_results": { bindingIds: ["binding.http.test_results.v1"], resultSchema: { schemaId: "schema.application.feedback.test-results.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.workflows": { bindingIds: ["binding.http.workflows.v1"], resultSchema: { schemaId: "schema.application.retained.workflows.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","unavailable","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.worktree_cleanup_confirm": { bindingIds: ["binding.http.worktree_cleanup_confirm.v1"], resultSchema: { schemaId: "schema.application.native-integration.worktree-cleanup-confirm.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.worktree_cleanup_inspect": { bindingIds: ["binding.http.worktree_cleanup_inspect.v1"], resultSchema: { schemaId: "schema.application.native-integration.worktree-cleanup-inspect.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.worktree_cleanup_reconcile": { bindingIds: ["binding.http.worktree_cleanup_reconcile.v1"], resultSchema: { schemaId: "schema.application.native-integration.worktree-cleanup-reconcile.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.application.worktree_cleanup_remove": { bindingIds: ["binding.http.worktree_cleanup_remove.v1"], resultSchema: { schemaId: "schema.application.native-integration.worktree-cleanup-remove.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.application.worktree_inventory": { bindingIds: ["binding.http.worktree_inventory.v1"], resultSchema: { schemaId: "schema.application.native-integration.worktree-inventory.result", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.multi_root.execute": { bindingIds: ["binding.http.multi_root.execute.v1"], resultSchema: { schemaId: "schema.tracedecay.multi-root.execute-result.v1", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
  "operation.multi_root.scope_set_compare_and_swap": { bindingIds: ["binding.http.multi_root.scope_set_compare_and_swap.v1"], resultSchema: { schemaId: "schema.tracedecay.multi-root.scope-set-compare-and-swap-result.v1", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","effect_unknown","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_effect","effect_in_flight","after_commit"]}, receipt: "durable_effect", reconciliation: "required" },
  "operation.multi_root.scope_set_read": { bindingIds: ["binding.http.multi_root.scope_set_read.v1"], resultSchema: { schemaId: "schema.tracedecay.multi-root.scope-set-read-result.v1", revision: 1 }, terminalStates: ["completed","cancelled","timed_out","failed","partial"], cancellation: {"mode":"cooperative","points":["before_admission","before_read","during_read"]}, receipt: "operation", reconciliation: "not_required" },
} as const satisfies Readonly<Record<string, ApplicationHttpBinding>>;
export type ApplicationHttpOperationId = keyof typeof APPLICATION_HTTP_BINDINGS;
export function decodeApplicationHttpSuccess<T>(operationId: ApplicationHttpOperationId, value: unknown, decode: Decoder<T>): HttpSuccessEnvelope<T> { const binding: ApplicationHttpBinding = APPLICATION_HTTP_BINDINGS[operationId]; const answered = typeof value === "object" && value !== null ? (value as { binding_id?: unknown }).binding_id : undefined; const bindingId = binding.bindingIds.find((candidate) => candidate === answered) ?? binding.bindingIds[0]; return decodeHttpSuccessEnvelope(value, bindingId, binding.resultSchema.schemaId, binding.resultSchema.revision, binding.terminalStates, binding.cancellation, binding.receipt, binding.reconciliation, decode); }
export function decodeApplicationHttpProblem(operationId: ApplicationHttpOperationId, status: number, value: unknown): HttpProblemEnvelope { const binding: ApplicationHttpBinding = APPLICATION_HTTP_BINDINGS[operationId]; if (!isHttpProblemEnvelope(value) || !applicationProblemStatusMatches(status, value.problem.kind) || !applicationProblemBindingMatches(value, binding.bindingIds) || value.contract.schema_id !== binding.resultSchema.schemaId || value.contract.schema_revision !== binding.resultSchema.revision) throw new TypeError("malformed canonical envelope: application problem does not match the operation"); return value; }
