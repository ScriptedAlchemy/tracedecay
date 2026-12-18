//! Framework exports can be loaded without a written call. This is a reason
//! to withhold a negative inference, never an edge or a claim of execution.
use tracedecay_code_extraction::ImportNamespaceV1;

use super::InteractiveCatalog;
use crate::chunks::CodeIndexImportEvidenceV1;
use crate::lineage::LineageSymbolRecordV1;

#[derive(Clone, Copy)]
enum Convention {
    Router { root: bool },
    NextComponent,
    NextHandler,
    NextPage,
}

impl Convention {
    fn accepts(self, name: &str) -> bool {
        match self {
            Self::Router { root } => {
                (root && name == "Layout")
                    || matches!(
                        name,
                        "default"
                            | "loader"
                            | "clientLoader"
                            | "action"
                            | "clientAction"
                            | "ErrorBoundary"
                            | "HydrateFallback"
                            | "headers"
                            | "links"
                            | "meta"
                            | "shouldRevalidate"
                            | "middleware"
                            | "clientMiddleware"
                            | "handle"
                    )
            }
            Self::NextComponent => matches!(
                name,
                "default" | "generateMetadata" | "generateViewport" | "generateStaticParams"
            ),
            Self::NextHandler => matches!(
                name,
                "GET"
                    | "POST"
                    | "PUT"
                    | "PATCH"
                    | "DELETE"
                    | "HEAD"
                    | "OPTIONS"
                    | "generateStaticParams"
            ),
            Self::NextPage => matches!(
                name,
                "default" | "getStaticProps" | "getStaticPaths" | "getServerSideProps"
            ),
        }
    }
}

fn imports<'a>(catalog: &'a InteractiveCatalog, path: &str) -> &'a [CodeIndexImportEvidenceV1] {
    // The interactive catalog is sorted first by logical path.
    let start = catalog
        .imports
        .partition_point(|row| row.logical_path.as_str() < path);
    let rest = &catalog.imports[start..];
    &rest[..rest.partition_point(|row| row.logical_path == path)]
}

fn convention(catalog: &InteractiveCatalog, path: &str) -> Option<Convention> {
    let (stem, extension) = path.rsplit_once('.')?;
    if !matches!(extension, "ts" | "tsx" | "js" | "jsx") {
        return None;
    }
    let name = stem.rsplit('/').next()?;
    if name.ends_with(".test")
        || name.ends_with(".spec")
        || name.ends_with(".server")
        || name.ends_with(".client")
        || name.ends_with(".d")
    {
        return None;
    }
    // Resolve the nearest app directory, including monorepos and custom
    // appDirectory settings. Both Rsbuild and Vite use the same route API.
    let root = name == "root";
    let directory = stem.strip_suffix(name)?;
    let under_routes = stem
        .rsplit_once("/routes/")
        .map(|(prefix, _)| &stem[..prefix.len() + 1])
        .or_else(|| stem.starts_with("routes/").then_some(""));
    let router_dir = if root { Some(directory) } else { under_routes };
    if let Some(dir) = router_dir {
        for config in ["routes.ts", "routes.js", "routes.tsx", "routes.jsx"] {
            let config = format!("{dir}{config}");
            if imports(catalog, &config).iter().any(|row| {
                matches!(
                    row.module_specifier.as_str(),
                    "@react-router/dev/routes"
                        | "@react-router/fs-routes"
                        | "react-router-auto-routes"
                )
            }) {
                return Some(Convention::Router { root });
            }
        }
    }
    // Next.js reserves these file names in app/ and pages/, including
    // src/app, dynamic segments, route groups, and parallel routes.
    let mut parts = stem.rsplit('/').skip(1);
    let owner = parts.find(|part| matches!(*part, "app" | "pages"))?;
    match (owner, name) {
        ("app", "route") => Some(Convention::NextHandler),
        (
            "app",
            "page" | "layout" | "template" | "default" | "loading" | "error" | "global-error"
            | "not-found" | "global-not-found" | "forbidden" | "unauthorized" | "sitemap"
            | "robots" | "manifest" | "opengraph-image" | "twitter-image" | "icon" | "apple-icon",
        ) => Some(Convention::NextComponent),
        ("pages", _) => Some(Convention::NextPage),
        _ => None,
    }
}

pub(super) fn is_entrypoint(
    catalog: &InteractiveCatalog,
    path: &str,
    symbol: &LineageSymbolRecordV1,
) -> bool {
    if symbol.kind != "function"
        || symbol
            .qualified_name
            .strip_prefix(path)
            .and_then(|tail| tail.strip_prefix("::"))
            != Some(symbol.simple_name.as_str())
    {
        return false;
    }
    let Some(role) = convention(catalog, path) else {
        return false;
    };
    if symbol.visibility == "public" && role.accepts(&symbol.simple_name) {
        return true;
    }
    // The parser records named default declarations and export aliases
    // as local re-exports. Never transfer an export from a different file.
    let basename = path.rsplit('/').next().unwrap_or(path);
    imports(catalog, path).iter().any(|row| {
        row.is_public
            && row.namespace == ImportNamespaceV1::Value
            && row.module_specifier.strip_prefix("./") == Some(basename)
            && row.imported_name.as_deref() == Some(symbol.simple_name.as_str())
            && row
                .local_name
                .as_deref()
                .is_some_and(|name| role.accepts(name))
    })
}
