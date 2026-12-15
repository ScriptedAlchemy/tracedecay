//! Static SPA transport over the verified, immutable package snapshot.

mod package;

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Router, http::StatusCode};
use http_encoding_headers::{Encoding, decode_header_value};

pub use package::{DASHBOARD_PACKAGE_NAME, DashboardPackageError};

struct DashboardAsset {
    identity: Bytes,
    gzip: Option<Bytes>,
    content_type: &'static str,
}

/// Verified representations keyed by public dashboard routes.
pub struct DashboardAssets {
    routes: BTreeMap<String, DashboardAsset>,
    cache_tag: String,
}

/// Build the complete static dashboard router.
///
/// It owns `/`, `/static/{*tail}`, and the fallback for client-side routes.
/// `/api` and `/api/**` deliberately answer `404` from the fallback, so a
/// mistyped or unavailable API path never becomes a successful HTML response.
pub fn static_dashboard_router(source: DashboardAssets) -> Router {
    Router::new()
        .route("/", get(app_index))
        .route("/static/{*tail}", get(app_static))
        .fallback(get(app_spa_fallback))
        .with_state(Arc::new(source))
}

#[tracing::instrument(name = "api.http.assets", level = "trace", skip_all)]
async fn app_index(State(source): State<Arc<DashboardAssets>>, headers: HeaderMap) -> Response {
    match source.routes.get("index.html") {
        Some(asset) => app_response(&headers, asset, &source.cache_tag, CachePolicy::Revalidate),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tracing::instrument(name = "api.http.static", level = "trace", skip_all)]
async fn app_static(
    State(source): State<Arc<DashboardAssets>>,
    headers: HeaderMap,
    Path(tail): Path<String>,
) -> Response {
    let asset_path = format!("static/{tail}");
    let cache_policy = if fingerprinted_static_asset_path(&asset_path) {
        CachePolicy::Immutable
    } else {
        CachePolicy::Revalidate
    };
    match source.routes.get(&asset_path) {
        Some(asset) => app_response(&headers, asset, &source.cache_tag, cache_policy),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tracing::instrument(name = "api.http.spa", level = "trace", skip_all)]
async fn app_spa_fallback(
    State(source): State<Arc<DashboardAssets>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if uri.path() == "/api" || uri.path().starts_with("/api/") {
        return StatusCode::NOT_FOUND.into_response();
    }
    match source.routes.get("index.html") {
        Some(asset) => app_response(&headers, asset, &source.cache_tag, CachePolicy::Revalidate),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Clone, Copy)]
enum CachePolicy {
    Revalidate,
    Immutable,
}

impl CachePolicy {
    const fn header_value(self) -> &'static str {
        match self {
            Self::Revalidate => "no-cache",
            Self::Immutable => "public, max-age=31536000, immutable",
        }
    }
}

fn fingerprinted_static_asset_path(path: &str) -> bool {
    path.strip_prefix("static/").is_some_and(|relative| {
        relative.split('.').any(|segment| {
            segment.len() >= 8 && segment.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    })
}

fn response_encoding(headers: &HeaderMap, gzip_available: bool) -> Result<bool, StatusCode> {
    if !headers.contains_key(header::ACCEPT_ENCODING) {
        return Ok(false);
    }
    let mut preferences = Vec::new();
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let value = value.to_str().map_err(|_| StatusCode::BAD_REQUEST)?;
        if !value.trim().is_empty() {
            preferences.extend(decode_header_value(value).map_err(|_| StatusCode::BAD_REQUEST)?);
        }
    }
    if preferences
        .iter()
        .any(|(_, quality)| !(0.0..=1.0).contains(quality))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let quality = |encoding| {
        preferences
            .iter()
            .find_map(|(candidate, quality)| (candidate == &encoding).then_some(*quality))
    };
    let wildcard = quality(Encoding::Wildcard);
    let gzip = quality(Encoding::Gzip).or(wildcard).unwrap_or(0.0);
    // Identity remains acceptable unless explicitly excluded. An explicit
    // identity preference can outrank gzip; otherwise prefer the stored bytes.
    let identity =
        quality(Encoding::Identity).unwrap_or(if wildcard == Some(0.0) { 0.0 } else { 1.0 });
    if gzip_available
        && gzip > 0.0
        && quality(Encoding::Identity).is_none_or(|weight| gzip >= weight)
    {
        Ok(true)
    } else if identity > 0.0 {
        Ok(false)
    } else {
        Err(StatusCode::NOT_ACCEPTABLE)
    }
}

fn app_response(
    headers: &HeaderMap,
    asset: &DashboardAsset,
    cache_tag: &str,
    cache_policy: CachePolicy,
) -> Response {
    let gzip = match response_encoding(headers, asset.gzip.is_some()) {
        Ok(gzip) => gzip,
        Err(status) => return status.into_response(),
    };
    let entity_tag = if gzip {
        format!("\"{cache_tag}-gzip\"")
    } else {
        format!("\"{cache_tag}\"")
    };
    let hit = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value == "*"
                || value
                    .split(',')
                    .any(|tag| tag.trim().trim_start_matches("W/") == entity_tag)
        });
    let mut response = if hit {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let body = match (&asset.gzip, gzip) {
            (Some(encoded), true) => encoded.clone(),
            _ => asset.identity.clone(),
        };
        body.into_response()
    };
    let response_headers = response.headers_mut();
    if asset.gzip.is_some() {
        response_headers.insert(
            header::VARY,
            header::HeaderValue::from_static("accept-encoding"),
        );
    }
    if gzip {
        response_headers.insert(
            header::CONTENT_ENCODING,
            header::HeaderValue::from_static("gzip"),
        );
    }
    response_headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static(asset.content_type),
    );
    response_headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static(cache_policy.header_value()),
    );
    if let Ok(etag) = header::HeaderValue::from_str(&entity_tag) {
        response_headers.insert(header::ETAG, etag);
    }
    response
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use axum::body::{Body, to_bytes};
    use axum::http::{Request, StatusCode, header};
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use tower::ServiceExt;

    use super::{Bytes, DashboardAsset, DashboardAssets, static_dashboard_router};

    fn identity(contents: &'static [u8], content_type: &'static str) -> DashboardAsset {
        DashboardAsset {
            identity: Bytes::from_static(contents),
            gzip: None,
            content_type,
        }
    }

    fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
        encoder.write_all(raw).expect("gzip");
        encoder.finish().expect("gzip finish")
    }

    fn router() -> axum::Router {
        static_dashboard_router(DashboardAssets {
            routes: [
                (
                    "index.html".to_owned(),
                    identity(b"<html>TraceDecay</html>", "text/html; charset=utf-8"),
                ),
                (
                    "static/app.abc12345.js".to_owned(),
                    identity(b"console.log('dashboard')", "application/javascript"),
                ),
                (
                    "static/unversioned.js".to_owned(),
                    identity(b"console.log('must revalidate')", "application/javascript"),
                ),
            ]
            .into(),
            cache_tag: "bundle.1".to_owned(),
        })
    }

    #[tokio::test]
    async fn api_fallback_never_returns_dashboard_html() {
        let response = router()
            .oneshot(
                Request::builder()
                    .uri("/api/not-a-real-route")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("router response");

        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert!(
            to_bytes(response.into_body(), 1024)
                .await
                .expect("not-found body")
                .is_empty()
        );
    }

    #[tokio::test]
    async fn client_routes_revalidate_but_fingerprinted_assets_are_immutable() {
        let index = router()
            .oneshot(
                Request::builder()
                    .uri("/delivery")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("index response");
        assert_eq!(index.status(), StatusCode::OK);
        assert_eq!(
            index
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-cache")
        );
        assert_eq!(
            index
                .headers()
                .get(header::ETAG)
                .and_then(|value| value.to_str().ok()),
            Some("\"bundle.1\"")
        );

        let static_asset = router()
            .oneshot(
                Request::builder()
                    .uri("/static/app.abc12345.js")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("asset response");
        assert_eq!(static_asset.status(), StatusCode::OK);
        assert_eq!(
            static_asset
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("public, max-age=31536000, immutable")
        );
    }

    #[tokio::test]
    async fn weak_matching_etag_returns_not_modified_for_the_html_shell() {
        let response = router()
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header(header::IF_NONE_MATCH, "W/\"bundle.1\"")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("router response");

        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            response
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-cache")
        );
    }

    #[tokio::test]
    async fn unversioned_static_assets_revalidate_instead_of_being_immutable() {
        let response = router()
            .oneshot(
                Request::builder()
                    .uri("/static/unversioned.js")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("router response");

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-cache")
        );
    }

    #[tokio::test]
    async fn compressed_asset_validators_follow_the_selected_representation() {
        let raw = b"<html>cache variants</html>";
        let compressed = Bytes::from(gzip_bytes(raw));
        let asset = DashboardAsset {
            identity: Bytes::from_static(raw),
            gzip: Some(compressed),
            content_type: "text/html; charset=utf-8",
        };
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(header::ACCEPT_ENCODING, "gzip".parse().unwrap());
        let encoded =
            super::app_response(&headers, &asset, "bundle", super::CachePolicy::Revalidate);
        let encoded_etag = encoded.headers()[header::ETAG].clone();
        assert_eq!(encoded.headers()[header::VARY], "accept-encoding");
        headers.insert(header::IF_NONE_MATCH, encoded_etag);
        let unchanged =
            super::app_response(&headers, &asset, "bundle", super::CachePolicy::Revalidate);
        assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(unchanged.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(unchanged.headers()[header::VARY], "accept-encoding");
        headers.remove(header::ACCEPT_ENCODING);
        let identity =
            super::app_response(&headers, &asset, "bundle", super::CachePolicy::Revalidate);
        assert_eq!(identity.status(), StatusCode::OK);
        assert_eq!(identity.headers()[header::VARY], "accept-encoding");
        assert!(identity.headers().get(header::CONTENT_ENCODING).is_none());
        assert_eq!(
            to_bytes(identity.into_body(), 1024).await.unwrap().as_ref(),
            raw
        );
    }

    #[tokio::test]
    async fn asset_responses_respect_encoding_rejections_and_preferences() {
        let raw = b"<html>encoding preferences</html>";
        let compressed = Bytes::from(gzip_bytes(raw));
        let asset = DashboardAsset {
            identity: Bytes::from_static(raw),
            gzip: Some(compressed.clone()),
            content_type: "text/html",
        };
        for (accept, status, encoded) in [
            ("gzip;q=0", StatusCode::OK, false),
            ("", StatusCode::OK, false),
            ("GZIP", StatusCode::OK, true),
            ("gzip;q=invalid", StatusCode::BAD_REQUEST, false),
            ("gzip;q=NaN", StatusCode::BAD_REQUEST, false),
            ("gzip;q=1.2", StatusCode::BAD_REQUEST, false),
            ("gzip;q=0, *;q=1", StatusCode::OK, false),
            ("gzip;q=0.5, identity;q=0.8", StatusCode::OK, false),
            ("gzip;q=0.8, identity;q=0.2", StatusCode::OK, true),
            ("*;q=0.5", StatusCode::OK, true),
            ("gzip;q=0, identity;q=0", StatusCode::NOT_ACCEPTABLE, false),
            ("*;q=0", StatusCode::NOT_ACCEPTABLE, false),
        ] {
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(header::ACCEPT_ENCODING, accept.parse().unwrap());
            let response =
                super::app_response(&headers, &asset, "bundle", super::CachePolicy::Revalidate);
            assert_eq!(response.status(), status, "{accept}");
            assert_eq!(
                response.headers().contains_key(header::CONTENT_ENCODING),
                encoded,
                "{accept}"
            );
            if status == StatusCode::OK {
                let body = to_bytes(response.into_body(), 1024).await.unwrap();
                assert_eq!(
                    body.as_ref(),
                    if encoded { compressed.as_ref() } else { raw },
                    "{accept}"
                );
            }
        }
    }
}
