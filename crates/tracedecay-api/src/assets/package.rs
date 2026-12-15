use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::io::{self, Read};
use std::path::Path;

use axum::body::Bytes;
use cap_fs_ext::DirExt;
use flate2::read::MultiGzDecoder;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tracedecay_domain::canonical_text::encode_lowercase_hex;
use tracedecay_private_fs::capability_dir::{Dir, open_regular_nofollow, pin_parent};

use super::{DashboardAsset, DashboardAssets};

pub const DASHBOARD_PACKAGE_NAME: &str = "@tracedecay/dashboard";
const PACKAGE_FORMAT: u32 = 1;
const ASSET_MANIFEST: &str = "asset-manifest.json";
const MAX_METADATA_BYTES: usize = 1024 * 1024;
const MAX_ASSET_BYTES: usize = 32 * 1024 * 1024;
const MAX_BUNDLE_BYTES: usize = 128 * 1024 * 1024;
const MAX_ASSETS: usize = 4096;
const MIN_JAVASCRIPT_BYTES: usize = 704;

#[derive(Debug, thiserror::Error)]
pub enum DashboardPackageError {
    #[error("the standalone dashboard package is missing")]
    Missing,
    #[error("incompatible standalone dashboard package: {0}")]
    Incompatible(String),
    #[error("corrupt standalone dashboard package: {0}")]
    Corrupt(String),
}

impl DashboardPackageError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Missing => "dashboard_missing",
            Self::Incompatible(_) => "dashboard_incompatible",
            Self::Corrupt(_) => "dashboard_corrupt",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackageMetadata {
    name: String,
    version: String,
    tracedecay_dashboard: PackageFormat,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackageFormat {
    format_version: u32,
    bundle_sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetManifest {
    all_files: Vec<String>,
    #[serde(default)]
    gzip: BTreeMap<String, String>,
    entries: BTreeMap<String, Entry>,
}

#[derive(Deserialize)]
struct Entry {
    #[serde(default)]
    assets: Vec<String>,
    html: Vec<String>,
    initial: Chunks,
    #[serde(rename = "async", default)]
    deferred: Chunks,
}

#[derive(Default, Deserialize)]
struct Chunks {
    #[serde(default)]
    js: Vec<String>,
    #[serde(default)]
    css: Vec<String>,
}

impl DashboardAssets {
    /// Loads one version-matched snapshot from the serving profile's npm prefix.
    pub fn load(
        profile_data_dir: &Path,
        release_version: &str,
    ) -> Result<Self, DashboardPackageError> {
        let root = package_directory(profile_data_dir)?;
        let metadata: PackageMetadata = serde_json::from_slice(&read_file(
            &root,
            OsStr::new("package.json"),
            MAX_METADATA_BYTES,
        )?)
        .map_err(|error| corrupt(format_args!("invalid package.json: {error}")))?;
        if metadata.name != DASHBOARD_PACKAGE_NAME || metadata.version != release_version {
            return Err(DashboardPackageError::Incompatible(format!(
                "installed {}@{}, required {DASHBOARD_PACKAGE_NAME}@{release_version}",
                metadata.name, metadata.version
            )));
        }
        if metadata.tracedecay_dashboard.format_version != PACKAGE_FORMAT {
            return Err(DashboardPackageError::Incompatible(format!(
                "installed format {}, required {PACKAGE_FORMAT}",
                metadata.tracedecay_dashboard.format_version
            )));
        }

        let dist = root.open_dir_nofollow("app-dist").map_err(corrupt)?;
        let manifest: AssetManifest = serde_json::from_slice(&read_file(
            &dist,
            OsStr::new(ASSET_MANIFEST),
            MAX_METADATA_BYTES,
        )?)
        .map_err(|error| corrupt(format_args!("invalid {ASSET_MANIFEST}: {error}")))?;
        let files = read_bundle(dist, &manifest.all_files)?;
        let digest = bundle_digest(&files, &manifest.gzip);
        if digest != metadata.tracedecay_dashboard.bundle_sha256 {
            return Err(corrupt("bundle SHA-256 does not match package.json"));
        }
        validate_entries(&files, &manifest.entries)?;

        let mut payloads = BTreeSet::new();
        for (source, encoded) in &manifest.gzip {
            if *encoded != format!("{source}.gz") || manifest.gzip.contains_key(encoded) {
                return Err(corrupt(format_args!("invalid gzip mapping for {source}")));
            }
            let raw = listed_file(&files, source)?;
            let gzip = listed_file(&files, encoded)?;
            let mut decoded = Vec::new();
            MultiGzDecoder::new(gzip.as_ref())
                .take(raw.len() as u64 + 1)
                .read_to_end(&mut decoded)
                .map_err(|error| {
                    corrupt(format_args!("invalid gzip payload for {source}: {error}"))
                })?;
            if gzip.len() >= raw.len() || decoded.as_slice() != raw.as_ref() {
                return Err(corrupt(format_args!(
                    "gzip payload does not match {source}"
                )));
            }
            payloads.insert(encoded.as_str());
        }

        let mut routes = BTreeMap::new();
        for (path, identity) in &files {
            if payloads.contains(path.as_str()) {
                continue;
            }
            if path.ends_with(".gz") {
                return Err(corrupt(format_args!("unmapped gzip payload {path}")));
            }
            let gzip = manifest
                .gzip
                .get(path)
                .map(|encoded| listed_file(&files, encoded).cloned())
                .transpose()?;
            routes.insert(
                path.clone(),
                DashboardAsset {
                    identity: identity.clone(),
                    gzip,
                    content_type: content_type(path),
                },
            );
        }
        Ok(Self {
            routes,
            cache_tag: digest,
        })
    }
}

fn package_directory(profile_data_dir: &Path) -> Result<Dir, DashboardPackageError> {
    let missing_or_corrupt = |error: io::Error| match error.kind() {
        io::ErrorKind::NotFound => DashboardPackageError::Missing,
        _ => corrupt(error),
    };
    let mut root = pin_parent(profile_data_dir).map_err(missing_or_corrupt)?;
    for name in ["dashboard", "node_modules", "@tracedecay", "dashboard"] {
        root = root.open_dir_nofollow(name).map_err(missing_or_corrupt)?;
    }
    Ok(root)
}

fn corrupt(detail: impl std::fmt::Display) -> DashboardPackageError {
    DashboardPackageError::Corrupt(detail.to_string())
}

fn read_file(parent: &Dir, name: &OsStr, limit: usize) -> Result<Bytes, DashboardPackageError> {
    let mut bytes = Vec::new();
    open_regular_nofollow(parent, name)
        .and_then(|file| file.take(limit as u64 + 1).read_to_end(&mut bytes))
        .map_err(|error| {
            corrupt(format_args!(
                "cannot read {}: {error}",
                name.to_string_lossy()
            ))
        })?;
    if bytes.is_empty() || bytes.len() > limit {
        return Err(corrupt(format_args!(
            "invalid size for {}",
            name.to_string_lossy()
        )));
    }
    Ok(Bytes::from(bytes))
}

fn validate_path(path: &str) -> Result<(), DashboardPackageError> {
    if path.len() > 240
        || (!matches!(path, "index.html" | "index.html.gz") && !path.starts_with("static/"))
        || !path.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with('.')
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        })
    {
        return Err(corrupt(format_args!("unsafe asset path {path:?}")));
    }
    Ok(())
}

fn read_bundle(
    root: Dir,
    paths: &[String],
) -> Result<BTreeMap<String, Bytes>, DashboardPackageError> {
    if paths.len() > MAX_ASSETS {
        return Err(corrupt("too many manifest assets"));
    }
    let mut expected = BTreeSet::new();
    let mut directories = BTreeSet::new();
    for path in paths {
        validate_path(path)?;
        if !expected.insert(path.as_str()) {
            return Err(corrupt(format_args!("duplicate asset path {path:?}")));
        }
        directories.extend(path.match_indices('/').map(|(end, _)| &path[..end]));
    }
    let mut files = BTreeMap::new();
    let mut remaining_bytes = MAX_BUNDLE_BYTES;
    let mut pending = vec![(String::new(), root)];
    while let Some((prefix, directory)) = pending.pop() {
        for entry in directory.entries().map_err(corrupt)? {
            let entry = entry.map_err(corrupt)?;
            let name = entry.file_name();
            let name = name
                .to_str()
                .ok_or_else(|| corrupt("non-UTF-8 asset path"))?;
            let path = format!("{prefix}{name}");
            if path == ASSET_MANIFEST {
                continue;
            }
            if directories.contains(path.as_str()) {
                let child = directory.open_dir_nofollow(name).map_err(corrupt)?;
                pending.push((format!("{path}/"), child));
            } else if expected.remove(path.as_str()) {
                let contents = read_file(
                    &directory,
                    OsStr::new(name),
                    remaining_bytes.min(MAX_ASSET_BYTES),
                )?;
                remaining_bytes -= contents.len();
                files.insert(path, contents);
            } else {
                return Err(corrupt(format_args!("unlisted bundle entry {path:?}")));
            }
        }
    }
    if let Some(missing) = expected.first() {
        return Err(corrupt(format_args!("missing manifest asset {missing:?}")));
    }
    Ok(files)
}

fn listed_file<'a>(
    files: &'a BTreeMap<String, Bytes>,
    path: &str,
) -> Result<&'a Bytes, DashboardPackageError> {
    files
        .get(path)
        .ok_or_else(|| corrupt(format_args!("missing manifest asset {path:?}")))
}

fn validate_entries(
    files: &BTreeMap<String, Bytes>,
    entries: &BTreeMap<String, Entry>,
) -> Result<(), DashboardPackageError> {
    let index = std::str::from_utf8(listed_file(files, "index.html")?)
        .map_err(|error| corrupt(format_args!("invalid index.html: {error}")))?;
    let entry = entries
        .get("index")
        .ok_or_else(|| corrupt("missing index manifest entry"))?;
    if entries.len() != 1 || entry.html != ["index.html"] {
        return Err(corrupt("the bundle must provide one index.html entry"));
    }
    let mut javascript_size = 0;
    for path in &entry.initial.js {
        if path.ends_with(".js") || path.ends_with(".mjs") {
            javascript_size = javascript_size.max(listed_file(files, path)?.len());
        }
    }
    if javascript_size <= MIN_JAVASCRIPT_BYTES {
        return Err(corrupt("index JavaScript is missing or placeholder-sized"));
    }
    for path in entry.initial.js.iter().chain(&entry.initial.css) {
        listed_file(files, path)?;
        if !index.contains(&format!("\"/{path}\"")) {
            return Err(corrupt(format_args!(
                "index.html does not reference {path}"
            )));
        }
    }
    for path in entry
        .assets
        .iter()
        .chain(&entry.deferred.js)
        .chain(&entry.deferred.css)
    {
        listed_file(files, path)?;
    }
    Ok(())
}

fn bundle_digest(files: &BTreeMap<String, Bytes>, gzip: &BTreeMap<String, String>) -> String {
    // This byte encoding is shared with scripts/check-dashboard-bundle.py.
    fn hash_entry(digest: &mut Sha256, path: &str, bytes: &[u8]) {
        digest.update(path.as_bytes());
        digest.update([0]);
        digest.update((bytes.len() as u64).to_le_bytes());
        digest.update(bytes);
    }

    let mut digest = Sha256::new();
    digest.update(b"tracedecay-dashboard-bundle-v1\0");
    for (path, contents) in files {
        hash_entry(&mut digest, path, contents);
    }
    if !gzip.is_empty() {
        digest.update(b"\0tracedecay-dashboard-gzip-v1\0");
        digest.update((gzip.len() as u64).to_le_bytes());
        for (source, encoded) in gzip {
            hash_entry(&mut digest, source, encoded.as_bytes());
        }
    }
    encode_lowercase_hex(&digest.finalize())
}

fn content_type(path: &str) -> &'static str {
    match Path::new(path).extension().and_then(OsStr::to_str) {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript",
        Some("css") => "text/css",
        Some("json" | "map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests;
