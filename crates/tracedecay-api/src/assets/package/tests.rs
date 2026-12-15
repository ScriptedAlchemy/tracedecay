use std::fs;
use std::io::Write;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::json;
use tempfile::TempDir;
use tower::ServiceExt;

use super::{AssetManifest, Bytes, DashboardAssets, DashboardPackageError, bundle_digest};
use crate::assets::static_dashboard_router;

const RELEASE: &str = "1.0.0-beta.139";
const INDEX: &[u8] = b"<html><script src=\"/static/index.a1234567.js\"></script></html>";
const SCRIPT: &str = "static/index.a1234567.js";
const ENCODED: &str = "static/index.a1234567.js.gz";

struct InstalledPackage {
    profile: TempDir,
}

impl InstalledPackage {
    fn new() -> Self {
        let fixture = Self {
            profile: TempDir::new().unwrap(),
        };
        let app_dist = fixture.app_dist();
        fs::create_dir_all(app_dist.join("static")).unwrap();
        fs::write(app_dist.join("index.html"), INDEX).unwrap();
        let script = b"console.log('dashboard');\n".repeat(100);
        fs::write(app_dist.join(SCRIPT), &script).unwrap();
        let split = script.len() / 2;
        let mut compressed = gzip(&script[..split]);
        compressed.extend(gzip(&script[split..]));
        fs::write(app_dist.join(ENCODED), compressed).unwrap();
        fs::write(
            app_dist.join("asset-manifest.json"),
            serde_json::to_vec(&json!({
                "allFiles": [SCRIPT, "index.html", ENCODED],
                "entries": {"index": {"html": ["index.html"], "initial": {"js": [SCRIPT]}}},
                "gzip": {SCRIPT: ENCODED},
            }))
            .unwrap(),
        )
        .unwrap();
        fixture.write_metadata(RELEASE, 1);
        fixture
    }

    fn app_dist(&self) -> std::path::PathBuf {
        self.profile
            .path()
            .join("dashboard/node_modules/@tracedecay/dashboard/app-dist")
    }

    fn write_metadata(&self, version: &str, format_version: u32) {
        let dir = self.app_dist();
        let manifest: AssetManifest =
            serde_json::from_slice(&fs::read(dir.join("asset-manifest.json")).unwrap()).unwrap();
        let files = manifest
            .all_files
            .into_iter()
            .map(|path| {
                let contents = Bytes::from(fs::read(dir.join(&path)).unwrap());
                (path, contents)
            })
            .collect();
        fs::write(
            dir.with_file_name("package.json"),
            serde_json::to_vec(&json!({
                "name": "@tracedecay/dashboard",
                "version": version,
                "tracedecayDashboard": {
                    "formatVersion": format_version,
                    "bundleSha256": bundle_digest(&files, &manifest.gzip),
                },
            }))
            .unwrap(),
        )
        .unwrap();
    }

    fn load(&self) -> Result<DashboardAssets, DashboardPackageError> {
        DashboardAssets::load(self.profile.path(), RELEASE)
    }
}

fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(bytes).unwrap();
    encoder.finish().unwrap()
}

#[test]
fn optical_atlas_uses_its_image_type() {
    assert_eq!(
        super::content_type("static/image/optics.a1234567.webp"),
        "image/webp"
    );
}

#[test]
fn profile_without_npm_install_reports_missing() {
    let profile = TempDir::new().unwrap();
    assert!(matches!(
        DashboardAssets::load(profile.path(), RELEASE),
        Err(DashboardPackageError::Missing)
    ));
}

#[test]
fn package_requires_exact_prerelease_and_format() {
    let fixture = InstalledPackage::new();
    for (version, format_version) in [("1.0.0", 1), ("1.0.0-beta.138", 1), (RELEASE, 2)] {
        fixture.write_metadata(version, format_version);
        assert!(matches!(
            fixture.load(),
            Err(DashboardPackageError::Incompatible(_))
        ));
    }
}

#[test]
fn changed_bytes_and_bad_gzip_refuse_activation() {
    let fixture = InstalledPackage::new();
    fs::write(fixture.app_dist().join(ENCODED), b"not gzip").unwrap();
    let digest_error = fixture.load().err().unwrap().to_string();
    assert!(digest_error.contains("SHA-256"), "{digest_error}");
    fixture.write_metadata(RELEASE, 1);
    let gzip_error = fixture.load().err().unwrap().to_string();
    assert!(gzip_error.contains("gzip payload"), "{gzip_error}");
}

#[test]
fn duplicate_paths_and_unlisted_files_refuse_activation() {
    let fixture = InstalledPackage::new();
    let app_dist = fixture.app_dist();
    let manifest = app_dist.join("asset-manifest.json");
    let original = fs::read(&manifest).unwrap();
    let mut duplicate: serde_json::Value = serde_json::from_slice(&original).unwrap();
    duplicate["allFiles"]
        .as_array_mut()
        .unwrap()
        .push(json!(SCRIPT));
    fs::write(&manifest, serde_json::to_vec(&duplicate).unwrap()).unwrap();
    let error = fixture.load().err().unwrap().to_string();
    assert!(error.contains("duplicate asset path"), "{error}");
    fs::write(&manifest, original).unwrap();
    fs::write(app_dist.join("static/unlisted.js"), b"unlisted").unwrap();
    let error = fixture.load().err().unwrap().to_string();
    assert!(error.contains("unlisted bundle entry"), "{error}");
}

#[cfg(unix)]
#[test]
fn refuses_symlinks_inside_package() {
    let fixture = InstalledPackage::new();
    let path = fixture.app_dist().join(SCRIPT);
    let target = fixture.profile.path().join("external.js");
    fs::rename(&path, &target).unwrap();
    std::os::unix::fs::symlink(target, &path).unwrap();
    assert!(matches!(
        fixture.load(),
        Err(DashboardPackageError::Corrupt(_))
    ));
}

async fn get(router: Router, path: &str, encoding: &str) -> axum::response::Response {
    router
        .oneshot(
            Request::builder()
                .uri(path)
                .header(header::ACCEPT_ENCODING, encoding)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn compressed_index_is_available_on_workspace_routes() {
    let fixture = InstalledPackage::new();
    let dir = fixture.app_dist();
    let mut page = INDEX.to_vec();
    page.extend_from_slice(&[b' '; 512]);
    let compressed = gzip(&page);
    fs::write(dir.join("index.html"), &page).unwrap();
    fs::write(dir.join("index.html.gz"), &compressed).unwrap();
    let path = dir.join("asset-manifest.json");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    manifest["allFiles"]
        .as_array_mut()
        .unwrap()
        .push(json!("index.html.gz"));
    manifest["gzip"]["index.html"] = json!("index.html.gz");
    fs::write(path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    fixture.write_metadata(RELEASE, 1);

    let router = static_dashboard_router(fixture.load().unwrap());
    let response = get(router, "/brain", "gzip").await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_ENCODING], "gzip");
    assert_eq!(
        to_bytes(response.into_body(), 4096).await.unwrap().as_ref(),
        compressed.as_slice()
    );
}

#[tokio::test]
async fn loaded_routes_keep_the_verified_snapshot_after_asset_replacement() {
    let fixture = InstalledPackage::new();
    let router = static_dashboard_router(fixture.load().unwrap());
    let script = fs::read(fixture.app_dist().join(SCRIPT)).unwrap();
    let compressed = fs::read(fixture.app_dist().join(ENCODED)).unwrap();
    fs::write(fixture.app_dist().join(SCRIPT), b"replacement").unwrap();
    assert!(matches!(
        fixture.load(),
        Err(DashboardPackageError::Corrupt(_))
    ));

    let request_path = format!("/{SCRIPT}");
    let identity = get(router.clone(), &request_path, "identity").await;
    assert_eq!(identity.status(), StatusCode::OK);
    assert!(!identity.headers().contains_key(header::CONTENT_ENCODING));
    assert_eq!(
        to_bytes(identity.into_body(), 4096).await.unwrap().as_ref(),
        script.as_slice()
    );
    let gzip = get(router.clone(), &request_path, "gzip").await;
    assert_eq!(gzip.headers()[header::CONTENT_ENCODING], "gzip");
    assert_eq!(
        to_bytes(gzip.into_body(), 4096).await.unwrap().as_ref(),
        compressed.as_slice()
    );
    let payload = get(router, &format!("/{ENCODED}"), "gzip").await;
    assert_eq!(payload.status(), StatusCode::NOT_FOUND);
}
