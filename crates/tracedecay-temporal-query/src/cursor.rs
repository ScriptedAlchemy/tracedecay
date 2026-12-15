use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracedecay_domain::{
    CursorBindingMismatchV1, CursorBindingStampV1, CursorBindingV1, SessionCursorKeyIdV1,
    SessionCursorVersionV1, SessionId, SignedCursorKeyRefV1, TemporalModeV1,
};

use super::snapshot::{TemporalExecutionSnapshot, TemporalSnapshotRequest};

mod authentication;

#[cfg(test)]
pub(crate) use authentication::MAX_CURSOR_SECRET_BYTES;
pub use authentication::{
    CursorKeyError, CursorSignature, InMemoryCursorAuthenticator, SessionCursorAuthenticator,
};

const CURSOR_FORMAT_VERSION: &str = "4";
const MAX_CURSOR_PAYLOAD_HEX_BYTES: usize = 2 * 65_536;
const MAX_CURSOR_KEY_ID_HEX_BYTES: usize = 2 * 1024;
const MAX_SORT_KEY_STABLE_ID_BYTES: usize = 4 * 1024;
const MAX_CANDIDATE_KEYSET_BYTES: usize = 4 * 1024;
pub const CURSOR_LIFETIME_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
pub const CURSOR_CLOCK_SKEW_MICROS: i64 = 5 * 60 * 1_000_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct StableSortKey {
    pub normalized_score_micros: u64,
    pub knowledge_at_micros: i64,
    pub stable_id: String,
}

/// Where a continuation resumes reading.
///
/// A candidate cohort is a bounded window over storage order, so a position
/// has two independent halves: `candidate_keyset` names the storage key the
/// window starts after, and `last_sort_key` names how far the ranked page has
/// walked inside that window. Advancing to the next window resets the ranked
/// half; walking inside one window keeps the same keyset.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct CursorPosition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_keyset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sort_key: Option<StableSortKey>,
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CursorError {
    #[error("cursor is malformed")]
    Malformed,
    #[error("cursor authentication failed")]
    Tampered,
    #[error("cursor belongs to a different request")]
    WrongRequest,
    /// Minted by another operation, or for a request with a bound parameter
    /// changed.
    #[error("{0}")]
    Binding(CursorBindingMismatchV1),
    #[error("cursor semantic filters changed")]
    FilterMismatch,
    #[error("cursor root binding changed")]
    RootMismatch,
    #[error("cursor retrieval scope or session binding changed")]
    SessionMismatch,
    #[error("cursor belongs to a different authorization scope")]
    WrongAccess,
    #[error("cursor temporal mode or cutoff changed")]
    TemporalModeMismatch,
    #[error("cursor retrieval grain changed")]
    GrainMismatch,
    #[error("cursor schema version changed")]
    SchemaMismatch,
    #[error("cursor ranking version changed")]
    RankingMismatch,
    #[error("cursor configuration binding changed")]
    ConfigurationMismatch,
    #[error("cursor signing key id changed")]
    KeyIdMismatch,
    #[error("cursor signing key version changed")]
    KeyVersionMismatch,
    #[error("cursor execution generation changed")]
    GenerationMismatch,
    #[error("cursor participant generation manifest changed")]
    ParticipantManifestMismatch,
    #[error("cursor snapshot epoch changed")]
    EpochMismatch,
    #[error("cursor prepared candidate cohort changed")]
    CandidateCohortMismatch,
    #[error("cursor source watermark changed")]
    SourceWatermarkMismatch,
    #[error("cursor projection watermark changed")]
    ProjectionWatermarkMismatch,
    #[error("cursor index watermark changed")]
    IndexWatermarkMismatch,
    #[error("cursor summary watermark changed")]
    SummaryWatermarkMismatch,
    #[error("cursor stable sort key changed or is invalid")]
    SortKeyMismatch,
    #[error("cursor expired or has an invalid validity window")]
    Expired,
    #[error("cursor signing key is unknown or expired")]
    UnknownOrExpiredKey,
    #[error("cursor signing key is unavailable")]
    KeyUnavailable,
    #[error("cursor signing key material is invalid")]
    InvalidKeyMaterial,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CursorPayload {
    binding: CursorBindingStampV1,
    issued_at_micros: i64,
    expires_at_micros: i64,
    request_digest: String,
    filter_digest: String,
    root_digest: String,
    scope_kind: String,
    session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    provider_scope: Option<String>,
    access_digest: String,
    temporal_mode: String,
    cutoff_micros: Option<i64>,
    grain: String,
    generation: u64,
    source_watermark: u64,
    projection_watermark: u64,
    index_watermark: u64,
    summary_watermark: u64,
    epoch_digest: String,
    candidate_cohort_digest: String,
    schema_version: u32,
    ranking_version: u32,
    configuration_digest: String,
    position: CursorPosition,
}

impl CursorPayload {
    fn from_snapshot(
        snapshot: &TemporalExecutionSnapshot,
        binding: &CursorBindingV1,
        position: CursorPosition,
        issued_at_micros: i64,
    ) -> Result<Self, CursorError> {
        let expires_at_micros = issued_at_micros
            .checked_add(CURSOR_LIFETIME_MICROS)
            .ok_or(CursorError::Malformed)?;
        Ok(Self {
            binding: binding.stamp(),
            issued_at_micros,
            expires_at_micros,
            request_digest: snapshot.request_digest().as_str().to_string(),
            filter_digest: snapshot.filter_digest().as_str().to_string(),
            root_digest: snapshot.root_digest().as_str().to_string(),
            scope_kind: snapshot.retrieval_scope().kind().to_string(),
            session_id: snapshot
                .retrieval_scope()
                .session_id()
                .map(ToString::to_string),
            provider_scope: snapshot.provider_scope().map(str::to_string),
            access_digest: snapshot.access_digest().as_str().to_string(),
            temporal_mode: snapshot.temporal_mode().as_str().to_string(),
            cutoff_micros: temporal_cutoff(snapshot.temporal_mode()),
            grain: snapshot.grain().as_str().to_string(),
            generation: snapshot.watermarks().generation,
            source_watermark: snapshot.watermarks().source,
            projection_watermark: snapshot.watermarks().projection,
            index_watermark: snapshot.watermarks().index,
            summary_watermark: snapshot.watermarks().summary,
            epoch_digest: snapshot.participant_manifest().epoch_digest().to_string(),
            candidate_cohort_digest: snapshot.candidate_cohort_digest().as_str().to_string(),
            schema_version: snapshot.versions().schema,
            ranking_version: snapshot.versions().ranking,
            configuration_digest: snapshot
                .versions()
                .configuration_digest
                .as_str()
                .to_string(),
            position,
        })
    }
}

/// Mint a continuation for a page that ended on a ranked key inside the
/// candidate cohort it already read.
pub fn encode_cursor(
    snapshot: &TemporalExecutionSnapshot,
    binding: &CursorBindingV1,
    last_sort_key: &StableSortKey,
    authenticator: &(impl SessionCursorAuthenticator + ?Sized),
) -> Result<String, CursorError> {
    encode_cursor_position(
        snapshot,
        binding,
        &CursorPosition {
            candidate_keyset: None,
            last_sort_key: Some(last_sort_key.clone()),
        },
        authenticator,
    )
}

/// Mint a continuation for `position` in the result set `binding` names.
pub(crate) fn encode_cursor_position(
    snapshot: &TemporalExecutionSnapshot,
    binding: &CursorBindingV1,
    position: &CursorPosition,
    authenticator: &(impl SessionCursorAuthenticator + ?Sized),
) -> Result<String, CursorError> {
    encode_cursor_at(snapshot, binding, position, authenticator, now_micros()?)
}

fn encode_cursor_at(
    snapshot: &TemporalExecutionSnapshot,
    binding: &CursorBindingV1,
    position: &CursorPosition,
    authenticator: &(impl SessionCursorAuthenticator + ?Sized),
    issued_at_micros: i64,
) -> Result<String, CursorError> {
    validate_position(position)?;
    let key_ref = snapshot.cursor_key().ok_or(CursorError::KeyUnavailable)?;
    let payload =
        CursorPayload::from_snapshot(snapshot, binding, position.clone(), issued_at_micros)?;
    let payload_bytes = serde_json::to_vec(&payload).map_err(|_| CursorError::Malformed)?;
    let payload_hex = hex::encode(payload_bytes);
    let key_id_hex = hex::encode(key_ref.key_id.as_str().as_bytes());
    if key_id_hex.is_empty()
        || key_id_hex.len() > MAX_CURSOR_KEY_ID_HEX_BYTES
        || payload_hex.is_empty()
        || payload_hex.len() > MAX_CURSOR_PAYLOAD_HEX_BYTES
    {
        return Err(CursorError::Malformed);
    }
    let key_version = key_ref.version.value();
    let authenticated = format!("{CURSOR_FORMAT_VERSION}.{key_id_hex}.{key_version}.{payload_hex}");
    let signature = authenticator
        .sign(key_ref, authenticated.as_bytes())
        .map_err(map_key_error)?
        .to_hex();
    Ok(format!("{authenticated}.{signature}"))
}

/// Verify a continuation minted by [`encode_cursor`]: a position whose ranked
/// half is the whole cursor. A keyset-only position has no sort key to return
/// and is rejected rather than silently read as "start over".
pub fn verify_cursor(
    encoded: &str,
    expected: &TemporalExecutionSnapshot,
    binding: &CursorBindingV1,
    authenticator: &(impl SessionCursorAuthenticator + ?Sized),
) -> Result<StableSortKey, CursorError> {
    verify_cursor_position(encoded, expected, binding, authenticator)?
        .last_sort_key
        .ok_or(CursorError::SortKeyMismatch)
}

/// Verify a continuation against the snapshot and the request `binding`
/// the presenting request builds.
pub(crate) fn verify_cursor_position(
    encoded: &str,
    expected: &TemporalExecutionSnapshot,
    binding: &CursorBindingV1,
    authenticator: &(impl SessionCursorAuthenticator + ?Sized),
) -> Result<CursorPosition, CursorError> {
    verify_cursor_at(encoded, expected, binding, authenticator, now_micros()?)
}

fn verify_cursor_at(
    encoded: &str,
    expected: &TemporalExecutionSnapshot,
    binding: &CursorBindingV1,
    authenticator: &(impl SessionCursorAuthenticator + ?Sized),
    now_micros: i64,
) -> Result<CursorPosition, CursorError> {
    let (payload, routed_key) = authenticate_cursor(encoded, binding, authenticator, now_micros)?;
    verify_key(&routed_key, expected.cursor_key())?;
    verify_bindings(&payload, expected)?;
    validate_position(&payload.position)?;
    Ok(payload.position)
}

/// Verify the request a cursor belongs to when no candidate snapshot is available.
pub fn verify_cursor_request(
    encoded: &str,
    request: &TemporalSnapshotRequest,
    key: &SignedCursorKeyRefV1,
    binding: &CursorBindingV1,
    authenticator: &(impl SessionCursorAuthenticator + ?Sized),
) -> Result<(), CursorError> {
    let (payload, routed_key) =
        authenticate_cursor(encoded, binding, authenticator, now_micros()?)?;
    verify_key(&routed_key, Some(key))?;
    verify_request_bindings(&payload, request)?;
    validate_position(&payload.position)
}

fn authenticate_cursor(
    encoded: &str,
    binding: &CursorBindingV1,
    authenticator: &(impl SessionCursorAuthenticator + ?Sized),
    now_micros: i64,
) -> Result<(CursorPayload, SignedCursorKeyRefV1), CursorError> {
    let mut parts = encoded.split('.');
    let version = parts.next().ok_or(CursorError::Malformed)?;
    let key_id_hex = parts.next().ok_or(CursorError::Malformed)?;
    let key_version_text = parts.next().ok_or(CursorError::Malformed)?;
    let payload_hex = parts.next().ok_or(CursorError::Malformed)?;
    let signature_hex = parts.next().ok_or(CursorError::Malformed)?;
    if parts.next().is_some()
        || version != CURSOR_FORMAT_VERSION
        || key_id_hex.is_empty()
        || key_id_hex.len() > MAX_CURSOR_KEY_ID_HEX_BYTES
        || payload_hex.is_empty()
        || payload_hex.len() > MAX_CURSOR_PAYLOAD_HEX_BYTES
        || signature_hex.len() != 64
    {
        return Err(CursorError::Malformed);
    }

    let key_id_bytes = hex::decode(key_id_hex).map_err(|_| CursorError::Malformed)?;
    let key_id_text = String::from_utf8(key_id_bytes).map_err(|_| CursorError::Malformed)?;
    let key_id = SessionCursorKeyIdV1::new(key_id_text).map_err(|_| CursorError::Malformed)?;
    let key_version_value = key_version_text
        .parse::<u16>()
        .map_err(|_| CursorError::Malformed)?;
    let key_version =
        SessionCursorVersionV1::new(key_version_value).map_err(|_| CursorError::Malformed)?;
    if key_id_hex != hex::encode(key_id.as_str().as_bytes())
        || key_version_text != key_version.value().to_string()
    {
        return Err(CursorError::Malformed);
    }
    let routed_key = SignedCursorKeyRefV1 {
        key_id,
        version: key_version,
    };

    let authenticated = format!("{version}.{key_id_hex}.{key_version_text}.{payload_hex}");
    let signature = CursorSignature::from_hex(signature_hex).map_err(|_| CursorError::Malformed)?;
    if signature_hex != signature.to_hex() {
        return Err(CursorError::Malformed);
    }
    authenticator
        .verify(&routed_key, authenticated.as_bytes(), &signature)
        .map_err(map_key_error)?;
    let payload_bytes = hex::decode(payload_hex).map_err(|_| CursorError::Malformed)?;
    let payload: CursorPayload =
        serde_json::from_slice(&payload_bytes).map_err(|_| CursorError::Malformed)?;
    let canonical = serde_json::to_vec(&payload).map_err(|_| CursorError::Malformed)?;
    if canonical != payload_bytes || payload_hex != hex::encode(&payload_bytes) {
        return Err(CursorError::Malformed);
    }
    binding
        .check(&payload.binding)
        .map_err(CursorError::Binding)?;
    verify_validity_window(&payload, now_micros)?;
    Ok((payload, routed_key))
}

fn verify_key(
    routed_key: &SignedCursorKeyRefV1,
    expected_key: Option<&SignedCursorKeyRefV1>,
) -> Result<(), CursorError> {
    let expected_key = expected_key.ok_or(CursorError::KeyUnavailable)?;
    if routed_key.key_id != expected_key.key_id {
        return Err(CursorError::KeyIdMismatch);
    }
    if routed_key.version != expected_key.version {
        return Err(CursorError::KeyVersionMismatch);
    }
    Ok(())
}

fn verify_request_bindings(
    payload: &CursorPayload,
    expected: &TemporalSnapshotRequest,
) -> Result<(), CursorError> {
    if payload.root_digest != expected.root_digest().as_str() {
        return Err(CursorError::RootMismatch);
    }
    let expected_scope = expected.retrieval_scope();
    if payload.scope_kind != expected_scope.kind() {
        return Err(CursorError::SessionMismatch);
    }
    if payload.session_id.as_deref() != expected_scope.session_id().map(SessionId::as_str) {
        return Err(CursorError::SessionMismatch);
    }
    if payload.provider_scope.as_deref() != expected.provider_scope() {
        return Err(CursorError::WrongRequest);
    }
    if payload.request_digest != expected.request_digest().as_str() {
        return Err(CursorError::WrongRequest);
    }
    if payload.filter_digest != expected.filter_digest().as_str() {
        return Err(CursorError::FilterMismatch);
    }
    if payload.access_digest != expected.access_digest().as_str() {
        return Err(CursorError::WrongAccess);
    }
    if payload.temporal_mode != expected.temporal_mode().as_str()
        || payload.cutoff_micros != temporal_cutoff(expected.temporal_mode())
    {
        return Err(CursorError::TemporalModeMismatch);
    }
    if payload.grain != expected.grain().as_str() {
        return Err(CursorError::GrainMismatch);
    }
    Ok(())
}

fn verify_bindings(
    payload: &CursorPayload,
    expected: &TemporalExecutionSnapshot,
) -> Result<(), CursorError> {
    verify_request_bindings(payload, expected.request())?;
    let expected_watermarks = expected.watermarks();
    if payload.generation != expected_watermarks.generation {
        return Err(CursorError::GenerationMismatch);
    }
    if payload.source_watermark != expected_watermarks.source {
        return Err(CursorError::SourceWatermarkMismatch);
    }
    if payload.projection_watermark != expected_watermarks.projection {
        return Err(CursorError::ProjectionWatermarkMismatch);
    }
    if payload.index_watermark != expected_watermarks.index {
        return Err(CursorError::IndexWatermarkMismatch);
    }
    if payload.summary_watermark != expected_watermarks.summary {
        return Err(CursorError::SummaryWatermarkMismatch);
    }
    if payload.epoch_digest != expected.participant_manifest().epoch_digest() {
        return Err(CursorError::EpochMismatch);
    }
    if payload.schema_version != expected.versions().schema {
        return Err(CursorError::SchemaMismatch);
    }
    if payload.ranking_version != expected.versions().ranking {
        return Err(CursorError::RankingMismatch);
    }
    if payload.configuration_digest != expected.versions().configuration_digest.as_str() {
        return Err(CursorError::ConfigurationMismatch);
    }
    if payload.candidate_cohort_digest != expected.candidate_cohort_digest().as_str() {
        return Err(CursorError::CandidateCohortMismatch);
    }
    Ok(())
}

fn validate_position(position: &CursorPosition) -> Result<(), CursorError> {
    if position.candidate_keyset.is_none() && position.last_sort_key.is_none() {
        return Err(CursorError::SortKeyMismatch);
    }
    if let Some(sort_key) = position.last_sort_key.as_ref()
        && (sort_key.stable_id.is_empty()
            || sort_key.stable_id.len() > MAX_SORT_KEY_STABLE_ID_BYTES
            || sort_key.stable_id.chars().any(char::is_control))
    {
        return Err(CursorError::SortKeyMismatch);
    }
    if let Some(keyset) = position.candidate_keyset.as_ref()
        && (keyset.is_empty()
            || keyset.len() > MAX_CANDIDATE_KEYSET_BYTES
            || keyset.chars().any(char::is_control))
    {
        return Err(CursorError::SortKeyMismatch);
    }
    Ok(())
}

fn verify_validity_window(payload: &CursorPayload, now_micros: i64) -> Result<(), CursorError> {
    let expected_expiry = payload
        .issued_at_micros
        .checked_add(CURSOR_LIFETIME_MICROS)
        .ok_or(CursorError::Expired)?;
    let latest_accepted_issue = now_micros.saturating_add(CURSOR_CLOCK_SKEW_MICROS);
    if payload.issued_at_micros < 0
        || payload.expires_at_micros != expected_expiry
        || payload.issued_at_micros > latest_accepted_issue
        || now_micros >= payload.expires_at_micros
    {
        return Err(CursorError::Expired);
    }
    Ok(())
}

fn now_micros() -> Result<i64, CursorError> {
    let micros = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| CursorError::Malformed)?
        .as_micros();
    i64::try_from(micros).map_err(|_| CursorError::Malformed)
}

const fn temporal_cutoff(mode: TemporalModeV1) -> Option<i64> {
    match mode {
        TemporalModeV1::AsOf { cutoff } => Some(cutoff.0),
        TemporalModeV1::Current | TemporalModeV1::Evolution | TemporalModeV1::Forensic => None,
    }
}

const fn map_key_error(error: CursorKeyError) -> CursorError {
    match error {
        CursorKeyError::Unavailable => CursorError::UnknownOrExpiredKey,
        CursorKeyError::InvalidMaterial => CursorError::InvalidKeyMaterial,
        CursorKeyError::AuthenticationFailed => CursorError::Tampered,
    }
}

#[cfg(test)]
mod tests {
    use hmac::{Hmac, KeyInit, Mac};
    use sha2::Sha256;
    use tracedecay_domain::{
        RetrievalGrainV1, SessionCursorKeyIdV1, SessionCursorVersionV1, SessionId,
        SignedCursorKeyRefV1, TemporalCandidateChannelV1, TemporalModeV1,
    };

    use super::*;
    use crate::cursor::{CursorKeyError, CursorSignature, SessionCursorAuthenticator};
    use crate::execution::{BindingDigest, TemporalPortError};
    use crate::ranking::RankingCandidate;
    use crate::resolution::types::ValidatedAuthorization;
    use crate::snapshot::{
        KernelVersions, MAX_TEMPORAL_PARTICIPANTS, TemporalAuthorizedRoot,
        TemporalExecutionSnapshot, TemporalParticipantAuthorization, TemporalParticipantGeneration,
        TemporalParticipantManifest, TemporalPreparedCandidateCohort, TemporalRetrievalScope,
        TemporalSnapshotRequest, TemporalSourceAccess, TemporalWatermarks,
    };

    const TEST_NOW_MICROS: i64 = 1_800_000_000_000_000;

    struct KeyAuth {
        key: SignedCursorKeyRefV1,
        secret: [u8; 32],
    }

    impl KeyAuth {
        fn new(key: SignedCursorKeyRefV1, secret: [u8; 32]) -> Self {
            Self { key, secret }
        }
    }

    impl SessionCursorAuthenticator for KeyAuth {
        fn sign(
            &self,
            key: &SignedCursorKeyRefV1,
            authenticated: &[u8],
        ) -> Result<CursorSignature, CursorKeyError> {
            if key != &self.key {
                return Err(CursorKeyError::Unavailable);
            }
            let mut mac =
                <Hmac<Sha256> as KeyInit>::new_from_slice(&self.secret).expect("valid test key");
            mac.update(authenticated);
            Ok(
                CursorSignature::from_hex(&hex::encode(mac.finalize().into_bytes()))
                    .expect("valid signature"),
            )
        }

        fn verify(
            &self,
            key: &SignedCursorKeyRefV1,
            authenticated: &[u8],
            signature: &CursorSignature,
        ) -> Result<(), CursorKeyError> {
            let expected = self.sign(key, authenticated)?;
            if expected == *signature {
                Ok(())
            } else {
                Err(CursorKeyError::AuthenticationFailed)
            }
        }
    }

    use tracedecay_domain::test_fixtures::repeated_sha256_text as digest;

    fn snapshot_for(session: &str, access: char, projection: u64) -> TemporalExecutionSnapshot {
        snapshot_for_key(session, access, projection, "key-1", 1)
    }

    fn snapshot_for_key(
        session: &str,
        access: char,
        projection: u64,
        key_id: &str,
        key_version: u16,
    ) -> TemporalExecutionSnapshot {
        let session_id: SessionId =
            serde_json::from_str(&format!("\"{session}\"")).expect("valid session id");
        let request = TemporalSnapshotRequest::new(
            TemporalRetrievalScope::Session(session_id),
            digest('0'),
            digest('1'),
            digest(access),
            TemporalModeV1::AsOf {
                cutoff: tracedecay_domain::UtcMicros(42),
            },
            RetrievalGrainV1::Turn,
        )
        .expect("valid request");
        TemporalExecutionSnapshot::new_authorized(
            request,
            TemporalWatermarks {
                generation: 7,
                source: 11,
                projection,
                index: 17,
                summary: 19,
            },
            KernelVersions {
                schema: 3,
                ranking: 5,
                configuration_digest: BindingDigest::new("configuration_digest", digest('3'))
                    .expect("valid digest"),
            },
            Some(SignedCursorKeyRefV1 {
                key_id: SessionCursorKeyIdV1::new(key_id).expect("valid key id"),
                version: SessionCursorVersionV1::new(key_version).expect("valid key version"),
            }),
            ValidatedAuthorization::Authorized,
            None,
        )
        .expect("valid snapshot")
    }

    fn snapshot(access: char, projection: u64) -> TemporalExecutionSnapshot {
        snapshot_for("session-1", access, projection)
    }

    /// A root-wide snapshot, the only scope that carries a prepared cohort.
    fn root_snapshot() -> TemporalExecutionSnapshot {
        root_snapshot_with_manifest(Some(participant_manifest(7))).expect("root snapshot")
    }

    fn root_snapshot_with_manifest(
        participants: Option<TemporalParticipantManifest>,
    ) -> Result<TemporalExecutionSnapshot, TemporalPortError> {
        let session = snapshot('2', 13);
        let request = TemporalSnapshotRequest::new(
            TemporalRetrievalScope::AllSessionsInAuthorizedRoot,
            session.root_digest().as_str(),
            session.request_digest().as_str(),
            session.access_digest().as_str(),
            session.temporal_mode(),
            session.grain(),
        )?
        .with_authorized_root(TemporalAuthorizedRoot::profile(
            "profile-1",
            "store-1",
            "root-1",
        )?)?;
        TemporalExecutionSnapshot::new_authorized(
            request,
            session.watermarks(),
            session.versions().clone(),
            session.cursor_key().cloned(),
            ValidatedAuthorization::Authorized,
            participants,
        )
    }

    fn auth(secret: u8) -> KeyAuth {
        KeyAuth::new(
            snapshot('2', 13)
                .cursor_key()
                .expect("snapshot key")
                .clone(),
            [secret; 32],
        )
    }

    fn binding() -> CursorBindingV1 {
        binding_for("lcm_grep", "needle")
    }

    fn binding_for(operation: &str, query: &str) -> CursorBindingV1 {
        CursorBindingV1::builder(operation)
            .parameter("query", query)
            .build()
            .expect("binding")
    }

    fn sort_key() -> StableSortKey {
        StableSortKey {
            normalized_score_micros: 875_000,
            knowledge_at_micros: 42,
            stable_id: "anchor-9".to_string(),
        }
    }

    fn position() -> CursorPosition {
        CursorPosition {
            candidate_keyset: None,
            last_sort_key: Some(sort_key()),
        }
    }

    fn participant_manifest(generation: u64) -> TemporalParticipantManifest {
        TemporalParticipantManifest::new(vec![
            TemporalParticipantGeneration::new(
                SessionId::new("session-1").expect("session"),
                "source-1",
                TemporalWatermarks {
                    generation,
                    source: 11,
                    projection: 13,
                    index: 17,
                    summary: 19,
                },
                23,
                &BindingDigest::new("configuration", digest('3')).expect("configuration"),
                &BindingDigest::new("authorization", digest('2')).expect("authorization"),
                TemporalParticipantAuthorization::Authorized,
                TemporalSourceAccess::Available,
            )
            .expect("participant"),
        ])
        .expect("manifest")
    }

    fn participant_manifest_with_count(count: usize) -> TemporalParticipantManifest {
        TemporalParticipantManifest::new(
            (0..count)
                .map(|index| {
                    TemporalParticipantGeneration::new(
                        SessionId::new(format!("session-{index:03}")).expect("session"),
                        "source-1",
                        TemporalWatermarks {
                            generation: 7,
                            source: 11,
                            projection: 13,
                            index: 17,
                            summary: 19,
                        },
                        23,
                        &BindingDigest::new("configuration", digest('3')).expect("configuration"),
                        &BindingDigest::new("authorization", digest('2')).expect("authorization"),
                        TemporalParticipantAuthorization::Authorized,
                        TemporalSourceAccess::Available,
                    )
                    .expect("participant")
                })
                .collect(),
        )
        .expect("manifest")
    }

    fn cohort_candidate(stable_id: &str) -> RankingCandidate {
        RankingCandidate {
            stable_id: stable_id.to_string(),
            anchor_id: tracedecay_domain::RetrievalAnchorId::new(stable_id).expect("anchor"),
            retriever_record_id: stable_id.to_string(),
            channel: TemporalCandidateChannelV1::ExactMessage,
            raw_score: 1_000,
            knowledge_at_micros: 7,
            logical_message: Some(stable_id.to_string()),
            turn: None,
            session: Some("session-1".to_string()),
            source: Some("source-1".to_string()),
            evidence_role: Some("message".to_string()),
            exact_ranges: Vec::new(),
            participant_generation: 7,
        }
    }

    fn resign(
        authenticated: &str,
        key_ref: &SignedCursorKeyRefV1,
        authenticator: &impl SessionCursorAuthenticator,
    ) -> String {
        let signature = authenticator
            .sign(key_ref, authenticated.as_bytes())
            .expect("test signing");
        format!("{authenticated}.{}", signature.to_hex())
    }

    fn mutate_and_resign(
        encoded: &str,
        key_ref: &SignedCursorKeyRefV1,
        authenticator: &impl SessionCursorAuthenticator,
        mutate: impl FnOnce(&mut CursorPayload),
    ) -> String {
        let mut parts = encoded.split('.');
        let version = parts.next().expect("version");
        let key_id = parts.next().expect("key id");
        let key_version = parts.next().expect("key version");
        let payload_hex = parts.next().expect("payload");
        let bytes = hex::decode(payload_hex).expect("payload hex");
        let mut payload: CursorPayload = serde_json::from_slice(&bytes).expect("payload json");
        mutate(&mut payload);
        let canonical = serde_json::to_vec(&payload).expect("canonical payload");
        resign(
            &format!(
                "{version}.{key_id}.{key_version}.{}",
                hex::encode(canonical)
            ),
            key_ref,
            authenticator,
        )
    }

    #[test]
    fn cursor_round_trip_is_restart_stable_and_canonical() {
        let provider = auth(7);
        let encoded = encode_cursor_at(
            &snapshot('2', 13),
            &binding(),
            &position(),
            &provider,
            TEST_NOW_MICROS,
        )
        .expect("encode");
        assert_eq!(encoded.split('.').count(), 5);

        let restarted_auth = auth(7);
        let decoded = verify_cursor_at(
            &encoded,
            &snapshot('2', 13),
            &binding(),
            &restarted_auth,
            TEST_NOW_MICROS,
        )
        .expect("same persisted key verifies after restart");
        assert_eq!(decoded, position());
    }

    #[test]
    fn cursor_expiry_is_bounded_and_skew_is_limited() {
        let provider = auth(8);
        let expected = snapshot('2', 13);
        let encoded = encode_cursor_at(
            &expected,
            &binding(),
            &position(),
            &provider,
            TEST_NOW_MICROS,
        )
        .expect("encode");
        let payload_hex = encoded.split('.').nth(3).expect("payload");
        let payload: CursorPayload =
            serde_json::from_slice(&hex::decode(payload_hex).expect("payload hex"))
                .expect("payload json");
        assert_eq!(payload.issued_at_micros, TEST_NOW_MICROS);
        assert_eq!(
            payload.expires_at_micros,
            TEST_NOW_MICROS + CURSOR_LIFETIME_MICROS
        );
        assert_eq!(
            verify_cursor_at(
                &encoded,
                &expected,
                &binding(),
                &provider,
                payload.expires_at_micros - 1,
            ),
            Ok(position())
        );
        assert_eq!(
            verify_cursor_at(
                &encoded,
                &expected,
                &binding(),
                &provider,
                payload.expires_at_micros,
            ),
            Err(CursorError::Expired)
        );
        assert_eq!(
            verify_cursor_at(
                &encoded,
                &expected,
                &binding(),
                &provider,
                TEST_NOW_MICROS - CURSOR_CLOCK_SKEW_MICROS,
            ),
            Ok(position())
        );
        assert_eq!(
            verify_cursor_at(
                &encoded,
                &expected,
                &binding(),
                &provider,
                TEST_NOW_MICROS - CURSOR_CLOCK_SKEW_MICROS - 1,
            ),
            Err(CursorError::Expired)
        );

        let key_ref = expected.cursor_key().expect("snapshot key");
        let overlong = mutate_and_resign(&encoded, key_ref, &provider, |payload| {
            payload.expires_at_micros += 1;
        });
        assert_eq!(
            verify_cursor_at(&overlong, &expected, &binding(), &provider, TEST_NOW_MICROS),
            Err(CursorError::Expired)
        );
    }

    #[test]
    fn root_wide_snapshot_requires_frozen_participants() {
        assert_eq!(
            root_snapshot_with_manifest(None),
            Err(TemporalPortError::UnauthorizedSnapshot)
        );
    }

    #[test]
    fn exact_session_snapshot_rejects_foreign_participants() {
        let session = snapshot_for("session-2", '2', 13);
        assert_eq!(
            TemporalExecutionSnapshot::new_authorized(
                session.request().clone(),
                session.watermarks(),
                session.versions().clone(),
                session.cursor_key().cloned(),
                ValidatedAuthorization::Authorized,
                Some(participant_manifest(7)),
            ),
            Err(TemporalPortError::UnauthorizedSnapshot)
        );
    }

    #[test]
    fn root_wide_cursor_is_restart_stable_and_scope_is_unambiguous() {
        let provider = auth(7);
        let session_snapshot = snapshot('2', 13);
        let root_snapshot = root_snapshot();
        let encoded =
            encode_cursor(&root_snapshot, &binding(), &sort_key(), &provider).expect("encode");

        let payload_hex = encoded.split('.').nth(3).expect("payload");
        let payload: CursorPayload =
            serde_json::from_slice(&hex::decode(payload_hex).expect("payload hex"))
                .expect("payload json");
        assert_eq!(payload.scope_kind, "all_sessions_in_authorized_root");
        assert_eq!(payload.session_id, None);
        assert_eq!(
            root_snapshot.retrieval_scope(),
            &TemporalRetrievalScope::AllSessionsInAuthorizedRoot
        );

        let restarted_auth = auth(7);
        let reopened_root = root_snapshot_with_manifest(Some(participant_manifest(7)))
            .expect("reopened root snapshot");
        assert_eq!(
            verify_cursor(&encoded, &reopened_root, &binding(), &restarted_auth),
            Ok(sort_key())
        );
        assert_eq!(
            verify_cursor(&encoded, &session_snapshot, &binding(), &restarted_auth),
            Err(CursorError::SessionMismatch)
        );
    }

    #[test]
    fn root_wide_cursor_size_is_constant_across_participant_counts() {
        let provider = auth(7);
        let root_snapshot = |participant_count| {
            root_snapshot_with_manifest(Some(participant_manifest_with_count(participant_count)))
                .expect("root snapshot")
        };

        let one = encode_cursor(&root_snapshot(1), &binding(), &sort_key(), &provider)
            .expect("one cursor");
        let maximum = encode_cursor(
            &root_snapshot(MAX_TEMPORAL_PARTICIPANTS),
            &binding(),
            &sort_key(),
            &provider,
        )
        .expect("maximum cursor");

        assert_eq!(maximum.len(), one.len());
    }

    /// A prepared cohort is frozen into the snapshot, so a cursor binds its
    /// exact contents: replaying against the same cohort succeeds and any
    /// change refuses. Ordinary session reads bind position by keyset instead,
    /// their cohort is a window that is only materialized by the read.
    #[test]
    fn cursor_ignores_unrelated_no_match_state_but_rejects_candidate_change() {
        let provider = auth(7);
        let first_candidate = cohort_candidate("candidate-1");
        let prepared = |candidates: Vec<RankingCandidate>| {
            root_snapshot()
                .with_prepared_candidate_cohort(
                    TemporalPreparedCandidateCohort::new(candidates).expect("prepared cohort"),
                )
                .expect("prepared candidate cohort")
        };
        let expected = prepared(vec![first_candidate.clone()]);
        let encoded = encode_cursor(&expected, &binding(), &sort_key(), &provider).expect("cursor");

        let unrelated_no_match = prepared(vec![first_candidate.clone()]);
        assert_eq!(
            verify_cursor(&encoded, &unrelated_no_match, &binding(), &provider),
            Ok(sort_key())
        );

        let matching_change = prepared(vec![first_candidate, cohort_candidate("candidate-2")]);
        assert_eq!(
            verify_cursor(&encoded, &matching_change, &binding(), &provider),
            Err(CursorError::CandidateCohortMismatch)
        );
    }

    #[test]
    fn empty_cohort_still_checks_the_original_request_scope_and_access() {
        let auth = auth(7);
        let expected = snapshot('2', 13);
        let key = expected.cursor_key().expect("cursor key");
        let encoded = encode_cursor(&expected, &binding(), &sort_key(), &auth).expect("cursor");
        let verify = |snapshot: &TemporalExecutionSnapshot| {
            verify_cursor_request(&encoded, snapshot.request(), key, &binding(), &auth)
        };
        assert_eq!(verify(&expected), Ok(()));
        assert_eq!(verify(&snapshot('3', 13)), Err(CursorError::WrongAccess));
        assert_eq!(verify(&root_snapshot()), Err(CursorError::SessionMismatch));
    }

    #[test]
    fn cursor_static_binding_drift_precedes_candidate_cohort_planning() {
        let auth = auth(7);
        let expected = snapshot('2', 13);
        let key_ref = expected.cursor_key().expect("cursor key");
        let encoded = encode_cursor(&expected, &binding(), &sort_key(), &auth).expect("cursor");
        let drifted = mutate_and_resign(&encoded, key_ref, &auth, |payload| {
            payload.candidate_cohort_digest = digest('9');
            payload.schema_version += 1;
        });

        assert_eq!(
            verify_cursor(&drifted, &expected, &binding(), &auth),
            Err(CursorError::SchemaMismatch)
        );
    }

    #[test]
    fn cursor_tampering_is_rejected_before_binding_checks() {
        let auth = auth(9);
        let encoded =
            encode_cursor(&snapshot('2', 13), &binding(), &sort_key(), &auth).expect("encode");
        let mut parts = encoded.split('.').map(str::to_string).collect::<Vec<_>>();
        parts[3].push('0');
        let tampered = parts.join(".");

        assert_eq!(
            verify_cursor(&tampered, &snapshot('4', 99), &binding(), &auth),
            Err(CursorError::Tampered)
        );
    }

    #[test]
    fn cursor_rejects_authenticated_noncanonical_hex_reencoding() {
        let auth = auth(13);
        let encoded =
            encode_cursor(&snapshot('2', 13), &binding(), &sort_key(), &auth).expect("encode");
        let mut parts = encoded.split('.').map(str::to_string).collect::<Vec<_>>();
        parts[3] = parts[3].to_ascii_uppercase();
        let authenticated = parts[..4].join(".");
        let reencoded = resign(
            &authenticated,
            snapshot('2', 13).cursor_key().expect("snapshot key"),
            &auth,
        );

        assert_eq!(
            verify_cursor(&reencoded, &snapshot('2', 13), &binding(), &auth),
            Err(CursorError::Malformed)
        );

        let mut parts = encoded.split('.').map(str::to_string).collect::<Vec<_>>();
        parts[4] = parts[4].to_ascii_uppercase();
        assert_eq!(
            verify_cursor(&parts.join("."), &snapshot('2', 13), &binding(), &auth),
            Err(CursorError::Malformed)
        );
    }

    #[test]
    fn authenticated_retained_key_reports_rotation_after_mac() {
        struct CountingAuth {
            inner: KeyAuth,
            verify_calls: std::sync::atomic::AtomicUsize,
        }
        impl SessionCursorAuthenticator for CountingAuth {
            fn sign(
                &self,
                key: &SignedCursorKeyRefV1,
                authenticated: &[u8],
            ) -> Result<CursorSignature, CursorKeyError> {
                self.inner.sign(key, authenticated)
            }
            fn verify(
                &self,
                key: &SignedCursorKeyRefV1,
                authenticated: &[u8],
                signature: &CursorSignature,
            ) -> Result<(), CursorKeyError> {
                self.verify_calls
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                self.inner.verify(key, authenticated, signature)
            }
        }
        let auth = CountingAuth {
            inner: auth(15),
            verify_calls: std::sync::atomic::AtomicUsize::new(0),
        };
        let encoded = encode_cursor_at(
            &snapshot('2', 13),
            &binding(),
            &position(),
            &auth.inner,
            TEST_NOW_MICROS,
        )
        .expect("encode");
        let rotated_id = snapshot_for_key("session-1", '2', 13, "key-2", 1);
        let rotated_version = snapshot_for_key("session-1", '2', 13, "key-1", 2);

        assert_eq!(
            verify_cursor_at(&encoded, &rotated_id, &binding(), &auth, TEST_NOW_MICROS),
            Err(CursorError::KeyIdMismatch)
        );
        assert_eq!(
            auth.verify_calls.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert_eq!(
            verify_cursor_at(
                &encoded,
                &rotated_version,
                &binding(),
                &auth,
                TEST_NOW_MICROS
            ),
            Err(CursorError::KeyVersionMismatch)
        );
        assert_eq!(
            auth.verify_calls.load(std::sync::atomic::Ordering::SeqCst),
            2
        );
    }

    #[test]
    fn cursor_reports_every_binding_drift_independently() {
        let auth = auth(19);
        let expected = snapshot('2', 13);
        let encoded = encode_cursor(&expected, &binding(), &sort_key(), &auth).expect("encode");
        let key_ref = expected.cursor_key().expect("snapshot key");

        macro_rules! mismatch {
            ($mutation:expr, $expected_error:expr) => {
                assert_eq!(
                    verify_cursor(
                        &mutate_and_resign(&encoded, key_ref, &auth, $mutation),
                        &expected,
                        &binding(),
                        &auth,
                    ),
                    Err($expected_error)
                );
            };
        }

        mismatch!(
            |payload: &mut CursorPayload| payload.request_digest = digest('9'),
            CursorError::WrongRequest
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.filter_digest = digest('9'),
            CursorError::FilterMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.root_digest = digest('9'),
            CursorError::RootMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| {
                payload.scope_kind = "all_sessions_in_authorized_root".to_string();
                payload.session_id = None;
            },
            CursorError::SessionMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.session_id = Some("session-9".to_string()),
            CursorError::SessionMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.access_digest = digest('9'),
            CursorError::WrongAccess
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.cutoff_micros = Some(99),
            CursorError::TemporalModeMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.grain = "session".to_string(),
            CursorError::GrainMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.schema_version += 1,
            CursorError::SchemaMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.ranking_version += 1,
            CursorError::RankingMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.configuration_digest = digest('9'),
            CursorError::ConfigurationMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.generation += 1,
            CursorError::GenerationMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.source_watermark += 1,
            CursorError::SourceWatermarkMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.projection_watermark += 1,
            CursorError::ProjectionWatermarkMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.index_watermark += 1,
            CursorError::IndexWatermarkMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.summary_watermark += 1,
            CursorError::SummaryWatermarkMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.epoch_digest = digest('9'),
            CursorError::EpochMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| payload.candidate_cohort_digest = digest('9'),
            CursorError::CandidateCohortMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| {
                if let Some(sort_key) = payload.position.last_sort_key.as_mut() {
                    sort_key.stable_id.clear();
                }
            },
            CursorError::SortKeyMismatch
        );
        mismatch!(
            |payload: &mut CursorPayload| {
                payload.provider_scope = Some("other-provider".to_string());
            },
            CursorError::WrongRequest
        );
    }

    #[test]
    fn cursor_pages_only_the_operation_and_parameters_that_minted_it() {
        let auth = auth(31);
        let expected = snapshot('2', 13);
        let encoded = encode_cursor(&expected, &binding(), &sort_key(), &auth).expect("encode");

        assert_eq!(
            verify_cursor(&encoded, &expected, &binding(), &auth),
            Ok(sort_key())
        );
        assert_eq!(
            verify_cursor(
                &encoded,
                &expected,
                &binding_for("lcm_grep", "other"),
                &auth
            ),
            Err(CursorError::Binding(
                CursorBindingMismatchV1::ParameterChanged { parameter: "query" }
            ))
        );
        assert_eq!(
            verify_cursor(
                &encoded,
                &expected,
                &binding_for("lcm_describe", "needle"),
                &auth
            ),
            Err(CursorError::Binding(CursorBindingMismatchV1::Foreign))
        );
    }

    #[test]
    fn cursor_rejects_oversized_segments_before_authentication() {
        struct CountingAuth {
            inner: KeyAuth,
            calls: std::sync::atomic::AtomicUsize,
        }
        impl SessionCursorAuthenticator for CountingAuth {
            fn sign(
                &self,
                key: &SignedCursorKeyRefV1,
                authenticated: &[u8],
            ) -> Result<CursorSignature, CursorKeyError> {
                self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                self.inner.sign(key, authenticated)
            }
            fn verify(
                &self,
                key: &SignedCursorKeyRefV1,
                authenticated: &[u8],
                signature: &CursorSignature,
            ) -> Result<(), CursorKeyError> {
                self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                self.inner.verify(key, authenticated, signature)
            }
        }
        let auth = CountingAuth {
            inner: auth(21),
            calls: std::sync::atomic::AtomicUsize::new(0),
        };
        let snapshot = snapshot('2', 13);
        let key_id = hex::encode(b"key-1");
        let oversized_payload = "ab".repeat(MAX_CURSOR_PAYLOAD_HEX_BYTES / 2 + 1);
        let forged = format!(
            "{CURSOR_FORMAT_VERSION}.{key_id}.1.{oversized_payload}.{}",
            "00".repeat(32)
        );
        assert_eq!(
            verify_cursor(&forged, &snapshot, &binding(), &auth),
            Err(CursorError::Malformed)
        );
        assert_eq!(auth.calls.load(std::sync::atomic::Ordering::SeqCst), 0);

        let oversized_key = "ab".repeat(MAX_CURSOR_KEY_ID_HEX_BYTES / 2 + 1);
        let forged_key = format!(
            "{CURSOR_FORMAT_VERSION}.{oversized_key}.1.abcd.{}",
            "00".repeat(32)
        );
        assert_eq!(
            verify_cursor(&forged_key, &snapshot, &binding(), &auth),
            Err(CursorError::Malformed)
        );
        assert_eq!(auth.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[test]
    fn cursor_rejects_invalid_sort_keys_on_encode_and_verify() {
        let auth = auth(23);
        let expected = snapshot('2', 13);
        for bad in [
            StableSortKey {
                normalized_score_micros: 1,
                knowledge_at_micros: 1,
                stable_id: String::new(),
            },
            StableSortKey {
                normalized_score_micros: 1,
                knowledge_at_micros: 1,
                stable_id: "has\0control".to_string(),
            },
            StableSortKey {
                normalized_score_micros: 1,
                knowledge_at_micros: 1,
                stable_id: "x".repeat(MAX_SORT_KEY_STABLE_ID_BYTES + 1),
            },
        ] {
            assert_eq!(
                encode_cursor(&expected, &binding(), &bad, &auth),
                Err(CursorError::SortKeyMismatch)
            );
        }

        let encoded = encode_cursor(&expected, &binding(), &sort_key(), &auth).expect("encode");
        let key_ref = expected.cursor_key().expect("snapshot key");
        let mutated = mutate_and_resign(&encoded, key_ref, &auth, |payload| {
            if let Some(sort_key) = payload.position.last_sort_key.as_mut() {
                sort_key.stable_id = "x".repeat(MAX_SORT_KEY_STABLE_ID_BYTES + 1);
            }
        });
        assert_eq!(
            verify_cursor(&mutated, &expected, &binding(), &auth),
            Err(CursorError::SortKeyMismatch)
        );
    }

    #[test]
    fn cursor_rejects_noncanonical_route_encoding_before_mac() {
        struct CountingAuth {
            inner: KeyAuth,
            calls: std::sync::atomic::AtomicUsize,
        }
        impl SessionCursorAuthenticator for CountingAuth {
            fn sign(
                &self,
                key: &SignedCursorKeyRefV1,
                authenticated: &[u8],
            ) -> Result<CursorSignature, CursorKeyError> {
                self.inner.sign(key, authenticated)
            }
            fn verify(
                &self,
                key: &SignedCursorKeyRefV1,
                authenticated: &[u8],
                signature: &CursorSignature,
            ) -> Result<(), CursorKeyError> {
                self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                self.inner.verify(key, authenticated, signature)
            }
        }
        let auth = CountingAuth {
            inner: auth(25),
            calls: std::sync::atomic::AtomicUsize::new(0),
        };
        let encoded = encode_cursor(&snapshot('2', 13), &binding(), &sort_key(), &auth.inner)
            .expect("encode");
        let mut parts = encoded.split('.').map(str::to_string).collect::<Vec<_>>();
        parts[1] = parts[1].to_ascii_uppercase();
        assert_eq!(
            verify_cursor(&parts.join("."), &snapshot('2', 13), &binding(), &auth),
            Err(CursorError::Malformed)
        );
        assert_eq!(auth.calls.load(std::sync::atomic::Ordering::SeqCst), 0);

        let mut parts = encoded.split('.').map(str::to_string).collect::<Vec<_>>();
        parts[2] = format!("0{}", parts[2]);
        let resigned = resign(
            &parts[..4].join("."),
            snapshot('2', 13).cursor_key().expect("key"),
            &auth.inner,
        );
        assert_eq!(
            verify_cursor(&resigned, &snapshot('2', 13), &binding(), &auth),
            Err(CursorError::Malformed)
        );
        assert_eq!(auth.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[test]
    fn provider_scoped_cursor_binds_exact_provider_and_rejects_drift() {
        let provider = auth(27);
        let session_id: SessionId =
            serde_json::from_str("\"session-1\"").expect("valid session id");
        let request = TemporalSnapshotRequest::new(
            TemporalRetrievalScope::Session(session_id),
            digest('0'),
            digest('1'),
            digest('2'),
            TemporalModeV1::AsOf {
                cutoff: tracedecay_domain::UtcMicros(42),
            },
            RetrievalGrainV1::Turn,
        )
        .expect("valid request")
        .with_provider_scope(Some("claude".to_string()))
        .expect("provider");
        let scoped = TemporalExecutionSnapshot::new_authorized(
            request,
            TemporalWatermarks {
                generation: 7,
                source: 11,
                projection: 13,
                index: 17,
                summary: 19,
            },
            KernelVersions {
                schema: 3,
                ranking: 5,
                configuration_digest: BindingDigest::new("configuration_digest", digest('3'))
                    .expect("valid digest"),
            },
            Some(SignedCursorKeyRefV1 {
                key_id: SessionCursorKeyIdV1::new("key-1").expect("valid key id"),
                version: SessionCursorVersionV1::new(1).expect("valid key version"),
            }),
            ValidatedAuthorization::Authorized,
            None,
        )
        .expect("scoped snapshot");
        let encoded = encode_cursor(&scoped, &binding(), &sort_key(), &provider).expect("encode");
        assert_eq!(
            verify_cursor(&encoded, &scoped, &binding(), &provider),
            Ok(sort_key())
        );
        assert_eq!(
            verify_cursor(&encoded, &snapshot('2', 13), &binding(), &provider),
            Err(CursorError::WrongRequest)
        );
    }

    #[test]
    fn unknown_routes_and_tampering_do_not_disclose_rotation() {
        struct CountingAuth {
            inner: KeyAuth,
            verify_calls: std::sync::atomic::AtomicUsize,
        }
        impl SessionCursorAuthenticator for CountingAuth {
            fn sign(
                &self,
                key: &SignedCursorKeyRefV1,
                authenticated: &[u8],
            ) -> Result<CursorSignature, CursorKeyError> {
                self.inner.sign(key, authenticated)
            }
            fn verify(
                &self,
                key: &SignedCursorKeyRefV1,
                authenticated: &[u8],
                signature: &CursorSignature,
            ) -> Result<(), CursorKeyError> {
                self.verify_calls
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                self.inner.verify(key, authenticated, signature)
            }
        }
        let auth = CountingAuth {
            inner: auth(29),
            verify_calls: std::sync::atomic::AtomicUsize::new(0),
        };
        let encoded = encode_cursor_at(
            &snapshot('2', 13),
            &binding(),
            &position(),
            &auth.inner,
            TEST_NOW_MICROS,
        )
        .expect("encode");
        let mut unknown_route = encoded.split('.').map(str::to_string).collect::<Vec<_>>();
        unknown_route[1] = hex::encode("unknown-key");
        assert_eq!(
            verify_cursor_at(
                &unknown_route.join("."),
                &snapshot_for_key("session-1", '2', 13, "key-2", 1),
                &binding(),
                &auth,
                TEST_NOW_MICROS,
            ),
            Err(CursorError::UnknownOrExpiredKey)
        );
        assert_eq!(
            auth.verify_calls.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        let mut tampered = encoded.split('.').map(str::to_string).collect::<Vec<_>>();
        tampered[3].push('0');
        assert_eq!(
            verify_cursor_at(
                &tampered.join("."),
                &snapshot_for_key("session-1", '2', 13, "key-2", 1),
                &binding(),
                &auth,
                TEST_NOW_MICROS,
            ),
            Err(CursorError::Tampered)
        );
        assert_eq!(
            auth.verify_calls.load(std::sync::atomic::Ordering::SeqCst),
            2
        );
    }
}
